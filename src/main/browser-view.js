const { app, BrowserWindow, WebContentsView, ipcMain, shell, dialog, protocol, net, nativeImage, session, clipboard } = require('electron');
const path = require('path');
const { spawn, exec, spawnSync } = require('child_process');
const { pathToFileURL, fileURLToPath } = require('url');
const { Readable } = require('stream');
const fs = require('fs');
const https = require('https');
const os = require('os');
const ctx = require('./ctx');

let guestBrowserView = null;
let guestBrowserHooksVersion = 0;

// The Chrome version this Electron is built on, so sites do not treat the browser as years out of date.
const CHROME_MAJOR = String(process.versions.chrome || '146').split('.')[0];
const BROWSER_USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`;
const BROWSER_CLIENT_HINT = `"Chromium";v="${CHROME_MAJOR}", "Google Chrome";v="${CHROME_MAJOR}", "Not-A.Brand";v="99"`;

// "tr-TR,tr;q=0.9,en-US;q=0.8" from the languages set in the operating system.
let acceptLanguageCache = '';
function getAcceptLanguage() {
  if (!acceptLanguageCache) {
    const preferred = app.getPreferredSystemLanguages();
    const tags = [];
    for (const tag of [...preferred, 'en-US']) {
      for (const candidate of [tag, tag.split('-')[0]]) if (!tags.includes(candidate)) tags.push(candidate);
    }
    acceptLanguageCache = tags.slice(0, 6).map((tag, i) => (i === 0 ? tag : `${tag};q=${(1 - i / 10).toFixed(1)}`)).join(',');
  }
  return acceptLanguageCache;
}
const GUEST_BROWSER_HOOKS_VERSION = 6;

// The in-app browser lives in its own persistent partition so that its catch-all webRequest hooks,
// UA override, permission handler and "clear data" never touch the app's own window (session.defaultSession).
const GUEST_BROWSER_PARTITION = 'persist:in-app-browser';
const GUEST_SESSION_MIGRATION_MARKER = 'in-app-browser-session-migrated.json';
let guestSessionReadyPromise = null;

function getGuestSession() {
  return session.fromPartition(GUEST_BROWSER_PARTITION);
}

// One-time copy of the cookies the in-app browser used to keep in session.defaultSession.
async function migrateDefaultSessionCookiesToGuest() {
  let markerPath;
  try {
    markerPath = path.join(app.getPath('userData'), GUEST_SESSION_MIGRATION_MARKER);
    if (fs.existsSync(markerPath)) return;
  } catch (e) {
    return;
  }

  let cookies;
  try {
    cookies = await session.defaultSession.cookies.get({});
  } catch (e) {
    return; // try again next launch
  }

  const guestCookies = getGuestSession().cookies;
  let copied = 0;
  for (const cookie of cookies) {
    try {
      const host = (cookie.domain || '').replace(/^\./, '');
      if (!host || !cookie.name) continue;
      const cookiePath = cookie.path || '/';
      const details = {
        url: `${cookie.secure ? 'https' : 'http'}://${host}${cookiePath}`,
        name: cookie.name,
        value: cookie.value || '',
        path: cookiePath,
        secure: Boolean(cookie.secure),
        httpOnly: Boolean(cookie.httpOnly)
      };
      if (!cookie.hostOnly) details.domain = cookie.domain;
      if (cookie.expirationDate) details.expirationDate = cookie.expirationDate;
      if (cookie.sameSite) details.sameSite = cookie.sameSite;
      await guestCookies.set(details);
      copied++;
      // The copy succeeded, so drop the original: nothing in the app window needs it, and leaving it behind
      // would keep old logins in a session that "Clear browser data" can no longer reach.
      try {
        await session.defaultSession.cookies.remove(details.url, cookie.name);
      } catch (e) {}
    } catch (e) {
      // ignore individual cookie failures
    }
  }

  try {
    await fs.promises.writeFile(markerPath, JSON.stringify({ migratedAt: new Date().toISOString(), copied }), 'utf8');
  } catch (e) {}
}

let cachedGuestPageUrl = '';
let cachedGuestParsedUrl = null;
let guestSessionHooksInstalled = false;

function updateCachedGuestPageUrl(url) {
  if (url && url.startsWith('http')) {
    cachedGuestPageUrl = url;
    try {
      cachedGuestParsedUrl = new URL(url);
    } catch (e) {
      cachedGuestParsedUrl = null;
    }
  }
}

// Resolves once the guest session is safe to use. Never rejects.
function ensureGuestSessionReady() {
  if (!guestSessionReadyPromise) {
    guestSessionReadyPromise = migrateDefaultSessionCookiesToGuest().catch((err) => {
      console.error('In-app browser cookie migration failed:', err && err.message);
    });
  }
  return guestSessionReadyPromise;
}

function getGuestPageUrl() {
  if (cachedGuestPageUrl) return cachedGuestPageUrl;
  if (guestBrowserView && !guestBrowserView.webContents.isDestroyed()) {
    const url = guestBrowserView.webContents.getURL();
    if (url && url.startsWith('http')) {
      updateCachedGuestPageUrl(url);
      return url;
    }
  }
  return '';
}

function buildStreamRequestHeaders(pageUrl) {
  const referer = pageUrl || getGuestPageUrl();
  const headers = [`User-Agent: ${BROWSER_USER_AGENT}`];
  if (referer) {
    try {
      headers.push(`Referer: ${new URL(referer).origin}/`);
    } catch (e) {
      headers.push(`Referer: ${referer}`);
    }
  }
  return headers;
}

