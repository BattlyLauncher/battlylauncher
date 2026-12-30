import type { MusicPlaybackState, MusicControlAction } from '../music/music-contract';
import type { MusicOverlayCommand } from '../music/music-overlay';
import type { SocialAction, SocialSnapshot } from './social-contract';

/** The same accent serves as text on navy and as a button with dark text.
 * Preserve custom hues, lifting dark launcher colours until both are legible. */
export function overlayTint(color: string | undefined) {
  const rgb = color?.slice(0, 7).toLowerCase();
  if (!rgb || !/^#[a-f0-9]{6}$/.test(rgb) || rgb === '#3e8ed0') {
    return '#77cdff';
  }
  const components = [1, 3, 5].map((i) => parseInt(rgb.slice(i, i + 2), 16));
  const weights = [0.2126, 0.7152, 0.0722];
  for (let amount = 0; amount <= 20; amount++) {
    const lifted = components.map((c) => Math.round(c + ((255 - c) * amount) / 20));
    const luminance = lifted.reduce((sum, c, i) => {
      const v = c / 255;
      return sum + weights[i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    }, 0);
    if (luminance >= 0.43) {
      return '#' + lifted.map((c) => c.toString(16).padStart(2, '0')).join('');
    }
  }
  return '#fff';
}

export type PlayPanel =
  | 'voice'
  | 'music'
  | 'social'
  | 'world'
  | 'metrics'
  | 'gallery'
  | 'options'
  | 'request'
  | 'map'
  | 'stream';
export interface WidgetLayout {
  x: number;
  y: number;
  width: number;
  opacity: number;
  pinned: boolean;
}
export type LayoutName = 'default' | 'competitive' | 'streamer';
export interface OverlayProfile {
  mode: LayoutName;
  layouts: Partial<Record<PlayPanel, WidgetLayout>>;
  duck: boolean;
  accent: string;
  notifications: boolean;
  shortcuts: Record<'mute' | 'deafen' | 'clip' | 'shot' | 'talk', string>;
  ptt: boolean;
  warnMuted: boolean;
  proximity: boolean;
  animations: boolean;
}
export const playPanels: PlayPanel[] = [
  'voice',
  'music',
  'social',
  'world',
  'metrics',
  'gallery',
  'options',
  'request',
  'map',
  'stream',
];
export const defaultPlayShortcuts = {
  mute: 'Control+Shift+M',
  deafen: 'Control+Shift+D',
  clip: 'Control+Shift+F8',
  shot: 'Control+Shift+F2',
  talk: 'V',
};
export const newProfile = (): OverlayProfile => ({
  mode: 'default',
  layouts: {},
  duck: true,
  accent: '',
  notifications: true,
  shortcuts: { ...defaultPlayShortcuts },
  ptt: false,
  warnMuted: false,
  proximity: false,
  animations: true,
});

export interface GamePosition {
  x: number;
  y: number;
  z: number;
  dimension: string;
  yaw?: number;
}
export interface GameSample {
  fps?: number;
  frameSampleAt?: number;
  roomPing?: number;
  gameMiB?: number;
  cpu?: number;
  gpu?: number;
  availableMiB?: number;
  maxHeapMiB?: number;
  heapMiB?: number;
  position?: GamePosition;
  ping?: number;
  p99?: number;
}
export interface ClipEntry {
  name: string;
  at: number;
  movie: boolean;
  bytes: number;
}
export interface StreamState {
  sharing: boolean;
  recording: boolean;
  seconds: number;
  error?: string;
}
export type PlayPeer = {
  userId: string;
  username: string;
  voiceConnected?: boolean;
  muted?: boolean;
};
export type PartyInfo = {
  code: string;
  owner: string;
  users: PlayPeer[];
  self: string;
  iceServers?: { urls: string[]; username?: string; credential?: string }[];
};
export interface VoiceSignalData {
  type: 'offer' | 'answer' | 'candidate' | 'restart';
  sdp?: string;
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string;
}
export interface MusicSync {
  id: string;
  time: number;
  playing: boolean;
  title: string;
  artist: string;
}
export type RelayData =
  | { type: 'message'; text: string }
  | { type: 'invite-voice'; party: string }
  | { type: 'voice-group'; group: PartyInfo | null }
  | { type: 'party-signal' | 'screen-signal'; signal: VoiceSignalData }
  | { type: 'request'; version: string }
  | { type: 'admin-request' }
  | { type: 'admin-response'; accepted: boolean }
  | { type: 'answered'; allowed: boolean }
  | { type: 'access'; moderator: boolean; host: boolean }
  | { type: 'removed' }
  | { type: 'position'; position: GamePosition }
  | { type: 'marker'; label: string; position: GamePosition }
  | { type: 'progress'; completed: number; total: number }
  | { type: 'progress-end' }
  | { type: 'music'; song: MusicSync | null }
  | { type: 'screen'; available: boolean }
  | { type: 'watch'; watching: boolean }
  | { type: 'state'; connected: boolean; muted: boolean }
  | { type: 'room-info'; ping: number };
export type RelayAction =
  | RelayData
  | {
      type:
        | 'party-new'
        | 'party-exit'
        | 'kick'
        | 'grant'
        | 'revoke'
        | 'ban'
        | 'handover'
        | 'accept-admin'
        | 'decline-admin'
        | 'decline'
        | 'allow'
        | 'ping';
    }
  | { type: 'party-join'; party: string }
  | { type: 'bind'; code: string };
export interface RelayMessage {
  from: PlayPeer;
  room?: string;
  data: RelayData;
}
export type MediaAction = 'screenshot' | 'record' | 'stop' | 'save' | 'share' | 'unshare';
/** Small UI choices held only for the lifetime of the running game. */
export interface PlayControls {
  musicQueue: boolean;
  voiceDevices: boolean;
}
export function playControls(value?: unknown): PlayControls {
  const v = (value && typeof value === 'object' ? value : {}) as Partial<PlayControls>;
  return {
    musicQueue: v.musicQueue === true,
    voiceDevices: v.voiceDevices === true,
  };
}
export interface StudioInfo {
  profile: OverlayProfile;
  resumePanels?: PlayPanel[];
  resumeControls?: PlayControls;
  music: MusicPlaybackState;
  username: string;
  accent: string;
  native: boolean;
  media: StreamState;
  joinedParty: PartyInfo | null;
  available: boolean;
  canTalkKey: boolean;
  version: string;
  roomIce: PartyInfo['iceServers'];
  self: string;
  canCapture: boolean;
}
export interface PlayOperations {
  state: [undefined, StudioInfo];
  options: [OverlayProfile, OverlayProfile];
  social: [undefined, SocialSnapshot];
  friend: [{ action: SocialAction; username: string }, SocialSnapshot];
  compare: [
    string,
    { version: string; total: number; missing: string[]; extra: number; omittedFileCount?: number },
  ];
  connect: [{ code: string }, void];
  prepare: [string, { name: string } | null];
  cancelPrepare: [string, void];
  manual: [{ id: string; index: number; action: 'open' | 'select' }, void];
  playback: [MusicControlAction | MusicOverlayCommand, void];
  relay: [{ to?: string; action: RelayAction }, void];
  listen: [{ userId: string }, void];
  authorize: [{ kind: 'record' | 'share' | 'screenshot'; reuse: boolean }, boolean];
  saveMedia: [{ movie: boolean; data: Uint8Array }, void];
  gallery: [undefined, ClipEntry[]];
  view: [string, void];
  thumbnail: [string, string];
  lyrics: [undefined, string];
  visible: [
    {
      live: boolean;
      metrics: boolean;
      telemetry?: boolean;
      idle?: boolean;
      resumePanels?: PlayPanel[];
      resumeControls?: PlayControls;
    },
    void,
  ];
}
export type StudioEvent =
  | { type: 'init' }
  | {
      type: 'capabilities';
      canTalkKey: boolean;
      canCapture: boolean;
      self: string;
      roomIce: PartyInfo['iceServers'];
    }
  | { type: 'voice-warning' }
  | { type: 'hotkey'; key: keyof typeof defaultPlayShortcuts; held?: boolean }
  | { type: 'key'; chord: string }
  | { type: 'hud'; boxes: number[][]; notice?: number[]; localPort: number }
  | { type: 'relay'; message: RelayMessage }
  | { type: 'connected'; value: boolean }
  | { type: 'playback'; state: MusicPlaybackState }
  | { type: 'metrics'; sample: GameSample }
  | { type: 'notice'; message: string }
  | { type: 'release' }
  | { type: 'theme'; accent: string };
export interface PlayOverlayApi {
  call<K extends keyof PlayOperations>(
    key: K,
    ...args: PlayOperations[K][0] extends undefined ? [] : [PlayOperations[K][0]]
  ): Promise<PlayOperations[K][1]>;
  onEvent(listener: (event: StudioEvent) => void): () => void;
}
export interface SessionMusicCommand {
  type: 'listen';
  song: MusicSync;
}
export type GameHostEvent =
  | { type: 'settings'; settings: Pick<OverlayProfile, 'duck' | 'proximity' | 'ptt' | 'warnMuted'> }
  | { type: 'hold'; held: boolean }
  | { type: 'peerDistance'; userId: string; gain: number }
  | { type: 'duck'; active: boolean }
  | SessionMusicCommand
  | { type: 'party'; group: PartyInfo | null }
  | { type: 'signal'; from: PlayPeer; data: RelayData }
  | { type: 'stop' };
