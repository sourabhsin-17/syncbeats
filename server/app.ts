import crypto from 'node:crypto';
import type http from 'node:http';
import express from 'express';
import { WebSocket } from 'ws';
import type {
  BuiltinBeatKey,
  ChatMessage,
  ClientWsMessage,
  ControlMode,
  MusicProvider,
  PublicRoomSummary,
  RoomDevice,
  RoomState,
  RoomVisibility,
  ServerWsMessage,
  Track,
} from '../shared/types.js';
import {
  cleanupUnusedRoomMedia,
  deleteRoom,
  getStoreKind,
  isSharedStoreConfigured,
  listAllRooms,
  loadRoom,
  rooms,
  saveRoom,
  uploadedMedia,
  type InternalRoomRecord,
} from './store.js';

export const SCHEDULE_LEAD_MS = 260;
export const DISCONNECT_GRACE_MS = 15_000;
export const EMPTY_ROOM_TTL_MS = 30 * 60_000;
export const MEDIA_TTL_MS = 2 * 60 * 60_000;
export const MAX_MEDIA_BYTES = 150 * 1024 * 1024;
export const MAX_CHAT_HISTORY = 120;
export const WS_MAX_PAYLOAD_BYTES = 16_384;
export const WS_HEARTBEAT_MS = 20_000;
export const WS_MAX_CONNECTIONS_PER_IP = 24;

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

export interface ConnectedSocket {
  ws: WebSocket;
  roomId: string | null;
  deviceId: string | null;
  ip: string;
  isAlive: boolean;
  chatTimestamps: number[];
  actionTimestamps: number[];
}

export const roomSockets = new Map<string, Set<WebSocket>>();
export const socketMeta = new WeakMap<WebSocket, ConnectedSocket>();
export const wsIpConnections = new Map<string, number>();
const ipRateLimits = new Map<string, number[]>();

const BUILTIN_CATALOG: Record<
  BuiltinBeatKey,
  Omit<Track, 'id' | 'addedBy' | 'addedByDeviceId' | 'votes' | 'addedAt'>
> = {
  afterhours: {
    title: '808 Afterhours',
    artist: 'Metro District · Trap 808s',
    durationSec: 40,
    bpm: 140,
    sourceType: 'builtin',
    provider: 'builtin',
    builtinKey: 'afterhours',
    artworkUrl: '/src/assets/images/cover_808_afterhours_1795418328427.jpg',
  },
  boombap: {
    title: '94 Boom Bap',
    artist: 'Crate Diggers · Classic East',
    durationSec: 40,
    bpm: 92,
    sourceType: 'builtin',
    provider: 'builtin',
    builtinKey: 'boombap',
    artworkUrl: '/src/assets/images/cover_boom_bap_1795418328317.jpg',
  },
  cypher: {
    title: 'Concrete Cypher',
    artist: 'Westside Bounce · G-Funk',
    durationSec: 40,
    bpm: 102,
    sourceType: 'builtin',
    provider: 'builtin',
    builtinKey: 'cypher',
    artworkUrl: '/src/assets/images/cover_concrete_cypher_1795418328402.jpg',
  },
  lofi: {
    title: 'Late Night Lo-Fi',
    artist: 'Tape Deck 404 · Chill Hop',
    durationSec: 40,
    bpm: 82,
    sourceType: 'builtin',
    provider: 'builtin',
    builtinKey: 'lofi',
    artworkUrl: '/src/assets/images/cover_lofi_tape_1795551465579.jpg',
  },
  drill: {
    title: 'Southside Stunt',
    artist: 'Block 808 · Heavy Drill',
    durationSec: 40,
    bpm: 144,
    sourceType: 'builtin',
    provider: 'builtin',
    builtinKey: 'drill',
    artworkUrl: '/src/assets/images/cover_southside_drill_1795551465534.jpg',
  },
  golden: {
    title: 'Golden Era Tape',
    artist: 'Rooftop Sessions · Neo-Soul',
    durationSec: 40,
    bpm: 96,
    sourceType: 'builtin',
    provider: 'builtin',
    builtinKey: 'golden',
    artworkUrl: '/src/assets/images/cover_golden_soul_1795551466591.jpg',
  },
};

function createDefaultQueue(): Track[] {
  const now = Date.now();
  return (Object.keys(BUILTIN_CATALOG) as Array<keyof typeof BUILTIN_CATALOG>).map((key, idx) => ({
    ...BUILTIN_CATALOG[key],
    slideUrls: BUILTIN_CATALOG[key].artworkUrl ? [BUILTIN_CATALOG[key].artworkUrl] : [],
    id: `builtin-${key}`,
    addedBy: 'Beat Crate',
    addedByDeviceId: 'system',
    votes: [],
    addedAt: now + idx,
  }));
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function normalizeRoomCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
}

async function generateUniqueRoomCode(): Promise<string> {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 12; attempt += 1) {
    let code = '';
    for (let i = 0; i < 6; i += 1) {
      code += alphabet[crypto.randomInt(0, alphabet.length)];
    }
    if (rooms.has(code)) continue;
    const existing = await loadRoom(code);
    if (!existing) return code;
  }
  throw new Error('Unable to allocate a unique room code. Please try again.');
}

