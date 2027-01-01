const { app, BrowserWindow, WebContentsView, ipcMain, shell, dialog, protocol, net, nativeImage, session, clipboard } = require('electron');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { pipeline } = require('stream');
const { pathToFileURL } = require('url');
const fs = require('fs');
const https = require('https');
const os = require('os');
const ctx = require('./ctx');
ctx.saveSettingsInternal = ctx.saveSettingsInternal || (() => {});

// ffmpeg, ffprobe and fpcalc only understand the single-dash `-version` flag
// (`fpcalc --version` exits with code 2); yt-dlp and most other CLIs use `--version`.
function getVersionFlag(command) {
  return /^(ffmpeg|ffprobe|fpcalc)$/i.test(String(command || '')) ? '-version' : '--version';
}

function isCommandInPath(command) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let proc;
    try {
      proc = spawn(command, [getVersionFlag(command)], { windowsHide: true });
    } catch (e) {
      finish(false);
      return;
    }
    proc.on('error', () => {
      finish(false);
    });
    proc.on('close', (code) => {
      finish(code === 0);
    });
  });
}

async function checkDependencies() {
  const ytDlpLocal = fs.existsSync(ctx.localYtDlp);
  const ffmpegLocal = fs.existsSync(ctx.localFfmpeg);
  const fpcalcLocal = fs.existsSync(ctx.localFpcalc);

  const [ytDlpGlobal, ffmpegGlobal, fpcalcGlobal] = await Promise.all([
    ytDlpLocal ? false : isCommandInPath('yt-dlp'),
    ffmpegLocal ? false : isCommandInPath('ffmpeg'),
    fpcalcLocal ? false : isCommandInPath('fpcalc')
  ]);

  return {
    ytDlp: {
      local: ytDlpLocal,
      global: ytDlpGlobal,
      available: ytDlpLocal || ytDlpGlobal
    },
    ffmpeg: {
      local: ffmpegLocal,
      global: ffmpegGlobal,
      available: ffmpegLocal || ffmpegGlobal
    },
    fpcalc: {
      local: fpcalcLocal,
      global: fpcalcGlobal,
      available: fpcalcLocal || fpcalcGlobal
    }
  };
}

// Where FFmpeg comes from. gyan.dev has current builds, but only for Windows. macOS and Linux get
// ffbinaries, which stopped at 6.1 (2023). `version` is used when GitHub does not say what the newest one is.
function ffmpegSource() {
  if (process.platform === 'win32') {
    return { repo: 'GyanD/codexffmpeg', version: '9.1', tag: (v) => v, file: (v) => `ffmpeg-${v}-essentials_build.zip` };
  }
  const system = process.platform === 'darwin' ? 'macos-64' : ({ x64: 'linux-64', arm64: 'linux-arm-64' }[process.arch] || 'linux-32');
  return { repo: 'ffbinaries/ffbinaries-prebuilt', version: '6.1', tag: (v) => `v${v}`, file: (v) => `ffmpeg-${v}-${system}.zip` };
}

function getFfmpegDownloadUrl(version = ffmpegSource().version) {
  const { repo, tag, file } = ffmpegSource();
  const clean = String(version).replace(/^v/, '');
  return `https://github.com/${repo}/releases/download/${tag(clean)}/${file(clean)}`;
}

// From 8.1.2 on, gyan.dev's builds only encode on NVIDIA cards with driver 610 or newer. GTX 900 and GTX 10
// cards never get that driver (NVIDIA stopped at 580 for them), so they stay on the last version they can use.
const NVIDIA_DRIVER_FOR_NEW_FFMPEG = 610;
const FFMPEG_FOR_OLDER_NVIDIA_DRIVERS = '8.1.1';

/** The NVIDIA driver, for example 580.97, or 0 without an NVIDIA card. */
function readNvidiaDriverVersion() {
  return new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=driver_version', '--format=csv,noheader'], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
      resolve(error ? 0 : parseFloat(stdout) || 0);
    });
  });
}

/**
 * The FFmpeg version this computer should have.
 * @param {string} installed the version it has now, '' for none
 * @returns {Promise<{ version: string, newest: string, checked: boolean }>} `version` is older than `newest`
 *   when the graphics card needs it; `checked` is false when GitHub did not answer
 */
async function findFfmpegVersion(installed = '') {
  const source = ffmpegSource();
  const release = await ctx.fetchLatestRelease(source.repo);
  const tag = String((release && release.tag_name) || '').replace(/^v/, '');
  // Development builds are published next to the versions, named by date
  const usable = isComparableVersion(tag) && (release.assets || []).some(({ name }) => name === source.file(tag));
  const newest = usable ? tag : source.version;
  let version = newest;

  const isBehind = !installed || compareVersions(installed, newest) < 0;
  if (process.platform === 'win32' && isBehind) {
    const driver = await ctx.readNvidiaDriverVersion();
    if (driver > 0 && driver < NVIDIA_DRIVER_FOR_NEW_FFMPEG) version = FFMPEG_FOR_OLDER_NVIDIA_DRIVERS;
  }
  return { version, newest, checked: !!release };
}

