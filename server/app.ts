import crypto from 'node:crypto';
import type http from 'node:http';
import express from 'express';
import type { MusicProvider, Track } from '../shared/types.js';

export const MEDIA_TTL_MS = 2 * 60 * 60_000;
export const MAX_MEDIA_BYTES = 150 * 1024 * 1024;

const ROOM_PASSWORD_PEPPER = process.env.ROOM_PASSWORD_PEPPER || 'syncbeats-rtdb-scrypt-v1';

interface UploadedMedia {
  id: string;
  mimeType: string;
  buffer: Buffer;
  createdAt: number;
}

const uploadedMedia = new Map<string, UploadedMedia>();
const ipRateLimits = new Map<string, number[]>();

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function isRateLimited(bucket: number[], limit: number, windowMs: number, now = Date.now()): boolean {
  while (bucket.length > 0 && now - bucket[0] > windowMs) {
    bucket.shift();
  }
  if (bucket.length >= limit) {
    return true;
  }
  bucket.push(now);
  return false;
}

export function getClientIp(req: http.IncomingMessage & { ip?: string }): string {
  if (typeof req.ip === 'string' && req.ip.trim()) return req.ip.trim();
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function checkIpRateLimit(ip: string, key: string, limit: number, windowMs: number): boolean {
  const composite = `${key}:${ip}`;
  let list = ipRateLimits.get(composite);
  if (!list) {
    list = [];
    ipRateLimits.set(composite, list);
  }
  return isRateLimited(list, limit, windowMs);
}

function getConfiguredOrigins(): string[] {
  const raw = [
    process.env.ALLOWED_ORIGINS || '',
    process.env.FRONTEND_URL || '',
    process.env.APP_URL || '',
  ]
    .join(',')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean);
  return Array.from(new Set(raw));
}

export function isAllowedOrigin(origin: string | undefined, expectedHostHeader?: string): boolean {
  if (!origin) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }

  const normalizedOrigin = parsed.origin.toLowerCase();
  const originHost = parsed.host.toLowerCase();
  const expectedHost = String(expectedHostHeader || '').split(',')[0].trim().toLowerCase();

  if (expectedHost && originHost === expectedHost) {
    return true;
  }

  const configured = getConfiguredOrigins();
  if (configured.includes(normalizedOrigin)) {
    return true;
  }

  if (
    process.env.NODE_ENV !== 'production' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1')
  ) {
    return true;
  }

  return false;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h === '::1' ||
    h === '0.0.0.0' ||
    h.startsWith('127.') ||
    h.startsWith('10.') ||
    h.startsWith('192.168.') ||
    h.startsWith('169.254.') ||
    h.startsWith('fe80:') ||
    h.startsWith('fc00:') ||
    h.startsWith('fd00:')
  ) {
    return true;
  }
  const m172 = /^172\.(\d+)\./.exec(h);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function sanitizeExternalArtworkUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:') {
      parsed.protocol = 'https:';
    }
    if (parsed.protocol !== 'https:') return undefined;
    if (isPrivateOrLoopbackHost(parsed.hostname)) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function canonicalizeShareUrl(parsed: URL): string {
  const clean = new URL(parsed.toString());
  for (const param of ['si', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']) {
    clean.searchParams.delete(param);
  }
  return clean.toString();
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 2500): Promise<T | null> {
  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'SyncBeats/1.0',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as T;
  } catch {
    return null;
  }
}

