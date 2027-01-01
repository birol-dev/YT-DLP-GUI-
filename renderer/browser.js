import { appendLog, hideDownloadCompleteCard, startDownloadIndicator } from './download.js';
import { state } from './state.js';
import { secondsToHHMMSS } from './time.js';
import { escapeHtml, safeHttpUrl } from './html.js';

// ==========================================
// Browser Tab & Media Sniffer Logic
// ==========================================

const detectedMediaList = [];
const mediaMap = new Map();

export function getPlaceholderBounds() {
  const placeholder = document.getElementById('browser-view-placeholder');
  if (!placeholder) return { x: 0, y: 0, width: 0, height: 0 };
  const rect = placeholder.getBoundingClientRect();
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height)
  };
}

let resizeRafId = 0;
function scheduleBrowserViewResize() {
  if (resizeRafId) return;
  resizeRafId = requestAnimationFrame(() => {
    resizeRafId = 0;
    const modal = document.getElementById('media-preview-modal');
    if (modal && modal.classList.contains('active')) return;
    const activeTab = document.querySelector('.nav-btn.active');
    if (activeTab && activeTab.dataset.tab === 'browser-tab') {
      window.electronAPI.browserViewResize(getPlaceholderBounds());
    }
  });
}

const browserPlaceholderEl = document.getElementById('browser-view-placeholder');
if (browserPlaceholderEl && typeof ResizeObserver === 'function') {
  const browserResizeObserver = new ResizeObserver(() => scheduleBrowserViewResize());
  browserResizeObserver.observe(browserPlaceholderEl);
} else {
  window.addEventListener('resize', scheduleBrowserViewResize);
}

// Browser control elements
const btnBrowserBack = document.getElementById('btn-browser-back');
const btnBrowserForward = document.getElementById('btn-browser-forward');
const btnBrowserReload = document.getElementById('btn-browser-reload');
const browserAddressBar = document.getElementById('browser-address-bar');
const btnBrowserGo = document.getElementById('btn-browser-go');

const btnSnifferDetected = document.getElementById('btn-sniffer-detected');
const snifferCount = document.getElementById('sniffer-count');
const snifferMediaSidebar = document.getElementById('sniffer-media-sidebar');
const snifferMediaList = document.getElementById('sniffer-media-list');
const btnSnifferClear = document.getElementById('btn-sniffer-clear');

if (btnBrowserBack) {
  btnBrowserBack.addEventListener('click', () => {
    window.electronAPI.browserViewControl('back');
  });
}

if (btnBrowserForward) {
  btnBrowserForward.addEventListener('click', () => {
    window.electronAPI.browserViewControl('forward');
  });
}

if (btnBrowserReload) {
  btnBrowserReload.addEventListener('click', () => {
    window.electronAPI.browserViewControl('reload');
  });
}

export function loadAddressBarUrl() {
  if (browserAddressBar) {
    const url = browserAddressBar.value.trim();
    if (url) {
      window.electronAPI.browserViewLoad(url);
    }
  }
}

if (btnBrowserGo) {
  btnBrowserGo.addEventListener('click', loadAddressBarUrl);
}

if (browserAddressBar) {
  browserAddressBar.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      loadAddressBarUrl();
    }
  });
}

function clearSnifferMedia() {
  detectedMediaList.length = 0;
  mediaMap.clear();
  if (snifferMediaList) snifferMediaList.textContent = '';
  updateSnifferChrome();
}

// Listen to browser navigation changes to update address bar input value
window.electronAPI.onBrowserNavigate((url) => {
  if (browserAddressBar) {
    browserAddressBar.value = url;
  }
  // Clear sniffed media on navigation to a new page
  clearSnifferMedia();
});

// Toggle Sniffer Sidebar
if (btnSnifferDetected) {
  btnSnifferDetected.addEventListener('click', () => {
    if (snifferMediaSidebar) {
      const isVisible = snifferMediaSidebar.style.display === 'flex';
      snifferMediaSidebar.style.display = isVisible ? 'none' : 'flex';
      scheduleBrowserViewResize();
    }
  });
}

