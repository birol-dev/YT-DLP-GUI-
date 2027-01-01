// Chromium plays fewer formats than FFmpeg can cut (AVI, WMV, some HEVC). Where that happens the player
// says so instead of staying black.
export function showNoteWhenUnplayable(player, note) {
  if (!player || !note) return;
  const update = (unplayable) => { note.hidden = !(unplayable && player.getAttribute('src')); };
  player.addEventListener('loadstart', () => update(false));
  player.addEventListener('error', () => update(true));
  // A file with a readable soundtrack "loads" without a picture
  player.addEventListener('loadedmetadata', () => update(player.videoWidth === 0));
}