async function fetchAppleMusicMeta(
  targetUrl: string,
  timeoutMs = 2500,
): Promise<{ title?: string; artist?: string; artworkUrl?: string }> {
  try {
    const resp = await fetch(targetUrl, {
      method: 'GET',
      headers: {
        Accept: 'text/html',
        'User-Agent': 'Mozilla/5.0 (compatible; SyncBeats/1.0)',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return {};
    try {
      const finalHost = new URL(resp.url).hostname.toLowerCase();
      if (isPrivateOrLoopbackHost(finalHost) || !finalHost.endsWith('apple.com')) {
        return {};
      }
    } catch {
      return {};
    }
    const html = (await resp.text()).slice(0, 131_072);

    const extractMeta = (prop: string): string | undefined => {
      const re1 = new RegExp(
        `<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`,
        'i',
      );
      const re2 = new RegExp(
        `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`,
        'i',
      );
      const match = re1.exec(html) || re2.exec(html);
      return match?.[1] ? decodeHtmlEntities(match[1].trim()) : undefined;
    };

    const rawTitle = extractMeta('og:title') || extractMeta('twitter:title');
    const rawImage = extractMeta('og:image') || extractMeta('twitter:image');
    const artworkUrl = sanitizeExternalArtworkUrl(rawImage);

    let title = rawTitle;
    let artist: string | undefined;
    if (rawTitle && rawTitle.includes(' by ')) {
      const parts = rawTitle.split(' by ');
      title = parts[0]?.trim();
      artist = parts.slice(1).join(' by ').replace(/\s+on Apple Music$/i, '').trim();
    } else if (rawTitle) {
      title = rawTitle.replace(/\s+[-–|]\s*Apple Music$/i, '').trim();
    }

    return { title, artist, artworkUrl };
  } catch {
    return {};
  }
}

export async function parseProviderTrackFromUrl(
  rawUrl: string,
  addedBy: string,
  addedByDeviceId: string,
  customTitle?: string,
  customArtist?: string,
): Promise<{ track?: Track; error?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { error: 'Enter a valid http:// or https:// track URL.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: 'Only http:// and https:// URLs are supported.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLoopbackHost(host)) {
    return { error: 'Local or private network URLs are not allowed.' };
  }

  const now = Date.now();
  const cleanCustomTitle = (customTitle || '').trim().slice(0, 80);
  const cleanCustomArtist = (customArtist || '').trim().slice(0, 80);

  let youtubeId: string | null = null;
  if (host === 'youtu.be') {
    youtubeId = parsed.pathname.replace(/^\//, '').split('/')[0] || null;
  } else if (host.endsWith('youtube.com')) {
    if (parsed.pathname === '/watch') {
      youtubeId = parsed.searchParams.get('v');
    } else if (
      parsed.pathname.startsWith('/shorts/') ||
      parsed.pathname.startsWith('/embed/') ||
      parsed.pathname.startsWith('/live/')
    ) {
      youtubeId = parsed.pathname.split('/')[2] || null;
    }
  }

  if (youtubeId && /^[A-Za-z0-9_-]{11}$/.test(youtubeId)) {
    const canonicalYoutubeUrl = `https://www.youtube.com/watch?v=${youtubeId}`;
    const oembed = await fetchJsonWithTimeout<{
      title?: string;
      author_name?: string;
      thumbnail_url?: string;
    }>(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalYoutubeUrl)}&format=json`);

    const primaryThumb =
      sanitizeExternalArtworkUrl(oembed?.thumbnail_url) ||
      `https://i.ytimg.com/vi/${youtubeId}/hqdefault.jpg`;

    const slideSet = Array.from(
      new Set([
        primaryThumb,
        `https://i.ytimg.com/vi/${youtubeId}/hqdefault.jpg`,
        `https://i.ytimg.com/vi/${youtubeId}/1.jpg`,
        `https://i.ytimg.com/vi/${youtubeId}/2.jpg`,
        `https://i.ytimg.com/vi/${youtubeId}/3.jpg`,
      ]),
    );

    const resolvedTitle =
      cleanCustomTitle ||
      (oembed?.title ? String(oembed.title).trim().slice(0, 80) : '') ||
      `YouTube Track (${youtubeId})`;
    const resolvedArtist =
      cleanCustomArtist ||
      (oembed?.author_name
        ? `${String(oembed.author_name).trim().slice(0, 52)} · YouTube`
        : 'YouTube Stream (Approx. Sync)');

    return {
      track: {
        id: `yt-${youtubeId}-${now}`,
        title: resolvedTitle,
        artist: resolvedArtist,
        durationSec: 210,
        bpm: 120,
        sourceType: 'external',
        provider: 'youtube',
        youtubeId,
        externalUrl: canonicalYoutubeUrl,
        artworkUrl: primaryThumb,
        slideUrls: slideSet,
        addedBy,
        addedByDeviceId,
        votes: [],
        addedAt: now,
      },
    };
  }

  if (host === 'youtu.be' || host.endsWith('youtube.com')) {
    return { error: 'Paste a specific YouTube video, Shorts, Live, or youtu.be link.' };
  }

  if (
    host === 'open.spotify.com' &&
    /\/(track|album|playlist|episode)\//i.test(parsed.pathname)
  ) {
    const canonicalSpotifyUrl = canonicalizeShareUrl(parsed);
    const spotifyOembed = await fetchJsonWithTimeout<{
      title?: string;
      author_name?: string;
      thumbnail_url?: string;
    }>(`https://open.spotify.com/oembed?url=${encodeURIComponent(canonicalSpotifyUrl)}`);

    const spotifyArt = sanitizeExternalArtworkUrl(spotifyOembed?.thumbnail_url);
    const fallbackArt = '/src/assets/images/cover_boom_bap_1795418328317.jpg';
    const artworkUrl = spotifyArt || fallbackArt;

    return {
      track: {
        id: `sp-${crypto.randomUUID()}`,
        title:
          cleanCustomTitle ||
          (spotifyOembed?.title ? String(spotifyOembed.title).trim().slice(0, 80) : '') ||
          'Spotify Track Cue',
        artist:
          cleanCustomArtist ||
          (spotifyOembed?.author_name
            ? `${String(spotifyOembed.author_name).trim().slice(0, 52)} · Spotify`
            : 'Spotify (Account / DRM Required)'),
        durationSec: 180,
        bpm: 120,
        sourceType: 'external',
        provider: 'spotify',
        externalUrl: canonicalSpotifyUrl,
        artworkUrl,
        slideUrls: [artworkUrl],
        addedBy,
        addedByDeviceId,
        votes: [],
        addedAt: now,
      },
    };
  }

  if (
    host === 'open.spotify.com' ||
    host === 'spotify.com' ||
    host === 'spotify.link' ||
    host === 'spoti.fi'
  ) {
    return {
      error: 'Paste a full Spotify track, album, playlist, or episode URL (open.spotify.com/track/...).',
    };
  }

  if (host === 'music.apple.com') {
    if (parsed.pathname === '/' || parsed.pathname.trim().length < 3) {
      return { error: 'Paste a specific Apple Music song or album URL.' };
    }
    const canonicalAppleUrl = canonicalizeShareUrl(parsed);
    const appleMeta = await fetchAppleMusicMeta(canonicalAppleUrl);
    const fallbackArt = '/src/assets/images/cover_boom_bap_1795418328317.jpg';
    const artworkUrl = appleMeta.artworkUrl || fallbackArt;

    return {
      track: {
        id: `am-${crypto.randomUUID()}`,
        title:
          cleanCustomTitle ||
          (appleMeta.title ? appleMeta.title.slice(0, 80) : '') ||
          'Apple Music Track Cue',
        artist:
          cleanCustomArtist ||
          (appleMeta.artist
            ? `${appleMeta.artist.slice(0, 52)} · Apple Music`
            : 'Apple Music (Subscription Required)'),
        durationSec: 180,
        bpm: 120,
        sourceType: 'external',
        provider: 'apple_music',
        externalUrl: canonicalAppleUrl,
        artworkUrl,
        slideUrls: [artworkUrl],
        addedBy,
        addedByDeviceId,
        votes: [],
        addedAt: now,
      },
    };
  }

  let soundcloudArt: string | undefined;
  let soundcloudTitle: string | undefined;
  let soundcloudArtist: string | undefined;
  if (host === 'soundcloud.com' || host === 'www.soundcloud.com') {
    const scOembed = await fetchJsonWithTimeout<{
      title?: string;
      author_name?: string;
      thumbnail_url?: string;
    }>(`https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(parsed.toString())}`);
    soundcloudArt = sanitizeExternalArtworkUrl(scOembed?.thumbnail_url);
    soundcloudTitle = scOembed?.title ? String(scOembed.title).trim().slice(0, 80) : undefined;
    soundcloudArtist = scOembed?.author_name
      ? String(scOembed.author_name).trim().slice(0, 80)
      : undefined;
  }

  const fileLeaf = decodeURIComponent(parsed.pathname.split('/').pop() || '').replace(/\.[^/.]+$/, '');
  const provider: MusicProvider = 'direct_url';
  const directArt = soundcloudArt || '/src/assets/images/cover_808_afterhours_1795418328427.jpg';
  return {
    track: {
      id: `url-${crypto.randomUUID()}`,
      title: cleanCustomTitle || soundcloudTitle || fileLeaf.slice(0, 80) || 'Direct Audio Stream',
      artist: cleanCustomArtist || soundcloudArtist || host,
      durationSec: 180,
      bpm: 120,
      sourceType: 'external',
      provider,
      mediaUrl: parsed.toString(),
      externalUrl: parsed.toString(),
      artworkUrl: directArt,
      slideUrls: [directArt],
      addedBy,
      addedByDeviceId,
      votes: [],
      addedAt: now,
    },
  };
}

function isValidAudioBuffer(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true;
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return true;
  }
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') return true;
  if (buf.subarray(0, 4).toString('ascii') === 'fLaC') return true;
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return true;
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
  if (
    buf.subarray(0, 4).toString('ascii') === 'FORM' &&
    (buf.subarray(8, 12).toString('ascii') === 'AIFF' ||
      buf.subarray(8, 12).toString('ascii') === 'AIFC')
  ) {
    return true;
  }
  return false;
}

export function derivePasswordVerifier(password: string, salt?: string): { salt: string; key: string } {
  const cleanSalt = salt && /^[a-f0-9]{16,64}$/i.test(salt)
    ? salt
    : crypto.randomBytes(16).toString('hex');
  const key = crypto
    .scryptSync(password, `${cleanSalt}:${ROOM_PASSWORD_PEPPER}`, 32)
    .toString('hex');
  return { salt: cleanSalt, key };
}

export function cleanupExpiredMedia() {
  const now = Date.now();
  for (const [mediaId, media] of uploadedMedia.entries()) {
    if (now - media.createdAt > MEDIA_TTL_MS) {
      uploadedMedia.delete(mediaId);
    }
  }
  for (const [key, timestamps] of ipRateLimits.entries()) {
    const fresh = timestamps.filter((ts) => now - ts < 120_000);
    if (fresh.length === 0) {
      ipRateLimits.delete(key);
    } else {
      ipRateLimits.set(key, fresh);
    }
  }
}

interface RequestWithId extends express.Request {
  requestId?: string;
}

export const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use((req: RequestWithId, res, next) => {
  const incomingId = req.header('x-request-id');
  const requestId =
    incomingId && /^[A-Za-z0-9_-]{8,64}$/.test(incomingId) ? incomingId : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  const origin = req.header('origin');
  const host = String(req.header('x-forwarded-host') || req.header('host') || '');
  const originAllowed = !origin || isAllowedOrigin(origin, host);

  if (origin && originAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, X-Requested-With, X-Request-Id, X-Track-Title, X-Track-Artist, X-Added-By, X-Track-Duration, X-Device-Id',
    );
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id');
  }

  if (!originAllowed && (req.method === 'OPTIONS' || (req.method !== 'GET' && req.method !== 'HEAD'))) {
    res.status(403).json({
      error: 'Origin not allowed by CORS policy.',
      code: 'CORS_FORBIDDEN',
      requestId,
    });
    return;
  }

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  next();
});

app.use(express.json({ limit: '256kb' }));

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    mode: 'firebase-rtdb',
    ephemeralMediaSupported: !process.env.VERCEL,
  });
});

