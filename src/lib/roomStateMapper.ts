import type {
  ChatMessage,
  ControlMode,
  MusicProvider,
  RoomDevice,
  RoomState,
  RoomVisibility,
  Track,
} from '../../shared/types';

export interface RawRtdbTrack {
  id: string;
  title: string;
  artist: string;
  durationSec: number;
  bpm: number;
  sourceType: 'builtin' | 'uploaded' | 'external';
  provider: MusicProvider;
  builtinKey?: Track['builtinKey'];
  mediaUrl?: string;
  externalUrl?: string;
  youtubeId?: string;
  artworkUrl?: string;
  slideUrls?: string[];
  addedBy: string;
  addedByDeviceId: string;
  votes?: Record<string, boolean> | string[];
  addedAt: number;
}

export interface RawRtdbDevice {
  id: string;
  slot: number;
  name: string;
  platform: string;
  rttMs?: number;
  offsetMs?: number;
  driftMs?: number;
  audioReady?: boolean;
  isHost?: boolean;
  online: boolean;
  joinedAt: number;
  lastSeenAt?: number;
}

export interface RawRtdbRoom {
  meta?: {
    roomId: string;
    roomName: string;
    visibility: RoomVisibility;
    hasPassword: boolean;
    maxCapacity: number;
    controlMode: ControlMode;
    ownerUid: string;
    hostUid: string;
    updatedAt?: number;
  };
  playback?: {
    currentTrackId: string;
    isPlaying: boolean;
    anchorPositionSec: number;
    anchorServerTime: number;
    version?: number;
    updatedBy?: string;
  };
  slots?: Record<string, { uid?: string; slot?: number }>;
  devices?: Record<string, RawRtdbDevice>;
  queue?: Record<string, RawRtdbTrack>;
  chat?: Record<string, ChatMessage>;
}

export function omitUndefined<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function normalizeVotes(votes: RawRtdbTrack['votes']): string[] {
  if (!votes) return [];
  if (Array.isArray(votes)) {
    return votes.filter((v): v is string => typeof v === 'string' && v.length > 0);
  }
  return Object.entries(votes)
    .filter(([, active]) => Boolean(active))
    .map(([uid]) => uid);
}

export function sortQueueTracks(
  queueMap: Record<string, RawRtdbTrack> | undefined,
  currentTrackId: string | undefined,
): { queue: Track[]; currentTrackIndex: number } {
  if (!queueMap) {
    return { queue: [], currentTrackIndex: 0 };
  }

  const allTracks: Track[] = Object.values(queueMap)
    .filter((t): t is RawRtdbTrack => Boolean(t && t.id && t.title))
    .map((t) => ({
      id: t.id,
      title: t.title,
      artist: t.artist || 'Unknown Artist',
      durationSec: Number(t.durationSec) > 0 ? Number(t.durationSec) : 40,
      bpm: Number(t.bpm) > 0 ? Number(t.bpm) : 120,
      sourceType: t.sourceType,
      provider: t.provider,
      ...(t.builtinKey ? { builtinKey: t.builtinKey } : {}),
      ...(t.mediaUrl ? { mediaUrl: t.mediaUrl } : {}),
      ...(t.externalUrl ? { externalUrl: t.externalUrl } : {}),
      ...(t.youtubeId ? { youtubeId: t.youtubeId } : {}),
      ...(t.artworkUrl ? { artworkUrl: t.artworkUrl } : {}),
      ...(Array.isArray(t.slideUrls) && t.slideUrls.length > 0 ? { slideUrls: t.slideUrls } : {}),
      addedBy: t.addedBy || 'Beat Crate',
      addedByDeviceId: t.addedByDeviceId || 'system',
      votes: normalizeVotes(t.votes),
      addedAt: Number(t.addedAt) || 0,
    }));

  if (allTracks.length === 0) {
    return { queue: [], currentTrackIndex: 0 };
  }

  const activeTrack = currentTrackId
    ? allTracks.find((t) => t.id === currentTrackId)
    : undefined;

  if (!activeTrack) {
    allTracks.sort((a, b) => a.addedAt - b.addedAt);
    return { queue: allTracks, currentTrackIndex: 0 };
  }

  const upcoming = allTracks
    .filter((t) => t.id !== activeTrack.id)
    .sort((a, b) => {
      if (b.votes.length !== a.votes.length) {
        return b.votes.length - a.votes.length;
      }
      return a.addedAt - b.addedAt;
    });

  return {
    queue: [activeTrack, ...upcoming],
    currentTrackIndex: 0,
  };
}

