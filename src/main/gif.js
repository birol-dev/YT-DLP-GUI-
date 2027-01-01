const { app, BrowserWindow, WebContentsView, ipcMain, shell, dialog, protocol, net, nativeImage, session, clipboard } = require('electron');
const path = require('path');
const { spawn, exec, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const fs = require('fs');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const ctx = require('./ctx');
const { ensureSaveFolder } = require('./folders');
const { createLineSplitter } = require('./ytdlp-output');

let isGifBusy = false;
let gifCancelRequested = false; // also covers the moment between the two FFmpeg passes

function getGifOutputPath(inputPath) {
  const gifOutputDir = ensureSaveFolder('gif-exports');
  const ext = path.extname(inputPath);
  const baseName = path.basename(inputPath, ext);
  // Unicode-safe sanitiser from divider.js (keeps non-ASCII titles readable)
  const sanitized = typeof ctx.sanitizeFilename === 'function'
    ? ctx.sanitizeFilename(baseName, 'gif')
    : baseName.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_');
  const timestamp = Date.now();
  const suffix = crypto.randomUUID ? crypto.randomUUID().slice(0, 6) : Math.random().toString(36).slice(2, 8);
  return path.join(gifOutputDir, `${sanitized}_${timestamp}_${suffix}.gif`);
}

function runGifFfmpeg(ffmpegPath, args, duration, onProgress) {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    ctx.registerProcess(proc, { isYtDlp: false, group: 'gif' });

    let stderr = '';
    let settled = false;
    const splitter = createLineSplitter((line) => {
      if (typeof onProgress === 'function' && duration > 0 && typeof ctx.parseFfmpegProgress === 'function') {
        const p = ctx.parseFfmpegProgress(line, duration);
        if (p !== null) onProgress(p);
      }
    });

    proc.stderr.on('data', (data) => {
      const text = data.toString();
      stderr = (stderr + text).slice(-8000);
      splitter.push(text);
    });

    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      splitter.end();
      resolve({ code, stderr, stopped: ctx.wasProcessStopped(proc) });
    });

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      resolve({ code: -1, stderr: err.message, spawnError: err, stopped: false });
    });
  });
}

