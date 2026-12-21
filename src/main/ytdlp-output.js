'use strict';
// Reads what yt-dlp prints while it works. No Electron dependency, so tests can require it under
// plain Node.

function isTemporaryDownloadPath(filePath) {
  const normalized = filePath.trim().replace(/^"|"$/g, '');
  return normalized.endsWith('.part') ||
    normalized.endsWith('.ytdl') ||
    /\.f\d+\.[^.]+$/.test(normalized);
}

/** Calls onLine for every finished line; a chunk can end anywhere, so the rest waits for the next. */
function createLineSplitter(onLine) {
  let pending = '';
  return {
    push(chunk) {
      pending += chunk.toString();
      const lines = pending.split(/\r\n|\n|\r/);
      pending = lines.pop();
      lines.forEach(onLine);
    },
    end() {
      if (pending) onLine(pending);
      pending = '';
    }
  };
}

/**
 * Follows yt-dlp's output and remembers the file it finished with. `existed` is true when yt-dlp
 * wrote nothing because every file was already there from an earlier download.
 */
function createOutputTracker() {
  let filePath = '';
  let written = 0;
  let skipped = 0;
  const splitter = createLineSplitter((line) => {
    const made = line.match(/Destination:\s*(.+)/) ||
      line.match(/Merging formats into "(.+)"/) ||
      line.match(/Writing video subtitles to:\s*(.+)/);
    if (made) {
      written += 1;
      if (!isTemporaryDownloadPath(made[1])) filePath = made[1].trim();
      return;
    }
    const existing = line.match(/\[download\]\s+(.+)\s+has already been downloaded/);
    if (existing) {
      skipped += 1;
      if (!isTemporaryDownloadPath(existing[1])) filePath = existing[1].trim();
    }
  });
  return {
    push: splitter.push,
    end() {
      splitter.end();
      return { filePath, existed: skipped > 0 && written === 0 };
    }
  };
}

module.exports = { isTemporaryDownloadPath, createLineSplitter, createOutputTracker };