// What the address bar does with its text: "example.com/watch" is an address, "funny cats" is a search.
function toBrowserUrl(input) {
  const text = String(input || '').trim();
  if (!text || /^https?:\/\//i.test(text)) return text;
  if (!/\s/.test(text)) {
    if (/^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:[/?#]|$)/i.test(text)) return `http://${text}`;
    if (/^[^/?#.]+(?:\.[^/?#.]+)+(?:[/?#]|$)/.test(text)) return `https://${text}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
}

// YouTube streams in a format of its own that cannot be saved directly, so nothing would ever be detected
// there. Its video pages are offered as a whole instead: yt-dlp downloads them by their address.
function isYoutubeVideoPage(url) {
  try {
    const { hostname, pathname, searchParams } = new URL(url);
    return /(?:^|\.)youtube\.com$/.test(hostname) && (/^\/(?:shorts|live)\/[\w-]{11}/.test(pathname) || (pathname === '/watch' && searchParams.has('v')));
  } catch (e) {
    return false;
  }
}

// Shown in place of the blank page that Chromium leaves behind when a site cannot be loaded.
function buildLoadErrorHtml(url, description) {
  const escape = (value) => String(value).replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
  return `<head><title>Page not loaded</title></head>
    <body style="margin:0;min-height:100vh;display:grid;place-content:center;gap:8px;padding:24px;box-sizing:border-box;text-align:center;background:#0c0c0c;color:#e5e5e5;font:15px system-ui,sans-serif">
      <h1 style="margin:0;font-size:20px">This page could not be loaded</h1>
      <p style="margin:0;color:#a3a3a3;overflow-wrap:anywhere">${escape(url)}</p>
      <p style="margin:0;color:#a3a3a3">Check the address and your internet connection, then press Reload. (${escape(description)})</p>
    </body>`;
}

const EMBED_PLAYER_HOST_HINTS = [
  'vidrame.pro', 'vidrame.net', 'vidplay', 'vidmoly', 'moly.to',
  'close.video', 'rapidvid', 'streamtape', 'dood', 'filemoon',
  'embed', 'player.', 'cdn.'
];

const EMBED_PROXY_HOSTS = [
  'vidrame.pro', 'vidrame.net', 'vidmoly.to', 'vidplay',
  'close.video', 'rapidvid', 'streamtape.com', 'doodstream', 'filemoon'
];

function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch (e) {
    return '';
  }
}

function isEmbedPlayerHost(hostname) {
  const host = (hostname || '').toLowerCase();
  return EMBED_PLAYER_HOST_HINTS.some((hint) => host === hint || host.endsWith('.' + hint) || host.includes(hint));
}

function isEmbedProxyHost(hostname) {
  const host = (hostname || '').toLowerCase();
  return EMBED_PROXY_HOSTS.some((hint) => host === hint || host.endsWith('.' + hint));
}

function getHeaderIgnoreCase(headers, name) {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return undefined;
}

function deleteHeaderIgnoreCase(headers, name) {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
}

function isNavigationResourceType(resourceType) {
  return resourceType === 'mainFrame' || resourceType === 'subFrame';
}

function refererMatchesParentSite(referer, parentHostname) {
  if (!referer || !referer.startsWith('http')) return false;
  try {
    const refHost = new URL(referer).hostname;
    const parent = parentHostname.replace(/^www\./, '');
    const refBase = refHost.replace(/^www\./, '');
    return refHost === parentHostname || refBase === parent || refHost.endsWith('.' + parent);
  } catch (e) {
    return false;
  }
}

function applyGuestBrowserHeaders(details, requestHeaders) {
  const topUrl = getGuestPageUrl();
  if (!topUrl) return requestHeaders;

  const parsedPage = cachedGuestParsedUrl || (() => {
    try { return new URL(topUrl); } catch (e) { return null; }
  })();
  if (!parsedPage) return requestHeaders;

  let parsedReq;
  try {
    parsedReq = new URL(details.url);
  } catch (e) {
    return requestHeaders;
  }

  const existingReferer = getHeaderIgnoreCase(requestHeaders, 'referer') || '';
  const refererOk = existingReferer && existingReferer.startsWith('http');
  const isCrossOrigin = parsedReq.hostname !== parsedPage.hostname;
  const isNavigation = isNavigationResourceType(details.resourceType);

  if (isNavigation) {
    deleteHeaderIgnoreCase(requestHeaders, 'Origin');
  }

  if (isEmbedProxyHost(parsedReq.hostname)) {
    requestHeaders['Referer'] = topUrl;
  } else if (!refererOk) {
    requestHeaders['Referer'] = topUrl;
  }

  const rt = details.resourceType;
  if (rt === 'subFrame' && isCrossOrigin) {
    requestHeaders['Sec-Fetch-Site'] = 'cross-site';
    requestHeaders['Sec-Fetch-Mode'] = 'navigate';
    requestHeaders['Sec-Fetch-Dest'] = 'iframe';
    requestHeaders['Sec-Fetch-User'] = '?1';
  } else if (rt === 'mainFrame') {
    requestHeaders['Sec-Fetch-Site'] = 'none';
    requestHeaders['Sec-Fetch-Mode'] = 'navigate';
    requestHeaders['Sec-Fetch-Dest'] = 'document';
    requestHeaders['Sec-Fetch-User'] = '?1';
  } else if (isCrossOrigin && (rt === 'media' || rt === 'xhr')) {
    requestHeaders['Sec-Fetch-Site'] = 'cross-site';
    requestHeaders['Sec-Fetch-Mode'] = rt === 'media' ? 'no-cors' : 'cors';
    requestHeaders['Sec-Fetch-Dest'] = rt === 'media' ? 'video' : 'empty';
  }

  if (!isNavigation && isCrossOrigin && !getHeaderIgnoreCase(requestHeaders, 'origin')) {
    requestHeaders['Origin'] = parsedPage.origin;
  }

  requestHeaders['User-Agent'] = BROWSER_USER_AGENT;
  requestHeaders['sec-ch-ua'] = BROWSER_CLIENT_HINT;
  requestHeaders['sec-ch-ua-mobile'] = '?0';
  requestHeaders['sec-ch-ua-platform'] = '"Windows"';
  if (!getHeaderIgnoreCase(requestHeaders, 'accept-language')) {
    requestHeaders['Accept-Language'] = getAcceptLanguage();
  }

  return requestHeaders;
}

function buildEmbedReferer(topUrl) {
  if (!topUrl) return '';
  try {
    return new URL(topUrl).origin + '/';
  } catch (e) {
    return topUrl;
  }
}

function injectEmbedBaseHref(html, targetUrl) {
  try {
    const baseHref = new URL(targetUrl).origin + '/';
    if (!/<base\s/i.test(html)) {
      return html.replace(/<head([^>]*)>/i, `<head$1><base href="${baseHref}">`);
    }
  } catch (e) {}
  return html;
}

function buildBrowserProxyUrl(targetUrl, referer) {
  const params = new URLSearchParams();
  params.set('url', targetUrl);
  if (referer) params.set('referer', referer);
  return `browser-proxy://fetch?${params.toString()}`;
}

function getEmbedProxyUrlFilters() {
  return ['*://*/*'];
}

function registerGuestEmbedProxy(session) {
  // Do not redirect subFrame navigations to browser-proxy:// — Chromium blocks custom
  // schemes in cross-origin iframes (net::ERR_BLOCKED_BY_CLIENT). Referer injection
  // for embed hosts is handled via CDP Fetch in setupGuestNetworkHooks.
  void session;
}

async function fetchEmbedDocument(targetUrl, referer) {
  const target = normalizeEmbedUrl(targetUrl);
  const refererCandidates = [];
  if (referer) {
    refererCandidates.push(referer, buildEmbedReferer(referer));
  }
  refererCandidates.push('');

  for (const ref of refererCandidates) {
    const headers = {
      'User-Agent': BROWSER_USER_AGENT,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': getAcceptLanguage()
    };
    if (ref) headers['Referer'] = ref;

    try {
      const response = await getGuestSession().fetch(target, { headers });
      if (!response.ok) continue;
      const html = await response.text();
      if (!html || html.length < 80) continue;
      return injectEmbedBaseHref(html, target);
    } catch (e) {
      continue;
    }
  }
  return null;
}

function getEmbedFetchPatterns() {
  const patterns = [];
  for (const hint of EMBED_PROXY_HOSTS) {
    if (hint.includes('.')) {
      patterns.push({ urlPattern: `*://${hint}/*`, requestStage: 'Request', resourceType: 'Document' });
      patterns.push({ urlPattern: `*://*.${hint}/*`, requestStage: 'Request', resourceType: 'Document' });
    } else {
      patterns.push({ urlPattern: `*://*${hint}*/*`, requestStage: 'Request', resourceType: 'Document' });
    }
  }
  return patterns;
}

function normalizeEmbedUrl(targetUrl) {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.hostname.includes('vidrame') && !parsed.searchParams.has('ap')) {
      parsed.searchParams.set('ap', '1');
      return parsed.toString();
    }
    return targetUrl;
  } catch (e) {
    return targetUrl;
  }
}

const hydratedIframeUrls = new Set();
const embedIframeFirstSeen = new Map();
const EMBED_SRCDOC_WAIT_MS = 3000;

function startEmbedIframeHydration(webContents) {
  const scan = async () => {
    if (!webContents || webContents.isDestroyed()) return;
    const pageUrl = webContents.getURL();
    if (!pageUrl.startsWith('http')) return;

    try {
      await webContents.executeJavaScript(`(() => {
        const embedHints = ['vidrame', 'vidmoly', 'vidplay', 'close.video', 'rapidvid', 'streamtape', 'dood', 'filemoon'];
        document.querySelectorAll('iframe[data-src]').forEach((ifr) => {
          if (ifr.dataset.ytEmbedHydrated === '1') return;
          const dataSrc = (ifr.getAttribute('data-src') || '').trim();
          const src = (ifr.getAttribute('src') || '').trim();
          if (!dataSrc || (src && !src.startsWith('about:'))) return;
          let absolute = dataSrc;
          try { absolute = new URL(dataSrc, location.href).href; } catch (e) { return; }
          if (!/^https?:\\/\\//i.test(absolute)) return;
          const host = (() => { try { return new URL(absolute).hostname; } catch (e) { return ''; } })();
          if (!embedHints.some((hint) => host.includes(hint))) return;
          ifr.src = absolute;
          ifr.dataset.ytEmbedHydrated = '1';
        });
      })`);
    } catch (e) {}
  };

  let scanTimer = null;
  let remainingScans = 0;

  const triggerScanCycle = (count = 4) => {
    remainingScans = count;
    if (!scanTimer) {
      scan();
      scanTimer = setInterval(() => {
        remainingScans--;
        if (remainingScans <= 0 || !webContents || webContents.isDestroyed()) {
          clearInterval(scanTimer);
          scanTimer = null;
          return;
        }
        scan();
      }, 800);
    }
  };

  webContents.on('did-finish-load', () => triggerScanCycle(4));
  webContents.on('did-navigate-in-page', () => triggerScanCycle(3));
  webContents.once('destroyed', () => {
    if (scanTimer) clearInterval(scanTimer);
  });
  triggerScanCycle(4);
}

function setupGuestNetworkHooks(webContents) {
  if (!webContents || webContents.isDestroyed()) return;
  const dbg = webContents.debugger;
  let fetchEnabled = false;

  const onFetchPaused = async (event, method, params) => {
    if (method !== 'Fetch.requestPaused') return;
    const { requestId, request } = params;
    const referer = getGuestPageUrl();
    if (!referer) {
      try { await dbg.sendCommand('Fetch.continueRequest', { requestId }); } catch (e) {}
      return;
    }
    try {
      const headers = Object.entries({ ...request.headers, Referer: referer })
        .map(([name, value]) => ({ name, value: String(value) }));
      await dbg.sendCommand('Fetch.continueRequest', { requestId, headers });
    } catch (e) {
      try { await dbg.sendCommand('Fetch.continueRequest', { requestId }); } catch (e2) {}
    }
  };

  dbg.on('message', onFetchPaused);

  const syncReferer = async () => {
    const referer = getGuestPageUrl();
    if (!referer) return;
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
      if (!fetchEnabled) {
        await dbg.sendCommand('Fetch.enable', { patterns: getEmbedFetchPatterns() });
        fetchEnabled = true;
      }
    } catch (e) {
      console.error('Guest network referer sync failed:', e.message);
    }
  };

  webContents.on('did-start-navigation', syncReferer);
  webContents.on('did-navigate-in-page', syncReferer);
  webContents.on('did-finish-load', syncReferer);
  webContents.once('destroyed', () => dbg.removeListener('message', onFetchPaused));
  syncReferer();
}

const MEDIA_EXTENSIONS = ['.mp4', '.mkv', '.mp3', '.aac', '.m3u8', '.mpd', '.webm', '.wav', '.ogg'];
const STATIC_NON_MEDIA_EXTENSIONS = ['.ts', '.m4s', '.cmfv', '.cmfa', '.vtt', '.srt', '.js', '.css', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.woff2', '.woff', '.json', '.ico'];
const MEDIA_MIME_TYPES = ['video/', 'audio/', 'application/x-mpegurl', 'application/vnd.apple.mpegurl', 'application/dash+xml'];
const FRAME_BLOCKING_HEADERS = new Set([
  'x-frame-options',
  'content-security-policy',
  'cross-origin-resource-policy',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy'
]);

function isMedia(urlStr, contentType) {
  if (!urlStr) return false;

  if (contentType) {
    const cType = contentType.toLowerCase();
    if (cType.includes('video/mp2t')) return false;
    if (cType.startsWith('text/') || cType.startsWith('image/') || cType.startsWith('font/') || cType.includes('application/javascript') || cType.includes('application/json')) {
      return false;
    }
    for (let i = 0; i < MEDIA_MIME_TYPES.length; i++) {
      if (cType.includes(MEDIA_MIME_TYPES[i])) return true;
    }
  }

  const qIdx = urlStr.indexOf('?');
  const hIdx = urlStr.indexOf('#');
  let endIdx = urlStr.length;
  if (qIdx !== -1) endIdx = qIdx;
  if (hIdx !== -1 && hIdx < endIdx) endIdx = hIdx;
  const cleanUrl = urlStr.slice(0, endIdx).toLowerCase();

  for (let i = 0; i < STATIC_NON_MEDIA_EXTENSIONS.length; i++) {
    const ext = STATIC_NON_MEDIA_EXTENSIONS[i];
    if (cleanUrl.endsWith(ext) || (ext === '.ts' && cleanUrl.endsWith('.ts/'))) return false;
  }

  for (let i = 0; i < MEDIA_EXTENSIONS.length; i++) {
    if (cleanUrl.endsWith(MEDIA_EXTENSIONS[i])) return true;
  }

  return false;
}

const MAX_CONCURRENT_MEDIA_PROBES = 2;
const MAX_QUEUED_MEDIA_PROBES = 8;
let activeMediaProbeCount = 0;
const pendingMediaProbes = [];

function clearPendingMediaProbes() {
  pendingMediaProbes.length = 0;
}

function enqueueMediaProbe(task) {
  if (activeMediaProbeCount >= MAX_CONCURRENT_MEDIA_PROBES) {
    if (pendingMediaProbes.length >= MAX_QUEUED_MEDIA_PROBES) return;
    pendingMediaProbes.push(task);
    return;
  }
  activeMediaProbeCount++;
  Promise.resolve()
    .then(task)
    .finally(() => {
      activeMediaProbeCount--;
      const next = pendingMediaProbes.shift();
      if (next) enqueueMediaProbe(next);
    });
}

ipcMain.on('browser-view-init', async (event, bounds) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  await ensureGuestSessionReady();
  if (!win || win.isDestroyed()) return;

  if (guestBrowserView && guestBrowserHooksVersion < GUEST_BROWSER_HOOKS_VERSION) {
    try {
      win.contentView.removeChildView(guestBrowserView);
      guestBrowserView.webContents.close();
    } catch (e) {}
    guestBrowserView = null;
  }

  if (!guestBrowserView) {
    guestBrowserView = new WebContentsView({
      webPreferences: {
        partition: GUEST_BROWSER_PARTITION,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        autoplayPolicy: 'no-user-gesture-required'
      }
    });
    
    guestBrowserView.webContents.setUserAgent(BROWSER_USER_AGENT);
    const guestSession = getGuestSession();
    guestSession.setUserAgent(BROWSER_USER_AGENT);
    
    win.contentView.addChildView(guestBrowserView);
    
    // There is no prompt to ask with, so a site only gets what is harmless to grant unasked. Camera,
    // microphone ('media'), location and notifications are refused; playing video needs none of them.
    guestSession.setPermissionRequestHandler((webContents, permission, callback) => {
      const allowed = ['fullscreen', 'pointerLock', 'clipboard-sanitized-write'];
      callback(allowed.includes(permission));
    });
    
    // Handle target="_blank" and window.open links by navigating in the same view
    guestBrowserView.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('http://') || url.startsWith('https://')) {
        guestBrowserView.webContents.loadURL(url);
      }
      return { action: 'deny' };
    });
    
    guestBrowserView.webContents.loadURL('https://www.google.com');
    
    const sendNav = (url) => {
      updateCachedGuestPageUrl(url);
      // The renderer clears its visible sniffer list on every navigation; reset the dedupe cache with it
      // so media that was already seen is reported again after navigating away and back.
      ctx.detectedMediaUrlCache.clear();
      clearPendingMediaProbes();
      if (!win.isDestroyed()) {
        win.webContents.send('browser-navigate', url);
      }
    };
    guestBrowserView.webContents.on('did-start-navigation', (e, url, isInPlace, isMainFrame) => {
      if (isMainFrame) updateCachedGuestPageUrl(url);
    });
    guestBrowserView.webContents.on('did-navigate', (e, url) => sendNav(url));
    // Embedded players and ads navigate inside their own frames; only the page itself belongs in the address bar
    guestBrowserView.webContents.on('did-navigate-in-page', (e, url, isMainFrame) => {
      if (isMainFrame) sendNav(url);
    });
    guestBrowserView.webContents.on('page-title-updated', (e, title) => {
      const url = guestBrowserView.webContents.getURL();
      const name = title.replace(/^\(\d+\)\s*/, '').replace(/\s+-\s+YouTube$/, '').trim();
      if (!isYoutubeVideoPage(url) || !name || name === 'YouTube' || win.isDestroyed()) return;
      win.webContents.send('media-detected', { url, title: name, contentType: 'page', pageUrl: url });
    });
    guestBrowserView.webContents.on('did-fail-load', (e, errorCode, description, url, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return; // -3: another navigation took over
      const html = buildLoadErrorHtml(url, description);
      guestBrowserView.webContents.executeJavaScript(`document.documentElement.innerHTML = ${JSON.stringify(html)}`).catch(() => {});
    });
    
    registerGuestEmbedProxy(guestSession);
    setupGuestNetworkHooks(guestBrowserView.webContents);
    startEmbedIframeHydration(guestBrowserView.webContents);
    
    if (!guestSessionHooksInstalled) {
      guestSessionHooksInstalled = true;
      guestSession.webRequest.onBeforeSendHeaders({ urls: ['*://*/*'] }, (details, callback) => {
        const incomingHeaders = { ...details.requestHeaders };
        if (getHeaderIgnoreCase(incomingHeaders, INTERNAL_FETCH_HEADER) !== undefined) {
          // media-preview:// fetch: send exactly what the protocol handler built, minus the marker
          deleteHeaderIgnoreCase(incomingHeaders, INTERNAL_FETCH_HEADER);
          if (internalRequestIds.size >= 500) internalRequestIds.delete(internalRequestIds.values().next().value);
          internalRequestIds.add(details.id);
          callback({ requestHeaders: incomingHeaders });
          return;
        }
        const requestHeaders = applyGuestBrowserHeaders(details, incomingHeaders);
        callback({ requestHeaders });
      });

      guestSession.webRequest.onErrorOccurred({ urls: ['*://*/*'] }, (details) => {
        internalRequestIds.delete(details.id);
      });

      guestSession.webRequest.onHeadersReceived({ urls: ['*://*/*'] }, (details, callback) => {
        if (internalRequestIds.has(details.id)) {
          internalRequestIds.delete(details.id);
          callback({ cancel: false });
          return;
        }
        const responseHeaders = { ...details.responseHeaders };

        // Video hosts sometimes refuse to be shown inside another page, so their own frames get that
        // lifted. Everything else stays exactly as the site sent it, the Access-Control-* headers above
        // all: people sign in to their accounts here. Writing our own let any page read the replies of
        // every other site, and next to the site's own header it broke the requests that were allowed.
        if (details.resourceType === 'subFrame' && isEmbedPlayerHost(hostnameOf(details.url))) {
          for (const key of Object.keys(responseHeaders)) {
            if (FRAME_BLOCKING_HEADERS.has(key.toLowerCase())) delete responseHeaders[key];
          }
        }

        // Inspect content-type for sniffer
        let contentType = '';
        for (const key of Object.keys(responseHeaders)) {
          if (key.toLowerCase() === 'content-type') {
            contentType = responseHeaders[key][0];
            break;
          }
        }

        const url = details.url;
        if (isMedia(url, contentType)) {
          const cleanBaseUrl = url.split('?')[0];
          if (!ctx.detectedMediaUrlCache.has(cleanBaseUrl)) {
            ctx.detectedMediaUrlCache.set(cleanBaseUrl, true);
            const activeWin = BrowserWindow.getAllWindows()[0] || win;
            if (activeWin && !activeWin.isDestroyed() && guestBrowserView && !guestBrowserView.webContents.isDestroyed()) {
              // Send immediately to UI
              const pageUrl = getGuestPageUrl();
              activeWin.webContents.send('media-detected', {
                url: url,
                title: guestBrowserView.webContents.getTitle() || 'Media Stream',
                contentType: contentType,
                pageUrl: pageUrl
              });

              if (!ctx.inFlightMediaProbes.has(cleanBaseUrl)) {
                ctx.inFlightMediaProbes.add(cleanBaseUrl);
                const headers = buildStreamRequestHeaders(pageUrl);

                enqueueMediaProbe(() => ctx.probeLocalVideo(url, headers).then(meta => {
                  ctx.inFlightMediaProbes.delete(cleanBaseUrl);
                  if (!activeWin.isDestroyed()) {
                    activeWin.webContents.send('media-probed', {
                      url: url,
                      width: meta.width || 0,
                      height: meta.height || 0,
                      duration: meta.duration || 0,
                      vcodec: meta.vcodec || 'Unknown',
                      fps: meta.fps || 0
                    });
                  }
                }).catch(err => {
                  ctx.inFlightMediaProbes.delete(cleanBaseUrl);
                  console.log('Background stream probe failed:', err.message);
                }));
              }
            }
          }
        }
        callback({ cancel: false, responseHeaders: responseHeaders });
      });
    }

    guestBrowserHooksVersion = GUEST_BROWSER_HOOKS_VERSION;
  }

  guestBrowserView.setBounds(bounds);
});