function getDependencyUrls() {
  const urls = {
    ytDlp: '',
    fpcalc: ''
  };

  urls.ytDlp = ctx.getYtDlpDownloadUrl(ctx.settings.ytDlpChannel);

  if (process.platform === 'win32') {
    urls.fpcalc = 'https://github.com/acoustid/chromaprint/releases/download/v1.6.0/chromaprint-fpcalc-1.6.0-windows-x86_64.zip';
  } else if (process.platform === 'darwin') {
    urls.fpcalc = 'https://github.com/acoustid/chromaprint/releases/download/v1.6.0/chromaprint-fpcalc-1.6.0-macos-universal.tar.gz';
  } else {
    urls.fpcalc = 'https://github.com/acoustid/chromaprint/releases/download/v1.6.0/chromaprint-fpcalc-1.6.0-linux-x86_64.tar.gz';
  }

  return urls;
}

function downloadFile(url, destPath, win, itemName, onProgress) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });

    let settled = false;
    let file = null;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      const discard = () => {
        try { fs.unlinkSync(destPath); } catch (e) { /* nothing was written */ }
        reject(err);
      };
      if (file && !file.closed) {
        file.once('close', discard);
        file.destroy();
      } else {
        discard();
      }
    };

    const start = (currentUrl, redirects) => {
      const options = {
        headers: {
          'User-Agent': ctx.BROWSER_USER_AGENT || 'YT-DLP-GUI',
          'Accept': '*/*'
        }
      };
      let timeoutError = null;

      const request = https.get(currentUrl, options, (response) => {
        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          response.resume();
          if (redirects >= 10) {
            fail(new Error('Too many redirects while downloading dependency.'));
            return;
          }
          try {
            start(new URL(response.headers.location, currentUrl).href, redirects + 1);
          } catch (err) {
            fail(err);
          }
          return;
        }

        if (response.statusCode !== 200) {
          response.resume();
          fail(new Error(`Server returned status code ${response.statusCode}`));
          return;
        }

        const totalBytes = parseInt(response.headers['content-length'], 10) || 0;
        let downloadedBytes = 0;
        let lastSentProgress = -1;
        let lastEmitAt = 0;
        file = fs.createWriteStream(destPath);

        response.on('data', (chunk) => {
          downloadedBytes += chunk.length;
          let progress = 0;
          if (totalBytes > 0) {
            progress = Math.min(100, Math.round((downloadedBytes / totalBytes) * 100));
          }
          const now = Date.now();
          if (progress === 100 || progress !== lastSentProgress || (now - lastEmitAt) >= 50) {
            lastSentProgress = progress;
            lastEmitAt = now;
            if (win && !win.isDestroyed() && win.webContents) {
              try {
                win.webContents.send('dependency-status', {
                  type: 'progress',
                  item: itemName,
                  progress: progress,
                  downloadedBytes,
                  totalBytes
                });
              } catch (e) {}
            }
            if (typeof onProgress === 'function') {
              try {
                onProgress({ progress, downloadedBytes, totalBytes });
              } catch (e) {}
            }
          }
        });

        // pipeline (unlike pipe) also reports a connection that drops halfway; without it the setup
        // window would wait forever for the rest of the file.
        pipeline(response, file, (err) => {
          if (err) {
            fail(timeoutError || new Error(`The download was interrupted (${err.message}).`));
          } else if (totalBytes > 0 && downloadedBytes !== totalBytes) {
            fail(new Error(`The download is incomplete (${downloadedBytes} of ${totalBytes} bytes).`));
          } else if (!settled) {
            settled = true;
            resolve();
          }
        });
      });

      request.setTimeout(60000, () => {
        timeoutError = new Error('Download timed out after 60s of inactivity.');
        request.destroy(timeoutError);
      });
      request.on('error', fail);
    };

    start(url, 0);
  });
}

