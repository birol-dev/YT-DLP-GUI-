const { app, BrowserWindow, WebContentsView, ipcMain, shell, dialog, protocol, net, nativeImage, session, clipboard } = require('electron');
const path = require('path');
const { spawn, exec, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const fs = require('fs');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const ctx = require('./ctx');
const { createOutputTracker, createErrorCollector, describeYtDlpError } = require('./ytdlp-output');

// ==========================================
// Music Finder Tab Logic (Zero fluent-ffmpeg overhead)
// ==========================================

let isScanRunning = false;

// Killing child processes is not enough to cancel a scan: between two of them it only waits for the
// recognition service. The flag ends the loop, the controller ends the waiting.
function createScan() {
  return { cancelled: false, controller: new AbortController() };
}
let currentScan = null;

function lookupSignal(scan) {
  return AbortSignal.any([scan.controller.signal, AbortSignal.timeout(15000)]);
}

function secondsToHHMMSS(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '00:00';
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = Math.floor(totalSeconds % 60);
  const pad = (v) => (v < 10 ? '0' + v : '' + v);
  if (h > 0) return `${pad(h)}:${pad(m)}:${pad(s)}`;
  return `${pad(m)}:${pad(s)}`;
}

function isSameTrack(track1, track2) {
  if (!track1 || !track2) return false;

  if (track1.recordingId && track2.recordingId) {
    return track1.recordingId === track2.recordingId;
  }

  const normalize = (str) => String(str || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const title1 = normalize(track1.title);
  const title2 = normalize(track2.title);
  if (!title1 || title1 !== title2) return false;
  return normalize(track1.artist) === normalize(track2.artist);
}

function extractTrackInfo(apiResponse) {
  if (!apiResponse || apiResponse.status !== 'ok' || !apiResponse.results || apiResponse.results.length === 0) {
    return null;
  }

  const results = [...apiResponse.results].sort((a, b) => b.score - a.score);

  for (const match of results) {
    if (match.recordings && match.recordings.length > 0) {
      const recording = match.recordings.find(r => r.title && r.artists && r.artists.length > 0) || match.recordings[0];
      const title = recording.title || 'Unknown Title';
      const artist = recording.artists && recording.artists.length > 0
        ? recording.artists.map(a => a.name).join(', ')
        : 'Unknown Artist';

      const releaseGroup = recording.releasegroups && recording.releasegroups.length > 0
        ? recording.releasegroups[0]
        : null;

      const album = releaseGroup ? releaseGroup.title : '';
      const releaseGroupId = releaseGroup ? releaseGroup.id : '';
      const coverUrl = releaseGroupId ? `https://coverartarchive.org/release-group/${releaseGroupId}/front-250` : '';

      return {
        title,
        artist,
        album,
        coverUrl,
        recordingId: recording.id
      };
    }
  }
  return null;
}

function generateAcrcloudSignature(method, uri, accessKey, accessSecret, dataType, timestamp) {
  const signatureVersion = '1';
  const stringToSign = `${method}\n${uri}\n${accessKey}\n${dataType}\n${signatureVersion}\n${timestamp}`;
  return crypto
    .createHmac('sha1', accessSecret)
    .update(stringToSign)
    .digest('base64');
}

function extractAcrcloudTrackInfo(apiResponse) {
  if (!apiResponse || !apiResponse.status || apiResponse.status.code !== 0 || !apiResponse.metadata || !apiResponse.metadata.music || apiResponse.metadata.music.length === 0) {
    return null;
  }

  const musicList = [...apiResponse.metadata.music].sort((a, b) => b.score - a.score);
  const bestMatch = musicList[0];

  const title = bestMatch.title || 'Unknown Title';
  const artist = bestMatch.artists && bestMatch.artists.length > 0
    ? bestMatch.artists.map(a => a.name).join(', ')
    : 'Unknown Artist';
  const album = bestMatch.album ? bestMatch.album.name : '';

  let coverUrl = '';
  if (bestMatch.external_metadata && bestMatch.external_metadata.spotify && bestMatch.external_metadata.spotify.track && bestMatch.external_metadata.spotify.track.album) {
    const spAlbum = bestMatch.external_metadata.spotify.track.album;
    if (spAlbum.images && spAlbum.images.length > 0) {
      coverUrl = spAlbum.images[0].url;
    }
  }

  return {
    title,
    artist,
    album,
    coverUrl,
    recordingId: bestMatch.acrid
  };
}

// Every query value is URL-encoded; "recordings+releasegroups" is AcoustID's own '+' separator.
function buildAcoustidLookupUrl(clientKey, durationSeconds, fingerprint) {
  const query = [
    `client=${encodeURIComponent(String(clientKey))}`,
    'meta=recordings+releasegroups',
    `duration=${encodeURIComponent(String(durationSeconds))}`,
    `fingerprint=${encodeURIComponent(String(fingerprint))}`
  ].join('&');
  return `https://api.acoustid.org/v2/lookup?${query}`;
}

function runFpcalc(filePath) {
  return new Promise((resolve, reject) => {
    const fpcalcPath = ctx.getFpcalcPath();
    const proc = spawn(fpcalcPath, [filePath], { windowsHide: true });
    ctx.registerProcess(proc, { isYtDlp: false, group: 'scan' });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (typeof ctx.killProcessTree === 'function') ctx.killProcessTree(proc).catch(() => {});
      else { try { proc.kill('SIGKILL'); } catch {} }
      reject(new Error('fpcalc timed out after 30s'));
    }, 30000);

    proc.stdout.on('data', (data) => { stdout += data.toString(); });
    proc.stderr.on('data', (data) => { stderr += data.toString(); });

    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        const fingerprintMatch = stdout.match(/^FINGERPRINT=(.+)$/m);
        const durationMatch = stdout.match(/^DURATION=(.+)$/m);

        if (fingerprintMatch) {
          resolve({
            fingerprint: fingerprintMatch[1].trim(),
            duration: durationMatch ? parseFloat(durationMatch[1].trim()) : null
          });
        } else {
          reject(new Error('No fingerprint found in fpcalc output'));
        }
      } else {
        reject(new Error(`fpcalc failed with code ${code}: ${stderr}`));
      }
    });

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function extractAudioSlice(inputPath, startTime, sliceLen, slicePath) {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      '-ss', String(startTime),
      '-i', inputPath,
      '-t', String(sliceLen),
      '-vn', '-sn', '-dn',
      '-ac', '1',
      '-ar', '16000',
      '-y', slicePath
    ];
    const proc = spawn(ctx.getFfmpegPath(), args, { windowsHide: true });
    ctx.registerProcess(proc, { isYtDlp: false, group: 'scan' });
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (typeof ctx.killProcessTree === 'function') ctx.killProcessTree(proc).catch(() => {});
      else { try { proc.kill('SIGKILL'); } catch {} }
      reject(new Error('FFmpeg slice timed out after 30s'));
    }, 30000);

    proc.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-2000); });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(ctx.wasProcessStopped(proc) ? 'Scan cancelled.' : `FFmpeg slice failed with code ${code}: ${stderr}`));
    });
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`FFmpeg slice failed: ${err.message}`));
    });
  });
}

