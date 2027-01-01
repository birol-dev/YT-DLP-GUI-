import { cleanDestinationTitle, extractVideoId } from './download-helpers.js';
import { escapeHtml, safeHttpUrl } from './html.js';

export { extractVideoId };

// Recents Logic
export function getRecents() {
  // A damaged entry must not take the whole app down with it: this runs while the app starts.
  try {
    const recents = JSON.parse(localStorage.getItem('yt-recents') || '[]');
    return Array.isArray(recents) ? recents.filter((item) => item && typeof item === 'object') : [];
  } catch (err) {
    console.warn('Recents could not be read:', err);
    return [];
  }
}

export function saveRecent(url, type, filePath) {
  const recents = getRecents();
  recents.unshift({ url, type, filePath, date: new Date().toLocaleString() });
  if (recents.length > 20) recents.pop();
  try {
    localStorage.setItem('yt-recents', JSON.stringify(recents));
  } catch (err) {
    console.warn('Could not persist recents:', err);
  }
  renderRecents();
}

// One live binding per element: the completion cards reuse the same persistent thumb element for
// every finished download, so the previous file's handlers must be removed before binding the new one.
const thumbnailBindings = new WeakMap();

export function unbindRecentThumbnailActions(dragEl) {
  if (!dragEl) return;
  const previous = thumbnailBindings.get(dragEl);
  if (previous) {
    previous.abort();
    thumbnailBindings.delete(dragEl);
  }
  dragEl.removeAttribute('draggable');
}

export function bindRecentThumbnailActions(dragEl, filePath) {
  const previous = thumbnailBindings.get(dragEl);
  if (previous) previous.abort();
  const controller = new AbortController();
  thumbnailBindings.set(dragEl, controller);
  const { signal } = controller;

  let nativeDragActive = false;
  let clickTimer = null;
  signal.addEventListener('abort', () => clearTimeout(clickTimer));

  dragEl.setAttribute('draggable', 'true');
  dragEl.querySelectorAll('img, svg').forEach((child) => {
    child.setAttribute('draggable', 'false');
  });

  dragEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    nativeDragActive = false;
  }, { signal });

  // Electron native drag-out: preventDefault in dragstart, then startDrag via IPC.
  // https://www.electronjs.org/docs/latest/tutorial/native-file-drag-drop
  // dragend does not fire after preventDefault, so click state cannot rely on it.
  dragEl.addEventListener('dragstart', (e) => {
    e.preventDefault();
    e.stopPropagation();
    nativeDragActive = true;
    clearTimeout(clickTimer);
    window.electronAPI.startFileDrag(filePath);
  }, { signal });

  dragEl.addEventListener('click', (e) => {
    if (nativeDragActive) {
      nativeDragActive = false;
      return;
    }
    if (e.detail > 1) {
      clearTimeout(clickTimer);
      return;
    }
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => {
      window.electronAPI.openFolder(filePath);
    }, 280);
  }, { signal });

  dragEl.addEventListener('dblclick', (e) => {
    e.preventDefault();
    e.stopPropagation();
    nativeDragActive = false;
    clearTimeout(clickTimer);
    if (window.electronAPI.openFile) {
      window.electronAPI.openFile(filePath);
    } else {
      window.electronAPI.openFolder(filePath);
    }
  }, { signal });
}