function execFilePromise(command, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(command, args, opts, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

// `only` is a pattern like "*ffmpeg.exe" that saves unpacking the rest. Where it is not supported, everything
// is unpacked.
async function extractZip(archivePath, destDir, only = '') {
  // Started from PowerShell 7, the app inherits a PSModulePath whose Expand-Archive does not run in
  // Windows PowerShell. Without the variable powershell.exe finds its own modules.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'));

  if (!archivePath.endsWith('.zip')) {
    return execFilePromise('tar', ['-xzf', archivePath, '-C', destDir], { windowsHide: true, env });
  }

  if (process.platform === 'win32') {
    // Windows 10/11 includes bsdtar (tar.exe) which extracts .zip ~15-30x faster than PowerShell Expand-Archive.
    // By its full path, because the tar.exe that Git for Windows can put on PATH does not read zips.
    const windowsTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    try {
      await execFilePromise(windowsTar, ['-xf', archivePath, '-C', destDir, ...(only ? [only] : [])], { windowsHide: true, env });
      return;
    } catch {
      // Fall back to PowerShell Expand-Archive if tar.exe is unavailable or fails on an archive.
    }
    // Inside single quotes PowerShell only needs the quote itself doubled (C:\Users\O'Brien).
    const quote = (value) => `'${value.replace(/'/g, "''")}'`;
    const psArgs = ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; Expand-Archive -LiteralPath ${quote(archivePath)} -DestinationPath ${quote(destDir)} -Force`];
    return execFilePromise('powershell.exe', psArgs, { windowsHide: true, env });
  }

  return execFilePromise('unzip', ['-o', archivePath, '-d', destDir], { windowsHide: true, env });
}

// Windows cannot overwrite an ffmpeg.exe that is encoding (Expand-Archive leaves the old file and
// may not even complain), but it can be renamed. So unpack next to it and swap the file in.
async function installFfmpegArchive(zipPath) {
  const unpackDir = path.join(ctx.localBinDir, `ffmpeg_unpack_${Date.now()}`);
  try {
    fs.mkdirSync(unpackDir, { recursive: true });
    const program = path.basename(ctx.localFfmpeg);
    await extractZip(zipPath, unpackDir, `*${program}`);
    // At the top of the archive, or in a folder like ffmpeg-9.1-essentials_build/bin
    const unpacked = fs.readdirSync(unpackDir, { recursive: true }).find((file) => path.basename(file) === program);
    if (!unpacked) throw new Error('The FFmpeg archive does not contain FFmpeg.');
    await ctx.replaceLocalBinary(path.join(unpackDir, unpacked), ctx.localFfmpeg, { minSizeBytes: 1000000, killHolders: false });
    invalidateFfmpegVersionCache();
    if (typeof ctx.invalidateCompressCapabilities === 'function') ctx.invalidateCompressCapabilities();
  } finally {
    for (const leftover of [unpackDir, zipPath]) {
      try {
        fs.rmSync(leftover, { recursive: true, force: true });
      } catch (e) {
        console.error('Failed to clean up', leftover, e.message);
      }
    }
  }
}

function makeExecutable(filePath) {
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o755);
    } catch (err) {
      console.error(`Failed to chmod ${filePath}:`, err);
    }
  }
}

async function setupDependencies(win) {
  const notify = (payload) => {
    if (win && !win.isDestroyed()) win.webContents.send('dependency-status', payload);
  };
  notify({ type: 'checking' });

  try {
    const deps = await checkDependencies();
    const urls = getDependencyUrls();

    const needYtDlp = !deps.ytDlp.available;
    const needFfmpeg = !deps.ffmpeg.available;
    const needFpcalc = !deps.fpcalc.available;

    notify({
      type: 'init',
      needYtDlp,
      needFfmpeg,
      needFpcalc
    });

    if (!needYtDlp && !needFfmpeg && !needFpcalc) {
      notify({ type: 'all-ready' });
      ctx.saveSettingsInternal({ firstRunComplete: true });
      if (ctx.settings.autoUpdateDependencies !== false) ctx.checkAndUpdateAllDependencies(win, { silent: false });
      return;
    }

    if (!fs.existsSync(ctx.localBinDir)) {
      fs.mkdirSync(ctx.localBinDir, { recursive: true });
    }

    const setupTasks = [];

    if (needYtDlp) {
      setupTasks.push((async () => {
        notify({ type: 'download-start', item: 'yt-dlp' });
        const tempPath = path.join(ctx.localBinDir, `yt-dlp.tmp_${Date.now()}`);
        await downloadFile(urls.ytDlp, tempPath, win, 'yt-dlp');
        await ctx.replaceLocalBinary(tempPath, ctx.localYtDlp, { minSizeBytes: 1000000 });

        const versionResult = await ctx.runYtDlpProcess(['--version'], false, 15000);
        const version = (versionResult.stdout || '').trim();
        ctx.saveSettingsInternal({
          ytDlpInstalledChannel: ctx.normalizeYtDlpChannel(ctx.settings.ytDlpChannel),
          ytDlpInstalledVersion: version
        });

        notify({ type: 'download-complete', item: 'yt-dlp' });
      })());
    }

    if (needFfmpeg) {
      setupTasks.push((async () => {
        notify({ type: 'download-start', item: 'ffmpeg' });
        const zipPath = path.join(ctx.localBinDir, 'ffmpeg.zip');
        const { version } = await findFfmpegVersion();
        await downloadFile(getFfmpegDownloadUrl(version), zipPath, win, 'ffmpeg');

        notify({ type: 'extracting', item: 'ffmpeg' });
        await installFfmpegArchive(zipPath);
        notify({ type: 'download-complete', item: 'ffmpeg' });
      })());
    }

    if (needFpcalc) {
      setupTasks.push((async () => {
        notify({ type: 'download-start', item: 'fpcalc' });
        const ext = process.platform === 'win32' ? '.zip' : '.tar.gz';
        const archivePath = path.join(ctx.localBinDir, 'fpcalc' + ext);
        await downloadFile(urls.fpcalc, archivePath, win, 'fpcalc');

        notify({ type: 'extracting', item: 'fpcalc' });
        await extractZip(archivePath, ctx.localBinDir);

        try {
          fs.unlinkSync(archivePath);
        } catch (e) {
          console.error('Failed to delete fpcalc archive:', e);
        }

        // Check for nested directory and move binary to localFpcalc
        const platformDir = process.platform === 'win32' 
          ? 'chromaprint-fpcalc-1.6.0-windows-x86_64' 
          : (process.platform === 'darwin' ? 'chromaprint-fpcalc-1.6.0-macos-universal' : 'chromaprint-fpcalc-1.6.0-linux-x86_64');
        
        let foundFpcalc = '';
        const checkAndSet = (p) => {
          if (fs.existsSync(p) && fs.statSync(p).isFile()) {
            foundFpcalc = p;
            return true;
          }
          return false;
        };
        
        const possiblePaths = [
          path.join(ctx.localBinDir, `fpcalc${ctx.exeSuffix}`),
          path.join(ctx.localBinDir, platformDir, `fpcalc${ctx.exeSuffix}`),
          path.join(ctx.localBinDir, platformDir, 'bin', `fpcalc${ctx.exeSuffix}`)
        ];
        
        for (const p of possiblePaths) {
          if (checkAndSet(p)) break;
        }
        
        if (!foundFpcalc) {
          try {
            const entries = fs.readdirSync(ctx.localBinDir, { withFileTypes: true });
            for (const entry of entries) {
              if (entry.isDirectory()) {
                const subDirPath = path.join(ctx.localBinDir, entry.name);
                const subEntries = fs.readdirSync(subDirPath);
                for (const subEntry of subEntries) {
                  if (subEntry === `fpcalc${ctx.exeSuffix}`) {
                    foundFpcalc = path.join(subDirPath, subEntry);
                    break;
                  }
                  if (subEntry === 'bin') {
                    const binPath = path.join(subDirPath, 'bin', `fpcalc${ctx.exeSuffix}`);
                    if (fs.existsSync(binPath)) {
                      foundFpcalc = binPath;
                      break;
                    }
                  }
                }
              }
              if (foundFpcalc) break;
            }
          } catch (e) {
            console.error('Search for nested fpcalc failed:', e);
          }
        }
        
        if (foundFpcalc && foundFpcalc !== ctx.localFpcalc) {
          if (fs.existsSync(ctx.localFpcalc)) {
            fs.unlinkSync(ctx.localFpcalc);
          }
          fs.renameSync(foundFpcalc, ctx.localFpcalc);
          try {
            let parentDir = path.dirname(foundFpcalc);
            if (path.basename(parentDir) === 'bin') {
              fs.rmdirSync(parentDir);
              parentDir = path.dirname(parentDir);
            }
            fs.rmdirSync(parentDir);
          } catch (e) {}
        }

        makeExecutable(ctx.localFpcalc);
        notify({ type: 'download-complete', item: 'fpcalc' });
      })());
    }

    // Wait for all of them, also when one fails: trying again must not start a second copy of a download
    // that is still running.
    const failures = (await Promise.allSettled(setupTasks)).filter((result) => result.status === 'rejected');
    if (failures.length > 0) {
      const reasons = failures.map(({ reason }) => (reason && reason.message) || 'Unknown error');
      throw new Error([...new Set(reasons)].join('\n')); // offline, all of them fail for the same reason
    }

    notify({ type: 'all-ready' });
    ctx.saveSettingsInternal({ firstRunComplete: true });
    if (ctx.settings.autoUpdateDependencies !== false) ctx.checkAndUpdateAllDependencies(win, { silent: false });

  } catch (error) {
    console.error('Dependency setup failed:', error);
    notify({
      type: 'error',
      message: error.message || 'Unknown error occurred during setup'
    });
  }
}

/** The newest release of a GitHub repository, or null when GitHub does not answer. */
function fetchLatestRelease(repo) {
  return new Promise((resolve) => {
    const options = {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) YT-DLP-GUI',
        'Accept': 'application/vnd.github.v3+json'
      },
      timeout: 6000
    };
    const fetchUrl = (targetUrl, redirects = 0) => {
      const req = https.get(targetUrl, options, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirects >= 5) {
            resolve(null);
            return;
          }
          try {
            fetchUrl(new URL(res.headers.location, targetUrl).href, redirects + 1);
          } catch {
            resolve(null);
          }
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            resolve(data.tag_name ? data : null);
          } catch { resolve(null); }
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
    };
    fetchUrl(`https://api.github.com/repos/${repo}/releases/latest`);
  });
}

async function fetchLatestReleaseTag(repo) {
  const release = await ctx.fetchLatestRelease(repo);
  return release ? release.tag_name : null;
}

let ffmpegVersionCache = null; // { key, info: Promise }

function invalidateFfmpegVersionCache() {
  ffmpegVersionCache = null;
}

function ffmpegVersionCacheKey() {
  try {
    const stat = fs.statSync(ctx.localFfmpeg);
    return `local:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return `path:${Math.floor(Date.now() / 60000)}`;
  }
}

async function getFfmpegVersionInfo() {
  const key = ffmpegVersionCacheKey();
  if (!ffmpegVersionCache || ffmpegVersionCache.key !== key) {
    ffmpegVersionCache = { key, info: readFfmpegVersionInfo() };
  }
  const current = ffmpegVersionCache;
  const info = await current.info.catch((err) => {
    if (ffmpegVersionCache === current) ffmpegVersionCache = null;
    throw err;
  });
  if (!info.available && ffmpegVersionCache === current) ffmpegVersionCache = null;
  return info;
}

async function readFfmpegVersionInfo() {
  const localExists = fs.existsSync(ctx.localFfmpeg);
  const ffmpegPath = ctx.getFfmpegPath();

  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath, ['-version'], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      finish();
    }, 6000);

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const output = `${stdout}\n${stderr}`;
      const match = output.match(/ffmpeg\s+version\s+([^\s,]+)/i);
      const version = match ? match[1].trim() : '';
      const available = !!version;

      if (available && version !== ctx.settings.ffmpegInstalledVersion) {
        ctx.saveSettingsInternal({ ffmpegInstalledVersion: version });
      }

      resolve({
        available,
        version,
        local: localExists,
        path: ffmpegPath
      });
    };

    proc.stdout.on('data', d => stdout += d.toString());
    proc.stderr.on('data', d => stderr += d.toString());
    proc.on('close', finish);
    proc.on('error', finish);
  });
}

let activeFfmpegUpdatePromise = null;

async function updateFfmpeg(win, { onProgress, silent = false, targetVersion = null } = {}) {
  if (activeFfmpegUpdatePromise) {
    return await activeFfmpegUpdatePromise;
  }

  activeFfmpegUpdatePromise = (async () => {
    const cleanVersion = String(targetVersion || (await findFfmpegVersion()).version).replace(/^v/, '');
    const downloadUrl = getFfmpegDownloadUrl(cleanVersion);

    if (!fs.existsSync(ctx.localBinDir)) {
      fs.mkdirSync(ctx.localBinDir, { recursive: true });
    }

    const zipPath = path.join(ctx.localBinDir, `ffmpeg_update_${Date.now()}.zip`);

    if (!silent && win && !win.isDestroyed()) {
      win.webContents.send('update-log', `[ffmpeg] Downloading FFmpeg v${cleanVersion}...`);
      win.webContents.send('dependency-update-status', {
        phase: 'downloading',
        item: 'ffmpeg',
        message: `Downloading FFmpeg v${cleanVersion}...`
      });
    }

    await downloadFile(downloadUrl, zipPath, win, 'ffmpeg', (progressInfo) => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('dependency-update-status', {
          phase: 'progress',
          item: 'ffmpeg',
          progress: progressInfo.progress,
          message: `Downloading FFmpeg: ${progressInfo.progress}%`
        });
      }
      if (typeof onProgress === 'function') onProgress(progressInfo);
    });

    if (!silent && win && !win.isDestroyed()) {
      win.webContents.send('update-log', `[ffmpeg] Extracting FFmpeg binaries...`);
      win.webContents.send('dependency-update-status', {
        phase: 'extracting',
        item: 'ffmpeg',
        message: 'Extracting FFmpeg binaries...'
      });
    }

    await installFfmpegArchive(zipPath);

    const info = await getFfmpegVersionInfo();
    if (info.available) {
      ctx.saveSettingsInternal({
        ffmpegInstalledVersion: info.version
      });
    }

    return info;
  })().finally(() => {
    activeFfmpegUpdatePromise = null;
  });

  return await activeFfmpegUpdatePromise;
}

function parseVersionParts(v) {
  if (!v) return [];
  // Accept "v6.1.1" and git-tag style "n7.1"; nightly builds such as "N-118193-g..."
  // have no release number and stay unparseable ([]).
  const clean = String(v).trim().replace(/^[nv]/i, '');
  // Development builds are often named by date ("2026-12-28-git-d65878e7c9"), which is not version 2026
  if (/^\d{4}-\d{2}-\d{2}/.test(clean)) return [];
  const match = clean.match(/^(\d+(?:\.\d+)*)/);
  if (!match) return [];
  return match[1].split('.').map(n => parseInt(n, 10));
}

function compareVersions(v1, v2) {
  const p1 = parseVersionParts(v1);
  const p2 = parseVersionParts(v2);
  const len = Math.max(p1.length, p2.length);
  for (let i = 0; i < len; i++) {
    const num1 = p1[i] !== undefined ? p1[i] : 0;
    const num2 = p2[i] !== undefined ? p2[i] : 0;
    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }
  return 0;
}

// "9.1-essentials_build-www.gyan.dev" is just 9.1 to the user. Development builds keep their full name.
function shortVersion(v) {
  return isComparableVersion(v) ? String(v).split('-')[0] : String(v || '');
}

// True when the version string carries a release number we can compare against.
// Nightly/git builds (e.g. "N-118193-gabcdef") do not, so they must never be
// treated as "older" than a release.
function isComparableVersion(v) {
  return parseVersionParts(v).length > 0;
}

async function getSystemFfmpegVersion() {
  return new Promise((resolve) => {
    const proc = spawn('ffmpeg', ['-version'], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { proc.kill(); } catch {}
        resolve('');
      }
    }, 4000);

    proc.stdout.on('data', d => stdout += d.toString());
    proc.stderr.on('data', d => stderr += d.toString());
    proc.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const output = `${stdout}\n${stderr}`;
      const match = output.match(/ffmpeg\s+version\s+([^\s,]+)/i);
      resolve(match ? match[1].trim() : '');
    });
    proc.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve('');
    });
  });
}

async function checkFfmpegUpdate(win, { force = false, silent = false } = {}) {
  const current = await getFfmpegVersionInfo();
  const previousVersion = current.version || '';

  // If a local binary exists, check if system PATH has a newer FFmpeg build.
  // If so, fall back to system FFmpeg by removing the older local binary.
  if (current.local && fs.existsSync(ctx.localFfmpeg)) {
    try {
      const sysVersion = await getSystemFfmpegVersion();
      if (
        sysVersion &&
        isComparableVersion(sysVersion) &&
        isComparableVersion(current.version) &&
        compareVersions(sysVersion, current.version) > 0
      ) {
        const oldBackup = `${ctx.localFfmpeg}.old_${Date.now()}`;
        try {
          fs.renameSync(ctx.localFfmpeg, oldBackup);
          try { fs.unlinkSync(oldBackup); } catch {}
        } catch {
          fs.unlinkSync(ctx.localFfmpeg);
        }
        invalidateFfmpegVersionCache();
        if (typeof ctx.invalidateCompressCapabilities === 'function') ctx.invalidateCompressCapabilities();
        if (typeof ctx.cleanupOldBinaries === 'function') ctx.cleanupOldBinaries(ctx.localBinDir);
        const reverted = await getFfmpegVersionInfo();
        const res = {
          item: 'ffmpeg',
          status: 'updated',
          previousVersion,
          version: reverted.version || sysVersion,
          local: false,
          message: `Restored newer system FFmpeg (${shortVersion(reverted.version || sysVersion)}) over older local build (${shortVersion(previousVersion)}).`
        };
        if (!silent && win && !win.isDestroyed()) {
          win.webContents.send('dependency-update-status', {
            phase: 'completed',
            timestamp: new Date().toISOString(),
            updatedCount: 1,
            hasError: false,
            ffmpeg: res,
            message: res.message
          });
        }
        return res;
      }
    } catch (e) {
      console.error('Failed checking/reverting to system FFmpeg:', e);
    }
  }

  const { version: targetVersion, newest, checked } = await findFfmpegVersion(current.version);

  // No answer from GitHub says nothing about the installed version, so do not call it up to date. Someone who
  // asks for the update still gets the version we know of.
  const isBehind = compareVersions(current.version, targetVersion) < 0;
  const isNewerAnyway = compareVersions(current.version, targetVersion) > 0;
  if (!checked && current.available && isComparableVersion(current.version) && !isNewerAnyway && !(force && isBehind)) {
    return {
      item: 'ffmpeg',
      status: 'unchecked',
      previousVersion,
      version: current.version,
      local: current.local,
      message: `FFmpeg ${shortVersion(current.version)} is installed. GitHub did not answer, so newer versions could not be looked up.`
    };
  }

  // If FFmpeg is already installed and available:
  if (current.available) {
    // Installed version cannot be parsed (e.g. an "N-118193-g..." nightly build):
    // we cannot tell whether it is older, so keep it instead of risking a downgrade.
    if (!isComparableVersion(current.version)) {
      const res = {
        item: 'ffmpeg',
        status: 'up-to-date',
        previousVersion,
        version: current.version,
        local: current.local,
        message: `Installed FFmpeg (${current.version}) is a development build with no release number. Keeping current build.`
      };
      if (!silent && win && !win.isDestroyed() && force) {
        win.webContents.send('dependency-update-status', {
          phase: 'completed',
          timestamp: new Date().toISOString(),
          updatedCount: 0,
          hasError: false,
          ffmpeg: res,
          message: res.message
        });
      }
      return res;
    }
    const cmp = compareVersions(current.version, targetVersion);
    // If current is newer or equal, DO NOT DOWNGRADE!
    if (cmp >= 0) {
      const isNewer = cmp > 0;
      const res = {
        item: 'ffmpeg',
        status: 'up-to-date',
        previousVersion,
        version: current.version,
        local: current.local,
        message: isNewer
          ? `Installed FFmpeg (${shortVersion(current.version)}) is newer than latest available package (${targetVersion}). Keeping current build.`
          : (targetVersion === newest
            ? `FFmpeg is up to date (${shortVersion(current.version)}).`
            : `FFmpeg ${targetVersion} is the newest version that can use your graphics card. Version ${newest} needs NVIDIA driver ${NVIDIA_DRIVER_FOR_NEW_FFMPEG}.`)
      };
      if (!silent && win && !win.isDestroyed() && force) {
        win.webContents.send('dependency-update-status', {
          phase: 'completed',
          timestamp: new Date().toISOString(),
          updatedCount: 0,
          hasError: false,
          ffmpeg: res,
          message: res.message
        });
      }
      return res;
    }
  }

  // If targetVersion is strictly newer than current, OR FFmpeg is not available:
  try {
    const updated = await updateFfmpeg(win, { silent, targetVersion });
    const res = {
      item: 'ffmpeg',
      status: 'updated',
      previousVersion,
      version: updated.version || targetVersion,
      local: true,
      message: previousVersion
        ? `FFmpeg updated from ${shortVersion(previousVersion)} to ${shortVersion(updated.version || targetVersion)}`
        : `FFmpeg installed (${shortVersion(updated.version || targetVersion)})`
    };
    if (!silent && win && !win.isDestroyed() && force) {
      win.webContents.send('dependency-update-status', {
        phase: 'completed',
        timestamp: new Date().toISOString(),
        updatedCount: 1,
        hasError: false,
        ffmpeg: res,
        message: res.message
      });
    }
    return res;
  } catch (err) {
    const res = {
      item: 'ffmpeg',
      status: 'error',
      previousVersion,
      version: previousVersion,
      local: current.local,
      message: `FFmpeg update failed: ${err.message}`
    };
    if (!silent && win && !win.isDestroyed() && force) {
      win.webContents.send('dependency-update-status', {
        phase: 'completed',
        timestamp: new Date().toISOString(),
        updatedCount: 0,
        hasError: true,
        ffmpeg: res,
        message: res.message
      });
    }
    return res;
  }
}

// What the user reads after an update check. A component that could not be checked is never covered by
// "up to date".
function summarizeUpdateResults(results) {
  const withStatus = (...statuses) => results.filter((r) => r && statuses.includes(r.status));
  const updated = withStatus('updated');
  const failed = withStatus('error');
  const unchecked = withStatus('postponed', 'unchecked');
  const news = [...updated, ...failed, ...unchecked].map((r) => String(r.message || '').replace(/\.?$/, '.'));

  let message;
  if (news.length > 0) {
    message = news.join(' ');
  } else {
    const names = { 'yt-dlp': 'yt-dlp', ffmpeg: 'FFmpeg' };
    const versions = results.filter(Boolean).map((r) => `${names[r.item] || r.item} ${shortVersion(r.version)}`.trim());
    message = `Everything is up to date (${versions.join(' • ')}).`;
  }
  return { message, updatedCount: updated.length, hasError: failed.length > 0, incomplete: unchecked.length > 0 };
}

let activeUpdateCheckPromise = null;

async function checkAndUpdateAllDependencies(win, { silent = false, force = false } = {}) {
  if (activeUpdateCheckPromise) {
    return await activeUpdateCheckPromise;
  }

  activeUpdateCheckPromise = (async () => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('dependency-update-status', {
        phase: 'checking',
        message: 'Checking for component updates...'
      });
    }

    const [ytDlpResult, ffmpegResult, appResult] = await Promise.all([
      (async () => {
        let res = null;
        try {
          if (force) {
            const forceRes = await ctx.forceUpdateYtDlp(win, ctx.settings.ytDlpChannel, { silent: false });
            res = {
              item: 'yt-dlp',
              status: forceRes?.ok ? 'updated' : 'error',
              channel: forceRes?.channel || ctx.settings.ytDlpChannel,
              version: forceRes?.version,
              message: forceRes?.message || 'yt-dlp updated'
            };
          } else {
            res = await ctx.checkUpdates(win);
          }
        } catch (err) {
          res = {
            item: 'yt-dlp',
            status: 'error',
            message: `yt-dlp check failed: ${err.message}`
          };
        }
        if (win && !win.isDestroyed()) {
          win.webContents.send('dependency-update-status', {
            phase: 'progress',
            item: 'yt-dlp',
            result: res
          });
        }
        return res;
      })(),
      (async () => {
        let res = null;
        try {
          res = await checkFfmpegUpdate(win, { force, silent });
        } catch (err) {
          res = {
            item: 'ffmpeg',
            status: 'error',
            message: `FFmpeg check failed: ${err.message}`
          };
        }
        if (win && !win.isDestroyed()) {
          win.webContents.send('dependency-update-status', {
            phase: 'progress',
            item: 'ffmpeg',
            result: res
          });
        }
        return res;
      })(),
      typeof ctx.checkAppUpdate === 'function' ? ctx.checkAppUpdate().catch(() => null) : null
    ]);

    const outcome = summarizeUpdateResults([ytDlpResult, ffmpegResult]);
    const nowIso = new Date().toISOString();
    const finished = !outcome.hasError && !outcome.incomplete;
    if (finished) ctx.saveSettingsInternal({ lastUpdateCheck: nowIso });

    const summary = {
      phase: 'completed',
      timestamp: finished ? nowIso : ctx.settings.lastUpdateCheck,
      ...outcome,
      ytDlp: ytDlpResult,
      ffmpeg: ffmpegResult,
      app: appResult
    };

    if (win && !win.isDestroyed()) {
      win.webContents.send('dependency-update-status', summary);
      win.webContents.send('update-log', `[Update Manager] ${summary.message}`);
    }

    return summary;
  })().finally(() => {
    activeUpdateCheckPromise = null;
  });

  return await activeUpdateCheckPromise;
}

if (ipcMain) {
  ipcMain.handle('get-ffmpeg-info', async () => {
    return await getFfmpegVersionInfo();
  });

  ipcMain.handle('update-ffmpeg', async (event) => {
    const win = BrowserWindow ? BrowserWindow.fromWebContents(event.sender) : null;
    return await checkFfmpegUpdate(win, { force: true, silent: false });
  });

  ipcMain.on('retry-setup', (event) => {
    setupDependencies(BrowserWindow.fromWebContents(event.sender));
  });

  ipcMain.handle('check-all-updates', async (event, options = {}) => {
    const win = BrowserWindow ? BrowserWindow.fromWebContents(event.sender) : null;
    return await checkAndUpdateAllDependencies(win, { force: !!options?.force, silent: false });
  });
}

ctx.isCommandInPath = isCommandInPath;
ctx.checkDependencies = checkDependencies;
ctx.getDependencyUrls = getDependencyUrls;
ctx.getFfmpegDownloadUrl = getFfmpegDownloadUrl;
ctx.fetchLatestRelease = fetchLatestRelease;
ctx.fetchLatestReleaseTag = fetchLatestReleaseTag;
ctx.readNvidiaDriverVersion = readNvidiaDriverVersion;
ctx.findFfmpegVersion = findFfmpegVersion;
ctx.getFfmpegVersionInfo = getFfmpegVersionInfo;
ctx.invalidateFfmpegVersionCache = invalidateFfmpegVersionCache;
ctx.downloadFile = downloadFile;
ctx.extractZip = extractZip;
ctx.installFfmpegArchive = installFfmpegArchive;
ctx.makeExecutable = makeExecutable;
ctx.setupDependencies = setupDependencies;
ctx.updateFfmpeg = updateFfmpeg;
ctx.checkFfmpegUpdate = checkFfmpegUpdate;
ctx.checkAndUpdateAllDependencies = checkAndUpdateAllDependencies;
ctx.summarizeUpdateResults = summarizeUpdateResults;
ctx.parseVersionParts = parseVersionParts;
ctx.compareVersions = compareVersions;
ctx.isComparableVersion = isComparableVersion;
ctx.getSystemFfmpegVersion = getSystemFfmpegVersion;

module.exports = {
  isCommandInPath,
  checkDependencies,
  getDependencyUrls,
  getFfmpegDownloadUrl,
  fetchLatestRelease,
  fetchLatestReleaseTag,
  readNvidiaDriverVersion,
  findFfmpegVersion,
  getFfmpegVersionInfo,
  downloadFile,
  extractZip,
  installFfmpegArchive,
  makeExecutable,
  setupDependencies,
  updateFfmpeg,
  checkFfmpegUpdate,
  checkAndUpdateAllDependencies,
  summarizeUpdateResults,
  parseVersionParts,
  compareVersions,
  isComparableVersion,
  getVersionFlag,
  getSystemFfmpegVersion
};