ipcMain.on('browser-view-load', (event, url) => {
  const targetUrl = toBrowserUrl(url);
  if (guestBrowserView && targetUrl) {
    guestBrowserView.webContents.loadURL(targetUrl).catch(err => {
      console.error('Failed to load url:', err);
    });
  }
});

ipcMain.handle('browser-clear-data', async () => {
  // Only the in-app browser's own partition is wiped; the app window's storage (defaultSession) is untouched.
  try {
    const ses = getGuestSession();
    await ses.clearStorageData();
    await ses.clearCache();
    ctx.detectedMediaUrlCache.clear();
    return true;
  } catch (err) {
    console.error('Failed to clear browser storage/cache data:', err);
    return false;
  }
});

ipcMain.on('browser-view-control', (event, action) => {
  if (guestBrowserView) {
    if (action === 'back' && guestBrowserView.webContents.canGoBack()) {
      guestBrowserView.webContents.goBack();
    } else if (action === 'forward' && guestBrowserView.webContents.canGoForward()) {
      guestBrowserView.webContents.goForward();
    } else if (action === 'reload') {
      guestBrowserView.webContents.reload();
    }
  }
  // Sent by the renderer's sniffer "Clear" button: forget what was already reported.
  if (action === 'clear-detected-media') {
    ctx.detectedMediaUrlCache.clear();
  }
});

