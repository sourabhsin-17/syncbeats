import {
  get,
  onValue,
  ref,
  serverTimestamp,
  set,
  update,
  type Unsubscribe,
} from 'firebase/database';
import type {
  BuiltinBeatKey,
  ControlMode,
  PublicRoomSummary,
  RoomVisibility,
  Track,
} from '../../shared/types';
import { fetchApi, readApiError } from './config';
import {
  ensureFirebaseInitialized,
  ensureSignedIn,
  formatFirebaseError,
  getFirebaseDb,
  isFirebaseConfigured,
} from './firebase';

export const BUILTIN_CATALOG: Record<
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
    slideUrls: ['/src/assets/images/cover_808_afterhours_1795418328427.jpg'],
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
    slideUrls: ['/src/assets/images/cover_boom_bap_1795418328317.jpg'],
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
    slideUrls: ['/src/assets/images/cover_concrete_cypher_1795418328402.jpg'],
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
    slideUrls: ['/src/assets/images/cover_lofi_tape_1795551465579.jpg'],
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
    slideUrls: ['/src/assets/images/cover_southside_drill_1795551465534.jpg'],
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
    slideUrls: ['/src/assets/images/cover_golden_soul_1795551466591.jpg'],
  },
};

export interface CreateRoomInput {
  roomName: string;
  visibility: RoomVisibility;
  password: string;
  maxCapacity: number;
  controlMode: ControlMode;
}

export interface RoomHeaderMeta {
  roomId: string;
  roomName: string;
  visibility: RoomVisibility;
  hasPassword: boolean;
  salt?: string;
  maxCapacity: number;
  ownerUid: string;
  createdAt: number;
}

export function normalizeRoomCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
}

export function detectPlatformLabel(): string {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS Safari';
  if (/Android/i.test(ua)) return 'Android';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Web Browser';
}

export function getDefaultDeviceName(): string {
  const stored = sessionStorage.getItem('syncbeats_device_name');
  if (stored) return stored;
  const platform = detectPlatformLabel();
  const suffix = Math.floor(10 + Math.random() * 89);
  const name = `${platform} Speaker ${suffix}`;
  sessionStorage.setItem('syncbeats_device_name', name);
  return name;
}

function generateCandidateCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < 6; i += 1) {
    code += alphabet[bytes[i] % alphabet.length];
  }
  return code;
}

async function allocateUniqueRoomCode(): Promise<string> {
  const db = getFirebaseDb();
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = generateCandidateCode();
    const snap = await get(ref(db, `roomMeta/${candidate}`));
    if (!snap.exists()) {
      return candidate;
    }
  }
  throw new Error('Could not allocate a unique room code. Please try again.');
}

async function deriveRoomPasswordKey(
  password: string,
  salt?: string,
): Promise<{ salt: string; key: string }> {
  const resp = await fetchApi('/api/rooms/derive-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(salt ? { password, salt } : { password }),
  });
  if (!resp.ok) {
    const errInfo = await readApiError(resp, 'Unable to secure room password.');
    throw new Error(errInfo.message);
  }
  return (await resp.json()) as { salt: string; key: string };
}

