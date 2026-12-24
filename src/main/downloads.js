const { app, BrowserWindow, WebContentsView, ipcMain, shell, dialog, protocol, net, nativeImage, session, clipboard } = require('electron');
const path = require('path');
const { spawn, exec, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const fs = require('fs');
const https = require('https');
const os = require('os');
const ctx = require('./ctx');
const { isTemporaryDownloadPath, createOutputTracker } = require('./ytdlp-output');

function safeSend(win, channel, payload) {
  if (win && !win.isDestroyed()) {
    try { win.webContents.send(channel, payload); } catch (e) {}
  }
}

function findNewestCompletedFile(dirPath, startedAtMs) {
  try {
    if (!fs.existsSync(dirPath)) return '';

    const minModifiedAt = startedAtMs - 2000;
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    let newestPath = '';
    let newestMtime = minModifiedAt;

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry.isFile()) continue;
      const fileName = entry.name;
      if (isTemporaryDownloadPath(fileName)) continue;

      const fullPath = path.join(dirPath, fileName);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs >= newestMtime) {
          newestMtime = stat.mtimeMs;
          newestPath = fullPath;
        }
      } catch (e) {}
    }

    return newestPath;
  } catch (err) {
    console.error('Failed to resolve newest completed file:', err);
    return '';
  }
}

function resolveFinalDownloadPath(candidatePath, downloadDir, startedAtMs) {
  const cleanPath = (candidatePath || '').trim().replace(/^"|"$/g, '');
  if (cleanPath && !isTemporaryDownloadPath(cleanPath) && fs.existsSync(cleanPath)) {
    return cleanPath;
  }

  return findNewestCompletedFile(downloadDir, startedAtMs) || cleanPath;
}

// The shared Cancel button (#btn-cancel-download) represents the Downloader, Clipper, Twitch,
// browser-sniffer and Divider-import downloads ('download') and the Divider's divide job ('divide').
// Other work (Music Finder scan, GIF export, background probes) and other apps' yt-dlp.exe are left alone.
const DOWNLOAD_CANCEL_GROUPS = ['download', 'divide'];
let downloadCancelToken = 0;

ipcMain.handle('cancel-download', async (event) => {
  downloadCancelToken += 1;
  const win = BrowserWindow.fromWebContents(event.sender);
  await ctx.stopAllBlockingTasks(win, 'user cancelled download', {
    groups: DOWNLOAD_CANCEL_GROUPS,
    // Always reset the download UI, even if the process had already exited
    alwaysNotify: ['download']
  });
  return { ok: true };
});

// A child killed on purpose (user cancel / channel switch) must not surface as "failed with code null".
// The registry already told the renderer (download-error), so only log a clean status here.
// A null exit code that this app did not cause (external kill / crash) still reports an error so the UI never hangs.
function reportAbnormalDownloadExit(win, proc, code, signal, label, failureMessage) {
  if (ctx.wasProcessStopped(proc)) {
    safeSend(win, 'download-status', `${label} Download cancelled.`);
  } else if (code === null) {
    safeSend(win, 'download-error', `${label} Download was interrupted${signal ? ` (${signal})` : ''}.`);
  } else {
    safeSend(win, 'download-error', failureMessage);
  }
}

ipcMain.handle('copy-to-clipboard', async (_event, text) => {
  if (typeof text === 'string') {
    clipboard.writeText(text);
    return true;
  }
  return false;
});