ipcMain.on('browser-view-resize', (event, bounds) => {
  if (guestBrowserView) {
    guestBrowserView.setBounds(bounds);
  }
});

// A hidden page would play on, with nothing on screen to stop it. Embedded players sit in frames of their own.
function pauseGuestMedia() {
  const pause = "document.querySelectorAll('video, audio').forEach((media) => media.pause())";
  const { mainFrame } = guestBrowserView.webContents;
  for (const frame of (mainFrame && mainFrame.framesInSubtree) || []) {
    frame.executeJavaScript(pause).catch(() => {});
  }
}

ipcMain.on('browser-view-hide', () => {
  if (guestBrowserView) {
    guestBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    pauseGuestMedia();
  }
});

const STREAM_VIDEO_COPY_EXTENSIONS = ['.mp4', '.mkv', '.webm', '.mov', '.m4v'];
// Audio codec (as reported by ffprobe) -> container that can hold it with a plain stream copy.
const STREAM_AUDIO_COPY_CONTAINERS = {
  aac: '.m4a',
  mp3: '.mp3',
  opus: '.opus',
  vorbis: '.ogg',
  flac: '.flac'
};

// Picks the output container and codec args for a sniffed stream. Manifests (.m3u8 / .mpd) and unknown
// extensions must never be used as the output extension (a .mpd output makes ffmpeg write a DASH manifest
// plus chunk files instead of one media file).
function pickStreamOutput(url, isAudioOnly, acodec) {
  if (isAudioOnly) {
    const container = STREAM_AUDIO_COPY_CONTAINERS[String(acodec || '').toLowerCase()];
    if (container) {
      return { ext: container, codecArgs: ['-vn', '-c:a', 'copy'] };
    }
    // Unknown / incompatible audio codec: transcode so the result is always a valid, playable .mp3
    return { ext: '.mp3', codecArgs: ['-vn', '-c:a', 'libmp3lame', '-q:a', '2'] };
  }

  let urlExt = '';
  try {
    urlExt = path.extname(String(url || '').split('?')[0].split('#')[0]).toLowerCase();
  } catch (e) {}
  const ext = STREAM_VIDEO_COPY_EXTENSIONS.includes(urlExt) ? urlExt : '.mp4';
  return { ext, codecArgs: ['-c', 'copy'] };
}

