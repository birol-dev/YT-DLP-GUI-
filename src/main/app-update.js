'use strict';
// Looks on GitHub for a newer version of the app itself. It never downloads or installs anything: the
// release page opens in the browser when the user asks for it.

const { app, ipcMain } = require('electron');
const ctx = require('./ctx');

const APP_REPO = 'birol-dev/YT-DLP-GUI-';

/**
 * @returns {Promise<{ current: string, latest: string, available: boolean, url: string }>}
 *   latest is '' when GitHub could not be asked
 */
async function checkAppUpdate() {
  const current = app.getVersion();
  const latest = String((await ctx.fetchLatestReleaseTag(APP_REPO)) || '').replace(/^v/i, '');
  return {
    current,
    latest,
    available: !!latest && ctx.compareVersions(latest, current) > 0,
    url: `https://github.com/${APP_REPO}/releases/latest`
  };
}

ipcMain.handle('get-app-version', () => app.getVersion());

ctx.checkAppUpdate = checkAppUpdate;
module.exports = { checkAppUpdate };
