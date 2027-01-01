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

// Pick the audio-only rendition from an HLS master playlist. YouTube live
// masters list muxed audio+video variants plus an audio-only one (itag 140);
// handing mpv the master makes it probe every variant, while the audio
// playlist alone loads straight away. Returns an absolute URL or null.
export function pickHlsAudioVariant(manifestText, manifestUrl) {
  const lines = String(manifestText || '').split(/\r?\n/);
  let best = null;
  let lightestMuxed = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/.test(line)) {
      const uri = /URI="([^"]+)"/.exec(line)?.[1];
      if (uri) return new URL(uri, manifestUrl).toString();
    }
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const codecs = /CODECS="([^"]*)"/.exec(line)?.[1] || '';
      const bandwidth = Number(/BANDWIDTH=(\d+)/.exec(line)?.[1] || 0);
      const uri = lines.slice(i + 1).find((next) => next.trim() && !next.startsWith('#'))?.trim();
      if (!uri) continue;
      const audioOnly = /(^|,)\s*mp4a/.test(codecs) && !/(avc|vp0?9|av01|hev|hvc)/.test(codecs);
      if (audioOnly && (!best || bandwidth > best.bandwidth)) {
        best = { uri, bandwidth };
      }
      // Many live radios only offer muxed variants; remember the lightest
      // one so the player still gets a single rendition playlist.
      if (!audioOnly && /mp4a/.test(codecs) && (!lightestMuxed || bandwidth < lightestMuxed.bandwidth)) {
        lightestMuxed = { uri, bandwidth };
      }
    }
  }
  const chosen = best || lightestMuxed;
  return chosen ? new URL(chosen.uri, manifestUrl).toString() : null;
}

// Decipher the nsig in a live HLS variant URL. Unlike format URLs, which
// carry it as an ?n= query parameter, HLS variant URLs carry it in the path
// as /n/<value>/, and YouTube.js Player.decipher only transforms the query
// parameter: handed the variant URL as-is it finds no n and returns the URL
// unchanged, so the media host refuses every HLS segment with HTTP 403 and
// the player skips them forever in silence. Extract the path segment,
// decipher it through a dummy ?n= URL, and write the result back in place.
export async function decipherHlsManifestUrl(manifestUrl, decipher) {
  const match = /\/n\/([^/]+)\//.exec(manifestUrl);
  if (!match) {
    return decipher(manifestUrl);
  }
  const deciphered = await decipher(`https://example.com/?n=${encodeURIComponent(match[1])}`);
  const decN = new URL(deciphered).searchParams.get('n');
  if (decN && decN !== match[1]) {
    return manifestUrl.replace(`/n/${match[1]}/`, () => `/n/${decN}/`);
  }
  return manifestUrl;
}

// Total size from a Content-Range header: "bytes 0-1023/123456" on a 206,
// or "bytes */123456" on a 416. Returns 0 when there is no usable total.
export function parseContentRangeTotal(header) {
  const match = /\/(\d+)\s*$/.exec(String(header || '').trim());
  return match ? Number(match[1]) : 0;
}