function hashPassword(password: string): { salt: string; hash: string } {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function signRoomCookie(roomId: string, deviceId = '*'): string {
  const payload = `${roomId}:${deviceId}`;
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

export function verifyRoomCookie(token: string, roomId: string): boolean {
  if (!token || !roomId) return false;
  const dotIdx = token.lastIndexOf('.');
  if (dotIdx <= 0) return false;
  const payload = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  const [tokenRoom] = payload.split(':');
  if (tokenRoom !== roomId) return false;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expectedSig, 'hex'));
  } catch {
    return false;
  }
}

export function signDeviceUploadToken(roomId: string, deviceId: string): string {
  const payload = `upload:${roomId}:${deviceId}`;
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

export function verifyDeviceUploadToken(token: string, roomId: string, deviceId: string): boolean {
  if (!token || !roomId || !deviceId) return false;
  const dotIdx = token.lastIndexOf('.');
  if (dotIdx <= 0) return false;
  const payload = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (payload !== `upload:${roomId}:${deviceId}`) return false;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expectedSig, 'hex'));
  } catch {
    return false;
  }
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

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      out[k] = safeDecode(v);
    }
  }
  return out;
}

function isHttpsRequest(req: express.Request): boolean {
  const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return req.secure || fwdProto === 'https';
}

