import http from 'node:http';
import fs from 'node:fs/promises';
import { statSync } from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import { ClientType, Innertube, UniversalCache, Platform } from 'youtubei.js';
import { ExpiringLruCache } from './cache.mjs';
import { formatHasPlayableUrl, musicItemPayload, normalizeSearchKey, pickPlayableFormat, streamCacheTtlMs } from './media.mjs';
import { chunkRanges, decipherHlsManifestUrl, isGoogleVideoUrl, parseByteRange, parseContentRangeTotal, pickHlsAudioVariant } from './stream.mjs';
import { cookieDiagnostics, truncateBody } from './diag.mjs';
import { teeConsoleToFile } from './logfile.mjs';
import { MANUAL_CLIENTS, fetchManualPlayerInfo } from './player.mjs';

// Also persist bridge logs to a file (mounted from TTMediaBot/logs on the
// host) so they survive container recreation and can be sent with bot logs.
if (process.env.YOUTUBE_BRIDGE_LOG_FILE) {
  try {
    teeConsoleToFile(process.env.YOUTUBE_BRIDGE_LOG_FILE);
  } catch (error) {
    console.warn(`[youtube-bridge] Could not open log file: ${error.message}`);
  }
}

const HOST = process.env.YOUTUBE_BRIDGE_HOST || '127.0.0.1';
const PORT = Number(process.env.YOUTUBE_BRIDGE_PORT || 4417);
const POT_URL = process.env.POT_PROVIDER_URL || 'http://127.0.0.1:4416/get_pot';
const BOTS_ROOT = path.resolve(process.env.TTMEDIABOT_BOTS_ROOT || '/bots');
const USER_AGENT = process.env.YOUTUBE_BRIDGE_USER_AGENT ||
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1';

// A stream URL is issued for the client that resolved it, and the media host
// may refuse it when the downloader presents a different identity. Hand the
// player the resolving client's own User-Agent (matching YouTube.js).
const CLIENT_USER_AGENTS = {
  IOS: 'com.google.ios.youtube/20.11.6 (iPhone10,4; U; CPU iOS 16_7_7 like Mac OS X)',
  VISIONOS: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
};

function clientUserAgent(client) {
  return CLIENT_USER_AGENTS[client] || USER_AGENT;
}

// The player cannot open googlevideo URLs directly anymore (open-ended
// range requests get HTTP 403), so hand it the bridge's own /stream proxy,
// which fetches the media in bounded ranges. The proxy address is the one
// the bot already uses to reach the bridge.
const STREAM_BASE_URL = (process.env.YOUTUBE_BRIDGE_PUBLIC_URL || `http://127.0.0.1:${PORT}`).replace(/\/$/, '');

function streamProxyUrl(format, client) {
  const params = new URLSearchParams({
    u: Buffer.from(format.url, 'utf8').toString('base64url'),
    client,
    len: String(format.content_length || ''),
    mime: String(format.mime_type || '').split(';')[0]
  });
  return `${STREAM_BASE_URL}/stream?${params}`;
}

// YouTube.js 18 requires an evaluator to decipher player signatures/nsig.
Platform.shim.eval = async (data) => new Function(data.output)();

const SESSION_CACHE_MAX_ENTRIES = 64;
const sessionCache = new Map();
let searchSessionPromise = null;
const RESOLVE_CACHE_MAX_ENTRIES = 1024;
const resolveCache = new ExpiringLruCache({ maxEntries: RESOLVE_CACHE_MAX_ENTRIES });
const pendingResolutions = new Map();
const SEARCH_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const searchCache = new ExpiringLruCache({ maxEntries: 2048 });
const RECOMMENDATION_CACHE_TTL_MS = 30 * 60 * 1000;
const recommendationCache = new ExpiringLruCache({ maxEntries: 512 });

const DISK_CACHE_FILE = path.resolve(process.env.BRIDGE_CACHE_FILE || path.join(path.dirname(new URL(import.meta.url).pathname), 'bridge_cache.json'));

async function loadDiskCache() {
  try {
    const raw = await fs.readFile(DISK_CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed.search) searchCache.load(parsed.search);
    if (parsed.resolve) resolveCache.load(parsed.resolve);
    console.log(`[youtube-bridge] Loaded persistent disk cache (search: ${searchCache.size}, resolve: ${resolveCache.size})`);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.warn('[youtube-bridge] Could not load disk cache:', err.message);
    }
  }
}

let saveTimer = null;
function scheduleSaveDiskCache() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    try {
      const data = {
        search: searchCache.dump(),
        resolve: resolveCache.dump()
      };
      await fs.writeFile(DISK_CACHE_FILE, JSON.stringify(data), 'utf8');
    } catch (err) {
      console.warn('[youtube-bridge] Could not save disk cache:', err.message);
    }
  }, 2000);
}

function json(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': data.length
  });
  res.end(data);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function getBotCookieFile(botId) {
  if (typeof botId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(botId)) {
    throw new Error('Invalid or missing bot_id');
  }
  return path.join(BOTS_ROOT, botId, 'cookies.txt');
}

