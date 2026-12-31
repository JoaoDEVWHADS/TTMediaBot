import assert from 'node:assert/strict';
import test from 'node:test';

import { buildPlayerHeaders, buildPlayerPayload, fetchManualPlayerInfo, normalizePlayerResponse, sapisidHash } from '../player.mjs';

test('builds a clean IOS context without web fields', () => {
  const payload = buildPlayerPayload('dQw4w9WgXcQ', 'IOS', { signatureTimestamp: 12345 });
  assert.equal(payload.videoId, 'dQw4w9WgXcQ');
  assert.equal(payload.context.client.clientName, 'iOS');
  assert.equal(payload.context.client.deviceModel, 'iPhone10,4');
  assert.equal(payload.playbackContext.contentPlaybackContext.signatureTimestamp, 12345);
  const serialized = JSON.stringify(payload);
  for (const webField of ['browserName', 'screenWidthPoints', 'configInfo', 'rolloutToken', 'deviceExperimentId', 'originalUrl']) {
    assert.ok(!serialized.includes(webField), webField);
  }
  assert.ok(!('visitorData' in payload.context.client));
  assert.ok(!('serviceIntegrityDimensions' in payload));
});

test('includes visitor data and po token only when provided', () => {
  const payload = buildPlayerPayload('dQw4w9WgXcQ', 'VISIONOS', { visitorData: 'vd', poToken: 'pot' });
  assert.equal(payload.context.client.visitorData, 'vd');
  assert.equal(payload.serviceIntegrityDimensions.poToken, 'pot');
});

test('builds device headers with SAPISIDHASH auth from cookies', () => {
  const headers = buildPlayerHeaders('IOS', { cookie: 'SAPISID=abc; PREF=x', visitorData: 'vd' });
  assert.equal(headers['X-Youtube-Client-Name'], '5');
  assert.equal(headers['X-Goog-Visitor-Id'], 'vd');
  assert.match(headers.Authorization, /^SAPISIDHASH \d+_[0-9a-f]{40}$/);
  const anonymous = buildPlayerHeaders('VISIONOS', {});
  assert.ok(!('Cookie' in anonymous));
  assert.ok(!('Authorization' in anonymous));
  assert.equal(sapisidHash('PREF=x'), null);
});

test('normalizes a raw player response into the bridge shape', () => {
  const info = normalizePlayerResponse({
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Song', author: 'Artist', lengthSeconds: '213', isLiveContent: false },
    streamingData: {
      expiresInSeconds: '21540',
      adaptiveFormats: [
        { itag: 251, mimeType: 'audio/webm; codecs="opus"', bitrate: 160000, url: 'https://rr.googlevideo.com/a' },
        { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130000, signatureCipher: 's=x&sp=sig&url=https://rr.googlevideo.com/b' },
        { itag: 137, mimeType: 'video/mp4', bitrate: 2000000 }
      ]
    }
  }, 'dQw4w9WgXcQ');
  assert.equal(info.basic_info.title, 'Song');
  assert.equal(info.basic_info.duration, 213);
  assert.equal(info.playability_status.status, 'OK');
  const audio = info.chooseFormat({ type: 'audio' });
  assert.equal(audio.itag, 251);
  assert.equal(audio.has_audio, true);
  assert.equal(audio.has_video, false);
});

test('manual player request posts the device payload and surfaces refusal bodies', async () => {
  let seen;
  const okFetch = async (url, init) => {
    seen = { url, init };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ playabilityStatus: { status: 'OK' }, videoDetails: {}, streamingData: { adaptiveFormats: [] } })
    };
  };
  await fetchManualPlayerInfo('dQw4w9WgXcQ', 'IOS', { fetchImpl: okFetch });
  assert.match(seen.url, /youtubei\/v1\/player/);
  assert.equal(JSON.parse(seen.init.body).context.client.clientName, 'iOS');

  const refusedFetch = async () => ({
    ok: false,
    status: 400,
    text: async () => '{"error":{"status":"INVALID_ARGUMENT"}}'
  });
  await assert.rejects(
    fetchManualPlayerInfo('dQw4w9WgXcQ', 'IOS', { fetchImpl: refusedFetch }),
    (error) => error.info.includes('INVALID_ARGUMENT')
  );
});

test('builds clean contexts for web and TV clients too', () => {
  const remix = buildPlayerPayload('dQw4w9WgXcQ', 'YTMUSIC', {});
  assert.equal(remix.context.client.clientName, 'WEB_REMIX');
  assert.ok(!('deviceModel' in remix.context.client));
  const mweb = buildPlayerPayload('dQw4w9WgXcQ', 'MWEB', {});
  assert.equal(mweb.context.client.clientFormFactor, 'SMALL_FORM_FACTOR');
  const tv = buildPlayerPayload('dQw4w9WgXcQ', 'TV_EMBEDDED', {});
  assert.equal(tv.context.client.clientScreen, 'EMBED');
  assert.equal(tv.context.thirdParty.embedUrl, 'https://www.youtube.com');
  assert.equal(buildPlayerHeaders('YTMUSIC', {}).Origin, 'https://music.youtube.com');
  assert.equal(buildPlayerHeaders('TV_EMBEDDED', {})['X-Youtube-Client-Name'], '85');
});
