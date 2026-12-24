import { getPlaceholderBounds } from './browser.js';
import { syncActiveDownloadVisibility } from './download.js';

// Tab switching logic
const navBtns = document.querySelectorAll('.nav-btn');
const tabContents = document.querySelectorAll('.tab-content');

export function updateTerminalVisibility(tabId) {
  const terminalEl = document.querySelector('.status-terminal');
  
  if (terminalEl) {
    if (tabId === 'settings-tab' || tabId === 'divider-tab' || tabId === 'musicfinder-tab' || tabId === 'browser-tab' || tabId === 'gif-tab' || tabId === 'compress-tab') {
      terminalEl.style.display = 'none';
    } else {
      terminalEl.style.display = 'flex';
    }
  }
  syncActiveDownloadVisibility(tabId);
}

navBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    const tabId = btn.dataset.tab;
    const targetTab = document.getElementById(tabId);
    if (!targetTab) return;

    navBtns.forEach(b => b.classList.remove('active'));
    tabContents.forEach(c => c.classList.remove('active'));

    btn.classList.add('active');
    targetTab.classList.add('active');
    
    // Pause video players if switching tabs
    for (const id of ['clipper-video-player', 'divider-video-player', 'twitch-video-player', 'gif-video-player']) {
      const player = document.getElementById(id);
      if (player && typeof player.pause === 'function') {
        player.pause();
      }
    }
    document.querySelectorAll('#compress-tab video').forEach((v) => {
      if (typeof v.pause === 'function') v.pause();
    });
    
    // Toggle terminal visibility
    updateTerminalVisibility(tabId);
    
    // Toggle browser view visibility
    if (tabId === 'browser-tab') {
      requestAnimationFrame(() => {
        const bounds = getPlaceholderBounds();
        window.electronAPI.browserViewInit(bounds);
      });
    } else {
      window.electronAPI.browserViewHide();
    }

    document.dispatchEvent(new CustomEvent('tab-activated', { detail: { tabId } }));
  });
});