async function buildVideoDownloadArgs({ url, quality, outPath }) {
  const videoFormat = ctx.settings.videoFormat || 'mp4';
  let formatStr = '';
  let mergeFormat = '';

  // The fallbacks honour the chosen quality too; "<=?" also accepts formats with no known height.
  if (videoFormat === 'webm') {
    formatStr = `bestvideo[ext=webm][height<=${quality}]+bestaudio[ext=webm]/best[ext=webm][height<=?${quality}]/best[height<=?${quality}]/best`;
    mergeFormat = 'webm';
  } else if (videoFormat === 'mkv') {
    formatStr = `bestvideo[height<=${quality}]+bestaudio/best[height<=?${quality}]/best`;
    mergeFormat = 'mkv';
  } else {
    // Default: mp4 (H.264 + M4A) for After Effects/Premiere Pro compatibility
    formatStr = `bestvideo[vcodec^=avc1][height<=${quality}]+bestaudio[ext=m4a]/best[ext=mp4][height<=?${quality}]/best[height<=?${quality}]/best`;
    mergeFormat = 'mp4';
  }
  
  const runtimePrefix = typeof ctx.getYtDlpRuntimePrefixArgs === 'function' ? ctx.getYtDlpRuntimePrefixArgs() : [];
  const hasFfmpegLoc = runtimePrefix.includes('--ffmpeg-location');
  const args = [
    ...runtimePrefix,
    '-f', formatStr,
    '--merge-output-format', mergeFormat,
    '--concurrent-fragments', '8',
    '-o', outPath,
    '--no-mtime',
  ];

  if (!hasFfmpegLoc && fs.existsSync(ctx.localFfmpeg)) {
    args.push('--ffmpeg-location', ctx.localBinDir);
  }

  args.push('--', url);
  return await ctx.appendYtDlpCookieArgs(args);
}

ipcMain.handle('probe-playlist', async (_event, url) => {
  if (ctx.ytDlpChannelSwitchInProgress) {
    throw new Error('A yt-dlp update or channel switch is currently in progress. Please try again in a moment.');
  }

  if (!url || typeof url !== 'string') {
    return { isPlaylist: false, playlistCount: 0, title: '' };
  }

  const cleanUrl = url.trim();
  const cached = ctx.probePlaylistCache.get(cleanUrl);
  if (cached) {
    return cached;
  }

  const inflightKey = `playlist:${cleanUrl}`;
  if (ctx.inFlightProbes.has(inflightKey)) {
    return await ctx.inFlightProbes.get(inflightKey);
  }

  const probePromise = (async () => {
    const result = await ctx.runYtDlpProcess([
      '--flat-playlist',
      '--dump-single-json',
      '--no-warnings',
      '--',
      url
    ]);

    if (result.code !== 0) {
      const isLikelyPlaylist = /[?&]list=/.test(url) || /youtube\.com\/playlist/i.test(url);
      return { isPlaylist: isLikelyPlaylist, playlistCount: 0, title: '' };
    }

    try {
      const parsed = JSON.parse(result.stdout);
      const playlistCount = parsed.playlist_count || parsed.n_entries || 0;
      const isPlaylist = parsed._type === 'playlist' || playlistCount > 1;
      const probeRes = {
        isPlaylist,
        playlistCount: isPlaylist ? playlistCount : 0,
        title: parsed.title || parsed.playlist_title || ''
      };
      ctx.probePlaylistCache.set(cleanUrl, probeRes);
      return probeRes;
    } catch {
      const isLikelyPlaylist = /[?&]list=/.test(url) || /youtube\.com\/playlist/i.test(url);
      return { isPlaylist: isLikelyPlaylist, playlistCount: 0, title: '' };
    }
  })().finally(() => {
    ctx.inFlightProbes.delete(inflightKey);
  });

  ctx.inFlightProbes.set(inflightKey, probePromise);
  return await probePromise;
});

