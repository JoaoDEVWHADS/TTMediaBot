import { createHash } from 'node:crypto';

// Manual Innertube player requests for the device clients.
//
// The library builds one web session context and patches a few fields per
// client, so web-only fields (browser name, screen size, experiment ids,
// the account visitor data) ride along on IOS/VISIONOS requests. Some
// accounts/IPs get those refused with HTTP 400 INVALID_ARGUMENT while the
// same request works elsewhere. Building the context from scratch per
// device client keeps every field deliberate.

export const MANUAL_CLIENTS = {
  IOS: {
    clientName: 'iOS',
    clientNameId: '5',
    clientVersion: '20.11.6',
    deviceMake: 'Apple',
    deviceModel: 'iPhone10,4',
    osName: 'iOS',
    osVersion: '16.7.7.20H330',
    platform: 'MOBILE',
    userAgent: 'com.google.ios.youtube/20.11.6 (iPhone10,4; U; CPU iOS 16_7_7 like Mac OS X)'
  },
  VISIONOS: {
    clientName: 'VISIONOS',
    clientNameId: '101',
    clientVersion: '1.02',
    deviceMake: 'Apple',
    deviceModel: 'RealityDevice17,1',
    osName: 'visionOS',
    osVersion: '26.5.23O471',
    platform: 'MOBILE',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
  },
  ANDROID: {
    clientName: 'ANDROID',
    clientNameId: '3',
    clientVersion: '21.03.36',
    deviceMake: 'Samsung',
    deviceModel: 'SM-S908E',
    osName: 'Android',
    osVersion: '16',
    platform: 'MOBILE',
    androidSdkVersion: 36,
    userAgent: 'com.google.android.youtube/21.03.36(Linux; U; Android 16; en_US; SM-S908E Build/TP1A.220624.014) gzip'
  },
  MWEB: {
    clientName: 'MWEB',
    clientNameId: '2',
    clientVersion: '2.20260205.04.01',
    platform: 'MOBILE',
    clientFormFactor: 'SMALL_FORM_FACTOR',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1'
  },
  YTMUSIC: {
    clientName: 'WEB_REMIX',
    clientNameId: '67',
    // Version observed in a real music.youtube.com player request.
    clientVersion: '1.20261213.16.00',
    platform: 'DESKTOP',
    origin: 'https://music.youtube.com',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36'
  },
  // TVHTML5_SIMPLY_EMBEDDED_PLAYER only answers the official embedded
  // player (403 PERMISSION_DENIED for manual requests), so the TV slot
  // uses the real TV client, which answers with a PO token.
  TV: {
    clientName: 'TVHTML5',
    clientNameId: '7',
    clientVersion: '7.20260311.12.00',
    platform: 'TV',
    userAgent: 'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version'
  }
};

export function buildPlayerPayload(videoId, client, { visitorData, signatureTimestamp, poToken } = {}) {
  const profile = MANUAL_CLIENTS[client];
  if (!profile) throw new Error(`Unsupported manual client: ${client}`);
  const payload = {
    videoId,
    racyCheckOk: true,
    contentCheckOk: true,
    context: {
      client: {
        clientName: profile.clientName,
        clientVersion: profile.clientVersion,
        ...(profile.deviceMake ? { deviceMake: profile.deviceMake } : {}),
        ...(profile.deviceModel ? { deviceModel: profile.deviceModel } : {}),
        ...(profile.osName ? { osName: profile.osName } : {}),
        ...(profile.osVersion ? { osVersion: profile.osVersion } : {}),
        platform: profile.platform,
        ...(profile.androidSdkVersion ? { androidSdkVersion: profile.androidSdkVersion } : {}),
        ...(profile.clientFormFactor ? { clientFormFactor: profile.clientFormFactor } : {}),
        ...(profile.clientScreen ? { clientScreen: profile.clientScreen } : {}),
        hl: 'en',
        gl: 'US',
        utcOffsetMinutes: 0,
        ...(visitorData ? { visitorData } : {})
      },
      user: { lockedSafetyMode: false },
      request: { useSsl: true },
      ...(profile.thirdParty ? { thirdParty: profile.thirdParty } : {})
    },
    playbackContext: {
      contentPlaybackContext: {
        vis: 0,
        splay: false,
        lactMilliseconds: '-1',
        ...(signatureTimestamp ? { signatureTimestamp } : {})
      }
    }
  };
  if (poToken) {
    payload.serviceIntegrityDimensions = { poToken };
  }
  return payload;
}

export function sapisidHash(cookieHeader, origin = 'https://www.youtube.com', nowSeconds = Math.floor(Date.now() / 1000)) {
  const match = /(?:^|;\s*)(?:SAPISID|__Secure-3PAPISID)=([^;]+)/.exec(cookieHeader || '');
  if (!match) return null;
  const hash = createHash('sha1').update(`${nowSeconds} ${match[1]} ${origin}`).digest('hex');
  return `SAPISIDHASH ${nowSeconds}_${hash}`;
}

