// Helpers for the range-chunked stream proxy.
//
// googlevideo refuses (HTTP 403) requests that are not a bounded Range:
// a plain GET, or an open-ended "Range: bytes=0-", gets rejected, while a
// bounded "Range: bytes=0-1048575" is served. Players such as mpv open
// remote files with an open-ended range, so the bridge fetches the media
// itself in bounded chunks and re-serves it as a normal HTTP resource.

export const STREAM_CHUNK_BYTES = 1024 * 1024;

// Parse an HTTP Range header against a known total size.
// Returns { start, end } inclusive, or null when there is no usable range.
export function parseByteRange(header, total) {
  if (!header || !Number.isFinite(total) || total <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return null;
  const [, first, last] = match;
  if (first === '' && last === '') return null;
  let start;
  let end;
  if (first === '') {
    // Suffix range: the last N bytes.
    const suffix = Number(last);
    if (!suffix) return null;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(first);
    end = last === '' ? total - 1 : Math.min(Number(last), total - 1);
  }
  if (start > end || start >= total) return null;
  return { start, end };
}

// Split [start, end] into bounded upstream requests of at most chunkBytes.
export function chunkRanges(start, end, chunkBytes = STREAM_CHUNK_BYTES) {
  const ranges = [];
  for (let pos = start; pos <= end; pos += chunkBytes) {
    ranges.push({ start: pos, end: Math.min(pos + chunkBytes - 1, end) });
  }
  return ranges;
}

export function isGoogleVideoUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      (url.hostname === 'googlevideo.com' || url.hostname.endsWith('.googlevideo.com'));
  } catch {
    return false;
  }
}
