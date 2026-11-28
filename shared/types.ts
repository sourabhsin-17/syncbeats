export type MusicProvider =
  | 'builtin'
  | 'uploaded'
  | 'direct_url'
  | 'youtube'
  | 'spotify'
  | 'apple_music';

export type BuiltinBeatKey =
  | 'afterhours'
  | 'boombap'
  | 'cypher'
  | 'lofi'
  | 'drill'
  | 'golden';

export type RoomVisibility = 'public' | 'private';
export type ControlMode = 'collaborative' | 'host_only';

export interface Track {
  id: string;
  title: string;
  artist: string;
  durationSec: number;
  bpm: number;
  sourceType: 'builtin' | 'uploaded' | 'external';
  provider: MusicProvider;
  builtinKey?: BuiltinBeatKey;
  mediaUrl?: string;
  externalUrl?: string;
  youtubeId?: string;
  artworkUrl?: string;
  slideUrls?: string[];
  addedBy: string;
  addedByDeviceId: string;
  votes: string[];
  addedAt: number;
}

export interface RoomDevice {
  id: string;
  name: string;
  platform: string;
  rttMs: number;
  offsetMs: number;
  driftMs: number;
  audioReady: boolean;
  isHost: boolean;
  online: boolean;
  joinedAt: number;
  lastSeenAt: number;
}

export interface ChatMessage {
  id: string;
  deviceId: string;
  senderName: string;
  text: string;
  timestamp: number;
  system?: boolean;
}

export interface RoomState {
  roomId: string;
  roomName: string;
  visibility: RoomVisibility;
  hasPassword: boolean;
  maxCapacity: number;
  controlMode: ControlMode;
  hostDeviceId: string;
  queue: Track[];
  currentTrackIndex: number;
  isPlaying: boolean;
  anchorServerTime: number;
  anchorPositionSec: number;
  devices: RoomDevice[];
  chat: ChatMessage[];
  updatedAt: number;
}

export interface PublicRoomSummary {
  roomId: string;
  roomName: string;
  visibility: RoomVisibility;
  hasPassword: boolean;
  memberCount: number;
  maxCapacity: number;
  isPlaying: boolean;
  currentTrackTitle: string;
  controlMode: ControlMode;
}
