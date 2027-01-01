const { app, BrowserWindow, WebContentsView, ipcMain, shell, dialog, protocol, net, nativeImage, session, clipboard } = require('electron');
const path = require('path');
const { spawn, exec, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const fs = require('fs');
const https = require('https');
const os = require('os');
const ctx = require('./ctx');
const { ensureSaveFolder } = require('./folders');
const {
  isTemporaryDownloadPath,
  createOutputTracker,
  createErrorCollector,
  describeYtDlpError,
  countFailedVideos
} = require('./ytdlp-output');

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
    await clipboard.writeText(text); // a promise since Electron 44
    return true;
  }
  return false;
});

// The folder a download goes to, or '' after telling the user why it cannot be used. An unplugged drive
// used to leave the download card waiting forever.
function prepareDownloadFolder(win, label, ...subFolders) {
  try {
    return ensureSaveFolder(...subFolders);
  } catch (err) {
    safeSend(win, 'download-error', `${label} ${err.message}`);
    return '';
  }
}

// yt-dlp reads "%" in the output path as a placeholder, so a folder like "50% done" needs it doubled.
function outputTemplate(dir, fileName) {
  return path.join(dir.replace(/%/g, '%%'), fileName);
}

// Some sites use the whole post as the title, and Windows refuses paths over 259 characters. The 30 are
// for what yt-dlp adds while it works: format id, extension and ".part".
function titleTemplate(dir) {
  const room = Math.max(40, Math.min(150, 259 - dir.length - 30));
  return outputTemplate(dir, `%(title).${room}s.%(ext)s`);
}

// The format choice for a video of at most `quality`. "res" is the short side, so 1080p means 1920x1080
// or 1080x1920; a limit on the height gave vertical videos less than half of the chosen quality.
function videoFormatArgs(quality) {
  const container = ctx.settings.videoFormat || 'mp4';
  const formats = {
    webm: 'bestvideo[ext=webm]+bestaudio[ext=webm]/best[ext=webm]/best/bestvideo+bestaudio',
    mkv: 'bestvideo+bestaudio/best',
    // H.264 + M4A, which After Effects and Premiere Pro open without converting
    mp4: 'bestvideo[vcodec^=avc1]+bestaudio[ext=m4a]/best[ext=mp4]/best/bestvideo+bestaudio'
  };
  return [
    '-f', formats[container] || formats.mp4,
    '-S', `res:${parseInt(quality, 10) || 1080}`,
    '--merge-output-format', formats[container] ? container : 'mp4'
  ];
}

// "best" covers sites that only have files with picture and sound together.
function audioFormatArgs() {
  const audioFormat = ctx.settings.audioFormat || 'mp3';
  const args = ['-f', 'bestaudio/best', '-x', '--audio-format', audioFormat];
  if (audioFormat === 'mp3') args.push('--audio-quality', '0'); // the best variable bitrate
  return args;
}

// What every yt-dlp call needs up front: where FFmpeg is and how to run JavaScript.
function runtimeArgs() {
  const args = typeof ctx.getYtDlpRuntimePrefixArgs === 'function' ? ctx.getYtDlpRuntimePrefixArgs() : [];
  if (!args.includes('--ffmpeg-location') && fs.existsSync(ctx.localFfmpeg)) {
    args.push('--ffmpeg-location', ctx.localBinDir);
  }
  return args;
}

async function buildVideoDownloadArgs({ url, quality, outPath }) {
  return await ctx.appendYtDlpCookieArgs([
    ...runtimeArgs(),
    ...videoFormatArgs(quality),
    '--concurrent-fragments', '8',
    '-o', outPath,
    '--no-mtime',
    '--', url
  ]);
}

/**
 * Runs one yt-dlp download and reports it to the window: its log while it works, then the finished file
 * or the reason it failed.
 * @param {{ args: string[], dir: string, label: string, type: string, url: string,
 *           describeFailure?: (code: number, errors: string[]) => string }} job
 */