function cookieFileKey(cookieFile) {
  if (!cookieFile) return 'anonymous';
  try {
    const stat = statSync(cookieFile);
    return `${cookieFile}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return `${cookieFile}:missing`;
  }
}

async function netscapeCookiesToHeader(cookieFile) {
  if (!cookieFile) return '';
  let text;
  try {
    text = await fs.readFile(cookieFile, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }

  const cookies = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#HttpOnly_')) line = line.slice('#HttpOnly_'.length);
    else if (line.startsWith('#')) continue;

    const parts = line.split('\t');
    if (parts.length < 7) continue;
    const domain = parts[0].toLowerCase().replace(/^\./, '');
    if (domain !== 'youtube.com' && !domain.endsWith('.youtube.com')) continue;
    const name = parts[5];
    const value = parts.slice(6).join('\t');
    if (name) cookies.set(name, value);
  }
  return Array.from(cookies, ([name, value]) => `${name}=${value}`).join('; ');
}

function pageConfigValue(page, key) {
  const match = page.match(new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`));
  if (!match) return undefined;
  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return match[1];
  }
}

async function getWebSessionData(cookie) {
  if (!cookie) return {};
  const response = await fetch('https://m.youtube.com/', {
    headers: {
      'Cookie': cookie,
      'User-Agent': USER_AGENT,
      'Accept-Language': 'en-US,en;q=0.9'
    }
  });
  if (!response.ok) {
    throw new Error(`YouTube session page returned HTTP ${response.status}`);
  }
  const page = await response.text();
  return {
    dataSyncId: pageConfigValue(page, 'DATASYNC_ID'),
    visitorData: pageConfigValue(page, 'VISITOR_DATA')
  };
}

async function getSession(cookieFile) {
  const key = cookieFileKey(cookieFile);
  const cached = sessionCache.get(key);
  if (cached) {
    sessionCache.delete(key);
    sessionCache.set(key, cached);
    return cached;
  }

  for (const cachedKey of sessionCache.keys()) {
    if (cachedKey.startsWith(`${cookieFile}:`)) sessionCache.delete(cachedKey);
  }

  const contextPromise = (async () => {
    const cookie = await netscapeCookiesToHeader(cookieFile);
    const diag = cookieDiagnostics(cookie);
    const webSession = await getWebSessionData(cookie);
    // Names and sizes only, never values: enough to tell an oversized or
    // incomplete cookies file apart from an IP-level bot wall.
    console.log(`[youtube-bridge-diag] session cookie_bytes=${diag.cookieBytes} cookie_count=${diag.cookieCount} cookie_names=${diag.cookieNames.join(',') || 'none'} sapisid=${diag.hasSapisid} visitor_data=${Boolean(webSession.visitorData)} datasync_id=${Boolean(webSession.dataSyncId)}`);
    const session = await Innertube.create({
      cookie: cookie || undefined,
      user_agent: USER_AGENT,
      client_type: ClientType.MWEB,
      visitor_data: webSession.visitorData,
      cache: new UniversalCache(true),
      enable_session_cache: true,
      generate_session_locally: true,
      retrieve_player: true
    });
    return { session, cookie, visitorData: webSession.visitorData };
  })().catch((error) => {
    sessionCache.delete(key);
    throw error;
  });

  sessionCache.set(key, contextPromise);
  while (sessionCache.size > SESSION_CACHE_MAX_ENTRIES) {
    sessionCache.delete(sessionCache.keys().next().value);
  }
  return contextPromise;
}

async function getSearchSession() {
  if (!searchSessionPromise) {
    searchSessionPromise = Innertube.create({
      client_type: ClientType.WEB,
      cache: new UniversalCache(true),
      enable_session_cache: true,
      generate_session_locally: true,
      retrieve_player: false,
      fail_fast: true
    }).catch((error) => {
      searchSessionPromise = null;
      throw error;
    });
  }
  return searchSessionPromise;
}

async function getPoToken(contentBinding) {
  try {
    const response = await fetch(POT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content_binding: contentBinding })
    });
    if (!response.ok) {
      const body = await response.text();
      console.warn(`[youtube-bridge] POT provider HTTP ${response.status}: ${body.slice(0, 300)}`);
      return undefined;
    }
    const data = await response.json();
    return data.poToken || data.po_token || undefined;
  } catch (error) {
    console.warn(`[youtube-bridge] POT provider unavailable: ${error.message}`);
    return undefined;
  }
}

function extractVideoId(input) {
  if (!input) return null;
  if (/^[A-Za-z0-9_-]{11}$/.test(input)) return input;
  try {
    const url = new URL(input);
    if (url.hostname === 'youtu.be') return url.pathname.split('/').filter(Boolean)[0] || null;
    if (url.searchParams.get('v')) return url.searchParams.get('v');
    const shorts = url.pathname.match(/^\/shorts\/([^/?]+)/);
    if (shorts) return shorts[1];
  } catch {}
  return null;
}