export function buildPlayerHeaders(client, { cookie, visitorData } = {}) {
  const profile = MANUAL_CLIENTS[client];
  if (!profile) throw new Error(`Unsupported manual client: ${client}`);
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': profile.userAgent,
    'X-Youtube-Client-Name': profile.clientNameId,
    'X-Youtube-Client-Version': profile.clientVersion,
    Origin: profile.origin || 'https://www.youtube.com'
  };
  if (visitorData) headers['X-Goog-Visitor-Id'] = visitorData;
  if (cookie) {
    headers.Cookie = cookie;
    const auth = sapisidHash(cookie, profile.origin || 'https://www.youtube.com');
    if (auth) {
      headers.Authorization = auth;
      headers['X-Goog-Authuser'] = '0';
    }
  }
  return headers;
}

function normalizeFormat(raw) {
  const mimeType = raw.mimeType || '';
  return {
    itag: raw.itag,
    mime_type: mimeType,
    bitrate: raw.bitrate || raw.averageBitrate || 0,
    average_bitrate: raw.averageBitrate,
    content_length: raw.contentLength ? Number(raw.contentLength) : undefined,
    quality: raw.quality,
    quality_label: raw.qualityLabel,
    audio_quality: raw.audioQuality,
    audio_sample_rate: raw.audioSampleRate ? Number(raw.audioSampleRate) : undefined,
    audio_channels: raw.audioChannels,
    url: raw.url,
    signature_cipher: raw.signatureCipher,
    cipher: raw.cipher,
    has_audio: mimeType.startsWith('audio/') || Boolean(raw.audioQuality),
    has_video: mimeType.startsWith('video/'),
    async decipher(player) {
      if (this.url && !this.signature_cipher && !this.cipher) {
        // Still run it through the player when available so the nsig
        // parameter gets transformed; direct URLs may carry one.
        return player ? player.decipher(this.url, undefined, undefined, undefined) : this.url;
      }
      if (!player) return '';
      return player.decipher(this.url, this.signature_cipher, this.cipher, undefined);
    }
  };
}

// Shape the raw player response like the library's VideoInfo so the rest of
// the bridge (format picking, live detection, payloads) works unchanged.
export function normalizePlayerResponse(raw, videoId) {
  const details = raw?.videoDetails || {};
  const streaming = raw?.streamingData;
  const adaptive = (streaming?.adaptiveFormats || []).map(normalizeFormat);
  const progressive = (streaming?.formats || []).map(normalizeFormat);
  return {
    basic_info: {
      id: details.videoId || videoId,
      title: details.title || '',
      author: details.author || '',
      duration: details.lengthSeconds ? Number(details.lengthSeconds) : 0,
      is_live: Boolean(details.isLive),
      is_live_content: Boolean(details.isLiveContent)
    },
    playability_status: raw?.playabilityStatus
      ? { status: raw.playabilityStatus.status, reason: raw.playabilityStatus.reason || '' }
      : { status: 'UNKNOWN', reason: '' },
    streaming_data: streaming
      ? {
          adaptive_formats: adaptive,
          formats: progressive,
          hls_manifest_url: streaming.hlsManifestUrl,
          dash_manifest_url: streaming.dashManifestUrl,
          expires_in_seconds: streaming.expiresInSeconds
        }
      : null,
    chooseFormat(formatOptions = {}) {
      const pool = [...adaptive, ...progressive].filter((format) => format.url || format.signature_cipher || format.cipher);
      const typed = pool.filter((format) => {
        if (formatOptions.type === 'audio') return format.has_audio && !format.has_video;
        if (formatOptions.type === 'video') return format.has_video;
        return true;
      });
      const candidates = typed.length ? typed : pool;
      return candidates.slice().sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] || null;
    }
  };
}

export async function fetchManualPlayerInfo(videoId, client, {
  cookie,
  visitorData,
  signatureTimestamp,
  poToken,
  fetchImpl = fetch
} = {}) {
  const response = await fetchImpl('https://www.youtube.com/youtubei/v1/player?prettyPrint=false&alt=json', {
    method: 'POST',
    headers: buildPlayerHeaders(client, { cookie, visitorData }),
    body: JSON.stringify(buildPlayerPayload(videoId, client, { visitorData, signatureTimestamp, poToken })),
    signal: AbortSignal.timeout(15000)
  });
  const text = await response.text();
  if (!response.ok) {
    const error = new Error(`Request to https://www.youtube.com/youtubei/v1/player?prettyPrint=false&alt=json failed with status code ${response.status}`);
    error.info = text;
    throw error;
  }
  return normalizePlayerResponse(JSON.parse(text), videoId);
}