function runDownload(win, { args, dir, label, type, url, describeFailure }) {
  const downloadStartedAt = Date.now();
  const ytProcess = spawn(ctx.getYtDlpPath(), args, ctx.getYtDlpSpawnOptions());
  ctx.registerYtDlpProcess(ytProcess);
  const throttledProgress = ctx.createThrottledProgressSender(win, 'download-progress', 50);
  const output = createOutputTracker();
  const errors = createErrorCollector();
  let settled = false;

  ytProcess.on('error', (err) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    safeSend(win, 'download-error', `${label} Failed to start yt-dlp: ${err.message}`);
  });
  ytProcess.stdout.on('data', (data) => {
    const text = data.toString();
    throttledProgress.push(text);
    output.push(text);
  });
  ytProcess.stderr.on('data', (data) => {
    const text = data.toString();
    throttledProgress.push(text);
    errors.push(text);
  });
  ytProcess.on('close', (code, signal) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    const finished = output.end();
    const reasons = errors.end();
    const stopped = code === null || ctx.wasProcessStopped(ytProcess);
    // One deleted or private video makes yt-dlp end with an error, although it saved all the others.
    const savedRestOfList = !stopped && output.listLength > 1 && !!finished.filePath && fs.existsSync(finished.filePath);

    if (code === 0 || savedRestOfList) {
      const filePath = resolveFinalDownloadPath(finished.filePath, dir, downloadStartedAt);
      safeSend(win, 'download-complete', {
        type,
        url,
        status: 'Success',
        filePath,
        alreadyExisted: finished.existed,
        listLength: output.listLength,
        failedCount: code === 0 ? 0 : Math.min(output.listLength - 1, countFailedVideos(reasons))
      });
      if (ctx.settings.autoOpenFolder && filePath) ctx.openFolderOrRevealItem(filePath);
      return;
    }
    const failure = describeFailure && !stopped
      ? describeFailure(code, reasons)
      : `${label} ${describeYtDlpError(reasons) || `Download failed with code ${code}.`}`;
    reportAbnormalDownloadExit(win, ytProcess, code, signal, label, failure);
  });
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
  const { url, quality, noPlaylist } = payload || {};
  const win = BrowserWindow.fromWebContents(event.sender);
  if (ctx.isYtDlpSwitchInProgress(win, 'download-error')) return;
  if (!url || typeof url !== 'string' || !url.trim()) {
    safeSend(win, 'download-error', '[VIDEO] Invalid URL.');
    return;
  }
  const cancelToken = downloadCancelToken;
  const dir = prepareDownloadFolder(win, '[VIDEO]', 'yt-videos');
  if (!dir) return;

  const args = await buildVideoDownloadArgs({ url, quality, outPath: titleTemplate(dir) });
  if (noPlaylist) args.unshift('--no-playlist');
  if (cancelToken !== downloadCancelToken || ctx.ytDlpChannelSwitchInProgress) return;

  safeSend(win, 'download-status', `[VIDEO] Starting download in ${(ctx.settings.videoFormat || 'mp4').toUpperCase()} format for ${url}...`);
  runDownload(win, { args, dir, label: '[VIDEO]', type: 'video', url });
});

ipcMain.on('download-audio', async (event, payload) => {
  const { url, noPlaylist } = payload || {};
  const win = BrowserWindow.fromWebContents(event.sender);
  if (ctx.isYtDlpSwitchInProgress(win, 'download-error')) return;
  if (!url || typeof url !== 'string' || !url.trim()) {
    safeSend(win, 'download-error', '[AUDIO] Invalid URL.');
    return;
  }
  const cancelToken = downloadCancelToken;
  const dir = prepareDownloadFolder(win, '[AUDIO]', 'yt-audios');
  if (!dir) return;

  const args = await ctx.appendYtDlpCookieArgs([
    ...runtimeArgs(),
    ...audioFormatArgs(),
    '--concurrent-fragments', '8',
    '-o', titleTemplate(dir),
    '--no-mtime',
    '--', url
  ]);
  if (noPlaylist) args.unshift('--no-playlist');
  if (cancelToken !== downloadCancelToken || ctx.ytDlpChannelSwitchInProgress) return;

  safeSend(win, 'download-status', `[AUDIO] Starting extraction to ${(ctx.settings.audioFormat || 'mp3').toUpperCase()} format for ${url}...`);
  runDownload(win, { args, dir, label: '[AUDIO]', type: 'audio', url });
});