export function mapRtdbRoomToState(
  roomId: string,
  raw: RawRtdbRoom | null | undefined,
): RoomState | null {
  if (!raw || !raw.meta) return null;
  const meta = raw.meta;
  const hostUid = meta.hostUid || meta.ownerUid;

  const { queue, currentTrackIndex } = sortQueueTracks(
    raw.queue,
    raw.playback?.currentTrackId,
  );

  const devices: RoomDevice[] = Object.values(raw.devices || {})
    .filter((d): d is RawRtdbDevice => Boolean(d && d.id))
    .map((d) => ({
      id: d.id,
      name: d.name || 'Speaker',
      platform: d.platform || 'Web Browser',
      rttMs: Number(d.rttMs) || 0,
      offsetMs: Number(d.offsetMs) || 0,
      driftMs: Number(d.driftMs) || 0,
      audioReady: Boolean(d.audioReady),
      isHost: d.id === hostUid,
      online: Boolean(d.online),
      joinedAt: Number(d.joinedAt) || 0,
      lastSeenAt: Number(d.lastSeenAt) || 0,
    }))
    .sort((a, b) => {
      if (a.isHost !== b.isHost) return a.isHost ? -1 : 1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.joinedAt - b.joinedAt;
    });

  const chat: ChatMessage[] = Object.values(raw.chat || {})
    .filter((c): c is ChatMessage => Boolean(c && c.id && c.text))
    .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
    .slice(-120);

  return {
    roomId: meta.roomId || roomId,
    roomName: meta.roomName || `Room ${roomId}`,
    visibility: meta.visibility === 'private' ? 'private' : 'public',
    hasPassword: Boolean(meta.hasPassword),
    maxCapacity: Number(meta.maxCapacity) || 16,
    controlMode: meta.controlMode === 'host_only' ? 'host_only' : 'collaborative',
    hostDeviceId: hostUid,
    queue,
    currentTrackIndex,
    isPlaying: Boolean(raw.playback?.isPlaying) && queue.length > 0,
    anchorServerTime: Number(raw.playback?.anchorServerTime) || Date.now(),
    anchorPositionSec: Math.max(0, Number(raw.playback?.anchorPositionSec) || 0),
    devices,
    chat,
    updatedAt: Number(meta.updatedAt) || Date.now(),
  };
}

export function pickNextHostUid(devices: RoomDevice[], currentHostUid: string): string | null {
  const currentHost = devices.find((d) => d.id === currentHostUid);
  if (currentHost && currentHost.online) {
    return null;
  }
  const onlineCandidates = devices
    .filter((d) => d.online)
    .sort((a, b) => a.joinedAt - b.joinedAt || a.id.localeCompare(b.id));
  return onlineCandidates[0]?.id ?? null;
}

export function findAvailableSlotIndex(
  slots: Record<string, { uid?: string; slot?: number }> | undefined,
  devices: Record<string, { online?: boolean }> | undefined,
  uid: string,
  maxCapacity: number,
): { reuseSlot?: number; freeSlot?: number; evictOfflineSlot?: number } {
  const safeSlots = slots || {};
  const safeDevices = devices || {};

  for (let i = 0; i < maxCapacity; i += 1) {
    if (safeSlots[String(i)]?.uid === uid) {
      return { reuseSlot: i };
    }
  }

  for (let i = 0; i < maxCapacity; i += 1) {
    if (!safeSlots[String(i)]) {
      return { freeSlot: i };
    }
  }

  for (let i = 0; i < maxCapacity; i += 1) {
    const holderUid = safeSlots[String(i)]?.uid;
    if (!holderUid || safeDevices[holderUid]?.online !== true) {
      return { evictOfflineSlot: i };
    }
  }

  return {};
}