// A scan can outlive the window it was started from.
function sendTo(win, channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

async function cleanupDirectory(dirPath) {
  try {
    if (dirPath && fs.existsSync(dirPath)) {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
    }
  } catch (err) {
    console.error('Failed to cleanup temp directory:', err);
  }
}

async function performLocalFileRecognition(inputPath, win, scan = createScan()) {
  const tempDir = path.join(app.getPath('temp'), `yt-music-finder-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`);
  try {
    if (!inputPath || typeof inputPath !== 'string' || !fs.existsSync(inputPath)) {
      throw new Error(`File does not exist: ${inputPath}`);
    }

    // Each recognition service validates only its own prerequisites.
    const service = ctx.settings.musicFinderService === 'acrcloud' ? 'acrcloud' : 'acoustid';
    const acoustidKey = String(ctx.settings.acoustidKey || '').trim();
    const accessKey = String(ctx.settings.acrcloudKey || '').trim();
    const accessSecret = String(ctx.settings.acrcloudSecret || '').trim();
    const rawHost = String(ctx.settings.acrcloudHost || 'identify-us-west-2.acrcloud.com').trim();
    const host = rawHost.replace(/^https?:\/\//i, '').replace(/\/+$/, '') || 'identify-us-west-2.acrcloud.com';

    if (service === 'acoustid') {
      if (!acoustidKey || acoustidKey === 'YOUR_CLIENT_API_KEY' || acoustidKey === 'YOUR_ACOUSTID_CLIENT_KEY') {
        throw new Error('AcoustID Client API Key is missing. Please go to the Settings tab, obtain a free key from acoustid.org, and save it to enable the Music Finder.');
      }

      const fpcalcPath = ctx.getFpcalcPath();
      if (fpcalcPath === 'fpcalc') {
        const globalFpcalcAvailable = await ctx.isCommandInPath('fpcalc');
        if (!globalFpcalcAvailable) {
          throw new Error('Chromaprint fingerprint utility (fpcalc) is not installed. Please restart the app to trigger environment setup and download the required binary.');
        }
      }
    } else if (!accessKey || !accessSecret) {
      throw new Error('ACRCloud credentials are not configured. Please verify your Access Key and Access Secret in the Settings tab.');
    }

    sendTo(win, 'scan-status', 'Probing file duration...');
    sendTo(win, 'scan-progress', 5);

    const meta = await ctx.probeLocalVideo(inputPath);
    const duration = Number(meta && meta.duration) || 0;
    if (!(duration >= 1)) {
      throw new Error('Could not determine audio/video file duration. The file format may be unsupported.');
    }

    sendTo(win, 'scan-status', `File loaded. Duration: ${Math.round(duration)}s. Creating slices...`);
    sendTo(win, 'scan-progress', 10);

    await fs.promises.mkdir(tempDir, { recursive: true });

    const scanInterval = Math.max(10, Number(ctx.settings.acoustidScanInterval) || 90);
    const sliceLen = Math.min(30, Math.floor(duration));
    const slicePoints = [];
    for (let t = 0; t + sliceLen <= duration; t += scanInterval) {
      slicePoints.push(t);
    }
    if (slicePoints.length === 0 && duration > 0) {
      slicePoints.push(0);
    }

    sendTo(win, 'scan-status', `Scanning at ${slicePoints.length} interval(s) across the track...`);

    const allResults = new Array(slicePoints.length);
    let completedCount = 0;
    let lastProgressSent = 10;
    let fatalError = null;

    // Rate-limit AcoustID lookups by start-timestamp spacing (max ~3 req/s) without blocking slicing/fpcalc
    let nextAcoustidSlotAt = 0;
    const waitAcoustidSlot = async () => {
      const now = Date.now();
      const scheduled = Math.max(now, nextAcoustidSlotAt);
      nextAcoustidSlotAt = scheduled + 340;
      const delay = scheduled - now;
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    };

    const concurrency = Math.min(slicePoints.length, Math.max(1, Math.min(4, os.cpus().length)));
    let nextIndex = 0;

    async function processSlice(i) {
      const startTime = slicePoints[i];
      const slicePath = path.join(tempDir, `slice_${i}.wav`);
      try {
        sendTo(win, 'scan-status', `[${i + 1}/${slicePoints.length}] Slicing audio at ${secondsToHHMMSS(startTime)}...`);
        await extractAudioSlice(inputPath, startTime, sliceLen, slicePath);
        if (fatalError || scan.cancelled) return;

        let track = null;
        if (service === 'acoustid') {
          sendTo(win, 'scan-status', `[${i + 1}/${slicePoints.length}] Fingerprinting clip locally...`);
          const fpData = await runFpcalc(slicePath);
          if (fatalError || scan.cancelled) return;

          await waitAcoustidSlot();
          if (fatalError || scan.cancelled) return;

          sendTo(win, 'scan-status', `[${i + 1}/${slicePoints.length}] Querying AcoustID database...`);
          const response = await fetch(
            buildAcoustidLookupUrl(acoustidKey, Math.round(duration), fpData.fingerprint),
            { signal: lookupSignal(scan) }
          );

          let apiData = null;
          try { apiData = await response.json(); } catch {}

          if (!response.ok) {
            const errMsg = apiData && apiData.error && apiData.error.message ? apiData.error.message : '';
            if (response.status === 403 || /invalid client/i.test(errMsg)) {
              const authErr = new Error('Invalid AcoustID API Key. Please verify your Client API Key in the Settings tab.');
              authErr.fatal = true;
              throw authErr;
            }
            throw new Error(`AcoustID lookup failed (${response.status}${errMsg ? `: ${errMsg}` : ''}).`);
          }

          if (apiData && apiData.error) {
            if (apiData.error.message && /invalid client/i.test(apiData.error.message)) {
              const authErr = new Error('Invalid AcoustID API Key. Please verify your Client API Key in the Settings tab.');
              authErr.fatal = true;
              throw authErr;
            }
            throw new Error(`AcoustID API Error: ${apiData.error.message || 'Unknown error'}`);
          }

          track = extractTrackInfo(apiData);
        } else {
          sendTo(win, 'scan-status', `[${i + 1}/${slicePoints.length}] Querying ACRCloud database...`);
          const timestamp = Math.floor(Date.now() / 1000).toString();
          const signature = generateAcrcloudSignature('POST', '/v1/identify', accessKey, accessSecret, 'audio', timestamp);

          const fileBuffer = await fs.promises.readFile(slicePath);
          if (scan.cancelled) return;
          const fileBlob = new Blob([fileBuffer], { type: 'audio/wav' });
          const formData = new FormData();
          formData.append('sample', fileBlob, 'slice.wav');
          formData.append('access_key', accessKey);
          formData.append('data_type', 'audio');
          formData.append('signature_version', '1');
          formData.append('timestamp', timestamp);
          formData.append('signature', signature);
          formData.append('sample_bytes', fileBuffer.length.toString());

          const response = await fetch(`https://${host}/v1/identify`, {
            method: 'POST',
            body: formData,
            signal: lookupSignal(scan)
          });

          if (!response.ok) {
            throw new Error(`ACRCloud lookup failed with server status ${response.status}.`);
          }

          const apiData = await response.json();
          if (apiData && apiData.status) {
            const code = apiData.status.code;
            if (code === 3001 || code === 3003 || code === 3015) {
              const authErr = new Error('Invalid ACRCloud Access Key or Access Secret. Please verify your credentials in Settings.');
              authErr.fatal = true;
              throw authErr;
            } else if (code !== 0 && code !== 1001) {
              throw new Error(`ACRCloud API Error: ${apiData.status.msg || 'Unknown error'} (Code ${code})`);
            }
          }

          track = extractAcrcloudTrackInfo(apiData);
        }

        allResults[i] = {
          timestamp: startTime,
          timestampStr: secondsToHHMMSS(startTime),
          track
        };
      } catch (err) {
        if (scan.cancelled) return;
        if (err && (err.fatal || /Scan cancelled/i.test(err.message))) {
          fatalError = err;
          throw err;
        }
        sendTo(win, 'scan-status', `[${i + 1}/${slicePoints.length}] Warning at ${secondsToHHMMSS(startTime)}: ${err.message}`);
        allResults[i] = {
          timestamp: startTime,
          timestampStr: secondsToHHMMSS(startTime),
          track: null
        };
      } finally {
        fs.promises.unlink(slicePath).catch(() => {});
        completedCount += 1;
        const pct = Math.round(10 + (completedCount / slicePoints.length) * 80);
        if (pct !== lastProgressSent) {
          lastProgressSent = pct;
          sendTo(win, 'scan-progress', pct);
        }
      }
    }

    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (!fatalError && !scan.cancelled && nextIndex < slicePoints.length) {
        const idx = nextIndex++;
        await processSlice(idx);
      }
    }));

    if (scan.cancelled) return; // the cancel request already told the window
    if (fatalError) throw fatalError;

    sendTo(win, 'scan-status', 'Aggregating results and cleaning up...');
    sendTo(win, 'scan-progress', 95);

    const filteredResults = [];
    let lastTrack = null;

    for (const res of allResults) {
      if (!res) continue;
      if (res.track) {
        if (!lastTrack || !isSameTrack(lastTrack, res.track)) {
          filteredResults.push(res);
          lastTrack = res.track;
        }
      } else {
        lastTrack = null;
      }
    }

    sendTo(win, 'scan-progress', 100);
    sendTo(win, 'scan-status', `Scanning complete. Found ${filteredResults.length} song(s).`);
    sendTo(win, 'scan-complete', filteredResults);

  } catch (err) {
    if (scan.cancelled) return;
    console.error('Scan local file error:', err);
    sendTo(win, 'scan-error', err.message || 'An error occurred during file scanning.');
  } finally {
    await cleanupDirectory(tempDir);
  }
}

