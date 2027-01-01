const { app, BrowserWindow, WebContentsView, ipcMain, shell, dialog, protocol, net, nativeImage, session, clipboard } = require('electron');
const path = require('path');
const { spawn, exec, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const fs = require('fs');
const https = require('https');
const os = require('os');
const ctx = require('./ctx');
const { ensureSaveFolder } = require('./folders');
const { createOutputTracker, createLineSplitter, createErrorCollector, describeYtDlpError } = require('./ytdlp-output');

// Video Divider Helpers & Handlers

// Windows device names cannot be used as file names (with or without an extension).
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\s*\..*)?$/i;
const MAX_FILENAME_LENGTH = 100;

// Unicode-safe: letters/digits of every script are kept, only characters that are
// invalid in Windows/macOS/Linux file names (plus '%', which ffmpeg treats as a
// pattern character in segment output paths) are replaced.
function sanitizeFilename(name, fallback = 'untitled') {
  let result = String(name === null || name === undefined ? '' : name)
    .normalize('NFC')
    .replace(/[<>:"/\\|?*%\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(result);
  if (chars.length > MAX_FILENAME_LENGTH) {
    result = chars.slice(0, MAX_FILENAME_LENGTH).join('');
  }
  // Windows silently strips trailing dots/spaces; a leading dot hides the file on Unix.
  result = result.replace(/[. ]+$/, '').replace(/^\.+/, (dots) => '_'.repeat(dots.length));
  if (!result) return fallback;
  if (WINDOWS_RESERVED_NAME.test(result)) result = `_${result}`;
  return result;
}

// Containers that can hold re-encoded H.264 + AAC. Anything else (webm, avi, flv, ...)
// is written as .mp4 whenever the output is re-encoded.
const H264_CONTAINER_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.mkv']);
const FASTSTART_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v']);

function getReencodeExtension(ext) {
  const normalized = String(ext || '').toLowerCase();
  return H264_CONTAINER_EXTENSIONS.has(normalized) ? ext : '.mp4';
}

function buildDivideOutputDir(inputPath) {
  const baseName = path.basename(inputPath, path.extname(inputPath));
  return ensureSaveFolder('yt-divided', sanitizeFilename(baseName));
}

// First free name, so a second cut of the same video never replaces the first one.
function freeOutputPath(dir, baseName, ext) {
  let candidate = path.join(dir, `${baseName}${ext}`);
  for (let n = 2; fs.existsSync(candidate); n++) candidate = path.join(dir, `${baseName}_${n}${ext}`);
  return candidate;
}

function probeLocalVideo(filePath, headers = null) {
  if (!filePath) {
    return Promise.resolve({
      duration: 0,
      width: 0,
      height: 0,
      vcodec: 'Unknown',
      fps: 0,
      acodec: 'None',
      filename: '',
      size: 0,
      filePath: ''
    });
  }

  const isRemote = filePath.startsWith('http://') || filePath.startsWith('https://');
  let cacheKey = filePath;
  let currentMtime = 0;
  let currentSize = 0;

  if (!isRemote) {
    try {
      const stat = fs.statSync(filePath);
      currentMtime = stat.mtimeMs;
      currentSize = stat.size;
      cacheKey = `${filePath}:${currentMtime}:${currentSize}`;
    } catch (e) {
      cacheKey = filePath;
    }
  }

  const cached = ctx.probeMetadataCache.get(cacheKey);
  if (cached) {
    return Promise.resolve(cached);
  }

  if (ctx.inFlightProbes.has(cacheKey)) {
    return ctx.inFlightProbes.get(cacheKey);
  }

  const probePromise = new Promise((resolve, reject) => {
    const ffmpegPath = ctx.getFfmpegPath();
    const args = [
      '-hide_banner',
      '-nostdin',
      '-probesize', isRemote ? '524288' : '1000000',
      '-analyzeduration', isRemote ? '1500000' : '1000000'
    ];
    if (isRemote) {
      args.push('-rw_timeout', '3500000');
    }
    if (headers && headers.length > 0) {
      args.push('-headers', headers.join('\r\n') + '\r\n');
    }
    args.push('-i', filePath);
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    ctx.registerProcess(proc, { isYtDlp: false, group: 'probe' });

    let settled = false;
    let stderr = '';

    const emptyMeta = () => ({
      duration: 0,
      width: 0,
      height: 0,
      vcodec: 'Unknown',
      fps: 0,
      acodec: 'None',
      filename: path.basename(filePath || ''),
      size: currentSize,
      filePath
    });

    const finish = (result, { cacheable = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimeout);
      ctx.inFlightProbes.delete(cacheKey);
      // Only successful probes are cached; a timed-out or failed probe must be retried next time.
      if (cacheable) ctx.probeMetadataCache.set(cacheKey, result);
      resolve(result);
    };

    const killTimeout = setTimeout(() => {
      if (typeof ctx.killProcessTree === 'function') {
        ctx.killProcessTree(proc).catch(() => {});
      } else {
        try { proc.kill('SIGKILL'); } catch { try { proc.kill(); } catch {} }
      }
      finish(emptyMeta());
    }, 4000);

    proc.stderr.on('data', (d) => {
      if (stderr.length < 65536) {
        stderr += d.toString();
        if (stderr.length > 65536) stderr = stderr.slice(0, 65536);
      }
    });
    proc.on('close', () => {
      if (settled) return;
      const durationMatch = stderr.match(/Duration:\s*(\d+):(\d{2}):(\d{2})(?:\.(\d+))?/);
      let duration = 0;
      if (durationMatch) {
        const hours = parseInt(durationMatch[1], 10);
        const minutes = parseInt(durationMatch[2], 10);
        const seconds = parseInt(durationMatch[3], 10);
        let ms = 0;
        if (durationMatch[4]) {
          const fraction = durationMatch[4];
          ms = parseInt(fraction, 10) / Math.pow(10, fraction.length);
        }
        duration = hours * 3600 + minutes * 60 + seconds + ms;
      }

      const lines = stderr.split(/\r?\n/);
      const streamVideoLines = lines.filter((line) => /^\s*Stream\s+#\d+:\d+[^:]*:\s*Video:/i.test(line));
      const videoLine = streamVideoLines.find((line) => !/attached pic/i.test(line)) || streamVideoLines[0];

      let width = 0;
      let height = 0;
      let vcodec = 'Unknown';
      let fps = 0;
      if (videoLine) {
        const resMatch = videoLine.match(/(?:,\s*|\s)(\d{2,5})x(\d{2,5})(?=[,\s\[]|$)/);
        if (resMatch) {
          width = parseInt(resMatch[1], 10);
          height = parseInt(resMatch[2], 10);
        }
        const codecMatch = videoLine.match(/Video:\s*([a-zA-Z0-9_-]+)/);
        if (codecMatch) {
          vcodec = codecMatch[1];
        }
        const fpsMatch = videoLine.match(/\b([0-9.]+)\s*fps\b/) || videoLine.match(/\b([0-9.]+)\s*tbr\b/);
        if (fpsMatch) {
          fps = parseFloat(fpsMatch[1]);
        }
      }

      const audioLine = lines.find((line) => /^\s*Stream\s+#\d+:\d+[^:]*:\s*Audio:/i.test(line));
      let acodec = 'None';
      if (audioLine) {
        const audioMatch = audioLine.match(/Audio:\s*([a-zA-Z0-9_-]+)/);
        if (audioMatch) {
          acodec = audioMatch[1];
        }
      }

      const hasUsefulMetadata = duration > 0 || width > 0 || vcodec !== 'Unknown' || acodec !== 'None';
      finish({
        duration,
        width,
        height,
        filename: path.basename(filePath),
        size: currentSize,
        vcodec,
        fps,
        acodec,
        filePath
      }, { cacheable: hasUsefulMetadata });
    });
    proc.on('error', (err) => {
      ctx.inFlightProbes.delete(cacheKey);
      if (settled) return;
      settled = true;
      clearTimeout(killTimeout);
      reject(err);
    });
  });

  ctx.inFlightProbes.set(cacheKey, probePromise);
  return probePromise;
}

function parseFfmpegProgress(stderrLine, totalDuration) {
  if (!totalDuration || totalDuration <= 0) return null;
  const matches = [...String(stderrLine || '').matchAll(/time=\s*(\d+):(\d{2}):(\d{2})(?:\.(\d+))?/g)];
  if (matches.length === 0) return null;
  const match = matches[matches.length - 1];
  const hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const seconds = parseInt(match[3], 10);
  let ms = 0;
  if (match[4]) {
    const fraction = match[4];
    ms = parseInt(fraction, 10) / Math.pow(10, fraction.length);
  }
  const currentSeconds = hours * 3600 + minutes * 60 + seconds + ms;
  return Math.min(100, Math.max(0, (currentSeconds / totalDuration) * 100));
}

function runSingleFfmpegJob(job, win, progressState) {
  return new Promise((resolve, reject) => {
    const ffmpegPath = ctx.getFfmpegPath();
    const args = job.args;
    const jobStartedAt = Date.now();

    console.log('[divider]', ffmpegPath, args.join(' '));
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    ctx.registerProcess(proc, { isYtDlp: false, group: 'divide' });
    let stderr = '';

    const lineSplitter = createLineSplitter((line) => {
      if (job.duration) {
        const progress = parseFfmpegProgress(line, job.duration);
        if (progress !== null) {
          progressState.onJobProgress(progress);
        }
      }
    });

    proc.stderr.on('data', (data) => {
      const text = data.toString();
      stderr = (stderr + text).slice(-8000);
      lineSplitter.push(text);
    });

    proc.on('close', (code) => {
      lineSplitter.end();
      if (code === null || ctx.wasProcessStopped(proc)) {
        if (job.outputPath) {
          try { fs.unlinkSync(job.outputPath); } catch {}
        }
        const cancelled = new Error('Division cancelled.');
        cancelled.cancelled = true;
        reject(cancelled);
      } else if (code === 0) {
        if (job.isSegment) {
          const dir = path.dirname(job.outputPattern);
          const ext = path.extname(job.outputPattern);
          const files = fs.readdirSync(dir)
            .filter((f) => /^part\d+/.test(f) && (!ext || f.endsWith(ext)))
            .filter((f) => {
              try { return fs.statSync(path.join(dir, f)).mtimeMs >= jobStartedAt - 2000; } catch { return true; }
            })
            .sort((a, b) => {
              const na = parseInt((a.match(/^part(\d+)/) || [])[1] || '0', 10);
              const nb = parseInt((b.match(/^part(\d+)/) || [])[1] || '0', 10);
              return na - nb;
            })
            .map((f) => path.join(dir, f));
          resolve(files);
        } else {
          resolve(job.outputPath);
        }
      } else {
        if (job.outputPath) {
          try { fs.unlinkSync(job.outputPath); } catch {}
        }
        const detail = stderr.trim().split(/\r\n|\n|\r/).slice(-4).join('\n');
        reject(new Error(`FFmpeg exited with code ${code}${detail ? `\n${detail}` : ''}`));
      }
    });

    proc.on('error', (err) => {
      reject(err);
    });
  });
}

async function runFfmpegQueue(jobs, win) {
  const total = jobs.length;
  const progresses = new Array(total).fill(0);
  const results = new Array(total);
  let lastSentPct = -1;

  const emitProgress = () => {
    const sum = progresses.reduce((a, b) => a + b, 0);
    const rounded = Math.min(100, Math.max(0, Math.round(sum / Math.max(1, total))));
    if (rounded !== lastSentPct) {
      lastSentPct = rounded;
      if (win && !win.isDestroyed()) win.webContents.send('divide-progress', rounded);
    }
  };

  const concurrency = Math.min(total, Math.max(1, Math.min(4, os.cpus().length)));
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < total) {
      const i = nextIdx++;
      const job = jobs[i];
      if (win && !win.isDestroyed()) win.webContents.send('divide-status', total > 1 ? `${job.label} (${i + 1} of ${total})` : job.label);
      const progressState = {
        onJobProgress: (pct) => {
          progresses[i] = pct;
          emitProgress();
        }
      };
      try {
        const out = await runSingleFfmpegJob(job, win, progressState).catch((err) => {
          if (err.cancelled || !job.fallbackArgs) throw err;
          console.warn('[divider] The graphics card could not encode this video, using the processor:', err.message);
          return runSingleFfmpegJob({ ...job, args: job.fallbackArgs }, win, progressState);
        });
        progresses[i] = 100;
        emitProgress();
        results[i] = out;
      } catch (err) {
        if (err && err.cancelled) throw err;
        throw new Error(`Job ${i + 1} failed: ${err.message}`);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const filePaths = [];
  for (const r of results) {
    if (!r) continue;
    if (Array.isArray(r)) filePaths.push(...r);
    else filePaths.push(r);
  }
  return filePaths;
}

// The graphics card when there is one, unless the caller asks for the processor
function buildFastVideoEncodeArgs(reencodeExt, meta, { cpuOnly = false } = {}) {
  const fastEncoder = !cpuOnly && typeof ctx.getCachedFastH264Encoder === 'function' ? ctx.getCachedFastH264Encoder() : null;
  const videoArgs = [];
  if (fastEncoder === 'h264_nvenc') {
    videoArgs.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '18', '-pix_fmt', 'yuv420p');
  } else if (fastEncoder === 'h264_qsv') {
    videoArgs.push('-c:v', 'h264_qsv', '-global_quality', '18', '-pix_fmt', 'nv12');
  } else if (fastEncoder === 'h264_amf') {
    videoArgs.push('-c:v', 'h264_amf', '-quality', 'balanced', '-qp_i', '18', '-qp_p', '18', '-pix_fmt', 'yuv420p');
  } else if (fastEncoder === 'h264_videotoolbox') {
    videoArgs.push('-c:v', 'h264_videotoolbox', '-q:v', '65', '-pix_fmt', 'yuv420p');
  } else {
    videoArgs.push('-c:v', 'libx264', '-preset', 'faster', '-threads', '0', '-crf', '18', '-pix_fmt', 'yuv420p');
  }

  const canCopyAac = meta && String(meta.acodec || '').toLowerCase() === 'aac' && H264_CONTAINER_EXTENSIONS.has(String(reencodeExt).toLowerCase());
  const audioArgs = canCopyAac ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'];
  const extraArgs = FASTSTART_EXTENSIONS.has(String(reencodeExt).toLowerCase()) ? ['-movflags', '+faststart'] : [];
  return [...videoArgs, ...audioArgs, ...extraArgs];
}

// An encoding job. Graphics cards refuse some sizes (NVENC stops at 4096 pixels), so those are done by the
// processor in a second try.
function encodeJob({ label, before, reencodeExt, meta, outputPath, duration }) {
  const withEncoder = (options) => [...before, ...buildFastVideoEncodeArgs(reencodeExt, meta, options), outputPath];
  const args = withEncoder();
  const cpuArgs = withEncoder({ cpuOnly: true });
  return { label, args, fallbackArgs: args.join(' ') === cpuArgs.join(' ') ? null : cpuArgs, outputPath, duration };
}

// IPC Handlers
ipcMain.handle('select-video-file', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [
      { name: 'Video Files', extensions: ['mp4', 'webm', 'mkv', 'mov', 'avi', 'm4v', 'flv', 'ts', 'wmv', 'mpg'] }
    ],
    title: 'Select Video File'
  });
  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0];
  }
  return null;
});

