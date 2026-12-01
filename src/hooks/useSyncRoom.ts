import { useCallback, useEffect, useRef, useState } from 'react';
import {
  get,
  onDisconnect,
  onValue,
  ref,
  runTransaction,
  serverTimestamp,
  set,
  update,
  type Unsubscribe,
} from 'firebase/database';
import type { BuiltinBeatKey, ControlMode, RoomState, Track } from '../../shared/types';
import { fetchApi, readApiError } from '../lib/config';
import {
  ensureFirebaseInitialized,
  ensureSignedIn,
  formatFirebaseError,
  getFirebaseDb,
  isFirebaseConfigured,
} from '../lib/firebase';
import {
  BUILTIN_CATALOG,
  detectPlatformLabel,
  getDefaultDeviceName,
  normalizeRoomCode,
  type RoomHeaderMeta,
  unlockPrivateRoom,
} from '../lib/roomService';
import {
  findAvailableSlotIndex,
  mapRtdbRoomToState,
  omitUndefined,
  pickNextHostUid,
  type RawRtdbRoom,
} from '../lib/roomStateMapper';

export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'unavailable';

export function useSyncRoom(rawRoomId: string) {
  const roomId = normalizeRoomCode(rawRoomId);

  const [roomState, setRoomState] = useState<RoomState | null>(null);
  const [connected, setConnected] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [passwordRequired, setPasswordRequired] = useState(false);
  const [kickedReason, setKickedReason] = useState<string | null>(null);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [rttMs, setRttMs] = useState(18);
  const [deviceId, setDeviceId] = useState('');
  const [localDeviceName, setLocalDeviceName] = useState<string>(() => getDefaultDeviceName());

  const roomStateRef = useRef<RoomState | null>(null);
  const rawRoomRef = useRef<RawRtdbRoom | null>(null);
  const deviceIdRef = useRef('');
  const mySlotRef = useRef<number | null>(null);
  const myJoinedAtRef = useRef<number>(Date.now());
  const localDeviceNameRef = useRef(localDeviceName);
  const clockOffsetRef = useRef(0);
  const rttRef = useRef(18);
  const hasConnectedOnceRef = useRef(false);
  const unmountedRef = useRef(false);
  const kickedRef = useRef(false);
  const leavingExplicitlyRef = useRef(false);
  const reclaimingSlotRef = useRef(false);
  const joinGenerationRef = useRef(0);
  const roomUnsubRef = useRef<Unsubscribe | null>(null);
  const kickedUnsubRef = useRef<Unsubscribe | null>(null);
  const connectedUnsubRef = useRef<Unsubscribe | null>(null);
  const offsetUnsubRef = useRef<Unsubscribe | null>(null);

  useEffect(() => {
    localDeviceNameRef.current = localDeviceName;
  }, [localDeviceName]);

  useEffect(() => {
    roomStateRef.current = roomState;
  }, [roomState]);

  const registerDisconnectHandlers = useCallback(
    (targetRoomId: string, uid: string, slot: number) => {
      if (!isFirebaseConfigured) return;
      const db = getFirebaseDb();
      const slotRef = ref(db, `rooms/${targetRoomId}/slots/${slot}`);
      const deviceRef = ref(db, `rooms/${targetRoomId}/devices/${uid}`);
      void onDisconnect(slotRef).remove();
      void onDisconnect(deviceRef).update({
        online: false,
        lastSeenAt: serverTimestamp(),
      });
    },
    [],
  );

  const syncPublicDirectory = useCallback(
    async (partial: Record<string, unknown>) => {
      const state = roomStateRef.current;
      if (!state || state.visibility !== 'public' || !isFirebaseConfigured) return;
      try {
        const db = getFirebaseDb();
        await update(ref(db, `roomDirectory/${state.roomId}`), {
          ...partial,
          updatedAt: Date.now(),
        });
      } catch {
        // Non-critical directory summary update
      }
    },
    [],
  );

  const claimMemberSlot = useCallback(
    async (targetRoomId: string, uid: string, maxCapacity: number): Promise<number | null> => {
      const db = getFirebaseDb();
      const [slotsSnap, devicesSnap] = await Promise.all([
        get(ref(db, `rooms/${targetRoomId}/slots`)),
        get(ref(db, `rooms/${targetRoomId}/devices`)),
      ]);

      const slotsVal = slotsSnap.exists()
        ? (slotsSnap.val() as Record<string, { uid?: string; slot?: number }>)
        : {};
      const devicesVal = devicesSnap.exists()
        ? (devicesSnap.val() as Record<string, { online?: boolean }>)
        : {};

      const candidate = findAvailableSlotIndex(slotsVal, devicesVal, uid, maxCapacity);
      if (candidate.reuseSlot !== undefined) {
        return candidate.reuseSlot;
      }

      if (candidate.freeSlot !== undefined) {
        for (let i = candidate.freeSlot; i < maxCapacity; i += 1) {
          const slotRef = ref(db, `rooms/${targetRoomId}/slots/${i}`);
          const tx = await runTransaction(slotRef, (current) => {
            if (current === null) {
              return { uid, slot: i };
            }
            return undefined;
          });
          if (tx.committed) {
            return i;
          }
        }
      }

      for (let i = 0; i < maxCapacity; i += 1) {
        const curSlotsSnap = await get(ref(db, `rooms/${targetRoomId}/slots/${i}`));
        const curDevicesSnap = await get(ref(db, `rooms/${targetRoomId}/devices`));
        const latestDevices = curDevicesSnap.exists()
          ? (curDevicesSnap.val() as Record<string, { online?: boolean }>)
          : {};
        const holderUid = curSlotsSnap.exists()
          ? (curSlotsSnap.val() as { uid?: string })?.uid
          : undefined;
        if (!holderUid || latestDevices[holderUid]?.online !== true) {
          if (curSlotsSnap.exists()) {
            await set(ref(db, `rooms/${targetRoomId}/slots/${i}`), null);
          }
          const tx = await runTransaction(ref(db, `rooms/${targetRoomId}/slots/${i}`), (current) => {
            if (current === null) {
              return { uid, slot: i };
            }
            return undefined;
          });
          if (tx.committed) {
            return i;
          }
        }
      }

      return null;
    },
    [],
  );

  const attachRoomListeners = useCallback(
    async (gen: number) => {
      if (!isFirebaseConfigured) {
        setConnectionStatus('unavailable');
        setConnected(false);
        setErrorCode('FIREBASE_NOT_CONFIGURED');
        setError(
          'Firebase Realtime Database is not configured. Add VITE_FIREBASE_* environment variables.',
        );
        return;
      }

      if (!roomId || roomId.length < 4) {
        setConnectionStatus('unavailable');
        setErrorCode('INVALID_ROOM');
        setError('Invalid room code.');
        return;
      }

      roomUnsubRef.current?.();
      roomUnsubRef.current = null;
      kickedUnsubRef.current?.();
      kickedUnsubRef.current = null;

      setConnectionStatus('connecting');

      try {
        const user = await ensureSignedIn();
        if (unmountedRef.current || gen !== joinGenerationRef.current) return;

        const uid = user.uid;
        deviceIdRef.current = uid;
        setDeviceId(uid);

        const db = getFirebaseDb();
        const metaSnap = await get(ref(db, `roomMeta/${roomId}`));
        if (unmountedRef.current || gen !== joinGenerationRef.current) return;

        if (!metaSnap.exists()) {
          setConnectionStatus('unavailable');
          setConnected(false);
          setErrorCode('ROOM_NOT_FOUND');
          setError(`Room "${roomId}" was not found or has ended.`);
          return;
        }

        const headerMeta = metaSnap.val() as RoomHeaderMeta;
        const kickedSnap = await get(ref(db, `rooms/${roomId}/kicked/${uid}`));
        if (unmountedRef.current || gen !== joinGenerationRef.current) return;
        if (kickedSnap.exists()) {
          kickedRef.current = true;
          setKickedReason('You were removed from this room by the host.');
          setConnectionStatus('unavailable');
          return;
        }

        const memberSnap = await get(ref(db, `rooms/${roomId}/members/${uid}`));
        if (unmountedRef.current || gen !== joinGenerationRef.current) return;

        if (!memberSnap.exists()) {
          if (headerMeta.hasPassword) {
            setPasswordRequired(true);
            setConnectionStatus('connecting');
            return;
          }
          await set(ref(db, `rooms/${roomId}/members/${uid}`), {
            joinedAt: Date.now(),
          });
        }

        const maxCap = Math.max(2, Math.min(50, Number(headerMeta.maxCapacity) || 16));
        const slot = await claimMemberSlot(roomId, uid, maxCap);
        if (unmountedRef.current || gen !== joinGenerationRef.current) return;

        if (slot === null) {
          setConnectionStatus('unavailable');
          setErrorCode('ROOM_FULL');
          setError(`Room "${roomId}" is full (${maxCap} speakers max).`);
          return;
        }

        mySlotRef.current = slot;

        const existingDeviceSnap = await get(ref(db, `rooms/${roomId}/devices/${uid}`));
        const existingJoinedAt =
          existingDeviceSnap.exists() && typeof existingDeviceSnap.val()?.joinedAt === 'number'
            ? (existingDeviceSnap.val().joinedAt as number)
            : Date.now();
        myJoinedAtRef.current = existingJoinedAt;

        const roomMetaSnap = await get(ref(db, `rooms/${roomId}/meta`));
        const currentHostUid = roomMetaSnap.exists()
          ? String(roomMetaSnap.val()?.hostUid || headerMeta.ownerUid)
          : headerMeta.ownerUid;

        await set(ref(db, `rooms/${roomId}/devices/${uid}`), {
          id: uid,
          slot,
          name: localDeviceNameRef.current,
          platform: detectPlatformLabel(),
          rttMs: rttRef.current,
          offsetMs: clockOffsetRef.current,
          driftMs: 0,
          audioReady: false,
          isHost: currentHostUid === uid,
          online: true,
          joinedAt: existingJoinedAt,
          lastSeenAt: serverTimestamp(),
        });

        registerDisconnectHandlers(roomId, uid, slot);

        kickedUnsubRef.current = onValue(ref(db, `rooms/${roomId}/kicked/${uid}`), (snap) => {
          if (snap.exists() && !kickedRef.current) {
            kickedRef.current = true;
            setKickedReason('You were removed from this room by the host.');
            setRoomState(null);
            setConnected(false);
            setConnectionStatus('unavailable');
          }
        });

        roomUnsubRef.current = onValue(
          ref(db, `rooms/${roomId}`),
          (snap) => {
            if (unmountedRef.current || kickedRef.current) return;
            if (!snap.exists()) {
              if (!leavingExplicitlyRef.current) {
                setRoomState(null);
                setErrorCode('ROOM_NOT_FOUND');
                setError('This listening session has ended.');
                setConnectionStatus('unavailable');
              }
              return;
            }

            const raw = snap.val() as RawRtdbRoom;
            rawRoomRef.current = raw;
            const mapped = mapRtdbRoomToState(roomId, raw);
            if (!mapped) return;

            setRoomState(mapped);
            roomStateRef.current = mapped;
            setPasswordRequired(false);
            setError(null);
            setErrorCode(null);

            const nextHostUid = pickNextHostUid(mapped.devices, mapped.hostDeviceId);
            if (nextHostUid === uid && mapped.hostDeviceId !== uid) {
              void set(ref(db, `rooms/${roomId}/meta/hostUid`), uid);
            }

            if (mapped.visibility === 'public' && mapped.hostDeviceId === uid) {
              const onlineCount = mapped.devices.filter((d) => d.online).length;
              const currentTrackTitle =
                mapped.queue[mapped.currentTrackIndex]?.title || 'Beat Crate';
              void update(ref(db, `roomDirectory/${roomId}`), {
                memberCount: onlineCount,
                isPlaying: mapped.isPlaying,
                currentTrackTitle,
                updatedAt: Date.now(),
              });
            }
          },
          (err) => {
            void (async () => {
              if (unmountedRef.current || leavingExplicitlyRef.current) return;
              try {
                const kSnap = await get(ref(db, `rooms/${roomId}/kicked/${uid}`));
                if (kSnap.exists()) {
                  kickedRef.current = true;
                  setKickedReason('You were removed from this room by the host.');
                  setRoomState(null);
                  setConnectionStatus('unavailable');
                  return;
                }
              } catch {
                // Fall back to standard Firebase error message
              }
              setConnectionStatus('unavailable');
              setError(formatFirebaseError(err, 'Unable to sync room state from Firebase.'));
            })();
          },
        );
      } catch (err) {
        if (unmountedRef.current || gen !== joinGenerationRef.current) return;
        setConnectionStatus('unavailable');
        setConnected(false);
        setError(formatFirebaseError(err, 'Unable to connect to listening room.'));
      }
    },
    [claimMemberSlot, registerDisconnectHandlers, roomId],
  );

  // Global Firebase connection & serverTimeOffset listeners + RTT probe
  useEffect(() => {
    unmountedRef.current = false;
    leavingExplicitlyRef.current = false;
    kickedRef.current = false;
    hasConnectedOnceRef.current = false;

    let rttTimer: number | null = null;

    void (async () => {
      const ready = await ensureFirebaseInitialized();
      if (unmountedRef.current) return;

      if (!ready || !isFirebaseConfigured) {
        setConnectionStatus('unavailable');
        setConnected(false);
        setErrorCode('FIREBASE_NOT_CONFIGURED');
        setError(
          'Firebase Realtime Database is not configured. Add VITE_FIREBASE_* environment variables in Vercel and redeploy.',
        );
        return;
      }

      const db = getFirebaseDb();

      connectedUnsubRef.current = onValue(ref(db, '.info/connected'), (snap) => {
        const isNowConnected = Boolean(snap.val());
        setConnected(isNowConnected);
        if (isNowConnected) {
          const wasReconnect = hasConnectedOnceRef.current;
          hasConnectedOnceRef.current = true;
          setConnectionStatus('connected');

          const uid = deviceIdRef.current;
          if (
            wasReconnect &&
            uid &&
            mySlotRef.current !== null &&
            !leavingExplicitlyRef.current &&
            !kickedRef.current &&
            !reclaimingSlotRef.current
          ) {
            reclaimingSlotRef.current = true;
            void (async () => {
              try {
                const maxCap = Math.max(
                  2,
                  Math.min(50, Number(roomStateRef.current?.maxCapacity) || 16),
                );
                const slot = await claimMemberSlot(roomId, uid, maxCap);
                if (unmountedRef.current || leavingExplicitlyRef.current || kickedRef.current) {
                  return;
                }
                if (slot === null) {
                  setConnectionStatus('unavailable');
                  setErrorCode('ROOM_FULL');
                  setError(`Room "${roomId}" filled up while you were disconnected.`);
                  return;
                }
                mySlotRef.current = slot;
                registerDisconnectHandlers(roomId, uid, slot);
                await update(ref(db, `rooms/${roomId}/devices/${uid}`), {
                  slot,
                  online: true,
                  lastSeenAt: serverTimestamp(),
                });
              } catch {
                // Handled by room state listener if session ended or permissions changed
              } finally {
                reclaimingSlotRef.current = false;
              }
            })();
          }
        } else {
          setConnectionStatus(hasConnectedOnceRef.current ? 'reconnecting' : 'connecting');
        }
      });

      offsetUnsubRef.current = onValue(ref(db, '.info/serverTimeOffset'), (snap) => {
        const offset = Math.round(Number(snap.val()) || 0);
        clockOffsetRef.current = offset;
        setClockOffsetMs(offset);
      });

      const measureRtt = async () => {
        const start = performance.now();
        try {
          await fetchApi('/api/health', { cache: 'no-store' });
          const elapsed = Math.max(1, Math.round(performance.now() - start));
          rttRef.current = elapsed;
          setRttMs(elapsed);
        } catch {
          // Keep last measured RTT
        }
      };
      void measureRtt();
      rttTimer = window.setInterval(() => {
        void measureRtt();
      }, 25_000);

      const gen = ++joinGenerationRef.current;
      void attachRoomListeners(gen);
    })();

    return () => {
      unmountedRef.current = true;
      if (rttTimer !== null) {
        window.clearInterval(rttTimer);
      }
      connectedUnsubRef.current?.();
      offsetUnsubRef.current?.();
      roomUnsubRef.current?.();
      kickedUnsubRef.current?.();
    };
  }, [attachRoomListeners, claimMemberSlot, registerDisconnectHandlers, roomId]);

  const submitRoomPassword = useCallback(
    async (password: string): Promise<string | null> => {
      try {
        await unlockPrivateRoom(roomId, password);
        setPasswordRequired(false);
        setError(null);
        setErrorCode(null);
        const gen = ++joinGenerationRef.current;
        await attachRoomListeners(gen);
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : 'Incorrect room password.';
      }
    },
    [attachRoomListeners, roomId],
  );

  const leaveRoomExplicitly = useCallback(() => {
    leavingExplicitlyRef.current = true;
    roomUnsubRef.current?.();
    kickedUnsubRef.current?.();

    const uid = deviceIdRef.current;
    const slot = mySlotRef.current;
    const state = roomStateRef.current;
    const raw = rawRoomRef.current;
    if (!uid || !isFirebaseConfigured) return;

    const db = getFirebaseDb();
    void (async () => {
      try {
        const onlineOthers = (state?.devices || []).filter((d) => d.online && d.id !== uid);
        const ownerUid = raw?.meta?.ownerUid || '';

        if (onlineOthers.length === 0 && ownerUid === uid) {
          await set(ref(db, `rooms/${roomId}`), null).catch(() => undefined);
          if (state?.visibility === 'public') {
            await set(ref(db, `roomDirectory/${roomId}`), null).catch(() => undefined);
          }
          if (state?.hasPassword) {
            await set(ref(db, `roomSecrets/${roomId}`), null).catch(() => undefined);
          }
          await set(ref(db, `roomMeta/${roomId}`), null).catch(() => undefined);
          return;
        }

        const updates: Record<string, unknown> = {
          [`rooms/${roomId}/devices/${uid}/online`]: false,
          [`rooms/${roomId}/devices/${uid}/lastSeenAt`]: Date.now(),
        };
        if (slot !== null) {
          updates[`rooms/${roomId}/slots/${slot}`] = null;
        }
        if (state?.visibility === 'public') {
          updates[`roomDirectory/${roomId}/memberCount`] = onlineOthers.length;
          updates[`roomDirectory/${roomId}/updatedAt`] = Date.now();
        }
        await update(ref(db), updates);
      } catch {
        // Best-effort cleanup on explicit leave
      }
    })();
  }, [roomId]);

  const canControlPlayback = useCallback((): boolean => {
    const state = roomStateRef.current;
    const uid = deviceIdRef.current;
    if (!state || !uid) return false;
    if (state.controlMode === 'host_only' && state.hostDeviceId !== uid) {
      setError('Only the host can control playback in Host-Only mode.');
      return false;
    }
    return true;
  }, []);

  const writePlayback = useCallback(
    async (next: {
      currentTrackId: string;
      isPlaying: boolean;
      anchorPositionSec: number;
      anchorServerTime: number;
      trackTitleForDir?: string;
    }) => {
      const uid = deviceIdRef.current;
      if (!uid || !isFirebaseConfigured) return;
      const db = getFirebaseDb();
      const prevVersion = Number(rawRoomRef.current?.playback?.version) || 0;

      try {
        await set(ref(db, `rooms/${roomId}/playback`), {
          currentTrackId: next.currentTrackId,
          isPlaying: next.isPlaying,
          anchorPositionSec: Math.max(0, Number(next.anchorPositionSec) || 0),
          anchorServerTime: next.anchorServerTime,
          version: prevVersion + 1,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
        await syncPublicDirectory({
          isPlaying: next.isPlaying,
          ...(next.trackTitleForDir ? { currentTrackTitle: next.trackTitleForDir } : {}),
        });
      } catch (err) {
        setError(formatFirebaseError(err, 'Unable to update playback state.'));
      }
    },
    [roomId, syncPublicDirectory],
  );

  const play = useCallback(
    (positionSec?: number) => {
      const state = roomStateRef.current;
      if (!state || !canControlPlayback()) return;
      const track = state.queue[state.currentTrackIndex] ?? state.queue[0];
      if (!track) return;

      const serverNow = Date.now() + clockOffsetRef.current;
      const pos =
        typeof positionSec === 'number' && Number.isFinite(positionSec)
          ? Math.max(0, Math.min(track.durationSec, positionSec))
          : state.anchorPositionSec;

      void writePlayback({
        currentTrackId: track.id,
        isPlaying: true,
        anchorPositionSec: pos,
        anchorServerTime: serverNow + 120,
        trackTitleForDir: track.title,
      });
    },
    [canControlPlayback, writePlayback],
  );

  const pause = useCallback(
    (positionSec: number) => {
      const state = roomStateRef.current;
      if (!state || !canControlPlayback()) return;
      const track = state.queue[state.currentTrackIndex] ?? state.queue[0];
      if (!track) return;

      const serverNow = Date.now() + clockOffsetRef.current;
      const pos = Math.max(0, Math.min(track.durationSec, Number(positionSec) || 0));

      void writePlayback({
        currentTrackId: track.id,
        isPlaying: false,
        anchorPositionSec: pos,
        anchorServerTime: serverNow,
        trackTitleForDir: track.title,
      });
    },
    [canControlPlayback, writePlayback],
  );

  const seek = useCallback(
    (positionSec: number) => {
      const state = roomStateRef.current;
      if (!state || !canControlPlayback()) return;
      const track = state.queue[state.currentTrackIndex] ?? state.queue[0];
      if (!track) return;

      const serverNow = Date.now() + clockOffsetRef.current;
      const pos = Math.max(0, Math.min(track.durationSec, Number(positionSec) || 0));

      void writePlayback({
        currentTrackId: track.id,
        isPlaying: state.isPlaying,
        anchorPositionSec: pos,
        anchorServerTime: serverNow + (state.isPlaying ? 90 : 0),
        trackTitleForDir: track.title,
      });
    },
    [canControlPlayback, writePlayback],
  );

  const selectTrack = useCallback(
    (index: number, autoPlay = true) => {
      const state = roomStateRef.current;
      if (!state || !canControlPlayback()) return;
      const target = state.queue[index];
      if (!target) return;

      const serverNow = Date.now() + clockOffsetRef.current;
      void writePlayback({
        currentTrackId: target.id,
        isPlaying: autoPlay,
        anchorPositionSec: 0,
        anchorServerTime: serverNow + (autoPlay ? 120 : 0),
        trackTitleForDir: target.title,
      });
    },
    [canControlPlayback, writePlayback],
  );

  const addCustomTrack = useCallback(
    async (track: Track) => {
      const state = roomStateRef.current;
      const uid = deviceIdRef.current;
      if (!state || !uid || !isFirebaseConfigured) return;
      if (state.controlMode === 'host_only' && state.hostDeviceId !== uid) {
        setError('Only the host can add tracks in Host-Only mode.');
        return;
      }

      try {
        const db = getFirebaseDb();
        const payload = omitUndefined({
          ...track,
          addedBy: localDeviceNameRef.current,
          addedByDeviceId: uid,
          votes: undefined,
        });
        await set(ref(db, `rooms/${roomId}/queue/${track.id}`), payload);

        if (state.queue.length === 0) {
          await writePlayback({
            currentTrackId: track.id,
            isPlaying: false,
            anchorPositionSec: 0,
            anchorServerTime: Date.now() + clockOffsetRef.current,
            trackTitleForDir: track.title,
          });
        }
      } catch (err) {
        setError(formatFirebaseError(err, 'Unable to add track to playlist.'));
      }
    },
    [roomId, writePlayback],
  );

  const addBuiltinTrack = useCallback(
    (builtinKey: BuiltinBeatKey) => {
      const uid = deviceIdRef.current;
      if (!uid) return;
      const meta = BUILTIN_CATALOG[builtinKey];
      if (!meta) return;
      const now = Date.now();
      const rand = Math.random().toString(36).slice(2, 6);
      const track: Track = {
        ...meta,
        id: `builtin-${builtinKey}-${now}-${rand}`,
        addedBy: localDeviceNameRef.current,
        addedByDeviceId: uid,
        votes: [],
        addedAt: now,
      };
      void addCustomTrack(track);
    },
    [addCustomTrack],
  );

  const addUrlTrack = useCallback(
    async (url: string, title?: string, artist?: string) => {
      const state = roomStateRef.current;
      const uid = deviceIdRef.current;
      if (!state || !uid) return;
      if (state.controlMode === 'host_only' && state.hostDeviceId !== uid) {
        setError('Only the host can add tracks in Host-Only mode.');
        return;
      }

      try {
        const resp = await fetchApi('/api/tracks/resolve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url,
            title,
            artist,
            addedBy: localDeviceNameRef.current,
            addedByDeviceId: uid,
          }),
        });
        if (!resp.ok) {
          const errInfo = await readApiError(resp, 'Unable to resolve track URL.');
          setError(errInfo.message);
          return;
        }
        const data = (await resp.json()) as { track?: Track };
        if (!data.track) {
          setError('Track metadata service returned an empty track.');
          return;
        }
        await addCustomTrack(data.track);
      } catch {
        setError('Unable to reach track resolver API. Check your connection and try again.');
      }
    },
    [addCustomTrack],
  );

  const voteTrack = useCallback(
    (trackId: string) => {
      const state = roomStateRef.current;
      const uid = deviceIdRef.current;
      if (!state || !uid || !isFirebaseConfigured) return;

      const target = state.queue.find((t) => t.id === trackId);
      if (!target) return;
      const hasVoted = target.votes.includes(uid);
      const db = getFirebaseDb();
      void set(ref(db, `rooms/${roomId}/queue/${trackId}/votes/${uid}`), hasVoted ? null : true).catch(
        (err) => setError(formatFirebaseError(err, 'Unable to vote on track.')),
      );
    },
    [roomId],
  );

  const removeTrack = useCallback(
    (trackId: string) => {
      const state = roomStateRef.current;
      const uid = deviceIdRef.current;
      if (!state || !uid || !isFirebaseConfigured) return;

      const idx = state.queue.findIndex((t) => t.id === trackId);
      if (idx === -1) return;
      const target = state.queue[idx];
      const isHost = state.hostDeviceId === uid;
      const canRemove =
        isHost || (state.controlMode === 'collaborative' && target.addedByDeviceId === uid);
      if (!canRemove) {
        setError('Only the host or track uploader can remove this track.');
        return;
      }

      const db = getFirebaseDb();
      void (async () => {
        try {
          await set(ref(db, `rooms/${roomId}/queue/${trackId}`), null);
          const remaining = state.queue.filter((t) => t.id !== trackId);
          if (idx === state.currentTrackIndex) {
            const nextTrack = remaining[0];
            if (nextTrack) {
              await writePlayback({
                currentTrackId: nextTrack.id,
                isPlaying: false,
                anchorPositionSec: 0,
                anchorServerTime: Date.now() + clockOffsetRef.current,
                trackTitleForDir: nextTrack.title,
              });
            } else {
              await writePlayback({
                currentTrackId: '',
                isPlaying: false,
                anchorPositionSec: 0,
                anchorServerTime: Date.now() + clockOffsetRef.current,
                trackTitleForDir: 'Playlist Empty',
              });
            }
          }
        } catch (err) {
          setError(formatFirebaseError(err, 'Unable to remove track from queue.'));
        }
      })();
    },
    [roomId, writePlayback],
  );

  const renameDevice = useCallback(
    (name: string) => {
      const clean = name.trim().slice(0, 40);
      const uid = deviceIdRef.current;
      if (!clean) return;
      sessionStorage.setItem('syncbeats_device_name', clean);
      setLocalDeviceName(clean);
      if (!uid || !isFirebaseConfigured) return;

      const db = getFirebaseDb();
      void update(ref(db, `rooms/${roomId}/devices/${uid}`), {
        name: clean,
        lastSeenAt: serverTimestamp(),
      }).catch((err) => setError(formatFirebaseError(err, 'Unable to rename speaker.')));
    },
    [roomId],
  );

  const reportTelemetry = useCallback(
    (driftMs: number, audioReady: boolean) => {
      const uid = deviceIdRef.current;
      if (
        !uid ||
        mySlotRef.current === null ||
        !isFirebaseConfigured ||
        reclaimingSlotRef.current ||
        leavingExplicitlyRef.current
      ) {
        return;
      }
      const db = getFirebaseDb();
      void update(ref(db, `rooms/${roomId}/devices/${uid}`), {
        rttMs: rttRef.current,
        offsetMs: clockOffsetRef.current,
        driftMs: Math.round(driftMs * 10) / 10,
        audioReady,
        online: true,
        lastSeenAt: serverTimestamp(),
      }).catch(() => undefined);
    },
    [roomId],
  );

  const reportTrackDuration = useCallback(
    (trackId: string, durationSec: number) => {
      const state = roomStateRef.current;
      if (!state || !canControlPlayback() || !isFirebaseConfigured) return;
      if (!Number.isFinite(durationSec) || durationSec < 5 || durationSec > 43200) return;

      const track = state.queue.find((t) => t.id === trackId);
      if (!track || track.sourceType === 'builtin') return;
      const rounded = Math.round(durationSec);
      if (Math.abs(track.durationSec - rounded) <= 1) return;

      const db = getFirebaseDb();
      void set(ref(db, `rooms/${roomId}/queue/${trackId}/durationSec`), rounded).catch(
        () => undefined,
      );
    },
    [canControlPlayback, roomId],
  );

  const sendChat = useCallback(
    (text: string) => {
      const clean = text.trim().slice(0, 400);
      const uid = deviceIdRef.current;
      if (!clean || !uid || !isFirebaseConfigured) return;

      const now = Date.now();
      const msgId = `msg-${now}-${Math.random().toString(36).slice(2, 7)}`;
      const db = getFirebaseDb();
      void set(ref(db, `rooms/${roomId}/chat/${msgId}`), {
        id: msgId,
        deviceId: uid,
        senderName: localDeviceNameRef.current,
        text: clean,
        timestamp: now,
      }).catch((err) => setError(formatFirebaseError(err, 'Unable to send chat message.')));
    },
    [roomId],
  );

  const transferHost = useCallback(
    (targetDeviceId: string) => {
      const state = roomStateRef.current;
      const uid = deviceIdRef.current;
      if (!state || !uid || state.hostDeviceId !== uid || !isFirebaseConfigured) return;
      if (!state.devices.some((d) => d.id === targetDeviceId)) return;

      const targetDev = state.devices.find((d) => d.id === targetDeviceId);
      const db = getFirebaseDb();
      const sysId = `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      void update(ref(db, `rooms/${roomId}`), {
        'meta/hostUid': targetDeviceId,
        'meta/updatedAt': Date.now(),
        [`chat/${sysId}`]: {
          id: sysId,
          deviceId: uid,
          senderName: 'SyncBeats',
          text: `${targetDev?.name || 'Member'} is now the room host.`,
          timestamp: Date.now(),
          system: true,
        },
      }).catch((err) => setError(formatFirebaseError(err, 'Unable to transfer host.')));
    },
    [roomId],
  );

  const kickMember = useCallback(
    (targetDeviceId: string) => {
      const state = roomStateRef.current;
      const uid = deviceIdRef.current;
      if (!state || !uid || state.hostDeviceId !== uid || targetDeviceId === uid || !isFirebaseConfigured) {
        return;
      }

      const raw = rawRoomRef.current;
      const targetSlot = raw?.devices?.[targetDeviceId]?.slot;
      const targetName = raw?.devices?.[targetDeviceId]?.name || 'Speaker';
      const db = getFirebaseDb();
      const sysId = `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

      const updates: Record<string, unknown> = {
        [`kicked/${targetDeviceId}`]: true,
        [`devices/${targetDeviceId}`]: null,
        [`members/${targetDeviceId}`]: null,
        [`chat/${sysId}`]: {
          id: sysId,
          deviceId: uid,
          senderName: 'SyncBeats',
          text: `${targetName} was removed from the room by the host.`,
          timestamp: Date.now(),
          system: true,
        },
      };
      if (typeof targetSlot === 'number') {
        updates[`slots/${targetSlot}`] = null;
      }

      void update(ref(db, `rooms/${roomId}`), updates).catch((err) =>
        setError(formatFirebaseError(err, 'Unable to remove speaker from room.')),
      );
    },
    [roomId],
  );

  const updateRoomSettings = useCallback(
    (settings: { controlMode?: ControlMode; maxCapacity?: number; roomName?: string }) => {
      const state = roomStateRef.current;
      const uid = deviceIdRef.current;
      if (!state || !uid || state.hostDeviceId !== uid || !isFirebaseConfigured) return;

      const updates: Record<string, unknown> = {
        [`rooms/${roomId}/meta/updatedAt`]: Date.now(),
      };
      const dirUpdates: Record<string, unknown> = {};

      if (settings.controlMode === 'collaborative' || settings.controlMode === 'host_only') {
        updates[`rooms/${roomId}/meta/controlMode`] = settings.controlMode;
        dirUpdates.controlMode = settings.controlMode;
      }
      if (typeof settings.maxCapacity === 'number' && Number.isFinite(settings.maxCapacity)) {
        const cap = Math.max(2, Math.min(50, Math.round(settings.maxCapacity)));
        updates[`rooms/${roomId}/meta/maxCapacity`] = cap;
        updates[`roomMeta/${roomId}/maxCapacity`] = cap;
        dirUpdates.maxCapacity = cap;
      }
      if (typeof settings.roomName === 'string' && settings.roomName.trim()) {
        const cleanName = settings.roomName.trim().slice(0, 48);
        updates[`rooms/${roomId}/meta/roomName`] = cleanName;
        updates[`roomMeta/${roomId}/roomName`] = cleanName;
        dirUpdates.roomName = cleanName;
      }

      const db = getFirebaseDb();
      void update(ref(db), updates)
        .then(() => syncPublicDirectory(dirUpdates))
        .catch((err) => setError(formatFirebaseError(err, 'Unable to update room settings.')));
    },
    [roomId, syncPublicDirectory],
  );

  const clearError = useCallback(() => {
    setError(null);
    setErrorCode(null);
  }, []);

  return {
    roomState,
    connected,
    connectionStatus,
    error,
    errorCode,
    passwordRequired,
    kickedReason,
    deviceId,
    localDeviceName,
    clockOffsetMs,
    rttMs,
    submitRoomPassword,
    leaveRoomExplicitly,
    play,
    pause,
    seek,
    selectTrack,
    addBuiltinTrack,
    addUrlTrack,
    addCustomTrack,
    voteTrack,
    removeTrack,
    renameDevice,
    reportTelemetry,
    reportTrackDuration,
    sendChat,
    transferHost,
    kickMember,
    updateRoomSettings,
    clearError,
  };
}
