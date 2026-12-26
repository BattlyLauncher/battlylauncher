import { readBoundedResponse } from '../network/read-bounded-response';
import {
  matchesWorldsVersion,
  parseWorldsVersion,
  worldsVersionId,
} from '../../shared/social/worlds-version';
import { instanceIdPattern, type InstanceSummary } from '../../shared/minecraft/instance';
import type { InstanceStore } from '../minecraft/instance-store';
import type { CurseForgeModpackInstaller } from '../mods/curseforge-modpack-installer';
import {
  identifyWorldsFile,
  isWorldsContentId,
  parseWorldsContent,
  populateWorldsContent,
  verifyWorldsContent,
  type ManualWorldsFile,
  type WorldsContent,
} from './worlds-content';
import { connect as connectTcp } from 'node:net';
import {
  defaultWorldsPreferences,
  type WorldsPreferences,
} from '../../shared/settings/game-preferences';
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { invitationDates } from '../../shared/social/invitation-retention';
import { readBoundedRegularFile, writeFileAtomically } from '../files/atomic-file';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { WorldsRoomChannel } from './worlds-room-channel';
import type { WorldsEvent, WorldsPublicRoom } from '../../shared/social/battly-worlds-contract';
import { io, type Socket } from 'socket.io-client';
import type {
  WorldsAction,
  WorldsFilePreview,
  WorldsInvite,
  WorldsSnapshot,
} from '../../shared/social/battly-worlds-contract';
import type { TerracottaRuntime } from './terracotta-runtime';
import { InventoryError, scanWorldsContent } from './worlds-host-content';
import {
  installedWorldsFiles,
  ManualWorldsDownload,
  type WorldsFilePicker,
} from './worlds-local-content';

interface HostGame {
  readonly directory: string;
  readonly version: string;
  readonly launchId?: symbol;
}

interface Registration {
  readonly signal: AbortSignal;
  readonly names: readonly string[];
}

interface Identity {
  readonly token: string;
  readonly username: string;
}
const API = 'https://api.battlylauncher.com';
const inviteHistoryLimit = 1000;
const initial = (): WorldsSnapshot => ({
  state: 'idle',
  serviceReady: false,
  username: '',
  code: '',
  address: '',
  version: '',
  message: '',
  members: [],
  invites: [],
  inviteError: '',
  isPublic: false,
  roomTitle: '',
  participants: [],
});
const string = (value: unknown, max = 128): string =>
  typeof value === 'string' ? value.slice(0, max) : '';
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const errors = [
  'No se pudo contactar con el anfitrión. Comprueba que sigue en la sala y prueba de nuevo.',
  'El anfitrión ha cerrado la conexión.',
  'El componente de red se ha detenido. Vuelve a unirte a la sala.',
  'El componente de red se ha detenido. Crea la sala de nuevo.',
  'Minecraft ha cerrado el mundo compartido. Vuelve a abrirlo en LAN.',
  'La sala no responde con el protocolo esperado. Actualiza Battly en ambos dispositivos.',
];

export class BattlyWorldsService {
  #snapshot = initial();
  #identity: Identity | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #timer: NodeJS.Timeout | undefined;
  #room: WorldsRoomChannel | undefined;
  #content: WorldsContent | undefined;
  #preparation: AbortController | undefined;
  #pendingDownload?: ManualWorldsDownload;
  #inviteSocket: Socket | undefined;
  #inviteTimer: NodeJS.Timeout | undefined;
  #seenInvites = new Set<string>();
  #inviteHistory = new Map<string, number>();
  #invitesInitialized = false;
  #receipts = new Set<string>();
  #listeners = new Set<(event: WorldsEvent) => void>();
  #publicHeartbeat = 0;
  #moderationCheckedAt = 0;
  #voiceRestriction = '';
  #host = false;
  #hostGame?: HostGame;
  #registration?: AbortController;
  #lastInvites = 0;
  #lastHeartbeat = 0;
  #started = 0;
  #nodes: { expires: number; values: string[] } | undefined;
  #durationHours = 6;
  #preferences = { ...defaultWorldsPreferences };

  configure(preferences: WorldsPreferences): void {
    this.#preferences = preferences;
  }
  async diagnostics(test = false): Promise<string> {
    const nodes = await this.#getNodes();
    const node = nodes.find((value) => /^(tcp|ws|wss):/.test(value));
    const lines = [
      `Estado de sala: ${this.#snapshot.state}`,
      `Nodo disponible: ${node ?? 'No disponible'}`,
    ];
    if (test && node) {
      const url = new URL(node),
        started = Date.now();
      try {
        await new Promise<void>((resolve, reject) => {
          const socket = connectTcp({
            host: url.hostname,
            port: Number(url.port) || (url.protocol === 'wss:' ? 443 : 80),
          });
          socket.setTimeout(5000);
          socket.once('connect', () => {
            socket.destroy();
            resolve();
          });
          socket.once('error', () => {
            socket.destroy();
            reject(new Error('El nodo no responde por TCP. Comprueba la conexión o el firewall.'));
          });
          socket.once('timeout', () => {
            socket.destroy();
            reject(new Error('Tiempo de conexión agotado.'));
          });
        });
        lines.push(
          `Conexión TCP: ${Date.now() - started} ms. Esta prueba no verifica una partida entre jugadores.`,
        );
      } catch (error) {
        lines.push(`Conexión TCP: ${error instanceof Error ? error.message : 'Error'}`);
      }
    }
    lines.push(await this.runtime.diagnostics());
    return lines.join('\n');
  }

  constructor(
    private readonly runtime: TerracottaRuntime,
    private readonly inviteDirectory?: string,
    private readonly activeGame?: () => HostGame | undefined,
    private readonly local?: {
      downloads: string;
      contentRoot?: () => string;
      curseForge?: () => Pick<CurseForgeModpackInstaller, 'installVerifiedFile'>;
    },
  ) {}

