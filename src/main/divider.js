const { app, BrowserWindow, WebContentsView, ipcMain, shell, dialog, protocol, net, nativeImage, session, clipboard } = require('electron');
const path = require('path');
const { spawn, exec, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const fs = require('fs');
const https = require('https');
const os = require('os');
const ctx = require('./ctx');
const { createOutputTracker } = require('./ytdlp-output');

// Video Divider Helpers & Handlers

// Windows device names cannot be used as file names (with or without an extension).
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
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

function getReencodeExtension(ext) {
  const normalized = String(ext || '').toLowerCase();
  return H264_CONTAINER_EXTENSIONS.has(normalized) ? ext : '.mp4';
}

function buildDivideOutputDir(inputPath) {
  const baseDir = ctx.settings.downloadDir || app.getPath('downloads');
  const ext = path.extname(inputPath);
  const baseName = path.basename(inputPath, ext);
  const sanitizedName = sanitizeFilename(baseName);
  const outputDir = path.join(baseDir, 'yt-divided', sanitizedName);
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }
  return outputDir;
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

  // Check LRU cache
  const cached = ctx.probeMetadataCache.get(cacheKey);
  if (cached) {
    return Promise.resolve(cached);
  }

  // Check if identical probe is already in-flight
  if (ctx.inFlightProbes.has(cacheKey)) {
    return ctx.inFlightProbes.get(cacheKey);
  }

  const probePromise = new Promise((resolve, reject) => {
    const ffmpegPath = ctx.getFfmpegPath();
    const args = [];
    if (headers && headers.length > 0) {
      args.push('-headers', headers.join('\r\n') + '\r\n');
    }
    args.push('-i', filePath);
    const proc = spawn(ffmpegPath, args);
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
      try {
        proc.kill('SIGKILL');
      } catch (e) {
        try { proc.kill(); } catch (e2) {}
      }
      finish(emptyMeta());
    }, 4000);

    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('close', () => {
      const durationMatch = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/);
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

      const videoLine = stderr.split('\n').find(line => line.includes('Video:'));
      let width = 0;
      let height = 0;
      let vcodec = 'Unknown';
      let fps = 0;
      if (videoLine) {
        const resMatch = videoLine.match(/\b(\d{2,5})x(\d{2,5})\b/);
        if (resMatch) {
          width = parseInt(resMatch[1], 10);
          height = parseInt(resMatch[2], 10);
        }
        const codecMatch = videoLine.match(/Video:\s*([a-zA-Z0-9_-]+)/);
        if (codecMatch) {
          vcodec = codecMatch[1];
        }
        const fpsMatch = videoLine.match(/\b([0-9.]+)\s*fps\b/);
        if (fpsMatch) {
          fps = parseFloat(fpsMatch[1]);
        }
      }

      const audioLine = stderr.split('\n').find(line => line.includes('Audio:'));
      let acodec = 'None';
      if (audioLine) {
        const audioMatch = audioLine.match(/Audio:\s*([a-zA-Z0-9_-]+)/);
        if (audioMatch) {
          acodec = audioMatch[1];
        }
      }

      let size = currentSize;
      if (!size && !isRemote) {
        try {
          size = fs.statSync(filePath).size;
        } catch (e) {}
      }

      const hasUsefulMetadata = duration > 0 || width > 0 || vcodec !== 'Unknown' || acodec !== 'None';
      finish({
        duration,
        width,
        height,
        filename: path.basename(filePath),
        size,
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
  const match = stderrLine.match(/time=\s*(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/);
  if (match) {
    const hours = parseInt(match[1], 10);
    const minutes = parseInt(match[2], 10);
    const seconds = parseInt(match[3], 10);
    let ms = 0;
    if (match[4]) {
      const fraction = match[4];
      ms = parseInt(fraction, 10) / Math.pow(10, fraction.length);
    }
    const currentSeconds = hours * 3600 + minutes * 60 + seconds + ms;
    const progress = Math.min(100, Math.max(0, (currentSeconds / totalDuration) * 100));
    return progress;
  }
  return null;
}

function runSingleFfmpegJob(job, win, jobIndex, totalJobs) {
  return new Promise((resolve, reject) => {
    const ffmpegPath = ctx.getFfmpegPath();
    const args = job.args;
    
    if (win && !win.isDestroyed()) win.webContents.send('divide-status', `[FFmpeg] Spawning: ${ffmpegPath} ${args.join(' ')}`);
    const proc = spawn(ffmpegPath, args);
    ctx.registerProcess(proc, { isYtDlp: false, group: 'divide' });
    let stderr = '';
    
    proc.stderr.on('data', (data) => {
      const text = data.toString();
      stderr = (stderr + text).slice(-8000);
      
      if (job.duration) {
        const progress = parseFfmpegProgress(text, job.duration);
        if (progress !== null) {
          const overallProgress = (jobIndex / totalJobs) * 100 + (progress / totalJobs);
          if (win && !win.isDestroyed()) win.webContents.send('divide-progress', Math.round(overallProgress));
        }
      }
    });
    
    proc.on('close', (code) => {
      if (code === null || ctx.wasProcessStopped(proc)) {
        // Killed (user cancelled / channel switch; Windows taskkill reports a non-null code) - not a real ffmpeg failure
        const cancelled = new Error('Division cancelled.');
        cancelled.cancelled = true;
        reject(cancelled);
      } else if (code === 0) {
        if (job.isSegment) {
          const dir = path.dirname(job.outputPattern);
          const ext = path.extname(job.outputPattern);
          const files = fs.readdirSync(dir)
            .filter(f => /^part\d+\./.test(f) && f.endsWith(ext))
            .map(f => path.join(dir, f));
          resolve(files);
        } else {
          resolve(job.outputPath);
        }
      } else {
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
  const filePaths = [];
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    if (win && !win.isDestroyed()) win.webContents.send('divide-status', `[Job ${i+1}/${jobs.length}] Running: ${job.label}`);
    
    try {
      const outputFilePath = await runSingleFfmpegJob(job, win, i, jobs.length);
      if (outputFilePath) {
        if (Array.isArray(outputFilePath)) {
          filePaths.push(...outputFilePath);
        } else {
          filePaths.push(outputFilePath);
        }
      }
    } catch (err) {
      if (err && err.cancelled) throw err;
      throw new Error(`Job ${i+1} failed: ${err.message}`);
    }
  }
  return filePaths;
}

// IPC Handlers
ipcMain.handle('select-video-file', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [
      { name: 'Video Files', extensions: ['mp4', 'webm', 'mkv', 'mov', 'avi', 'mpv', 'flv'] }
    ],
    title: 'Select Video File'
  });
  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0];
  }
  return null;
});

ipcMain.handle('get-file-url', (event, filePath) => {
  return pathToFileURL(filePath).href;
});

ipcMain.handle('probe-local-video', async (event, filePath) => {
  try {
    return await probeLocalVideo(filePath);
  } catch (err) {
    console.error('Probe failed:', err);
    throw err;
  }
});

ipcMain.on('divider-import-url', async (event, { url, quality }) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (ctx.isYtDlpSwitchInProgress(win, 'download-error')) return;

  const baseDir = ctx.settings.downloadDir || app.getPath('downloads');
  const sourcesDir = path.join(baseDir, 'yt-divided', 'sources');
  
  if (!fs.existsSync(sourcesDir)) {
    fs.mkdirSync(sourcesDir, { recursive: true });
  }

  const outPath = path.join(sourcesDir, '%(title)s.%(ext)s');
  const args = await ctx.buildVideoDownloadArgs({ url, quality, outPath });
  args.unshift('--no-playlist'); // one source video, even when the link also names a playlist

  const send = (channel, payload) => {
    if (typeof ctx.safeSend === 'function') ctx.safeSend(win, channel, payload);
    else if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };
  send('download-status', `[DIVIDER IMPORT] Starting source download for ${url}...`);
  
  const ytDlpPath = ctx.getYtDlpPath();
  const downloadStartedAt = Date.now();
  const ytProcess = spawn(ytDlpPath, args);
  ctx.registerYtDlpProcess(ytProcess, { group: 'divide' });
  const throttledProgress = ctx.createThrottledProgressSender(win, 'download-progress', 50);
  const output = createOutputTracker();
  let finalPath = '';

  ytProcess.on('error', (err) => {
    throttledProgress.flush();
    send('download-error', `[DIVIDER IMPORT] Failed to start yt-dlp: ${err.message}`);
  });
  ytProcess.stdout.on('data', (data) => {
    const text = data.toString();
    throttledProgress.push(text);
    output.push(text);
  });

  ytProcess.stderr.on('data', (data) => throttledProgress.push(data.toString()));
  
  ytProcess.on('close', async (code) => {
    throttledProgress.flush();
    if (code === 0) {
      finalPath = ctx.resolveFinalDownloadPath(output.end().filePath, sourcesDir, downloadStartedAt);
      if (finalPath && fs.existsSync(finalPath)) {
        try {
          const meta = await probeLocalVideo(finalPath);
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
    } else if (code === null || ctx.wasProcessStopped(ytProcess)) {
      // Killed (user cancelled / channel switch) - the process registry already notified the renderer
    } else {
      send('download-error', `[DIVIDER IMPORT] yt-dlp failed with code ${code}`);
    }
  });
});

ipcMain.on('divide-video', async (event, { inputPath, mode, options }) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const send = (channel, payload) => {
    if (typeof ctx.safeSend === 'function') ctx.safeSend(win, channel, payload);
    else if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };
  send('divide-status', `[DIVIDER] Initializing video divider in ${mode.toUpperCase()} mode...`);
  
  try {
    const jobs = [];
    const ext = path.extname(inputPath);
    // Re-encoded outputs (H.264 + AAC) cannot go into every container (e.g. .webm), so
    // they use reencodeExt; stream-copy outputs keep the input's own extension.
    const reencodeExt = getReencodeExtension(ext);
    const baseName = path.basename(inputPath, ext);
    const sanitizedBase = sanitizeFilename(baseName);
    if ((mode === 'fast' || mode === 'precise') && !(options.endTimeSeconds > options.startTimeSeconds)) {
      throw new Error('The end of the cut must be after its start.');
    }
    const outputDir = buildDivideOutputDir(inputPath);

    if (mode === 'fast') {
      const outputPath = freeOutputPath(outputDir, `${sanitizedBase}_fast_cut`, ext);
      const duration = options.endTimeSeconds - options.startTimeSeconds;
      jobs.push({
        label: 'Fast Split',
        args: ['-y', '-ss', options.startTimeStr, '-i', inputPath, '-t', duration.toFixed(3), '-c', 'copy', outputPath],
        outputPath,
        duration: duration
      });
    } else if (mode === 'precise') {
      const outputPath = freeOutputPath(outputDir, `${sanitizedBase}_precise_cut`, reencodeExt);
      const duration = options.endTimeSeconds - options.startTimeSeconds;
      jobs.push({
        label: 'Precise Split (Re-encode)',
        // Seeking before -i is just as exact when re-encoding, and skips decoding everything before the cut.
        args: ['-y', '-ss', options.startTimeStr, '-i', inputPath, '-t', duration.toFixed(3), '-c:v', 'libx264', '-preset', 'faster', '-threads', '0', '-crf', '18', '-c:a', 'aac', outputPath],
        outputPath,
        duration: duration
      });
    } else if (mode === 'chunks') {
      const outputPattern = path.join(outputDir, `part%03d${ext}`);
      if (fs.existsSync(outputDir)) {
        const existing = fs.readdirSync(outputDir);
        for (const f of existing) {
          if (/^part\d+/.test(f) && f.endsWith(ext)) {
            try { fs.unlinkSync(path.join(outputDir, f)); } catch(e){}
          }
        }
      }

      const meta = await probeLocalVideo(inputPath);
      jobs.push({
        label: 'Equal Chunks Segmentation',
        args: ['-y', '-i', inputPath, '-c', 'copy', '-f', 'segment', '-segment_time', options.segmentTimeSeconds.toString(), '-reset_timestamps', '1', outputPattern],
        isSegment: true,
        outputPattern,
        duration: meta.duration
      });
    } else if (mode === 'spatial') {
      const regions = [
        { key: 'left', label: 'Left', filter: 'crop=iw/2:ih:0:0' },
        { key: 'right', label: 'Right', filter: 'crop=iw/2:ih:iw/2:0' },
        { key: 'top', label: 'Top', filter: 'crop=iw:ih/2:0:0' },
        { key: 'bottom', label: 'Bottom', filter: 'crop=iw:ih/2:0:ih/2' }
      ];

      if (fs.existsSync(outputDir)) {
        const existing = fs.readdirSync(outputDir);
        for (const f of existing) {
          if (regions.some(r => f.endsWith(`_${r.key}${reencodeExt}`))) {
            try { fs.unlinkSync(path.join(outputDir, f)); } catch(e){}
          }
        }
      }

      const meta = await probeLocalVideo(inputPath);
      for (const region of regions) {
        if (!options[region.key]) continue;
        const outputPath = path.join(outputDir, `${sanitizedBase}_${region.key}${reencodeExt}`);
        jobs.push({
          label: `Spatial Split: ${region.label}`,
          // Audio is re-encoded to AAC: copying Opus/Vorbis/etc. into .mp4 is not reliable.
          args: ['-y', '-i', inputPath, '-vf', region.filter, '-c:v', 'libx264', '-preset', 'faster', '-threads', '0', '-crf', '18', '-c:a', 'aac', outputPath],
          outputPath,
          duration: meta.duration
        });
      }
    }

    if (jobs.length === 0) {
      throw new Error('No crop regions selected. Please select at least one region for spatial crop.');
    }
    
    const filePaths = await runFfmpegQueue(jobs, win);
    send('divide-status', `All splitting jobs completed successfully! Saved to: ${outputDir}`);
    send('divide-complete', { filePaths, outputDir });
    
    if (ctx.settings.autoOpenFolder) {
      ctx.openFolderOrRevealItem(outputDir);
    }
  } catch (err) {
    if (err && err.cancelled) {
      send('divide-status', '[DIVIDER] Division cancelled.');
    } else {
      console.error('Divide error:', err);
    }
    send('divide-error', err.message || 'An error occurred during division.');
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