ipcMain.handle('select-audio-video-file', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [
      { name: 'Audio/Video Files', extensions: ['mp3', 'wav', 'm4a', 'flac', 'ogg', 'opus', 'aac', 'mp4', 'mkv', 'mov', 'webm', 'avi', 'm4v'] },
      { name: 'All Files', extensions: ['*'] }
    ],
    title: 'Select Audio or Video File'
  });
  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0];
  }
  return null;
});

ipcMain.on('scan-local-file', async (event, filePath) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (isScanRunning) {
    sendTo(win, 'scan-error', 'A music scan is already in progress.');
    return;
  }
  isScanRunning = true;
  currentScan = createScan();
  try {
    await performLocalFileRecognition(filePath, win, currentScan);
  } finally {
    isScanRunning = false;
  }
});

ipcMain.on('scan-youtube-url', async (event, url) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (ctx.isYtDlpSwitchInProgress(win, 'scan-error')) return;
  if (isScanRunning) {
    sendTo(win, 'scan-error', 'A music scan is already in progress.');
    return;
  }
  if (!url || typeof url !== 'string' || !url.trim()) {
    sendTo(win, 'scan-error', 'Invalid URL provided.');
    return;
  }

  isScanRunning = true;
  const scan = createScan();
  currentScan = scan;
  sendTo(win, 'scan-status', 'Downloading the audio track...');
  sendTo(win, 'scan-progress', 2);

  const scanDir = path.join(app.getPath('temp'), `yt-music-finder-url-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`);
  try {
    await fs.promises.mkdir(scanDir, { recursive: true });
    const tempOutPattern = path.join(scanDir, 'temp_scan.%(ext)s');
    const runtimePrefix = typeof ctx.getYtDlpRuntimePrefixArgs === 'function' ? ctx.getYtDlpRuntimePrefixArgs() : [];
    const hasFfmpegLoc = runtimePrefix.includes('--ffmpeg-location');
    // Download bestaudio directly without slow MP3 re-encode — FFmpeg slices directly from M4A/WebM!
    const args = [
      ...runtimePrefix,
      '--no-playlist', // scan this video, not the whole list the link came from
      '-f', 'bestaudio/best',
      '--concurrent-fragments', '8',
      '-o', tempOutPattern,
      '--no-mtime'
    ];
    if (!hasFfmpegLoc && fs.existsSync(ctx.localFfmpeg)) {
      args.push('--ffmpeg-location', ctx.localBinDir);
    }
    args.push('--', url.trim());
    const finalArgs = await ctx.appendYtDlpCookieArgs(args);

    const ytDlpPath = ctx.getYtDlpPath();
    const downloadStartedAt = Date.now();

    if (scan.cancelled) {
      isScanRunning = false;
      await cleanupDirectory(scanDir);
      return;
    }

    const ytProcess = spawn(ytDlpPath, finalArgs, ctx.getYtDlpSpawnOptions());
    ctx.registerYtDlpProcess(ytProcess, { group: 'scan' });
    const output = createOutputTracker();
    const errors = createErrorCollector();
    let hasSentError = false;
    let lastProgress = 2;

    ytProcess.on('error', (err) => {
      if (hasSentError) return;
      hasSentError = true;
      isScanRunning = false;
      cleanupDirectory(scanDir);
      sendTo(win, 'scan-error', `Failed to start yt-dlp: ${err.message}`);
    });

    ytProcess.stderr.on('data', (data) => {
      errors.push(data);
    });

    ytProcess.stdout.on('data', (data) => {
      const text = data.toString();
      output.push(text);
      const percentMatch = text.match(/\[download\]\s+([0-9.]+)%/);
      if (percentMatch) {
        const percentage = parseFloat(percentMatch[1]);
        const scaled = Math.round(2 + (percentage / 100) * 8); // Scaled from 2% to 10%
        if (scaled !== lastProgress) {
          lastProgress = scaled;
          sendTo(win, 'scan-progress', scaled);
        }
      }
    });

    ytProcess.on('close', async (code) => {
      try {
        if (hasSentError) return;
        if (code === 0) {
          const tracked = output.end();
          const finalPath = ctx.resolveFinalDownloadPath(tracked.filePath, scanDir, downloadStartedAt);
          if (finalPath && fs.existsSync(finalPath)) {
            sendTo(win, 'scan-status', 'Audio download completed. Commencing recognition loop...');
            await performLocalFileRecognition(finalPath, win, scan);
          } else {
            hasSentError = true;
            sendTo(win, 'scan-error', 'Failed to locate the downloaded audio file.');
          }
        } else if (code === null || ctx.wasProcessStopped(ytProcess)) {
          hasSentError = true;
          sendTo(win, 'scan-error', 'Audio download was cancelled.');
        } else {
          hasSentError = true;
          sendTo(win, 'scan-error', `The audio could not be downloaded. ${describeYtDlpError(errors.end()) || `yt-dlp ended with code ${code}.`}`);
        }
      } finally {
        isScanRunning = false;
        await cleanupDirectory(scanDir);
      }
    });
  } catch (err) {
    isScanRunning = false;
    await cleanupDirectory(scanDir);
    sendTo(win, 'scan-error', err.message || 'Failed to scan YouTube URL.');
  }
});

