// Shows which version of the app is running and, when a newer one is out, where to get it.
// The main process looks it up together with the yt-dlp and FFmpeg updates.

const versionEl = document.getElementById('app-version');
const updateBtn = document.getElementById('btn-app-update');
const infoEl = document.getElementById('app-version-info');
const releaseBtn = document.getElementById('btn-open-app-release');
let releaseUrl = '';

function openReleasePage() {
  if (releaseUrl) window.electronAPI.openExternalUrl(releaseUrl);
}
updateBtn?.addEventListener('click', openReleasePage);
releaseBtn?.addEventListener('click', openReleasePage);

/** @param {{ current: string, latest?: string, available?: boolean, url?: string }} app */
export function renderAppVersion({ current, latest = '', available = false, url = '' }) {
  releaseUrl = url;
  if (versionEl) versionEl.textContent = `v${current}`;
  if (infoEl) {
    infoEl.textContent = available
      ? `Version ${latest} is available. You have ${current}.`
      : `Version ${current}${latest ? ', the newest one.' : ''}`;
  }
  if (releaseBtn) releaseBtn.hidden = !available;
  if (updateBtn) {
    updateBtn.hidden = !available;
    updateBtn.textContent = available ? `Get ${latest}` : '';
    updateBtn.title = available ? `Version ${latest} is available. Opens the download page in your browser.` : '';
  }
}

window.electronAPI.getAppVersion?.().then((current) => renderAppVersion({ current })).catch(() => {});
window.electronAPI.onDependencyUpdateStatus?.((data) => {
  if (data && data.phase === 'completed' && data.app) renderAppVersion(data.app);
});