function cleanEnvValue(raw: string | undefined): string {
  const trimmed = String(raw || '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function readEnvFirst(...names: string[]): string {
  for (const name of names) {
    const val = cleanEnvValue(process.env[name]);
    if (val) return val;
  }
  return '';
}

app.get('/api/firebase-config', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const config = {
    apiKey: readEnvFirst('VITE_FIREBASE_API_KEY', 'FIREBASE_API_KEY', 'NEXT_PUBLIC_FIREBASE_API_KEY'),
    authDomain: readEnvFirst('VITE_FIREBASE_AUTH_DOMAIN', 'FIREBASE_AUTH_DOMAIN', 'NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN'),
    projectId: readEnvFirst('VITE_FIREBASE_PROJECT_ID', 'FIREBASE_PROJECT_ID', 'NEXT_PUBLIC_FIREBASE_PROJECT_ID'),
    databaseURL: readEnvFirst('VITE_FIREBASE_DATABASE_URL', 'FIREBASE_DATABASE_URL', 'NEXT_PUBLIC_FIREBASE_DATABASE_URL').replace(/\/+$/, ''),
    appId: readEnvFirst('VITE_FIREBASE_APP_ID', 'FIREBASE_APP_ID', 'NEXT_PUBLIC_FIREBASE_APP_ID'),
  };

  const missing: string[] = [];
  if (!config.apiKey) missing.push('VITE_FIREBASE_API_KEY');
  if (!config.authDomain) missing.push('VITE_FIREBASE_AUTH_DOMAIN');
  if (!config.projectId) missing.push('VITE_FIREBASE_PROJECT_ID');
  if (!config.databaseURL) missing.push('VITE_FIREBASE_DATABASE_URL');
  if (!config.appId) missing.push('VITE_FIREBASE_APP_ID');

  res.json({
    configured: missing.length === 0,
    config: missing.length === 0 ? config : null,
    missing,
  });
});

