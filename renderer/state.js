// Shared renderer state. Modules mutate these properties directly.
export const state = {
  isDownloading: false,
  settingsCityData: null,
  downloadProgressState: {
    mode: 'single',
    currentItem: 1,
    totalItems: 1,
    itemPercent: 0,
    itemTitle: '',
    playlistTitle: '',
    streamIndex: 0,
    sawPostProcess: false
  },
  activeDownloadInfo: {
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
  },
  currentSettings: {},
  selectedAccent: 'default',
  autoSaveTimer: null,
  isAutoSaving: false,
  isInitializingSettingsUI: false
};
