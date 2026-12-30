import { readBoundedResponse } from '../network/read-bounded-response';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
  MinecraftLaunchEvent,
  MinecraftDirectConnectServer,
} from '../../shared/minecraft/launch-contract';
import {
  WorldsFailure,
  WorldsReporter,
  WorldsTrace,
  apiFailureReason,
  failureReason,
  roomMessages,
  type WorldsReason,
  type WorldsSharing,
  type WorldsStage,
} from './worlds-diagnostics';
import {
  matchesWorldsVersion,
  parseWorldsVersion,
  runningWorldsVersionMatches,
  worldsVersionId,
} from '../../shared/social/worlds-version';
import { instanceIdPattern, type InstanceSummary } from '../../shared/minecraft/instance';
import type { InstanceStore } from '../minecraft/instance-store';
import type { CurseForgeModpackInstaller } from '../mods/curseforge-modpack-installer';
import {
  identifyWorldsFile,
  compareWorldsContent,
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
import { worldsContentLimits } from '../../shared/social/battly-worlds-contract';
import type { WorldsEvent, WorldsPublicRoom } from '../../shared/social/battly-worlds-contract';
import { io, type Socket } from 'socket.io-client';
import type {
  WorldsAction,
  WorldsFilePreview,
  WorldsInvite,
  WorldsSnapshot,
} from '../../shared/social/battly-worlds-contract';
import type { TerracottaRuntime } from './terracotta-runtime';
import { InventoryError, inventoryLimitError, scanWorldsContent } from './worlds-host-content';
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
const contentQuery = '?content=1&manual=1&large=1';

function guestOmissions(room: Record<string, unknown>, shared: number) {
  const count = room.omittedFileCount;
  if (count === undefined || count === 0) {
    return {};
  }
  if (
    typeof count !== 'number' ||
    !Number.isInteger(count) ||
    count < 0 ||
    count + shared > worldsContentLimits.files
  ) {
    throw new Error('BattlyWorlds no ha devuelto una respuesta válida');
  }
  return { omittedFileCount: count };
}

function registeredContent(
  result: Record<string, unknown>,
  names: readonly string[],
): Pick<WorldsSnapshot, 'hostContent' | 'omittedFileNames' | 'omittedFileCount'> {
  const indices = result.omittedFileIndices === undefined ? [] : result.omittedFileIndices;
  // An empty manifest is only expected when every file was explicitly excluded.
  if (
    !Array.isArray(indices) ||
    indices.length > names.length ||
    indices.some((i) => !Number.isInteger(i) || i < 0 || i >= names.length) ||
    new Set(indices).size !== indices.length ||
    (names.length > indices.length
      ? !isWorldsContentId(result.contentId)
      : result.contentId != null)
  ) {
    throw new Error('El servidor no ha guardado la lista de archivos. Vuelve a crear la sala.');
  }
  if (!indices.length) {
    return { hostContent: names.length ? 'shared' : undefined };
  }
  const omitted = new Set<number>(indices);
  return {
    hostContent: omitted.size === names.length ? 'unshared' : 'partial',
    omittedFileCount: omitted.size,
    omittedFileNames: names.filter((_, i) => omitted.has(i)),
  };
}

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
  #reports = new WorldsReporter(API + '/api/v2/battlyworlds/diagnostics', (reference) => {
    if (this.#snapshot.diagnosticReference === reference) {
      this.#snapshot = { ...this.#snapshot, diagnosticDelivery: this.#reports.delivery(reference) };
      this.publish({ type: 'snapshot', snapshot: this.#snapshot });
    }
  });
  #trace?: WorldsTrace;
  #lookupController?: AbortController;
  #socketLoss?: ReturnType<typeof setTimeout>;
  #socketLossReported = false;
  #voiceError = false;
  #heartbeatError = false;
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
    const incident = this.#reports.summary(this.#snapshot.diagnosticReference);
    if (incident) {
      lines.push(incident);
    }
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
      diagnostics?: WorldsSharing;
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

  #incident(stage: WorldsStage, reason: WorldsReason) {
    const diagnosticReference = this.#trace?.report(stage, reason);
    if (diagnosticReference) {
      this.#snapshot = {
        ...this.#snapshot,
        diagnosticReference,
        diagnosticDelivery: this.#reports.delivery(diagnosticReference),
      };
      this.publish({ type: 'snapshot', snapshot: this.#snapshot });
    }
    return diagnosticReference;
  }

  voiceHealth(error: boolean, connected: boolean) {
    if (!this.#room) {
      return;
    }
    if (error && !this.#voiceError) {
      this.#incident('voice', 'VOICE_FAILED');
    }
    if (!error && connected && this.#voiceError) {
      this.#trace?.step('voice', 'VOICE_CONNECTED');
    }
    this.#voiceError = error;
  }

  /** Track only a launch targeting this room's loopback tunnel. */
  observeLaunch(target?: MinecraftDirectConnectServer | null) {
    const trace = this.#trace;
    if (
      !trace ||
      !target ||
      this.#snapshot.state !== 'joined' ||
      target.host !== '127.0.0.1' ||
      this.#snapshot.address !== target.host + ':' + target.port
    ) {
      return;
    }
    trace.step('minecraft', 'MINECRAFT_START');
    let done = false;
    return (event: MinecraftLaunchEvent) => {
      if (done || trace !== this.#trace) {
        return;
      }
      if (event.type === 'client-ready') {
        trace.step('minecraft', 'MINECRAFT_READY');
      }
      if (
        (event.type === 'state' && event.state === 'failed') ||
        (event.type === 'exit' && event.code != null && event.code !== 0)
      ) {
        done = true;
        this.#incident('minecraft', 'MINECRAFT_FAILED');
      }
    };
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

  /** Resolve the launcher-owned tunnel, never a renderer-supplied host or port. */
  async localGuestPort(
    identity: Identity,
    code: string,
    version: string,
    directory: string,
    signal: AbortSignal,
  ) {
    const { address, sharedContentId, version: roomVersion } = this.#snapshot;
    const port = Number(/^127\.0\.0\.1:(\d{1,5})$/.exec(address)?.[1]);
    const current = () => {
      signal.throwIfAborted();
      if (
        this.#identity?.token !== identity.token ||
        this.#identity.username !== identity.username ||
        this.#snapshot.state !== 'joined' ||
        !code ||
        code !== this.#snapshot.code ||
        address !== this.#snapshot.address ||
        !(port > 0 && port <= 65535) ||
        roomVersion !== this.#snapshot.version ||
        sharedContentId !== this.#snapshot.sharedContentId
      ) {
        throw new Error('La sala cambió. Vuelve a entrar antes de iniciar Minecraft.');
      }
    };
    current();
    if (!runningWorldsVersionMatches(version, roomVersion)) {
      this.#incident('minecraft', 'VERSION_MISMATCH');
      throw new Error('La versión de la sala no coincide con tu partida.');
    }
    if (sharedContentId) {
      const active = this.#trace;
      try {
        await verifyWorldsContent(this.#guestContent(identity, sharedContentId), directory, signal);
      } catch (error) {
        if (!signal.aborted && active === this.#trace) {
          this.#incident('content', 'CONTENT_FAILED');
        }
        throw error;
      }
      current();
    }
    return port;
  }

  async previewInvitation(
    identity: Identity,
    inviteId: unknown,
    directory: string,
    signal: AbortSignal,
  ) {
    const invite = this.#snapshot.invites.find((i) => i.inviteId === inviteId);
    if (
      !invite ||
      !this.#identity ||
      identity.token !== this.#identity.token ||
      !/^[A-Z0-9]{6}$/.test(invite.code)
    ) {
      throw new Error('Invitación no disponible.');
    }
    const trace = new WorldsTrace(this.#reports, identity.token, 'guest', this.local?.diagnostics);
    trace.room(invite.code);
    const room = await this.#lookup(invite.code, trace, signal, false).catch((error) => {
      if (!signal.aborted && this.#identity?.token === identity.token) {
        const id = trace.report('invite', failureReason(error, 'INVITE_FAILED'));
        throw new Error(this.#message(error) + ' · ' + id);
      }
      throw error;
    });
    signal.throwIfAborted();
    const content = parseWorldsContent(room.sharedContent);
    return {
      version: string(room.version, 96),
      total: content?.files.length ?? 0,
      ...guestOmissions(room, content?.files.length ?? 0),
      ...(content
        ? await compareWorldsContent(content, directory, signal)
        : { missing: [], extra: 0 }),
    };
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
    const trace = this.#trace;
    trace?.step('content', 'CONTENT_SCAN');
    const check = () => {
      active.throwIfAborted();
      if (this.#guestContent(identity, id) !== content) {
        throw new Error('La sala cambió. Vuelve a entrar antes de iniciar Minecraft.');
      }
    };
    const confirmRoom = async () => {
      check();
      const current = await this.#lookup(code, trace, active, false);
      check();
      if (current.version !== version || object(current.sharedContent).id !== content.id) {
        throw new WorldsFailure(
          'CONTENT_CHANGED',
          'El anfitrión ha cambiado los archivos de la sala. Vuelve a unirte.',
        );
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
          throw new WorldsFailure(
            'VERSION_MISMATCH',
            'La instancia seleccionada no usa la versión de Minecraft y el cargador de esta sala.',
          );
        }
        check();
        await verifyWorldsContent(content, await store.directoryPathInternal(instance.id), active);
        await confirmRoom();
        trace?.step('content', 'CONTENT_READY');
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
      trace?.step('content', 'CONTENT_READY');
      return created;
    } catch (error) {
      if (trace === this.#trace && !active.aborted) {
        this.#incident('content', failureReason(error, 'CONTENT_FAILED'));
      }
      throw error;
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
    const room = this.#room;
    try {
      await room.party(action, value);
    } catch (error) {
      if (room === this.#room) {
        this.#incident('voice', 'VOICE_FAILED');
      }
      throw error;
    }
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
      (this.#registration || this.#lookupController) &&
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
      this.#lookupController?.abort();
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
        await this.#api(
          '/invite',
          {
            friendUsername: action.username,
            code: this.#snapshot.code,
            version: worldsVersionId(this.#snapshot.version),
            hostPlayer: identity.username,
          },
          undefined,
          { trace: this.#trace, stage: 'invite' },
        ).catch((error) => {
          this.#incident('invite', failureReason(error, 'INVITE_FAILED'));
          throw error;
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
      const hosting = action.type === 'host';
      const trace = (this.#trace = new WorldsTrace(
        this.#reports,
        identity.token,
        hosting ? 'host' : 'guest',
        this.local?.diagnostics,
      ));
      const controller = hosting ? undefined : new AbortController();
      this.#lookupController = controller;
      let stage: WorldsStage =
        action.type === 'discord-join' ? 'invite' : hosting ? 'host' : 'room';
      try {
        if (action.type === 'discord-join') {
          const resolved = await this.#api(`/discord/join/${action.secret}`, undefined, undefined, {
            trace,
            stage,
            signal: controller?.signal,
          });
          const code = string(resolved.code);
          if (!/^[A-Z0-9]{6}$/.test(code)) {
            throw new WorldsFailure(
              'INVITE_FAILED',
              'La invitación de Discord ya no es válida. Pide otra al anfitrión.',
            );
          }
          action = { type: 'join', code };
          stage = 'room';
        }
        const nodes = await this.#getNodes(controller?.signal);
        controller?.signal.throwIfAborted();
        trace.node(nodes[0]);
        trace.step('tunnel', 'NODES_READY');
        if (action.type === 'host') {
          trace.room('', this.#snapshot.version);
          this.#hostGame = game;
          stage = 'lan';
          this.#checkHostGame();
          stage = 'host';
          const response = await this.#api('/entitlements', undefined, undefined, { trace, stage });
          const entitlements = object(response.entitlements);
          const hours = Number(entitlements.roomDurationHours);
          this.#durationHours = Math.min(
            this.#preferences.durationHours,
            Number.isFinite(hours) && hours > 0 ? Math.min(hours, 720) : 6,
          );
          this.#host = true;
          this.#snapshot = { ...this.#snapshot, serviceReady: true };
          this.publish({ type: 'snapshot', snapshot: this.#snapshot });
          stage = 'tunnel';
          trace.step(stage, 'TUNNEL_START');
          await this.runtime.connect('host', identity.username, nodes);
          trace.step('lan', 'LAN_WAITING');
          this.#snapshot = { ...this.#snapshot, state: 'scanning' };
        } else {
          trace.room(action.code);
          const room = await this.#lookup(action.code, trace, controller!.signal, true);
          controller!.signal.throwIfAborted();
          const fullCode = string(room.fullCode, 4096);
          if (!fullCode || fullCode.length < 8) {
            throw new WorldsFailure(
              'INVALID_RESPONSE',
              'La sala ha caducado o su código no es válido',
            );
          }
          const version = string(room.version, 96);
          stage = 'content';
          const content = parseWorldsContent(room.sharedContent);
          trace.room(action.code, version, content?.files ?? []);
          if (content && (!parseWorldsVersion(version) || room.version !== version)) {
            throw new WorldsFailure(
              'VERSION_MISMATCH',
              'No se reconoce la versión de Minecraft de esta sala con contenido compartido.',
            );
          }
          this.#snapshot = {
            ...this.#snapshot,
            serviceReady: true,
            retry: undefined,
            message: '',
            version,
            ...guestOmissions(room, content?.files.length ?? 0),
          };
          this.publish({ type: 'snapshot', snapshot: this.#snapshot });
          stage = 'tunnel';
          trace.step(stage, 'TUNNEL_START');
          await this.runtime.connect('guest', identity.username, nodes, fullCode);
          controller!.signal.throwIfAborted();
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
        if (controller?.signal.aborted) {
          await this.#leave();
          return this.#snapshot;
        }
        const reason = failureReason(
          error,
          stage === 'tunnel'
            ? 'TUNNEL_FAILED'
            : stage === 'content'
              ? 'CONTENT_FAILED'
              : stage === 'invite'
                ? 'INVITE_FAILED'
                : hosting
                  ? 'HOST_FAILED'
                  : 'JOIN_FAILED',
        );
        const diagnosticReference = trace.report(stage, reason);
        await this.runtime.stop();
        this.#snapshot = {
          ...this.#snapshot,
          state: 'error',
          serviceReady:
            this.#snapshot.serviceReady ||
            reason === 'HOST_OFFLINE' ||
            reason === 'HEARTBEAT_STALE',
          retry: undefined,
          diagnosticReference,
          diagnosticDelivery: this.#reports.delivery(diagnosticReference),
          hostContent: action.type === 'host' ? 'failed' : undefined,
          deviceFailed: object(error).code === 'BATTLY_WORLDS_START_FAILED',
          message: this.#message(error),
        };
        return this.#snapshot;
      } finally {
        this.#lookupController = undefined;
      }
    });
  }

  leaveRoom(): Promise<void> {
    this.#lookupController?.abort();
    this.#registration?.abort();
    return this.#serial(() => this.#leave());
  }

  stop(): Promise<void> {
    this.#lookupController?.abort();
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
      this.#reports.clear();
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
      this.#reports.clear();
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
    clearTimeout(this.#socketLoss);
    this.#socketLoss = undefined;
    this.#socketLossReported = false;
    this.#trace = undefined;
    this.#voiceError = false;
    this.#heartbeatError = false;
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
      diagnosticReference: undefined,
      diagnosticDelivery: undefined,
      retry: undefined,
      serviceReady: false,
      deviceFailed: false,
      sharedContentId: undefined,
      hostContent: undefined,
      omittedFileCount: undefined,
      omittedFileNames: undefined,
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
      this.#trace?.step('lan', 'LAN_READY');
      this.#trace?.step('content', 'CONTENT_SCAN');
      this.publish({ type: 'snapshot', snapshot: this.#snapshot });
      const { sharedContent, names } = await scanWorldsContent(directory, controller.signal);
      this.#trace?.room('', this.#snapshot.version, sharedContent.files);
      this.#trace?.step('content', 'CONTENT_READY');
      this.#checkHostGame();
      controller.signal.throwIfAborted();
      if (names.length && !parseWorldsVersion(this.#snapshot.version)) {
        throw new WorldsFailure(
          'VERSION_MISMATCH',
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
          sharedContent: names.length
            ? { ...sharedContent, manualDownloads: true, allowPartial: true }
            : sharedContent,
        },
        undefined,
        { trace: this.#trace, stage: 'host' },
        { signal: controller.signal, names },
      );
      const code = string(result.shortCode).toUpperCase();
      if (!/^[A-Z0-9]{6}$/.test(code)) {
        throw new WorldsFailure(
          'INVALID_RESPONSE',
          'Battly no ha devuelto un código de sala válido',
        );
      }
      this.#trace?.room(code);
      let registration;
      try {
        controller.signal.throwIfAborted();
        this.#checkHostGame();
        registration = registeredContent(result, names);
      } catch (error) {
        // Never invite guests to a room whose inventory was silently dropped.
        await this.#api(`/rooms/${code}/close`, {}).catch(() => undefined);
        throw error;
      }
      this.#snapshot = {
        ...this.#snapshot,
        state: 'hosting',
        code,
        ...registration,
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
    let stage: WorldsStage = 'tunnel';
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
        if (type === 4) {
          stage = 'lan';
        }
        const causes: WorldsReason[] = [
          'HOST_UNREACHABLE',
          'ROOM_CLOSED',
          'TUNNEL_FAILED',
          'TUNNEL_FAILED',
          'LAN_CLOSED',
          'PROTOCOL_ERROR',
        ];
        throw new WorldsFailure(
          causes[type] ?? 'TUNNEL_FAILED',
          await this.runtime.connectionFailure(type, fallback).catch(() => fallback),
        );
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
        this.#trace?.step('tunnel', 'TUNNEL_READY');
        stage = 'host';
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
          this.#trace?.step('tunnel', 'TUNNEL_READY');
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
        throw new WorldsFailure(
          'TIMEOUT',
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
        await this.#api(`/rooms/${this.#snapshot.code}/heartbeat`, {})
          .then(() => {
            if (this.#heartbeatError) {
              this.#heartbeatError = false;
              this.#snapshot = { ...this.#snapshot, message: '' };
            }
          })
          .catch(() => {
            if (!this.#heartbeatError) {
              this.#incident('host', 'HEARTBEAT_FAILED');
            }
            this.#heartbeatError = true;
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
      if (error instanceof InventoryError) {
        stage = 'content';
      }
      const diagnosticReference = this.#trace?.report(
        stage,
        failureReason(
          error,
          stage === 'content'
            ? 'CONTENT_FAILED'
            : stage === 'host'
              ? 'HOST_FAILED'
              : 'TUNNEL_FAILED',
        ),
      );
      const serviceReady = this.#snapshot.serviceReady;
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
        diagnosticReference,
        diagnosticDelivery: this.#reports.delivery(diagnosticReference),
        serviceReady,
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
    const trace = this.#trace;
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
      (reason) => {
        if (!trace || trace !== this.#trace) {
          return;
        }
        if (reason === 'SOCKET_CONNECTED') {
          trace.step('socket', reason);
          if (this.#socketLoss) {
            clearTimeout(this.#socketLoss);
            this.#socketLoss = undefined;
            if (!this.#socketLossReported) {
              trace.report('socket', 'SOCKET_LOST', 'recovered');
            }
            this.#socketLossReported = false;
            this.#publicHeartbeat = 0;
          }
        } else if (reason === 'SOCKET_AUTH_FAILED') {
          clearTimeout(this.#socketLoss);
          this.#socketLoss = undefined;
          this.#socketLossReported = false;
          this.#incident('socket', reason);
        } else if (!this.#socketLoss) {
          trace.step('socket', reason);
          this.#socketLoss = setTimeout(() => {
            if (trace === this.#trace) {
              this.#socketLossReported = true;
              this.#incident('socket', reason);
            }
          }, 11000);
          this.#socketLoss.unref();
        }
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

  /** A host gets ten seconds to resume its socket. Leave time for the final registration. */
  async #lookup(code: string, trace: WorldsTrace | undefined, signal: AbortSignal, show: boolean) {
    const waits = [1000, 1500, 2000, 2500, 2500, 2500];
    const end = performance.now() + 24000;
    let recovered: WorldsReason | undefined;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        const room = await this.#api('/rooms/' + code + contentQuery, undefined, undefined, {
          trace,
          stage: 'room',
          signal,
          timeout: Math.max(1, Math.min(12000, Math.round(end - performance.now()))),
        });
        signal.throwIfAborted();
        if (recovered && string(room.fullCode).length >= 8) {
          const files = object(room.sharedContent).files;
          trace?.room(
            code,
            string(room.version, 96),
            Array.isArray(files)
              ? files
                  .slice(0, worldsContentLimits.files)
                  .map((file) => ({ kind: string(object(file).kind) }))
              : [],
          );
          trace?.report('room', recovered, 'recovered');
        }
        return room;
      } catch (error) {
        signal.throwIfAborted();
        if (
          !(error instanceof WorldsFailure) ||
          !error.retryable ||
          attempt >= waits.length ||
          performance.now() + waits[attempt] >= end
        ) {
          throw error;
        }
        recovered ??= error.reason;
        trace?.step('room', 'RETRY');
        if (show) {
          this.#snapshot = {
            ...this.#snapshot,
            serviceReady: error.reason === 'HOST_OFFLINE' || error.reason === 'HEARTBEAT_STALE',
            retry: { attempt: attempt + 1, delayMs: waits[attempt] },
            message:
              error.reason === 'HOST_OFFLINE'
                ? 'Esperando a que se conecte el anfitrión…'
                : error.reason === 'HEARTBEAT_STALE'
                  ? 'Esperando una señal de la sala pública…'
                  : 'Volviendo a consultar la sala…',
          };
          this.publish({ type: 'snapshot', snapshot: this.#snapshot });
        }
        await sleep(waits[attempt], undefined, { signal });
      }
    }
  }

  async #api(
    path: string,
    body?: Record<string, unknown>,
    method?: 'PATCH',
    context?: { trace?: WorldsTrace; stage: WorldsStage; signal?: AbortSignal; timeout?: number },
    registration?: Registration,
  ): Promise<Record<string, unknown>> {
    if (!this.#identity) {
      throw new Error('Selecciona una cuenta de Battly para jugar con amigos');
    }
    const started = performance.now();
    const record = (reason: WorldsReason, status?: number) =>
      context?.trace?.step(context.stage, reason, status, Math.round(performance.now() - started));
    const timeout = AbortSignal.timeout(
      registration?.names.length ? 135000 : (context?.timeout ?? 12000),
    );
    const cancel = registration?.signal ?? context?.signal;
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${API}/api/v2/battlyworlds${path}`, {
        method: method || (body ? 'POST' : 'GET'),
        headers: {
          Authorization: `Bearer ${this.#identity.token}`,
          'Content-Type': 'application/json',
          ...context?.trace?.headers,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        // Registering a large inventory may require several batches in both catalogues.
        signal: cancel ? AbortSignal.any([cancel, timeout]) : timeout,
      });
      text = await readBoundedResponse(
        response,
        path.endsWith(contentQuery) ? 4 * 1024 ** 2 : 1024 ** 2,
        'La respuesta de BattlyWorlds es demasiado grande',
      );
    } catch {
      cancel?.throwIfAborted();
      const reason = timeout.aborted ? 'TIMEOUT' : 'API_UNAVAILABLE';
      record(reason);
      throw new WorldsFailure(
        reason,
        'No se pudo contactar con BattlyWorlds. Comprueba tu conexión y vuelve a intentarlo',
        true,
      );
    }
    let data: Record<string, unknown>;
    try {
      data = object(JSON.parse(text));
    } catch {
      if (response.ok) {
        record('INVALID_RESPONSE', response.status);
        throw new WorldsFailure(
          'INVALID_RESPONSE',
          'BattlyWorlds no ha devuelto una respuesta válida',
        );
      }
      data = {};
    }
    const status = !response.ok ? response.status : Number(data.status || response.status);
    if (!response.ok || status >= 400) {
      const reason = apiFailureReason(
        status,
        data.message,
        !!registration,
        !!registration?.names.length,
      );
      if (status !== 404) {
        record(reason, status);
      }
      if (response.status === 401 || status === 401) {
        throw new WorldsFailure(reason, 'Tu sesión de Battly ha caducado. Inicia sesión de nuevo');
      }
      if (reason === 'UPDATE_REQUIRED') {
        throw new WorldsFailure(reason, 'Actualiza Battly para entrar en este mundo con mods.');
      }
      if (reason === 'RATE_LIMIT') {
        throw new WorldsFailure(
          reason,
          'Has hecho demasiados intentos. Espera un minuto antes de volver a entrar.',
        );
      }
      if (registration && data.code === 'WORLDS_FILE_COUNT_LIMIT') {
        throw inventoryLimitError.count();
      }
      if (registration && data.code === 'WORLDS_TOTAL_SIZE_LIMIT') {
        throw inventoryLimitError.total();
      }
      if (registration && typeof data.fileIndex === 'number' && Number.isInteger(data.fileIndex)) {
        const name = registration.names[data.fileIndex];
        if (name) {
          if (data.code === 'WORLDS_FILE_SIZE_LIMIT') {
            throw inventoryLimitError.file(name);
          }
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
        record('CONTENT_CHANGED', status);
        throw new WorldsFailure(
          'CONTENT_CHANGED',
          'La lista de archivos de la sala ha caducado. Pide al anfitrión que vuelva a abrirla.',
        );
      }
      if (response.status === 404 || status === 404) {
        if (context?.stage === 'invite') {
          record('INVITE_FAILED', 404);
          throw new WorldsFailure(
            'INVITE_FAILED',
            'La invitación ya no está disponible. Pide otra al anfitrión.',
          );
        }
        const key = string(data.code);
        const legacy = !Object.hasOwn(roomMessages, key);
        const cause = legacy ? 'ROOM_NOT_FOUND' : (key as keyof typeof roomMessages);
        record(cause, 404);
        throw new WorldsFailure(
          cause,
          legacy
            ? 'No se pudo localizar la sala. Comprueba el código y si el anfitrión sigue conectado.'
            : roomMessages[cause],
          legacy || cause === 'HOST_OFFLINE' || cause === 'HEARTBEAT_STALE',
        );
      }
      throw new WorldsFailure(
        reason,
        string(data.message, 240) || 'Battly no ha podido completar la operación de sala',
        status >= 500,
      );
    }
    record(
      context?.stage === 'room'
        ? 'ROOM_LOOKUP'
        : context?.stage === 'host' && registration
          ? 'ROOM_READY'
          : 'STARTED',
      status,
    );
    return data;
  }

  async #getNodes(signal?: AbortSignal): Promise<string[]> {
    if (this.#nodes && this.#nodes.expires > Date.now()) {
      return this.#nodes.values;
    }
    try {
      const response = await fetch(
        `${API}/battlylauncher/battlyworlds/nodes?platform=${process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform}`,
        {
          redirect: 'error',
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(10000)])
            : AbortSignal.timeout(10000),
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
      /fetch failed|ECONN|\bENOTFOUND\b|abort|timeout/i.test(error.message)
    ) {
      return 'Se ha interrumpido la conexión de BattlyWorlds. Comprueba tu red y vuelve a intentarlo.';
    }
    return error instanceof Error
      ? error.message.slice(0, 300)
      : 'No se pudo completar la conexión';
  }
}