app.post('/api/rooms/derive-key', (req: RequestWithId, res) => {
  const requestId = req.requestId || crypto.randomUUID();
  const clientIp = getClientIp(req);
  if (checkIpRateLimit(clientIp, 'derive_key', 25, 60_000)) {
    res.status(429).json({
      error: 'Too many room security attempts. Please wait a minute.',
      code: 'RATE_LIMITED',
      requestId,
    });
    return;
  }

  const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
  const salt = typeof req.body?.salt === 'string' ? req.body.salt.trim() : undefined;

  if (!password || password.length > 64) {
    res.status(400).json({
      error: 'Room password must be 1–64 characters.',
      code: 'INVALID_PASSWORD',
      requestId,
    });
    return;
  }

  if (salt !== undefined && !/^[a-f0-9]{16,64}$/i.test(salt)) {
    res.status(400).json({
      error: 'Invalid room salt format.',
      code: 'INVALID_SALT',
      requestId,
    });
    return;
  }

  const derived = derivePasswordVerifier(password, salt);
  res.json(derived);
});

app.post('/api/tracks/resolve', async (req: RequestWithId, res, next) => {
  const requestId = req.requestId || crypto.randomUUID();
  try {
    const clientIp = getClientIp(req);
    if (checkIpRateLimit(clientIp, 'resolve_track', 30, 60_000)) {
      res.status(429).json({
        error: 'Too many track lookups. Please wait a moment.',
        code: 'RATE_LIMITED',
        requestId,
      });
      return;
    }

    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const addedBy =
      typeof req.body?.addedBy === 'string' && req.body.addedBy.trim()
        ? req.body.addedBy.trim().slice(0, 40)
        : 'Member';
    const addedByDeviceId =
      typeof req.body?.addedByDeviceId === 'string' && req.body.addedByDeviceId.trim()
        ? req.body.addedByDeviceId.trim().slice(0, 64)
        : 'member';
    const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
    const artist = typeof req.body?.artist === 'string' ? req.body.artist : undefined;

    if (!url) {
      res.status(400).json({
        error: 'Track URL is required.',
        code: 'INVALID_URL',
        requestId,
      });
      return;
    }

    const parsed = await parseProviderTrackFromUrl(url, addedBy, addedByDeviceId, title, artist);
    if (parsed.error || !parsed.track) {
      res.status(400).json({
        error: parsed.error || 'Unsupported track URL.',
        code: 'UNSUPPORTED_TRACK_URL',
        requestId,
      });
      return;
    }

    res.json({ track: parsed.track });
  } catch (err) {
    console.error(`[req:${requestId}] Track resolve failed:`, err instanceof Error ? err.message : String(err));
    next(err);
  }
});