ipcMain.on('download-video', async (event, payload) => {
  const { url, quality } = payload || {};
  const win = BrowserWindow.fromWebContents(event.sender);
  if (ctx.isYtDlpSwitchInProgress(win, 'download-error')) return;
  if (!url || typeof url !== 'string' || !url.trim()) {
    safeSend(win, 'download-error', '[VIDEO] Invalid URL.');
    return;
  }
  const cancelToken = downloadCancelToken;

  const baseDir = ctx.settings.downloadDir || app.getPath('downloads');
  const videoDir = path.join(baseDir, 'yt-videos');
  
  if (!fs.existsSync(videoDir)) fs.mkdirSync(videoDir, { recursive: true });

  const outPath = path.join(videoDir, '%(title)s.%(ext)s');
  const args = await buildVideoDownloadArgs({ url, quality, outPath });
  if (cancelToken !== downloadCancelToken || ctx.ytDlpChannelSwitchInProgress) return;
  const videoFormat = ctx.settings.videoFormat || 'mp4';

  safeSend(win, 'download-status', `[VIDEO] Starting download in ${videoFormat.toUpperCase()} format for ${url}...`);
  
  const ytDlpPath = ctx.getYtDlpPath();
  const downloadStartedAt = Date.now();
  const ytProcess = spawn(ytDlpPath, args, { windowsHide: true });
  ctx.registerYtDlpProcess(ytProcess);
  const throttledProgress = ctx.createThrottledProgressSender(win, 'download-progress', 50);
  const output = createOutputTracker();
  let finalPath = '';
  let settled = false;

  ytProcess.on('error', (err) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    safeSend(win, 'download-error', `[VIDEO] Failed to start yt-dlp: ${err.message}`);
  });
  ytProcess.stdout.on('data', (data) => {
    const text = data.toString();
    throttledProgress.push(text);
    output.push(text);
  });
  ytProcess.stderr.on('data', (data) => throttledProgress.push(data.toString()));
  ytProcess.on('close', (code, signal) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    if (code === 0) {
      const finished = output.end();
      finalPath = resolveFinalDownloadPath(finished.filePath, videoDir, downloadStartedAt);
      safeSend(win, 'download-complete', { type: 'video', url, status: 'Success', filePath: finalPath, alreadyExisted: finished.existed });
      if (ctx.settings.autoOpenFolder && finalPath) {
        ctx.openFolderOrRevealItem(finalPath);
      }
    }
    else reportAbnormalDownloadExit(win, ytProcess, code, signal, '[VIDEO]', `[VIDEO] Download failed with code ${code}`);
  });
});

ipcMain.on('download-audio', async (event, payload) => {
  const { url } = payload || {};
  const win = BrowserWindow.fromWebContents(event.sender);
  if (ctx.isYtDlpSwitchInProgress(win, 'download-error')) return;
  if (!url || typeof url !== 'string' || !url.trim()) {
    safeSend(win, 'download-error', '[AUDIO] Invalid URL.');
    return;
  }
  const cancelToken = downloadCancelToken;

  const baseDir = ctx.settings.downloadDir || app.getPath('downloads');
  const audioDir = path.join(baseDir, 'yt-audios');
  
  if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });

  const outPath = path.join(audioDir, '%(title)s.%(ext)s');
  
  // Dynamic audio format selection based on settings
  const audioFormat = ctx.settings.audioFormat || 'mp3';
  const runtimePrefix = typeof ctx.getYtDlpRuntimePrefixArgs === 'function' ? ctx.getYtDlpRuntimePrefixArgs() : [];
  const hasFfmpegLoc = runtimePrefix.includes('--ffmpeg-location');
  
  const args = [
    ...runtimePrefix,
    '-f', 'bestaudio',
    '-x',
    '--audio-format', audioFormat,
    '--concurrent-fragments', '8',
  ];

  if (audioFormat === 'mp3') {
    // Add VBR quality 0 for highest MP3 compression quality
    args.push('--audio-quality', '0');
  }

  args.push(
    '-o', outPath,
    '--no-mtime'
  );

  if (!hasFfmpegLoc && fs.existsSync(ctx.localFfmpeg)) {
    args.push('--ffmpeg-location', ctx.localBinDir);
  }

  args.push('--', url);
  const finalArgs = await ctx.appendYtDlpCookieArgs(args);
  if (cancelToken !== downloadCancelToken || ctx.ytDlpChannelSwitchInProgress) return;

  safeSend(win, 'download-status', `[AUDIO] Starting extraction to ${audioFormat.toUpperCase()} format for ${url}...`);
  
  const ytDlpPath = ctx.getYtDlpPath();
  const downloadStartedAt = Date.now();
  const ytProcess = spawn(ytDlpPath, finalArgs, { windowsHide: true });
  ctx.registerYtDlpProcess(ytProcess);
  const throttledProgress = ctx.createThrottledProgressSender(win, 'download-progress', 50);
  const output = createOutputTracker();
  let finalPath = '';
  let settled = false;

  ytProcess.on('error', (err) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    safeSend(win, 'download-error', `[AUDIO] Failed to start yt-dlp: ${err.message}`);
  });
  ytProcess.stdout.on('data', (data) => {
    const text = data.toString();
    throttledProgress.push(text);
    output.push(text);
  });
  ytProcess.stderr.on('data', (data) => throttledProgress.push(data.toString()));
  ytProcess.on('close', (code, signal) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    if (code === 0) {
      const finished = output.end();
      finalPath = resolveFinalDownloadPath(finished.filePath, audioDir, downloadStartedAt);
      safeSend(win, 'download-complete', { type: 'audio', url, status: 'Success', filePath: finalPath, alreadyExisted: finished.existed });
      if (ctx.settings.autoOpenFolder && finalPath) {
        ctx.openFolderOrRevealItem(finalPath);
      }
    }
    else reportAbnormalDownloadExit(win, ytProcess, code, signal, '[AUDIO]', `[AUDIO] Download failed with code ${code}`);
  });
});