function getRoomCookieOptions(req: express.Request): express.CookieOptions {
  if (isHttpsRequest(req)) {
    return {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      partitioned: true,
      maxAge: 12 * 60 * 60 * 1000,
    };
  }
  return {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 12 * 60 * 60 * 1000,
  };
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

function createRoomRecord(options: {
  roomId: string;
  roomName: string;
  visibility: RoomVisibility;
  password: string;
  maxCapacity: number;
  controlMode: ControlMode;
}): InternalRoomRecord {
  const now = Date.now();
  const roomId = normalizeRoomCode(options.roomId);
  const cleanName = options.roomName.trim().slice(0, 48) || `Room ${roomId}`;
  const cleanPassword = options.password.trim();
  const hashed = cleanPassword.length > 0 ? hashPassword(cleanPassword) : null;

  const state: RoomState = {
    roomId,
    roomName: cleanName,
    visibility: options.visibility,
    hasPassword: Boolean(hashed),
    maxCapacity: options.maxCapacity,
    controlMode: options.controlMode,
    hostDeviceId: '',
    queue: createDefaultQueue(),
    currentTrackIndex: 0,
    isPlaying: false,
    anchorServerTime: now,
    anchorPositionSec: 0,
    devices: [],
    chat: [
      {
        id: crypto.randomUUID(),
        deviceId: 'system',
        senderName: 'SyncBeats',
        text: `${cleanName} opened. Share code ${roomId} to sync additional speakers.`,
        timestamp: now,
        system: true,
      },
    ],
    updatedAt: now,
  };

  return {
    state,
    passwordSalt: hashed?.salt ?? null,
    passwordHash: hashed?.hash ?? null,
    kickedDeviceIds: new Set(),
    disconnectTimers: new Map(),
    emptySince: now,
  };
}

function appendSystemChat(room: RoomState, text: string) {
  room.chat.push({
    id: crypto.randomUUID(),
    deviceId: 'system',
    senderName: 'SyncBeats',
    text,
    timestamp: Date.now(),
    system: true,
  });
  if (room.chat.length > MAX_CHAT_HISTORY) {
    room.chat = room.chat.slice(-MAX_CHAT_HISTORY);
  }
}

function computeCurrentPositionSec(room: RoomState, now = Date.now()): number {
  const currentTrack = room.queue[room.currentTrackIndex];
  const duration = currentTrack ? currentTrack.durationSec : 0;
  if (!room.isPlaying) {
    return Math.max(0, Math.min(duration || room.anchorPositionSec, room.anchorPositionSec));
  }
  const elapsed = Math.max(0, (now - room.anchorServerTime) / 1000);
  const pos = room.anchorPositionSec + elapsed;
  if (duration > 0 && pos >= duration) {
    return pos % duration;
  }
  return Math.max(0, pos);
}

function reorderUpcomingByVotes(room: RoomState) {
  if (room.queue.length <= 1) return;
  const activeIdx = Math.max(0, Math.min(room.currentTrackIndex, room.queue.length - 1));
  const head = room.queue.slice(0, activeIdx + 1);
  const upcoming = room.queue.slice(activeIdx + 1);
  upcoming.sort((a, b) => {
    const voteDiff = b.votes.length - a.votes.length;
    if (voteDiff !== 0) return voteDiff;
    return a.addedAt - b.addedAt;
  });
  room.queue = [...head, ...upcoming];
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

async function parseProviderTrackFromUrl(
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

export function sendJson(ws: WebSocket, payload: ServerWsMessage) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function broadcastRoomState(room: RoomState) {
  const sockets = roomSockets.get(room.roomId);
  if (!sockets) return;
  for (const client of sockets) {
    const meta = socketMeta.get(client);
    const deviceId = meta?.deviceId ?? '';
    sendJson(client, {
      type: 'room:state',
      state: room,
      yourDeviceId: deviceId,
      yourUploadToken: deviceId ? signDeviceUploadToken(room.roomId, deviceId) : undefined,
    });
  }
}

export function finalizeDeviceRemoval(record: InternalRoomRecord, deviceId: string, reasonText: string) {
  const room = record.state;
  const target = room.devices.find((d) => d.id === deviceId);
  if (!target) return;

  room.devices = room.devices.filter((d) => d.id !== deviceId);
  if (room.hostDeviceId === deviceId) {
    const nextHost = room.devices.find((d) => d.online) ?? room.devices[0];
    room.hostDeviceId = nextHost?.id ?? '';
    room.devices = room.devices.map((d) => ({
      ...d,
      isHost: d.id === room.hostDeviceId,
    }));
    if (nextHost) {
      appendSystemChat(room, `${target.name} ${reasonText}. Host transferred to ${nextHost.name}.`);
    } else {
      appendSystemChat(room, `${target.name} ${reasonText}.`);
    }
  } else {
    appendSystemChat(room, `${target.name} ${reasonText}.`);
  }

  if (room.devices.length === 0) {
    record.emptySince = Date.now();
    room.isPlaying = false;
  }

  room.updatedAt = Date.now();
  broadcastRoomState(room);
  void saveRoom(record).catch((err) => {
    console.error(`[store] Failed persisting room ${room.roomId}:`, err instanceof Error ? err.message : String(err));
  });
}

export function handleSocketDisconnect(ws: WebSocket, explicitLeave: boolean) {
  const meta = socketMeta.get(ws);
  if (!meta || !meta.roomId || !meta.deviceId) return;

  const { roomId, deviceId } = meta;
  const sockets = roomSockets.get(roomId);
  if (sockets) {
    sockets.delete(ws);
    if (sockets.size === 0) {
      roomSockets.delete(roomId);
    }
  }

  meta.roomId = null;
  meta.deviceId = null;

  const record = rooms.get(roomId);
  if (!record) return;
  const room = record.state;

  const stillConnectedElsewhere = Array.from(roomSockets.get(roomId) ?? []).some(
    (other) => socketMeta.get(other)?.deviceId === deviceId,
  );
  if (stillConnectedElsewhere) return;

  if (explicitLeave) {
    const existingTimer = record.disconnectTimers.get(deviceId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      record.disconnectTimers.delete(deviceId);
    }
    finalizeDeviceRemoval(record, deviceId, 'left the room');
    return;
  }

  const device = room.devices.find((d) => d.id === deviceId);
  if (device) {
    device.online = false;
    device.lastSeenAt = Date.now();
    room.updatedAt = Date.now();
    broadcastRoomState(room);
    void saveRoom(record).catch((err) => {
      console.error(`[store] Failed persisting disconnect for ${roomId}:`, err instanceof Error ? err.message : String(err));
    });

    const existingTimer = record.disconnectTimers.get(deviceId);
    if (existingTimer) clearTimeout(existingTimer);

    const timer = setTimeout(() => {
      record.disconnectTimers.delete(deviceId);
      const currentRecord = rooms.get(roomId);
      if (!currentRecord) return;
      const dev = currentRecord.state.devices.find((d) => d.id === deviceId);
      if (dev && !dev.online) {
        finalizeDeviceRemoval(currentRecord, deviceId, 'disconnected');
      }
    }, DISCONNECT_GRACE_MS);

    record.disconnectTimers.set(deviceId, timer);
  }
}

export function syncAdvanceRoomPlayback(record: InternalRoomRecord, now = Date.now()): boolean {
  const room = record.state;
  if (!room.isPlaying || room.queue.length === 0) return false;
  if (now < room.anchorServerTime) return false;

  const currentTrack = room.queue[room.currentTrackIndex];
  if (!currentTrack || currentTrack.durationSec <= 0) return false;

  const elapsedSec = (now - room.anchorServerTime) / 1000;
  const currentPosSec = room.anchorPositionSec + elapsedSec;
  if (currentPosSec < currentTrack.durationSec + 0.35) return false;

  const nextIdx = (room.currentTrackIndex + 1) % room.queue.length;
  room.currentTrackIndex = nextIdx;
  if (room.queue[nextIdx]) {
    room.queue[nextIdx].votes = [];
  }
  room.anchorPositionSec = 0;
  room.anchorServerTime = now + SCHEDULE_LEAD_MS;
  room.updatedAt = now;
  return true;
}

export function advancePlayingRooms() {
  const now = Date.now();
  for (const record of rooms.values()) {
    if (syncAdvanceRoomPlayback(record, now)) {
      broadcastRoomState(record.state);
      void saveRoom(record).catch((err) => {
        console.error(`[store] Playback advance persist error:`, err instanceof Error ? err.message : String(err));
      });
    }
  }
}

export function cleanupExpiredState() {
  const now = Date.now();
  for (const [roomId, record] of rooms.entries()) {
    if (record.state.devices.length === 0 && record.emptySince && now - record.emptySince > EMPTY_ROOM_TTL_MS) {
      void deleteRoom(roomId);
    }
  }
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

export function joinRoomDevice(
  record: InternalRoomRecord,
  options: {
    deviceId?: string;
    deviceName?: string;
    platform?: string;
    password?: string;
    authToken?: string;
    cookieAuthorized: boolean;
  },
): { error?: { code: string; message: string; status: number }; deviceId?: string } {
  const code = record.state.roomId;
  const deviceId = String(options.deviceId || '').trim().slice(0, 64) || crypto.randomUUID();

  if (record.kickedDeviceIds.has(deviceId)) {
    return {
      error: {
        code: 'ROOM_KICKED',
        message: 'You were removed from this room by the host.',
        status: 403,
      },
    };
  }

  if (record.state.hasPassword && record.passwordSalt && record.passwordHash) {
    const tokenOk = typeof options.authToken === 'string' && verifyRoomCookie(options.authToken, code);
    const passwordOk =
      typeof options.password === 'string' &&
      verifyPassword(options.password, record.passwordSalt, record.passwordHash);
    if (!options.cookieAuthorized && !tokenOk && !passwordOk) {
      return {
        error: {
          code: 'PASSWORD_REQUIRED',
          message: 'This room is password-protected.',
          status: 401,
        },
      };
    }
  }

  const room = record.state;
  const existingIdx = room.devices.findIndex((d) => d.id === deviceId);

  if (existingIdx === -1 && room.devices.length >= room.maxCapacity) {
    return {
      error: {
        code: 'ROOM_FULL',
        message: `Room "${code}" is at full capacity (${room.maxCapacity} speakers).`,
        status: 403,
      },
    };
  }

  const pendingTimer = record.disconnectTimers.get(deviceId);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    record.disconnectTimers.delete(deviceId);
  }

  record.emptySince = null;

  if (!room.hostDeviceId || room.devices.length === 0) {
    room.hostDeviceId = deviceId;
  }

  const cleanName = String(options.deviceName || '').trim().slice(0, 40) || 'Browser Speaker';
  const cleanPlatform = String(options.platform || '').trim().slice(0, 32) || 'Web';
  const now = Date.now();

  const deviceEntry: RoomDevice = {
    id: deviceId,
    name: cleanName,
    platform: cleanPlatform,
    rttMs: existingIdx >= 0 ? room.devices[existingIdx].rttMs : 14,
    offsetMs: existingIdx >= 0 ? room.devices[existingIdx].offsetMs : 0,
    driftMs: existingIdx >= 0 ? room.devices[existingIdx].driftMs : 0,
    audioReady: existingIdx >= 0 ? room.devices[existingIdx].audioReady : false,
    isHost: room.hostDeviceId === deviceId,
    online: true,
    joinedAt: existingIdx >= 0 ? room.devices[existingIdx].joinedAt : now,
    lastSeenAt: now,
  };

  if (existingIdx >= 0) {
    room.devices[existingIdx] = deviceEntry;
  } else {
    room.devices.push(deviceEntry);
    appendSystemChat(room, `${cleanName} joined the room.`);
  }

  room.updatedAt = now;
  return { deviceId };
}

export async function processRoomAction(
  record: InternalRoomRecord,
  member: RoomDevice,
  msg: ClientWsMessage,
  rateMeta: { chatTimestamps: number[]; actionTimestamps: number[] },
): Promise<{
  error?: { message: string; status: number; code?: string };
  mutated?: boolean;
  left?: boolean;
}> {
  const room = record.state;
  const now = Date.now();
  const isHost = room.hostDeviceId === member.id;
  const canControlPlayback = room.controlMode === 'collaborative' || isHost;

  if (msg.type === 'device:telemetry') {
    const nextRtt = Math.max(0, Math.min(5000, Math.round(Number(msg.rttMs) || 0)));
    const nextOffset = Math.max(-60000, Math.min(60000, Math.round(Number(msg.offsetMs) || 0)));
    const nextDrift = Math.round((Number(msg.driftMs) || 0) * 10) / 10;
    const nextReady = Boolean(msg.audioReady);

    const changed =
      Math.abs(member.rttMs - nextRtt) >= 5 ||
      Math.abs(member.offsetMs - nextOffset) >= 5 ||
      Math.abs(member.driftMs - nextDrift) >= 0.5 ||
      member.audioReady !== nextReady;

    member.rttMs = nextRtt;
    member.offsetMs = nextOffset;
    member.driftMs = nextDrift;
    member.audioReady = nextReady;
    member.lastSeenAt = now;
    if (changed) {
      room.updatedAt = now;
      return { mutated: true };
    }
    return { mutated: false };
  }

  if (msg.type === 'chat:send') {
    if (isRateLimited(rateMeta.chatTimestamps, 6, 5000)) {
      return { error: { message: 'Slow down — too many chat messages.', status: 429 } };
    }
    const cleanText = String(msg.text || '').trim().slice(0, 400);
    if (!cleanText) return { mutated: false };
    const chatEntry: ChatMessage = {
      id: crypto.randomUUID(),
      deviceId: member.id,
      senderName: member.name,
      text: cleanText,
      timestamp: now,
    };
    room.chat.push(chatEntry);
    if (room.chat.length > MAX_CHAT_HISTORY) {
      room.chat = room.chat.slice(-MAX_CHAT_HISTORY);
    }
    room.updatedAt = now;
    return { mutated: true };
  }

  if (isRateLimited(rateMeta.actionTimestamps, 20, 5000)) {
    return { error: { message: 'Rate limit exceeded. Wait a moment.', status: 429 } };
  }

  switch (msg.type) {
    case 'playback:play': {
      if (!canControlPlayback) {
        return { error: { message: 'Only the host can control playback in this room.', status: 403 } };
      }
      if (room.queue.length === 0) {
        return { error: { message: 'Add a track to the playlist first.', status: 400 } };
      }
      const currentTrack = room.queue[room.currentTrackIndex];
      const maxDuration = currentTrack ? Math.max(0, currentTrack.durationSec - 0.1) : 1000;
      const rawPos =
        typeof msg.positionSec === 'number' && Number.isFinite(msg.positionSec)
          ? msg.positionSec
          : computeCurrentPositionSec(room, now);
      const currentPos = Math.max(0, Math.min(maxDuration, rawPos));
      room.isPlaying = true;
      room.anchorPositionSec = currentPos;
      room.anchorServerTime = now + SCHEDULE_LEAD_MS;
      room.updatedAt = now;
      return { mutated: true };
    }
    case 'playback:pause': {
      if (!canControlPlayback) {
        return { error: { message: 'Only the host can pause playback in this room.', status: 403 } };
      }
      const currentTrack = room.queue[room.currentTrackIndex];
      const maxDuration = currentTrack ? currentTrack.durationSec : 1000;
      const rawPos = Number.isFinite(msg.positionSec)
        ? msg.positionSec
        : computeCurrentPositionSec(room, now);
      const pos = Math.max(0, Math.min(maxDuration, rawPos));
      room.isPlaying = false;
      room.anchorPositionSec = pos;
      room.anchorServerTime = now;
      room.updatedAt = now;
      return { mutated: true };
    }
    case 'playback:seek': {
      if (!canControlPlayback) {
        return { error: { message: 'Only the host can seek in this room.', status: 403 } };
      }
      const currentTrack = room.queue[room.currentTrackIndex];
      const maxDuration = currentTrack ? currentTrack.durationSec : 1000;
      const targetPos = Math.max(0, Math.min(maxDuration, Number(msg.positionSec) || 0));
      room.anchorPositionSec = targetPos;
      room.anchorServerTime = room.isPlaying ? now + SCHEDULE_LEAD_MS : now;
      room.updatedAt = now;
      return { mutated: true };
    }
    case 'queue:select': {
      if (!canControlPlayback) {
        return { error: { message: 'Only the host can switch tracks in this room.', status: 403 } };
      }
      if (msg.index < 0 || msg.index >= room.queue.length) return { mutated: false };
      room.currentTrackIndex = msg.index;
      if (room.queue[msg.index]) {
        room.queue[msg.index].votes = [];
      }
      room.anchorPositionSec = 0;
      room.isPlaying = msg.autoPlay ?? true;
      room.anchorServerTime = room.isPlaying ? now + SCHEDULE_LEAD_MS : now;
      room.updatedAt = now;
      return { mutated: true };
    }
    case 'queue:add_builtin': {
      if (room.controlMode === 'host_only' && !isHost) {
        return { error: { message: 'Only the host can add tracks in host-only mode.', status: 403 } };
      }
      const preset = BUILTIN_CATALOG[msg.builtinKey];
      if (!preset) return { mutated: false };
      const dup = room.queue.some((t) => t.builtinKey === msg.builtinKey);
      if (dup) {
        return { error: { message: `"${preset.title}" is already in the playlist.`, status: 409 } };
      }
      const newTrack: Track = {
        ...preset,
        slideUrls: preset.artworkUrl ? [preset.artworkUrl] : [],
        id: `builtin-${msg.builtinKey}-${now}`,
        addedBy: member.name,
        addedByDeviceId: member.id,
        votes: [],
        addedAt: now,
      };
      room.queue.push(newTrack);
      reorderUpcomingByVotes(room);
      appendSystemChat(room, `${member.name} added "${newTrack.title}".`);
      room.updatedAt = now;
      return { mutated: true };
    }
    case 'queue:add_url': {
      if (room.controlMode === 'host_only' && !isHost) {
        return { error: { message: 'Only the host can add tracks in host-only mode.', status: 403 } };
      }
      const result = await parseProviderTrackFromUrl(
        msg.url,
        member.name,
        member.id,
        msg.title,
        msg.artist,
      );
      const latestRecord = rooms.get(room.roomId) ?? record;
      const latestRoom = latestRecord.state;
      if (!latestRoom.devices.some((d) => d.id === member.id)) {
        return { mutated: false };
      }
      if (result.error || !result.track) {
        return { error: { message: result.error || 'Unsupported track URL.', status: 400 } };
      }
      const candidate = result.track;
      const isDup = latestRoom.queue.some(
        (t) =>
          (candidate.youtubeId && t.youtubeId === candidate.youtubeId) ||
          (candidate.externalUrl && t.externalUrl === candidate.externalUrl),
      );
      if (isDup) {
        return { error: { message: 'That track is already in the playlist.', status: 409 } };
      }
      latestRoom.queue.push(candidate);
      reorderUpcomingByVotes(latestRoom);
      appendSystemChat(latestRoom, `${member.name} added "${candidate.title}".`);
      latestRoom.updatedAt = Date.now();
      return { mutated: true };
    }
    case 'queue:vote': {
      const idx = room.queue.findIndex((t) => t.id === msg.trackId);
      if (idx === -1) return { mutated: false };
      if (idx === room.currentTrackIndex) {
        return { error: { message: 'Cannot vote on the currently playing track.', status: 400 } };
      }
      const track = room.queue[idx];
      const existingVote = track.votes.indexOf(member.id);
      if (existingVote >= 0) {
        track.votes.splice(existingVote, 1);
      } else {
        track.votes.push(member.id);
      }
      reorderUpcomingByVotes(room);
      room.updatedAt = now;
      return { mutated: true };
    }
    case 'queue:remove': {
      const idx = room.queue.findIndex((t) => t.id === msg.trackId);
      if (idx === -1) return { mutated: false };
      const targetTrack = room.queue[idx];
      const canRemove =
        isHost || (room.controlMode === 'collaborative' && targetTrack.addedByDeviceId === member.id);
      if (!canRemove) {
        return {
          error: {
            message: 'You can only remove songs you added (or ask the host).',
            status: 403,
          },
        };
      }

      const [removedTrack] = room.queue.splice(idx, 1);
      if (removedTrack) {
        cleanupUnusedRoomMedia([removedTrack], room.queue);
      }
      if (room.queue.length === 0) {
        room.currentTrackIndex = 0;
        room.isPlaying = false;
        room.anchorPositionSec = 0;
        room.anchorServerTime = now;
      } else if (idx === room.currentTrackIndex) {
        room.currentTrackIndex = Math.min(idx, room.queue.length - 1);
        room.anchorPositionSec = 0;
        room.anchorServerTime = room.isPlaying ? now + SCHEDULE_LEAD_MS : now;
      } else if (idx < room.currentTrackIndex) {
        room.currentTrackIndex -= 1;
      }
      room.updatedAt = now;
      return { mutated: true };
    }
    case 'track:duration': {
      if (!canControlPlayback) return { mutated: false };
      const targetTrack = room.queue.find((t) => t.id === msg.trackId);
      if (!targetTrack || targetTrack.sourceType === 'builtin') return { mutated: false };
      const dur = Math.round(Number(msg.durationSec) || 0);
      if (!Number.isFinite(dur) || dur < 5 || dur > 14400) return { mutated: false };
      if (Math.abs(targetTrack.durationSec - dur) < 2) return { mutated: false };
      targetTrack.durationSec = dur;
      room.updatedAt = now;
      return { mutated: true };
    }
    case 'device:rename': {
      const clean = String(msg.name || '').trim().slice(0, 40);
      if (!clean) return { mutated: false };
      member.name = clean;
      room.updatedAt = now;
      return { mutated: true };
    }
    case 'host:transfer': {
      if (!isHost) {
        return { error: { message: 'Only the current host can transfer host role.', status: 403 } };
      }
      const target = room.devices.find((d) => d.id === msg.targetDeviceId);
      if (!target || target.id === member.id) return { mutated: false };
      room.hostDeviceId = target.id;
      room.devices = room.devices.map((d) => ({ ...d, isHost: d.id === target.id }));
      appendSystemChat(room, `${member.name} transferred host permissions to ${target.name}.`);
      room.updatedAt = now;
      return { mutated: true };
    }
    case 'member:kick': {
      if (!isHost) {
        return { error: { message: 'Only the host can remove members.', status: 403 } };
      }
      if (msg.targetDeviceId === member.id) return { mutated: false };
      const target = room.devices.find((d) => d.id === msg.targetDeviceId);
      if (!target) return { mutated: false };

      record.kickedDeviceIds.add(target.id);
      const sockets = roomSockets.get(room.roomId);
      if (sockets) {
        for (const client of sockets) {
          const clientMeta = socketMeta.get(client);
          if (clientMeta?.deviceId === target.id) {
            sendJson(client, {
              type: 'room:kicked',
              reason: `You were removed from ${room.roomName} by the host.`,
            });
            clientMeta.roomId = null;
            clientMeta.deviceId = null;
            sockets.delete(client);
          }
        }
      }
      finalizeDeviceRemoval(record, target.id, 'was removed by the host');
      return { mutated: false };
    }
    case 'room:settings': {
      if (!isHost) {
        return { error: { message: 'Only the host can change room settings.', status: 403 } };
      }
      if (msg.controlMode === 'collaborative' || msg.controlMode === 'host_only') {
        room.controlMode = msg.controlMode;
        appendSystemChat(
          room,
          `Control mode set to ${msg.controlMode === 'host_only' ? 'Host-Only' : 'Collaborative'}.`,
        );
      }
      if (typeof msg.maxCapacity === 'number' && Number.isFinite(msg.maxCapacity)) {
        room.maxCapacity = Math.max(room.devices.length, Math.min(50, Math.round(msg.maxCapacity)));
      }
      if (typeof msg.roomName === 'string' && msg.roomName.trim()) {
        room.roomName = msg.roomName.trim().slice(0, 48);
      }
      room.updatedAt = now;
      return { mutated: true };
    }
    case 'room:leave': {
      finalizeDeviceRemoval(record, member.id, 'left the room');
      return { left: true };
    }
    default:
      return { mutated: false };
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
      'Content-Type, X-Requested-With, X-Request-Id, X-Device-Id, X-Device-Token, X-Track-Title, X-Track-Artist, X-Added-By, X-Track-Duration, X-Room-Auth',
    );
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id');
  }

  if (!originAllowed && (req.method === 'OPTIONS' || req.method !== 'GET' && req.method !== 'HEAD')) {
    res.status(403).json({ error: 'Origin not allowed by CORS policy.', code: 'CORS_FORBIDDEN', requestId });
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
    activeRooms: rooms.size,
    storeKind: getStoreKind(),
    sharedStore: isSharedStoreConfigured(),
    websocketSupported: !process.env.VERCEL,
  });
});

