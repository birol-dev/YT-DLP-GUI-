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

export function formatCompleteBadge(targetKey, type, filePath, settings = {}) {
  if (type === 'stream-audio') return 'STREAM AUDIO';
  if (type === 'stream-video') return 'STREAM VIDEO';
  if (targetKey === 'video') {
    return (settings.videoFormat || 'mp4').toUpperCase();
  }
  if (targetKey === 'audio') {
    return (settings.audioFormat || 'mp3').toUpperCase();
  }
  if (targetKey === 'subtitles') {
    return 'VTT / SRT';
  }
  if (targetKey === 'instagram') {
    return (type && type.includes('audio')) ? 'IG MP3' : 'IG MP4';
  }
  if (targetKey === 'clipper') {
    return (type && type.includes('audio')) ? 'CLIP MP3' : 'CLIP MP4';
  }
  if (targetKey === 'twitch') {
    const ext = filePath ? filePath.split('.').pop() : '';
    return ext && ext.length <= 5 ? `TWITCH ${ext.toUpperCase()}` : 'TWITCH';
  }
  return (settings.videoFormat || 'mp4').toUpperCase();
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
