import {
  cleanDestinationTitle,
  describeCompletion,
  formatCompleteBadge,
  formatErrorAdvice,
  formatErrorSummary,
  isVideoInPlaylist,
  parseYtDlpProgressChunk,
  resolveCompleteCardTarget
} from './download-helpers.js';
import { escapeHtml } from './html.js';
import {
  bindRecentThumbnailActions,
  extractVideoId,
  saveRecent,
  unbindRecentThumbnailActions
} from './recents.js';
import { playSuccessChime, revealYtDlpChannelHints } from './settings.js';
import { state } from './state.js';

const SPINNER_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="animate-spin-slow"><circle cx="12" cy="12" r="9" stroke-opacity="0.22"/><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';
const COMPLETED_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>';
const ERROR_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>';

let downloadGeneration = 0;
let currentActiveThumbSrc = '';
let isUserCancelling = false;
let pendingProgressRafId = 0;
let pendingProgressPercent = 0;
let pendingProgressIsDivider = false;

export function resetDownloadProgressState() {
  state.downloadProgressState = {
    mode: 'single',
    currentItem: 1,
    totalItems: 1,
    itemPercent: 0,
    itemTitle: '',
    playlistTitle: '',
    streamIndex: 0,
    sawPostProcess: false
  };
}

export function resetActiveDownloadInfo() {
  state.activeDownloadInfo = {
    status: 'idle',
    owner: 'download',
    indeterminate: false,
    url: '',
    type: 'video',
    quality: '',
    badge: '',
    title: '',
    thumbnail: '',
    phase: '',
    speed: '',
    eta: '',
    size: '',
    percent: 0,
    filePath: '',
    alreadyExisted: false,
    errorMessage: '',
    targetKey: 'video'
  };
}

function cancelPendingProgressRaf() {
  if (pendingProgressRafId) {
    cancelAnimationFrame(pendingProgressRafId);
    pendingProgressRafId = 0;
  }
}

function syncBrowserViewIfActive() {
  const activeTab = document.querySelector('.nav-btn.active')?.dataset.tab;
  if (activeTab === 'browser-tab') {
    requestAnimationFrame(() => {
      window.dispatchEvent(new Event('resize'));
    });
  }
}

export function syncActiveDownloadVisibility(tabId) {
  const progressEl = document.getElementById('download-progress-container');
  if (!progressEl) return;

  const activeTab = tabId || document.querySelector('.nav-btn.active')?.dataset.tab;
  const isActive = progressEl.classList.contains('active') && state.activeDownloadInfo.status !== 'idle';
  const hiddenForDivider = state.activeDownloadInfo.owner === 'divider' && activeTab === 'divider-tab';

  progressEl.style.display = (isActive && !hiddenForDivider) ? 'block' : 'none';
  syncBrowserViewIfActive();
}

function setProgressFillImmediate(fillEl, pct) {
  if (!fillEl) return;
  fillEl.classList.add('no-transition');
  fillEl.style.width = `${pct}%`;
  void fillEl.offsetWidth;
  fillEl.classList.remove('no-transition');
}

function wireActiveThumbnailFallback() {
  const thumbEl = document.getElementById('active-download-thumb');
  const iconEl = document.getElementById('active-download-icon');
  if (thumbEl && !thumbEl.dataset.fallbackWired) {
    thumbEl.dataset.fallbackWired = '1';
    thumbEl.addEventListener('error', () => {
      thumbEl.style.display = 'none';
      if (iconEl) iconEl.style.display = 'flex';
    });
  }
}

