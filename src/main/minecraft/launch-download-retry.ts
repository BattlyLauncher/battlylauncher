import { AsyncLocalStorage } from 'node:async_hooks';
import type { EventEmitter } from 'node:events';
import { basename, isAbsolute, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { MinecraftLaunchEventSink, MinecraftLaunchOptions } from './launcher-adapter';
import { findWindowsFileHolders } from './windows-file-holders';

export const downloadTimeout =
  /(?:failed to download (?:critical )?file|(?:Minecraft core|Java|asset|library) download failed)[^\r\n]{0,2048}?(?:network inactivity timeout|ETIMEDOUT|UND_ERR_(?:CONNECT|BODY|HEADERS)_TIMEOUT|read timed out|connect timed out)|network inactivity timeout after \d+ ms/i;

interface DownloadFile {
  path: string;
  length?: number;
  size?: number;
}

interface Downloader extends EventEmitter {
  downloadFileMultiple: (
    files: DownloadFile[],
    size: number,
    limit?: number,
    timeout?: number,
  ) => Promise<void>;
}

interface CoreFiles {
  replaceFileWithRetry(temporary: string, target: string, attempts?: number): Promise<void>;
}

function targetKey(file: string): string {
  const path = resolve(file);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function retryReason(error: unknown): 'network' | 'integrity' | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const detail = message.replace(
    /^(?:minecraft-java-core (?:launch|installation) failed: )?Failed to download (?:critical )?file: .+ - /i,
    '',
  );
  if (
    /^(?:SHA-1 mismatch|Download incomplete:|Downloaded JAR file appears to be corrupted)/i.test(
      detail,
    )
  ) {
    return 'integrity';
  }
  if (
    /^Network inactivity timeout after \d+ ms$/i.test(detail) ||
    /^(?:HTTP (?:408|429|500|502|503|504)\b|fetch failed$|terminated$|socket hang up|read timed out|connect timed out|(?:read |connect |getaddrinfo )?(?:ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_(?:SOCKET|(?:CONNECT|HEADERS|BODY)_TIMEOUT))\b)/i.test(
      detail,
    )
  ) {
    return 'network';
  }
}

interface Batch {
  readonly published: Set<string>;
  readonly denied: Set<string>;
}

// Bundled cores may expose only the queue and a wrapped Node rename error.
// Match against the queue itself, never perform file operations on the error text.
function interruptedRename(error: unknown, pending: DownloadFile[], batch: Batch): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const target =
    /^(?:Failed to download (?:critical )?file: [^\r\n]{1,260} - )?(?:EPERM|EBUSY|EACCES): [^\r\n]{1,160}\brename '[^\r\n"]{1,4096}\.tmp' -> '([^\r\n"]{1,4096})'$/i.exec(
      message,
    )?.[1];
  if (!target || !isAbsolute(target)) {
    return false;
  }
  const key = targetKey(target);
  return (
    !batch.denied.has(key) &&
    !batch.published.has(key) &&
    pending.some((file) => targetKey(file.path) === key)
  );
}

// The core has already checked the temporary file's size, hash and JAR header.
// Wait here so an open DLL doesn't cause another download of the same bytes.
function recoverFileLocks(
  files: CoreFiles,
  batches: AsyncLocalStorage<Batch>,
  roots: string[],
  emit: MinecraftLaunchEventSink,
): void {
  const replace = files.replaceFileWithRetry.bind(files);
  // Bind outside the launcher's child-process observer so that the probe's
  // stdout (local application names) never becomes part of the game log.
  const inspect = AsyncLocalStorage.bind(findWindowsFileHolders);
  let probeRunning = false;
  files.replaceFileWithRetry = async (temporary, target, attempts) => {
    const batch = batches.getStore();
    if (!batch) {
      return replace(temporary, target, attempts);
    }
    const key = targetKey(target);
    let attempt = 0;
    for (;;) {
      try {
        await replace(temporary, target, attempts);
        batch.published.add(key);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (batch.denied.has(key) || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) {
          throw error;
        }
        if (probeRunning) {
          await sleep(1000);
          continue;
        }
        attempt++;
        probeRunning = true;
        const holders = await inspect(target, roots).finally(() => {
          probeRunning = false;
        });
        // A persistent permission error without an open handle needs a diagnosis.
        if (!holders.length && code !== 'EBUSY' && attempt > 2) {
          batch.denied.add(key);
          throw error;
        }
        emit({ type: 'download-retry', reason: 'locked', attempt, holders });
        await sleep(Math.min(10_000, 1000 * attempt));
      }
    }
  };
}

