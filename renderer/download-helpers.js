// Pure helpers for download progress parsing, title cleaning, completion card routing,
// badge formatting, and error summaries. Zero DOM dependencies so Node tests can import it directly.

export const DOWNLOAD_PERCENT_RE = /\[download\]\s+([0-9.]+)%(?:\s+of\s+~?\s*([0-9.]+\s*[A-Za-z]+))?(?:\s+in\s+[0-9:]+)?(?:\s+at\s+([0-9.]+\s*[A-Za-z/]+|Unknown\s*[A-Za-z/]*))?(?:\s+ETA\s+([0-9:]+|Unknown))?/i;

export function cleanDestinationTitle(rawPath) {
  if (!rawPath) return '';
  let name = String(rawPath).trim().replace(/^["']|["']$/g, '');
  name = name.split(/[/\\]/).pop() || '';
  if (!name) return '';
  if (/\.part$/i.test(name)) {
    name = name.replace(/\.part$/i, '');
  }
  const withoutExt = name.replace(/\.[^.]+$/, '');
  const stem = withoutExt || name;
  const cleaned = stem.replace(/\.f\d+(?:[-+]\d+)?$/i, '');
  return cleaned || stem;
}

const YOUTUBE_HOST_RE = /^(?:[\w-]+\.)*(?:youtube\.com|youtube-nocookie\.com|youtu\.be)$/i;

function parseLink(url) {
  const text = String(url || '').trim();
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
}

/** The 11-character id of a YouTube link (watch, youtu.be, Shorts, live, embed), or null. */
export function extractVideoId(url) {
  const link = parseLink(url);
  if (!link || !YOUTUBE_HOST_RE.test(link.hostname)) return null;
  const id = /youtu\.be$/i.test(link.hostname)
    ? link.pathname.split('/')[1]
    : link.searchParams.get('v') || (link.pathname.match(/^\/(?:shorts|live|embed|v)\/([^/]+)/) || [])[1];
  // Anything else must never reach an src/innerHTML string
  return /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : null;
}

/** True for a link that names one video and the playlist it was opened from (watch?v=...&list=...). */
export function isVideoInPlaylist(url) {
  const link = parseLink(url);
  return !!link && !!link.searchParams.get('list') && !!extractVideoId(url);
}

function normalizeStat(val) {
  const s = (val || '').trim();
  if (!s || /^unknown/i.test(s)) return '';
  return s;
}

export function parseYtDlpProgressChunk(chunk) {
  const result = {
    playlistItem: null,
    title: '',
    streamStarted: false,
    stats: null,
    copiedTime: '',
    phase: '',
    alreadyDownloaded: false
  };

  const lines = String(chunk || '').split(/\r\n|\n|\r/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const itemMatch = line.match(/Downloading item\s+(\d+)\s+of\s+(\d+)/i);
    if (itemMatch) {
      result.playlistItem = {
        currentItem: parseInt(itemMatch[1], 10),
        totalItems: parseInt(itemMatch[2], 10)
      };
    }

    const destMatch = line.match(/(?:^|\s)(?:\[download\]\s+)?Destination:\s*(.+)$/i);
    if (destMatch) {
      result.streamStarted = true;
      const cleaned = cleanDestinationTitle(destMatch[1]);
      if (cleaned) result.title = cleaned;
    }

    const subsMatch = line.match(/Writing video subtitles to:\s*(.+)$/i);
    if (subsMatch) {
      const cleaned = cleanDestinationTitle(subsMatch[1]);
      if (cleaned) result.title = cleaned;
      result.phase = 'Writing subtitle files...';
    }

    const alreadyMatch = line.match(/\[download\]\s+(.+)\s+has already been downloaded/i);
    if (alreadyMatch) {
      result.alreadyDownloaded = true;
      const cleaned = cleanDestinationTitle(alreadyMatch[1]);
      if (cleaned) result.title = cleaned;
    }

    const statsMatch = line.match(DOWNLOAD_PERCENT_RE);
    if (statsMatch) {
      const percent = parseFloat(statsMatch[1]);
      const isCompleteLine = /\bin\s+[0-9:]+/i.test(line) || percent >= 100;
      result.stats = {
        percent,
        size: (statsMatch[2] || '').trim(),
        speed: normalizeStat(statsMatch[3]),
        eta: isCompleteLine ? '' : normalizeStat(statsMatch[4]),
        isCompleteLine
      };
    }

    const copiedMatch = line.match(/\[download\]\s+Copied\s+([0-9:]+)\s+of\s+media/i);
    if (copiedMatch) {
      result.copiedTime = copiedMatch[1];
    }

    const mergerMatch = line.match(/\[Merger\]\s+Merging formats into\s+"([^"]+)"/i);
    if (mergerMatch || line.includes('[Merger]')) {
      result.phase = 'Merging video and audio streams...';
      if (mergerMatch) {
        const cleaned = cleanDestinationTitle(mergerMatch[1]);
        if (cleaned) result.title = cleaned;
      }
    } else if (line.includes('[ExtractAudio]')) {
      result.phase = 'Extracting audio track...';
    } else if (line.includes('[VideoConvertor]') || line.includes('[VideoRemuxer]')) {
      result.phase = 'Converting video format...';
    } else if (
      line.includes('[FixupM3u8]') ||
      line.includes('[FixupM4a]') ||
      line.includes('[ModifyChapters]') ||
      line.includes('[Metadata]')
    ) {
      result.phase = 'Finalizing media file...';
    }
  }

  return result;
}

export function resolveCompleteCardTarget(type, activeTab) {
  if (type === 'divider-import') return null;
  if (type === 'video' || type === 'stream-video') return 'video';
  if (type === 'audio' || type === 'stream-audio') return 'audio';
  if (type === 'subtitles') return 'subtitles';
  if (type === 'ig-video' || type === 'ig-audio' || type === 'instagram') return 'instagram';
  if (type === 'clip' || type === 'clip-audio') return 'clipper';
  if (type === 'twitch' || type === 'twitch-audio') return 'twitch';

  if (activeTab === 'audio-tab') return 'audio';
  if (activeTab === 'instagram-tab') return 'instagram';
  if (activeTab === 'subtitles-tab') return 'subtitles';
  if (activeTab === 'clipper-tab') return 'clipper';
  if (activeTab === 'twitch-tab') return 'twitch';
  return 'video';
}

// The badge names the format of the file that was saved. The setting only stands in when the file is not
// known: a site without separate streams gives an MP4 whatever was chosen.
export function formatCompleteBadge(targetKey, type, filePath, settings = {}) {
  if (type === 'stream-audio') return 'STREAM AUDIO';
  if (type === 'stream-video') return 'STREAM VIDEO';
  const extension = (/\.([a-z0-9]{2,5})$/i.exec(filePath || '') || [])[1] || '';
  const isAudio = targetKey === 'audio' || String(type || '').includes('audio');
  const format = (extension || (isAudio ? settings.audioFormat || 'mp3' : settings.videoFormat || 'mp4')).toUpperCase();
  if (targetKey === 'subtitles') return extension.toUpperCase() || 'SUBTITLES';
  if (targetKey === 'instagram') return `IG ${format}`;
  if (targetKey === 'clipper') return `CLIP ${format}`;
  if (targetKey === 'twitch') return extension ? `TWITCH ${format}` : 'TWITCH';
  return format;
}

/** What the finished download card says. A playlist can be saved without its deleted or private videos. */
export function describeCompletion({ alreadyExisted, listLength = 0, failedCount = 0 } = {}) {
  if (failedCount > 0) {
    return `Saved ${listLength - failedCount} of ${listLength}. The rest are private, deleted or blocked (see the log).`;
  }
  if (alreadyExisted) return 'Already downloaded — existing file kept';
  return listLength > 1 ? `Download complete! ${listLength} files saved.` : 'Download complete!';
}

export function formatErrorSummary(rawError) {
  const collapsed = String(rawError || 'Download failed.')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return 'Download failed.';
  const tagMatch = collapsed.match(/^(\[[A-Z0-9 _-]+\])\s*(.*)$/);
  let text = collapsed;
  if (tagMatch && tagMatch[2]) {
    const rest = tagMatch[2].trim();
    const firstSentence = rest.split(/(?<=[.!?])\s+/)[0] || rest;
    text = `${tagMatch[1]} ${firstSentence}`;
  } else {
    text = collapsed.split(/(?<=[.!?])\s+/)[0] || collapsed;
  }
  if (text.length > 140) {
    return text.slice(0, 139).trimEnd() + '…';
  }
  return text;
}

/** The part after the summary: what the user can do about the error. */
export function formatErrorAdvice(rawError) {
  const summary = formatErrorSummary(rawError);
  const collapsed = String(rawError || '').replace(/\s+/g, ' ').trim();
  return collapsed.startsWith(summary) ? collapsed.slice(summary.length).trim() : '';
}