async function extractPlaylistId(input, session) {
  if (!input) return null;
  if (/^[A-Za-z0-9_-]{18,50}$/.test(input)) {
    if (input.startsWith('UC') && input.length === 24) {
      return 'UU' + input.slice(2);
    }
    return input;
  }
  try {
    const url = new URL(input);
    const listParam = url.searchParams.get('list');
    if (listParam) return listParam;

    const channelMatch = url.pathname.match(/\/channel\/(UC[A-Za-z0-9_-]{22})/);
    if (channelMatch) {
      return 'UU' + channelMatch[1].slice(2);
    }

    if (session && (url.pathname.includes('@') || url.pathname.includes('/c/') || url.pathname.includes('/user/') || url.pathname.includes('/channel/'))) {
      try {
        const res = await session.resolveURL(input);
        const browseId = res?.payload?.browseId || res?.endpoint?.payload?.browseId;
        if (browseId && browseId.startsWith('UC')) {
          return 'UU' + browseId.slice(2);
        } else if (browseId) {
          return browseId;
        }
      } catch (e) {
        console.warn(`[youtube-bridge] resolveURL failed for ${input}: ${e.message}`);
      }
    }
  } catch {}
  return null;
}

function textValue(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value.toString === 'function') return value.toString();
  return '';
}

function ownerName(info) {
  const basic = info?.basic_info || {};
  return textValue(basic.author) || textValue(basic.channel?.name) || '';
}

function infoPayload(info, videoId) {
  const basic = info?.basic_info || {};
  return {
    id: basic.id || videoId,
    videoId: basic.id || videoId,
    title: basic.title || '',
    uploader: ownerName(info),
    duration: basic.duration || 0,
    is_live: Boolean(basic.is_live || basic.is_live_content),
    webpage_url: `https://www.youtube.com/watch?v=${basic.id || videoId}`,
    http_headers: { 'User-Agent': USER_AGENT }
  };
}

function formatPayload(format) {
  return {
    url: format.url,
    itag: format.itag,
    mime_type: format.mime_type,
    bitrate: format.bitrate,
    average_bitrate: format.average_bitrate,
    content_length: format.content_length,
    quality: format.quality,
    quality_label: format.quality_label,
    audio_quality: format.audio_quality,
    audio_sample_rate: format.audio_sample_rate,
    audio_channels: format.audio_channels,
    has_audio: format.has_audio,
    has_video: format.has_video
  };
}

async function getPlayableInfo(context, videoId, client, poToken) {
  const { session } = context;
  // Every client resolves through a manual player request with a clean
  // per-client context. The library patches a web session context instead,
  // and some accounts/IPs get that refused with HTTP 400 INVALID_ARGUMENT.
  const signatureTimestamp = session.session.player?.signature_timestamp;
  const attempts = [{ cookie: context.cookie, visitorData: context.visitorData }];
  if (context.cookie && context.visitorData) {
    // A web session's visitor data can be the invalid argument on device
    // clients; the account cookie alone still proves the login.
    attempts.push({ cookie: context.cookie });
  }
  if (context.cookie || context.visitorData) attempts.push({});
  let lastError;
  for (const [index, attempt] of attempts.entries()) {
    try {
      return await fetchManualPlayerInfo(videoId, client, {
        ...attempt,
        signatureTimestamp,
        poToken
      });
    } catch (error) {
      lastError = error;
      if (index + 1 < attempts.length) {
        const body = error.info ? ` body=${String(error.info).replace(/\s+/g, ' ').slice(0, 300)}` : '';
        console.warn(`[youtube-bridge] ${videoId} client=${client} manual attempt ${index + 1}/${attempts.length} failed (${error.message})${body}; retrying with less session data`);
      }
    }
  }
  throw lastError;
}

function playabilityDescription(info) {
  const status = info?.playability_status?.status || 'UNKNOWN';
  const reason = info?.playability_status?.reason || '';
  return reason ? `${status}: ${reason}` : status;
}

// A deciphered URL can still be refused by the media host (expired, wrong
// client binding, missing token). Probe the first bytes so a dead URL fails
// this client and the next one gets a chance, instead of reaching the player.
// Signed-out adaptive URLs also pass the first probe and then refuse every
// chunk past ~1 MiB, which the player reads as the end of the track, so a
// second probe past that cap is part of validation for longer files.
// Returns the file's total size when the probes reveal it. Some formats
// (the muxed itag 18 fallback) arrive without content_length, and the
// stream proxy needs the real total: with len empty it cannot honor the
// player's seek ranges, so mpv never reaches the MP4 moov atom at the end
// of the file and loops on Seek failed in silence.
async function validateStreamUrl(url, userAgent, contentLength) {
  const capProbeStart = 1536 * 1024;
  const probe = async (range) => {
    const response = await fetch(url, {
      headers: { Range: range, 'User-Agent': userAgent },
      signal: AbortSignal.timeout(10000)
    });
    await response.body?.cancel().catch(() => {});
    return response;
  };

  const first = await probe('bytes=0-1023');
  if (!first.ok && first.status !== 206) {
    throw new Error(`stream URL probe bytes=0-1023 returned HTTP ${first.status}`);
  }
  const total = parseContentRangeTotal(first.headers.get('content-range')) ||
    Number(contentLength) || 0;

  // Only probe past the signed-out cap when the file is actually longer
  // than the probe point; a shorter file would answer 416 and be rejected
  // for being short, not for being capped.
  if (!total || total > capProbeStart + 1024) {
    const range = `bytes=${capProbeStart}-${capProbeStart + 1023}`;
    const response = await probe(range);
    if (response.status === 416) {
      // Range past the end of a short file whose size the first probe did
      // not reveal; the 416 carries the real total.
      const shortTotal = parseContentRangeTotal(response.headers.get('content-range'));
      if (shortTotal > 0 && shortTotal <= capProbeStart) return shortTotal;
    }
    if (!response.ok && response.status !== 206) {
      throw new Error(`stream URL probe ${range} returned HTTP ${response.status}`);
    }
    return parseContentRangeTotal(response.headers.get('content-range')) || total;
  }
  return total;
}

