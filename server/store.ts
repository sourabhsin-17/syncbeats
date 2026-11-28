import Redis from 'ioredis';
import type { RoomState, Track } from '../shared/types.js';

export interface UploadedMedia {
  id: string;
  mimeType: string;
  buffer: Buffer;
  createdAt: number;
}

export interface InternalRoomRecord {
  state: RoomState;
  passwordSalt: string | null;
  passwordHash: string | null;
  kickedDeviceIds: Set<string>;
  disconnectTimers: Map<string, ReturnType<typeof setTimeout>>;
  emptySince: number | null;
}

interface SerializedRoomRecord {
  state: RoomState;
  passwordSalt: string | null;
  passwordHash: string | null;
  kickedDeviceIds: string[];
  emptySince: number | null;
}

const ROOM_TTL_SECONDS = 7200;
const PUBLIC_INDEX_KEY = 'sb:rooms:index';

export const rooms = new Map<string, InternalRoomRecord>();
export const uploadedMedia = new Map<string, UploadedMedia>();

let tcpRedisClient: Redis | null = null;
let tcpRedisInitAttempted = false;

function getRestRedisCredentials(): { url: string; token: string } | null {
  const url = (
    process.env.KV_REST_API_URL ||
    process.env.UPSTASH_REDIS_REST_URL ||
    ''
  ).trim();
  const token = (
    process.env.KV_REST_API_TOKEN ||
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    ''
  ).trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ''), token };
}

function getTcpRedisClient(): Redis | null {
  const redisUrl = (process.env.REDIS_URL || '').trim();
  if (!redisUrl) return null;
  if (!tcpRedisInitAttempted) {
    tcpRedisInitAttempted = true;
    tcpRedisClient = new Redis(redisUrl, {
      maxRetriesPerRequest: 2,
      connectTimeout: 4000,
      enableReadyCheck: true,
      lazyConnect: false,
    });
    tcpRedisClient.on('error', (err) => {
      console.error('[store] Redis connection error:', err.message);
    });
  }
  return tcpRedisClient;
}

export function getStoreKind(): 'redis-tcp' | 'redis-rest' | 'memory' {
  if ((process.env.REDIS_URL || '').trim()) return 'redis-tcp';
  if (getRestRedisCredentials()) return 'redis-rest';
  return 'memory';
}

export function isSharedStoreConfigured(): boolean {
  return getStoreKind() !== 'memory';
}