ipcMain.on('download-media-stream', async (event, { url, title, contentType, pageUrl }) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!url || !/^https?:\/\//i.test(String(url))) {
    if (win && !win.isDestroyed()) win.webContents.send('download-error', '[STREAM] Invalid stream URL.');
    return;
  }
  const cancelToken = ctx.getDownloadCancelToken();
  const isAudioOnly = contentType && contentType.toLowerCase().startsWith('audio/');
  const targetDir = ctx.prepareDownloadFolder(win, '[STREAM]', isAudioOnly ? 'yt-audios' : 'yt-videos');
  if (!targetDir) return;

  let cleanTitle = ctx.sanitizeFilename(title || 'stream_download');

  if (win && !win.isDestroyed()) win.webContents.send('download-status', `[STREAM] Starting direct FFmpeg download...`);

  const ffmpegPath = ctx.getFfmpegPath();

  const headers = buildStreamRequestHeaders(pageUrl);
  try {
    const cookies = await getGuestSession().cookies.get({ url });
    if (cookies && cookies.length) {
      headers.push(`Cookie: ${cookies.map((c) => `${c.name}=${c.value}`).join('; ')}`);
    }
  } catch (e) {}

  let totalDuration = 0;
  let acodec = '';
  try {
    const meta = await ctx.probeLocalVideo(url, headers);
    totalDuration = meta.duration || 0;
    acodec = meta.acodec || '';
  } catch (err) {
    console.log('Stream probe failed (normal for live/some hosts):', err.message);
  }
  if (cancelToken !== ctx.getDownloadCancelToken()) return;

  const { ext, codecArgs } = pickStreamOutput(url, isAudioOnly, acodec);
  const needsAacAdtsToAsc = !isAudioOnly && ext === '.mp4' && String(url).toLowerCase().includes('.m3u8');

  let baseOut = path.join(targetDir, cleanTitle);
  let count = 0;
  let outputPath = `${baseOut}${ext}`;
  while (fs.existsSync(outputPath)) {
    count++;
    outputPath = `${baseOut}_${count}${ext}`;
  }

  const args = [
    '-y',
    '-headers', headers.join('\r\n') + '\r\n',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    '-i', url,
    ...codecArgs,
    ...(needsAacAdtsToAsc ? ['-bsf:a', 'aac_adtstoasc'] : []),
    outputPath
  ];

  let proc;
  try {
    proc = spawn(ffmpegPath, args, { windowsHide: true });
    ctx.registerProcess(proc, { isYtDlp: false, group: 'download' });
  } catch (err) {
    if (win && !win.isDestroyed()) win.webContents.send('download-error', `[STREAM] FFmpeg failed to start: ${err.message}`);
    return;
  }

  let stderr = '';
  let settled = false;
  let lastProgressAt = 0;
  let lastProgressPct = -1;

  proc.stderr.on('data', (data) => {
    const text = data.toString();
    stderr += text;
    if (stderr.length > 8192) stderr = stderr.slice(-8192);

    const now = Date.now();
    if (totalDuration > 0) {
      const progress = ctx.parseFfmpegProgress(text, totalDuration);
      if (progress !== null) {
        const pct = Math.round(progress);
        if (pct !== lastProgressPct && (now - lastProgressAt >= 100 || pct >= 100)) {
          lastProgressAt = now;
          lastProgressPct = pct;
          if (win && !win.isDestroyed()) win.webContents.send('download-progress', `[download]  ${pct}% of stream`);
        }
      }
    } else if (now - lastProgressAt >= 200) {
      const match = text.match(/time=\s*(\d{2}):(\d{2}):(\d{2})/);
      if (match) {
        lastProgressAt = now;
        if (win && !win.isDestroyed()) win.webContents.send('download-progress', `[download]  Copied ${match[1]}:${match[2]}:${match[3]} of media`);
      }
    }
  });

  proc.on('close', (code) => {
    if (settled) return;
    settled = true;
    if (!win || win.isDestroyed()) return;
    if (code === 0) {
      win.webContents.send('download-complete', {
        type: isAudioOnly ? 'stream-audio' : 'stream-video',
        url: url,
        status: 'Success',
        filePath: outputPath
      });
      if (ctx.settings.autoOpenFolder) {
        ctx.openFolderOrRevealItem(outputPath);
      }
    } else if (code === null || ctx.wasProcessStopped(proc)) {
      // Killed (user cancelled / channel switch) - the registry already notified the renderer
    } else {
      const detail = stderr.trim().split(/\r\n|\n|\r/).pop() || `FFmpeg ended with code ${code}.`;
      win.webContents.send('download-error', `[STREAM] ${/\b40[13]\b|forbidden|unauthorized/i.test(stderr)
        ? 'The site refused to hand out this stream. Play the video for a moment on the Browser tab, then try again.'
        : `The stream could not be saved. ${detail}`}`);
    }
  });

  proc.on('error', (err) => {
    if (settled) return;
    settled = true;
    if (win && !win.isDestroyed()) {
      win.webContents.send('download-error', `[STREAM] FFmpeg failed to start: ${err.message}`);
    }
  });
});