// Local single-node audio file upload (disabled on stateless serverless Vercel)
app.post(
  '/api/rooms/:roomId/upload',
  express.raw({
    type: ['audio/*', 'application/octet-stream'],
    limit: '25mb',
  }),
  (req: RequestWithId, res) => {
    const requestId = req.requestId || crypto.randomUUID();
    if (process.env.VERCEL) {
      res.status(501).json({
        error:
          'Direct file upload is unavailable on free serverless hosting. Paste a direct MP3/WAV URL, YouTube link, or add a Beat Crate cut.',
        code: 'SERVERLESS_MEDIA_UNSUPPORTED',
        requestId,
      });
      return;
    }

    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      res.status(400).json({ error: 'Empty audio payload.', code: 'EMPTY_PAYLOAD', requestId });
      return;
    }

    const rawMime = String(req.header('content-type') || 'audio/mpeg').split(';')[0].trim().toLowerCase();
    if (!rawMime.startsWith('audio/') && rawMime !== 'application/octet-stream') {
      res.status(400).json({ error: 'Only audio file uploads are permitted.', code: 'INVALID_MIME', requestId });
      return;
    }

    if (!isValidAudioBuffer(req.body)) {
      res.status(400).json({
        error: 'Uploaded file does not appear to be a valid audio file.',
        code: 'INVALID_AUDIO',
        requestId,
      });
      return;
    }

    let totalBytes = 0;
    for (const m of uploadedMedia.values()) totalBytes += m.buffer.length;
    while (totalBytes + req.body.length > MAX_MEDIA_BYTES && uploadedMedia.size > 0) {
      const oldestKey = uploadedMedia.keys().next().value;
      if (!oldestKey) break;
      const removed = uploadedMedia.get(oldestKey);
      if (removed) totalBytes -= removed.buffer.length;
      uploadedMedia.delete(oldestKey);
    }

    const rawTitle = safeDecode(String(req.header('x-track-title') || 'Uploaded Track')).trim().slice(0, 80);
    const rawArtist = safeDecode(String(req.header('x-track-artist') || 'Room Upload')).trim().slice(0, 80);
    const rawAddedBy = safeDecode(String(req.header('x-added-by') || 'Participant')).trim().slice(0, 40);
    const uploaderDeviceId = String(req.header('x-device-id') || 'local').trim().slice(0, 64);
    const rawDuration = Number(req.header('x-track-duration') || 180);
    const durationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : 180;

    const mediaId = crypto.randomUUID();
    uploadedMedia.set(mediaId, {
      id: mediaId,
      mimeType: rawMime === 'application/octet-stream' ? 'audio/mpeg' : rawMime,
      buffer: req.body,
      createdAt: Date.now(),
    });

    const uploadArtwork = '/src/assets/images/cover_808_afterhours_1795418328427.jpg';
    const newTrack: Track = {
      id: `upload-${mediaId}`,
      title: rawTitle || 'Uploaded Track',
      artist: rawArtist || 'Room Upload',
      durationSec,
      bpm: 120,
      sourceType: 'uploaded',
      provider: 'uploaded',
      mediaUrl: `/api/media/${mediaId}`,
      artworkUrl: uploadArtwork,
      slideUrls: [uploadArtwork],
      addedBy: rawAddedBy || 'Participant',
      addedByDeviceId: uploaderDeviceId || 'local',
      votes: [],
      addedAt: Date.now(),
    };

    res.status(201).json({ track: newTrack });
  },
);

