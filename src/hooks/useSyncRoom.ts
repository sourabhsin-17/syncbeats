import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BuiltinBeatKey,
  ClientWsMessage,
  ControlMode,
  RoomState,
  ServerWsMessage,
} from '../../shared/types';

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
  const httpPollTimerRef = useRef<number | null>(null);
  const httpPingTimerRef = useRef<number | null>(null);
  const httpPollInFlightRef = useRef(false);
  const unmountedRef = useRef(false);
  const stopReconnectRef = useRef(false);
  const pendingPasswordRef = useRef<string | undefined>(undefined);
  const localDeviceNameRef = useRef(localDeviceName);
  const uploadTokenRef = useRef('');
  const transportRef = useRef<'ws' | 'http'>('ws');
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
    if (httpPollTimerRef.current !== null) {
      clearInterval(httpPollTimerRef.current);
      httpPollTimerRef.current = null;
    }
    if (httpPingTimerRef.current !== null) {
      clearInterval(httpPingTimerRef.current);
      httpPingTimerRef.current = null;
    }
  }, []);

  const pingHttpClock = useCallback(async () => {
    if (unmountedRef.current || stopReconnectRef.current || !roomId) return;
    const clientTime = Date.now();
    try {
      const resp = await fetch(
        `/api/rooms/${encodeURIComponent(roomId)}/ping?clientTime=${clientTime}`,
      );
      if (!resp.ok) return;
      const data = (await resp.json()) as { clientTime?: number; serverTime?: number };
      if (typeof data.serverTime === 'number') {
        recordClockSample(typeof data.clientTime === 'number' ? data.clientTime : clientTime, data.serverTime);
      }
    } catch {
      // ignore transient ping errors
    }
  }, [recordClockSample, roomId]);

  const joinViaHttp = useCallback(
    async (passwordOverride?: string): Promise<boolean> => {
      if (unmountedRef.current || stopReconnectRef.current || !roomId) return false;
      try {
        const resp = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceId,
            deviceName: localDeviceNameRef.current,
            platform: detectPlatformLabel(),
            password: passwordOverride ?? pendingPasswordRef.current,
          }),
        });

        if (!resp.ok) {
          const data = (await resp.json().catch(() => ({}))) as {
            error?: string;
            code?: string;
          };
          const code = data.code ?? null;
          const message = data.error || 'Unable to join room.';
          setConnected(false);

          if (code === 'ROOM_KICKED') {
            stopReconnectRef.current = true;
            setKickedReason(message);
            setRoomState(null);
            uploadTokenRef.current = '';
            setUploadToken('');
            return false;
          }
          setError(message);
          setErrorCode(code);
          if (code === 'PASSWORD_REQUIRED') {
            setPasswordRequired(true);
            stopReconnectRef.current = true;
          } else if (code === 'ROOM_NOT_FOUND' || code === 'INVALID_ROOM' || code === 'ROOM_FULL') {
            stopReconnectRef.current = true;
          }
          return false;
        }

        const payload = (await resp.json()) as {
          state: RoomState;
          yourUploadToken?: string;
        };
        if (unmountedRef.current) return false;

        const tok = payload.yourUploadToken || '';
        uploadTokenRef.current = tok;
        setUploadToken(tok);
        setRoomState(payload.state);
        setConnected(true);
        setPasswordRequired(false);
        setError(null);
        setErrorCode(null);
        pendingPasswordRef.current = undefined;
        return true;
      } catch {
        setConnected(false);
        setError('Unable to reach room server.');
        return false;
      }
    },
    [deviceId, roomId],
  );

  const startHttpSync = useCallback(
    async (passwordOverride?: string) => {
      if (unmountedRef.current || stopReconnectRef.current || !roomId) return;
      transportRef.current = 'http';
      clearAllTimers();

      samplesRef.current = [];
      for (let i = 0; i < 3; i += 1) {
        await pingHttpClock();
      }

      const joined = await joinViaHttp(passwordOverride);
      if (!joined || unmountedRef.current || stopReconnectRef.current) return;

      httpPollTimerRef.current = window.setInterval(() => {
        if (unmountedRef.current || stopReconnectRef.current || httpPollInFlightRef.current) return;
        httpPollInFlightRef.current = true;
        void (async () => {
          try {
            const resp = await fetch(
              `/api/rooms/${encodeURIComponent(roomId)}/state?deviceId=${encodeURIComponent(deviceId)}`,
              {
                headers: {
                  'x-device-id': deviceId,
                  'x-device-token': uploadTokenRef.current,
                },
              },
            );
            if (unmountedRef.current || stopReconnectRef.current) return;

            if (resp.status === 401) {
              await joinViaHttp();
              return;
            }
            if (!resp.ok) {
              const data = (await resp.json().catch(() => ({}))) as {
                error?: string;
                code?: string;
              };
              if (data.code === 'ROOM_KICKED') {
                stopReconnectRef.current = true;
                clearAllTimers();
                setKickedReason(data.error || 'You were removed from this room by the host.');
                setRoomState(null);
                setConnected(false);
              } else if (data.code === 'ROOM_NOT_FOUND') {
                stopReconnectRef.current = true;
                clearAllTimers();
                setErrorCode('ROOM_NOT_FOUND');
                setError(data.error || 'Room expired or not found.');
                setConnected(false);
              }
              return;
            }

            const data = (await resp.json()) as {
              state: RoomState;
              yourUploadToken?: string;
            };
            if (typeof data.yourUploadToken === 'string' && data.yourUploadToken) {
              uploadTokenRef.current = data.yourUploadToken;
              setUploadToken(data.yourUploadToken);
            }
            setRoomState(data.state);
            setConnected(true);
          } catch {
            setConnected(false);
          } finally {
            httpPollInFlightRef.current = false;
          }
        })();
      }, 1000);

      httpPingTimerRef.current = window.setInterval(() => {
        void pingHttpClock();
      }, 8000);
    },
    [clearAllTimers, deviceId, joinViaHttp, pingHttpClock, roomId],
  );

  const sendMessage = useCallback(
    (msg: ClientWsMessage) => {
      if (transportRef.current === 'http') {
        if (!roomId || !uploadTokenRef.current) return;
        void (async () => {
          try {
            const resp = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/action`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-device-id': deviceId,
                'x-device-token': uploadTokenRef.current,
              },
              keepalive: msg.type === 'room:leave',
              body: JSON.stringify(msg),
            });
            if (unmountedRef.current) return;
            const data = (await resp.json().catch(() => ({}))) as {
              state?: RoomState;
              error?: string;
              code?: string;
            };
            if (!resp.ok) {
              if (data.error && msg.type !== 'device:telemetry') {
                setError(data.error);
                setErrorCode(data.code ?? null);
              }
              return;
            }
            if (data.state) {
              setRoomState(data.state);
            }
          } catch {
            // Ignore background network hiccups on telemetry
          }
        })();
        return;
      }

      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    },
    [deviceId, roomId],
  );

  const connect = useCallback(() => {
    if (unmountedRef.current || stopReconnectRef.current || !roomId) return;
    if (transportRef.current === 'http') {
      void startHttpSync();
      return;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;
    const ws = new WebSocket(wsUrl);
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

      ws.send(
        JSON.stringify({
          type: 'room:join',
          roomId,
          deviceId,
          deviceName: localDeviceNameRef.current,
          platform: detectPlatformLabel(),
          password: pendingPasswordRef.current,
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
            const resp = await fetch('/api/health');
            if (resp.ok) {
              const health = (await resp.json()) as { websocketSupported?: boolean };
              if (health.websocketSupported === false) {
                websocketSupported = false;
              }
            }
          } catch {
            // ignore
          }
          if (unmountedRef.current || stopReconnectRef.current) return;
          if (!websocketSupported || wsFailureCountRef.current >= 2) {
            void startHttpSync();
            return;
          }
          reconnectTimerRef.current = window.setTimeout(() => {
            connect();
          }, 800);
        })();
        return;
      }

      reconnectTimerRef.current = window.setTimeout(() => {
        connect();
      }, 1500);
    };
  }, [deviceId, recordClockSample, roomId, startHttpSync]);

  useEffect(() => {
    unmountedRef.current = false;
    stopReconnectRef.current = false;
    wsEverOpenedRef.current = false;
    wsFailureCountRef.current = 0;
    transportRef.current = 'ws';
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
        const resp = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password }),
        });
        if (!resp.ok) {
          const data = (await resp.json().catch(() => ({}))) as { error?: string };
          return data.error || 'Incorrect password.';
        }
        pendingPasswordRef.current = password;
        setPasswordRequired(false);
        setError(null);
        stopReconnectRef.current = false;

        if (transportRef.current === 'http') {
          await startHttpSync(password);
        } else if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          sendMessage({
            type: 'room:join',
            roomId,
            deviceId,
            deviceName: localDeviceName,
            platform: detectPlatformLabel(),
            password,
          });
        } else {
          connect();
        }
        return null;
      } catch {
        return 'Unable to verify room password.';
      }
    },
    [connect, deviceId, localDeviceName, roomId, sendMessage, startHttpSync],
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