const PREVIEW_CORS_EXPOSE_HEADERS = 'Content-Length, Content-Range, Accept-Ranges, Content-Type, X-Upstream-Url';

function buildPreviewCorsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Range, Content-Type, Accept',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Expose-Headers': PREVIEW_CORS_EXPOSE_HEADERS,
    'Access-Control-Max-Age': '600'
  };
}

const PREVIEW_MAX_REDIRECTS = 8;

// Marks requests made by the media-preview handler so the guest session's sniffer / header hooks leave them alone
// (otherwise the app's own preview fetches would show up as "detected media").
const INTERNAL_FETCH_HEADER = 'X-YTGUI-Internal';
const internalRequestIds = new Set();

function isBlockedPrivateHost(urlStr) {
  try {
    const parsed = new URL(urlStr);
    if (!/^https?:$/i.test(parsed.protocol)) return true;
    const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!rawHost || rawHost === 'localhost' || rawHost.endsWith('.localhost')) return true;
    if (rawHost === '::1' || rawHost === '0:0:0:0:0:0:0:1' || rawHost === '::') return true;
    // Private IPv6 ranges. The ":" keeps ordinary names such as fcdn.example.com out of it.
    if (rawHost.includes(':') && /^(?:fc|fd|fe80)/.test(rawHost)) return true;
    const host = rawHost.startsWith('::ffff:') ? rawHost.slice(7) : rawHost;
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      if (a === 10 || a === 127 || a === 0) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
    }
    return false;
  } catch {
    return true;
  }
}

