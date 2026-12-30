import { io, type Socket } from 'socket.io-client';
import { freemem } from 'node:os';
import { join } from 'node:path';
import type { WorldsDesktop } from '../social/worlds-desktop';
import type {
  WorldsEvent,
  WorldsSnapshot,
  WorldsVoiceStatus,
} from '../../shared/social/battly-worlds-contract';
import type { SocialService } from '../social/social-service';
import {
  normalizeSocialUsername,
  normalizeSocialAction,
} from '../../shared/social/social-contract';
import { normalizeWorldsSignal } from '../social/worlds-room-channel';
import {
  newProfile,
  playControls,
  playPanels,
  type PlayPanel,
  type GameHostEvent,
  type StudioInfo,
  type StudioEvent,
  type GameSample,
  type PlayOperations,
  type PartyInfo,
  type RelayMessage,
  type RelayAction,
  type OverlayProfile,
  type MusicSync,
  type PlayPeer,
  type VoiceSignalData,
} from '../../shared/social/play-overlay';
import {
  normalizeMusicControlAction,
  type MusicPlaybackState,
} from '../../shared/music/music-contract';
import { normalizeMusicOverlayCommand } from '../../shared/music/music-overlay';
import { ProfileStore, record } from './profile';
import { GameGallery } from './gallery';

