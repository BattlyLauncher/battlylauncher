import { randomBytes } from 'node:crypto';
import { parseWorldsVersion } from '../../shared/social/worlds-version';

export type WorldsStage =
  | 'room'
  | 'host'
  | 'socket'
  | 'tunnel'
  | 'content'
  | 'minecraft'
  | 'voice'
  | 'invite'
  | 'lan'
  | 'api';
export type WorldsReason =
  | 'STARTED'
  | 'NODES_READY'
  | 'ROOM_LOOKUP'
  | 'ROOM_READY'
  | 'ROOM_NOT_FOUND'
  | 'ROOM_CLOSED'
  | 'ROOM_EXPIRED'
  | 'HOST_OFFLINE'
  | 'HEARTBEAT_STALE'
  | 'HEARTBEAT_FAILED'
  | 'RETRY'
  | 'API_UNAVAILABLE'
  | 'TIMEOUT'
  | 'RATE_LIMIT'
  | 'ACCESS_DENIED'
  | 'SESSION_EXPIRED'
  | 'INVALID_RESPONSE'
  | 'UPDATE_REQUIRED'
  | 'API_ERROR'
  | 'INVITE_FAILED'
  | 'LAN_WAITING'
  | 'LAN_READY'
  | 'LAN_CLOSED'
  | 'SOCKET_CONNECTED'
  | 'SOCKET_LOST'
  | 'SOCKET_AUTH_FAILED'
  | 'TUNNEL_START'
  | 'TUNNEL_READY'
  | 'TUNNEL_FAILED'
  | 'HOST_UNREACHABLE'
  | 'PROTOCOL_ERROR'
  | 'CONTENT_SCAN'
  | 'CONTENT_READY'
  | 'CONTENT_CHANGED'
  | 'CONTENT_FAILED'
  | 'VERSION_MISMATCH'
  | 'MINECRAFT_START'
  | 'MINECRAFT_READY'
  | 'MINECRAFT_FAILED'
  | 'VOICE_CONNECTED'
  | 'VOICE_FAILED'
  | 'HOST_FAILED'
  | 'JOIN_FAILED';

type Role = 'host' | 'guest';
type Outcome = 'failed' | 'recovered';
interface Step {
  ms: number;
  stage: WorldsStage;
  reason: WorldsReason;
  status?: number;
  latencyMs?: number;
}
export interface WorldsSharing {
  clientVersion: string;
  allowed: (token: string) => AbortSignal | undefined;
}