async function resolveFormat(context, videoId, requestedClient, formatOptions) {
  // Device clients still hand out direct stream URLs, while the web clients
  // increasingly answer with SABR-only formats that carry no playable URL.
  // IOS goes first: VISIONOS currently answers LOGIN_REQUIRED (bot wall)
  // before IOS resolves, so it only adds a failed round-trip up front.
  const clients = requestedClient === 'YTMUSIC'
    ? ['IOS', 'VISIONOS', 'ANDROID', 'YTMUSIC', 'MWEB', 'TV']
    : ['IOS', 'VISIONOS', 'ANDROID', 'MWEB', 'TV'];
  const clientsWithoutPoToken = new Set(['VISIONOS', 'IOS', 'ANDROID']);
  const failures = [];
  const { session } = context;

  for (const client of clients) {
    const clientStartedAt = performance.now();
    try {
      const poStartedAt = performance.now();
      const poToken = clientsWithoutPoToken.has(client)
        ? undefined
        : await getPoToken(videoId);
      console.log(`[youtube-bridge-timing] video=${videoId} client=${client} stage=po-token elapsed_ms=${Math.round(performance.now() - poStartedAt)} available=${Boolean(poToken)}`);

      const playerStartedAt = performance.now();
      const info = await getPlayableInfo(context, videoId, client, poToken);
      console.log(`[youtube-bridge-timing] video=${videoId} client=${client} stage=player elapsed_ms=${Math.round(performance.now() - playerStartedAt)} status=${info?.playability_status?.status || 'UNKNOWN'}`);
      if (!info?.streaming_data) {
        throw new Error(`no streaming data (${playabilityDescription(info)})`);
      }

      const formatStartedAt = performance.now();
      let format = info.chooseFormat(formatOptions);
      if (!formatHasPlayableUrl(format)) {
        format = pickPlayableFormat(info.streaming_data.adaptive_formats, formatOptions);
      }
      if (!format) {
        throw new Error('only SABR formats returned (no direct stream URL)');
      }
      console.log(`[youtube-bridge-timing] video=${videoId} client=${client} stage=choose-format elapsed_ms=${Math.round(performance.now() - formatStartedAt)} itag=${format.itag}`);
      if (!session.session.player) {
        throw new Error('YouTube player is unavailable');
      }

      session.session.player.po_token = poToken;
      const decipherStartedAt = performance.now();
      format.url = await format.decipher(session.session.player);
      console.log(`[youtube-bridge-timing] video=${videoId} client=${client} stage=decipher elapsed_ms=${Math.round(performance.now() - decipherStartedAt)}`);

      if (!format.url) {
        throw new Error('decipher returned an empty stream URL');
      }
      const isLive = Boolean(info.basic_info?.is_live);
      if (isLive && !info.streaming_data?.hls_manifest_url) {
        // Without the HLS manifest this client only offers a few-second
        // segment; fail it so the next client can provide the manifest.
        throw new Error('live stream without HLS manifest');
      }
      if (!isLive) {
        try {
          const probedLength = await validateStreamUrl(format.url, clientUserAgent(client), format.content_length);
          if (probedLength > 0 && !format.content_length) format.content_length = probedLength;
        } catch (probeError) {
          // Adaptive audio can be capped at ~1 MiB for signed-out
          // sessions while the muxed progressive format (itag 18) is
          // served whole; fall back to it before failing the client.
          const muxed = (info.streaming_data.formats || [])
            .filter((candidate) => candidate.itag !== format.itag && formatHasPlayableUrl(candidate))
            .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
          if (!muxed) throw probeError;
          console.warn(`[youtube-bridge] ${videoId} client=${client} itag=${format.itag} failed probe (${probeError.message}); falling back to muxed itag=${muxed.itag}`);
          muxed.url = await muxed.decipher(session.session.player);
          const muxedLength = await validateStreamUrl(muxed.url, clientUserAgent(client), muxed.content_length);
          if (muxedLength > 0 && !muxed.content_length) muxed.content_length = muxedLength;
          format = muxed;
        }
      }

      console.log(`[youtube-bridge] resolved ${videoId} with client=${client} itag=${format.itag} live=${isLive} hls=${Boolean(info.streaming_data?.hls_manifest_url)} elapsed_ms=${Math.round(performance.now() - clientStartedAt)}`);
      return { info, format, client };
    } catch (error) {
      const message = error?.message || String(error);
      // InnertubeError carries the player response body in error.info; that
      // body holds the actual refusal reason behind a bare HTTP status.
      const body = truncateBody(error?.info);
      failures.push(body ? `${client}: ${message} body=${body}` : `${client}: ${message}`);
      console.warn(`[youtube-bridge] ${videoId} client=${client} failed: ${message}${body ? ` body=${body}` : ''}`);
    }
  }

  throw new Error(`Unable to resolve stream for ${videoId}; ${failures.join(' | ')}`);
}