app.get('/api/rooms', async (req: RequestWithId, res, next) => {
  try {
    const allRecords = await listAllRooms();
    const list: PublicRoomSummary[] = [];
    for (const record of allRecords) {
      const r = record.state;
      if (r.visibility !== 'public') continue;
      const activeTrack = r.queue[r.currentTrackIndex];
      list.push({
        roomId: r.roomId,
        roomName: r.roomName,
        visibility: r.visibility,
        hasPassword: r.hasPassword,
        memberCount: r.devices.filter((d) => d.online).length,
        maxCapacity: r.maxCapacity,
        isPlaying: r.isPlaying,
        currentTrackTitle: activeTrack?.title ?? 'No Track',
        controlMode: r.controlMode,
      });
    }
    list.sort((a, b) => b.memberCount - a.memberCount);
    res.json({ rooms: list.slice(0, 24) });
  } catch (err) {
    console.error(`[req:${req.requestId}] Failed listing rooms:`, err instanceof Error ? err.message : String(err));
    next(Object.assign(new Error('Room directory temporarily unavailable.'), { status: 503, code: 'STORE_UNAVAILABLE' }));
  }
});

app.post('/api/rooms', async (req: RequestWithId, res, next) => {
  const requestId = req.requestId || crypto.randomUUID();
  try {
    const clientIp = getClientIp(req);
    if (checkIpRateLimit(clientIp, 'create_room', 12, 60_000)) {
      res.status(429).json({
        error: 'Too many rooms created. Please wait a minute.',
        code: 'RATE_LIMITED',
        requestId,
      });
      return;
    }

    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      res.status(400).json({
        error: 'Invalid room creation payload.',
        code: 'INVALID_PAYLOAD',
        requestId,
      });
      return;
    }

    const body = req.body as {
      roomName?: unknown;
      visibility?: unknown;
      password?: unknown;
      maxCapacity?: unknown;
      controlMode?: unknown;
    };

    if (body.roomName !== undefined && typeof body.roomName !== 'string') {
      res.status(400).json({ error: 'Session name must be text.', code: 'INVALID_ROOM_NAME', requestId });
      return;
    }
    if (body.visibility !== undefined && body.visibility !== 'public' && body.visibility !== 'private') {
      res.status(400).json({ error: 'Room visibility must be public or private.', code: 'INVALID_VISIBILITY', requestId });
      return;
    }
    if (
      body.controlMode !== undefined &&
      body.controlMode !== 'collaborative' &&
      body.controlMode !== 'host_only'
    ) {
      res.status(400).json({ error: 'Invalid control mode.', code: 'INVALID_CONTROL_MODE', requestId });
      return;
    }
    if (body.password !== undefined && typeof body.password !== 'string') {
      res.status(400).json({ error: 'Room password must be text.', code: 'INVALID_PASSWORD', requestId });
      return;
    }

    let maxCapacity = 16;
    if (body.maxCapacity !== undefined) {
      const parsedCap = Number(body.maxCapacity);
      if (!Number.isFinite(parsedCap) || parsedCap < 2 || parsedCap > 50) {
        res.status(400).json({
          error: 'Max speakers must be a number between 2 and 50.',
          code: 'INVALID_CAPACITY',
          requestId,
        });
        return;
      }
      maxCapacity = Math.round(parsedCap);
    }

    if (rooms.size >= 500) {
      res.status(503).json({
        error: 'Server is at active room capacity. Try again shortly.',
        code: 'SERVER_CAPACITY',
        requestId,
      });
      return;
    }

    const roomId = await generateUniqueRoomCode();
    const record = createRoomRecord({
      roomId,
      roomName: (body.roomName as string | undefined) ?? '',
      visibility: (body.visibility as RoomVisibility | undefined) ?? 'public',
      password: ((body.password as string | undefined) ?? '').slice(0, 64),
      maxCapacity,
      controlMode: (body.controlMode as ControlMode | undefined) ?? 'collaborative',
    });

    await saveRoom(record);

    let authToken: string | undefined;
    if (record.state.hasPassword) {
      authToken = signRoomCookie(record.state.roomId);
      res.cookie(`sb_auth_${record.state.roomId}`, authToken, getRoomCookieOptions(req));
    }

    res.status(201).json({
      roomId: record.state.roomId,
      roomName: record.state.roomName,
      visibility: record.state.visibility,
      hasPassword: record.state.hasPassword,
      maxCapacity: record.state.maxCapacity,
      controlMode: record.state.controlMode,
      ...(authToken ? { authToken } : {}),
    });
  } catch (err) {
    console.error(`[req:${requestId}] Room creation failed:`, err instanceof Error ? err.message : String(err));
    next(
      Object.assign(
        new Error('Unable to save room state right now. Please try again shortly.'),
        { status: 503, code: 'STORE_UNAVAILABLE' },
      ),
    );
  }
});

