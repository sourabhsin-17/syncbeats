import { useEffect, useState } from 'react';
import { LandingPage, type CreateRoomOptions, type CreateRoomResult } from './components/LandingPage';
import { RoomWorkspace } from './components/RoomWorkspace';
import { createListeningRoom, normalizeRoomCode } from './lib/roomService';

function sanitizeRoomCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = normalizeRoomCode(raw);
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
      const { roomId } = await createListeningRoom(options);
      navigateToRoom(roomId);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error && err.message
            ? err.message
            : 'Could not create listening room.',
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