async function resolveTrack(body) {
  const startedAt = performance.now();
  const videoId = body.video_id || extractVideoId(body.url);
  if (!videoId) throw new Error('Invalid YouTube URL or video ID');
  const requestedClient = body.client === 'YTMUSIC' ? 'YTMUSIC' : 'MWEB';
  const cacheKey = `${cookieFileKey(body.cookie_file)}:${requestedClient}:${videoId}`;
  const cached = resolveCache.get(cacheKey);
  if (cached) {
    console.log(`[youtube-bridge] resolve cache hit ${videoId} client=${requestedClient} elapsed_ms=${Math.round(performance.now() - startedAt)} cache_entries=${resolveCache.size}`);
    return cached;
  }
  console.log(`[youtube-bridge] resolve cache miss ${videoId} client=${requestedClient} cache_entries=${resolveCache.size}`);

  const pending = pendingResolutions.get(cacheKey);
  if (pending) {
    console.log(`[youtube-bridge] joining pending resolve ${videoId} client=${requestedClient} pending=${pendingResolutions.size}`);
    return pending;
  }

  const resolution = resolveTrackUncached(body, videoId, requestedClient)
    .then((payload) => {
      const ttlMs = streamCacheTtlMs(payload.url);
      const cachedPayload = {
        ...payload,
        cache_expires_at_ms: Date.now() + ttlMs
      };
      resolveCache.set(cacheKey, cachedPayload, ttlMs);
      scheduleSaveDiskCache();
      console.log(`[youtube-bridge] resolve completed ${videoId} client=${requestedClient} elapsed_ms=${Math.round(performance.now() - startedAt)} ttl_ms=${Math.round(ttlMs)} cache_entries=${resolveCache.size}`);
      return cachedPayload;
    })
    .finally(() => pendingResolutions.delete(cacheKey));
  pendingResolutions.set(cacheKey, resolution);
  return resolution;
}

function invalidateResolution(body) {
  const videoId = body.video_id || extractVideoId(body.url);
  if (!videoId) throw new Error('Invalid YouTube URL or video ID');
  const requestedClient = body.client === 'YTMUSIC' ? 'YTMUSIC' : 'MWEB';
  const cacheKey = `${cookieFileKey(body.cookie_file)}:${requestedClient}:${videoId}`;
  resolveCache.delete(cacheKey);
  pendingResolutions.delete(cacheKey);
  console.log(`[youtube-bridge] resolve cache invalidated ${videoId} client=${requestedClient}`);
  return { invalidated: true };
}

async function resolveTrackUncached(body, videoId, requestedClient) {
  const context = await getSession(body.cookie_file);

  const { info, format, client } = await resolveFormat(context, videoId, requestedClient, {
    type: 'audio',
    quality: 'best',
    format: 'any'
  });

  const metadata = infoPayload(info, videoId);
  // A live stream is not a file: the direct format URL only carries the
  // current few-second segment, so the player hits EOF almost immediately
  // and the bot skips to the next track. Hand mpv the HLS manifest instead
  // and let it follow the live segments; it must not go through the
  // fixed-size range proxy either.
  const isLive = Boolean(info.basic_info?.is_live);
  let hlsManifest = isLive ? info.streaming_data?.hls_manifest_url : null;
  if (hlsManifest) {
    // mpv stalls probing the master playlist's muxed variants; resolve the
    // audio-only rendition here and hand it that playlist directly.
    try {
      const response = await fetch(hlsManifest, {
        headers: { 'User-Agent': clientUserAgent(client) },
        signal: AbortSignal.timeout(10000)
      });
      if (response.ok) {
        const audioVariant = pickHlsAudioVariant(await response.text(), hlsManifest);
        console.log(`[youtube-bridge] live ${videoId} hls audio variant=${Boolean(audioVariant)}`);
        if (audioVariant) {
          hlsManifest = audioVariant;
          // The variant URL carries its nsig as an /n/ path segment, which
          // the media host refuses until it is deciphered; Player.decipher
          // alone only transforms an ?n= query parameter and would hand the
          // URL back unchanged, so go through the HLS-aware helper.
          try {
            const session = (await getSession(body.cookie_file)).session;
            if (session.session.player) {
              hlsManifest = await decipherHlsManifestUrl(
                hlsManifest,
                (url) => session.session.player.decipher(url)
              );
            }
          } catch (error) {
            console.warn(`[youtube-bridge] live ${videoId} hls decipher failed: ${error?.message || error}`);
          }
        }
      }
    } catch (error) {
      console.warn(`[youtube-bridge] live ${videoId} hls manifest fetch failed: ${error?.message || error}`);
    }
  }
  return {
    ...metadata,
    ...formatPayload(format),
    url: hlsManifest || streamProxyUrl(format, client),
    is_live: isLive,
    client,
    format: 'mp3',
    http_headers: { 'User-Agent': clientUserAgent(client) }
  };
}

async function getInfo(body) {
  const videoId = body.video_id || extractVideoId(body.url);
  if (!videoId) throw new Error('Invalid YouTube URL or video ID');
  const context = await getSession(body.cookie_file);
  const client = body.client === 'YTMUSIC' ? 'YTMUSIC' : 'MWEB';
  const poToken = await getPoToken(context.poBinding || videoId);
  const info = await getPlayableInfo(context, videoId, client, poToken);
  return {
    ...infoPayload(info, videoId),
    playability_status: info?.playability_status?.status || '',
    playability_reason: info?.playability_status?.reason || ''
  };
}