ipcMain.on('download-subtitles', async (event, payload) => {
  const { url, lang } = payload || {};
  const win = BrowserWindow.fromWebContents(event.sender);
  if (ctx.isYtDlpSwitchInProgress(win, 'download-error')) return;
  if (!url || typeof url !== 'string' || !url.trim()) {
    safeSend(win, 'download-error', '[SUBS] Invalid URL.');
    return;
  }
  const cancelToken = downloadCancelToken;

  const baseDir = ctx.settings.downloadDir || app.getPath('downloads');
  const subsDir = path.join(baseDir, 'yt-subs');
  
  if (!fs.existsSync(subsDir)) fs.mkdirSync(subsDir, { recursive: true });

  const outPath = path.join(subsDir, '%(title)s.%(ext)s');
  
  const subLang = lang || 'en';
  
  const args = [
    '--write-subs',
    '--write-auto-subs',
  ];

  if (subLang === 'all') {
    args.push('--all-subs');
  } else {
    // Strictly scope subtitles to requested language to avoid 100+ auto-translated sub requests (en-de, etc.) that cause HTTP 429
    args.push('--sub-langs', `${subLang},${subLang}-orig,${subLang}-${subLang},^${subLang}(?:-[A-Za-z]{2})?$`);
  }

  args.push(
    '--skip-download',
    '-o', outPath,
    '--no-mtime',
    '--compat-options', 'no-live-chat',
    '--no-abort-on-error'
  );

  if (fs.existsSync(ctx.localFfmpeg)) {
    args.push('--ffmpeg-location', ctx.localBinDir);
  }

  args.push('--', url);
  const finalArgs = await ctx.appendYtDlpCookieArgs(args);
  if (cancelToken !== downloadCancelToken || ctx.ytDlpChannelSwitchInProgress) return;

  safeSend(win, 'download-status', `[SUBS] Starting download for ${url}...`);
  
  const ytDlpPath = ctx.getYtDlpPath();
  const downloadStartedAt = Date.now();
  const ytProcess = spawn(ytDlpPath, finalArgs, { windowsHide: true });
  ctx.registerYtDlpProcess(ytProcess);
  const throttledProgress = ctx.createThrottledProgressSender(win, 'download-progress', 50);
  const output = createOutputTracker();
  let finalPath = '';
  let settled = false;

  ytProcess.on('error', (err) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    safeSend(win, 'download-error', `[SUBS] Failed to start yt-dlp: ${err.message}`);
  });
  ytProcess.stdout.on('data', (data) => {
    const text = data.toString();
    throttledProgress.push(text);
    output.push(text);
  });
  ytProcess.stderr.on('data', (data) => throttledProgress.push(data.toString()));
  ytProcess.on('close', (code, signal) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    if (ctx.wasProcessStopped(ytProcess)) {
      reportAbnormalDownloadExit(win, ytProcess, code, signal, '[SUBS]', '');
      return;
    }
    const finished = output.end();
    finalPath = resolveFinalDownloadPath(finished.filePath, subsDir, downloadStartedAt);
    const hasSubtitleFile = !!(finalPath && fs.existsSync(finalPath));
    if (code === 0 || hasSubtitleFile) {
      if (!hasSubtitleFile) {
        safeSend(win, 'download-error', `[SUBS] No subtitles were found for the selected language (${subLang}).`);
      } else {
        safeSend(win, 'download-complete', { type: 'subtitles', url, status: 'Success', filePath: finalPath, alreadyExisted: finished.existed });
        if (ctx.settings.autoOpenFolder && finalPath) {
          ctx.openFolderOrRevealItem(finalPath);
        }
      }
    }
    else reportAbnormalDownloadExit(win, ytProcess, code, signal, '[SUBS]', `[SUBS] Download failed with code ${code}`);
  });
});