// Clear all detected media
if (btnSnifferClear) {
  btnSnifferClear.addEventListener('click', () => {
    clearSnifferMedia();
    // Also reset the main-process dedupe cache, otherwise already-seen media would never be reported again
    window.electronAPI.browserViewControl('clear-detected-media');
  });
}

export function getUrlDomain(urlStr) {
  try {
    const url = new URL(urlStr);
    return url.hostname.toLowerCase();
  } catch (e) {
    return '';
  }
}

const SNIFFER_BADGE_STYLE = 'padding: 1px 4px; font-size: 0.6rem;';
const SNIFFER_PRIMARY_BADGE_STYLE = 'padding: 1px 4px; font-size: 0.6rem; background-color: hsl(var(--primary) / 0.15); color: hsl(var(--primary)); border: 1px solid hsl(var(--primary) / 0.3); font-weight: 600;';
const SNIFFER_SECONDARY_BADGE_STYLE = 'padding: 1px 4px; font-size: 0.6rem; background-color: hsl(var(--secondary)); border: 1px solid hsl(var(--border)); color: hsl(var(--foreground)); font-weight: 600;';

// A video page that is downloaded by its address (YouTube), not a media file
function isPageItem(media) {
  return media.contentType === 'page';
}

// Builds the badge row for a sniffed media item. Every interpolated value comes from the guest page
// or the probe and is escaped before it reaches innerHTML.
function buildSnifferBadgesHtml(media) {
  if (isPageItem(media)) return `<span class="badge" style="${SNIFFER_BADGE_STYLE}">Video on this page</span>`;
  const isAudio = Boolean(media.contentType && media.contentType.toLowerCase().startsWith('audio/'));
  const isHls = String(media.url || '').includes('.m3u8');
  const badgeText = isHls ? 'HLS Stream' : (isAudio ? 'Audio' : 'Video');

  let resolutionText = '';
  let durationText = '';
  let codecText = '';

  if (media.width && media.height) {
    resolutionText = `<span class="badge" style="${SNIFFER_PRIMARY_BADGE_STYLE}">${escapeHtml(`${media.width}x${media.height}`)}</span>`;
  }
  if (media.duration) {
    durationText = `<span class="badge" style="${SNIFFER_SECONDARY_BADGE_STYLE}">${escapeHtml(secondsToHHMMSS(media.duration))}</span>`;
  } else if (isHls) {
    durationText = `<span class="badge" style="${SNIFFER_SECONDARY_BADGE_STYLE}">Live / Adaptive</span>`;
  }
  if (media.vcodec && media.vcodec !== 'Unknown') {
    codecText = `<span class="badge" style="${SNIFFER_SECONDARY_BADGE_STYLE}">${escapeHtml(media.vcodec)}</span>`;
  }

  return `
          <span class="badge" style="${SNIFFER_BADGE_STYLE}">${escapeHtml(badgeText)}</span>
          ${resolutionText}
          ${durationText}
          ${codecText}
        `;
}

function updateSnifferChrome() {
  if (!snifferCount || !btnSnifferDetected) return;
  const count = detectedMediaList.length;
  snifferCount.textContent = count;

  if (count > 0) {
    btnSnifferDetected.style.display = 'inline-flex';
  } else {
    btnSnifferDetected.style.display = 'none';
    if (snifferMediaSidebar && snifferMediaSidebar.style.display !== 'none') {
      snifferMediaSidebar.style.display = 'none';
      scheduleBrowserViewResize();
    }
  }
}

function getSnifferDisplayTitle(media) {
  let displayTitle = media.title || 'Media Stream';
  if (isPageItem(media)) return displayTitle;
  try {
    const cleanUrl = media.url.split('?')[0].split('#')[0];
    const filename = cleanUrl.substring(cleanUrl.lastIndexOf('/') + 1);
    if (filename && filename.includes('.')) {
      displayTitle = filename;
    }
  } catch (e) {}
  return displayTitle;
}

