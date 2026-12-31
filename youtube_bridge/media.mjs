const STREAM_CACHE_FALLBACK_TTL_MS = 5 * 60 * 1000;
const STREAM_CACHE_MAX_TTL_MS = 60 * 60 * 1000;
const STREAM_EXPIRY_SAFETY_MS = 2 * 60 * 1000;

function text(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value.text === 'string') return value.text;
  if (typeof value.toString === 'function') return value.toString();
  return '';
}

export function normalizeSearchKey(mode, query) {
  const normalized = String(query || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  return `${mode}:${normalized}`;
}

export function musicItemPayload(item) {
  const id = item?.id || item?.video_id || item?.videoId || '';
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  const artists = Array.isArray(item.artists)
    ? item.artists
      .map((artist) => ({ name: text(artist?.name) }))
      .filter((artist) => artist.name)
    : [];
  const uploader = artists.map((artist) => artist.name).join(', ') || text(item.author);

  return {
    id,
    videoId: id,
    title: text(item.title),
    uploader,
    artists,
    duration: Number(item?.duration?.seconds || item?.duration_seconds || 0),
    webpage_url: `https://www.youtube.com/watch?v=${id}`
  };
}

export function streamCacheTtlMs(streamUrl, nowMs = Date.now()) {
  try {
    const expiresAtSeconds = Number(new URL(streamUrl).searchParams.get('expire'));
    if (!Number.isFinite(expiresAtSeconds) || expiresAtSeconds <= 0) {
      return STREAM_CACHE_FALLBACK_TTL_MS;
    }
    const safeTtl = expiresAtSeconds * 1000 - nowMs - STREAM_EXPIRY_SAFETY_MS;
    return Math.max(0, Math.min(safeTtl, STREAM_CACHE_MAX_TTL_MS));
  } catch {
    return STREAM_CACHE_FALLBACK_TTL_MS;
  }
}

export function formatHasPlayableUrl(format) {
  return Boolean(format?.url || format?.signature_cipher || format?.cipher);
}

// SABR-only responses list formats without any direct URL or cipher. When the
// library pick lands on one of those, scan the adaptive formats for the best
// one that still carries a playable URL.
export function pickPlayableFormat(formats, formatOptions = {}) {
  const candidates = (formats || []).filter(formatHasPlayableUrl);
  const typed = candidates.filter((format) => {
    if (formatOptions.type === 'audio') return format.has_audio && !format.has_video;
    if (formatOptions.type === 'video') return format.has_video;
    return true;
  });
  const pool = typed.length ? typed : candidates;
  const container = formatOptions.format && formatOptions.format !== 'any'
    ? pool.filter((format) => String(format.mime_type || '').includes(formatOptions.format))
    : pool;
  const ranked = (container.length ? container : pool)
    .slice()
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  return ranked[0] || null;
}