ipcMain.handle('get-file-url', (_event, filePath) => {
  if (!filePath || typeof filePath !== 'string') return '';
  return pathToFileURL(filePath).href;
});

ipcMain.handle('probe-local-video', async (_event, filePath) => {
  try {
    return await probeLocalVideo(filePath);
  } catch (err) {
    console.error('Probe failed:', err);
    throw err;
  }
});

ipcMain.on('divider-import-url', async (event, payload) => {
  const { url, quality } = payload || {};
  const win = BrowserWindow.fromWebContents(event.sender);
  if (ctx.isYtDlpSwitchInProgress(win, 'download-error')) return;

  const send = (channel, data) => {
    if (typeof ctx.safeSend === 'function') ctx.safeSend(win, channel, data);
    else if (win && !win.isDestroyed()) win.webContents.send(channel, data);
  };

  if (!url || typeof url !== 'string' || !url.trim()) {
    send('download-error', '[DIVIDER IMPORT] Invalid URL.');
    return;
  }

  const cancelToken = typeof ctx.getDownloadCancelToken === 'function' ? ctx.getDownloadCancelToken() : null;
  const sourcesDir = ctx.prepareDownloadFolder(win, '[DIVIDER IMPORT]', 'yt-divided', 'sources');
  if (!sourcesDir) return;

  const outPath = ctx.outputTemplate(sourcesDir, '%(title).100B.%(ext)s');
  const args = await ctx.buildVideoDownloadArgs({ url: url.trim(), quality, outPath });
  if ((cancelToken !== null && ctx.getDownloadCancelToken && cancelToken !== ctx.getDownloadCancelToken()) || ctx.ytDlpChannelSwitchInProgress) {
    return;
  }
  args.unshift('--no-playlist'); // one source video, even when the link also names a playlist

  send('download-status', `[DIVIDER IMPORT] Starting source download for ${url}...`);
  
  const ytDlpPath = ctx.getYtDlpPath();
  const downloadStartedAt = Date.now();
  let ytProcess;
  try {
    ytProcess = spawn(ytDlpPath, args, ctx.getYtDlpSpawnOptions());
  } catch (err) {
    send('download-error', `[DIVIDER IMPORT] Failed to start yt-dlp: ${err.message}`);
    return;
  }
  ctx.registerYtDlpProcess(ytProcess, { group: 'divide' });
  const throttledProgress = ctx.createThrottledProgressSender(win, 'download-progress', 50);
  const output = createOutputTracker();
  const errors = createErrorCollector();
  let finalPath = '';
  let settled = false;

  ytProcess.on('error', (err) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    send('download-error', `[DIVIDER IMPORT] Failed to start yt-dlp: ${err.message}`);
  });
  ytProcess.stdout.on('data', (data) => {
    const text = data.toString();
    throttledProgress.push(text);
    output.push(text);
  });

  ytProcess.stderr.on('data', (data) => {
    const text = data.toString();
    errors.push(text);
    throttledProgress.push(text);
  });
  
  ytProcess.on('close', async (code, signal) => {
    if (settled) return;
    settled = true;
    throttledProgress.flush();
    if (code === 0) {
      finalPath = ctx.resolveFinalDownloadPath(output.end().filePath, sourcesDir, downloadStartedAt);
      if (finalPath && fs.existsSync(finalPath)) {
        try {
          const meta = await probeLocalVideo(finalPath);
          if ((cancelToken !== null && ctx.getDownloadCancelToken && cancelToken !== ctx.getDownloadCancelToken()) || ctx.ytDlpChannelSwitchInProgress) {
            return;
          }
          send('divider-import-complete', {
            filePath: finalPath,
            title: meta.filename,
            duration: meta.duration
          });
          send('download-complete', { type: 'divider-import', url, status: 'Success', filePath: finalPath });
        } catch (err) {
          send('download-error', `[DIVIDER IMPORT] Probe failed for downloaded file: ${err.message}`);
        }
      } else {
        send('download-error', `[DIVIDER IMPORT] Could not find completed download file.`);
      }
    } else {
      const reason = describeYtDlpError(errors.end()) || `yt-dlp failed with code ${code}.`;
      ctx.reportAbnormalDownloadExit(win, ytProcess, code, signal, '[DIVIDER IMPORT]', `[DIVIDER IMPORT] ${reason}`);
    }
  });
});