function createSnifferItemElement(media) {
  const item = document.createElement('div');
  item.className = 'sniffer-media-item';
  item.dataset.mediaUrl = media.url;

  const isAudio = media.contentType && media.contentType.toLowerCase().startsWith('audio/');
  const iconSvg = isAudio
    ? `<div class="sniffer-icon audio" style="color: hsl(var(--accent-cyan)); margin-right: 6px; display: flex; align-items: center;"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg></div>`
    : `<div class="sniffer-icon video" style="color: hsl(var(--primary)); margin-right: 6px; display: flex; align-items: center;"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"/><rect width="15" height="14" x="1" y="5" rx="2" ry="2"/></svg></div>`;

  const displayTitle = getSnifferDisplayTitle(media);
  const safeTitle = escapeHtml(displayTitle);
  const safeUrl = escapeHtml(media.url);

  item.innerHTML = `
      ${iconSvg}
      <div class="sniffer-media-info" style="flex: 1; min-width: 0;">
        <span class="sniffer-media-title" title="${safeTitle}" style="font-weight: 600; display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.8rem;">${safeTitle}</span>
        <div class="sniffer-media-meta" style="display: flex; flex-wrap: wrap; gap: 4px; align-items: center; margin-top: 4px; margin-bottom: 4px;">
${buildSnifferBadgesHtml(media)}
        </div>
        <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 170px; display: block; font-size: 0.65rem; color: hsl(var(--muted-foreground));" title="${safeUrl}">${safeUrl}</span>
      </div>
      <div class="sniffer-media-actions" style="display: flex; gap: 4px; align-items: center;">
        <button class="sniffer-action-btn btn-preview" title="Preview Stream" style="display: flex; align-items: center; justify-content: center; width: 1.65rem; height: 1.65rem; padding: 0; background-color: hsl(var(--secondary)); border: 1px solid hsl(var(--border)); border-radius: 4px; color: hsl(var(--foreground)); cursor: pointer;">
          <svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 3 20 12 6 3"/></svg>
        </button>
        <button class="sniffer-action-btn btn-dl" title="Download Media" style="display: flex; align-items: center; justify-content: center; width: 1.65rem; height: 1.65rem; padding: 0; background-color: hsl(var(--secondary)); border: 1px solid hsl(var(--border)); border-radius: 4px; color: hsl(var(--foreground)); cursor: pointer;">
          <svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>
        </button>
        <button class="sniffer-action-btn btn-copy" title="Copy URL" style="display: flex; align-items: center; justify-content: center; width: 1.65rem; height: 1.65rem; padding: 0; background-color: hsl(var(--secondary)); border: 1px solid hsl(var(--border)); border-radius: 4px; color: hsl(var(--foreground)); cursor: pointer;">
          <svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
        </button>
      </div>
    `;

  const btnPreview = item.querySelector('.btn-preview');
  const btnDl = item.querySelector('.btn-dl');
  const btnCopy = item.querySelector('.btn-copy');

  if (btnPreview && isPageItem(media)) btnPreview.remove(); // it is playing right there
  else if (btnPreview) {
    btnPreview.addEventListener('click', () => {
      const latest = mediaMap.get(media.url)?.media || media;
      playPreview(latest.url, getSnifferDisplayTitle(latest), latest);
    });
  }

  if (btnDl) {
    btnDl.addEventListener('click', () => {
      const latest = mediaMap.get(media.url)?.media || media;
      const pageUrl = browserAddressBar ? browserAddressBar.value.trim() : '';
      const domain = getUrlDomain(pageUrl);

      if (state.isDownloading) {
        appendLog('[⚠️ Warning] A download is already in progress. Concurrent downloads are disabled.', 'log-warn');
        btnDl.title = 'A download is already in progress';
        return;
      }

      if (domain && (domain.includes('youtube.com') || domain.includes('youtu.be') || domain.includes('instagram.com'))) {
        if (domain.includes('instagram.com')) {
          hideDownloadCompleteCard('instagram');
          startDownloadIndicator('Downloading Instagram video...', {
            url: pageUrl,
            type: 'ig-video',
            badge: `INSTAGRAM • ${(state.currentSettings.videoFormat || 'mp4').toUpperCase()}`,
            title: latest.title || pageUrl
          });
          window.electronAPI.downloadInstagram({ url: pageUrl, format: 'video' });
          const igBtn = document.querySelector('.nav-btn[data-tab="instagram-tab"]');
          if (igBtn) igBtn.click();
        } else {
          hideDownloadCompleteCard('video');
          const quality = state.currentSettings.defaultQuality || '1080';
          startDownloadIndicator('Downloading video...', {
            url: pageUrl,
            type: 'video',
            quality,
            badge: `VIDEO • ${quality}P ${(state.currentSettings.videoFormat || 'mp4').toUpperCase()}`,
            title: latest.title || pageUrl
          });
          window.electronAPI.downloadVideo({ url: pageUrl, quality, noPlaylist: true });
          const downloadsBtn = document.querySelector('.nav-btn[data-tab="video-tab"]');
          if (downloadsBtn) downloadsBtn.click();
        }
      } else {
        const isAudioStream = Boolean(latest.contentType && latest.contentType.toLowerCase().startsWith('audio/'));
        const streamTarget = isAudioStream ? 'audio' : 'video';
        hideDownloadCompleteCard(streamTarget);
        startDownloadIndicator('Downloading media stream...', {
          url: latest.url,
          type: isAudioStream ? 'stream-audio' : 'stream-video',
          badge: isAudioStream ? 'STREAM • AUDIO' : 'STREAM • VIDEO',
          title: latest.title || latest.url
        });
        window.electronAPI.downloadMediaStream({
          url: latest.url,
          title: latest.title,
          contentType: latest.contentType,
          pageUrl: latest.pageUrl || pageUrl
        });

        const targetBtn = document.querySelector(`.nav-btn[data-tab="${isAudioStream ? 'audio-tab' : 'video-tab'}"]`);
        if (targetBtn) targetBtn.click();
      }
    });
  }

  if (btnCopy) {
    btnCopy.addEventListener('click', () => {
      navigator.clipboard.writeText(media.url).then(() => {
        const prevTitle = btnCopy.title;
        btnCopy.title = 'Copied!';
        setTimeout(() => { btnCopy.title = prevTitle; }, 1500);
      }).catch(err => {
        console.error('Failed to copy text:', err);
      });
    });
  }

  return item;
}