export async function createListeningRoom(
  input: CreateRoomInput,
): Promise<{ roomId: string }> {
  const ready = await ensureFirebaseInitialized();
  if (!ready || !isFirebaseConfigured) {
    throw new Error(
      'Firebase Realtime Database is not configured. Add VITE_FIREBASE_* environment variables in Vercel and redeploy.',
    );
  }

  const trimmedName = input.roomName.trim().slice(0, 48);
  if (input.visibility !== 'public' && input.visibility !== 'private') {
    throw new Error('Room visibility must be public or private.');
  }
  if (input.controlMode !== 'collaborative' && input.controlMode !== 'host_only') {
    throw new Error('Invalid auxiliary control mode.');
  }
  const capacity = Math.round(Number(input.maxCapacity));
  if (!Number.isFinite(capacity) || capacity < 2 || capacity > 50) {
    throw new Error('Max speakers must be between 2 and 50.');
  }
  const cleanPassword = input.password.trim();
  if (cleanPassword.length > 64) {
    throw new Error('Room password must be 64 characters or fewer.');
  }

  const user = await ensureSignedIn();
  const db = getFirebaseDb();
  const roomId = await allocateUniqueRoomCode();
  const finalRoomName = trimmedName || `Room ${roomId}`;
  const hasPassword = cleanPassword.length > 0;

  let derived: { salt: string; key: string } | null = null;
  if (hasPassword) {
    derived = await deriveRoomPasswordKey(cleanPassword);
  }

  const now = Date.now();
  const deviceName = getDefaultDeviceName();
  const platform = detectPlatformLabel();

  const defaultQueue: Record<string, Record<string, unknown>> = {};
  (Object.keys(BUILTIN_CATALOG) as BuiltinBeatKey[]).forEach((key, idx) => {
    const trackId = `builtin-${key}`;
    defaultQueue[trackId] = {
      ...BUILTIN_CATALOG[key],
      id: trackId,
      addedBy: 'Beat Crate',
      addedByDeviceId: 'system',
      addedAt: now + idx,
    };
  });

  const welcomeMsgId = `sys-${now}-${Math.random().toString(36).slice(2, 6)}`;
  const firstTrack = BUILTIN_CATALOG.afterhours;

  try {
    // Step 1: Write metadata header, secret verifier (read:false), and public directory entry
    const topUpdates: Record<string, unknown> = {
      [`roomMeta/${roomId}`]: {
        roomId,
        roomName: finalRoomName,
        visibility: input.visibility,
        hasPassword,
        ...(derived ? { salt: derived.salt } : {}),
        maxCapacity: capacity,
        ownerUid: user.uid,
        createdAt: now,
      },
    };

    if (derived) {
      topUpdates[`roomSecrets/${roomId}`] = {
        verifier: derived.key,
        ownerUid: user.uid,
      };
    }

    if (input.visibility === 'public') {
      topUpdates[`roomDirectory/${roomId}`] = {
        roomId,
        roomName: finalRoomName,
        visibility: 'public',
        hasPassword,
        maxCapacity: capacity,
        memberCount: 1,
        isPlaying: false,
        currentTrackTitle: firstTrack.title,
        controlMode: input.controlMode,
        ownerUid: user.uid,
        updatedAt: now,
      };
    }

    await update(ref(db), topUpdates);

    // Step 2: Create full room payload once roomMeta exists (passes RTDB rule verification)
    try {
      await set(ref(db, `rooms/${roomId}`), {
        meta: {
          roomId,
          roomName: finalRoomName,
          visibility: input.visibility,
          hasPassword,
          maxCapacity: capacity,
          controlMode: input.controlMode,
          ownerUid: user.uid,
          hostUid: user.uid,
          updatedAt: now,
        },
        members: {
          [user.uid]: {
            ...(derived ? { proof: derived.key } : {}),
            joinedAt: now,
          },
        },
        slots: {
          '0': {
            uid: user.uid,
            slot: 0,
          },
        },
        devices: {
          [user.uid]: {
            id: user.uid,
            slot: 0,
            name: deviceName,
            platform,
            rttMs: 14,
            offsetMs: 0,
            driftMs: 0,
            audioReady: false,
            isHost: true,
            online: true,
            joinedAt: now,
            lastSeenAt: serverTimestamp(),
          },
        },
        playback: {
          currentTrackId: 'builtin-afterhours',
          isPlaying: false,
          anchorPositionSec: 0,
          anchorServerTime: now,
          version: 1,
          updatedBy: user.uid,
          updatedAt: serverTimestamp(),
        },
        queue: defaultQueue,
        chat: {
          [welcomeMsgId]: {
            id: welcomeMsgId,
            deviceId: user.uid,
            senderName: 'SyncBeats',
            text: `${finalRoomName} opened. Share code ${roomId} to sync additional speakers.`,
            timestamp: now,
            system: true,
          },
        },
      });
    } catch (innerErr) {
      await update(ref(db), {
        [`roomMeta/${roomId}`]: null,
        ...(derived ? { [`roomSecrets/${roomId}`]: null } : {}),
        ...(input.visibility === 'public' ? { [`roomDirectory/${roomId}`]: null } : {}),
      }).catch(() => undefined);
      throw innerErr;
    }

    return { roomId };
  } catch (err) {
    throw new Error(formatFirebaseError(err, 'Could not create listening room in Firebase.'));
  }
}

