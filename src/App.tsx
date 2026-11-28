import { useEffect, useState } from 'react';
import { LandingPage, type CreateRoomOptions, type CreateRoomResult } from './components/LandingPage';
import { RoomWorkspace } from './components/RoomWorkspace';
import { getRoomAuthStorageKey } from './hooks/useSyncRoom';
import { fetchApi, readApiError } from './lib/config';

function sanitizeRoomCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
  return cleaned.length >= 4 ? cleaned : null;
}

function getRoomCodeFromUrl(): string | null {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = sanitizeRoomCode(params.get('room'));
  if (fromQuery) return fromQuery;

  const pathMatch = /^\/(?:room|r)\/([A-Za-z0-9]{4,10})\/?$/i.exec(window.location.pathname);
  if (pathMatch?.[1]) {
    return sanitizeRoomCode(pathMatch[1]);
  }
  return null;
}

export default function App() {
  const [activeRoomId, setActiveRoomId] = useState<string | null>(() => getRoomCodeFromUrl());
  const [isCreating, setIsCreating] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  useEffect(() => {
    const handlePopState = () => {
      setActiveRoomId(getRoomCodeFromUrl());
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const navigateToRoom = (roomCode: string) => {
    const url = new URL(window.location.href);
    url.pathname = '/';
    url.searchParams.set('room', roomCode);
    window.history.pushState({}, '', url.toString());
    setActiveRoomId(roomCode);
  };

  const handleCreateRoom = async (options: CreateRoomOptions): Promise<CreateRoomResult> => {
    if (isCreating) {
      return { ok: false, error: 'Room creation already in progress.' };
    }
    setIsCreating(true);
    setJoinError(null);
    try {
      const resp = await fetchApi('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(options),
      });
      if (!resp.ok) {
        const errInfo = await readApiError(resp, 'Could not create listening room.');
        return { ok: false, error: errInfo.message };
      }
      const data = (await resp.json()) as { roomId: string; authToken?: string };
      if (!data?.roomId) {
        return { ok: false, error: 'Server returned an invalid room response.' };
      }
      if (typeof data.authToken === 'string' && data.authToken) {
        sessionStorage.setItem(getRoomAuthStorageKey(data.roomId), data.authToken);
      }
      navigateToRoom(data.roomId);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error && err.message
            ? `Unable to reach room server (${err.message}).`
            : 'Unable to reach room server. Check your network connection and backend URL.',
      };
    } finally {
      setIsCreating(false);
    }
  };

  const handleJoinRoom = (roomCode: string) => {
    setJoinError(null);
    const cleaned = sanitizeRoomCode(roomCode);
    if (!cleaned) {
      setJoinError('Room code must be at least 4 characters.');
      return;
    }
    navigateToRoom(cleaned);
  };

  const handleLeaveRoom = () => {
    const url = new URL(window.location.href);
    url.pathname = '/';
    url.searchParams.delete('room');
    window.history.pushState({}, '', url.toString());
    setActiveRoomId(null);
  };

  if (activeRoomId) {
    return <RoomWorkspace roomId={activeRoomId} onLeaveRoom={handleLeaveRoom} />;
  }

  return (
    <LandingPage
      onCreateRoom={handleCreateRoom}
      onJoinRoom={handleJoinRoom}
      isCreating={isCreating}
      joinError={joinError}
    />
  );
}