if (ipcMain) {
  ipcMain.handle('cancel-scan', async (event) => {
    const win = BrowserWindow ? BrowserWindow.fromWebContents(event.sender) : null;
    if (currentScan) {
      currentScan.cancelled = true;
      currentScan.controller.abort();
    }
    await ctx.stopAllBlockingTasks(win, 'user cancelled music scan', {
      groups: ['scan'],
      alwaysNotify: ['scan']
    });
    // Let it wind down first, so the next scan is not turned away as "already in progress".
    for (let i = 0; i < 60 && isScanRunning; i++) await ctx.sleep(50);
    return { ok: true };
  });
}

ctx.secondsToHHMMSS = secondsToHHMMSS;
ctx.isSameTrack = isSameTrack;
ctx.extractTrackInfo = extractTrackInfo;
ctx.generateAcrcloudSignature = generateAcrcloudSignature;
ctx.extractAcrcloudTrackInfo = extractAcrcloudTrackInfo;
ctx.buildAcoustidLookupUrl = buildAcoustidLookupUrl;
ctx.runFpcalc = runFpcalc;
ctx.cleanupDirectory = cleanupDirectory;
ctx.performLocalFileRecognition = performLocalFileRecognition;
module.exports = { secondsToHHMMSS, isSameTrack, extractTrackInfo, generateAcrcloudSignature, extractAcrcloudTrackInfo, buildAcoustidLookupUrl, runFpcalc, cleanupDirectory, performLocalFileRecognition };