export const roomMessages = {
  ROOM_NOT_FOUND: 'No encontramos esa sala. Comprueba el código con el anfitrión.',
  ROOM_CLOSED: 'La sala se ha cerrado. Pide al anfitrión que la abra de nuevo.',
  ROOM_EXPIRED: 'La sala ha caducado. Pide al anfitrión un código nuevo.',
  HOST_OFFLINE: 'El anfitrión aún no está conectado a la sala. Comprueba si sigue en el mundo.',
  HEARTBEAT_STALE:
    'La sala pública ha dejado de responder. Pide al anfitrión que revise su conexión.',
};
export class WorldsFailure extends Error {
  constructor(
    readonly reason: WorldsReason,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

export function failureReason(error: unknown, fallback: WorldsReason): WorldsReason {
  if (error instanceof WorldsFailure) {
    return error.reason;
  }
  if (
    error instanceof Error &&
    (error.name === 'TimeoutError' || /timed? ?out|timeout/i.test(error.message))
  ) {
    return 'TIMEOUT';
  }
  return fallback;
}

export function apiFailureReason(
  status: number,
  message: unknown,
  registration: boolean,
  content: boolean,
): WorldsReason {
  if (status === 401) {
    return 'SESSION_EXPIRED';
  }
  if (status === 403) {
    return 'ACCESS_DENIED';
  }
  if (status === 429) {
    return 'RATE_LIMIT';
  }
  if (status >= 500) {
    return 'API_UNAVAILABLE';
  }
  if (status === 409 && !registration && message === 'Update Battly to join this modded world') {
    return 'UPDATE_REQUIRED';
  }
  return content ? 'CONTENT_FAILED' : 'API_ERROR';
}

function reference() {
  return 'BW-' + randomBytes(6).toString('hex').toUpperCase();
}

/** One bounded history per active room. Never add native logs, addresses, user text or filenames. */
export class WorldsTrace {
  #steps: Step[] = [];
  #started = performance.now();
  #reference = reference();
  #permission?: AbortSignal;
  #node?: string;
  #version?: string;
  #mods?: number;
  #packs?: number;
  #code?: string;
  constructor(
    private readonly reporter: WorldsReporter,
    private readonly token: string,
    private readonly role: Role,
    private readonly sharing?: WorldsSharing,
  ) {
    this.#permission = sharing?.allowed(token);
    this.step(role === 'guest' ? 'room' : 'host', 'STARTED');
  }
  get headers(): Record<string, string> {
    return this.#permitted()
      ? {
          'X-Battly-Diagnostic': this.#reference,
          'X-Battly-Platform': process.platform,
          'X-Battly-Version': this.sharing!.clientVersion,
        }
      : {};
  }
  #permitted() {
    return (
      this.#permission &&
      !this.#permission.aborted &&
      this.sharing?.allowed(this.token) === this.#permission
    );
  }
  node(url: string | undefined) {
    if (!url) {
      return;
    }
    try {
      const host = new URL(url).hostname;
      if (/^[a-z0-9.-]+\.battlylauncher\.com$/i.test(host)) {
        this.#node = host;
      }
    } catch {
      /* No eligible endpoint. */
    }
  }
  room(code: string, version?: string, files?: readonly { kind: string }[]) {
    if (/^[A-Z0-9]{6}$/.test(code)) {
      this.#code = code;
    }
    if (version) {
      this.#version = parseWorldsVersion(version)?.label;
    }
    if (files) {
      this.#mods = files.filter((f) => f.kind === 'mod').length;
      this.#packs = files.filter((f) => f.kind === 'pack').length;
    }
  }
  step(stage: WorldsStage, reason: WorldsReason, status?: number, latencyMs?: number) {
    if (this.#steps.length >= 32) {
      this.#steps.splice(1, 1);
    }
    const ms = Math.round(performance.now() - this.#started);
    this.#steps.push({ ms, stage, reason, status, latencyMs });
  }
  report(stage: WorldsStage, reason: WorldsReason, outcome: Outcome = 'failed') {
    const last = this.#steps.at(-1);
    if (outcome === 'failed' && (last?.reason !== reason || last.stage !== stage)) {
      this.step(stage, reason);
    }
    const id = this.#reference;
    this.#reference = reference();
    const data = {
      reference: id,
      role: this.role,
      stage,
      reason,
      outcome,
      platform: process.platform,
      clientVersion: this.sharing?.clientVersion,
      version: this.#version,
      mods: this.#mods,
      packs: this.#packs,
      node: this.#node,
      timeline: [...this.#steps],
    };
    this.reporter.remember(data);
    if (this.#permitted()) {
      this.reporter.send(this.token, this.#permission!, { ...data, roomCode: this.#code });
    }
    return id;
  }
}
interface Report {
  delivery?: 'local' | 'sending' | 'sent';
  reference: string;
  role: Role;
  stage: WorldsStage;
  reason: WorldsReason;
  outcome: Outcome;
  timeline: Step[];
  clientVersion?: string;
  version?: string;
  node?: string;
  mods?: number;
  packs?: number;
}
export class WorldsReporter {
  #reports: Report[] = [];
  #attempts: number[] = [];
  #recent = new Map<string, number>();
  #backoff = 0;
  #pending = 0;
  constructor(
    private readonly endpoint: string,
    private readonly delivered?: (reference: string) => void,
  ) {}
  delivery(id?: string) {
    return this.#reports.find((report) => report.reference === id)?.delivery ?? 'local';
  }
  remember(report: Report) {
    this.#reports = [report, ...this.#reports.slice(0, 3)];
  }
  clear() {
    this.#reports = [];
    this.#recent.clear();
  }
  summary(id?: string) {
    const item = id ? this.#reports.find((r) => r.reference === id) : this.#reports[0];
    if (!item) {
      return '';
    }
    return [
      'Referencia: ' + item.reference,
      'Analytics: ' + this.delivery(item.reference),
      [item.role, item.outcome, item.reason, item.clientVersion, item.version, item.node]
        .filter(Boolean)
        .join(' · '),
      ...(item.mods === undefined ? [] : ['Mods: ' + item.mods + ' · Packs: ' + item.packs]),
      ...item.timeline.map((t) =>
        [
          t.ms + ' ms',
          t.stage,
          t.reason,
          t.status && 'HTTP ' + t.status,
          t.latencyMs !== undefined && t.latencyMs + ' ms',
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    ].join('\n');
  }
  send(token: string, permission: AbortSignal, body: Report & { roomCode?: string }) {
    const now = Date.now();
    const key = [body.role, body.stage, body.reason, body.outcome].join('/');
    this.#attempts = this.#attempts.filter((at) => now - at < 3600000);
    if (
      permission.aborted ||
      this.#pending >= 2 ||
      now < this.#backoff ||
      this.#attempts.length >= 12 ||
      this.#attempts.filter((at) => now - at < 60000).length >= 4 ||
      now - (this.#recent.get(key) ?? -Infinity) < 30000
    ) {
      return;
    }
    this.#recent.set(key, now);
    this.#attempts.push(now);
    this.#pending++;
    const report = this.#reports.find((r) => r.reference === body.reference);
    if (report) {
      report.delivery = 'sending';
    }
    void this.#deliver(token, permission, JSON.stringify(body))
      .then((accepted) => {
        if (report && this.#reports.includes(report)) {
          report.delivery = accepted ? 'sent' : 'local';
          this.delivered?.(report.reference);
        }
      })
      .catch(() => undefined)
      .finally(() => this.#pending--);
  }
  async #deliver(token: string, permission: AbortSignal, body: string) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (permission.aborted || Date.now() < this.#backoff) {
        return;
      }
      try {
        const response = await fetch(this.endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.any([permission, AbortSignal.timeout(6000)]),
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body,
        });
        await response.body?.cancel();
        if (response.status === 429 || response.status === 503) {
          this.#backoff = Date.now() + 60000;
          return;
        }
        if (response.status < 500) {
          return response.status === 202;
        }
      } catch {
        if (permission.aborted) {
          return;
        }
      }
      if (!attempt) {
        await new Promise<void>((resolve) => setTimeout(resolve, 3000).unref());
      }
    }
  }
}
