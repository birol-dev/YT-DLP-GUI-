const { app, BrowserWindow, protocol, screen, shell } = require('electron');
const path = require('path');
const ctx = require('./src/main/ctx');

require('./src/main/cache');
require('./src/main/progress');
require('./src/main/process-registry');
require('./src/main/paths');
require('./src/main/settings');
require('./src/main/ytdlp');
require('./src/main/deps');
require('./src/main/app-update');
require('./src/main/folders');
require('./src/main/dialogs');
require('./src/main/downloads');
require('./src/main/clipper');
require('./src/main/twitch');
require('./src/main/divider');
require('./src/main/scan');
require('./src/main/gif');
require('./src/main/compressor');
require('./src/main/browser-view');
require('./src/main/onboarding');

function createWindow() {
  // Tall enough to show the whole download form, but never larger than the screen
  const { width, height } = screen.getPrimaryDisplay().workAreaSize;
  const win = new BrowserWindow({
    width: Math.min(1060, width),
    height: Math.min(800, height),
    minWidth: 760,
    minHeight: 480,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true
    },
    autoHideMenuBar: true,
    backgroundColor: '#121212'
  });

  // Links in the app ("get your key at acoustid.org") belong in the user's browser, and nothing may
  // replace the app's own page, which has access to the preload API.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win.webContents.getURL()) event.preventDefault();
  });

  win.loadFile('index.html');
  
  win.webContents.once('did-finish-load', async () => {
    if (ctx.settings.onboardingComplete) {
      const deps = await ctx.checkDependencies();
      const missingDeps = !deps.ytDlp.available || !deps.ffmpeg.available || !deps.fpcalc.available;
      if (!ctx.settings.firstRunComplete || missingDeps) {
        ctx.setupDependencies(win);
      } else {
        await ctx.syncYtDlpChannel(win, { silent: true });
        if (ctx.settings.autoUpdateDependencies !== false) {
          ctx.checkAndUpdateAllDependencies(win, { silent: false });
        }
      }
    }
  });
}

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
app.commandLine.appendSwitch('disable-features', 'ThirdPartyCookiesBlocked');

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'media-preview',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
]);

// Two copies would overwrite each other's settings and both compress what lands in the watch folder.
const isFirstInstance = app.requestSingleInstanceLock();
if (!isFirstInstance) app.exit(0); // not quit(): the quit handlers would clean up files the first copy is using

app.on('second-instance', () => {
  const [win] = BrowserWindow.getAllWindows();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.whenReady().then(() => {
  if (!isFirstInstance) return;
  ctx.initSettings();

  ctx.registerClipperPreviewHeaders();
  ctx.registerMediaProtocols();

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

// Never leave yt-dlp/ffmpeg children running after the app quits (process trees on Windows).
function stopChildProcessesOnQuit() {
  try { ctx.killAllRegisteredProcessesSync(); } catch (e) {}
}

app.on('before-quit', () => {
  ctx.flushSettingsSync();
  stopChildProcessesOnQuit();
});

app.on('will-quit', () => {
  stopChildProcessesOnQuit();
});

app.on('window-all-closed', () => {
  ctx.flushSettingsSync();
  if (process.platform !== 'darwin') {
    stopChildProcessesOnQuit();
    app.quit();
  }
});