  subscribe(listener: (event: WorldsEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  publish(event: WorldsEvent): void {
    for (const listener of this.#listeners) {
      listener(event);
    }
  }
  current(): WorldsSnapshot {
    return this.#snapshot;
  }

  #guestContent(identity: Identity, id: unknown): WorldsContent {
    if (
      this.#snapshot.state !== 'joined' ||
      this.#identity?.token !== identity.token ||
      this.#identity.username !== identity.username ||
      !this.#content ||
      this.#content.id !== id
    ) {
      throw new Error('La sala cambió. Vuelve a entrar antes de iniciar Minecraft.');
    }
    return this.#content;
  }

  guestFiles(identity: Identity, id: unknown): WorldsFilePreview[] {
    return this.#guestContent(identity, id).files.map(({ name, size, kind, provider, manual }) => ({
      name,
      size,
      kind,
      provider,
      ...(manual ? { manual } : {}),
    }));
  }

  async manualFile(
    identity: Identity,
    id: unknown,
    index: unknown,
    action: unknown,
    picker: WorldsFilePicker,
  ): Promise<void> {
    const content = this.#guestContent(identity, id);
    const pending = this.#pendingDownload;
    if (!pending || index !== pending.index || pending.file !== content.files[pending.index]) {
      throw new Error('La sala cambió. Vuelve a entrar antes de iniciar Minecraft.');
    }
    await pending.action(action, picker);
  }

  async #localFiles(
    content: WorldsContent,
    store: InstanceStore,
    signal: AbortSignal,
    progress: (completed: number) => void,
    download: (file: ManualWorldsFile) => Promise<string | undefined>,
  ) {
    const directories = await store.contentDirectoriesInternal().catch(() => [] as string[]);
    if (this.local?.contentRoot) {
      directories.push(this.local.contentRoot());
    }
    const sources = await installedWorldsFiles(content, directories, signal, progress);
    // Wait outside the store write queue so browsing and cancelling stay responsive.
    for (const [index, file] of content.files.entries()) {
      if (!file.manual || sources.has(file.sha256)) {
        continue;
      }
      signal.throwIfAborted();
      if (!this.local) {
        throw new Error('No se pudo verificar el archivo.');
      }
      const request = new ManualWorldsDownload(file, index, this.local.downloads, signal);
      try {
        const path = await request.wait(
          () => {
            this.#pendingDownload = request;
            this.publish({
              type: 'content-manual',
              id: content.id,
              index,
              name: file.name,
              size: file.size,
              completed: sources.size,
              total: content.files.length,
            });
          },
          () => download(file),
        );
        signal.throwIfAborted();
        sources.set(file.sha256, path);
        progress(sources.size);
      } finally {
        if (this.#pendingDownload === request) {
          this.#pendingDownload = undefined;
        }
      }
    }
    return sources;
  }

  /** File transfers must not block room polling, moderation or leaving the room. */
  async prepareGuestInstance(
    identity: Identity,
    id: unknown,
    instanceId: unknown,
    store: InstanceStore,
    signal?: AbortSignal,
  ): Promise<InstanceSummary> {
    const content = this.#guestContent(identity, id);
    const { code, version } = this.#snapshot;
    const target = parseWorldsVersion(version);
    if (!target) {
      throw new Error('No se reconoce la versión de Minecraft de esta sala.');
    }
    if (this.#preparation) {
      throw new Error('Ya se está preparando una instancia para esta sala.');
    }
    const controller = new AbortController();
    this.#preparation = controller;
    const active = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const check = () => {
      active.throwIfAborted();
      if (this.#guestContent(identity, id) !== content) {
        throw new Error('La sala cambió. Vuelve a entrar antes de iniciar Minecraft.');
      }
    };
    const confirmRoom = async () => {
      check();
      const current = await this.#api(`/rooms/${code}?content=1&manual=1`);
      check();
      if (current.version !== version || object(current.sharedContent).id !== content.id) {
        throw new Error('El anfitrión ha cambiado los archivos de la sala. Vuelve a unirte.');
      }
    };
    let scratch: string | undefined;
    const download = async (file: ManualWorldsFile) => {
      if (!this.local?.curseForge) {
        return;
      }
      check();
      scratch ??= await mkdtemp(join(tmpdir(), 'battly-worlds-'));
      const path = join(scratch, file.sha256 + (file.kind === 'mod' ? '.jar' : '.zip'));
      const fetched = await this.local.curseForge().installVerifiedFile(file, path, active);
      check();
      if (fetched) {
        await identifyWorldsFile(path, [file], active);
        return path;
      }
    };
    try {
      check();
      if (instanceId !== null) {
        if (typeof instanceId !== 'string' || !instanceIdPattern.test(instanceId)) {
          throw new Error('Selecciona una instancia válida.');
        }
        const instance = (await store.list()).find((entry) => entry.id === instanceId);
        if (!instance || !matchesWorldsVersion(instance, target)) {
          throw new Error(
            'La instancia seleccionada no usa la versión de Minecraft y el cargador de esta sala.',
          );
        }
        check();
        await verifyWorldsContent(content, await store.directoryPathInternal(instance.id), active);
        await confirmRoom();
        return instance;
      }
      const progress = (completed: number) => {
        this.publish({
          type: 'content-progress',
          id: content.id,
          completed,
          total: content.files.length,
        });
      };
      const sources = await this.#localFiles(content, store, active, progress, download);
      let available = sources.size;
      check();
      const created = await store.create(
        {
          name: `Battly Worlds · ${target.label}`,
          version: target.version,
          loader: target.loader,
          loaderVersion: target.loaderVersion || null,
        },
        async (staging) => {
          check();
          await populateWorldsContent(
            content,
            staging,
            active,
            (completed) => {
              // Locally verified files have already advanced the counter.
              if (!sources.has(content.files[completed - 1].sha256)) {
                progress(++available);
              }
            },
            sources,
          );
          await confirmRoom();
        },
      );
      check();
      return created;
    } finally {
      if (this.#preparation === controller) {
        this.#preparation = undefined;
      }
      if (scratch) {
        // A temporary file held by the OS must not turn a committed instance into a failed join.
        await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      }
    }
  }
  prepareVoice(): void {
    if (!this.#room) {
      throw new Error('Espera a que la sala termine de conectarse');
    }
    if (this.#voiceRestriction) {
      throw new Error(this.#voiceRestriction);
    }
    this.#room.ensureVoice();
  }
  voiceSignal(to: unknown, signal: unknown): void {
    if (!this.#room) {
      throw new Error('No hay una sala activa');
    }
    this.#room.send(to, signal);
  }
  voiceState(connected: boolean, muted: boolean): void {
    this.#room?.state(connected, muted);
  }
  async voiceParty(action: string, value: unknown): Promise<void> {
    if (!this.#room) {
      throw new Error('No hay una sala activa');
    }
    await this.#room.party(action, value);
  }
  publicRooms(identity: Identity, page: number): Promise<WorldsPublicRoom[]> {
    return this.#serial(async () => {
      await this.#bind(identity);
      const data = await this.#api(`/rooms/public?page=${page}&pageSize=24`);
      if (!Array.isArray(data.rooms)) {
        throw new Error('No se pudieron leer las salas públicas');
      }
      return data.rooms
        .slice(0, 24)
        .map((raw) => {
          const r = object(raw);
          return {
            code: string(r.code).toUpperCase(),
            title: string(r.title, 80),
            hostUsername: string(r.hostUsername || r.hostPlayer, 64),
            version: string(r.version, 96),
            premium: r.premium === true,
            maxGuests:
              Number.isSafeInteger(r.maxGuests) && Number(r.maxGuests) > 0
                ? Number(r.maxGuests)
                : null,
            playerCount: Math.max(0, Number(r.playerCount ?? r.playersCount) || 1),
          };
        })
        .filter((room) => /^[A-Z0-9]{6}$/.test(room.code));
    });
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => undefined);
    void next.then(
      () => this.publish({ type: 'snapshot', snapshot: this.#snapshot }),
      () => this.publish({ type: 'snapshot', snapshot: this.#snapshot }),
    );
    return next;
  }

  snapshot(identity: Identity): Promise<WorldsSnapshot> {
    if (
      this.#registration &&
      this.#identity?.token === identity.token &&
      this.#identity.username === identity.username
    ) {
      return Promise.resolve(this.#snapshot);
    }
    return this.#serial(async () => {
      await this.#bind(identity);
      await this.#refreshInvites();
      return this.#snapshot;
    });
  }

  discordSecret(identity: Identity, code: string): Promise<string> {
    return this.#serial(async () => {
      await this.#bind(identity);
      if (!['hosting', 'joined'].includes(this.#snapshot.state) || this.#snapshot.code !== code) {
        return '';
      }
      const result = await this.#api(`/discord/rooms/${code}/presence`, {});
      return typeof result.secret === 'string' && /^[a-f0-9]{64}$/.test(result.secret)
        ? result.secret
        : '';
    });
  }
  discordRequest(identity: Identity, userId: string): Promise<boolean> {
    return this.#serial(async () => {
      await this.#bind(identity);
      if (!['hosting', 'joined'].includes(this.#snapshot.state) || !/^\d{17,20}$/.test(userId)) {
        return false;
      }
      const result = await this.#api(`/discord/rooms/${this.#snapshot.code}/request`, {
        discordID: userId,
      });
      return result.allowed === true;
    });
  }

  act(identity: Identity, action: WorldsAction): Promise<WorldsSnapshot> {
    if (action.type === 'leave' && this.#identity?.token === identity.token) {
      this.#registration?.abort();
    }
    // Bind to the actual launch before any queued requests can switch games.
    const game = action.type === 'host' ? this.activeGame?.() : undefined;
    return this.#serial(async () => {
      await this.#bind(identity);
      if (action.type === 'report') {
        const result = await this.#api('/reports', {
          roomCode: action.roomCode,
          targetUserId: action.targetUserId,
          category: action.category,
          description: action.description,
          platform: 'desktop',
        });
        this.#snapshot = {
          ...this.#snapshot,
          message: 'Reporte enviado. Referencia: ' + string(result.id, 128),
        };
        return this.#snapshot;
      }
      if (action.type === 'discord-join') {
        const resolved = await this.#api(`/discord/join/${action.secret}`);
        const code = string(resolved.code);
        if (!/^[A-Z0-9]{6}$/.test(code)) {
          throw new Error('La sala ya no existe o su código ha caducado');
        }
        action = { type: 'join', code };
      }
      if (action.type === 'visibility') {
        if (action.isPublic && !this.#preferences.allowPublicListing) {
          throw new Error('Activa Permitir lista pública en Ajustes > Launcher > Battly Worlds.');
        }
        if (!this.#host || this.#snapshot.state !== 'hosting') {
          throw new Error('Crea una sala y abre el mundo en LAN antes de publicarlo');
        }
        await this.#api(
          `/rooms/${this.#snapshot.code}/visibility`,
          { isPublic: action.isPublic, title: action.title },
          'PATCH',
        );
        this.#snapshot = { ...this.#snapshot, isPublic: action.isPublic, roomTitle: action.title };
        this.#publicHeartbeat = 0;
        return this.#snapshot;
      }
      if (action.type === 'leave') {
        await this.#leave();
        return this.#snapshot;
      }
      if (action.type === 'dismiss') {
        const inviteId = action.inviteId;
        const invite = this.#snapshot.invites.find((item) => item.inviteId === inviteId);
        if (!invite) {
          throw new Error('La invitación ya no está disponible');
        }
        await this.#api(`/invites/${encodeURIComponent(invite.inviteId)}/received`, {});
        this.#snapshot = {
          ...this.#snapshot,
          invites: this.#snapshot.invites.filter((item) => item !== invite),
        };
        await this.#persistInvites();
        return this.#snapshot;
      }
      if (action.type === 'invite') {
        if (!['hosting', 'joined'].includes(this.#snapshot.state) || !this.#snapshot.code) {
          throw new Error(
            'Espera a que la sala esté conectada. Si eres anfitrión, abre primero el mundo en LAN',
          );
        }
        await this.#api('/invite', {
          friendUsername: action.username,
          code: this.#snapshot.code,
          version: worldsVersionId(this.#snapshot.version),
          hostPlayer: identity.username,
        });
        return this.#snapshot;
      }
      if (!['idle', 'error'].includes(this.#snapshot.state)) {
        throw new Error('Sal de la sala actual antes de abrir otra');
      }
      await this.#leave();
      this.#snapshot = {
        ...this.#snapshot,
        state: 'starting',
        version: action.type === 'host' ? worldsVersionId(action.version) : '',
      };
      this.#started = Date.now();
      try {
        const nodes = await this.#getNodes();
        if (action.type === 'host') {
          this.#hostGame = game;
          this.#checkHostGame();
          const response = await this.#api('/entitlements');
          const entitlements = object(response.entitlements);
          const hours = Number(entitlements.roomDurationHours);
          this.#durationHours = Math.min(
            this.#preferences.durationHours,
            Number.isFinite(hours) && hours > 0 ? Math.min(hours, 720) : 6,
          );
          this.#host = true;
          this.#snapshot = { ...this.#snapshot, serviceReady: true };
          this.publish({ type: 'snapshot', snapshot: this.#snapshot });
          await this.runtime.connect('host', identity.username, nodes);
          this.#snapshot = { ...this.#snapshot, state: 'scanning' };
        } else {
          const room = await this.#api(
            `/rooms/${action.code}?content=1&manual=1`,
            undefined,
            undefined,
            5,
          );
          const fullCode = string(room.fullCode, 4096);
          if (!fullCode || fullCode.length < 8) {
            throw new Error('La sala ha caducado o su código no es válido');
          }
          const version = string(room.version, 96);
          const content = parseWorldsContent(room.sharedContent);
          if (content && (!parseWorldsVersion(version) || room.version !== version)) {
            throw new Error(
              'No se reconoce la versión de Minecraft de esta sala con contenido compartido.',
            );
          }
          this.#snapshot = { ...this.#snapshot, serviceReady: true, version };
          this.publish({ type: 'snapshot', snapshot: this.#snapshot });
          await this.runtime.connect('guest', identity.username, nodes, fullCode);
          this.#content = content;
          this.#snapshot = {
            ...this.#snapshot,
            state: 'connecting',
            code: action.code,
            sharedContentId: content?.id,
          };
        }
        this.#schedule();
        return this.#snapshot;
      } catch (error) {
        await this.runtime.stop();
        this.#snapshot = {
          ...this.#snapshot,
          state: 'error',
          hostContent: action.type === 'host' ? 'failed' : undefined,
          deviceFailed: object(error).code === 'BATTLY_WORLDS_START_FAILED',
          message: this.#message(error),
        };
        return this.#snapshot;
      }
    });
  }

  leaveRoom(): Promise<void> {
    this.#registration?.abort();
    return this.#serial(() => this.#leave());
  }

  stop(): Promise<void> {
    this.#registration?.abort();
    return this.#serial(async () => {
      await this.#leave();
      this.#inviteSocket?.disconnect();
      this.#inviteSocket = undefined;
      if (this.#inviteTimer) {
        clearInterval(this.#inviteTimer);
      }
      this.#inviteTimer = undefined;
      this.#seenInvites.clear();
      this.#inviteHistory.clear();
      this.#invitesInitialized = false;
      this.#identity = undefined;
      this.#snapshot = initial();
      this.#lastInvites = 0;
      this.#lastHeartbeat = 0;
    });
  }

  async #bind(identity: Identity): Promise<void> {
    if (
      this.#identity?.token !== identity.token ||
      this.#identity?.username !== identity.username
    ) {
      await this.#leave();
      this.#inviteSocket?.disconnect();
      if (this.#inviteTimer) {
        clearInterval(this.#inviteTimer);
      }
      this.#seenInvites.clear();
      this.#inviteHistory.clear();
      this.#invitesInitialized = false;
      this.#snapshot = { ...initial(), username: identity.username };
      this.#identity = identity;
      this.#receipts.clear();
      await this.#restoreInvites();
      const socket = (this.#inviteSocket = io(API, {
        auth: { token: identity.token, client: 'battly-desktop', version: '3.1.0' },
        reconnectionDelayMax: 10000,
        timeout: 12000,
      }));
      socket.on('battlyworlds_invite', (raw: unknown) => {
        if (socket === this.#inviteSocket) {
          this.#receiveInvite(raw);
        }
      });
      this.#inviteTimer = setInterval(() => {
        void this.#serial(async () => {
          if (this.#identity?.token === identity.token) {
            await this.#refreshInvites();
          }
        }).catch(() => {
          /* Retry background refresh on the next tick if local storage is unavailable. */
        });
      }, 15000);
      this.#inviteTimer.unref();
      this.#lastInvites = 0;
      this.#lastHeartbeat = 0;
    }
    this.#identity = identity;
  }

  async #leave(): Promise<void> {
    this.#registration?.abort();
    this.#hostGame = undefined;
    this.#preparation?.abort();
    this.#preparation = undefined;
    this.#pendingDownload = undefined;
    this.#content = undefined;
    this.#voiceRestriction = '';
    this.#moderationCheckedAt = 0;
    if (this.#timer) {
      clearTimeout(this.#timer);
    }
    this.#timer = undefined;
    this.#room?.stop();
    this.#room = undefined;
    const code = this.#host ? this.#snapshot.code : '';
    this.#host = false;
    await this.runtime.stop();
    let message = '';
    if (code && this.#identity) {
      try {
        await this.#api(`/rooms/${code}/close`, {});
      } catch {
        message =
          'La conexión local está cerrada, pero no se pudo cerrar el registro de la sala en Battly. Caducará automáticamente.';
      }
    }
    this.#snapshot = {
      ...this.#snapshot,
      state: 'idle',
      serviceReady: false,
      deviceFailed: false,
      sharedContentId: undefined,
      hostContent: undefined,
      code: '',
      address: '',
      version: '',
      message,
      members: [],
      participants: [],
      isPublic: false,
      roomTitle: '',
    };
    if (code) {
      this.publish({ type: 'closed', code, message: 'La sala se ha cerrado.' });
    }
  }

  #schedule(): void {
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#serial(() => this.#poll());
    }, 1200);
    this.#timer.unref();
  }

  #checkHostGame(): HostGame {
    const game = this.#hostGame;
    const live = this.activeGame?.();
    if (
      !game ||
      !live ||
      live.launchId !== game.launchId ||
      live.directory !== game.directory ||
      live.version !== game.version ||
      worldsVersionId(game.version) !== this.#snapshot.version
    ) {
      throw new Error('Abre un solo mundo en LAN y vuelve a compartirlo desde esa partida.');
    }
    return game;
  }

  async #registerRoom(fullCode: string): Promise<boolean> {
    const { directory } = this.#checkHostGame();
    const controller = new AbortController();
    this.#registration = controller;
    try {
      this.#snapshot = { ...this.#snapshot, state: 'connecting', hostContent: 'scanning' };
      this.publish({ type: 'snapshot', snapshot: this.#snapshot });
      const { sharedContent, names } = await scanWorldsContent(directory, controller.signal);
      this.#checkHostGame();
      controller.signal.throwIfAborted();
      if (names.length && !parseWorldsVersion(this.#snapshot.version)) {
        throw new Error(
          'No se reconoce la versión de Minecraft de esta sala con contenido compartido.',
        );
      }
      this.#snapshot = { ...this.#snapshot, hostContent: names.length ? 'resolving' : undefined };
      this.publish({ type: 'snapshot', snapshot: this.#snapshot });
      const result = await this.#api(
        '/rooms',
        {
          fullCode,
          version: this.#snapshot.version,
          hostPlayer: this.#identity?.username,
          persistent: true,
          durationHours: this.#durationHours,
          sharedContent: names.length ? { ...sharedContent, manualDownloads: true } : sharedContent,
        },
        undefined,
        0,
        { signal: controller.signal, names },
      );
      const code = string(result.shortCode).toUpperCase();
      if (!/^[A-Z0-9]{6}$/.test(code)) {
        throw new Error('Battly no ha devuelto un código de sala válido');
      }
      try {
        controller.signal.throwIfAborted();
        this.#checkHostGame();
        if (names.length && !isWorldsContentId(result.contentId)) {
          throw new Error(
            'El servidor no ha guardado la lista de archivos. Vuelve a crear la sala.',
          );
        }
      } catch (error) {
        // Never invite guests to a room whose inventory was silently dropped.
        await this.#api(`/rooms/${code}/close`, {}).catch(() => undefined);
        throw error;
      }
      this.#snapshot = {
        ...this.#snapshot,
        state: 'hosting',
        code,
        hostContent: names.length ? 'shared' : undefined,
        maxGuests: Number(result.maxGuests) || 3,
      };
      return true;
    } catch (error) {
      // The queued leave/stop owns teardown. Do not flash a network error first.
      if (controller.signal.aborted) {
        return false;
      }
      throw error;
    } finally {
      this.#registration = undefined;
    }
  }

  async #poll(): Promise<void> {
    if (['idle', 'error'].includes(this.#snapshot.state)) {
      return;
    }
    let closedCode = '';
    try {
      if (Date.now() - this.#moderationCheckedAt > 15000) {
        this.#moderationCheckedAt = Date.now();
        const result = await this.#api('/moderation/me').catch(() => null);
        if (result) {
          const restrictions = Array.isArray(result.restrictions) ? result.restrictions : [];
          this.#voiceRestriction = '';
          for (const restriction of restrictions) {
            await this.#applyRestriction(object(restriction));
          }
          if (['idle', 'error'].includes(this.#snapshot.state)) {
            return;
          }
        }
      }
      const status = await this.runtime.request('/state/');
      if (status.state === 'exception') {
        const type = Number(status.type);
        if (type === 1 && !this.#host) {
          closedCode = this.#snapshot.code;
        }
        const fallback = errors[type] || 'Se ha perdido la conexión con la sala';
        throw new Error(await this.runtime.connectionFailure(type, fallback).catch(() => fallback));
      }
      if (status.state === 'waiting') {
        if (!this.#host) {
          closedCode = this.#snapshot.code;
        }
        throw new Error('La conexión de BattlyWorlds se ha cerrado');
      }
      if (this.#host && this.#snapshot.code && status.state !== 'host-ok') {
        throw new Error('La conexión de BattlyWorlds se ha cerrado');
      }
      if (status.state === 'host-ok' && !this.#snapshot.code) {
        const fullCode = string(status.room, 4096);
        if (!fullCode) {
          throw new Error('Terracotta no ha generado un código de sala');
        }
        if (!(await this.#registerRoom(fullCode))) {
          return;
        }
        const code = this.#snapshot.code;
        // The socket needs to identify the host before the first heartbeat.
        this.#publicHeartbeat = Date.now();
        if (this.#preferences.defaultPublic && this.#preferences.allowPublicListing) {
          const title = `Mundo de ${this.#identity?.username ?? 'Battly'}`;
          await this.#api(`/rooms/${code}/visibility`, { isPublic: true, title }, 'PATCH');
          this.#snapshot = { ...this.#snapshot, isPublic: true, roomTitle: title };
        }
        this.#connectRoom();
      } else if (status.state === 'guest-ok') {
        const rawAddress = string(status.url, 32);
        const address = rawAddress === '127.0.0.1' ? '127.0.0.1:25565' : rawAddress;
        if (!/^127\.0\.0\.1(?::\d{1,5})?$/.test(address)) {
          throw new Error('Dirección de conexión local no válida');
        }
        this.#snapshot = { ...this.#snapshot, state: 'joined', address };
        if (!this.#room) {
          this.#snapshot = {
            ...this.#snapshot,
            invites: this.#snapshot.invites.filter((invite) => invite.code !== this.#snapshot.code),
          };
          await this.#persistInvites().catch(() => undefined);
          this.#connectRoom();
        }
      } else if (status.state === 'host-starting') {
        if (this.#snapshot.state === 'scanning') {
          this.#started = Date.now();
        }
        this.#snapshot = { ...this.#snapshot, state: 'connecting' };
      }
      if (
        ['connecting', 'starting'].includes(this.#snapshot.state) &&
        Date.now() - this.#started > 120000
      ) {
        throw new Error(
          'No se pudo conectar en dos minutos. Comprueba la conexión y que el anfitrión mantiene el mundo abierto en LAN.',
        );
      }
      if (
        this.#host &&
        status.state === 'host-ok' &&
        this.#snapshot.code &&
        Date.now() - this.#publicHeartbeat > 15000
      ) {
        this.#publicHeartbeat = Date.now();
        await this.#api(`/rooms/${this.#snapshot.code}/heartbeat`, {}).catch(() => {
          this.#snapshot = {
            ...this.#snapshot,
            message: 'No se pudo mantener la sala en el listado público. Reintentando…',
          };
        });
      }
      this.#schedule();
    } catch (error) {
      const message = this.#message(error);
      const { version } = this.#snapshot;
      const sharing = this.#host && !this.#snapshot.code;
      await this.#leave();
      if (closedCode) {
        this.publish({
          type: 'closed',
          code: closedCode,
          message: 'El anfitrión ha cerrado la sala. Te has desconectado del mundo.',
        });
      }
      this.#snapshot = {
        ...this.#snapshot,
        state: 'error',
        hostContent: sharing ? 'failed' : undefined,
        version,
        message,
      };
      this.publish({ type: 'snapshot', snapshot: this.#snapshot });
    }
  }

  async #applyRestriction(value: Record<string, unknown>): Promise<void> {
    const scopes = Array.isArray(value.scopes) ? value.scopes : [];
    const reason = string(value.reason, 1000);
    if (!reason) {
      return;
    }
    const message =
      'Restricción de Battly Worlds: ' +
      reason +
      (typeof value.expiresAt === 'string' ? ' · ' + value.expiresAt : '');
    if (scopes.includes('voice')) {
      this.#voiceRestriction = message;
      this.#room?.state(false, true);
      this.publish({ type: 'voice', event: { type: 'lost', message } });
    }
    if (scopes.includes('worlds') || scopes.includes(this.#host ? 'host' : 'join')) {
      await this.#leave();
      this.#snapshot = { ...this.#snapshot, state: 'error', message };
      this.publish({ type: 'snapshot', snapshot: this.#snapshot });
    } else {
      this.#snapshot = { ...this.#snapshot, message };
      this.publish({ type: 'snapshot', snapshot: this.#snapshot });
    }
  }

  #connectRoom(): void {
    if (!this.#identity) {
      return;
    }
    const code = this.#snapshot.code;
    this.#room = new WorldsRoomChannel(
      this.#identity,
      this.#snapshot.code,
      (event) => this.publish(event),
      (participants) => {
        this.#snapshot = {
          ...this.#snapshot,
          participants,
          members: participants.map((m) => m.username),
        };
        this.publish({ type: 'snapshot', snapshot: this.#snapshot });
      },
      () => {
        void this.#serial(async () => {
          if (this.#snapshot.code !== code) {
            return;
          }
          const wasHost = this.#host;
          await this.#leave();
          if (!wasHost) {
            this.publish({
              type: 'closed',
              code,
              message: 'El anfitrión ha cerrado la sala. Te has desconectado del mundo.',
            });
          }
        });
      },
      (value) => {
        void this.#serial(() => this.#applyRestriction(value));
      },
    );
  }

  #receiveInvite(raw: unknown): void {
    const item = object(raw),
      code = string(item.code).toUpperCase(),
      inviteId = string(item.inviteId);
    if (!/^[A-Z0-9]{6}$/.test(code) || !/^[\w-]{1,128}$/.test(inviteId)) {
      return;
    }
    const invite: WorldsInvite = {
      code,
      inviteId,
      fromUsername: string(item.fromUsername || item.from, 64),
      version: string(item.version, 96),
      ...invitationDates(item, this.#inviteHistory.get(inviteId) ?? Date.now()),
    };
    this.#inviteHistory.set(inviteId, invite.createdAt!);
    if (this.#inviteHistory.size > inviteHistoryLimit) {
      const oldest = this.#inviteHistory.keys().next().value!;
      this.#inviteHistory.delete(oldest);
      this.#seenInvites.delete(oldest);
      this.#receipts.delete(oldest);
    }
    if (invite.expiresAt! <= Date.now()) {
      this.#confirmReceipt(inviteId);
      return;
    }
    if (!this.#snapshot.invites.some((i) => i.inviteId === inviteId)) {
      this.#snapshot = {
        ...this.#snapshot,
        invites: [invite, ...this.#snapshot.invites].slice(0, 100),
      };
    }
    this.#confirmReceipt(inviteId);
    if (this.#seenInvites.has(inviteId)) {
      return;
    }
    this.#seenInvites.add(inviteId);
    if (this.#invitesInitialized && this.#preferences.invitations) {
      this.publish({ type: 'invite', invite });
    }
    this.publish({ type: 'snapshot', snapshot: this.#snapshot });
  }

  #invitePath(): string | undefined {
    if (!this.inviteDirectory || !this.#identity) {
      return;
    }
    return join(
      this.inviteDirectory,
      createHash('sha256').update(this.#identity.username.toLowerCase()).digest('hex') + '.json',
    );
  }
  async #restoreInvites(): Promise<void> {
    const path = this.#invitePath();
    if (!path) {
      return;
    }
    try {
      const raw = (await readBoundedRegularFile(path, 262144)).toString('utf8');
      if (raw.length > 262144) {
        return;
      }
      const data = object(JSON.parse(raw));
      if (!Array.isArray(data.invites)) {
        return;
      }
      const invites: WorldsInvite[] = [];
      const legacyCreatedAt = Math.min((await lstat(path)).mtimeMs, Date.now());
      if (Array.isArray(data.history)) {
        for (const pair of data.history.slice(-inviteHistoryLimit)) {
          if (
            Array.isArray(pair) &&
            typeof pair[0] === 'string' &&
            /^[\w-]{1,128}$/.test(pair[0]) &&
            typeof pair[1] === 'number' &&
            Number.isFinite(pair[1]) &&
            pair[1] > Date.now() - 30 * 86400000 &&
            pair[1] <= Date.now()
          ) {
            this.#inviteHistory.set(pair[0], pair[1]);
          }
        }
      }
      for (const raw of data.invites.slice(0, 100)) {
        const value = object(raw),
          code = string(value.code),
          inviteId = string(value.inviteId);
        if (/^[A-Z0-9]{6}$/.test(code) && /^[\w-]{1,128}$/.test(inviteId)) {
          const dates = invitationDates(
            value,
            this.#inviteHistory.get(inviteId) ?? legacyCreatedAt,
          );
          this.#inviteHistory.set(inviteId, dates.createdAt);
          if (dates.expiresAt <= Date.now()) {
            continue;
          }
          invites.push({
            code,
            inviteId,
            fromUsername: string(value.fromUsername, 64),
            version: string(value.version, 96),
            ...dates,
          });
        }
      }
      this.#snapshot = { ...this.#snapshot, invites };
      this.#seenInvites = new Set(invites.map((invite) => invite.inviteId));
      await this.#persistInvites();
    } catch {
      /* First launch, or a damaged cache: pending invitations remain on the server. */
    }
  }
  async #persistInvites(): Promise<void> {
    const path = this.#invitePath();
    if (!path) {
      return;
    }
    await mkdir(this.inviteDirectory!, { recursive: true });
    this.#inviteHistory = new Map(
      [...this.#inviteHistory]
        .filter(([, createdAt]) => createdAt > Date.now() - 30 * 86400000)
        .slice(-inviteHistoryLimit),
    );
    this.#seenInvites = new Set([...this.#seenInvites].filter((id) => this.#inviteHistory.has(id)));
    this.#receipts = new Set([...this.#receipts].filter((id) => this.#inviteHistory.has(id)));
    await writeFileAtomically(
      path,
      JSON.stringify({ invites: this.#snapshot.invites, history: [...this.#inviteHistory] }),
    );
  }
  #confirmReceipt(inviteId: string): void {
    if (!this.inviteDirectory || this.#receipts.has(inviteId)) {
      return;
    }
    this.#receipts.add(inviteId);
    const identity = this.#identity;
    void this.#serial(async () => {
      if (
        this.#identity?.token !== identity?.token ||
        this.#identity?.username !== identity?.username
      ) {
        this.#receipts.delete(inviteId);
        return;
      }
      try {
        // Save before acknowledging so a launcher restart cannot lose the invitation.
        await this.#persistInvites();
        await this.#api(`/invites/${encodeURIComponent(inviteId)}/received`, {});
      } catch {
        this.#receipts.delete(inviteId);
      }
    });
  }

  async #refreshInvites(): Promise<void> {
    const active = this.#snapshot.invites.filter((invite) => (invite.expiresAt ?? 0) > Date.now());
    if (active.length !== this.#snapshot.invites.length) {
      this.#snapshot = { ...this.#snapshot, invites: active };
      await this.#persistInvites();
    }
    if (Date.now() - this.#lastInvites < 15000) {
      return;
    }
    this.#lastInvites = Date.now();
    try {
      const data = await this.#api('/invites/pending');
      if (!Array.isArray(data.invites)) {
        throw new Error('No se pudieron leer las invitaciones');
      }
      for (const value of data.invites.slice(0, 100)) {
        this.#receiveInvite(value);
      }
      this.#invitesInitialized = true;
      this.#snapshot = { ...this.#snapshot, inviteError: '' };
    } catch (error) {
      this.#snapshot = { ...this.#snapshot, inviteError: this.#message(error) };
    }
    if (Date.now() - this.#lastHeartbeat > 60000) {
      this.#lastHeartbeat = Date.now();
      await this.#api('/heartbeat', { platform: 'windows', clientVersion: 'desktop' }).catch(
        () => undefined,
      );
    }
  }

  async #api(
    path: string,
    body?: Record<string, unknown>,
    method?: 'PATCH',
    registrationRetries = 0,
    registration?: Registration,
  ): Promise<Record<string, unknown>> {
    if (!this.#identity) {
      throw new Error('Selecciona una cuenta de Battly para jugar con amigos');
    }
    let response: Response;
    try {
      response = await fetch(`${API}/api/v2/battlyworlds${path}`, {
        method: method || (body ? 'POST' : 'GET'),
        headers: {
          Authorization: `Bearer ${this.#identity.token}`,
          'Content-Type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        // Five batches may query both catalogues plus the restricted projects.
        signal: registration
          ? AbortSignal.any([
              registration.signal,
              AbortSignal.timeout(registration.names.length ? 135000 : 12000),
            ])
          : AbortSignal.timeout(12000),
      });
    } catch {
      throw new Error(
        'No se pudo contactar con BattlyWorlds. Comprueba tu conexión y vuelve a intentarlo',
      );
    }
    const text = await readBoundedResponse(
      response,
      1048576,
      'La respuesta de BattlyWorlds es demasiado grande',
    );
    let data: Record<string, unknown>;
    try {
      data = object(JSON.parse(text));
    } catch {
      throw new Error('BattlyWorlds no ha devuelto una respuesta válida');
    }
    const status = Number(data.status || response.status);
    if (!response.ok || status >= 400) {
      if (response.status === 401 || status === 401) {
        throw new Error('Tu sesión de Battly ha caducado. Inicia sesión de nuevo');
      }
      if (registration && typeof data.fileIndex === 'number' && Number.isInteger(data.fileIndex)) {
        const name = registration.names[data.fileIndex];
        if (name) {
          if (status === 503) {
            throw new InventoryError(
              `No se pudo consultar el catálogo para «${name}». Vuelve a intentarlo en unos minutos.`,
            );
          }
          if (status === 422) {
            // Legacy servers require a direct link even for an exact catalog match.
            throw new InventoryError(
              data.code === 'WORLDS_FILE_NOT_VERIFIED'
                ? `Worlds no pudo verificar «${name}» en Modrinth ni en CurseForge. Comprueba que sea el archivo original del modpack.`
                : `Esta versión de Worlds necesita una descarga directa para «${name}». Reinstalar el archivo no resolverá el problema.`,
            );
          }
          if (status === 400) {
            throw new InventoryError(
              `No se pudo verificar «${name}». Comprueba el archivo y vuelve a intentarlo.`,
            );
          }
        }
      }
      if (registration && status === 409) {
        throw new Error('La partida ha cambiado. Cierra la sala y vuelve a abrir el mundo en LAN.');
      }
      if (data.code === 'BATTLYWORLDS_INVITE_LIMIT') {
        throw new Error('Has alcanzado el límite de invitaciones de tu cuenta para esta sala');
      }
      if (data.message === 'Worlds inventory expired') {
        throw new Error(
          'La lista de archivos de la sala ha caducado. Pide al anfitrión que vuelva a abrirla.',
        );
      }
      if (response.status === 404 || status === 404) {
        // The host's socket registration can arrive after the room-creation response.
        if (registrationRetries > 0 && !body && !method) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          return this.#api(path, body, method, registrationRetries - 1);
        }
        throw new Error('La sala ya no existe o su código ha caducado');
      }
      throw new Error(
        string(data.message, 240) || 'Battly no ha podido completar la operación de sala',
      );
    }
    return data;
  }

  async #getNodes(): Promise<string[]> {
    if (this.#nodes && this.#nodes.expires > Date.now()) {
      return this.#nodes.values;
    }
    try {
      const response = await fetch(
        `${API}/battlylauncher/battlyworlds/nodes?platform=${process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform}`,
        {
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
        },
      );
      if (!response.ok) {
        throw new Error('Nodes unavailable');
      }
      const data: unknown = JSON.parse(
        await readBoundedResponse(response, 64 * 1024, 'BattlyWorlds nodes response is too large'),
      );
      if (!Array.isArray(data)) {
        throw new Error('Invalid nodes');
      }
      const values = data
        .slice(0, 32)
        .map((item) => string(object(item).url, 255))
        .filter((value) => {
          try {
            const url = new URL(value);
            return (
              ['tcp:', 'udp:', 'ws:', 'wss:', 'quic:'].includes(url.protocol) &&
              url.hostname.endsWith('.battlylauncher.com') &&
              !url.username &&
              !url.password
            );
          } catch {
            return false;
          }
        });
      if (!values.length) {
        throw new Error('Empty nodes');
      }
      this.#nodes = { expires: Date.now() + 3600000, values };
      return values;
    } catch {
      return [
        'tcp://node-us-1.battlylauncher.com:11010',
        'udp://node-us-1.battlylauncher.com:11010',
        'ws://node-us-1.battlylauncher.com:11011',
      ];
    }
  }

  #message(error: unknown): string {
    if (error instanceof InventoryError) {
      return error.message;
    }
    if (
      error instanceof Error &&
      /fetch failed|ECONN|ENOTFOUND|abort|timeout/i.test(error.message)
    ) {
      return 'Se ha interrumpido la conexión de BattlyWorlds. Comprueba tu red y vuelve a intentarlo.';
    }
    return error instanceof Error
      ? error.message.slice(0, 300)
      : 'No se pudo completar la conexión';
  }
}
