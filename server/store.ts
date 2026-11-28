import type { RoomState, Track } from '../shared/types';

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

function getRedisCredentials(): { url: string; token: string } | null {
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

export function isSharedStoreConfigured(): boolean {
  return getRedisCredentials() !== null;
}

async function redisCommand<T = unknown>(args: Array<string | number>): Promise<T | null> {
  const creds = getRedisCredentials();
  if (!creds) return null;
  try {
    const resp = await fetch(creds.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(2500),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { result?: T };
    return data.result ?? null;
  } catch {
    return null;
  }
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
  const local = rooms.get(roomId);
  if (!isSharedStoreConfigured()) {
    return local;
  }

  const raw = await redisCommand<string>(['GET', `sb:room:${roomId}`]);
  if (!raw) {
    return local;
  }

  try {
    const parsed = JSON.parse(raw) as SerializedRoomRecord;
    const hydrated = deserializeRecord(parsed);
    if (local) {
      hydrated.disconnectTimers = local.disconnectTimers;
      if (local.state.updatedAt > hydrated.state.updatedAt) {
        return local;
      }
    }
    rooms.set(roomId, hydrated);
    return hydrated;
  } catch {
    return local;
  }
}

export async function saveRoom(record: InternalRoomRecord): Promise<void> {
  rooms.set(record.state.roomId, record);
  if (!isSharedStoreConfigured()) return;

  const serialized = JSON.stringify(serializeRecord(record));
  await Promise.all([
    redisCommand(['SET', `sb:room:${record.state.roomId}`, serialized, 'EX', ROOM_TTL_SECONDS]),
    redisCommand(['SADD', PUBLIC_INDEX_KEY, record.state.roomId]),
  ]);
}

export async function deleteRoom(roomId: string): Promise<void> {
  const existing = rooms.get(roomId);
  if (existing) {
    for (const t of existing.disconnectTimers.values()) clearTimeout(t);
    cleanupUnusedRoomMedia(existing.state.queue, []);
    rooms.delete(roomId);
  }
  if (!isSharedStoreConfigured()) return;
  await Promise.all([
    redisCommand(['DEL', `sb:room:${roomId}`]),
    redisCommand(['SREM', PUBLIC_INDEX_KEY, roomId]),
  ]);
}

export async function listAllRooms(): Promise<InternalRoomRecord[]> {
  if (!isSharedStoreConfigured()) {
    return Array.from(rooms.values());
  }

  const ids = await redisCommand<string[]>(['SMEMBERS', PUBLIC_INDEX_KEY]);
  if (!Array.isArray(ids) || ids.length === 0) {
    return Array.from(rooms.values());
  }

  const keys = ids.slice(0, 64).map((id) => `sb:room:${id}`);
  const rawList = await redisCommand<Array<string | null>>(['MGET', ...keys]);
  if (!Array.isArray(rawList)) {
    return Array.from(rooms.values());
  }

  const staleIds: string[] = [];
  rawList.forEach((item, idx) => {
    const roomId = ids[idx];
    if (!item) {
      staleIds.push(roomId);
      return;
    }
    try {
      const parsed = JSON.parse(item) as SerializedRoomRecord;
      const hydrated = deserializeRecord(parsed);
      const local = rooms.get(roomId);
      if (!local || hydrated.state.updatedAt >= local.state.updatedAt) {
        if (local) hydrated.disconnectTimers = local.disconnectTimers;
        rooms.set(roomId, hydrated);
      }
    } catch {
      // ignore malformed entry
    }
  });

  if (staleIds.length > 0) {
    void redisCommand(['SREM', PUBLIC_INDEX_KEY, ...staleIds]);
  }

  return Array.from(rooms.values());
}