export function updateSnifferUI() {
  if (!snifferCount || !btnSnifferDetected || !snifferMediaList) return;
  updateSnifferChrome();

  const frag = document.createDocumentFragment();
  for (const media of detectedMediaList) {
    let entry = mediaMap.get(media.url);
    if (!entry) {
      entry = { media, itemEl: createSnifferItemElement(media) };
      mediaMap.set(media.url, entry);
    }
    frag.appendChild(entry.itemEl);
  }
  snifferMediaList.textContent = '';
  snifferMediaList.appendChild(frag);
}

window.electronAPI.onMediaDetected((media) => {
  // Only ever surface plain http(s) media URLs
  if (!media || !safeHttpUrl(media.url)) return;
  if (mediaMap.has(media.url)) return;
  detectedMediaList.unshift(media);
  const itemEl = createSnifferItemElement(media);
  mediaMap.set(media.url, { media, itemEl });
  if (snifferMediaList) {
    snifferMediaList.prepend(itemEl);
  }
  updateSnifferChrome();
});

window.electronAPI.onMediaProbed((probedData) => {
  const entry = mediaMap.get(probedData.url);
  if (!entry) return;
  const updated = {
    ...entry.media,
    width: probedData.width,
    height: probedData.height,
    duration: probedData.duration,
    vcodec: probedData.vcodec,
    fps: probedData.fps
  };
  entry.media = updated;
  const idx = detectedMediaList.findIndex(item => item.url === probedData.url);
  if (idx !== -1) detectedMediaList[idx] = updated;

  const metaContainer = entry.itemEl?.querySelector('.sniffer-media-meta');
  if (metaContainer) {
    metaContainer.innerHTML = buildSnifferBadgesHtml(updated);
  }
});