async function getWebSession(cookieFile) {
  const cookie = await netscapeCookiesToHeader(cookieFile);
  return await Innertube.create({
    cookie: cookie || undefined,
    user_agent: USER_AGENT,
    client_type: ClientType.WEB,
    cache: new UniversalCache(true),
    enable_session_cache: true,
    generate_session_locally: true,
    retrieve_player: false
  });
}

async function getPlaylist(body) {
  const session = await getWebSession(body.cookie_file);
  const playlistId = body.playlist_id || (await extractPlaylistId(body.url, session));
  if (!playlistId) throw new Error('Invalid YouTube playlist URL or ID');
  const playlist = await session.getPlaylist(playlistId);
  const allItems = [...(playlist?.items || playlist?.videos || [])];

  let current = playlist;
  while (current?.has_continuation) {
    try {
      current = await current.getContinuation();
      const pageItems = current?.items || current?.videos || [];
      if (!pageItems.length) break;
      allItems.push(...pageItems);
    } catch (error) {
      console.warn(`[youtube-bridge] Playlist pagination completed or stopped: ${error.message}`);
      break;
    }
  }

  console.log(`[youtube-bridge] playlist ${playlistId} fetched ${allItems.length} total items across all pages`);

  const defaultUploader = textValue(playlist?.info?.author?.name) || textValue(playlist?.info?.title) || '';

  return {
    id: playlistId,
    title: textValue(playlist?.info?.title),
    uploader: defaultUploader,
    entries: allItems.map((item) => {
      let id = item.id || item.video_id || item.content_id;
      if (!id || id.length !== 11) {
        const str = JSON.stringify(item);
        const match = str.match(/"videoId"\s*:\s*"([A-Za-z0-9_-]{11})"/);
        if (match) id = match[1];
      }
      const title = textValue(item.title?.text || item.title || item.metadata?.title?.text || item.metadata?.title);
      const uploader = textValue(item.author?.name || item.author?.text || item.author || item.metadata?.author?.name || item.short_by_line_text) || defaultUploader;
      return {
        id,
        videoId: id,
        title,
        uploader,
        webpage_url: id ? `https://www.youtube.com/watch?v=${id}` : ''
      };
    }).filter((item) => item.id && item.id.length === 11)
  };
}