app.get('/api/rooms/:roomId', async (req: RequestWithId, res, next) => {
  const requestId = req.requestId || crypto.randomUUID();
  try {
    const code = normalizeRoomCode(req.params.roomId);
    if (code.length < 4) {
      res.status(400).json({
        error: 'Room code must be 4–10 alphanumeric characters.',
        code: 'INVALID_ROOM',
        requestId,
      });
      return;
    }
    const record = await loadRoom(code);
    if (!record) {
      res.status(404).json({
        error: `Room "${code}" was not found or has expired.`,
        code: 'ROOM_NOT_FOUND',
        roomId: code,
        requestId,
      });
      return;
    }
    const r = record.state;
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[`sb_auth_${code}`];
    const headerToken = String(req.header('x-room-auth') || '');
    const authorized =
      !r.hasPassword ||
      (cookieToken ? verifyRoomCookie(cookieToken, code) : false) ||
      (headerToken ? verifyRoomCookie(headerToken, code) : false);

    res.json({
      roomId: r.roomId,
      roomName: r.roomName,
      visibility: r.visibility,
      hasPassword: r.hasPassword,
      authorized,
      memberCount: r.devices.filter((d) => d.online).length,
      maxCapacity: r.maxCapacity,
      isPlaying: r.isPlaying,
      controlMode: r.controlMode,
    });
  } catch (err) {
    console.error(`[req:${requestId}] Failed reading room:`, err instanceof Error ? err.message : String(err));
    next(Object.assign(new Error('Unable to look up room right now.'), { status: 503, code: 'STORE_UNAVAILABLE' }));
  }
});

