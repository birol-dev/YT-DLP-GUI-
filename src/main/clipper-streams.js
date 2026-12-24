/**
 * Pure stream-URL helpers for the clipper — no Electron dependency.
 * Kept separate so unit tests can require them under plain Node.
 */

const UNPLAYABLE_PROTOCOL_RE = /m3u8|hls|dash|f4m|ism|rtmp|rtsp|mms|\+/i;
const MANIFEST_URL_RE = /\.(?:m3u8|mpd)(?:$|[?#])/i;
const PLAYABLE_CONTAINER_RE = /^(?:mp4|webm|m4a|ogg|mov)$/i;

function isProgressivePlayable(fmt) {
  if (!fmt || typeof fmt.url !== 'string' || !/^https?:\/\//i.test(fmt.url)) return false;
  if (fmt.has_drm) return false;
  if (fmt.ext === 'mhtml' || fmt.format_note === 'storyboard') return false;
  const proto = String(fmt.protocol || '');
  if (proto && UNPLAYABLE_PROTOCOL_RE.test(proto)) return false;
  if (MANIFEST_URL_RE.test(fmt.url)) return false;
  if (fmt.ext && !PLAYABLE_CONTAINER_RE.test(String(fmt.ext))) return false;
  return true;
}

function isPlayableVideoCodec(vcodec) {
  if (!vcodec || vcodec === 'none') return false;
  const v = String(vcodec).toLowerCase();
  return v.startsWith('avc1') || v.startsWith('h264') || v.startsWith('vp8') || v.startsWith('vp9') || v.startsWith('vp09') || v.startsWith('av01');
}

function isPlayableAudioCodec(acodec) {
  if (!acodec || acodec === 'none') return false;
  const a = String(acodec).toLowerCase();
  return a.startsWith('mp4a') || a.startsWith('aac') || a.startsWith('opus') || a.startsWith('vorbis') || a.startsWith('mp3');
}

function scoreAudioFormat(f) {
  let score = 0;
  const langPref = Number(f.language_preference);
  if (Number.isFinite(langPref)) {
    score += langPref * 100;
  }
  const note = String(f.format_note || '').toLowerCase();
  const id = String(f.format_id || '').toLowerCase();
  if (note.includes('original') || note.includes('default')) score += 50;
  if (!/-drc$/i.test(id) && !/\bdrc\b/i.test(note)) score += 20;
  const a = String(f.acodec || '').toLowerCase();
  if (f.ext === 'm4a' && a.startsWith('mp4a')) score += 10;
  else if (f.ext === 'm4a') score += 8;
  else if (a.startsWith('mp4a')) score += 6;
  else if (f.ext === 'webm') score += 4;
  return score;
}

function extractStreamUrls(parsed) {
  let streamUrl = '';
  let audioUrl = '';

  if (!parsed) return { streamUrl, audioUrl };

  const formats = (Array.isArray(parsed.formats) ? parsed.formats : []).filter(isProgressivePlayable);

  // 1. Combined video + audio formats (e.g. non-YT sites or legacy YT format 18)
  const combined = formats.filter((f) => {
    const hasV = f.vcodec && f.vcodec !== 'none' && (!f.vcodec || isPlayableVideoCodec(f.vcodec));
    const hasA = f.acodec && f.acodec !== 'none' && (!f.acodec || isPlayableAudioCodec(f.acodec));
    return hasV && hasA;
  });
  if (combined.length > 0) {
    const preferredCombined = combined.find(f => f.format_id === '18') ||
      combined.find(f => f.ext === 'mp4' && f.height <= 720 && f.height >= 360) ||
      combined.find(f => f.ext === 'mp4') ||
      combined[0];
    return { streamUrl: preferredCombined.url, audioUrl: '' };
  }

  // 2. Separate video and audio streams (modern YouTube DASH streams)
  const videoOnly = formats.filter((f) =>
    f.vcodec && f.vcodec !== 'none' && isPlayableVideoCodec(f.vcodec) && (!f.acodec || f.acodec === 'none')
  );
  if (videoOnly.length > 0) {
    // Prefer 360p or 480p or 720p H.264/avc1 mp4 for smooth, fast preview scrubbing in Chromium
    const preferredVideo =
      videoOnly.find(f => f.ext === 'mp4' && typeof f.vcodec === 'string' && f.vcodec.startsWith('avc1') && f.height === 360) ||
      videoOnly.find(f => f.ext === 'mp4' && typeof f.vcodec === 'string' && f.vcodec.startsWith('avc1') && f.height === 480) ||
      videoOnly.find(f => f.ext === 'mp4' && typeof f.vcodec === 'string' && f.vcodec.startsWith('avc1') && f.height <= 720 && f.height >= 360) ||
      videoOnly.find(f => f.ext === 'mp4' && typeof f.vcodec === 'string' && f.vcodec.startsWith('avc1')) ||
      videoOnly.find(f => typeof f.vcodec === 'string' && (f.vcodec.startsWith('vp9') || f.vcodec.startsWith('vp09')) && f.height <= 720) ||
      videoOnly.find(f => typeof f.vcodec === 'string' && (f.vcodec.startsWith('vp9') || f.vcodec.startsWith('vp09'))) ||
      videoOnly[0];

    if (preferredVideo) {
      streamUrl = preferredVideo.url;
    }
  }

  const audioOnly = formats.filter((f) =>
    (!f.vcodec || f.vcodec === 'none') && f.acodec && f.acodec !== 'none' && isPlayableAudioCodec(f.acodec)
  );
  if (audioOnly.length > 0) {
    const ranked = [...audioOnly].sort((a, b) => scoreAudioFormat(b) - scoreAudioFormat(a));
    if (ranked[0]) {
      audioUrl = ranked[0].url;
    }
  }

  // 3. Direct url on parsed object (fallback when formats yielded no playable video)
  if (!streamUrl && parsed.url && isProgressivePlayable(parsed)) {
    const hasVideo = !parsed.vcodec || parsed.vcodec !== 'none';
    if (hasVideo) {
      streamUrl = parsed.url;
      if (parsed.acodec && parsed.acodec !== 'none') {
        audioUrl = '';
      }
    }
  }

  return { streamUrl, audioUrl };
}

module.exports = { extractStreamUrls, isProgressivePlayable };