async function searchVideos(body) {
  const query = String(body.query || '').trim();
  if (!query) throw new Error('Search query is required');
  const limit = Math.min(Math.max(Number(body.limit) || 10, 1), 50);
  const mode = body.mode === 'music' ? 'music' : 'video';
  const startedAt = performance.now();
  const cacheKey = normalizeSearchKey(mode, query);
  const cached = searchCache.get(cacheKey);
  if (cached) {
    console.log(`[youtube-bridge] search cache hit mode=${mode} query="${query}" elapsed_ms=${Math.round(performance.now() - startedAt)}`);
    return { entries: cached.slice(0, limit) };
  }

  const entries = await searchCache.getOrCreate(cacheKey, SEARCH_CACHE_TTL_MS, async () => {
    const session = await getSearchSession();
    try {
      if (mode === 'music') {
        const rawRes = await session.actions.execute('/search', {
          query,
          params: 'Eg-KAQwIARAAGAAgACgAMABqChAEEAMQCRAFEAo%3D',
          client: 'YTMUSIC'
        });
        const tab = rawRes.data?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer;
        const sections = tab?.content?.sectionListRenderer?.contents || [];
        const ytmEntries = [];
        for (const sec of sections) {
          const items = sec?.musicShelfRenderer?.contents || sec?.musicCardShelfRenderer?.contents || [];
          for (const item of items) {
            const r = item?.musicResponsiveListItemRenderer;
            if (!r) continue;
            const flexCols = r.flexColumns || [];
            const title = flexCols[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text;
            const artist = flexCols[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text;
            const videoId = r.playlistItemData?.videoId || r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId;
            if (videoId) {
              ytmEntries.push({
                id: videoId,
                videoId,
                title: title || 'Unknown Title',
                uploader: artist || '',
                webpage_url: `https://www.youtube.com/watch?v=${videoId}`
              });
            }
          }
        }
        if (ytmEntries.length > 0) return ytmEntries.slice(0, 50);
      } else {
        const rawRes = await session.actions.execute('/search', {
          query,
          params: 'EgIQAQ%3D%3D',
          client: 'WEB'
        });
        const ytContents = rawRes.data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
        const ytEntries = [];
        for (const sec of ytContents) {
          const items = sec?.itemSectionRenderer?.contents || [];
          for (const item of items) {
            const v = item?.videoRenderer;
            if (!v || !v.videoId) continue;
            const title = v.title?.runs?.[0]?.text || v.title?.simpleText;
            const uploader = v.ownerText?.runs?.[0]?.text || v.shortBylineText?.runs?.[0]?.text;
            ytEntries.push({
              id: v.videoId,
              videoId: v.videoId,
              title: title || 'Unknown Title',
              uploader: uploader || '',
              webpage_url: `https://www.youtube.com/watch?v=${v.videoId}`
            });
          }
        }
        if (ytEntries.length > 0) return ytEntries.slice(0, 50);
      }
    } catch (rawErr) {
      console.warn(`[youtube-bridge] Fast raw search failed for "${query}", falling back to parser:`, rawErr.message);
    }

    if (mode === 'music') {
      const search = await session.music.search(query, { type: 'song' });
      const items = search?.songs?.contents || search?.contents || [];
      return items
        .map(musicItemPayload)
        .filter(Boolean)
        .slice(0, 50);
    }
    const search = await session.search(query, { type: 'video' });
    const items = search?.videos || search?.results || search?.contents || [];
    return items.slice(0, 50).map((video) => ({
      id: video.id || video.videoId,
      videoId: video.id || video.videoId,
      title: textValue(video.title),
      uploader: textValue(video.author?.name || video.author?.text || video.author),
      webpage_url: (video.id || video.videoId) ? `https://www.youtube.com/watch?v=${video.id || video.videoId}` : ''
    })).filter((video) => video.id);
  });
  console.log(`[youtube-bridge] searched mode=${mode} query="${query}" in ${Math.round(performance.now() - startedAt)}ms cache_entries=${searchCache.size}`);
  scheduleSaveDiskCache();

  const results = entries.slice(0, limit);
  if (limit === 1 && results.length > 0) {
    const topVideoId = results[0].videoId || results[0].id;
    if (topVideoId) {
      const requestedClient = mode === 'music' ? 'YTMUSIC' : 'MWEB';
      const cacheKey = `${cookieFileKey(body.cookie_file)}:${requestedClient}:${topVideoId}`;
      const cached = resolveCache.get(cacheKey);
      if (cached && cached.url) {
        results[0] = {
          ...results[0],
          ...cached,
          stream_url: cached.url
        };
      } else {
        try {
          const resolved = await resolveTrack({
            video_id: topVideoId,
            client: requestedClient,
            cookie_file: body.cookie_file
          });
          if (resolved && resolved.url) {
            results[0] = {
              ...results[0],
              ...resolved,
              stream_url: resolved.url
            };
          }
        } catch (err) {
          console.warn(`[youtube-bridge] pre-resolve in search failed for ${topVideoId}: ${err.message}`);
        }
      }
    }
  }

  return { entries: results };
}

async function getMusicRecommendations(body) {
  const videoId = body.video_id || extractVideoId(body.url);
  if (!videoId) throw new Error('Invalid YouTube URL or video ID');
  const limit = Math.min(Math.max(Number(body.limit) || 20, 1), 50);
  const cacheKey = `${cookieFileKey(body.cookie_file)}:${videoId}`;
  const startedAt = performance.now();
  const cached = recommendationCache.get(cacheKey);
  if (cached) {
    console.log(`[youtube-bridge] recommendations cache hit ${videoId} elapsed_ms=${Math.round(performance.now() - startedAt)}`);
    return { entries: cached.slice(0, limit) };
  }

  const entries = await recommendationCache.getOrCreate(
    cacheKey,
    RECOMMENDATION_CACHE_TTL_MS,
    async () => {
      const { session } = await getSession(body.cookie_file);
      try {
        const playlist = await session.music.getUpNext(videoId, true);
        return (playlist?.contents || [])
          .map(musicItemPayload)
          .filter((item) => item && item.videoId !== videoId)
          .slice(0, 50);
      } catch (err) {
        console.warn(`[youtube-bridge] getUpNext(automix) failed for ${videoId}: ${err.message}. Retrying standard upNext...`);
        try {
          const fallbackPlaylist = await session.music.getUpNext(videoId, false);
          return (fallbackPlaylist?.contents || [])
            .map(musicItemPayload)
            .filter((item) => item && item.videoId !== videoId)
            .slice(0, 50);
        } catch (fallbackErr) {
          console.warn(`[youtube-bridge] getUpNext fallback failed for ${videoId}: ${fallbackErr.message}`);
          return [];
        }
      }
    }
  );
  console.log(`[youtube-bridge] recommendations completed ${videoId} elapsed_ms=${Math.round(performance.now() - startedAt)} cache_entries=${recommendationCache.size}`);
  return { entries: entries.slice(0, limit) };
}

async function getDownloadPlan(body) {
  const videoId = body.video_id || extractVideoId(body.url);
  if (!videoId) throw new Error('Invalid YouTube URL or video ID');
  const context = await getSession(body.cookie_file);
  const requestedClient = body.client === 'YTMUSIC' ? 'YTMUSIC' : 'MWEB';

  if (!body.video) {
    const { format: audio, client } = await resolveFormat(context, videoId, requestedClient, {
      type: 'audio', quality: 'best', format: 'any'
    });
    return {
      audio: { ...formatPayload(audio), url: streamProxyUrl(audio, client) },
      client,
      http_headers: { 'User-Agent': clientUserAgent(client) }
    };
  }

  let videoResult;
  try {
    videoResult = await resolveFormat(context, videoId, requestedClient, {
      type: 'video', quality: 'best', format: 'mp4'
    });
  } catch {
    videoResult = await resolveFormat(context, videoId, requestedClient, {
      type: 'video', quality: 'best', format: 'any'
    });
  }

  let audioResult;
  try {
    audioResult = await resolveFormat(context, videoId, requestedClient, {
      type: 'audio', quality: 'best', format: 'mp4'
    });
  } catch {
    audioResult = await resolveFormat(context, videoId, requestedClient, {
      type: 'audio', quality: 'best', format: 'any'
    });
  }

  return {
    video: { ...formatPayload(videoResult.format), url: streamProxyUrl(videoResult.format, videoResult.client) },
    audio: { ...formatPayload(audioResult.format), url: streamProxyUrl(audioResult.format, audioResult.client) },
    client: `${videoResult.client}/${audioResult.client}`,
    http_headers: { 'User-Agent': clientUserAgent(audioResult.client) }
  };
}

// Range-chunked stream proxy: fetch googlevideo media in bounded ranges
// (the only shape it still serves) and re-serve it to the player, which
// asks with an open-ended range and would otherwise get HTTP 403.
async function serveStream(req, res, params) {
  const target = Buffer.from(params.get('u') || '', 'base64url').toString('utf8');
  if (!isGoogleVideoUrl(target)) return json(res, 400, { error: 'Invalid stream target' });
  const userAgent = clientUserAgent(params.get('client') || '');
  const total = Number(params.get('len')) || 0;
  const mime = params.get('mime') || 'application/octet-stream';

  const range = parseByteRange(req.headers.range, total);
  const start = range ? range.start : 0;
  const end = range ? range.end : total - 1;

  const headers = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes'
  };
  if (total > 0) headers['Content-Length'] = String(end - start + 1);
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') return res.end();

  const abort = new AbortController();
  req.on('close', () => abort.abort());
  try {
    const spans = total > 0 ? chunkRanges(start, end) : [{ start: 0, end: STREAM_FALLBACK_BYTES - 1 }];
    for (const span of spans) {
      // googlevideo sometimes refuses a chunk mid-stream with HTTP 403
      // even though earlier chunks of the same URL were served; retry the
      // same span in smaller pieces before giving up, since aborting here
      // makes the player treat the track as finished halfway through.
      let pending = [span];
      while (pending.length) {
        if (res.writableEnded || abort.signal.aborted) return;
        const piece = pending.shift();
        let upstream = await fetch(target, {
          headers: { Range: `bytes=${piece.start}-${piece.end}`, 'User-Agent': userAgent },
          signal: abort.signal
        });
        if (upstream.status === 403) {
          // Some URLs only serve later chunks when the range travels in
          // the query string instead of the Range header.
          const separator = target.includes('?') ? '&' : '?';
          upstream = await fetch(`${target}${separator}range=${piece.start}-${piece.end}`, {
            headers: { 'User-Agent': userAgent },
            signal: abort.signal
          });
        }
        if (!upstream.ok && upstream.status !== 206) {
          const size = piece.end - piece.start + 1;
          if (upstream.status === 403 && size > 64 * 1024) {
            const half = piece.start + Math.floor(size / 2);
            pending = [
              { start: piece.start, end: half - 1 },
              { start: half, end: piece.end },
              ...pending
            ];
            continue;
          }
          throw new Error(`upstream stream chunk returned HTTP ${upstream.status}`);
        }
        for await (const chunk of upstream.body) {
          if (res.writableEnded || abort.signal.aborted) return;
          if (!res.write(chunk)) {
            await new Promise((resolve) => res.once('drain', resolve));
          }
        }
      }
    }
    res.end();
  } catch (error) {
    if (!abort.signal.aborted) {
      console.warn(`[youtube-bridge] stream proxy failed: ${error?.message || error}`);
    }
    res.destroy();
  }
}

const STREAM_FALLBACK_BYTES = 512 * 1024 * 1024;

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      return json(res, 200, { ok: true, version: '2' });
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && req.url.startsWith('/stream?')) {
      return serveStream(req, res, new URL(req.url, 'http://bridge').searchParams);
    }
    if (req.method !== 'POST') return json(res, 404, { error: 'Not found' });

    const body = await readBody(req);
    body.cookie_file = getBotCookieFile(body.bot_id);
    if (req.url === '/resolve') return json(res, 200, await resolveTrack(body));
    if (req.url === '/invalidate') return json(res, 200, invalidateResolution(body));
    if (req.url === '/info') return json(res, 200, await getInfo(body));
    if (req.url === '/playlist') return json(res, 200, await getPlaylist(body));
    if (req.url === '/search') return json(res, 200, await searchVideos(body));
    if (req.url === '/recommendations') return json(res, 200, await getMusicRecommendations(body));
    if (req.url === '/download-plan') return json(res, 200, await getDownloadPlan(body));
    return json(res, 404, { error: 'Not found' });
  } catch (error) {
    console.error('[youtube-bridge]', error);
    return json(res, 500, { error: error?.message || String(error) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[youtube-bridge] listening on http://${HOST}:${PORT}`);
  loadDiskCache().catch(() => {});
  // Background pre-warming for search session so first user request is instant
  getSearchSession().catch((err) => {
    console.warn('[youtube-bridge] Background search session warmup failed:', err?.message || err);
  });

  // Keep search socket connections warm periodically
  setInterval(async () => {
    try {
      const session = await getSearchSession();
      await session.music.search('ping', { type: 'song' }).catch(() => {});
    } catch {}
  }, 45000).unref();
});