export function updateActiveDownloadBanner() {
  const badgeEl = document.getElementById('active-download-badge');
  const titleEl = document.getElementById('active-download-title');
  const thumbEl = document.getElementById('active-download-thumb');
  const iconEl = document.getElementById('active-download-icon');
  const statsEl = document.getElementById('active-download-stats');
  const phaseEl = document.getElementById('progress-status-text');

  wireActiveThumbnailFallback();

  if (badgeEl && state.activeDownloadInfo.badge) {
    badgeEl.textContent = state.activeDownloadInfo.badge;
    badgeEl.title = state.activeDownloadInfo.badge;
  }
  if (titleEl && state.activeDownloadInfo.title) {
    titleEl.textContent = state.activeDownloadInfo.title;
    titleEl.title = state.activeDownloadInfo.title;
  }

  // Thumbnail handling without reassigning .src on every 50 ms tick
  const videoId = extractVideoId(state.activeDownloadInfo.url || '');
  const thumbSrc = videoId
    ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`
    : (state.activeDownloadInfo.thumbnail || '');

  if (thumbSrc && thumbEl && iconEl) {
    if (thumbSrc !== currentActiveThumbSrc) {
      currentActiveThumbSrc = thumbSrc;
      thumbEl.src = thumbSrc;
    }
    thumbEl.style.display = 'block';
    iconEl.style.display = 'none';
  } else if (thumbEl && iconEl) {
    if (currentActiveThumbSrc) {
      currentActiveThumbSrc = '';
      thumbEl.removeAttribute('src');
    }
    thumbEl.style.display = 'none';
    iconEl.style.display = 'flex';
  }

  // Live Stats handling (Size, Speed, ETA)
  if (statsEl) {
    const statsParts = [];
    if (state.activeDownloadInfo.size) statsParts.push(state.activeDownloadInfo.size);
    if (state.activeDownloadInfo.speed) statsParts.push(state.activeDownloadInfo.speed);
    if (state.activeDownloadInfo.eta) statsParts.push(`ETA ${state.activeDownloadInfo.eta}`);

    if (statsParts.length > 0) {
      statsEl.textContent = statsParts.join(' • ');
      statsEl.style.display = 'inline-block';
    } else {
      statsEl.style.display = 'none';
      statsEl.textContent = '';
    }
  }

  if (phaseEl && state.activeDownloadInfo.phase) {
    phaseEl.textContent = state.activeDownloadInfo.phase;
    phaseEl.title = state.activeDownloadInfo.phase;
  }
}

export function isLikelyPlaylistUrl(url) {
  return /[?&]list=/.test(url) || /youtube\.com\/playlist/i.test(url);
}

// Returns true when the download was started, false when another download already holds the slot
// (or starting failed). state.isDownloading is claimed before the first await so a second click/Enter
// during the playlist probe cannot start a second download; every exit path below releases it.
export async function beginMediaDownload({ url, type, quality, statusMsg, noPlaylist = false }) {
  if (state.isDownloading) return false;
  state.isDownloading = true;
  const gen = ++downloadGeneration;

  try {
    resetDownloadProgressState();
    resetActiveDownloadInfo();

    const badge = type === 'video'
      ? `VIDEO • ${(quality ? quality + 'P ' : '') + (state.currentSettings.videoFormat || 'mp4').toUpperCase()}`
      : `AUDIO • ${(state.currentSettings.audioFormat || 'mp3').toUpperCase()}`;

    let initialStatus = statusMsg;
    let detectedTitle = '';

    if (!noPlaylist && isLikelyPlaylistUrl(url)) {
      startDownloadIndicator('Checking playlist details...', {
        preserveProgressState: true,
        url,
        type,
        quality,
        badge,
        title: url,
        indeterminate: true,
        status: 'preparing'
      });

      try {
        const probe = await window.electronAPI.probePlaylist(url);
        if (!state.isDownloading || gen !== downloadGeneration) return false;
        if (probe.isPlaylist) {
          state.downloadProgressState.mode = 'playlist';
          state.downloadProgressState.totalItems = probe.playlistCount || 1;
          state.downloadProgressState.playlistTitle = probe.title || '';
          detectedTitle = probe.title || '';
          const countLabel = probe.playlistCount ? `${probe.playlistCount} items` : 'playlist';
          initialStatus = probe.title
            ? `Downloading playlist: ${probe.title} (${countLabel})`
            : `Downloading playlist (${countLabel})...`;
        }
      } catch {
        if (!state.isDownloading || gen !== downloadGeneration) return false;
        if (isLikelyPlaylistUrl(url)) {
          state.downloadProgressState.mode = 'playlist';
          initialStatus = 'Downloading playlist...';
        }
      }
    }

    if (!state.isDownloading || gen !== downloadGeneration) return false;

    startDownloadIndicator(initialStatus, {
      preserveProgressState: true,
      url,
      type,
      quality,
      badge,
      title: detectedTitle || url,
      indeterminate: false,
      status: 'downloading'
    });

    if (type === 'video') {
      window.electronAPI.downloadVideo({ url, quality, noPlaylist });
    } else {
      window.electronAPI.downloadAudio({ url, noPlaylist });
    }
    return true;
  } catch (err) {
    stopDownloadIndicator();
    appendLog(`[Error] Could not start download: ${err && err.message ? err.message : err}`, 'log-error');
    return false;
  }
}

let cachedProgressEls = null;

export function getProgressElements() {
  if (!cachedProgressEls) {
    cachedProgressEls = {
      fill: document.getElementById('progress-fill'),
      percentText: document.getElementById('progress-percent-text'),
      statusText: document.getElementById('progress-status-text'),
      substatusText: document.getElementById('progress-substatus-text'),
      dividerFill: document.getElementById('divider-progress-fill'),
      dividerPercentText: document.getElementById('divider-progress-percent-text'),
      dividerStatusText: document.getElementById('divider-progress-status-text')
    };
  }
  return cachedProgressEls;
}

export function updateProgressUI(percentage, isDivider) {
  pendingProgressPercent = percentage;
  pendingProgressIsDivider = isDivider;

  if (!pendingProgressRafId) {
    pendingProgressRafId = requestAnimationFrame(() => {
      pendingProgressRafId = 0;
      if (!state.isDownloading) return;

      const els = getProgressElements();
      const isDiv = pendingProgressIsDivider;
      const pct = Math.max(0, Math.min(100, pendingProgressPercent));

      if (isDiv && els.dividerFill && els.dividerPercentText) {
        els.dividerFill.style.width = `${pct}%`;
        els.dividerPercentText.textContent = `${Math.round(pct)}%`;
        if (els.dividerStatusText) {
          els.dividerStatusText.textContent = pct === 100
            ? 'Processing and finalizing files...'
            : 'Downloading media...';
        }
      }

      if (!els.fill || !els.percentText) return;

      if (!state.activeDownloadInfo.indeterminate) {
        els.fill.style.width = `${pct}%`;
        els.percentText.textContent = `${Math.round(pct)}%`;
      }

      if (!els.statusText) return;

      if (state.downloadProgressState.mode === 'playlist' && state.downloadProgressState.totalItems > 1) {
        const { currentItem, totalItems, itemPercent, itemTitle, playlistTitle } = state.downloadProgressState;
        const headerText = `Downloading playlist (${currentItem}/${totalItems})`;
        state.activeDownloadInfo.phase = headerText;
        els.statusText.textContent = headerText;
        els.statusText.title = headerText;
        if (els.substatusText) {
          els.substatusText.style.display = 'block';
          const titlePart = itemTitle || playlistTitle || 'Current item';
          els.substatusText.textContent = itemPercent >= 100
            ? `Item ${currentItem}: ${titlePart} — finalizing...`
            : `Item ${currentItem}: ${titlePart} — ${Math.round(itemPercent)}%`;
        }
        return;
      }

      if (els.substatusText) els.substatusText.style.display = 'none';

      if (state.downloadProgressState.sawPostProcess) {
        return;
      }

      if (pct >= 100) {
        state.activeDownloadInfo.phase = 'Processing and finalizing files...';
        els.statusText.textContent = 'Processing and finalizing files...';
        els.statusText.title = state.activeDownloadInfo.phase;
      } else if (!state.activeDownloadInfo.phase || state.activeDownloadInfo.phase.includes('Connecting')) {
        state.activeDownloadInfo.phase = 'Downloading media stream...';
        els.statusText.textContent = 'Downloading media stream...';
        els.statusText.title = state.activeDownloadInfo.phase;
      }
    });
  }
}

export function parseDownloadProgressOutput(progress) {
  if (!state.isDownloading) return;

  const parsed = parseYtDlpProgressChunk(progress);
  let shouldUpdateProgressUI = false;

  if (parsed.playlistItem) {
    state.downloadProgressState.mode = 'playlist';
    state.downloadProgressState.currentItem = parsed.playlistItem.currentItem;
    state.downloadProgressState.totalItems = parsed.playlistItem.totalItems;
    state.downloadProgressState.itemPercent = 0;
    state.downloadProgressState.streamIndex = 0;
    state.downloadProgressState.sawPostProcess = false;
    shouldUpdateProgressUI = true;
  }

  if (parsed.streamStarted) {
    state.downloadProgressState.streamIndex += 1;
    state.activeDownloadInfo.size = '';
    state.activeDownloadInfo.speed = '';
    state.activeDownloadInfo.eta = '';

    // Two-stream YouTube downloads (video + audio) start a second stream after the first hits 100%:
    // snap the bar to 0 immediately instead of animating backwards from 100% -> 0%.
    if (state.downloadProgressState.streamIndex > 1 && state.downloadProgressState.mode !== 'playlist') {
      state.downloadProgressState.itemPercent = 0;
      state.activeDownloadInfo.percent = 0;
      setProgressFillImmediate(document.getElementById('progress-fill'), 0);
      const percentText = document.getElementById('progress-percent-text');
      if (percentText && !state.activeDownloadInfo.indeterminate) {
        percentText.textContent = '0%';
      }
    }
  }

  if (parsed.title) {
    state.downloadProgressState.itemTitle = parsed.title;
    state.activeDownloadInfo.title = parsed.title;
  }

  if (parsed.alreadyDownloaded) {
    state.activeDownloadInfo.phase = 'File already exists — verifying...';
  }

  if (parsed.copiedTime) {
    state.activeDownloadInfo.indeterminate = true;
    state.activeDownloadInfo.size = parsed.copiedTime;
    state.activeDownloadInfo.speed = '';
    state.activeDownloadInfo.eta = '';
    state.activeDownloadInfo.phase = `Recording live/unknown stream (${parsed.copiedTime})...`;
    const progressEl = document.getElementById('download-progress-container');
    if (progressEl) progressEl.classList.add('is-indeterminate');
    const percentText = document.getElementById('progress-percent-text');
    if (percentText) percentText.textContent = '...';
  }

  if (parsed.stats) {
    const { percent, size, speed, eta, isCompleteLine } = parsed.stats;
    state.activeDownloadInfo.indeterminate = false;
    const progressEl = document.getElementById('download-progress-container');
    if (progressEl) progressEl.classList.remove('is-indeterminate');

    if (size) state.activeDownloadInfo.size = size;
    state.activeDownloadInfo.speed = speed;
    state.activeDownloadInfo.eta = isCompleteLine ? '' : eta;

    state.downloadProgressState.itemPercent = percent;
    state.activeDownloadInfo.percent = percent;
    state.downloadProgressState.sawPostProcess = false;

    if (state.downloadProgressState.mode === 'playlist' && state.downloadProgressState.totalItems > 1) {
      state.activeDownloadInfo.phase = `Downloading playlist (${state.downloadProgressState.currentItem}/${state.downloadProgressState.totalItems})`;
    } else if (percent < 100) {
      state.activeDownloadInfo.phase = 'Downloading media stream...';
    } else {
      state.activeDownloadInfo.phase = 'Processing and finalizing...';
    }

    shouldUpdateProgressUI = true;
  }

  if (parsed.phase) {
    state.downloadProgressState.sawPostProcess = true;
    state.activeDownloadInfo.status = 'processing';
    state.activeDownloadInfo.phase = parsed.phase;
    state.activeDownloadInfo.speed = '';
    state.activeDownloadInfo.eta = '';
  }

  updateActiveDownloadBanner();

  if (shouldUpdateProgressUI) {
    let displayPercent = state.downloadProgressState.itemPercent;
    if (state.downloadProgressState.mode === 'playlist' && state.downloadProgressState.totalItems > 1) {
      const { currentItem, totalItems } = state.downloadProgressState;
      displayPercent = ((currentItem - 1) + displayPercent / 100) / totalItems * 100;
    }
    updateProgressUI(displayPercent, state.activeDownloadInfo.owner === 'divider');
  }
}

// Progress Bar Helper Routines
export function startDownloadIndicator(statusMsg, options = {}) {
  cancelPendingProgressRaf();

  if (!options.preserveProgressState) {
    downloadGeneration += 1;
    resetDownloadProgressState();
    resetActiveDownloadInfo();
  }
  state.isDownloading = true;

  const currentTab = document.querySelector('.nav-btn.active')?.dataset.tab;
  const owner = options.owner || (currentTab === 'divider-tab' ? 'divider' : 'download');
  const indeterminate = Boolean(options.indeterminate || options.type === 'subtitles');

  state.activeDownloadInfo.status = options.status || 'downloading';
  state.activeDownloadInfo.owner = owner;
  state.activeDownloadInfo.indeterminate = indeterminate;
  if (options.url) state.activeDownloadInfo.url = options.url;
  if (options.type) state.activeDownloadInfo.type = options.type;
  if (options.quality) state.activeDownloadInfo.quality = options.quality;
  if (options.badge) state.activeDownloadInfo.badge = options.badge;
  if (options.title) state.activeDownloadInfo.title = options.title;
  if (options.thumbnail) state.activeDownloadInfo.thumbnail = options.thumbnail;
  state.activeDownloadInfo.phase = statusMsg || 'Downloading media...';

  if (!state.activeDownloadInfo.title) {
    if (options.url) {
      const vid = extractVideoId(options.url);
      state.activeDownloadInfo.title = vid ? `YouTube (${vid})` : options.url;
    } else {
      state.activeDownloadInfo.title = statusMsg || 'Active Download';
    }
  }

  if (!state.activeDownloadInfo.badge) {
    if (currentTab === 'audio-tab') state.activeDownloadInfo.badge = `AUDIO • ${(state.currentSettings.audioFormat || 'mp3').toUpperCase()}`;
    else if (currentTab === 'instagram-tab') state.activeDownloadInfo.badge = 'INSTAGRAM';
    else if (currentTab === 'subtitles-tab') state.activeDownloadInfo.badge = 'SUBTITLES';
    else if (currentTab === 'clipper-tab') state.activeDownloadInfo.badge = 'CLIP';
    else if (currentTab === 'twitch-tab') state.activeDownloadInfo.badge = 'TWITCH';
    else state.activeDownloadInfo.badge = `VIDEO • ${(state.currentSettings.videoFormat || 'mp4').toUpperCase()}`;
  }

  const progressEl = document.getElementById('download-progress-container');
  const thumbWrap = document.getElementById('active-download-thumb-wrap');
  const iconEl = document.getElementById('active-download-icon');
  const fillEl = document.getElementById('progress-fill');
  const percentText = document.getElementById('progress-percent-text');
  const statusText = document.getElementById('progress-status-text');
  const substatusText = document.getElementById('progress-substatus-text');
  const cancelBtn = document.getElementById('btn-cancel-download');
  const completeActions = document.getElementById('active-download-complete-actions');
  const dismissBtn = document.getElementById('btn-active-dismiss');

  if (thumbWrap) {
    unbindRecentThumbnailActions(thumbWrap);
    thumbWrap.classList.remove('is-draggable');
    thumbWrap.title = '';
  }
  if (iconEl) iconEl.innerHTML = SPINNER_ICON_SVG;
  if (cancelBtn) {
    cancelBtn.style.display = 'inline-flex';
    cancelBtn.disabled = false;
  }
  if (completeActions) completeActions.style.display = 'none';
  if (dismissBtn) dismissBtn.style.display = 'none';

  if (progressEl) {
    progressEl.classList.remove('is-completed', 'is-error');
    progressEl.classList.toggle('is-indeterminate', indeterminate);
    progressEl.classList.add('active');
  }

  setProgressFillImmediate(fillEl, 0);
  if (percentText) percentText.textContent = indeterminate ? '...' : '0%';
  if (statusText) {
    statusText.textContent = state.activeDownloadInfo.phase;
    statusText.title = state.activeDownloadInfo.phase;
  }
  if (substatusText) {
    substatusText.style.display = state.downloadProgressState.mode === 'playlist' ? 'block' : 'none';
    substatusText.textContent = '';
  }

  updateActiveDownloadBanner();
  syncActiveDownloadVisibility(currentTab);

  if (owner === 'divider') {
    const inlineStatus = document.getElementById('divider-inline-status-container');
    const progressBox = document.getElementById('divider-progress-box');
    const resultBox = document.getElementById('divider-result-box');
    const divFill = document.getElementById('divider-progress-fill');
    const divPercentText = document.getElementById('divider-progress-percent-text');
    const divStatusText = document.getElementById('divider-progress-status-text');

    if (inlineStatus) inlineStatus.style.display = 'block';
    if (progressBox) progressBox.style.display = 'block';
    if (resultBox) resultBox.style.display = 'none';
    if (divFill) divFill.style.width = '0%';
    if (divPercentText) divPercentText.textContent = '0%';
    if (divStatusText) divStatusText.textContent = statusMsg;
  }
}

export function completeDownloadIndicator({ type, url, filePath, title, thumbnail, alreadyExisted, listLength, failedCount } = {}) {
  cancelPendingProgressRaf();
  state.isDownloading = false;

  const prevInfo = state.activeDownloadInfo || {};
  const activeTab = document.querySelector('.nav-btn.active')?.dataset.tab;
  const targetKey = resolveCompleteCardTarget(type, activeTab) || 'video';
  const effectiveUrl = url || prevInfo.url || '';
  const effectiveThumb = thumbnail || prevInfo.thumbnail || '';

  let displayTitle = title;
  if (!displayTitle && filePath) {
    displayTitle = cleanDestinationTitle(filePath) || filePath.split(/[/\\]/).pop();
  }
  if (!displayTitle) {
    displayTitle = prevInfo.title || effectiveUrl || 'Downloaded Media';
  }

  state.activeDownloadInfo = {
    ...prevInfo,
    status: 'completed',
    owner: 'download',
    indeterminate: false,
    url: effectiveUrl,
    type: type || prevInfo.type || 'video',
    badge: formatCompleteBadge(targetKey, type, filePath, state.currentSettings),
    title: displayTitle,
    thumbnail: effectiveThumb,
    phase: describeCompletion({ alreadyExisted, listLength, failedCount }),
    size: '',
    speed: '',
    eta: '',
    percent: 100,
    filePath: filePath || '',
    alreadyExisted: Boolean(alreadyExisted),
    errorMessage: '',
    targetKey
  };

  const progressEl = document.getElementById('download-progress-container');
  const thumbWrap = document.getElementById('active-download-thumb-wrap');
  const iconEl = document.getElementById('active-download-icon');
  const fillEl = document.getElementById('progress-fill');
  const percentText = document.getElementById('progress-percent-text');
  const substatusText = document.getElementById('progress-substatus-text');
  const cancelBtn = document.getElementById('btn-cancel-download');
  const completeActions = document.getElementById('active-download-complete-actions');
  const openFolderBtn = document.getElementById('btn-active-open-folder');
  const openFileBtn = document.getElementById('btn-active-open-file');
  const copyPathBtn = document.getElementById('btn-active-copy-path');
  const dismissBtn = document.getElementById('btn-active-dismiss');

  if (progressEl) {
    progressEl.classList.remove('is-error', 'is-indeterminate');
    progressEl.classList.add('active', 'is-completed');
  }
  if (iconEl) iconEl.innerHTML = COMPLETED_ICON_SVG;
  if (fillEl) fillEl.style.width = '100%';
  if (percentText) percentText.textContent = '100%';
  if (substatusText) {
    substatusText.style.display = 'none';
    substatusText.textContent = '';
  }
  if (cancelBtn) cancelBtn.style.display = 'none';
  if (completeActions) completeActions.style.display = 'flex';
  if (dismissBtn) dismissBtn.style.display = 'inline-flex';

  if (thumbWrap) {
    if (filePath) {
      bindRecentThumbnailActions(thumbWrap, filePath);
      thumbWrap.classList.add('is-draggable');
      thumbWrap.title = 'Click to reveal · Double-click to open · Drag to import';
    } else {
      unbindRecentThumbnailActions(thumbWrap);
      thumbWrap.classList.remove('is-draggable');
      thumbWrap.title = '';
    }
  }

  if (openFolderBtn) {
    openFolderBtn.onclick = () => {
      if (filePath) {
        window.electronAPI.openFolder(filePath);
      } else {
        window.electronAPI.openDownloadFolder(targetKey);
      }
    };
  }
  if (openFileBtn) {
    openFileBtn.style.display = filePath ? 'inline-flex' : 'none';
    openFileBtn.onclick = () => {
      if (!filePath) return;
      if (window.electronAPI.openFile) {
        window.electronAPI.openFile(filePath);
      } else {
        window.electronAPI.openFolder(filePath);
      }
    };
  }
  if (copyPathBtn) {
    copyPathBtn.style.display = filePath ? 'inline-flex' : 'none';
    copyPathBtn.classList.remove('is-copied');
    if (copyPathBtn.dataset.idleHtml) {
      copyPathBtn.innerHTML = copyPathBtn.dataset.idleHtml;
    }
    copyPathBtn.onclick = () => {
      if (!filePath) return;
      flashCopyPathButton(copyPathBtn);
      copyTextToClipboard(filePath);
    };
  }
  if (dismissBtn) {
    dismissBtn.onclick = () => {
      stopDownloadIndicator();
    };
  }

  updateActiveDownloadBanner();
  syncActiveDownloadVisibility(activeTab);
}

export function failDownloadIndicator(errorMessage) {
  cancelPendingProgressRaf();
  state.isDownloading = false;

  const prevInfo = state.activeDownloadInfo || {};
  const summary = formatErrorSummary(errorMessage);

  state.activeDownloadInfo = {
    ...prevInfo,
    status: 'error',
    owner: 'download',
    indeterminate: false,
    title: prevInfo.title || 'Download Failed',
    badge: prevInfo.badge || 'ERROR',
    phase: summary,
    size: '',
    speed: '',
    eta: '',
    errorMessage: String(errorMessage || '')
  };

  const progressEl = document.getElementById('download-progress-container');
  const thumbWrap = document.getElementById('active-download-thumb-wrap');
  const iconEl = document.getElementById('active-download-icon');
  const substatusText = document.getElementById('progress-substatus-text');
  const percentText = document.getElementById('progress-percent-text');
  const cancelBtn = document.getElementById('btn-cancel-download');
  const completeActions = document.getElementById('active-download-complete-actions');
  const dismissBtn = document.getElementById('btn-active-dismiss');

  if (percentText) percentText.textContent = '';
  if (thumbWrap) {
    unbindRecentThumbnailActions(thumbWrap);
    thumbWrap.classList.remove('is-draggable');
    thumbWrap.title = '';
  }
  if (progressEl) {
    progressEl.classList.remove('is-completed', 'is-indeterminate');
    progressEl.classList.add('active', 'is-error');
  }
  if (iconEl) iconEl.innerHTML = ERROR_ICON_SVG;
  if (substatusText) {
    const advice = formatErrorAdvice(errorMessage);
    substatusText.textContent = advice;
    substatusText.title = advice;
    substatusText.style.display = advice ? 'block' : 'none';
  }
  if (cancelBtn) cancelBtn.style.display = 'none';
  if (completeActions) completeActions.style.display = 'none';
  if (dismissBtn) {
    dismissBtn.style.display = 'inline-flex';
    dismissBtn.onclick = () => {
      stopDownloadIndicator();
    };
  }

  updateActiveDownloadBanner();
  syncActiveDownloadVisibility();
}

export function stopDownloadIndicator() {
  cancelPendingProgressRaf();
  downloadGeneration += 1;
  state.isDownloading = false;
  resetDownloadProgressState();
  resetActiveDownloadInfo();

  currentActiveThumbSrc = '';
  const thumbEl = document.getElementById('active-download-thumb');
  const iconEl = document.getElementById('active-download-icon');
  const thumbWrap = document.getElementById('active-download-thumb-wrap');
  if (thumbEl) {
    thumbEl.removeAttribute('src');
    thumbEl.style.display = 'none';
  }
  if (iconEl) {
    iconEl.innerHTML = SPINNER_ICON_SVG;
    iconEl.style.display = 'flex';
  }
  if (thumbWrap) {
    unbindRecentThumbnailActions(thumbWrap);
    thumbWrap.classList.remove('is-draggable');
    thumbWrap.title = '';
  }

  const progressEl = document.getElementById('download-progress-container');
  if (progressEl) {
    progressEl.classList.remove('active', 'is-completed', 'is-error', 'is-indeterminate');
    progressEl.style.display = 'none';
  }

  const cancelBtn = document.getElementById('btn-cancel-download');
  const completeActions = document.getElementById('active-download-complete-actions');
  const dismissBtn = document.getElementById('btn-active-dismiss');
  if (cancelBtn) {
    cancelBtn.style.display = 'inline-flex';
    cancelBtn.disabled = false;
  }
  if (completeActions) completeActions.style.display = 'none';
  if (dismissBtn) dismissBtn.style.display = 'none';

  const statsEl = document.getElementById('active-download-stats');
  if (statsEl) {
    statsEl.style.display = 'none';
    statsEl.textContent = '';
  }

  const progressBox = document.getElementById('divider-progress-box');
  if (progressBox) progressBox.style.display = 'none';

  const substatusText = document.getElementById('progress-substatus-text');
  if (substatusText) {
    substatusText.style.display = 'none';
    substatusText.textContent = '';
  }

  syncBrowserViewIfActive();
}

const linkInputs = {
  video: document.getElementById('video-url'),
  audio: document.getElementById('audio-url'),
  subtitles: document.getElementById('subs-url'),
  instagram: document.getElementById('instagram-url')
};

// The box is emptied when a download starts. After a failed or cancelled one the link goes back in, so it
// can be tried again without hunting for it.
function restoreDownloadLink({ type, url }) {
  const input = linkInputs[type === 'ig-video' ? 'instagram' : type];
  if (!input || !url || input.value.trim()) return;
  input.value = url;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

// Helper to validate and highlight empty URL inputs with user feedback
export function validateUrlInput(inputEl, label = 'URL') {
  if (!inputEl) return '';
  const val = inputEl.value.trim();
  if (!val) {
    inputEl.classList.remove('input-error-shake');
    void inputEl.offsetWidth; // Force DOM reflow to restart animation
    inputEl.classList.add('input-error-shake');
    inputEl.focus();
    appendLog(`[⚠️ Warning] Please enter a valid ${label} before starting.`, 'log-warn');
    setTimeout(() => {
      inputEl.classList.remove('input-error-shake');
    }, 1200);
    return '';
  }
  return val;
}

// Cancels whatever the download card shows: a download, or a Divider import or cut
export async function cancelActiveDownload() {
  const info = state.activeDownloadInfo;
  isUserCancelling = true;
  appendLog('[Download Cancelled] Stopping active download...', 'log-warn');
  try {
    if (window.electronAPI && typeof window.electronAPI.cancelDownload === 'function') {
      await window.electronAPI.cancelDownload();
    }
  } catch (err) {
    console.error('Failed to cancel download:', err);
  } finally {
    isUserCancelling = false;
    stopDownloadIndicator();
    restoreDownloadLink(info);
  }
}

const btnCancelDownload = document.getElementById('btn-cancel-download');
if (btnCancelDownload) {
  btnCancelDownload.addEventListener('click', async () => {
    btnCancelDownload.disabled = true;
    await cancelActiveDownload();
    btnCancelDownload.disabled = false;
  });
}

// A link to a video inside a playlist can mean either. Ask, instead of downloading 200 videos by surprise.
function setupPlaylistChoice(input, choice) {
  if (!input || !choice) return () => false;
  input.addEventListener('input', () => {
    const ask = isVideoInPlaylist(input.value);
    if (ask && choice.hidden) choice.querySelector('input[value="single"]').checked = true;
    choice.hidden = !ask;
  });
  return () => isVideoInPlaylist(input.value) && choice.querySelector('input[value="single"]').checked;
}
const wantsOnlyThisVideo = setupPlaylistChoice(linkInputs.video, document.getElementById('video-playlist-choice'));
const wantsOnlyThisAudio = setupPlaylistChoice(linkInputs.audio, document.getElementById('audio-playlist-choice'));

function clearLinkInput(input) {
  input.value = '';
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

// YouTube has H.264 up to 1080p only, so with MP4 the "Up to 4K" choice needs a word of explanation
const videoQualitySelect = document.getElementById('video-quality');
const videoQualityNote = document.getElementById('video-quality-note');
export function updateQualityNote() {
  if (!videoQualityNote || !videoQualitySelect) return;
  const isMp4 = (state.currentSettings.videoFormat || 'mp4') === 'mp4';
  videoQualityNote.hidden = !(isMp4 && Number(videoQualitySelect.value) > 1080);
}
videoQualitySelect?.addEventListener('change', updateQualityNote);
document.getElementById('btn-video-use-mkv')?.addEventListener('click', () => {
  const formatSelect = document.getElementById('settings-video-format');
  formatSelect.value = 'mkv';
  formatSelect.dispatchEvent(new Event('change', { bubbles: true })); // saves it like a change in Settings
});

// Download Video
document.getElementById('btn-download-video').addEventListener('click', async () => {
  if (state.isDownloading) {
    alert('A download is already in progress. Please wait for the current download to finish!');
    appendLog('[⚠️ Warning] A download is already in progress. Concurrent downloads are disabled.', 'log-warn');
    return;
  }
  const inputEl = document.getElementById('video-url');
  const url = validateUrlInput(inputEl, 'video URL');
  if (!url) return;

  const quality = document.getElementById('video-quality').value;
  hideDownloadCompleteCard('video');

  const started = await beginMediaDownload({
    url,
    type: 'video',
    quality,
    noPlaylist: wantsOnlyThisVideo(),
    statusMsg: 'Downloading video...'
  });
  if (started) clearLinkInput(inputEl);
});

// Download Audio
document.getElementById('btn-download-audio').addEventListener('click', async () => {
  if (state.isDownloading) {
    alert('A download is already in progress. Please wait for the current download to finish!');
    appendLog('[⚠️ Warning] A download is already in progress. Concurrent downloads are disabled.', 'log-warn');
    return;
  }
  const inputEl = document.getElementById('audio-url');
  const url = validateUrlInput(inputEl, 'video URL');
  if (!url) return;

  hideDownloadCompleteCard('audio');

  const started = await beginMediaDownload({
    url,
    type: 'audio',
    noPlaylist: wantsOnlyThisAudio(),
    statusMsg: 'Extracting audio...'
  });
  if (started) clearLinkInput(inputEl);
});

const subsFormatSelect = document.getElementById('subs-format');
if (subsFormatSelect) {
  try {
    subsFormatSelect.value = localStorage.getItem('subs-format') === 'vtt' ? 'vtt' : 'srt';
  } catch { /* storage unavailable */ }
  subsFormatSelect.addEventListener('change', () => {
    try { localStorage.setItem('subs-format', subsFormatSelect.value); } catch { /* storage unavailable */ }
  });
}

// Download Subtitles
document.getElementById('btn-download-subs').addEventListener('click', () => {
  if (state.isDownloading) {
    alert('A download is already in progress. Please wait for the current download to finish!');
    appendLog('[⚠️ Warning] A download is already in progress. Concurrent downloads are disabled.', 'log-warn');
    return;
  }
  const inputEl = document.getElementById('subs-url');
  const url = validateUrlInput(inputEl, 'YouTube subtitles URL');
  if (!url) return;

  const lang = document.getElementById('subs-lang').value;
  hideDownloadCompleteCard('subtitles');

  startDownloadIndicator('Extracting subtitles...', {
    url,
    type: 'subtitles',
    badge: `SUBTITLES • ${(lang || 'EN').toUpperCase()}`,
    title: url
  });
  window.electronAPI.downloadSubtitles({ url, lang, format: subsFormatSelect?.value });
  inputEl.value = '';
});

// Download All Subtitles
document.getElementById('btn-download-all-subs').addEventListener('click', () => {
  if (state.isDownloading) {
    alert('A download is already in progress. Please wait for the current download to finish!');
    appendLog('[⚠️ Warning] A download is already in progress. Concurrent downloads are disabled.', 'log-warn');
    return;
  }
  const inputEl = document.getElementById('subs-url');
  const url = validateUrlInput(inputEl, 'YouTube subtitles URL');
  if (!url) return;

  hideDownloadCompleteCard('subtitles');

  startDownloadIndicator('Extracting all subtitles...', {
    url,
    type: 'subtitles',
    badge: 'SUBTITLES • ALL',
    title: url
  });
  window.electronAPI.downloadSubtitles({ url, lang: 'all', format: subsFormatSelect?.value });
  inputEl.value = '';
});

// Enter in a link box does what the button next to it does
function submitOnEnter(input, button) {
  input?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    button?.click();
  });
}
submitOnEnter(linkInputs.video, document.getElementById('btn-download-video'));
submitOnEnter(linkInputs.audio, document.getElementById('btn-download-audio'));
submitOnEnter(linkInputs.subtitles, document.getElementById('btn-download-subs'));
submitOnEnter(linkInputs.instagram, document.getElementById('btn-download-instagram'));
submitOnEnter(document.getElementById('clipper-url'), document.getElementById('btn-clipper-load'));
submitOnEnter(document.getElementById('divider-url'), document.getElementById('btn-divider-load'));
submitOnEnter(document.getElementById('musicfinder-url'), document.getElementById('btn-musicfinder-scan-url'));

// Download Instagram
const btnDownloadInstagram = document.getElementById('btn-download-instagram');
if (btnDownloadInstagram) {
  btnDownloadInstagram.addEventListener('click', () => {
    if (state.isDownloading) {
      alert('A download is already in progress. Please wait for the current download to finish!');
      appendLog('[⚠️ Warning] A download is already in progress. Concurrent downloads are disabled.', 'log-warn');
      return;
    }
    const inputEl = document.getElementById('instagram-url');
    const url = validateUrlInput(inputEl, 'Instagram URL');
    if (!url) return;

    const format = document.getElementById('instagram-format').value;
    hideDownloadCompleteCard('instagram');

    const label = format === 'audio' ? 'audio' : 'video';
    startDownloadIndicator(`Downloading Instagram ${label}...`, {
      url,
      type: 'instagram',
      badge: `INSTAGRAM • ${format.toUpperCase()}`,
      title: url
    });
    window.electronAPI.downloadInstagram({ url, format });
    inputEl.value = '';
  });
}

// Download Complete Component Controller
const downloadCompleteCards = {
  video: {
    card: document.getElementById('video-download-complete-card'),
    badge: document.getElementById('video-complete-badge'),
    dismiss: document.getElementById('btn-video-dismiss-complete'),
    thumbWrap: document.getElementById('video-complete-thumb-wrap'),
    thumb: document.getElementById('video-complete-thumb'),
    icon: document.getElementById('video-complete-icon'),
    title: document.getElementById('video-complete-title'),
    path: document.getElementById('video-complete-path'),
    openFolder: document.getElementById('btn-video-open-folder'),
    openFile: document.getElementById('btn-video-open-file'),
    copyPath: document.getElementById('btn-video-copy-path')
  },
  audio: {
    card: document.getElementById('audio-download-complete-card'),
    badge: document.getElementById('audio-complete-badge'),
    dismiss: document.getElementById('btn-audio-dismiss-complete'),
    thumbWrap: document.getElementById('audio-complete-thumb-wrap'),
    thumb: document.getElementById('audio-complete-thumb'),
    icon: document.getElementById('audio-complete-icon'),
    title: document.getElementById('audio-complete-title'),
    path: document.getElementById('audio-complete-path'),
    openFolder: document.getElementById('btn-audio-open-folder'),
    openFile: document.getElementById('btn-audio-open-file'),
    copyPath: document.getElementById('btn-audio-copy-path')
  },
  instagram: {
    card: document.getElementById('instagram-download-complete-card'),
    badge: document.getElementById('instagram-complete-badge'),
    dismiss: document.getElementById('btn-instagram-dismiss-complete'),
    thumbWrap: document.getElementById('instagram-complete-thumb-wrap'),
    thumb: document.getElementById('instagram-complete-thumb'),
    icon: document.getElementById('instagram-complete-icon'),
    title: document.getElementById('instagram-complete-title'),
    path: document.getElementById('instagram-complete-path'),
    openFolder: document.getElementById('btn-instagram-open-folder'),
    openFile: document.getElementById('btn-instagram-open-file'),
    copyPath: document.getElementById('btn-instagram-copy-path')
  },
  subtitles: {
    card: document.getElementById('subtitles-download-complete-card'),
    badge: document.getElementById('subtitles-complete-badge'),
    dismiss: document.getElementById('btn-subtitles-dismiss-complete'),
    thumbWrap: document.getElementById('subtitles-complete-thumb-wrap'),
    thumb: document.getElementById('subtitles-complete-thumb'),
    icon: document.getElementById('subtitles-complete-icon'),
    title: document.getElementById('subtitles-complete-title'),
    path: document.getElementById('subtitles-complete-path'),
    openFolder: document.getElementById('btn-subtitles-open-folder'),
    openFile: document.getElementById('btn-subtitles-open-file'),
    copyPath: document.getElementById('btn-subtitles-copy-path')
  },
  clipper: {
    card: document.getElementById('clipper-download-complete-card'),
    badge: document.getElementById('clipper-complete-badge'),
    dismiss: document.getElementById('btn-clipper-dismiss-complete'),
    thumbWrap: document.getElementById('clipper-complete-thumb-wrap'),
    thumb: document.getElementById('clipper-complete-thumb'),
    icon: document.getElementById('clipper-complete-icon'),
    title: document.getElementById('clipper-complete-title'),
    path: document.getElementById('clipper-complete-path'),
    openFolder: document.getElementById('btn-clipper-open-folder'),
    openFile: document.getElementById('btn-clipper-open-file'),
    copyPath: document.getElementById('btn-clipper-copy-path')
  },
  twitch: {
    card: document.getElementById('twitch-download-complete-card'),
    badge: document.getElementById('twitch-complete-badge'),
    dismiss: document.getElementById('btn-twitch-dismiss-complete'),
    thumbWrap: document.getElementById('twitch-complete-thumb-wrap'),
    thumb: document.getElementById('twitch-complete-thumb'),
    icon: document.getElementById('twitch-complete-icon'),
    title: document.getElementById('twitch-complete-title'),
    path: document.getElementById('twitch-complete-path'),
    openFolder: document.getElementById('btn-twitch-open-folder'),
    openFile: document.getElementById('btn-twitch-open-file'),
    copyPath: document.getElementById('btn-twitch-copy-path')
  }
};

for (const elements of Object.values(downloadCompleteCards)) {
  if (elements.thumb && !elements.thumb.dataset.fallbackWired) {
    elements.thumb.dataset.fallbackWired = '1';
    elements.thumb.addEventListener('error', () => {
      elements.thumb.style.display = 'none';
      if (elements.icon) elements.icon.style.display = 'flex';
    });
  }
}

export function hideDownloadCompleteCard(targetTab) {
  if (targetTab && downloadCompleteCards[targetTab] && downloadCompleteCards[targetTab].card) {
    downloadCompleteCards[targetTab].card.style.display = 'none';
  }
}

const COPY_PATH_COPIED_HTML = `
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#22c55e" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          <span class="copy-path-copied-label">Copied!</span>
        `;

export function flashCopyPathButton(btn) {
  if (!btn) return;
  if (!btn.classList.contains('is-copied')) {
    btn.dataset.idleHtml = btn.innerHTML;
  }
  clearTimeout(btn._copiedTimer);
  btn.classList.add('is-copied');
  btn.innerHTML = COPY_PATH_COPIED_HTML;
  btn._copiedTimer = setTimeout(() => {
    btn.classList.remove('is-copied');
    if (btn.dataset.idleHtml) btn.innerHTML = btn.dataset.idleHtml;
    btn._copiedTimer = null;
  }, 2500);
}

export async function copyTextToClipboard(text) {
  try {
    if (window.electronAPI && typeof window.electronAPI.copyToClipboard === 'function') {
      const ok = await window.electronAPI.copyToClipboard(text);
      if (ok) return true;
    }
  } catch (e) {
    console.warn('Native copyToClipboard failed, trying navigator.clipboard:', e);
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    console.error('Failed to copy path via navigator.clipboard:', e);
    return false;
  }
}

export function showDownloadCompleteCard({ type, url, filePath, title, thumbnail, alreadyExisted, listLength = 0, failedCount = 0 }) {
  const activeTab = document.querySelector('.nav-btn.active')?.dataset.tab;
  const targetKey = resolveCompleteCardTarget(type, activeTab);
  if (!targetKey) return; // divider-import is shown inside the Divider tab

  const elements = downloadCompleteCards[targetKey];
  if (!elements || !elements.card) return;

  // Extract clean filename or title
  let displayTitle = title;
  if (!displayTitle && filePath) {
    const parts = filePath.split(/[/\\]/);
    displayTitle = parts[parts.length - 1];
  }
  if (!displayTitle) {
    displayTitle = url || 'Downloaded Media';
  }

  // Extract thumbnail if YouTube URL or ID
  const videoId = extractVideoId(url || '');
  const thumbSrc = videoId ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg` : (thumbnail || '');
  if (thumbSrc && elements.thumb && elements.icon) {
    elements.thumb.src = thumbSrc;
    elements.thumb.style.display = 'block';
    elements.icon.style.display = 'none';
  } else if (elements.thumb && elements.icon) {
    elements.thumb.removeAttribute('src');
    elements.thumb.style.display = 'none';
    elements.icon.style.display = 'flex';
  }

  // yt-dlp skips a download when a file with that name is there already. Say so: the file may be an
  // older copy in another quality.
  const heading = elements.card.querySelector('.download-complete-title');
  if (heading) {
    if (!heading.dataset.doneText) heading.dataset.doneText = heading.textContent;
    heading.textContent = alreadyExisted
      ? 'Already Downloaded, Nothing New Saved'
      : (failedCount > 0 ? `${listLength - failedCount} of ${listLength} Saved` : heading.dataset.doneText);
    heading.title = alreadyExisted
      ? 'A file with this name was already there, so nothing new was saved. Rename or delete it to download again.'
      : (failedCount > 0 ? 'The rest are private, deleted or blocked. The terminal output names them.' : '');
  }

  // Update Title and Path
  if (elements.title) elements.title.textContent = displayTitle;
  if (elements.path) {
    const prefix = alreadyExisted ? 'Existing file' : 'Saved to';
    elements.path.textContent = filePath ? `${prefix}: ${filePath}` : 'Saved to Downloads';
    elements.path.title = filePath || '';
  }

  // Update Badge
  if (elements.badge) {
    elements.badge.textContent = formatCompleteBadge(targetKey, type, filePath, state.currentSettings);
  }

  // Wire Open Folder button
  if (elements.openFolder) {
    elements.openFolder.onclick = () => {
      if (filePath) {
        window.electronAPI.openFolder(filePath);
      } else {
        window.electronAPI.openDownloadFolder(targetKey);
      }
    };
  }

  // Wire Open File button
  if (elements.openFile) {
    elements.openFile.style.display = filePath ? 'inline-flex' : 'none';
    elements.openFile.onclick = () => {
      if (filePath && window.electronAPI.openFile) {
        window.electronAPI.openFile(filePath);
      } else if (filePath) {
        window.electronAPI.openFolder(filePath);
      }
    };
  }

  // Wire Copy Path button
  if (elements.copyPath) {
    elements.copyPath.style.display = filePath ? 'inline-flex' : 'none';
    elements.copyPath.onclick = () => {
      if (!filePath) return;
      flashCopyPathButton(elements.copyPath);
      copyTextToClipboard(filePath);
    };
  }

  // Wire Dismiss button
  if (elements.dismiss) {
    elements.dismiss.onclick = () => {
      elements.card.style.display = 'none';
    };
  }

  // Wire native file drag on thumb wrap
  if (elements.thumbWrap) {
    if (filePath) {
      bindRecentThumbnailActions(elements.thumbWrap, filePath);
    } else {
      unbindRecentThumbnailActions(elements.thumbWrap);
    }
  }

  // Let other modules (Compress button, see renderer/compress-card.js) know which file this card shows
  elements.card.dataset.filePath = filePath || '';
  elements.card.dataset.downloadType = type || '';
  elements.card.dataset.cardKey = targetKey;
  elements.card.dispatchEvent(new CustomEvent('download-card-shown', {
    bubbles: true,
    detail: { cardKey: targetKey, type: type || '', filePath: filePath || '', url: url || '' }
  }));

  // Display card with animation, then scroll after layout settles
  elements.card.style.display = 'flex';
  requestAnimationFrame(() => {
    try { elements.card.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (_) {}
  });
}

// Terminal Output
const terminal = document.getElementById('terminal-output');
const MAX_TERMINAL_LINES = 500;
const PROGRESS_LOG_RE = /^\[download\]\s+(?:[\d.]+%|[\d.]+\s*[KMG]?i?B at|Copied )/;
let pendingTerminalScrollRaf = false;
let progressLogLine = null;

export function appendLog(message, className = '') {
  if (!terminal) return;
  // A download sends twenty of these a second. They share one line, like in a real terminal; otherwise
  // they push every warning and error out of the log.
  const isProgress = PROGRESS_LOG_RE.test(message);
  if (isProgress && progressLogLine && progressLogLine === terminal.lastElementChild) {
    progressLogLine.textContent = message;
    return;
  }
  const div = document.createElement('div');
  progressLogLine = isProgress ? div : null;
  div.textContent = message;
  if (className) div.classList.add(className);
  terminal.appendChild(div);

  while (terminal.childElementCount > MAX_TERMINAL_LINES) {
    terminal.removeChild(terminal.firstElementChild);
  }

  if (!pendingTerminalScrollRaf) {
    pendingTerminalScrollRaf = true;
    requestAnimationFrame(() => {
      terminal.scrollTop = terminal.scrollHeight;
      pendingTerminalScrollRaf = false;
    });
  }
}

window.electronAPI.onDownloadStatus((status) => {
  appendLog(status, 'log-info');
});

window.electronAPI.onDownloadProgress((progress) => {
  for (const line of String(progress).split(/\r\n|\n|\r/)) {
    const text = line.trim();
    if (text) appendLog(text, /^ERROR:/.test(text) ? 'log-error' : (/^WARNING:/.test(text) ? 'log-warn' : ''));
  }
  parseDownloadProgressOutput(progress);
});

window.electronAPI.onUpdateLog((log) => {
  if (log.toLowerCase().includes('error')) {
    appendLog(log, 'log-error');
  } else {
    appendLog(log, 'log-warn');
  }
});

function renderDividerImportError(error) {
  const inlineStatus = document.getElementById('divider-inline-status-container');
  const resultBox = document.getElementById('divider-result-box');
  if (inlineStatus) inlineStatus.style.display = 'block';
  if (resultBox) {
    resultBox.style.display = 'block';
    resultBox.className = 'error';
    resultBox.innerHTML = `
      <div style="display: flex; align-items: flex-start; gap: 8px;">
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="margin-top: 2px;"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        <div>
          <div style="font-weight: 600;">Import/Download Failed</div>
          <div style="font-size: 0.75rem; opacity: 0.9; margin-top: 2px;">${escapeHtml(error)}</div>
        </div>
      </div>
    `;
  }
}

window.electronAPI.onDownloadError((error) => {
  // A stray error while nothing is downloading (e.g. a yt-dlp channel switch stopping a probe) is only
  // logged: it must not flip any tab into an error state.
  if (!state.isDownloading) {
    appendLog(error, 'log-warn');
    return;
  }
  appendLog(error, 'log-error');

  const info = state.activeDownloadInfo;
  const wasDivider = info.owner === 'divider';
  const currentTab = document.querySelector('.nav-btn.active')?.dataset.tab;
  const cancelled = isUserCancelling || /^Operation stopped:/i.test(String(error || ''));

  restoreDownloadLink(info);
  if (cancelled) {
    stopDownloadIndicator();
    return;
  }
  revealYtDlpChannelHints();

  if (wasDivider) {
    stopDownloadIndicator();
    renderDividerImportError(error);
    if (currentTab !== 'divider-tab') {
      failDownloadIndicator(error);
    }
    return;
  }

  failDownloadIndicator(error);
});

window.electronAPI.onDownloadComplete((data) => {
  appendLog(data.alreadyExisted
    ? `[i] Already downloaded earlier, so nothing new was saved. Rename or delete the file to download it again: ${data.filePath}`
    : `[✓] ${describeCompletion(data)} ${data.url} (${data.type})`, 'log-success');
  saveRecent(data.url, data.type, data.filePath);
  if (state.currentSettings.soundEnabled) {
    playSuccessChime();
  }
  if (data.type === 'divider-import') {
    stopDownloadIndicator();
    return;
  }
  completeDownloadIndicator(data);
  showDownloadCompleteCard(data);
});