type Identity = { token: string; username: string; premium: boolean };
interface Services {
  directory: string;
  root: string;
  version: string;
  pid: number;
  ui: WorldsDesktop;
  player: () => Promise<Identity>;
  theme?: () => Promise<string>;
  translate?: (source: string) => string;
  music: () => MusicPlaybackState;
  playback: (channel: 'musicControl' | 'musicOverlayControl', value: unknown) => void;
  snapshot: () => WorldsSnapshot | undefined;
  guestPort: (session: Identity, code: string, signal: AbortSignal) => Promise<number>;
  prepare: (session: Identity, id: string, signal: AbortSignal) => Promise<{ name: string }>;
  manual?: (
    session: Identity,
    id: string,
    index: number,
    action: 'open' | 'select',
  ) => Promise<void>;
  preview: (
    session: Identity,
    id: string,
    signal: AbortSignal,
  ) => Promise<PlayOperations['compare'][1]>;
  leave: () => Promise<unknown>;
  releaseRoomVoice: () => void;
  social: () => SocialService;
  host: (e: GameHostEvent) => void;
  socket?: (token: string) => Socket;
}
const commandErrors: Record<string, string> = {
  offline: 'Tu amigo no tiene el overlay conectado.',
  permission: 'Solo el anfitrión puede hacerlo.',
  membership: 'Vuelve a conectarte a la sala.',
  expired: 'La invitación ha caducado.',
  rate: 'Espera unos segundos antes de repetirlo.',
  closed: 'La sesión ha terminado.',
};
export class PlaySession {
  readonly stop = new AbortController();
  readonly gallery: GameGallery;
  readonly ready: Promise<void>;
  #profiles?: ProfileStore;
  #options = newProfile();
  #socket?: Socket;
  #self = '';
  #username = '';
  #accent?: string;
  #voice?: WorldsVoiceStatus;
  #party: PartyInfo | null = null;
  #room = '';
  #bound = '';
  #ice: PartyInfo['iceServers'] = [];
  #sample: GameSample = {};
  #resumePanels?: PlayPanel[];
  #resumeControls?: StudioInfo['resumeControls'];
  #ping = 0;
  #lastPosition = 0;
  #lastProgress = 0;
  #lastUpdate = 0;
  #lastPlaybackAt = 0;
  #lastPlayback?: MusicPlaybackState;
  #canTalk = false;
  #metrics = false;
  #duck = false;
  #unduck?: ReturnType<typeof setTimeout>;
  #tick?: ReturnType<typeof setInterval>;
  #binding = false;
  #listening = '';
  #songs = new Map<string, MusicSync>();
  #near = new Map<string, number>();
  #compare?: AbortController;
  #preparation?: { id: string; controller: AbortController; index?: number };
  #joining = false;
  native = false;
  constructor(readonly service: Services) {
    this.gallery = new GameGallery(join(service.root, 'Capturas'), service.translate);
    this.ready = this.start();
  }
  get party() {
    return this.#party;
  }
  get mode() {
    return this.#options.mode;
  }
  get profile() {
    return this.#options;
  }
  get pid() {
    return this.service.pid;
  }
  get privateMode() {
    return this.#options.mode === 'streamer';
  }
  emit(e: StudioEvent) {
    if (!this.stop.signal.aborted) {
      this.service.ui.sendStudio(e);
    }
  }
  host(e: GameHostEvent) {
    if (!this.stop.signal.aborted) {
      this.service.host(e);
    }
  }
  async identity() {
    const a = await this.service.player();
    this.stop.signal.throwIfAborted();
    if (!this.#username || a.username !== this.#username) {
      throw new Error('La cuenta ha cambiado. Vuelve a abrir la partida.');
    }
    return a;
  }
  async start() {
    const s = this.service;
    // Theme changes can arrive while a saved profile is loading.
    void s
      .theme?.()
      .then((color) => {
        if (this.#accent === undefined && !this.stop.signal.aborted) {
          this.theme(color);
        }
      })
      .catch(() => undefined);
    const user = await s.player().catch(() => null);
    if (this.stop.signal.aborted) {
      return;
    }
    this.#username = user?.username ?? '';
    this.#profiles = new ProfileStore(s.root, s.directory, this.#username);
    this.#options = await this.#profiles.load();
    if (this.stop.signal.aborted) {
      return;
    }
    this.apply();
    this.room(s.snapshot());
    if (!user) {
      return;
    }
    const socket = (this.#socket =
      s.socket?.(user.token) ??
      io('https://api.battlylauncher.com/play-overlay', {
        autoConnect: false,
        forceNew: true,
        auth: { token: user.token },
        reconnectionDelay: 2000,
        reconnectionDelayMax: 15000,
        transports: ['polling', 'websocket'],
        tryAllTransports: true,
        timeout: 10000,
      }));
    socket.on('player', (self: PlayPeer) => {
      if (!self || self.username !== user.username || !self.userId) {
        socket.disconnect();
        return;
      }
      this.#self = self.userId;
      this.emit({ type: 'connected', value: true });
      this.capabilities();
      this.bind();
    });
    socket.on('play', (message: RelayMessage) => this.incoming(message));
    socket.on('disconnect', () => {
      this.#ping = 0;
      this.#bound = '';
      this.#self = '';
      this.#songs.clear();
      this.#listening = '';
      this.#resetProximity();
      if (this.#party) {
        this.#party = null;
        this.host({ type: 'party', group: null });
      }
      this.emit({ type: 'connected', value: false });
    });
    socket.connect();
    this.#tick = setInterval(() => {
      if (!socket.connected) {
        return;
      }
      if (this.#room !== this.#bound) {
        this.bind();
      }
      const started = Date.now();
      void this.relay({ type: 'ping' })
        .then(() => {
          this.#ping = Math.max(1, Date.now() - started);
          if (this.#room && this.#room === this.#bound) {
            this.send({ type: 'room-info', ping: this.#ping });
          }
          this.publishSample();
        })
        .catch(() => {});
      for (const [id, at] of this.#near) {
        if (Date.now() - at > 6000) {
          this.#near.delete(id);
          this.host({ type: 'peerDistance', userId: id, gain: 1 });
        }
      }
    }, 5000);
    this.#tick.unref();
  }
  #resetProximity() {
    // Voice can stay connected while the overlay loses position updates.
    for (const id of this.#near.keys()) {
      this.host({ type: 'peerDistance', userId: id, gain: 1 });
    }
    this.#near.clear();
  }
  apply() {
    this.service.ui.applyProfile(this.#options);
    const { duck, ptt, warnMuted, proximity } = this.#options;
    this.host({ type: 'settings', settings: { duck, ptt, warnMuted, proximity } });
    if (!duck) {
      this.duck(false);
    }
    if (!proximity) {
      this.#near.clear();
    }
  }
  capabilities() {
    this.emit({
      type: 'capabilities',
      canTalkKey: this.#canTalk,
      canCapture: this.gallery.available,
      self: this.#self,
      roomIce: this.#ice,
    });
  }
  close() {
    if (this.stop.signal.aborted) {
      return;
    }
    this.host({ type: 'stop' });
    this.stop.abort();
    this.#socket?.disconnect();
    clearInterval(this.#tick);
    clearTimeout(this.#unduck);
    this.gallery.clear();
    this.service.ui.setMeter(false);
  }
  room(snapshot?: WorldsSnapshot) {
    const room = snapshot && ['joined', 'hosting'].includes(snapshot.state) ? snapshot.code : '';
    if (room === this.#room) {
      return;
    }
    this.#preparation?.controller.abort();
    this.#ice = [];
    this.#resetProximity();
    this.#songs.clear();
    this.#listening = '';
    this.#room = room;
    this.bind();
  }
  bind() {
    if (!this.#socket?.connected || this.#binding || this.#room === this.#bound) {
      return;
    }
    const code = this.#room;
    this.#binding = true;
    void this.relay({ type: 'bind', code })
      .then(() => {
        this.#bound = code;
      })
      .catch(() => {})
      .finally(() => {
        this.#binding = false;
        if (this.#room !== code) {
          this.bind();
        }
      });
  }
  async relay(action: RelayAction, to?: string) {
    const socket = this.#socket;
    if (!socket?.connected) {
      throw new Error('No hay conexión con Battly Social.');
    }
    const reply = (await socket.timeout(7000).emitWithAck('action', { action, to })) as {
      ok?: boolean;
      error?: string;
    };
    if (!reply?.ok) {
      throw new Error(
        commandErrors[reply?.error ?? ''] ?? 'No se pudo completar la acción en esta sala.',
      );
    }
  }
  send(a: RelayAction, to?: string) {
    void this.relay(a, to).catch(() => {});
  }
  incoming(m: RelayMessage) {
    if (
      !m?.from?.userId ||
      !m.data?.type ||
      this.stop.signal.aborted ||
      (m.room && m.room !== this.#room)
    ) {
      return;
    }
    const from = m.from.userId,
      d = m.data;
    if (d.type === 'voice-group') {
      if (d.group && !this.#party) {
        this.service.releaseRoomVoice();
        this.#voice = undefined;
      }
      this.#party = d.group;
      this.host({ type: 'party', group: d.group });
    }
    if (d.type === 'party-signal') {
      if (this.#party?.users.some((u) => u.userId === from)) {
        this.host({ type: 'signal', from: m.from, data: d });
      }
      return;
    }
    if (d.type === 'position') {
      const here = this.#sample.position,
        there = d.position;
      if (!here || !this.#options.proximity) {
        return;
      }
      const distance =
        here.dimension === there.dimension
          ? Math.hypot(here.x - there.x, here.y - there.y, here.z - there.z)
          : Infinity;
      this.#near.set(from, Date.now());
      this.host({
        type: 'peerDistance',
        userId: from,
        gain: Math.min(1, Math.max(0, (48 - distance) / 40)),
      });
      return;
    }
    if (d.type === 'music') {
      if (d.song) {
        this.#songs.set(from, d.song);
      } else {
        this.#songs.delete(from);
      }
      if (this.#listening === from) {
        if (d.song) {
          this.host({ type: 'listen', song: d.song });
        } else {
          this.#listening = '';
        }
      }
    }
    if (d.type === 'removed' && m.room === this.#room && m.room) {
      void this.service.leave().catch(() => {});
    }
    this.emit({ type: 'relay', message: m });
  }
  signal(to: unknown, raw: unknown) {
    const signal = normalizeWorldsSignal(raw);
    if (typeof to !== 'string' || !signal || !this.#party?.users.some((u) => u.userId === to)) {
      throw new Error('Participante no disponible.');
    }
    return this.relay({ type: 'party-signal', signal: signal as unknown as VoiceSignalData }, to);
  }
  voice(status: WorldsVoiceStatus) {
    const previous = this.#voice;
    this.#voice = status;
    if (
      this.#party &&
      (!previous ||
        previous.connected !== status.connected ||
        previous.muted !== status.muted ||
        previous.deafened !== status.deafened)
    ) {
      this.send({
        type: 'state',
        connected: status.connected,
        muted: status.muted || status.deafened,
      });
    }
    if (!status.connected || status.deafened) {
      this.duck(false);
    }
  }
  duck(active: boolean) {
    clearTimeout(this.#unduck);
    if (active !== this.#duck) {
      this.#duck = active;
      this.host({ type: 'duck', active });
    }
    if (active) {
      this.#unduck = setTimeout(() => this.duck(false), 750);
    }
  }
  speakers(speakers: { level: number }[]) {
    if (
      this.#options.duck &&
      this.#voice?.connected &&
      !this.#voice.deafened &&
      speakers.some((s) => s.level > 0.015)
    ) {
      this.duck(true);
    }
  }
  event(event: WorldsEvent) {
    if (event.type === 'snapshot') {
      this.room(event.snapshot);
    }
    if (event.type === 'closed') {
      this.room();
    }
    if (event.type === 'voice' && event.event.type === 'ready') {
      this.#ice = event.event.iceServers;
      this.#bound = '';
      this.capabilities();
      this.bind();
    }
    if (
      (event.type === 'content-progress' || event.type === 'content-manual') &&
      this.#preparation?.id === event.id
    ) {
      this.#preparation.index = event.type === 'content-manual' ? event.index : undefined;
    }
    if (
      (event.type === 'content-progress' || event.type === 'content-manual') &&
      this.#room &&
      (event.type === 'content-manual' ||
        Date.now() - this.#lastProgress > 500 ||
        event.completed === event.total)
    ) {
      this.#lastProgress = Date.now();
      this.send({ type: 'progress', completed: event.completed, total: event.total });
    }
  }
  hotkey(key: keyof OverlayProfile['shortcuts'], held?: boolean) {
    if (key === 'talk') {
      this.host({ type: 'hold', held: held === true && this.#options.ptt });
      return;
    }
    this.emit({ type: 'hotkey', key, held });
  }
  sample(data: GameSample & { hwnd?: string; ptt?: boolean }) {
    const canCapture = this.gallery.available,
      canTalk = this.#canTalk;
    if (data.hwnd) {
      this.gallery.use(data.hwnd);
    }
    if (data.ptt) {
      this.#canTalk = true;
    }
    if (canTalk !== this.#canTalk || canCapture !== this.gallery.available) {
      this.capabilities();
    }
    if (
      data.gameMiB === undefined &&
      data.heapMiB === undefined &&
      data.fps === undefined &&
      !data.position
    ) {
      return;
    }
    if (data.fps !== undefined && Number.isFinite(data.fps)) {
      this.#sample.frameSampleAt = Date.now();
    }
    if (data.heapMiB !== undefined && data.ping === undefined) {
      delete this.#sample.ping;
    }
    if (data.gameMiB !== undefined && data.gpu === undefined) {
      delete this.#sample.gpu;
    }
    for (const key of [
      'fps',
      'p99',
      'cpu',
      'gpu',
      'gameMiB',
      'heapMiB',
      'maxHeapMiB',
      'ping',
    ] as const) {
      const n = data[key];
      if (n !== undefined && Number.isFinite(n) && n >= 0) {
        this.#sample[key] = n;
      }
    }
    if (data.position) {
      this.#sample.position = data.position;
      if (this.#room && this.#options.proximity && Date.now() - this.#lastPosition >= 700) {
        this.#lastPosition = Date.now();
        this.send({ type: 'position', position: data.position });
      }
    }
    this.publishSample();
  }
  publishSample() {
    if (!this.#metrics || Date.now() - this.#lastUpdate < 450) {
      return;
    }
    this.#lastUpdate = Date.now();
    this.emit({
      type: 'metrics',
      sample: {
        ...this.#sample,
        availableMiB: Math.round(freemem() / 1048576),
        roomPing: this.#ping || undefined,
      },
    });
  }
  theme(accent: string) {
    if (accent !== this.#accent && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(accent)) {
      this.#accent = accent;
      this.emit({ type: 'theme', accent });
    }
  }
  playback(state: MusicPlaybackState) {
    // A paused track may never send another tick after its artwork arrives.
    const now = Date.now();
    const previous = this.#lastPlayback;
    if (
      previous &&
      now - this.#lastPlaybackAt < 320 &&
      previous.playing === state.playing &&
      previous.trackId === state.trackId &&
      previous.thumbnailUrl === state.thumbnailUrl &&
      previous.title === state.title &&
      previous.artist === state.artist
    ) {
      return;
    }
    this.#lastPlaybackAt = now;
    this.#lastPlayback = state;
    this.emit({ type: 'playback', state });
  }
  async run(key: string, v: unknown) {
    await this.ready;
    this.stop.signal.throwIfAborted();
    const s = this.service,
      raw = record(v);
    switch (key) {
      case 'state':
        return {
          username: this.#username,
          profile: this.#options,
          resumePanels: this.#resumePanels,
          resumeControls: this.#resumeControls,
          available: !!this.#self,
          music: s.music(),
          joinedParty: this.#party,
          canTalkKey: this.#canTalk,
          canCapture: this.gallery.available,
          self: this.#self,
          roomIce: this.#ice,
          version: s.version,
          native: this.native,
          accent: this.#accent ?? s.music().overlay?.accent ?? '',
          media: { recording: false, sharing: false, seconds: 0 },
        } satisfies StudioInfo;
      case 'options': {
        if (!this.#profiles) {
          throw new Error('Perfil no disponible.');
        }
        this.#options = await this.#profiles.save(v, this.#options);
        if (!this.stop.signal.aborted) {
          this.apply();
        }
        return this.#options;
      }
      case 'visible':
        if (raw.idle === true && Array.isArray(raw.resumePanels)) {
          // Keep the open cards only for this running game. Never serialize
          // window content, form input or the selected friend to disk.
          const names = raw.resumePanels
            .slice(0, playPanels.length)
            .filter((p): p is PlayPanel => playPanels.includes(p as PlayPanel));
          this.#resumePanels = names.length ? [...new Set(names)] : undefined;
          this.#resumeControls = playControls(raw.resumeControls);
        }
        s.ui.setLive(raw.live === true, raw.idle === true);
        this.#metrics = raw.metrics === true || raw.telemetry === true;
        s.ui.setMeter(raw.metrics === true);
        this.publishSample();
        return;
      case 'playback': {
        if (typeof v === 'string') {
          return s.playback('musicControl', normalizeMusicControlAction(v));
        }
        const op = normalizeMusicOverlayCommand(v);
        if (['queue', 'volume', 'seek'].includes(op.type)) {
          return s.playback('musicOverlayControl', op);
        }
        break;
      }
      case 'compare':
        if (typeof v === 'string') {
          this.#compare?.abort();
          this.#compare = new AbortController();
          return s.preview(
            await this.identity(),
            v,
            AbortSignal.any([this.#compare.signal, this.stop.signal]),
          );
        }
        break;
      case 'connect': {
        if (
          !this.native ||
          this.#joining ||
          typeof raw.code !== 'string' ||
          raw.code !== this.#room
        ) {
          break;
        }
        const code = raw.code,
          surface = s.ui.currentSurface(this.pid);
        if (!surface?.open) {
          break;
        }
        this.#joining = true;
        try {
          const port = await s.guestPort(await this.identity(), code, this.stop.signal);
          await surface.joinWorld(port, () => {
            const room = s.snapshot();
            return (
              !this.stop.signal.aborted &&
              room?.code === code &&
              room.state === 'joined' &&
              room.address === '127.0.0.1:' + port &&
              s.ui.currentSurface(this.pid) === surface
            );
          });
          return;
        } finally {
          this.#joining = false;
        }
      }
      case 'prepare': {
        const room = s.snapshot();
        if (
          this.#preparation ||
          !this.#room ||
          room?.state !== 'joined' ||
          room.code !== this.#room ||
          typeof v !== 'string' ||
          !v ||
          v !== room.sharedContentId
        ) {
          break;
        }
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, this.stop.signal]);
        this.#preparation = { id: v, controller };
        try {
          const identity = await this.identity();
          signal.throwIfAborted();
          return await s.prepare(identity, v, signal);
        } catch (error) {
          if (signal.aborted) {
            return null;
          }
          throw error;
        } finally {
          this.#preparation = undefined;
          if (room.code === this.#room && this.#lastProgress && !this.stop.signal.aborted) {
            this.send({ type: 'progress-end' });
          }
          this.#lastProgress = 0;
        }
      }
      case 'cancelPrepare':
        if (this.#preparation && this.#preparation.id === v) {
          this.#preparation.controller.abort();
        }
        return;
      case 'manual': {
        const active = this.#preparation;
        if (
          !s.manual ||
          !active ||
          active.id !== raw.id ||
          active.index === undefined ||
          active.index !== raw.index ||
          (raw.action !== 'open' && raw.action !== 'select')
        ) {
          break;
        }
        const identity = await this.identity();
        if (
          active !== this.#preparation ||
          active.controller.signal.aborted ||
          active.index !== raw.index
        ) {
          break;
        }
        return s.manual(identity, active.id, active.index, raw.action);
      }
      case 'social':
        return s.social().snapshot((await this.identity()).token);
      case 'friend': {
        const { token } = await this.identity();
        await s
          .social()
          .action(token, normalizeSocialAction(raw.action), normalizeSocialUsername(raw.username));
        return s.social().snapshot(token);
      }
      case 'listen': {
        if (typeof raw.userId !== 'string') {
          break;
        }
        if (!raw.userId) {
          this.#listening = '';
          return;
        }
        const song = this.#songs.get(raw.userId);
        if (!song) {
          throw new Error('Esta canción ya no está disponible.');
        }
        this.#listening = raw.userId;
        this.host({ type: 'listen', song });
        return;
      }
      case 'relay': {
        const action = record(raw.action);
        if (
          !this.#self ||
          typeof action.type !== 'string' ||
          [
            'bind',
            'party-signal',
            'state',
            'position',
            'progress',
            'progress-end',
            'ping',
            'room-info',
          ].includes(action.type)
        ) {
          break;
        }
        return this.relay(action as RelayAction, typeof raw.to === 'string' ? raw.to : undefined);
      }
      case 'authorize':
        return this.gallery.authorize(v);
      case 'saveMedia':
        return this.gallery.save(v);
      case 'gallery':
        return this.gallery.list();
      case 'thumbnail':
        return this.gallery.open(v, true);
      case 'view':
        return this.gallery.open(v, false);
      case 'lyrics':
        return this.gallery.lyrics();
    }
    throw new Error('Acción no disponible en esta partida.');
  }
}
