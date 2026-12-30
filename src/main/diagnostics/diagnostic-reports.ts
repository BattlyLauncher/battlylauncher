import { randomUUID } from 'node:crypto';
import { cpus, totalmem } from 'node:os';
import type { AnalyticsContext } from './launcher-analytics';
import type { MinecraftIncidentInput, MinecraftIncident } from './minecraft-incident';
import { modIncidentContext, operationIncident } from './operation-incident';

interface Pending {
  body: object;
  created: number;
  attempts: number;
}
type MinecraftBuilder = (input: MinecraftIncidentInput) => Promise<MinecraftIncident>;
export interface DiagnosticCapture {
  mod: (request: Parameters<typeof modIncidentContext>[0]) => void;
  failed: (error: unknown, category: string) => void;
  minecraft: (input: MinecraftIncidentInput) => void;
}

const minute = 60_000;
const maxBytes = 60 * 1024;
const shared = (context: AnalyticsContext) =>
  !!(
    context.identity?.token &&
    context.identity.userId &&
    context.diagnosticSubject !== null &&
    context.privacy.telemetryEnabled &&
    context.privacy.analyticsLogsEnabled &&
    context.privacy.diagnosticReportsEnabled === true
  );

function system(metadata: Record<string, unknown>) {
  const { os, osVersion, architecture, electronVersion } = metadata;
  return {
    os,
    osVersion,
    arch: architecture,
    electron: electronVersion,
    ramMiB: Math.round(totalmem() / 1048576),
    cpu: cpus()[0]?.model?.split('@')[0].trim().slice(0, 120),
  };
}

/** Report delivery failures must never delay heartbeats or ordinary analytics. */
export class DiagnosticReports {
  #context: AnalyticsContext | null = null;
  #abort = new AbortController();
  #queue: Pending[] = [];
  #samples = new Map<string, number>();
  #attempts: number[] = [];
  #busy = false;
  #building = false;
  #retryAt = 0;
  #disabled = false;

  constructor(
    private readonly post: (body: object, signal: AbortSignal) => Promise<unknown>,
    private readonly build: MinecraftBuilder = async (input) => {
      const { buildMinecraftIncident } = await import('./minecraft-incident.js');
      return buildMinecraftIncident(input);
    },
  ) {}

  configure(context: AnalyticsContext): void {
    const current = this.#context;
    if (
      current &&
      (!shared(context) ||
        current.identity?.userId !== context.identity?.userId ||
        current.identity?.token !== context.identity?.token ||
        current.diagnosticSubject !== context.diagnosticSubject)
    ) {
      this.reset();
    }
    this.#context = shared(context) ? context : null;
  }

  /** Separate Worlds transport, same opt-in, account and cancellation lifetime. */
  sharingSignal(token: string): AbortSignal | undefined {
    return this.#context?.identity?.token === token ? this.#abort.signal : undefined;
  }

  reset(): void {
    this.#abort.abort();
    this.#abort = new AbortController();
    this.#context = null;
    this.#queue = [];
    this.#samples.clear();
    this.#attempts = [];
    this.#retryAt = 0;
    this.#disabled = false;
  }

  #admit(key: string, game: boolean): boolean {
    const now = Date.now();
    // Reserve room for a game report even during a stream of IPC failures.
    if (
      this.#disabled ||
      this.#queue.length >= (game ? 4 : 3) ||
      this.#retryAt > now ||
      now - (this.#samples.get(key) ?? -Infinity) < 5 * minute
    ) {
      return false;
    }
    this.#attempts = this.#attempts.filter((at) => now - at < 60 * minute);
    if (
      this.#attempts.length >= (game ? 12 : 9) ||
      this.#attempts.filter((at) => now - at < minute).length >= (game ? 4 : 3)
    ) {
      return false;
    }
    for (const [sample, at] of this.#samples) {
      if (now - at >= 5 * minute) {
        this.#samples.delete(sample);
      }
    }
    this.#attempts.push(now);
    this.#samples.set(key, now);
    return true;
  }