export function renderRecents() {
  const list = document.getElementById('recents-list');
  list.innerHTML = '';
  const recents = getRecents();
  const clearBtn = document.getElementById('btn-clear-recents');
  if (clearBtn) clearBtn.disabled = recents.length === 0;
  
  if (recents.length === 0) {
    list.innerHTML = '<li style="color: var(--muted-foreground); text-align: center; padding: 2rem;">No recent downloads.</li>';
    return;
  }
  
  const frag = document.createDocumentFragment();
  recents.forEach(item => {
    const li = document.createElement('li');
    li.className = 'recent-item';
    
    // Recents live in localStorage and originate from video metadata: treat every field as untrusted text
    const itemUrl = String(item.url || '');
    const itemType = String(item.type || '');
    const itemDate = String(item.date || '');
    const itemPath = String(item.filePath || '');
    const itemName = cleanDestinationTitle(itemPath);
    const webUrl = safeHttpUrl(itemUrl);
    let site = '';
    try { site = webUrl ? new URL(webUrl).hostname.replace(/^www\./, '') : ''; } catch { /* not a link */ }
    const videoId = extractVideoId(itemUrl);
    const isInstagram = itemUrl.includes('instagram.com') || itemUrl.includes('instagr.am') || itemType.startsWith('ig-');
    
    const thumbTitle = 'Click to reveal file · Double-click to open · Drag to import into Premiere Pro';
    let thumbnailHtml = '';
    if (videoId) {
      thumbnailHtml = `<img src="https://img.youtube.com/vi/${escapeHtml(videoId)}/hqdefault.jpg" alt="Thumbnail" class="recent-thumbnail" draggable="false" loading="lazy">`;
    } else if (itemType.startsWith('twitch') || itemUrl.includes('twitch.tv')) {
      thumbnailHtml = `<div class="recent-thumbnail">
        <svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2H3v16h5v4l4-4h5l4-4V2zm-10 9V7m5 4V7"/></svg>
      </div>`;
    } else if (isInstagram) {
      thumbnailHtml = `<div class="recent-thumbnail">
        <svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="20" x="2" y="2" rx="5" ry="5"/><path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"/><line x1="17.5" x2="17.51" y1="6.5" y2="6.5"/></svg>
      </div>`;
    } else {
      thumbnailHtml = `<div class="recent-thumbnail"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line><polyline points="10 9 9 9 8 9"></polyline></svg></div>`;
    }
    
    li.innerHTML = `
      <div class="recent-thumb-drag" title="${escapeHtml(thumbTitle)}">${thumbnailHtml}</div>
      <div class="recent-details">
        <button type="button" class="recent-url" title="${escapeHtml(itemPath ? `Show in folder: ${itemPath}` : itemUrl)}">${itemName ? escapeHtml(itemName) : escapeHtml(itemUrl)}</button>
        <div class="recent-meta">
          <span class="badge">${escapeHtml(itemType.toUpperCase())}</span>
          <span>${escapeHtml(itemDate)}</span>
          ${site ? `<button type="button" class="recent-source" title="Open ${escapeHtml(webUrl)}">${escapeHtml(site)}</button>` : ''}
        </div>
      </div>
    `;

    const dragEl = li.querySelector('.recent-thumb-drag');
    if (dragEl && item.filePath) {
      bindRecentThumbnailActions(dragEl, item.filePath);
    }

    li.querySelector('.recent-url')?.addEventListener('click', () => {
      if (itemPath) window.electronAPI.openFolder(itemPath);
      else if (webUrl) window.electronAPI.openExternalUrl(webUrl);
    });
    li.querySelector('.recent-source')?.addEventListener('click', () => {
      window.electronAPI.openExternalUrl(webUrl);
    });

    frag.appendChild(li);
  });
  list.appendChild(frag);
}

// Initial render

// Open Video / Audio save location buttons in Recents
const openVideoDirBtn = document.getElementById('btn-open-video-dir');
const openAudioDirBtn = document.getElementById('btn-open-audio-dir');

if (openVideoDirBtn) {
  openVideoDirBtn.addEventListener('click', () => {
    window.electronAPI.openDownloadFolder('video');
  });
}

if (openAudioDirBtn) {
  openAudioDirBtn.addEventListener('click', () => {
    window.electronAPI.openDownloadFolder('audio');
  });
}

const clearRecentsBtn = document.getElementById('btn-clear-recents');
if (clearRecentsBtn) {
  clearRecentsBtn.addEventListener('click', () => {
    if (!confirm('Clear the Recents list? The downloaded files are not deleted.')) return;
    localStorage.removeItem('yt-recents');
    renderRecents();
  });
}

const openInstagramDirBtn = document.getElementById('btn-open-instagram-dir');
if (openInstagramDirBtn) {
  openInstagramDirBtn.addEventListener('click', () => {
    window.electronAPI.openDownloadFolder('instagram');
  });
}