// Only called inside one isolated preparation worker. Cancellation terminates
// that worker, including its timers and fetches. Never repeat Launch or start().
export function configureDownloadRecovery(
  downloader: unknown,
  helpers: unknown,
  options: MinecraftLaunchOptions,
  emit: MinecraftLaunchEventSink,
): void {
  const Downloader = downloader as { new (): Downloader; prototype: Downloader } | undefined;
  const original = Downloader?.prototype?.downloadFileMultiple;
  if (!Downloader || typeof original !== 'function') {
    return;
  }
  const batches = new AsyncLocalStorage<Batch>();
  const fileSystem = helpers as CoreFiles | undefined;
  if (typeof fileSystem?.replaceFileWithRetry === 'function') {
    recoverFileLocks(fileSystem, batches, [options.root, options.gameDirectory], emit);
  }
  let cautious = false;
  Downloader.prototype.downloadFileMultiple = async function (files, size, limit, timeout) {
    const batch: Batch = { published: new Set(), denied: new Set() };
    let pending = files;
    let attempt = 0;
    let lockRetries = 0;
    let integrityRetried = false;
    let total = 0;
    let highWater = 0;
    const starts = new Map<string, number>();
    for (;;) {
      // The core emits 'error' before rejecting. Keep it private until we know
      // the batch cannot recover, otherwise Launch would close the progress UI.
      const pass = new Downloader();
      const started = new Map<string, number>();
      const completed = new Map<string, number>();
      pass.on('file-start', (name: string, type: string) => {
        const count = (started.get(name) ?? 0) + 1;
        started.set(name, count);
        if (count > (starts.get(name) ?? 0)) {
          starts.set(name, count);
          this.emit('file-start', name, type);
        }
      });
      pass.on('file-complete', (name: string, type: string) => {
        completed.set(name, (completed.get(name) ?? 0) + 1);
        this.emit('file-complete', name, type);
      });
      pass.on('speed', (speed: number) => this.emit('speed', speed));
      pass.on('estimated', (time: number) => this.emit('estimated', time));
      pass.on(
        'progress',
        (
          current: number,
          passTotal: number,
          detail?: { filesCompleted: number; filesTotal: number },
        ) => {
          total = Math.max(total, passTotal);
          const received = total - passTotal + current;
          const verified = !detail || detail.filesCompleted === detail.filesTotal;
          highWater = Math.max(highWater, verified ? received : Math.min(received, total - 1));
          this.emit('progress', highWater, total, detail);
        },
      );
      const concurrency = cautious
        ? Math.min(limit ?? options.core?.downloadConcurrency ?? 4, 4)
        : limit;
      const wait = cautious ? Math.max(timeout ?? options.core?.timeoutMs ?? 0, 30_000) : timeout;
      try {
        await batches.run(batch, () => original.call(pass, pending, size, concurrency, wait));
        return;
      } catch (error) {
        const reason =
          retryReason(error) ??
          (lockRetries < 2 && interruptedRename(error, pending, batch) ? 'locked' : undefined);
        if (!reason || (reason === 'integrity' && integrityRetried)) {
          if (this.listenerCount('error')) {
            this.emit('error', error);
          }
          throw error;
        }
        if (reason === 'integrity') {
          integrityRetried = true;
        }
        cautious = true;
        // The core drains all active transfers before rejecting. Only trust
        // basename events when every matching path finished (bundled cores).
        const names = new Map<string, number>();
        for (const file of pending) {
          const name = basename(file.path);
          names.set(name, (names.get(name) ?? 0) + 1);
        }
        for (const [name, count] of completed) {
          started.set(name, (started.get(name) ?? 0) - count);
          starts.set(name, Math.max(0, (starts.get(name) ?? 0) - count));
        }
        const untouched: DownloadFile[] = [];
        const interrupted: DownloadFile[] = [];
        for (const file of pending) {
          const name = basename(file.path);
          if (
            batch.published.has(targetKey(file.path)) ||
            completed.get(name) === names.get(name)
          ) {
            continue;
          }
          const unfinished = started.get(name) ?? 0;
          if (unfinished > 0) {
            interrupted.push(file);
            started.set(name, unfinished - 1);
          } else {
            untouched.push(file);
          }
        }
        pending = untouched.concat(interrupted);
        if (!pending.length) {
          throw error;
        }
        size = pending.reduce((sum, file) => sum + (file.length ?? file.size ?? 0), 0);
        const retry = reason === 'locked' ? ++lockRetries : ++attempt;
        emit({ type: 'download-retry', reason, attempt: retry });
        await sleep(Math.min(30_000, 1000 * 2 ** Math.min(retry - 1, 5)));
      }
    }
  };
}
