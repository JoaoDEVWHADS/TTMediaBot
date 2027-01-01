import assert from 'node:assert/strict';
import test from 'node:test';

import { chunkRanges, decipherHlsManifestUrl, isGoogleVideoUrl, parseByteRange, parseContentRangeTotal, pickHlsAudioVariant } from '../stream.mjs';

test('parses bounded, open-ended and suffix ranges', () => {
  assert.deepEqual(parseByteRange('bytes=0-1023', 5000), { start: 0, end: 1023 });
  assert.deepEqual(parseByteRange('bytes=100-', 5000), { start: 100, end: 4999 });
  assert.deepEqual(parseByteRange('bytes=-500', 5000), { start: 4500, end: 4999 });
  assert.deepEqual(parseByteRange('bytes=0-99999', 5000), { start: 0, end: 4999 });
});

test('rejects unusable ranges', () => {
  assert.equal(parseByteRange(null, 5000), null);
  assert.equal(parseByteRange('bytes=-', 5000), null);
  assert.equal(parseByteRange('bytes=6000-7000', 5000), null);
  assert.equal(parseByteRange('items=0-10', 5000), null);
  assert.equal(parseByteRange('bytes=0-10', 0), null);
});

test('splits a span into bounded chunks', () => {
  assert.deepEqual(chunkRanges(0, 2500, 1024), [
    { start: 0, end: 1023 },
    { start: 1024, end: 2047 },
    { start: 2048, end: 2500 }
  ]);
  assert.deepEqual(chunkRanges(10, 10, 1024), [{ start: 10, end: 10 }]);
});

test('only accepts googlevideo stream URLs', () => {
  assert.equal(isGoogleVideoUrl('https://rr1---sn.googlevideo.com/videoplayback?x=1'), true);
  assert.equal(isGoogleVideoUrl('https://example.com/videoplayback'), false);
  assert.equal(isGoogleVideoUrl('http://rr1.googlevideo.com/videoplayback'), false);
  assert.equal(isGoogleVideoUrl('not a url'), false);
});

test('pickHlsAudioVariant selects the audio-only rendition', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="avc1.4d401f,mp4a.40.2",RESOLUTION=640x360',
    'https://manifest.googlevideo.com/api/manifest/hls_variant/itag/93/playlist/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"',
    'https://manifest.googlevideo.com/api/manifest/hls_variant/itag/140/playlist/index.m3u8'
  ].join('\n');
  assert.equal(
    pickHlsAudioVariant(master, 'https://manifest.googlevideo.com/master.m3u8'),
    'https://manifest.googlevideo.com/api/manifest/hls_variant/itag/140/playlist/index.m3u8'
  );
  assert.equal(pickHlsAudioVariant('#EXTM3U\n', 'https://x.test/m.m3u8'), null);
});

test('decipherHlsManifestUrl deciphers the /n/ path segment of a live variant', async () => {
  const variant = 'https://manifest.googlevideo.com/api/manifest/hls_variant/n/RK5x1wTy6uSXBUho/itag/140/playlist/index.m3u8';
  const seen = [];
  // Mimic YouTube.js Player.decipher: only an ?n= query parameter is
  // transformed; a path segment is returned untouched.
  const decipher = async (url) => {
    seen.push(url);
    const parsed = new URL(url);
    const n = parsed.searchParams.get('n');
    if (n) parsed.searchParams.set('n', `dec-${n}`);
    return parsed.toString();
  };
  assert.equal(
    await decipherHlsManifestUrl(variant, decipher),
    'https://manifest.googlevideo.com/api/manifest/hls_variant/n/dec-RK5x1wTy6uSXBUho/itag/140/playlist/index.m3u8'
  );
  assert.deepEqual(seen, ['https://example.com/?n=RK5x1wTy6uSXBUho']);
});

test('decipherHlsManifestUrl falls back to plain decipher without an /n/ segment', async () => {
  const url = 'https://manifest.googlevideo.com/api/manifest/hls_variant/itag/140/playlist/index.m3u8?n=abc';
  assert.equal(
    await decipherHlsManifestUrl(url, async (value) => value.replace('n=abc', 'n=xyz')),
    'https://manifest.googlevideo.com/api/manifest/hls_variant/itag/140/playlist/index.m3u8?n=xyz'
  );
});

test('decipherHlsManifestUrl keeps the URL when deciphering changes nothing', async () => {
  const variant = 'https://manifest.googlevideo.com/api/manifest/hls_variant/n/abc/playlist/index.m3u8';
  assert.equal(await decipherHlsManifestUrl(variant, async (url) => url), variant);
});

test('parseContentRangeTotal reads the total from 206 and 416 headers', () => {
  assert.equal(parseContentRangeTotal('bytes 0-1023/123456'), 123456);
  assert.equal(parseContentRangeTotal('bytes */7890'), 7890);
  assert.equal(parseContentRangeTotal('bytes 0-1023/*'), 0);
  assert.equal(parseContentRangeTotal(null), 0);
  assert.equal(parseContentRangeTotal(''), 0);
});