async function restRedisCommand<T = unknown>(args: Array<string | number>): Promise<T> {
  const creds = getRestRedisCredentials();
  if (!creds) {
    throw new Error('REST Redis credentials not configured');
  }
  const resp = await fetch(creds.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${creds.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(3000),
  });
  if (!resp.ok) {
    throw new Error(`REST Redis HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as { result?: T; error?: string };
  if (data.error) {
    throw new Error(data.error);
  }
  return data.result as T;
}

function serializeRecord(record: InternalRoomRecord): SerializedRoomRecord {
  return {
    state: record.state,
    passwordSalt: record.passwordSalt,
    passwordHash: record.passwordHash,
    kickedDeviceIds: Array.from(record.kickedDeviceIds),
    emptySince: record.emptySince,
  };
}

function deserializeRecord(raw: SerializedRoomRecord): InternalRoomRecord {
  return {
    state: raw.state,
    passwordSalt: raw.passwordSalt ?? null,
    passwordHash: raw.passwordHash ?? null,
    kickedDeviceIds: new Set(Array.isArray(raw.kickedDeviceIds) ? raw.kickedDeviceIds : []),
    disconnectTimers: new Map(),
    emptySince: raw.emptySince ?? null,
  };
}

export function cleanupUnusedRoomMedia(tracksToCheck: Track[], activeQueue: Track[]) {
  for (const track of tracksToCheck) {
    if (track.sourceType !== 'uploaded' || !track.mediaUrl?.startsWith('/api/media/')) continue;
    const mediaId = track.mediaUrl.slice('/api/media/'.length);
    if (!mediaId) continue;
    const stillReferencedInRoom = activeQueue.some((t) => t.mediaUrl === track.mediaUrl);
    if (!stillReferencedInRoom) {
      uploadedMedia.delete(mediaId);
    }
  }
}

export async function loadRoom(roomId: string): Promise<InternalRoomRecord | undefined> {
  const kind = getStoreKind();
  if (kind === 'memory') {
    return rooms.get(roomId);
  }

  let raw: string | null = null;
  if (kind === 'redis-tcp') {
    const client = getTcpRedisClient();
    if (!client) throw new Error('Redis client unavailable');
    raw = await client.get(`sb:room:${roomId}`);
  } else {
    raw = await restRedisCommand<string | null>(['GET', `sb:room:${roomId}`]);
  }

  if (!raw) {
    const stale = rooms.get(roomId);
    if (stale) {
      for (const t of stale.disconnectTimers.values()) clearTimeout(t);
      rooms.delete(roomId);
    }
    return undefined;
  }

  const parsed = JSON.parse(raw) as SerializedRoomRecord;
  const hydrated = deserializeRecord(parsed);
  const local = rooms.get(roomId);
  if (local) {
    hydrated.disconnectTimers = local.disconnectTimers;
    if (local.state.updatedAt > hydrated.state.updatedAt) {
      return local;
    }
  }
  rooms.set(roomId, hydrated);
  return hydrated;
}

export async function saveRoom(record: InternalRoomRecord): Promise<void> {
  const kind = getStoreKind();
  if (kind === 'memory') {
    rooms.set(record.state.roomId, record);
    return;
  }

  const serialized = JSON.stringify(serializeRecord(record));
  const key = `sb:room:${record.state.roomId}`;

  if (kind === 'redis-tcp') {
    const client = getTcpRedisClient();
    if (!client) throw new Error('Redis client unavailable');
    await client.multi().set(key, serialized, 'EX', ROOM_TTL_SECONDS).sadd(PUBLIC_INDEX_KEY, record.state.roomId).exec();
  } else {
    await Promise.all([
      restRedisCommand(['SET', key, serialized, 'EX', ROOM_TTL_SECONDS]),
      restRedisCommand(['SADD', PUBLIC_INDEX_KEY, record.state.roomId]),
    ]);
  }

  rooms.set(record.state.roomId, record);
}

export async function deleteRoom(roomId: string): Promise<void> {
  const existing = rooms.get(roomId);
  if (existing) {
    for (const t of existing.disconnectTimers.values()) clearTimeout(t);
    cleanupUnusedRoomMedia(existing.state.queue, []);
    rooms.delete(roomId);
  }

  const kind = getStoreKind();
  if (kind === 'memory') return;

  try {
    if (kind === 'redis-tcp') {
      const client = getTcpRedisClient();
      if (client) {
        await client.multi().del(`sb:room:${roomId}`).srem(PUBLIC_INDEX_KEY, roomId).exec();
      }
    } else {
      await Promise.all([
        restRedisCommand(['DEL', `sb:room:${roomId}`]),
        restRedisCommand(['SREM', PUBLIC_INDEX_KEY, roomId]),
      ]);
    }
  } catch (err) {
    console.error(`[store] Failed deleting expired room ${roomId}:`, err instanceof Error ? err.message : String(err));
  }
}

export async function listAllRooms(): Promise<InternalRoomRecord[]> {
  const kind = getStoreKind();
  if (kind === 'memory') {
    return Array.from(rooms.values());
  }

  let ids: string[] = [];
  let rawList: Array<string | null> = [];

  if (kind === 'redis-tcp') {
    const client = getTcpRedisClient();
    if (!client) throw new Error('Redis client unavailable');
    ids = await client.smembers(PUBLIC_INDEX_KEY);
    if (ids.length === 0) return [];
    const slice = ids.slice(0, 64);
    rawList = await client.mget(...slice.map((id) => `sb:room:${id}`));
  } else {
    ids = (await restRedisCommand<string[]>(['SMEMBERS', PUBLIC_INDEX_KEY])) ?? [];
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const slice = ids.slice(0, 64);
    rawList = (await restRedisCommand<Array<string | null>>(['MGET', ...slice.map((id) => `sb:room:${id}`)])) ?? [];
  }

  const staleIds: string[] = [];
  const result: InternalRoomRecord[] = [];
  const slice = ids.slice(0, 64);

  rawList.forEach((item, idx) => {
    const roomId = slice[idx];
    if (!item) {
      staleIds.push(roomId);
      rooms.delete(roomId);
      return;
    }
    try {
      const parsed = JSON.parse(item) as SerializedRoomRecord;
      const hydrated = deserializeRecord(parsed);
      const local = rooms.get(roomId);
      if (local) {
        hydrated.disconnectTimers = local.disconnectTimers;
      }
      rooms.set(roomId, hydrated);
      result.push(hydrated);
    } catch {
      // Ignore malformed entry
    }
  });

  if (staleIds.length > 0) {
    if (kind === 'redis-tcp') {
      void tcpRedisClient?.srem(PUBLIC_INDEX_KEY, ...staleIds);
    } else {
      void restRedisCommand(['SREM', PUBLIC_INDEX_KEY, ...staleIds]).catch(() => undefined);
    }
  }

  return result;
}

export async function closeStore(): Promise<void> {
  if (tcpRedisClient) {
    try {
      await tcpRedisClient.quit();
    } catch {
      tcpRedisClient.disconnect();
    }
    tcpRedisClient = null;
    tcpRedisInitAttempted = false;
  }
}
