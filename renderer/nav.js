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
    navBtns.forEach(b => b.classList.remove('active'));
    tabContents.forEach(c => c.classList.remove('active'));

    btn.classList.add('active');
    document.getElementById(btn.dataset.tab).classList.add('active');
    
    // Pause video player if switching tabs
    const player = document.getElementById('clipper-video-player');
    if (player && typeof player.pause === 'function') {
      player.pause();
    }
    const dividerPlayer = document.getElementById('divider-video-player');
    if (dividerPlayer && typeof dividerPlayer.pause === 'function') {
      dividerPlayer.pause();
    }
    const twitchPlayer = document.getElementById('twitch-video-player');
    if (twitchPlayer && typeof twitchPlayer.pause === 'function') {
      twitchPlayer.pause();
    }
    document.querySelectorAll('#compress-tab video').forEach((v) => {
      if (typeof v.pause === 'function') v.pause();
    });
    const gifPlayer = document.getElementById('gif-video-player');
    if (gifPlayer && typeof gifPlayer.pause === 'function') {
      gifPlayer.pause();
    }
    
    // Toggle terminal visibility
    updateTerminalVisibility(btn.dataset.tab);
    
    // Toggle browser view visibility
    if (btn.dataset.tab === 'browser-tab') {
      setTimeout(() => {
        const bounds = getPlaceholderBounds();
        window.electronAPI.browserViewInit(bounds);
      }, 50);
    } else {
      window.electronAPI.browserViewHide();
    }
  });
});