  /** Capture the current consent epoch at IPC entry, before a long-running launch or download. */
  capture(operation: string): DiagnosticCapture | undefined {
    if (!this.#context || this.#disabled) {
      return undefined;
    }
    const { signal } = this.#abort;
    let handled = false;
    let game: ReturnType<typeof modIncidentContext> | undefined;
    return {
      mod: (request) => {
        if (!signal.aborted && operation === 'mods:install') {
          game = modIncidentContext(request);
        }
      },
      failed: (error, category) => {
        if (handled || signal.aborted || category === 'cancelled' || !this.#context) {
          return;
        }
        try {
          if (!this.#admit(operation + ':' + category, false)) {
            return;
          }
          const detail = operationIncident(
            operation,
            category,
            error,
            this.#context.identity!.token,
          );
          this.#enqueue({ kind: 'operation', ...detail, ...(game ? { game } : {}) });
          handled = true;
        } catch {
          /* Diagnostics cannot turn a handled failure into a second exception. */
        }
      },
      minecraft: (input) => {
        if (handled || signal.aborted || !this.#context) {
          return;
        }
        // This is the detailed report for the same failed IPC, even if sampling skips it.
        handled = true;
        const key = [
          'minecraft',
          input.version,
          input.loader,
          input.report.fingerprint,
          input.report.exitCode,
        ].join(':');
        if (this.#building || !this.#admit(key, true)) {
          return;
        }
        this.#building = true;
        void Promise.resolve()
          .then(async () => {
            if (signal.aborted) {
              return;
            }
            const detail = await this.build(input);
            if (signal.aborted) {
              return;
            }
            this.#enqueue({ kind: 'minecraft', operation: 'minecraft:crashed', ...detail });
            // A player often closes the launcher straight after seeing the crash.
            if (this.#queue.length === 1) {
              void this.flush();
            }
          })
          .catch(() => undefined)
          .finally(() => {
            this.#building = false;
          });
      },
    };
  }

  #enqueue(detail: { system?: object; [key: string]: unknown }): void {
    if (!this.#context || this.#disabled || this.#queue.length >= 4) {
      return;
    }
    const { metadata, identity } = this.#context;
    const body = {
      ...detail,
      reportId: randomUUID(),
      appVersion: metadata.launcherVersion ?? 'unknown',
      patch: metadata.patchVersion ?? 'base',
      system: detail.system ?? system(metadata),
    };
    const encoded = JSON.stringify(body);
    if (Buffer.byteLength(encoded) > maxBytes || encoded.includes(identity!.token)) {
      return;
    }
    this.#queue.push({ body, created: Date.now(), attempts: 0 });
  }

  /** Called by the existing five-second timer. Only one request in flight, no disk queue. */
  async flush(): Promise<void> {
    if (
      !this.#context ||
      this.#disabled ||
      this.#busy ||
      !this.#queue.length ||
      Date.now() < this.#retryAt
    ) {
      return;
    }
    this.#queue = this.#queue.filter((item) => Date.now() - item.created < 10 * minute);
    const item = this.#queue[0];
    if (!item) {
      return;
    }
    this.#busy = true;
    const { signal } = this.#abort;
    item.attempts++;
    try {
      await this.post(item.body, signal);
      if (!signal.aborted) {
        this.#queue.shift();
      }
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      const { status, retryAfter } = (error ?? {}) as { status?: number; retryAfter?: number };
      if (status === 401 || status === 403 || status === 404 || status === 405) {
        this.#disabled = true;
        this.#queue = [];
        return;
      }
      if (status && status >= 400 && status < 500 && status !== 429 && status !== 408) {
        this.#queue.shift();
        return;
      }
      if (item.attempts >= 3) {
        this.#queue.shift();
      }
      this.#retryAt =
        Date.now() + Math.max(retryAfter || 0, 15_000 * 2 ** item.attempts) + Math.random() * 5000;
    } finally {
      this.#busy = false;
    }
  }
}