/**
 * The language choices to try, in order, until one of them saves something.
 *
 * YouTube also translates every track into 100+ languages by machine ("en-ja" is English made from
 * Japanese). Asking for those saves a few files and then gets the user rate-limited, so they are left
 * out: a language means its own track and its regions ("en-US"), and "all" means every uploaded track.
 */
function subtitleAttempts(lang) {
  if (lang === 'all') {
    return [
      ['--write-subs', '--sub-langs', 'all,-live_chat'],
      ['--write-auto-subs', '--sub-langs', '.*-orig'] // nothing uploaded: the automatic captions as spoken
    ];
  }
  // yt-dlp ignores upper and lower case, but that is all that tells the region "en-JA" from "Japanese, translated"
  const regions = `(?-i:${lang}-(?:[A-Z]{2}|[0-9]{3}))`;
  const languages = lang === 'zh' ? `zh,zh-Hans,zh-Hant,${regions}` : `${lang},${regions}`;
  return [
    ['--write-subs', '--write-auto-subs', '--sub-langs', languages],
    ['--write-auto-subs', '--sub-langs', `${lang}-orig`]
  ];
}

ipcMain.on('download-subtitles', async (event, payload) => {
  const { url, lang, format } = payload || {};
  const win = BrowserWindow.fromWebContents(event.sender);
  if (ctx.isYtDlpSwitchInProgress(win, 'download-error')) return;
  if (!url || typeof url !== 'string' || !url.trim()) {
    safeSend(win, 'download-error', '[SUBS] Invalid URL.');
    return;
  }
  const cancelToken = downloadCancelToken;
  const subsDir = prepareDownloadFolder(win, '[SUBS]', 'yt-subs');
  if (!subsDir) return;

  const subLang = /^[a-z]{2,3}$/i.test(lang || '') ? lang : 'en';
  // Premiere Pro and DaVinci Resolve import SRT, not VTT
  const subFormat = format === 'vtt' ? 'vtt' : 'srt';
  const attempts = subtitleAttempts(subLang);

  const tryNext = async (index) => {
    const finalArgs = await ctx.appendYtDlpCookieArgs([
      ...runtimeArgs(),
      ...attempts[index],
      '--sub-format', subFormat === 'vtt' ? 'vtt/best' : 'srt/vtt/best',
      '--convert-subs', subFormat,
      '--skip-download',
      '--ignore-no-formats-error', // the captions are all that is needed
      '--no-playlist',
      '-o', titleTemplate(subsDir),
      '--no-mtime',
      '--compat-options', 'no-live-chat',
      '--no-abort-on-error',
      '--', url
    ]);
    if (cancelToken !== downloadCancelToken || ctx.ytDlpChannelSwitchInProgress) return;

    const downloadStartedAt = Date.now();
    const ytProcess = spawn(ctx.getYtDlpPath(), finalArgs, ctx.getYtDlpSpawnOptions());
    ctx.registerYtDlpProcess(ytProcess);
    const throttledProgress = ctx.createThrottledProgressSender(win, 'download-progress', 50);
    const output = createOutputTracker();
    const errors = createErrorCollector();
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
    ytProcess.stderr.on('data', (data) => {
      const text = data.toString();
      throttledProgress.push(text);
      errors.push(text);
    });
    ytProcess.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      throttledProgress.flush();
      if (ctx.wasProcessStopped(ytProcess)) {
        reportAbnormalDownloadExit(win, ytProcess, code, signal, '[SUBS]', '');
        return;
      }
      const finished = output.end();
      const reason = describeYtDlpError(errors.end());
      finalPath = resolveFinalDownloadPath(finished.filePath, subsDir, downloadStartedAt);
      const hasSubtitleFile = !!(finalPath && fs.existsSync(finalPath));
      if (code === 0 || hasSubtitleFile) {
        if (hasSubtitleFile) {
          safeSend(win, 'download-complete', { type: 'subtitles', url, status: 'Success', filePath: finalPath, alreadyExisted: finished.existed });
          if (ctx.settings.autoOpenFolder) ctx.openFolderOrRevealItem(finalPath);
        } else if (index + 1 < attempts.length) {
          tryNext(index + 1).catch((err) => safeSend(win, 'download-error', `[SUBS] ${err.message}`));
        } else {
          safeSend(win, 'download-error', subLang === 'all'
            ? '[SUBS] This video has no subtitles.'
            : `[SUBS] No subtitles were found for the selected language (${subLang}). Pick another one, or press "Download All Languages".`);
        }
      }
      else reportAbnormalDownloadExit(win, ytProcess, code, signal, '[SUBS]', `[SUBS] ${reason || `Download failed with code ${code}.`}`);
    });
  };

  safeSend(win, 'download-status', `[SUBS] Starting download for ${url}...`);
  await tryNext(0);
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
  const isAudio = format === 'audio';
  const label = isAudio ? 'AUDIO' : 'VIDEO';

  url = ctx.normalizeInstagramUrl(url);
  await ctx.syncYtDlpChannel(win, { ensureLocal: true });
  if (cancelToken !== downloadCancelToken || ctx.ytDlpChannelSwitchInProgress) return;

  const dir = prepareDownloadFolder(win, `[INSTAGRAM ${label}]`, isAudio ? 'ig-audios' : 'ig-videos');
  if (!dir) return;

  const container = ctx.settings.videoFormat || 'mp4';
  const videoFormats = {
    webm: 'bestvideo[ext=webm]+bestaudio[ext=webm]/best[ext=webm]/best',
    mkv: 'bestvideo+bestaudio/best',
    mp4: 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best'
  };
  const finalArgs = await ctx.appendYtDlpCookieArgs([
    ...runtimeArgs(),
    ...(isAudio ? audioFormatArgs() : ['-f', videoFormats[container] || videoFormats.mp4, '--merge-output-format', container]),
    '--concurrent-fragments', '8',
    '-o', outputTemplate(dir, INSTAGRAM_FILE_NAME),
    '--no-mtime',
    '--', url
  ]);
  if (cancelToken !== downloadCancelToken || ctx.ytDlpChannelSwitchInProgress) return;

  const formatName = (isAudio ? (ctx.settings.audioFormat || 'mp3') : container).toUpperCase();
  safeSend(win, 'download-status', `[INSTAGRAM ${label}] Starting download in ${formatName} format for ${url}...`);
  runDownload(win, {
    args: finalArgs,
    dir,
    label: `[INSTAGRAM ${label}]`,
    type: isAudio ? 'ig-audio' : 'ig-video',
    url,
    describeFailure: (code, errors) => ctx.formatInstagramDownloadError(code, errors.join('\n'), label)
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
ctx.prepareDownloadFolder = prepareDownloadFolder;
ctx.outputTemplate = outputTemplate;
ctx.videoFormatArgs = videoFormatArgs;
ctx.audioFormatArgs = audioFormatArgs;
ctx.ytDlpRuntimeArgs = runtimeArgs;
ctx.safeSend = safeSend;
ctx.reportAbnormalDownloadExit = reportAbnormalDownloadExit;
module.exports = { isTemporaryDownloadPath, findNewestCompletedFile, resolveFinalDownloadPath, buildVideoDownloadArgs, subtitleAttempts, safeSend, reportAbnormalDownloadExit };
