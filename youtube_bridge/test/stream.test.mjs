import assert from 'node:assert/strict';
import test from 'node:test';

import { chunkRanges, isGoogleVideoUrl, parseByteRange } from '../stream.mjs';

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
