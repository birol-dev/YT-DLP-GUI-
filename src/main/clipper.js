const { app, BrowserWindow, WebContentsView, ipcMain, shell, dialog, protocol, net, nativeImage, session, clipboard } = require('electron');
const path = require('path');
const { spawn, exec, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const fs = require('fs');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const ctx = require('./ctx');
const { extractStreamUrls } = require('./clipper-streams');
const { createLineSplitter, createOutputTracker } = require('./ytdlp-output');
const { parseFfmpegProgressLine, formatSectionProgressLine, isYtDlpStatusLine } = require('./twitch-helpers');

const PREVIEW_FORMAT =
  'bv*[vcodec^=avc1][height<=480]+ba[acodec^=mp4a]/bv*[vcodec^=avc1][height<=720]+ba[acodec^=mp4a]/bv*[vcodec^=avc1]+ba[acodec^=mp4a]/b[ext=mp4]/best[vcodec^=avc1]/best';


function toPlayablePreviewUrl(filePathOrFileUrl) {
  const href = String(filePathOrFileUrl || '');
  const fileUrl = href.startsWith('file:') ? href : pathToFileURL(href).href;
  return `media-preview://local/?url=${encodeURIComponent(fileUrl)}`;
}

function getClipperPreviewDir() {
  const dir = path.join(app.getPath('userData'), 'clipper-previews');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// "HH:MM:SS", "MM:SS" or plain seconds
function clockToSeconds(value) {
  if (value === null || value === undefined) return NaN;
  const str = String(value).trim();
  if (!str) return NaN;
  const parts = str.split(':');
  if (parts.length > 3) return NaN;
  let total = 0;
  for (const part of parts) {
    if (!/^\d+(?:\.\d+)?$/.test(part.trim())) return NaN;
    total = total * 60 + Number(part.trim());
  }
  return Number.isFinite(total) ? total : NaN;
}

// Remuxed previews are only a cache: keep the newest ones so the folder cannot grow forever.
const PREVIEW_CACHE_LIMIT = 10;
const DIRECT_INFO_CACHE_TTL_MS = 30 * 60 * 1000;
const inFlightPreviews = new Map();
const inFlightVideoInfo = new Map();

function getAllowedPreviewFiles() {
  if (!ctx.allowedPreviewFiles) ctx.allowedPreviewFiles = new Set();
  return ctx.allowedPreviewFiles;
}

async function pruneClipperPreviews(dir) {
  try {
    const names = await fs.promises.readdir(dir);
    const entries = await Promise.all(names.map(async (name) => {
      if (ctx.isTemporaryDownloadPath && ctx.isTemporaryDownloadPath(name)) return null;
      if (name.includes('.tmp_')) return null;
      const file = path.join(dir, name);
      try {
        const st = await fs.promises.stat(file);
        if (!st.isFile()) return null;
        return { file, mtime: st.mtimeMs };
      } catch {
        return null;
      }
    }));
    const files = entries.filter(Boolean).sort((a, b) => b.mtime - a.mtime);
    for (const { file } of files.slice(PREVIEW_CACHE_LIMIT)) {
      try { await fs.promises.unlink(file); } catch { /* still playing */ }
    }
  } catch (err) {
    console.error('Could not tidy the clipper previews:', err.message);
  }
}

function previewCacheKey(url) {
  return crypto.createHash('sha1').update(String(url)).digest('hex').slice(0, 20);
}

function getStreamExpiryMs(streamUrl) {
  try {
    const u = new URL(streamUrl);
    const exp = parseInt(u.searchParams.get('expire') || '', 10);
    if (Number.isFinite(exp) && exp > 1e9) return exp * 1000;
  } catch {}
  return 0;
}

async function buildRemuxedClipperPreview(cleanUrl) {
  const dir = getClipperPreviewDir();
  const key = previewCacheKey(cleanUrl);
  const outFile = path.join(dir, `${key}.mp4`);
  try {
    const st = fs.statSync(outFile);
    if (st.isFile() && st.size > 0) {
      return { playableUrl: toPlayablePreviewUrl(outFile), localFile: outFile };
    }
  } catch {}

  if (inFlightPreviews.has(key)) {
    return await inFlightPreviews.get(key);
  }

  const promise = (async () => {
    pruneClipperPreviews(dir).catch(() => {});
    const uniq = `${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
    const tempPrefix = `${key}.tmp_${uniq}`;
    const tempTemplate = path.join(dir, `${tempPrefix}.%(ext)s`);
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--concurrent-fragments', '8',
      '--no-mtime',
      '-f', PREVIEW_FORMAT,
      '--merge-output-format', 'mp4',
      '--force-overwrites',
      '--postprocessor-args', 'ffmpeg:-movflags +faststart',
      '-o', tempTemplate,
      '--',
      cleanUrl
    ];

    const cleanupTemps = async () => {
      try {
        const names = await fs.promises.readdir(dir);
        for (const name of names) {
          if (name.startsWith(tempPrefix)) {
            try { await fs.promises.unlink(path.join(dir, name)); } catch {}
          }
        }
      } catch {}
    };

    const result = await ctx.runYtDlpProcess(args, undefined, 180000, { group: 'probe' });
    if (result.code !== 0) {
      await cleanupTemps();
      const err = (result.stderr || result.stdout || 'preview remux failed').trim();
      throw new Error(err.slice(0, 500));
    }

    const names = await fs.promises.readdir(dir);
    const written = names.find((name) =>
      name.startsWith(tempPrefix + '.') &&
      !(ctx.isTemporaryDownloadPath && ctx.isTemporaryDownloadPath(name))
    );
    if (!written) {
      await cleanupTemps();
      throw new Error('preview remux produced no output file');
    }

    const writtenPath = path.join(dir, written);
    const ext = path.extname(written) || '.mp4';
    const finalFile = path.join(dir, `${key}${ext}`);
    try {
      await fs.promises.rename(writtenPath, finalFile);
    } catch {
      // If another process placed it or rename failed, use writtenPath directly
    }
    const targetFile = fs.existsSync(finalFile) ? finalFile : writtenPath;
    const st = await fs.promises.stat(targetFile);
    if (!(st.size > 0)) {
      await cleanupTemps();
      throw new Error('preview remux output is empty');
    }
    await cleanupTemps();
    return { playableUrl: toPlayablePreviewUrl(targetFile), localFile: targetFile };
  })().finally(() => {
    inFlightPreviews.delete(key);
  });

  inFlightPreviews.set(key, promise);
  return await promise;
}

if (ipcMain) {
  ipcMain.handle('fetch-video-info', async (event, url) => {
    if (ctx.ytDlpChannelSwitchInProgress) {
      return { success: false, error: 'A yt-dlp update or channel switch is currently in progress. Please try again in a moment.' };
    }
    if (!url || typeof url !== 'string' || !url.trim()) {
      return { success: false, error: 'Invalid URL provided.' };
    }

    const cleanUrl = url.trim();
    const cached = ctx.videoInfoCache.get(cleanUrl);
    if (cached && cached.streamUrl) {
      if (cached.previewMode === 'local') {
        try {
          const st = fs.statSync(cleanUrl);
          if (st.isFile() && st.mtimeMs === cached._mtimeMs && st.size === cached._size) {
            return cached;
          }
        } catch {}
      } else if (cached.previewMode === 'remux') {
        if (cached._localFile && fs.existsSync(cached._localFile)) {
          return cached;
        }
      } else {
        const now = Date.now();
        const notExpiredByUrl = !cached._expireAtMs || now < cached._expireAtMs - 60000;
        const notExpiredByTtl = cached._cachedAt && (now - cached._cachedAt) < DIRECT_INFO_CACHE_TTL_MS;
        if (notExpiredByUrl && notExpiredByTtl) {
          return cached;
        }
      }
      ctx.videoInfoCache.delete(cleanUrl);
    }

    // Support local media files in Clipper preview
    if (path.isAbsolute(cleanUrl) && fs.existsSync(cleanUrl)) {
      try {
        const st = fs.statSync(cleanUrl);
        if (st.isFile()) {
          const meta = await ctx.probeLocalVideo(cleanUrl);
          getAllowedPreviewFiles().add(path.resolve(cleanUrl));
          const fileName = path.basename(cleanUrl);
          const localResult = {
            success: true,
            title: fileName,
            duration: meta.duration || 0,
            thumbnail: '',
            streamUrl: toPlayablePreviewUrl(cleanUrl),
            previewMode: 'local',
            _mtimeMs: st.mtimeMs,
            _size: st.size
          };
          ctx.videoInfoCache.set(cleanUrl, localResult);
          return localResult;
        }
      } catch (e) {
        // Continue to yt-dlp fallback
      }
    }

    if (inFlightVideoInfo.has(cleanUrl)) {
      return await inFlightVideoInfo.get(cleanUrl);
    }

    const fetchPromise = (async () => {
      // Fetch video metadata & available formats
      let result = await ctx.runYtDlpProcess(['--no-playlist', '--no-warnings', '--dump-json', '--', cleanUrl]);

      if (result.code !== 0 && /playlist/i.test(result.stderr || '')) {
        result = await ctx.runYtDlpProcess(['--playlist-items', '1', '--no-warnings', '--dump-json', '--', cleanUrl]);
      }

      if (result.code !== 0) {
        return { success: false, error: result.stderr || 'Failed to fetch video information.' };
      }

      const firstLine = String(result.stdout || '').split(/\r?\n/).find((l) => l.trim().startsWith('{')) || result.stdout;
      let parsed;
      try {
        parsed = JSON.parse(firstLine);
      } catch (e) {
        return { success: false, error: 'JSON parse error: ' + e.message };
      }

      if (parsed.is_live || parsed.live_status === 'is_live') {
        return { success: false, error: 'Live streams cannot be clipped until the broadcast ends.' };
      }

      const { streamUrl, audioUrl } = extractStreamUrls(parsed);
      let finalStreamUrl = streamUrl;
      let previewMode = finalStreamUrl ? 'direct' : 'none';
      let localFile = '';

      // Hybrid fallback: remux H.264+AAC locally if direct stream was not extracted
      if (!finalStreamUrl) {
        try {
          const remux = await buildRemuxedClipperPreview(cleanUrl);
          finalStreamUrl = remux.playableUrl;
          localFile = remux.localFile;
          previewMode = 'remux';
        } catch (remuxErr) {
          finalStreamUrl = '';
          previewMode = 'unavailable';
          console.error('Clipper preview remux failed:', remuxErr.message);
        }
      }

      const infoResult = {
        success: true,
        title: parsed.title || 'Unknown Video',
        duration: parsed.duration || 0,
        thumbnail: parsed.thumbnail || (parsed.thumbnails && parsed.thumbnails.length > 0 ? parsed.thumbnails[parsed.thumbnails.length - 1].url : ''),
        streamUrl: finalStreamUrl,
        audioUrl: audioUrl || '',
        previewMode,
        _cachedAt: Date.now(),
        _expireAtMs: previewMode === 'direct' ? getStreamExpiryMs(finalStreamUrl) : 0,
        _localFile: localFile
      };

      if (finalStreamUrl) {
        ctx.videoInfoCache.set(cleanUrl, infoResult);
      }
      return infoResult;
    })().finally(() => {
      inFlightVideoInfo.delete(cleanUrl);
    });

    inFlightVideoInfo.set(cleanUrl, fetchPromise);
    return await fetchPromise;
  });

  ipcMain.on('download-clip', async (event, payload) => {
  const { url, quality, startTime, endTime, format } = payload || {};
  const win = BrowserWindow.fromWebContents(event.sender);
  if (ctx.isYtDlpSwitchInProgress(win, 'download-error')) return;

  const send = (channel, data) => {
    if (typeof ctx.safeSend === 'function') ctx.safeSend(win, channel, data);
    else if (win && !win.isDestroyed()) win.webContents.send(channel, data);
  };

  if (!url || typeof url !== 'string' || !url.trim()) {
    send('download-error', '[CLIP] Invalid URL provided.');
    return;
  }

  const startSec = clockToSeconds(startTime);
  const endSec = clockToSeconds(endTime);
  const clipLength = endSec - startSec;
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || !(clipLength > 0)) {
    send('download-error', '[CLIP] The end of the clip must be after its start.');
    return;
  }

  const cancelToken = typeof ctx.getDownloadCancelToken === 'function' ? ctx.getDownloadCancelToken() : null;
  const baseDir = ctx.settings.downloadDir || app.getPath('downloads');
  const isAudio = format === 'audio';
  const subDir = isAudio ? 'yt-audios' : 'yt-videos';
  const videoDir = path.join(baseDir, subDir);
  
  if (!fs.existsSync(videoDir)) fs.mkdirSync(videoDir, { recursive: true });

  const outPath = path.join(videoDir, '%(title).100B_clip_%(section_start)s_%(section_end)s.%(ext)s');
  const sectionStr = `*${startTime}-${endTime}`;
  const safeQuality = parseInt(quality, 10) || 1080;
  const runtimePrefix = typeof ctx.getYtDlpRuntimePrefixArgs === 'function' ? ctx.getYtDlpRuntimePrefixArgs() : [];
  const hasFfmpegLoc = runtimePrefix.includes('--ffmpeg-location');
  
  let args = [...runtimePrefix];
  let formatLabel = '';

  if (isAudio) {
    const audioFormat = ctx.settings.audioFormat || 'mp3';
    formatLabel = audioFormat.toUpperCase();
    args.push(
      '-f', 'bestaudio',
      '-x',
      '--audio-format', audioFormat
    );
    if (audioFormat === 'mp3') {
      args.push('--audio-quality', '0');
    }
  } else {
    const videoFormat = ctx.settings.videoFormat || 'mp4';
    formatLabel = videoFormat.toUpperCase();
    let formatStr = '';
    let mergeFormat = '';

    if (videoFormat === 'webm') {
      formatStr = `bestvideo[ext=webm][height<=${safeQuality}]+bestaudio[ext=webm]/best[ext=webm][height<=?${safeQuality}]/best[height<=?${safeQuality}]/best`;
      mergeFormat = 'webm';
    } else if (videoFormat === 'mkv') {
      formatStr = `bestvideo[height<=${safeQuality}]+bestaudio/best[height<=?${safeQuality}]/best`;
      mergeFormat = 'mkv';
    } else {
      formatStr = `bestvideo[vcodec^=avc1][height<=${safeQuality}]+bestaudio[ext=m4a]/best[ext=mp4][height<=?${safeQuality}]/best[height<=?${safeQuality}]/best`;
      mergeFormat = 'mp4';
    }
    
    args.push(
      '-f', formatStr,
      '--merge-output-format', mergeFormat
    );
  }

  args.push(
    '--no-playlist', // clip this video, not every video of the list the link came from
    '--concurrent-fragments', '8',
    '--download-sections', sectionStr
  );
  if (!isAudio) {
    args.push('--force-keyframes-at-cuts');
  }
  args.push(
    '-o', outPath,
    '--no-mtime'
  );

  if (!hasFfmpegLoc && fs.existsSync(ctx.localFfmpeg)) {
    args.push('--ffmpeg-location', ctx.localBinDir);
  }

  args.push('--', url.trim());
  const finalArgs = await ctx.appendYtDlpCookieArgs(args);
  if ((cancelToken !== null && ctx.getDownloadCancelToken && cancelToken !== ctx.getDownloadCancelToken()) || ctx.ytDlpChannelSwitchInProgress) {
    return;
  }

  send('download-status', `[CLIP ${isAudio ? 'AUDIO' : 'VIDEO'}] Starting download for section ${startTime}-${endTime} in ${formatLabel} format...`);
  
  const ytDlpPath = ctx.getYtDlpPath();
  const downloadStartedAt = Date.now();
  let ytProcess;
  try {
    ytProcess = spawn(ytDlpPath, finalArgs, { windowsHide: true });
  } catch (err) {
    send('download-error', `[CLIP ${isAudio ? 'AUDIO' : 'VIDEO'}] Failed to start yt-dlp: ${err.message}`);
    return;
  }
  ctx.registerYtDlpProcess(ytProcess);
  const throttledProgress = ctx.createThrottledProgressSender(win, 'download-progress', 50);
  const output = createOutputTracker();
  let finalPath = '';
  let stderrTail = '';
  let settled = false;

  ytProcess.on('error', (err) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    send('download-error', `[CLIP ${isAudio ? 'AUDIO' : 'VIDEO'}] Failed to start yt-dlp: ${err.message}`);
  });
  // FFmpeg fetches the section, so there is no percentage: turn its time= stats into one and leave
  // out the rest of its chatter.
  const handleLine = (line) => {
    const stats = parseFfmpegProgressLine(line);
    if (stats) {
      const progressLine = formatSectionProgressLine(stats, clipLength);
      if (progressLine) throttledProgress.push(progressLine);
    } else if (isYtDlpStatusLine(line)) {
      throttledProgress.push(line.trim());
    }
  };
  const stdoutLines = createLineSplitter(handleLine);
  const stderrLines = createLineSplitter(handleLine);
  ytProcess.stdout.on('data', (data) => {
    output.push(data);
    stdoutLines.push(data);
  });
  ytProcess.stderr.on('data', (data) => {
    stderrTail = (stderrTail + data.toString()).slice(-4096);
    stderrLines.push(data);
  });
  
  ytProcess.on('close', (code, signal) => {
    if (settled) return;
    settled = true;
    stdoutLines.end();
    stderrLines.end();
    throttledProgress.flush();
    if (code === 0) {
      const finished = output.end();
      finalPath = ctx.resolveFinalDownloadPath(finished.filePath, videoDir, downloadStartedAt);
      send('download-complete', { type: isAudio ? 'clip-audio' : 'clip', url: url.trim(), status: 'Success', filePath: finalPath, alreadyExisted: finished.existed });
      if (ctx.settings.autoOpenFolder && finalPath) {
        ctx.openFolderOrRevealItem(finalPath);
      }
    }
    else {
      const clipLabel = `[CLIP ${isAudio ? 'AUDIO' : 'VIDEO'}]`;
      const tailLine = stderrTail.trim().split(/\r?\n/).filter(Boolean).pop() || '';
      ctx.reportAbnormalDownloadExit(
        win,
        ytProcess,
        code,
        signal,
        clipLabel,
        `${clipLabel} Download failed with code ${code}${tailLine ? `: ${tailLine}` : ''}`
      );
    }
  });
});
}

function setHeaderIgnoreCase(headers, name, value) {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
  headers[name] = value;
}

function registerClipperPreviewHeaders() {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['*://*.googlevideo.com/*', '*://*.youtube.com/*'] },
    (details, callback) => {
      const requestHeaders = { ...details.requestHeaders };
      setHeaderIgnoreCase(requestHeaders, 'Referer', 'https://www.youtube.com/');
      setHeaderIgnoreCase(requestHeaders, 'Origin', 'https://www.youtube.com');
      callback({ requestHeaders });
    }
  );

  session.defaultSession.webRequest.onHeadersReceived(
    { urls: ['*://*.googlevideo.com/*', '*://*.youtube.com/*'] },
    (details, callback) => {
      const responseHeaders = { ...details.responseHeaders };
      setHeaderIgnoreCase(responseHeaders, 'Access-Control-Allow-Origin', ['*']);
      setHeaderIgnoreCase(responseHeaders, 'Access-Control-Allow-Headers', ['Range, Content-Range, Content-Length, Accept, Origin, Referer, Content-Type, Authorization']);
      setHeaderIgnoreCase(responseHeaders, 'Access-Control-Allow-Methods', ['GET, HEAD, OPTIONS']);
      setHeaderIgnoreCase(responseHeaders, 'Access-Control-Expose-Headers', ['Content-Length, Content-Range, Accept-Ranges']);
      callback({ responseHeaders });
    }
  );
}


ctx.registerClipperPreviewHeaders = registerClipperPreviewHeaders;
ctx.extractStreamUrls = extractStreamUrls;
module.exports = { registerClipperPreviewHeaders, extractStreamUrls };