// Requests the media through the guest session (its cookies), following redirects by hand so the final URL is
// known: net.fetch / Session.fetch have no `session` option / no usable response.url, and hls.js needs the final
// URL to resolve relative playlist entries.
function requestRemotePreview(targetUrl, method, headers, signal) {
  if (isBlockedPrivateHost(targetUrl)) {
    return Promise.reject(new Error('Blocked private or invalid preview host'));
  }
  return new Promise((resolve, reject) => {
    let finalUrl = targetUrl;
    let hops = 0;
    let settled = false;
    const req = net.request({
      method,
      url: targetUrl,
      session: getGuestSession(),
      useSessionCookies: true,
      // Chromium refuses a request whose Referer goes beyond the default policy (ERR_BLOCKED_BY_CLIENT),
      // for example any Referer from an https page to an http file
      referrerPolicy: 'unsafe-url',
      redirect: 'manual'
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { req.abort(); } catch (e) {}
      reject(new Error('Preview request timed out'));
    }, 20000);
    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try { req.abort(); } catch (e) {}
      reject(new Error('Preview request aborted'));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    for (const [name, value] of Object.entries({ ...headers, [INTERNAL_FETCH_HEADER]: '1' })) {
      req.setHeader(name, value);
    }
    req.on('redirect', (statusCode, redirectMethod, redirectUrl) => {
      if (++hops > PREVIEW_MAX_REDIRECTS || !/^https?:\/\//i.test(redirectUrl) || isBlockedPrivateHost(redirectUrl)) {
        if (!settled) {
          settled = true;
          cleanup();
        }
        req.abort();
        reject(new Error('Too many redirects or unsupported redirect target'));
        return;
      }
      finalUrl = redirectUrl;
      req.followRedirect();
    });
    req.on('response', (res) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ res, finalUrl });
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    req.end();
  });
}

function getFirstHeader(headers, name) {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

// Re-wraps an upstream response for media-preview://, keeping the range semantics intact
// (206 + Content-Range / Accept-Ranges) so seeking works, and exposing the final upstream URL
// so hls.js can resolve relative playlist entries against the real origin.
function buildPreviewResponse(res, method, finalUrl) {
  const headers = new Headers(buildPreviewCorsHeaders());
  const encoded = Boolean(getFirstHeader(res.headers, 'content-encoding'));
  for (const name of ['content-type', 'content-range', 'accept-ranges', 'content-length']) {
    // the body is already decoded, so an encoded Content-Length would be wrong
    if (name === 'content-length' && encoded) continue;
    const value = getFirstHeader(res.headers, name);
    if (value) headers.set(name, value);
  }
  if (finalUrl) headers.set('X-Upstream-Url', finalUrl);
  const bodyless = method === 'HEAD' || [204, 205, 304].includes(res.statusCode);
  if (bodyless) res.resume();
  return new Response(bodyless ? null : Readable.toWeb(res), {
    status: res.statusCode,
    statusText: res.statusMessage,
    headers
  });
}

function registerMediaProtocols() {
  protocol.handle('media-preview', async (request) => {
    try {
      // The app window (file://) loads previews cross-origin (hls.js XHR), so CORS preflights land here too.
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: buildPreviewCorsHeaders() });
      }

      const parsed = new URL(request.url);
      const targetUrl = parsed.searchParams.get('url');
      const pageUrl = parsed.searchParams.get('pageUrl') || getGuestPageUrl();
      if (!targetUrl) {
        return new Response('Missing url parameter', { status: 400, headers: buildPreviewCorsHeaders() });
      }

      // Local Clipper sources and remuxed previews (allowed roots only): serve the file directly (with Range).
      // Do not attach the guest session / Referer — that breaks large file:// playback.
      if (targetUrl.startsWith('file:')) {
        let filePath;
        try {
          filePath = fs.realpathSync(fileURLToPath(targetUrl));
        } catch {
          return new Response('File not found or invalid file URL', { status: 404 });
        }
        const resolveRoot = (p) => {
          try { return fs.realpathSync(p); } catch { return path.normalize(p); }
        };
        const cmpPath = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
        const allowedRoots = [
          resolveRoot(app.getPath('userData')),
          resolveRoot(ctx.settings.downloadDir || app.getPath('downloads')),
          resolveRoot(app.getPath('temp'))
        ];
        const normFile = cmpPath(filePath);
        const allowedByRoot = allowedRoots.some((root) => {
          const normRoot = cmpPath(root);
          return normFile === normRoot || normFile.startsWith(normRoot + path.sep);
        });
        const allowedByRegistry = Boolean(ctx.allowedPreviewFiles && [...ctx.allowedPreviewFiles].some((p) => {
          try { return cmpPath(fs.realpathSync(p)) === normFile; } catch { return cmpPath(path.normalize(p)) === normFile; }
        }));
        if (!allowedByRoot && !allowedByRegistry) {
          return new Response('Forbidden local path', { status: 403 });
        }
        return net.fetch(pathToFileURL(filePath).href, { method: request.method, headers: request.headers });
      }

      if (!/^https?:\/\//i.test(targetUrl)) {
        return new Response('Unsupported url scheme', { status: 400, headers: buildPreviewCorsHeaders() });
      }
      if (isBlockedPrivateHost(targetUrl)) {
        return new Response('Forbidden host', { status: 403, headers: buildPreviewCorsHeaders() });
      }

      // Remote media is fetched through the in-app browser session (cookies) with the page as Referer.
      const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
      const fetchHeaders = { 'User-Agent': BROWSER_USER_AGENT };
      // The site is enough for hotlink checks; the rest of the address is nobody else's business
      if (pageUrl) fetchHeaders['Referer'] = buildEmbedReferer(pageUrl);
      const range = request.headers.get('range');
      if (range) fetchHeaders['Range'] = range;

      const { res, finalUrl } = await requestRemotePreview(targetUrl, method, fetchHeaders, request.signal);
      return buildPreviewResponse(res, method, finalUrl);
    } catch (err) {
      return new Response(err.message, { status: 500, headers: buildPreviewCorsHeaders() });
    }
  });
}