let isDivideBusy = false;

ipcMain.on('divide-video', async (event, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const send = (channel, data) => {
    if (typeof ctx.safeSend === 'function') ctx.safeSend(win, channel, data);
    else if (win && !win.isDestroyed()) win.webContents.send(channel, data);
  };

  if (isDivideBusy) {
    send('divide-error', 'A video division task is already in progress.');
    return;
  }

  const { inputPath, mode, options } = payload || {};
  if (!inputPath || typeof inputPath !== 'string' || !mode || typeof mode !== 'string') {
    send('divide-error', 'Invalid divide request.');
    return;
  }

  isDivideBusy = true;
  const cancelToken = typeof ctx.getDownloadCancelToken === 'function' ? ctx.getDownloadCancelToken() : null;
  send('divide-status', 'Reading the video...');
  
  try {
    const opts = options || {};
    if (!['fast', 'precise', 'chunks', 'spatial'].includes(mode)) {
      throw new Error(`Unknown divide mode: ${mode}`);
    }
    const jobs = [];
    const ext = path.extname(inputPath);
    // Re-encoded outputs (H.264 + AAC) cannot go into every container (e.g. .webm), so
    // they use reencodeExt; stream-copy outputs keep the input's own extension.
    const reencodeExt = getReencodeExtension(ext);
    const baseName = path.basename(inputPath, ext);
    const sanitizedBase = sanitizeFilename(baseName);
    if (mode === 'fast' || mode === 'precise') {
      const startSec = Number(opts.startTimeSeconds);
      const endSec = Number(opts.endTimeSeconds);
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || !(endSec > startSec)) {
        throw new Error('The end of the cut must be after its start.');
      }
    }
    const outputDir = buildDivideOutputDir(inputPath);

    if (mode === 'fast') {
      const outputPath = freeOutputPath(outputDir, `${sanitizedBase}_fast_cut`, ext);
      const startSec = Number(opts.startTimeSeconds);
      const duration = Number(opts.endTimeSeconds) - startSec;
      const args = ['-y', '-ss', startSec.toFixed(3), '-i', inputPath, '-t', duration.toFixed(3), '-c', 'copy', '-avoid_negative_ts', 'make_zero'];
      if (FASTSTART_EXTENSIONS.has(ext.toLowerCase())) args.push('-movflags', '+faststart');
      args.push(outputPath);
      jobs.push({
        label: 'Cutting without re-encoding...',
        args,
        outputPath,
        duration
      });
    } else if (mode === 'precise') {
      const outputPath = freeOutputPath(outputDir, `${sanitizedBase}_precise_cut`, reencodeExt);
      const startSec = Number(opts.startTimeSeconds);
      const duration = Number(opts.endTimeSeconds) - startSec;
      jobs.push(encodeJob({
        label: 'Cutting and re-encoding for an exact cut...',
        // Seeking before -i is just as exact when re-encoding, and skips decoding everything before the cut.
        before: ['-y', '-ss', startSec.toFixed(3), '-i', inputPath, '-t', duration.toFixed(3)],
        reencodeExt,
        meta: null,
        outputPath,
        duration
      }));
    } else if (mode === 'chunks') {
      const seg = Number(opts.segmentTimeSeconds);
      if (!Number.isFinite(seg) || seg <= 0) {
        throw new Error('Chunk duration must be greater than 0 seconds.');
      }
      const chunkExt = ext || '.mp4';
      const escapedDir = outputDir.replace(/%/g, '%%');
      const outputPattern = path.join(escapedDir, `part%03d${chunkExt}`);
      const realPattern = path.join(outputDir, `part%03d${chunkExt}`);
      if (fs.existsSync(outputDir)) {
        const existing = fs.readdirSync(outputDir);
        for (const f of existing) {
          if (/^part\d+/.test(f) && f.endsWith(chunkExt)) {
            try { fs.unlinkSync(path.join(outputDir, f)); } catch {}
          }
        }
      }

      const meta = await probeLocalVideo(inputPath);
      if (cancelToken !== null && ctx.getDownloadCancelToken && cancelToken !== ctx.getDownloadCancelToken()) {
        const cancelled = new Error('Division cancelled.');
        cancelled.cancelled = true;
        throw cancelled;
      }
      jobs.push({
        label: 'Splitting into equal parts...',
        args: ['-y', '-i', inputPath, '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-f', 'segment', '-segment_time', String(seg), '-reset_timestamps', '1', outputPattern],
        isSegment: true,
        outputPattern: realPattern,
        duration: meta.duration
      });
    } else if (mode === 'spatial') {
      const regions = [
        { key: 'left', label: 'Left', filter: 'crop=trunc(iw/4)*2:trunc(ih/2)*2:0:0' },
        { key: 'right', label: 'Right', filter: 'crop=trunc(iw/4)*2:trunc(ih/2)*2:trunc(iw/4)*2:0' },
        { key: 'top', label: 'Top', filter: 'crop=trunc(iw/2)*2:trunc(ih/4)*2:0:0' },
        { key: 'bottom', label: 'Bottom', filter: 'crop=trunc(iw/2)*2:trunc(ih/4)*2:0:trunc(ih/4)*2' }
      ];

      if (fs.existsSync(outputDir)) {
        const existing = fs.readdirSync(outputDir);
        for (const f of existing) {
          if (regions.some((r) => opts[r.key] && f.endsWith(`_${r.key}${reencodeExt}`))) {
            try { fs.unlinkSync(path.join(outputDir, f)); } catch {}
          }
        }
      }

      const meta = await probeLocalVideo(inputPath);
      if (cancelToken !== null && ctx.getDownloadCancelToken && cancelToken !== ctx.getDownloadCancelToken()) {
        const cancelled = new Error('Division cancelled.');
        cancelled.cancelled = true;
        throw cancelled;
      }
      for (const region of regions) {
        if (!opts[region.key]) continue;
        const outputPath = path.join(outputDir, `${sanitizedBase}_${region.key}${reencodeExt}`);
        jobs.push(encodeJob({
          label: `Cropping the ${region.label.toLowerCase()} half...`,
          before: ['-y', '-i', inputPath, '-vf', region.filter],
          reencodeExt,
          meta,
          outputPath,
          duration: meta.duration
        }));
      }
    }

    if (jobs.length === 0) {
      throw new Error('No crop regions selected. Please select at least one region for spatial crop.');
    }
    
    const filePaths = await runFfmpegQueue(jobs, win);
    send('divide-complete', { filePaths, outputDir });
    
    if (ctx.settings.autoOpenFolder) {
      ctx.openFolderOrRevealItem(outputDir);
    }
  } catch (err) {
    let message = err.message || 'An error occurred during division.';
    if (err && err.cancelled) {
      send('divide-status', '[DIVIDER] Division cancelled.');
    } else {
      console.error('Divide error:', err);
      if (/No such file/i.test(message) && !fs.existsSync(inputPath)) message = 'The video file is no longer there. Pick it again.';
    }
    send('divide-error', message);
  } finally {
    isDivideBusy = false;
  }
});

ctx.sanitizeFilename = sanitizeFilename;
ctx.getReencodeExtension = getReencodeExtension;
ctx.buildDivideOutputDir = buildDivideOutputDir;
ctx.freeOutputPath = freeOutputPath;
ctx.probeLocalVideo = probeLocalVideo;
ctx.parseFfmpegProgress = parseFfmpegProgress;
ctx.runSingleFfmpegJob = runSingleFfmpegJob;
ctx.runFfmpegQueue = runFfmpegQueue;
module.exports = { sanitizeFilename, getReencodeExtension, buildDivideOutputDir, probeLocalVideo, parseFfmpegProgress, runSingleFfmpegJob, runFfmpegQueue };
