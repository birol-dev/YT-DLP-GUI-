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
  let listLength = 0;
  const splitter = createLineSplitter((line) => {
    const item = line.match(/Downloading item \d+ of (\d+)/);
    if (item) {
      listLength = Number(item[1]);
      return;
    }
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
    },
    /** How many videos the playlist has (0 for a single video). */
    get listLength() { return listLength; }
  };
}

/** Keeps yt-dlp's "ERROR: ..." lines, which say why a download failed. */
function createErrorCollector() {
  const errors = [];
  const splitter = createLineSplitter((line) => {
    if (/^ERROR:/.test(line.trim()) && errors.length < 500) errors.push(line.trim());
  });
  return {
    push: splitter.push,
    end() {
      splitter.end();
      return errors;
    }
  };
}

const SIGN_IN_HELP = 'Sign in on the Browser tab, then pick "In-App Browser" under Browser Cookies in Settings.';

// The errors people actually run into, with what to do about them. The first match wins.
const KNOWN_ERRORS = [
  [/not a bot/i, `The site wants a signed-in visitor for this download. ${SIGN_IN_HELP}`],
  [/confirm your age|age.restricted/i, `This video is age-restricted. ${SIGN_IN_HELP}`],
  [/private video|video is private/i, `This video is private. If your account can watch it: ${SIGN_IN_HELP}`],
  [/members.only|join this channel/i, `This video is for channel members only. If you are a member: ${SIGN_IN_HELP}`],
  [/premieres in|live event will begin|event has not started/i, 'This video has not started yet. Try again once it has aired.'],
  [/in your country|geo.?restrict/i, 'This video is blocked in your country. Another upload of it may work.'],
  [/\bDRM\b/, 'This video is copy-protected (DRM), so it cannot be downloaded.'],
  [/is not a valid url/i, 'That is not a link. Paste the full address, starting with https://'],
  [/unsupported url/i, 'yt-dlp does not support this page. Open it on the Browser tab and save the video it finds there.'],
  [/errno 28|no space left|not enough space/i, 'The disk is full. Free up some space or pick another folder in Settings.'],
  [/could not copy .*cookie database/i, 'Your browser is open and keeps its cookies locked. Close it completely, or pick "In-App Browser" under Browser Cookies in Settings.'],
  [/failed to decrypt/i, 'Your browser encrypts its cookies, so yt-dlp cannot read them. Pick Firefox or "In-App Browser" under Browser Cookies in Settings.'],
  [/errno 13|permission denied/i, 'The download folder cannot be written to. Pick another folder in Settings.'],
  [/http error 429|too many requests/i, 'The site is limiting requests right now. Wait a few minutes, then try again.'],
  [/http error 403|forbidden/i, 'The site refused the download. Press "Check Updates Now" in Settings, then try again.'],
  [/video unavailable|is unavailable|removed by the uploader|no longer available|has been terminated|http error 404/i, 'This video is unavailable. It may have been deleted or made private. Open the link in your browser to check.'],
  [/requested format is not available/i, 'The site has no file that fits these settings. Try another quality, or MKV as the video format in Settings.'],
  [/ffmpeg.{0,20}(?:not found|not installed)/i, 'FFmpeg is missing. Press "Update FFmpeg" in Settings.'],
  [/getaddrinfo|name resolution|network is unreachable|connection (?:refused|reset|aborted)|timed out/i, 'The site could not be reached. Check your internet connection, then try again.']
];

/**
 * The reason a download failed, in plain language. Errors that are not known are passed on without
 * yt-dlp's tags ("ERROR: [youtube] dQw4w9WgXcQ: Reason" becomes "Reason").
 * @param {string | string[]} errors yt-dlp's stderr, or only its ERROR lines
 * @returns {string} '' when there is no ERROR line
 */
function describeYtDlpError(errors) {
  const lines = (Array.isArray(errors) ? errors : String(errors || '').split(/\r\n|\n|\r/))
    .map((line) => line.trim())
    .filter((line) => /^ERROR:/i.test(line));
  const reason = (lines[lines.length - 1] || '')
    .replace(/^ERROR:\s*/i, '')
    .replace(/^\[[^\]]+\]\s*(?:[\w-]+:\s*)?/, '') // the video id could contain any of the words below
    .split(/[;.]?\s*please report this issue/i)[0]
    .trim();
  const known = KNOWN_ERRORS.find(([pattern]) => pattern.test(reason));
  return known ? known[1] : reason;
}

/** How many different videos those errors are about; one video can cause several lines. */
function countFailedVideos(errors) {
  const ids = errors.map((line) => (line.match(/^ERROR:\s*\[[^\]]+\]\s*([\w-]+):/) || [])[1]).filter(Boolean);
  return new Set(ids).size || errors.length;
}

module.exports = { isTemporaryDownloadPath, createLineSplitter, createOutputTracker, createErrorCollector, describeYtDlpError, countFailedVideos };