app.get('/api/media/:mediaId', (req: RequestWithId, res) => {
  const media = uploadedMedia.get(req.params.mediaId);
  if (!media) {
    res.status(404).json({
      error: 'Audio track expired or not found.',
      code: 'MEDIA_NOT_FOUND',
      requestId: req.requestId,
    });
    return;
  }

  const total = media.buffer.length;
  const range = req.headers.range;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', media.mimeType);
  res.setHeader('Cache-Control', 'public, max-age=3600');

  if (range) {
    const match = /bytes=(\d+)-(\d*)/.exec(range);
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
      if (start >= total || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(end - start + 1));
      res.end(media.buffer.subarray(start, end + 1));
      return;
    }
  }

  res.setHeader('Content-Length', String(total));
  res.end(media.buffer);
});

app.all(['/api/rooms', '/api/rooms/:roomId', '/api/rooms/:roomId/verify'], (req: RequestWithId, res) => {
  res.status(410).json({
    error:
      'SyncBeats upgraded to Firebase Realtime Database. Hard-refresh this page (Cmd+Shift+R or Ctrl+Shift+R) to load the latest version.',
    code: 'CLIENT_REFRESH_REQUIRED',
    requestId: req.requestId,
  });
});

app.use('/api', (req: RequestWithId, res) => {
  res.status(404).json({
    error: 'API endpoint not found.',
    code: 'NOT_FOUND',
    requestId: req.requestId,
  });
});

app.use(
  (
    err: Error & { status?: number; type?: string; code?: string },
    req: RequestWithId,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    const requestId = req.requestId || crypto.randomUUID();
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'Invalid JSON request body.', code: 'INVALID_JSON', requestId });
      return;
    }
    if (err.type === 'entity.too.large' || err.status === 413) {
      res.status(413).json({
        error: 'Uploaded payload exceeds the maximum allowed size.',
        code: 'PAYLOAD_TOO_LARGE',
        requestId,
      });
      return;
    }
    if (req.path.startsWith('/api/')) {
      const status = typeof err.status === 'number' && err.status >= 400 ? err.status : 500;
      console.error(`[req:${requestId}] API error (${status}):`, err.message);
      res.status(status).json({
        error: status >= 500 ? 'Internal server error.' : err.message,
        code: err.code || 'INTERNAL_ERROR',
        requestId,
      });
      return;
    }
    next(err);
  },
);

export default app;
