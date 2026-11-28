import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BuiltinBeatKey,
  ClientWsMessage,
  ControlMode,
  RoomState,
  ServerWsMessage,
} from '../../shared/types';
import { fetchApi, readApiError, wsUrl } from '../lib/config';

interface ClockSample {
  rtt: number;
  offset: number;
}

function detectPlatformLabel(): string {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS Safari';
  if (/Android/i.test(ua)) return 'Android';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Web Browser';
}

function getDefaultDeviceName(): string {
  const stored = sessionStorage.getItem('syncbeats_device_name');
  if (stored) return stored;
  const platform = detectPlatformLabel();
  const suffix = Math.floor(10 + Math.random() * 89);
  const name = `${platform} Speaker ${suffix}`;
  sessionStorage.setItem('syncbeats_device_name', name);
  return name;
}

function getSessionDeviceId(): string {
  const existing = sessionStorage.getItem('syncbeats_device_id');
  if (existing) return existing;
  const id =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `dev-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  sessionStorage.setItem('syncbeats_device_id', id);
  return id;
}

export function getRoomAuthStorageKey(roomId: string): string {
  return `syncbeats_room_auth_${roomId}`;
}

export function useSyncRoom(roomId: string) {
  const [roomState, setRoomState] = useState<RoomState | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [passwordRequired, setPasswordRequired] = useState(false);
  const [kickedReason, setKickedReason] = useState<string | null>(null);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [rttMs, setRttMs] = useState(14);
  const [deviceId] = useState<string>(() => getSessionDeviceId());
  const [localDeviceName, setLocalDeviceName] = useState<string>(() => getDefaultDeviceName());
  const [uploadToken, setUploadToken] = useState<string>('');

  const wsRef = useRef<WebSocket | null>(null);
  const samplesRef = useRef<ClockSample[]>([]);
  const reconnectTimerRef = useRef<number | null>(null);
  const pingIntervalRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);
  const stopReconnectRef = useRef(false);
  const pendingPasswordRef = useRef<string | undefined>(undefined);
  const localDeviceNameRef = useRef(localDeviceName);
  const uploadTokenRef = useRef('');
  const wsEverOpenedRef = useRef(false);
  const wsFailureCountRef = useRef(0);

  useEffect(() => {
    localDeviceNameRef.current = localDeviceName;
  }, [localDeviceName]);

  const recordClockSample = useCallback((clientTime: number, serverTime: number) => {
    const now = Date.now();
    const rtt = Math.max(0, now - clientTime);
    const offset = serverTime - (clientTime + rtt / 2);

    const next = [...samplesRef.current, { rtt, offset }].slice(-8);
    samplesRef.current = next;

    const sortedByRtt = [...next].sort((a, b) => a.rtt - b.rtt);
    const bestSlice = sortedByRtt.slice(0, Math.min(3, sortedByRtt.length));
    const avgOffset = bestSlice.reduce((acc, s) => acc + s.offset, 0) / bestSlice.length;
    const bestRtt = sortedByRtt[0]?.rtt ?? rtt;

    setClockOffsetMs(Math.round(avgOffset));
    setRttMs(Math.round(bestRtt));
  }, []);

  const clearAllTimers = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (pingIntervalRef.current !== null) {
      clearInterval(pingIntervalRef.current);
      pingIntervalRef.current = null;
    }
  }, []);

  const sendMessage = useCallback((msg: ClientWsMessage) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }, []);

  const connect = useCallback(() => {
    if (unmountedRef.current || stopReconnectRef.current || !roomId) return;

    const prevWs = wsRef.current;
    if (prevWs && (prevWs.readyState === WebSocket.OPEN || prevWs.readyState === WebSocket.CONNECTING)) {
      prevWs.close();
    }

    const socketEndpoint = wsUrl();
    const ws = new WebSocket(socketEndpoint);
    wsRef.current = ws;

    ws.onopen = () => {
      if (unmountedRef.current) {
        ws.close();
        return;
      }
      wsEverOpenedRef.current = true;
      wsFailureCountRef.current = 0;
      setConnected(true);
      samplesRef.current = [];

      for (let i = 0; i < 5; i += 1) {
        window.setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'sync:ping', clientTime: Date.now() }));
          }
        }, i * 80);
      }

      const storedAuthToken = sessionStorage.getItem(getRoomAuthStorageKey(roomId)) || undefined;

      ws.send(
        JSON.stringify({
          type: 'room:join',
          roomId,
          deviceId,
          deviceName: localDeviceNameRef.current,
          platform: detectPlatformLabel(),
          password: pendingPasswordRef.current,
          authToken: storedAuthToken,
        } satisfies ClientWsMessage),
      );

      if (pingIntervalRef.current !== null) {
        clearInterval(pingIntervalRef.current);
      }
      pingIntervalRef.current = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'sync:ping', clientTime: Date.now() }));
        }
      }, 4000);
    };

    ws.onmessage = (event) => {
      let msg: ServerWsMessage;
      try {
        msg = JSON.parse(event.data as string) as ServerWsMessage;
      } catch {
        return;
      }

      if (msg.type === 'sync:pong') {
        recordClockSample(msg.clientTime, msg.serverTime);
        return;
      }

      if (msg.type === 'room:state') {
        setRoomState(msg.state);
        if (typeof msg.yourUploadToken === 'string') {
          uploadTokenRef.current = msg.yourUploadToken;
          setUploadToken(msg.yourUploadToken);
        }
        setPasswordRequired(false);
        setError(null);
        setErrorCode(null);
        pendingPasswordRef.current = undefined;
        return;
      }

      if (msg.type === 'room:kicked') {
        stopReconnectRef.current = true;
        sessionStorage.removeItem(getRoomAuthStorageKey(roomId));
        setKickedReason(msg.reason);
        setRoomState(null);
        uploadTokenRef.current = '';
        setUploadToken('');
        ws.close();
        return;
      }

      if (msg.type === 'room:error') {
        setError(msg.message);
        setErrorCode(msg.code ?? null);
        if (msg.code === 'PASSWORD_REQUIRED') {
          sessionStorage.removeItem(getRoomAuthStorageKey(roomId));
          setPasswordRequired(true);
          stopReconnectRef.current = true;
        }
        if (msg.code === 'ROOM_NOT_FOUND' || msg.code === 'INVALID_ROOM' || msg.code === 'ROOM_FULL') {
          stopReconnectRef.current = true;
        }
      }
    };

    ws.onclose = () => {
      setConnected(false);
      if (pingIntervalRef.current !== null) {
        clearInterval(pingIntervalRef.current);
        pingIntervalRef.current = null;
      }
      if (unmountedRef.current || stopReconnectRef.current) return;

      if (!wsEverOpenedRef.current) {
        wsFailureCountRef.current += 1;
        void (async () => {
          let websocketSupported = true;
          try {
            const resp = await fetchApi('/api/health');
            if (resp.ok) {
              const health = (await resp.json()) as { websocketSupported?: boolean };
              if (health.websocketSupported === false) {
                websocketSupported = false;
              }
            }
          } catch {
            // Backend unreachable right now; retry cleanly below
          }
          if (unmountedRef.current || stopReconnectRef.current) return;

          if (!websocketSupported) {
            stopReconnectRef.current = true;
            setErrorCode('WS_UNAVAILABLE');
            setError(
              'Real-time WebSocket server is unavailable on serverless hosting. Configure VITE_API_BASE_URL to your persistent Node/WebSocket backend.',
            );
            return;
          }

          if (wsFailureCountRef.current >= 3) {
            setErrorCode('WS_DISCONNECTED');
            setError('Unable to reach real-time sync server. Retrying connection...');
          }

          const backoffMs = Math.min(4000, 900 * wsFailureCountRef.current);
          reconnectTimerRef.current = window.setTimeout(() => {
            connect();
          }, backoffMs);
        })();
        return;
      }

      reconnectTimerRef.current = window.setTimeout(() => {
        connect();
      }, 1500);
    };
  }, [deviceId, recordClockSample, roomId]);

  useEffect(() => {
    unmountedRef.current = false;
    stopReconnectRef.current = false;
    wsEverOpenedRef.current = false;
    wsFailureCountRef.current = 0;
    connect();
    return () => {
      unmountedRef.current = true;
      clearAllTimers();
      wsRef.current?.close();
    };
  }, [clearAllTimers, connect]);

  const submitRoomPassword = useCallback(
    async (password: string): Promise<string | null> => {
      try {
        const resp = await fetchApi(`/api/rooms/${encodeURIComponent(roomId)}/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password }),
        });
        if (!resp.ok) {
          const errInfo = await readApiError(resp, 'Incorrect room password.');
          return errInfo.message;
        }
        const data = (await resp.json().catch(() => ({}))) as { authToken?: string };
        if (typeof data.authToken === 'string' && data.authToken) {
          sessionStorage.setItem(getRoomAuthStorageKey(roomId), data.authToken);
        }
        pendingPasswordRef.current = password;
        setPasswordRequired(false);
        setError(null);
        setErrorCode(null);
        stopReconnectRef.current = false;

        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          sendMessage({
            type: 'room:join',
            roomId,
            deviceId,
            deviceName: localDeviceName,
            platform: detectPlatformLabel(),
            password,
            authToken: data.authToken,
          });
        } else {
          connect();
        }
        return null;
      } catch {
        return 'Unable to reach room server to verify password.';
      }
    },
    [connect, deviceId, localDeviceName, roomId, sendMessage],
  );

  const leaveRoomExplicitly = useCallback(() => {
    stopReconnectRef.current = true;
    clearAllTimers();
    sendMessage({ type: 'room:leave' });
    wsRef.current?.close();
  }, [clearAllTimers, sendMessage]);

  const play = useCallback(
    (positionSec?: number) => sendMessage({ type: 'playback:play', positionSec }),
    [sendMessage],
  );

  const pause = useCallback(
    (positionSec: number) => sendMessage({ type: 'playback:pause', positionSec }),
    [sendMessage],
  );

  const seek = useCallback(
    (positionSec: number) => sendMessage({ type: 'playback:seek', positionSec }),
    [sendMessage],
  );

  const selectTrack = useCallback(
    (index: number, autoPlay = true) => sendMessage({ type: 'queue:select', index, autoPlay }),
    [sendMessage],
  );

  const addBuiltinTrack = useCallback(
    (builtinKey: BuiltinBeatKey) =>
      sendMessage({ type: 'queue:add_builtin', builtinKey }),
    [sendMessage],
  );

  const addUrlTrack = useCallback(
    (url: string, title?: string, artist?: string) =>
      sendMessage({ type: 'queue:add_url', url, title, artist }),
    [sendMessage],
  );

  const voteTrack = useCallback(
    (trackId: string) => sendMessage({ type: 'queue:vote', trackId }),
    [sendMessage],
  );

  const removeTrack = useCallback(
    (trackId: string) => sendMessage({ type: 'queue:remove', trackId }),
    [sendMessage],
  );

  const renameDevice = useCallback(
    (name: string) => {
      const clean = name.trim().slice(0, 40);
      if (!clean) return;
      sessionStorage.setItem('syncbeats_device_name', clean);
      setLocalDeviceName(clean);
      sendMessage({ type: 'device:rename', name: clean });
    },
    [sendMessage],
  );

  const reportTelemetry = useCallback(
    (driftMs: number, audioReady: boolean) => {
      sendMessage({
        type: 'device:telemetry',
        rttMs,
        offsetMs: clockOffsetMs,
        driftMs,
        audioReady,
      });
    },
    [clockOffsetMs, rttMs, sendMessage],
  );

  const sendChat = useCallback(
    (text: string) => {
      const clean = text.trim();
      if (!clean) return;
      sendMessage({ type: 'chat:send', text: clean });
    },
    [sendMessage],
  );

  const transferHost = useCallback(
    (targetDeviceId: string) => sendMessage({ type: 'host:transfer', targetDeviceId }),
    [sendMessage],
  );

  const kickMember = useCallback(
    (targetDeviceId: string) => sendMessage({ type: 'member:kick', targetDeviceId }),
    [sendMessage],
  );

  const updateRoomSettings = useCallback(
    (settings: { controlMode?: ControlMode; maxCapacity?: number; roomName?: string }) =>
      sendMessage({ type: 'room:settings', ...settings }),
    [sendMessage],
  );

  const reportTrackDuration = useCallback(
    (trackId: string, durationSec: number) =>
      sendMessage({ type: 'track:duration', trackId, durationSec }),
    [sendMessage],
  );

  const clearError = useCallback(() => {
    setError(null);
    setErrorCode(null);
  }, []);

  return {
    roomState,
    connected,
    error,
    errorCode,
    passwordRequired,
    kickedReason,
    deviceId,
    uploadToken,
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