Object.defineProperty(ctx, 'guestBrowserView', {
  get() { return guestBrowserView; },
  set(v) { guestBrowserView = v; },
  enumerable: true,
  configurable: true
});
Object.defineProperty(ctx, 'guestBrowserHooksVersion', {
  get() { return guestBrowserHooksVersion; },
  set(v) { guestBrowserHooksVersion = v; },
  enumerable: true,
  configurable: true
});
ctx.BROWSER_USER_AGENT = BROWSER_USER_AGENT;
ctx.GUEST_BROWSER_HOOKS_VERSION = GUEST_BROWSER_HOOKS_VERSION;
ctx.GUEST_BROWSER_PARTITION = GUEST_BROWSER_PARTITION;
ctx.getGuestSession = getGuestSession;
ctx.ensureGuestSessionReady = ensureGuestSessionReady;
ctx.migrateDefaultSessionCookiesToGuest = migrateDefaultSessionCookiesToGuest;
ctx.pickStreamOutput = pickStreamOutput;
ctx.getGuestPageUrl = getGuestPageUrl;
ctx.buildStreamRequestHeaders = buildStreamRequestHeaders;
ctx.toBrowserUrl = toBrowserUrl;
ctx.isYoutubeVideoPage = isYoutubeVideoPage;
ctx.EMBED_PLAYER_HOST_HINTS = EMBED_PLAYER_HOST_HINTS;
ctx.EMBED_PROXY_HOSTS = EMBED_PROXY_HOSTS;
ctx.isEmbedPlayerHost = isEmbedPlayerHost;
ctx.isEmbedProxyHost = isEmbedProxyHost;
ctx.getHeaderIgnoreCase = getHeaderIgnoreCase;
ctx.deleteHeaderIgnoreCase = deleteHeaderIgnoreCase;
ctx.isNavigationResourceType = isNavigationResourceType;
ctx.refererMatchesParentSite = refererMatchesParentSite;
ctx.applyGuestBrowserHeaders = applyGuestBrowserHeaders;
ctx.buildEmbedReferer = buildEmbedReferer;
ctx.injectEmbedBaseHref = injectEmbedBaseHref;
ctx.buildBrowserProxyUrl = buildBrowserProxyUrl;
ctx.getEmbedProxyUrlFilters = getEmbedProxyUrlFilters;
ctx.registerGuestEmbedProxy = registerGuestEmbedProxy;
ctx.fetchEmbedDocument = fetchEmbedDocument;
ctx.getEmbedFetchPatterns = getEmbedFetchPatterns;
ctx.normalizeEmbedUrl = normalizeEmbedUrl;
ctx.hydratedIframeUrls = hydratedIframeUrls;
ctx.embedIframeFirstSeen = embedIframeFirstSeen;
ctx.EMBED_SRCDOC_WAIT_MS = EMBED_SRCDOC_WAIT_MS;
ctx.startEmbedIframeHydration = startEmbedIframeHydration;
ctx.setupGuestNetworkHooks = setupGuestNetworkHooks;
ctx.MEDIA_EXTENSIONS = MEDIA_EXTENSIONS;
ctx.MEDIA_MIME_TYPES = MEDIA_MIME_TYPES;
ctx.isMedia = isMedia;
ctx.registerMediaProtocols = registerMediaProtocols;
module.exports = { guestBrowserView, guestBrowserHooksVersion, BROWSER_USER_AGENT, GUEST_BROWSER_HOOKS_VERSION, GUEST_BROWSER_PARTITION, getGuestSession, ensureGuestSessionReady, migrateDefaultSessionCookiesToGuest, pickStreamOutput, getGuestPageUrl, buildStreamRequestHeaders, toBrowserUrl, isYoutubeVideoPage, isBlockedPrivateHost, EMBED_PLAYER_HOST_HINTS, EMBED_PROXY_HOSTS, isEmbedPlayerHost, isEmbedProxyHost, getHeaderIgnoreCase, deleteHeaderIgnoreCase, isNavigationResourceType, refererMatchesParentSite, applyGuestBrowserHeaders, buildEmbedReferer, injectEmbedBaseHref, buildBrowserProxyUrl, getEmbedProxyUrlFilters, registerGuestEmbedProxy, fetchEmbedDocument, getEmbedFetchPatterns, normalizeEmbedUrl, hydratedIframeUrls, embedIframeFirstSeen, EMBED_SRCDOC_WAIT_MS, startEmbedIframeHydration, setupGuestNetworkHooks, MEDIA_EXTENSIONS, MEDIA_MIME_TYPES, isMedia, registerMediaProtocols };