// Clear browser storage data and cache
const btnBrowserClear = document.getElementById('btn-browser-clear');
if (btnBrowserClear) {
  btnBrowserClear.addEventListener('click', async () => {
    if (confirm("Clear the in-app browser's cache, cookies, and site data? You will be signed out of sites you logged in to here, and yt-dlp will lose those cookies. The app's own settings and history are not affected.")) {
      const success = await window.electronAPI.browserClearData();
      if (success) {
        clearSnifferMedia();
        window.electronAPI.browserViewControl('reload');
      } else {
        appendLog('[Browser] Failed to clear browser data.', 'log-warn');
      }
    }
  });
}

// Media Preview Modal Player Logic
let activeHls = null;
let hlsLoadPromise = null;
let previewGeneration = 0;
const HLS_JS_VERSION = '1.7.4';
const HLS_JS_URL = `https://cdn.jsdelivr.net/npm/hls.js@${HLS_JS_VERSION}/dist/hls.min.js`;
const HLS_JS_INTEGRITY = 'sha384-p9vgU/7IYJWd3I4STrtqxqR/2cAQlhIX7D/HrTnIMEjjcUox165b7se7sxmm3zDg';

export function buildMediaPreviewSrc(url, pageUrl) {
  const params = new URLSearchParams();
  params.set('url', url);
  if (pageUrl) params.set('pageUrl', pageUrl);
  return `media-preview://fetch?${params.toString()}`;
}

export function restoreBrowserViewIfActive() {
  const activeTab = document.querySelector('.nav-btn.active');
  if (activeTab && activeTab.dataset.tab === 'browser-tab') {
    setTimeout(() => {
      window.electronAPI.browserViewInit(getPlaceholderBounds());
    }, 50);
  }
}

// hls.js loader that routes every manifest / playlist / segment / key request through media-preview://,
// so the main process fetches them with the in-app browser session (cookies) and the page's Referer.
// hls.js resolves relative playlist URIs against the response URL, so the real upstream URL is put back
// on the context and response before hls.js sees them.
export function createMediaPreviewHlsLoader(Hls, pageUrl) {
  const BaseLoader = Hls.DefaultConfig.loader;
  return class MediaPreviewLoader extends BaseLoader {
    load(context, config, callbacks) {
      const realUrl = context.url;
      if (!/^https?:\/\//i.test(realUrl || '')) {
        super.load(context, config, callbacks);
        return;
      }
      context.url = buildMediaPreviewSrc(realUrl, pageUrl);
      const restore = () => { context.url = realUrl; };
      super.load(context, config, {
        onSuccess: (response, stats, ctxt, networkDetails) => {
          restore();
          let upstreamUrl = realUrl;
          try {
            const finalUrl = networkDetails && networkDetails.getResponseHeader
              ? networkDetails.getResponseHeader('X-Upstream-Url')
              : '';
            if (safeHttpUrl(finalUrl)) upstreamUrl = finalUrl;
          } catch (e) {}
          callbacks.onSuccess({ ...response, url: upstreamUrl }, stats, ctxt, networkDetails);
        },
        onError: (error, ctxt, networkDetails, stats) => {
          restore();
          callbacks.onError(error, ctxt, networkDetails, stats);
        },
        onTimeout: (stats, ctxt, networkDetails) => {
          restore();
          callbacks.onTimeout(stats, ctxt, networkDetails);
        },
        onAbort: callbacks.onAbort
          ? (stats, ctxt, networkDetails) => {
            restore();
            callbacks.onAbort(stats, ctxt, networkDetails);
          }
          : undefined,
        onProgress: callbacks.onProgress
          ? (stats, ctxt, data, networkDetails) => callbacks.onProgress(stats, ctxt, data, networkDetails)
          : undefined
      });
    }
  };
}