app.post('/api/rooms/:roomId/verify', async (req: RequestWithId, res, next) => {
  const requestId = req.requestId || crypto.randomUUID();
  try {
    const clientIp = getClientIp(req);
    if (checkIpRateLimit(clientIp, 'verify_room', 12, 60_000)) {
      res.status(429).json({
        error: 'Too many password attempts. Please wait a minute.',
        code: 'RATE_LIMITED',
        requestId,
      });
      return;
    }

    const code = normalizeRoomCode(req.params.roomId);
    const record = await loadRoom(code);
    if (!record) {
      res.status(404).json({
        error: `Room "${code}" was not found or has expired.`,
        code: 'ROOM_NOT_FOUND',
        requestId,
      });
      return;
    }

    if (record.state.devices.length >= record.state.maxCapacity) {
      res.status(403).json({
        error: `Room "${code}" is at full capacity (${record.state.maxCapacity} speakers).`,
        code: 'ROOM_FULL',
        requestId,
      });
      return;
    }

    if (record.state.hasPassword && record.passwordSalt && record.passwordHash) {
      const provided = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!verifyPassword(provided, record.passwordSalt, record.passwordHash)) {
        res.status(401).json({
          error: 'Incorrect room password.',
          code: 'INVALID_PASSWORD',
          requestId,
        });
        return;
      }
    }

    const authToken = signRoomCookie(code);
    res.cookie(`sb_auth_${code}`, authToken, getRoomCookieOptions(req));

    res.json({ authorized: true, roomId: code, authToken });
  } catch (err) {
    console.error(`[req:${requestId}] Password verification failed:`, err instanceof Error ? err.message : String(err));
    next(Object.assign(new Error('Unable to verify password right now.'), { status: 503, code: 'STORE_UNAVAILABLE' }));
  }
});

