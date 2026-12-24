// Drag-to-Resize Status Terminal
const terminalResizer = document.getElementById('terminal-resizer');
const statusTerminalEl = document.querySelector('.status-terminal');

if (terminalResizer && statusTerminalEl) {
  let cachedBottom = 0;
  let resizeRafId = 0;
  let lastClientY = 0;

  terminalResizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    cachedBottom = statusTerminalEl.getBoundingClientRect().bottom;
    document.addEventListener('mousemove', handleTerminalResize, { passive: true });
    document.addEventListener('mouseup', stopTerminalResize);
    statusTerminalEl.classList.add('resizing');
  });

  function handleTerminalResize(e) {
    lastClientY = e.clientY;
    if (resizeRafId) return;
    resizeRafId = requestAnimationFrame(() => {
      resizeRafId = 0;
      const newHeight = cachedBottom - lastClientY;
      if (newHeight >= 100 && newHeight <= 450) {
        statusTerminalEl.style.height = `${newHeight}px`;
      }
    });
  }

  function stopTerminalResize() {
    if (resizeRafId) {
      cancelAnimationFrame(resizeRafId);
      resizeRafId = 0;
    }
    document.removeEventListener('mousemove', handleTerminalResize);
    document.removeEventListener('mouseup', stopTerminalResize);
    statusTerminalEl.classList.remove('resizing');
  }
}