// Every post of an account has the same title ("Video by <user>"). Without the id a second download
// finds the first file, reports "already downloaded" and hands back the wrong video.
const INSTAGRAM_FILE_NAME = '%(title).120B [%(id)s].%(ext)s';

ipcMain.on('download-instagram', async (event, payload) => {
  let { url, format } = payload || {};
  const win = BrowserWindow.fromWebContents(event.sender);
  if (ctx.isYtDlpSwitchInProgress(win, 'download-error')) return;
  if (!url || typeof url !== 'string' || !url.trim()) {
    safeSend(win, 'download-error', '[INSTAGRAM] Invalid URL.');
    return;
  }
  const cancelToken = downloadCancelToken;

  url = ctx.normalizeInstagramUrl(url);
  await ctx.syncYtDlpChannel(win, { ensureLocal: true });
  if (cancelToken !== downloadCancelToken || ctx.ytDlpChannelSwitchInProgress) return;

  const baseDir = ctx.settings.downloadDir || app.getPath('downloads');
  const runtimePrefix = typeof ctx.getYtDlpRuntimePrefixArgs === 'function' ? ctx.getYtDlpRuntimePrefixArgs() : [];
  const hasFfmpegLoc = runtimePrefix.includes('--ffmpeg-location');
  
  let outPath = '';
  let args = [];
  let subFolder = '';
  
  if (format === 'audio') {
    subFolder = 'ig-audios';
    const audioDir = path.join(baseDir, subFolder);
    if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });
    outPath = path.join(audioDir, INSTAGRAM_FILE_NAME);
    
    const audioFormat = ctx.settings.audioFormat || 'mp3';
    args = [
      ...runtimePrefix,
      '-f', 'bestaudio',
      '-x',
      '--audio-format', audioFormat,
      '--concurrent-fragments', '8',
    ];
    if (audioFormat === 'mp3') {
      args.push('--audio-quality', '0');
    }
  } else {
    subFolder = 'ig-videos';
    const videoDir = path.join(baseDir, subFolder);
    if (!fs.existsSync(videoDir)) fs.mkdirSync(videoDir, { recursive: true });
    outPath = path.join(videoDir, INSTAGRAM_FILE_NAME);
    
    const videoFormat = ctx.settings.videoFormat || 'mp4';
    let formatStr = '';
    let mergeFormat = '';

    if (videoFormat === 'webm') {
      formatStr = `bestvideo[ext=webm]+bestaudio[ext=webm]/best[ext=webm]/best`;
      mergeFormat = 'webm';
    } else if (videoFormat === 'mkv') {
      formatStr = `bestvideo+bestaudio/best`;
      mergeFormat = 'mkv';
    } else {
      // mp4
      formatStr = `bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best`;
      mergeFormat = 'mp4';
    }
    
    args = [
      ...runtimePrefix,
      '-f', formatStr,
      '--merge-output-format', mergeFormat,
      '--concurrent-fragments', '8',
    ];
  }
  
  args.push(
    '-o', outPath,
    '--no-mtime'
  );
  
  if (!hasFfmpegLoc && fs.existsSync(ctx.localFfmpeg)) {
    args.push('--ffmpeg-location', ctx.localBinDir);
  }
  
  args.push('--', url);
  const finalArgs = await ctx.appendYtDlpCookieArgs(args);
  if (cancelToken !== downloadCancelToken || ctx.ytDlpChannelSwitchInProgress) return;
  
  const label = format === 'audio' ? 'AUDIO' : 'VIDEO';
  safeSend(win, 'download-status', `[INSTAGRAM ${label}] Starting download in ${format === 'audio' ? (ctx.settings.audioFormat || 'mp3').toUpperCase() : (ctx.settings.videoFormat || 'mp4').toUpperCase()} format for ${url}...`);
  
  const ytDlpPath = ctx.getYtDlpPath();
  const downloadStartedAt = Date.now();
  const ytProcess = spawn(ytDlpPath, finalArgs, { windowsHide: true });
  ctx.registerYtDlpProcess(ytProcess);
  const throttledProgress = ctx.createThrottledProgressSender(win, 'download-progress', 50);
  const output = createOutputTracker();
  let finalPath = '';
  let stderrOutput = '';
  let settled = false;

  ytProcess.on('error', (err) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    safeSend(win, 'download-error', `[INSTAGRAM ${label}] Failed to start yt-dlp: ${err.message}`);
  });
  
  ytProcess.stdout.on('data', (data) => {
    const text = data.toString();
    throttledProgress.push(text);
    output.push(text);
  });
  ytProcess.stderr.on('data', (data) => {
    const text = data.toString();
    stderrOutput = (stderrOutput + text).slice(-8192);
    throttledProgress.push(text);
  });
  ytProcess.on('close', (code, signal) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    if (code === 0) {
      const type = format === 'audio' ? 'ig-audio' : 'ig-video';
      const finished = output.end();
      finalPath = resolveFinalDownloadPath(finished.filePath, path.join(baseDir, subFolder), downloadStartedAt);
      safeSend(win, 'download-complete', { type, url, status: 'Success', filePath: finalPath, alreadyExisted: finished.existed });
      if (ctx.settings.autoOpenFolder && finalPath) {
        ctx.openFolderOrRevealItem(finalPath);
      }
    }
    else if (code === null || ctx.wasProcessStopped(ytProcess)) {
      reportAbnormalDownloadExit(win, ytProcess, code, signal, `[INSTAGRAM ${label}]`, '');
    }
    else {
      safeSend(win, 'download-error', ctx.formatInstagramDownloadError(code, stderrOutput, label));
    }
  });
});

ipcMain.on('continue-anyway', (event) => {
  ctx.saveSettingsInternal({ firstRunComplete: true });
});

ctx.getDownloadCancelToken = () => downloadCancelToken;
ctx.isTemporaryDownloadPath = isTemporaryDownloadPath;
ctx.findNewestCompletedFile = findNewestCompletedFile;
ctx.resolveFinalDownloadPath = resolveFinalDownloadPath;
ctx.buildVideoDownloadArgs = buildVideoDownloadArgs;
ctx.safeSend = safeSend;
ctx.reportAbnormalDownloadExit = reportAbnormalDownloadExit;
module.exports = { isTemporaryDownloadPath, findNewestCompletedFile, resolveFinalDownloadPath, buildVideoDownloadArgs, safeSend, reportAbnormalDownloadExit };