app.post(
  '/api/rooms/:roomId/upload',
  express.raw({
    type: ['audio/*', 'application/octet-stream'],
    limit: process.env.VERCEL ? '4mb' : '25mb',
  }),
  async (req: RequestWithId, res, next) => {
    const requestId = req.requestId || crypto.randomUUID();
    try {
      const expectedHost = String(req.header('x-forwarded-host') || req.header('host') || '');
      const origin = req.header('origin');
      if (origin && !isAllowedOrigin(origin, expectedHost)) {
        res.status(403).json({ error: 'Cross-origin uploads are not allowed.', code: 'CORS_FORBIDDEN', requestId });
        return;
      }

      const code = normalizeRoomCode(req.params.roomId);
      const record = await loadRoom(code);
      if (!record) {
        res.status(404).json({ error: 'Room not found.', code: 'ROOM_NOT_FOUND', requestId });
        return;
      }

      const uploaderDeviceId = String(req.header('x-device-id') || '').slice(0, 64);
      const uploaderToken = String(req.header('x-device-token') || '');
      if (!verifyDeviceUploadToken(uploaderToken, code, uploaderDeviceId)) {
        res.status(401).json({
          error: 'Valid room member session token is required to upload tracks.',
          code: 'UNAUTHORIZED',
          requestId,
        });
        return;
      }

      if (record.state.hasPassword) {
        const cookies = parseCookies(req.headers.cookie);
        const cookieToken = cookies[`sb_auth_${code}`];
        const headerRoomAuth = String(req.header('x-room-auth') || '');
        const cookieOk = cookieToken ? verifyRoomCookie(cookieToken, code) : false;
        const headerOk = headerRoomAuth ? verifyRoomCookie(headerRoomAuth, code) : false;
        // Also allow verified active device members already admitted into the room
        const activeMember = record.state.devices.some((d) => d.id === uploaderDeviceId && d.online);
        if (!cookieOk && !headerOk && !activeMember) {
          res.status(401).json({
            error: 'Room authentication required to upload tracks.',
            code: 'PASSWORD_REQUIRED',
            requestId,
          });
          return;
        }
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

      const isMember = record.state.devices.some((d) => d.id === uploaderDeviceId && d.online);
      if (!isMember) {
        res.status(403).json({
          error: 'Only active room members can upload tracks.',
          code: 'NOT_A_MEMBER',
          requestId,
        });
        return;
      }

      if (record.state.controlMode === 'host_only' && record.state.hostDeviceId !== uploaderDeviceId) {
        res.status(403).json({
          error: 'Host-only playback mode is active for this room.',
          code: 'HOST_ONLY',
          requestId,
        });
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
        addedByDeviceId: uploaderDeviceId,
        votes: [],
        addedAt: Date.now(),
      };

      record.state.queue.push(newTrack);
      record.state.updatedAt = Date.now();
      appendSystemChat(record.state, `${newTrack.addedBy} uploaded "${newTrack.title}".`);
      broadcastRoomState(record.state);
      await saveRoom(record);

      res.status(201).json({ track: newTrack });
    } catch (err) {
      console.error(`[req:${requestId}] Upload failed:`, err instanceof Error ? err.message : String(err));
      next(err);
    }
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
        error: status >= 500 ? (err.message || 'Internal server error.') : err.message,
        code: err.code || 'INTERNAL_ERROR',
        requestId,
      });
      return;
    }
    next(err);
  },
);

export default app;