ipcMain.handle('convert-video-to-gif', async (event, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const send = (channel, data) => {
    if (typeof ctx.safeSend === 'function') ctx.safeSend(win, channel, data);
    else if (win && !win.isDestroyed()) win.webContents.send(channel, data);
  };
  const { inputPath, fps, width, startTime, endTime } = payload || {};

  if (isGifBusy) {
    const result = { success: false, error: 'A GIF conversion is already in progress.' };
    send('gif-finished', result);
    return result;
  }

  let outputPath = '';
  let palettePath = '';
  isGifBusy = true;
  gifCancelRequested = false;

  try {
    if (!inputPath || typeof inputPath !== 'string' || !fs.existsSync(inputPath) || !fs.statSync(inputPath).isFile()) {
      const result = { success: false, error: 'The video file is no longer there. Pick it again.' };
      send('gif-finished', result);
      return result;
    }

    const start = Number(startTime);
    const end = Number(endTime);
    const duration = end - start;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || !(duration > 0)) {
      const result = { success: false, error: 'End time must be greater than start time.' };
      send('gif-finished', result);
      return result;
    }
    if (duration > 60) {
      const result = { success: false, error: 'GIF duration cannot exceed 60 seconds.' };
      send('gif-finished', result);
      return result;
    }

    const safeFps = Math.min(60, Math.max(1, parseInt(fps, 10) || 15));
    const maxWidth = parseInt(width, 10);
    const scaleWidth = maxWidth > 0 ? `'min(iw,${Math.min(4096, maxWidth)})'` : 'iw';
    const scaleExpr = `fps=${safeFps},scale=${scaleWidth}:-1:flags=bicubic`;

    outputPath = getGifOutputPath(inputPath);
    const ffmpegPath = ctx.getFfmpegPath();

    // Estimate decoded RGBA buffer memory: if > 64 MB, use two-pass palettegen to avoid OOM/swapping
    const estWidth = maxWidth > 0 ? Math.min(1920, maxWidth) : 1280;
    const estHeight = Math.round(estWidth * 0.5625);
    const estBufferBytes = duration * safeFps * estWidth * estHeight * 4;
    const useTwoPass = estBufferBytes > 64 * 1024 * 1024;

    let lastProgress = -1;
    const emitProgress = (pct) => {
      const rounded = Math.min(100, Math.max(0, Math.round(pct)));
      if (rounded !== lastProgress) {
        lastProgress = rounded;
        send('gif-progress', rounded);
      }
    };

    let runResult;
    if (useTwoPass) {
      palettePath = path.join(os.tmpdir(), `ytdlp-gif-palette-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.png`);
      const pass1Args = [
        '-hide_banner', '-nostdin',
        '-ss', start.toFixed(3),
        '-i', inputPath,
        '-t', duration.toFixed(3),
        '-an', '-sn', '-dn',
        '-vf', `${scaleExpr},palettegen=stats_mode=diff`,
        '-threads', '0',
        '-y', palettePath
      ];
      runResult = await runGifFfmpeg(ffmpegPath, pass1Args, duration, (p) => emitProgress(p * 0.4));
      if (gifCancelRequested) runResult.stopped = true;
      if (runResult.code === 0 && !runResult.stopped) {
        const pass2Args = [
          '-hide_banner', '-nostdin',
          '-ss', start.toFixed(3),
          '-t', duration.toFixed(3), // has to stand before the video: in front of the palette it would limit only that
          '-i', inputPath,
          '-i', palettePath,
          '-an', '-sn', '-dn',
          '-lavfi', `${scaleExpr}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=3`,
          '-threads', '0',
          '-y', outputPath
        ];
        runResult = await runGifFfmpeg(ffmpegPath, pass2Args, duration, (p) => emitProgress(40 + p * 0.6));
      }
    } else {
      const args = [
        '-hide_banner', '-nostdin',
        '-ss', start.toFixed(3),
        '-i', inputPath,
        '-t', duration.toFixed(3),
        '-an', '-sn', '-dn',
        '-vf', `${scaleExpr},split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3`,
        '-threads', '0',
        '-y',
        outputPath
      ];
      runResult = await runGifFfmpeg(ffmpegPath, args, duration, emitProgress);
    }

    if (runResult.code === 0 && !runResult.stopped) {
      emitProgress(100);
      const result = { success: true, outputPath };
      send('gif-finished', result);
      return result;
    }

    try { if (outputPath && fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch {}
    if (runResult.stopped) {
      return { success: false, cancelled: true, error: 'GIF export was cancelled.' };
    }
    const errorMsg = runResult.spawnError
      ? `Failed to spawn FFmpeg: ${runResult.spawnError.message}`
      : (runResult.code === null
        ? 'GIF export was cancelled.'
        : `FFmpeg could not make this GIF: ${String(runResult.stderr || '').trim().split(/\r\n|\n|\r/).pop() || `exit code ${runResult.code}`}`);
    const result = { success: false, error: errorMsg };
    send('gif-finished', result);
    return result;
  } catch (err) {
    console.error('GIF conversion error:', err);
    try { if (outputPath && fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch {}
    const result = { success: false, error: err.message };
    send('gif-finished', result);
    return result;
  } finally {
    isGifBusy = false;
    if (palettePath) {
      try { fs.unlinkSync(palettePath); } catch {}
    }
  }
});

if (ipcMain) {
  ipcMain.handle('cancel-gif', async (event) => {
    const win = BrowserWindow ? BrowserWindow.fromWebContents(event.sender) : null;
    gifCancelRequested = true;
    await ctx.stopAllBlockingTasks(win, 'user cancelled GIF export', {
      groups: ['gif'],
      alwaysNotify: ['gif']
    });
    return { ok: true };
  });
}

ctx.getGifOutputPath = getGifOutputPath;
module.exports = { getGifOutputPath };
