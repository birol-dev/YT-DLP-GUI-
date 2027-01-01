const { app, BrowserWindow, WebContentsView, ipcMain, shell, dialog, protocol, net, nativeImage, session, clipboard } = require('electron');
const path = require('path');
const { spawn, exec, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const fs = require('fs');
const https = require('https');
const os = require('os');
const ctx = require('./ctx');

// Settings management variables
let settings = {};
let settingsFilePath = '';
let settingsDirty = false;
let writeChain = Promise.resolve();

// The few countries that measure the weather in Fahrenheit
const FAHRENHEIT_COUNTRIES = ['US', 'BS', 'BZ', 'KY', 'PW', 'LR', 'FM', 'MH'];

function defaultTempFormat() {
  const country = typeof app.getLocaleCountryCode === 'function' ? app.getLocaleCountryCode() : '';
  return FAHRENHEIT_COUNTRIES.includes(country) ? 'fahrenheit' : 'celsius';
}

function initSettings() {
  settingsFilePath = path.join(app.getPath('userData'), 'settings.json');
  const defaultSettings = {
    downloadDir: '',
    defaultQuality: '1080',
    defaultSubLang: 'en',
    accentColor: 'default',
    soundEnabled: true,
    autoOpenFolder: false,
    videoFormat: 'mp4',
    audioFormat: 'mp3',
    firstRunComplete: false,
    onboardingComplete: false,
    userName: '',
    weatherCity: '',
    weatherLat: null,
    weatherLon: null,
    tempFormat: defaultTempFormat(),
    acoustidKey: '',
    acrcloudKey: '',
    acrcloudSecret: '',
    acrcloudHost: 'identify-us-west-2.acrcloud.com',
    musicFinderService: 'acoustid',
    acoustidScanInterval: 90,
    cookiesFromBrowser: '',
    cookiesBrowserProfile: '',
    cookiesFile: '',
    ytDlpChannel: 'master',
    ytDlpInstalledChannel: '',
    ytDlpInstalledVersion: '',
    dismissedYtDlpChannelHint: false,
    autoUpdateDependencies: true,
    ffmpegInstalledVersion: '',
    lastUpdateCheck: null,
    compressCustomPresets: [],
    compressLastOptions: null,
    compressAutoAfterDownload: false,
    compressAutoPresetId: 'discord',
    compressWatchEnabled: false,
    compressWatchDir: '',
    compressWatchPresetId: 'half'
  };
  
  Object.keys(settings).forEach((k) => { delete settings[k]; });
  Object.assign(settings, defaultSettings);
  
  try {
    if (fs.existsSync(settingsFilePath)) {
      const data = fs.readFileSync(settingsFilePath, 'utf8');
      const parsed = JSON.parse(data);
      Object.keys(settings).forEach((k) => { delete settings[k]; });
      Object.assign(settings, defaultSettings, parsed);
      if (!Object.prototype.hasOwnProperty.call(parsed, 'ytDlpChannel')) {
        settings.ytDlpChannel = 'stable';
      }
    }
  } catch (err) {
    console.error('Failed to load settings:', err);
    settingsDirty = true;
    // The next save writes the defaults over this file, so keep the unreadable one for recovery.
    try {
      fs.copyFileSync(settingsFilePath, `${settingsFilePath}.damaged`);
    } catch (e) { /* it could not even be read */ }
  }
}

// Written to a side file and swapped in, so a crash halfway never leaves half a settings.json.
function writeSettingsFile() {
  const data = JSON.stringify(settings, null, 2);
  const sidePath = `${settingsFilePath}.tmp`;
  try {
    fs.writeFileSync(sidePath, data, 'utf8');
    fs.renameSync(sidePath, settingsFilePath);
  } catch (err) {
    // The swap can be refused while a virus scanner holds the file; a plain write still saves.
    fs.writeFileSync(settingsFilePath, data, 'utf8');
    try { fs.unlinkSync(sidePath); } catch (e) { /* never created */ }
  }
  settingsDirty = false;
}

async function writeSettingsFileAsync() {
  const data = JSON.stringify(settings, null, 2);
  const sidePath = `${settingsFilePath}.tmp`;
  try {
    await fs.promises.writeFile(sidePath, data, 'utf8');
    await fs.promises.rename(sidePath, settingsFilePath);
  } catch (err) {
    // The swap can be refused while a virus scanner holds the file; a plain write still saves.
    await fs.promises.writeFile(settingsFilePath, data, 'utf8');
    try { await fs.promises.unlink(sidePath); } catch (e) { /* never created */ }
  }
  settingsDirty = false;
}

let pendingSettingsTimer = null;

function flushSettingsToDisk() {
  if (pendingSettingsTimer) {
    clearTimeout(pendingSettingsTimer);
    pendingSettingsTimer = null;
  }
  if (!settingsFilePath || !settingsDirty) return writeChain;
  writeChain = writeChain.then(() => writeSettingsFileAsync()).catch((err) => {
    console.error('Failed to write settings to disk:', err);
  });
  return writeChain;
}

function flushSettingsSync() {
  const hadTimer = !!pendingSettingsTimer;
  if (pendingSettingsTimer) {
    clearTimeout(pendingSettingsTimer);
    pendingSettingsTimer = null;
  }
  if (!settingsFilePath || (!settingsDirty && !hadTimer)) return;
  try {
    writeSettingsFile();
  } catch (err) {
    console.error('Failed to write settings to disk:', err);
  }
}

function saveSettingsInternal(newSettings) {
  try {
    Object.assign(settings, newSettings);
    settingsDirty = true;
    if (pendingSettingsTimer) {
      clearTimeout(pendingSettingsTimer);
    }
    pendingSettingsTimer = setTimeout(() => {
      pendingSettingsTimer = null;
      flushSettingsToDisk();
    }, 120);
    return true;
  } catch (err) {
    console.error('Failed to save settings:', err);
    return false;
  }
}

ipcMain.handle('get-settings', () => {
  return settings;
});

// Written only through the compress IPC handlers; a stale full-settings save must not reset them.
const MAIN_OWNED_KEYS = ['compressCustomPresets', 'compressAutoAfterDownload', 'compressAutoPresetId',
  'compressWatchEnabled', 'compressWatchDir', 'compressWatchPresetId'];

ipcMain.handle('save-settings', async (_event, newSettings) => {
  const patch = (newSettings && typeof newSettings === 'object') ? { ...newSettings } : {};
  for (const key of MAIN_OWNED_KEYS) delete patch[key];
  return saveSettingsInternal(patch);
});


ctx.settings = settings;
Object.defineProperty(ctx, 'settingsFilePath', {
  get() { return settingsFilePath; },
  enumerable: true,
  configurable: true
});
ctx.initSettings = initSettings;
ctx.pendingSettingsTimer = pendingSettingsTimer;
ctx.flushSettingsToDisk = flushSettingsToDisk;
ctx.flushSettingsSync = flushSettingsSync;
ctx.saveSettingsInternal = saveSettingsInternal;
module.exports = {
  settings,
  get settingsFilePath() { return settingsFilePath; },
  initSettings,
  pendingSettingsTimer,
  flushSettingsToDisk,
  flushSettingsSync,
  saveSettingsInternal
};