export function loadHlsJs() {
  if (window.Hls) return Promise.resolve();
  if (hlsLoadPromise) return hlsLoadPromise;
  hlsLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = HLS_JS_URL;
    script.integrity = HLS_JS_INTEGRITY;
    script.crossOrigin = 'anonymous';
    script.onload = () => resolve();
    script.onerror = () => {
      hlsLoadPromise = null;
      reject(new Error('Failed to load hls.js from CDN'));
    };
    document.head.appendChild(script);
  });
  return hlsLoadPromise;
}

export async function playPreview(url, title, mediaMeta = {}) {
  const modal = document.getElementById('media-preview-modal');
  const video = document.getElementById('preview-video-player');
  const errorBox = document.getElementById('preview-player-error');
  const errorDetails = document.getElementById('preview-error-details');
  const titleEl = document.getElementById('preview-title');
  const metaUrl = document.getElementById('preview-meta-url');
  const metaRes = document.getElementById('preview-meta-res');
  const metaDuration = document.getElementById('preview-meta-duration');
  const metaCodec = document.getElementById('preview-meta-codec');

  if (!modal || !video) return;

  const gen = ++previewGeneration;
  const latestMeta = mediaMap.get(url)?.media || mediaMeta || {};

  // Clean up previous instances
  if (activeHls) {
    activeHls.destroy();
    activeHls = null;
  }
  video.removeAttribute('src');
  video.load();

  titleEl.textContent = title || 'Media Preview';
  metaUrl.textContent = url;
  metaUrl.title = url;
  
  metaRes.textContent = (latestMeta.width && latestMeta.height) ? `${latestMeta.width}x${latestMeta.height}` : 'Unknown';
  metaDuration.textContent = latestMeta.duration ? secondsToHHMMSS(latestMeta.duration) : 'Live / Adaptive';
  metaCodec.textContent = (latestMeta.vcodec && latestMeta.vcodec !== 'Unknown') ? latestMeta.vcodec : 'Unknown';

  errorBox.style.display = 'none';
  modal.classList.add('active');

  window.electronAPI.browserViewHide();

  const pageUrl = latestMeta.pageUrl || (browserAddressBar ? browserAddressBar.value.trim() : '');

  const isHls = url.includes('.m3u8');
  if (isHls) {
    try {
      await loadHlsJs();
      if (gen !== previewGeneration || !modal.classList.contains('active')) return;
      if (!window.Hls.isSupported()) {
        throw new Error('HLS is not supported in this browser environment');
      }
      activeHls = new window.Hls({
        loader: createMediaPreviewHlsLoader(window.Hls, pageUrl)
      });
      activeHls.loadSource(url);
      activeHls.attachMedia(video);
      activeHls.on(window.Hls.Events.ERROR, function (event, data) {
        if (gen !== previewGeneration) return;
        if (data.fatal) {
          console.error('Fatal HLS error:', data);
          errorBox.style.display = 'flex';
          errorDetails.textContent = `HLS playback error: ${data.type} (${data.details})`;
        }
      });
    } catch (err) {
      if (gen !== previewGeneration) return;
      errorBox.style.display = 'flex';
      errorDetails.textContent = err.message;
    }
  } else {
    video.src = buildMediaPreviewSrc(url, pageUrl);
    video.onerror = () => {
      if (gen !== previewGeneration) return;
      errorBox.style.display = 'flex';
      errorDetails.textContent = 'Standard HTML5 media playback failed. The URL might be forbidden or format unsupported.';
    };
  }
}

// Media Preview Modal Close Controls
const btnPreviewClose = document.getElementById('btn-preview-close');
const mediaPreviewModal = document.getElementById('media-preview-modal');
if (btnPreviewClose && mediaPreviewModal) {
  const closeFn = () => {
    previewGeneration++;
    mediaPreviewModal.classList.remove('active');
    const video = document.getElementById('preview-video-player');
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    if (activeHls) {
      activeHls.destroy();
      activeHls = null;
    }
    restoreBrowserViewIfActive();
  };
  btnPreviewClose.addEventListener('click', closeFn);
  mediaPreviewModal.addEventListener('click', (e) => {
    if (e.target === mediaPreviewModal) {
      closeFn();
    }
  });
}
