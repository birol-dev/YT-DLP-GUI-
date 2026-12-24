const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');
const crypto = require('crypto');
const ctx = require('./ctx');
const { createLineSplitter, isTemporaryDownloadPath } = require('./ytdlp-output');
const {
  TWITCH_SUBFOLDER,
  classifyTwitchUrl,
  buildTwitchQualities,
  findTwitchAudioFormat,
  pickTwitchPreviewUrl,
  normalizeTwitchChapters,
  buildTwitchDownloadArgs,
  parseFfmpegProgressLine,
  formatSectionProgressLine,
  isYtDlpStatusLine,
  describeTwitchError
} = require('./twitch-helpers');

const TWITCH_INFO_TTL_MS = 5 * 60 * 1000;
const twitchInfoCache = new Map();
const inFlightTwitchInfo = new Map();

function getTwitchDownloadDir() {
  const baseDir = ctx.settings.downloadDir || app.getPath('downloads');
  const dir = path.join(baseDir, TWITCH_SUBFOLDER);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readPrintedFilePath(printFile) {
  try {
    if (!printFile || !fs.existsSync(printFile)) return '';
    const raw = fs.readFileSync(printFile, 'utf8').replace(/^\uFEFF/, '');
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return lines.length > 0 ? lines[lines.length - 1] : '';
  } catch {
    return '';
  } finally {
    try { fs.unlinkSync(printFile); } catch { /* ignore */ }
  }
}

ipcMain.handle('fetch-twitch-info', async (_event, url) => {
  if (ctx.ytDlpChannelSwitchInProgress) {
    return { success: false, error: 'A yt-dlp update or channel switch is currently in progress. Please try again in a moment.' };
  }

  const classified = classifyTwitchUrl(url);
  if (classified.kind === 'channel') {
    return { success: false, error: 'That looks like a channel page. Open the channel\'s Videos tab on Twitch and paste the link of a specific VOD (twitch.tv/videos/…) or clip.' };
  }
  if (classified.kind === 'invalid') {
    return { success: false, error: 'Please enter a valid Twitch VOD or clip URL (e.g. https://www.twitch.tv/videos/123456789).' };
  }

  const cached = twitchInfoCache.get(classified.url);
  if (cached && (Date.now() - cached.cachedAt) < TWITCH_INFO_TTL_MS) {
    const dur = cached.data.duration || 0;
    return { ...cached.data, startSeconds: dur > 0 ? Math.min(classified.startSeconds || 0, dur) : 0 };
  }

  if (inFlightTwitchInfo.has(classified.url)) {
    const shared = await inFlightTwitchInfo.get(classified.url);
    if (shared && shared.success) {
      const dur = shared.duration || 0;
      return { ...shared, startSeconds: dur > 0 ? Math.min(classified.startSeconds || 0, dur) : 0 };
    }
    return shared;
  }

  const fetchPromise = (async () => {
    const result = await ctx.runYtDlpProcess(['--no-playlist', '--no-warnings', '--dump-json', '--', classified.url]);
    if (result.code !== 0) {
      return { success: false, error: describeTwitchError(result.stderr) };
    }

    let parsed;
    try {
      parsed = JSON.parse(result.stdout);
    } catch (e) {
      return { success: false, error: 'Could not read the VOD details returned by yt-dlp: ' + e.message };
    }

    if (parsed.is_live) {
      return { success: false, error: 'This broadcast is still live. Wait for the stream to end, then download its VOD.' };
    }

    const duration = Number(parsed.duration) || 0;
    const qualities = buildTwitchQualities(parsed);
    if (qualities.length === 0) {
      return { success: false, error: 'No downloadable video qualities were found for this VOD.' };
    }

    const thumbnails = Array.isArray(parsed.thumbnails) ? parsed.thumbnails : [];
    const payload = {
      success: true,
      kind: classified.kind,
      url: classified.url,
      startSeconds: duration > 0 ? Math.min(classified.startSeconds || 0, duration) : 0,
      id: String(parsed.id || classified.id || ''),
      title: parsed.title || 'Untitled Broadcast',
      uploader: parsed.uploader || parsed.creator || parsed.uploader_id || '',
      duration,
      timestamp: Number(parsed.timestamp) || 0,
      viewCount: Number(parsed.view_count) || 0,
      thumbnail: parsed.thumbnail || (thumbnails.length > 0 ? thumbnails[thumbnails.length - 1].url : ''),
      qualities,
      audio: findTwitchAudioFormat(parsed),
      chapters: normalizeTwitchChapters(parsed, duration),
      previewUrl: pickTwitchPreviewUrl(parsed)
    };
    if (twitchInfoCache.size >= 30) {
      const oldest = twitchInfoCache.keys().next().value;
      twitchInfoCache.delete(oldest);
    }
    twitchInfoCache.set(classified.url, { cachedAt: Date.now(), data: payload });
    return payload;
  })().finally(() => {
    inFlightTwitchInfo.delete(classified.url);
  });

  inFlightTwitchInfo.set(classified.url, fetchPromise);
  return await fetchPromise;
});

ipcMain.on('download-twitch-vod', async (event, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (ctx.isYtDlpSwitchInProgress(win, 'download-error')) return;

  const data = payload || {};
  const isAudioRequest = data.mode === 'audio';
  const label = `[TWITCH ${isAudioRequest ? 'AUDIO' : 'VIDEO'}]`;
  const cancelToken = typeof ctx.getDownloadCancelToken === 'function' ? ctx.getDownloadCancelToken() : null;

  let built;
  let twitchDir;
  const printFile = path.join(app.getPath('temp'), `ytdlp-gui-twitch-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.txt`);
  try {
    twitchDir = getTwitchDownloadDir();
    built = buildTwitchDownloadArgs({
      url: data.url,
      mode: data.mode,
      formatId: data.formatId,
      container: data.container,
      audioFormat: ctx.settings.audioFormat || 'mp3',
      startTime: data.startTime,
      endTime: data.endTime,
      duration: data.duration,
      precise: !!data.precise,
      embedMetadata: data.embedMetadata !== false,
      fragments: data.fragments,
      outDir: twitchDir,
      pathSep: path.sep,
      printToFile: printFile
    });
  } catch (err) {
    ctx.safeSend(win, 'download-error', `${label} ${err.message}`);
    return;
  }

  const { args, range, isAudio } = built;
  let finalArgs;
  try {
    const runtimePrefix = typeof ctx.getYtDlpRuntimePrefixArgs === 'function' ? ctx.getYtDlpRuntimePrefixArgs() : [];
    const hasFfmpegLoc = runtimePrefix.includes('--ffmpeg-location');
    const prefixed = [...runtimePrefix, ...args];
    if (!hasFfmpegLoc && fs.existsSync(ctx.localFfmpeg)) {
      prefixed.unshift('--ffmpeg-location', ctx.localBinDir);
    }
    finalArgs = await ctx.appendYtDlpCookieArgs(prefixed);
  } catch (err) {
    try { fs.unlinkSync(printFile); } catch {}
    ctx.safeSend(win, 'download-error', `${label} Failed to prepare download: ${err.message}`);
    return;
  }

  if ((cancelToken !== null && ctx.getDownloadCancelToken && cancelToken !== ctx.getDownloadCancelToken()) || ctx.ytDlpChannelSwitchInProgress) {
    try { fs.unlinkSync(printFile); } catch {}
    return;
  }

  const scope = range.isSection
    ? `section ${range.start}s-${range.end}s${data.precise ? ' (frame-accurate)' : ''}`
    : 'full VOD';
  ctx.safeSend(win, 'download-status', `${label} Starting download of ${scope} (${isAudio ? 'audio' : (data.formatId || 'best')}) for ${built.url}...`);

  const downloadStartedAt = Date.now();
  let ytProcess;
  try {
    ytProcess = spawn(ctx.getYtDlpPath(), finalArgs, { windowsHide: true });
  } catch (err) {
    try { fs.unlinkSync(printFile); } catch {}
    ctx.safeSend(win, 'download-error', `${label} Failed to start yt-dlp: ${err.message}`);
    return;
  }
  ctx.registerYtDlpProcess(ytProcess);
  const throttledProgress = ctx.createThrottledProgressSender(win, 'download-progress', 50);
  let finalPath = '';
  let wroteFile = false;
  let alreadyExisted = false;
  let stderrTail = '';
  let settled = false;

  const isTemp = ctx.isTemporaryDownloadPath || isTemporaryDownloadPath;
  const handleLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;

    const destMatch = line.match(/Destination:\s*(.+)/);
    if (destMatch) {
      wroteFile = true;
      if (!isTemp(destMatch[1])) finalPath = destMatch[1].trim();
    }
    const existMatch = line.match(/\[download\]\s+(.+)\s+has already been downloaded/);
    if (existMatch) {
      alreadyExisted = true;
      if (!isTemp(existMatch[1])) finalPath = existMatch[1].trim();
    }

    if (range.isSection) {
      // FFmpeg does the fetching for sections: translate its stats and drop its chatter
      const ffmpegProgress = parseFfmpegProgressLine(line);
      if (ffmpegProgress) {
        const synthetic = formatSectionProgressLine(ffmpegProgress, range.length);
        if (synthetic) throttledProgress.push(synthetic);
        return;
      }
      if (!isYtDlpStatusLine(line) && !/\b(error|failed|invalid|http error|timed out)\b/i.test(line)) return;
    }
    throttledProgress.push(line);
  };

  const stdoutSplitter = createLineSplitter(handleLine);
  const stderrSplitter = createLineSplitter(handleLine);

  ytProcess.stdout.on('data', (chunk) => stdoutSplitter.push(chunk));
  ytProcess.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    stderrTail = (stderrTail + text).slice(-4000);
    stderrSplitter.push(text);
  });

  ytProcess.on('error', (err) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    try { fs.unlinkSync(printFile); } catch { /* ignore */ }
    ctx.safeSend(win, 'download-error', `${label} Failed to start yt-dlp: ${err.message}`);
  });

  ytProcess.on('close', (code, signal) => {
    if (settled) return;
    settled = true;
    stdoutSplitter.end();
    stderrSplitter.end();
    throttledProgress.flush();
    const printedPath = readPrintedFilePath(printFile);

    if (code === 0) {
      finalPath = ctx.resolveFinalDownloadPath(printedPath || finalPath, twitchDir, downloadStartedAt);
      ctx.safeSend(win, 'download-complete', {
        type: isAudio ? 'twitch-audio' : 'twitch',
        url: built.url,
        status: 'Success',
        filePath: finalPath,
        alreadyExisted: alreadyExisted && !wroteFile,
        thumbnail: typeof data.thumbnail === 'string' ? data.thumbnail : ''
      });
      if (ctx.settings.autoOpenFolder && finalPath) {
        ctx.openFolderOrRevealItem(finalPath);
      }
    } else if (ctx.wasProcessStopped(ytProcess)) {
      ctx.safeSend(win, 'download-status', `${label} Download cancelled.`);
    } else {
      const hasYtDlpError = /ERROR/i.test(stderrTail);
      const reason = hasYtDlpError ? describeTwitchError(stderrTail) : `Download failed with code ${code}`;
      if (typeof ctx.reportAbnormalDownloadExit === 'function') {
        ctx.reportAbnormalDownloadExit(win, ytProcess, code, signal, label, `${label} ${reason}`);
      } else {
        ctx.safeSend(win, 'download-error', `${label} ${reason}`);
      }
    }
  });
});

module.exports = { getTwitchDownloadDir };