export async function lookupRoomForJoin(rawCode: string): Promise<{
  meta: RoomHeaderMeta;
  alreadyMember: boolean;
  memberCount: number;
}> {
  const code = normalizeRoomCode(rawCode);
  if (code.length < 4) {
    throw new Error('Enter a valid 4–10 character room code.');
  }

  const user = await ensureSignedIn();
  const db = getFirebaseDb();

  const metaSnap = await get(ref(db, `roomMeta/${code}`));
  if (!metaSnap.exists()) {
    throw new Error(`Room "${code}" was not found or has ended.`);
  }

  const meta = metaSnap.val() as RoomHeaderMeta;
  const memberSnap = await get(ref(db, `rooms/${code}/members/${user.uid}`));
  const alreadyMember = memberSnap.exists();

  let memberCount = 0;
  if (!meta.hasPassword || alreadyMember) {
    const [devicesSnap, slotsSnap] = await Promise.all([
      get(ref(db, `rooms/${code}/devices`)),
      get(ref(db, `rooms/${code}/slots`)),
    ]);
    if (devicesSnap.exists()) {
      const devicesVal = devicesSnap.val() as Record<string, { online?: boolean }>;
      memberCount = Object.entries(devicesVal).filter(
        ([uidKey, dev]) => uidKey !== user.uid && dev?.online === true,
      ).length;
    } else if (slotsSnap.exists()) {
      const slotsVal = slotsSnap.val() as Record<string, { uid?: string }>;
      memberCount = Object.values(slotsVal).filter((s) => s?.uid && s.uid !== user.uid).length;
    }
  } else {
    const dirSnap = await get(ref(db, `roomDirectory/${code}/memberCount`));
    if (dirSnap.exists() && typeof dirSnap.val() === 'number') {
      memberCount = dirSnap.val() as number;
    }
  }

  return { meta, alreadyMember, memberCount };
}

export async function unlockPrivateRoom(roomId: string, password: string): Promise<void> {
  const code = normalizeRoomCode(roomId);
  if (!password.trim()) {
    throw new Error('Enter the room password.');
  }

  const user = await ensureSignedIn();
  const db = getFirebaseDb();

  const metaSnap = await get(ref(db, `roomMeta/${code}`));
  if (!metaSnap.exists()) {
    throw new Error(`Room "${code}" was not found.`);
  }

  const meta = metaSnap.val() as RoomHeaderMeta;
  if (!meta.hasPassword) {
    await set(ref(db, `rooms/${code}/members/${user.uid}`), {
      joinedAt: serverTimestamp(),
    });
    return;
  }

  const { key: proof } = await deriveRoomPasswordKey(password.trim(), meta.salt);
  try {
    await set(ref(db, `rooms/${code}/members/${user.uid}`), {
      proof,
      joinedAt: serverTimestamp(),
    });
  } catch (err) {
    const errCode = (err as { code?: string })?.code || '';
    const msg = err instanceof Error ? err.message : '';
    if (errCode === 'PERMISSION_DENIED' || /permission_denied/i.test(msg)) {
      throw new Error('Incorrect room password.');
    }
    throw new Error(formatFirebaseError(err, 'Unable to verify room password.'));
  }
}

export function subscribePublicRooms(
  onRooms: (rooms: PublicRoomSummary[]) => void,
  onError?: (message: string) => void,
): Unsubscribe {
  let unsubValue: Unsubscribe | null = null;
  let cancelled = false;

  void (async () => {
    try {
      const ready = await ensureFirebaseInitialized();
      if (cancelled) return;
      if (!ready || !isFirebaseConfigured) {
        onRooms([]);
        return;
      }
      await ensureSignedIn();
      if (cancelled) return;
      const db = getFirebaseDb();
      const dirRef = ref(db, 'roomDirectory');
      unsubValue = onValue(
        dirRef,
        (snap) => {
          if (!snap.exists()) {
            onRooms([]);
            return;
          }
          const raw = snap.val() as Record<string, PublicRoomSummary & { updatedAt?: number }>;
          const list: PublicRoomSummary[] = Object.values(raw)
            .filter((r) => r && r.visibility === 'public' && (r.memberCount ?? 0) > 0)
            .map((r) => ({
              roomId: r.roomId,
              roomName: r.roomName,
              visibility: 'public',
              hasPassword: Boolean(r.hasPassword),
              memberCount: Number(r.memberCount || 0),
              maxCapacity: Number(r.maxCapacity || 16),
              isPlaying: Boolean(r.isPlaying),
              currentTrackTitle: r.currentTrackTitle || 'Beat Crate',
              controlMode: r.controlMode === 'host_only' ? 'host_only' : 'collaborative',
            }));
          list.sort((a, b) => b.memberCount - a.memberCount);
          onRooms(list.slice(0, 24));
        },
        (err) => {
          onError?.(formatFirebaseError(err, 'Unable to load public rooms.'));
        },
      );
    } catch (err) {
      onError?.(formatFirebaseError(err, 'Unable to sign in to load live rooms.'));
    }
  })();

  return () => {
    cancelled = true;
    unsubValue?.();
  };
}
