import { setTimeout as delay } from 'node:timers/promises';
import { modpackTimeout } from '../../shared/mods/mod-contract';
import { isNetworkFailure, OfflineError } from '../network/connectivity';

// One timer per attempt. Progress only moves the idle deadline, never the hard limit.
export async function withTransferDeadline<T>(
  parent: AbortSignal | undefined,
  idleMs: number,
  run: (signal: AbortSignal, progress: () => void) => Promise<T>,
): Promise<T> {
  parent?.throwIfAborted();
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const start = performance.now();
  const limit = start + 15 * 60_000;
  let deadline = Math.min(start + idleMs, limit);
  const checkDeadline = () => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining > 0) {
      timer = setTimeout(checkDeadline, remaining);
    } else {
      controller.abort(new DOMException(modpackTimeout, 'TimeoutError'));
    }
  };
  let timer = setTimeout(checkDeadline, deadline - start);
  try {
    const result = await run(signal, () => {
      signal.throwIfAborted();
      deadline = Math.min(performance.now() + idleMs, limit);
    });
    signal.throwIfAborted();
    return result;
  } catch (error) {
    // A body reader can surface AbortError instead of the original timeout.
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export class ModpackNetworkError extends Error {}

// Keep complete sentences in the catalog. Only file names, IDs and status codes vary.
interface TransferMessages {
  timeout: string;
  interrupted: string;
}

export function modpackNetworkError(
  error: unknown,
  messages: TransferMessages,
): ModpackNetworkError | undefined {
  if (!(error instanceof Error) || error instanceof OfflineError) {
    return;
  }
  const cause = error.cause instanceof Error ? error.cause : error;
  const code = (cause as NodeJS.ErrnoException).code ?? '';
  const timeout = error.name === 'TimeoutError' || /^(ETIMEDOUT|UND_ERR_\w+_TIMEOUT)$/.test(code);
  if (!timeout && code !== 'UND_ERR_SOCKET' && !isNetworkFailure(error)) {
    return;
  }
  return new ModpackNetworkError(timeout ? messages.timeout : messages.interrupted, { cause: error });
}

export class CurseForgeResponseError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter: number,
  ) {
    super(message);
  }
}

export async function rejectCurseForgeResponse(
  response: Response,
  message: string,
): Promise<never> {
  await response.body?.cancel().catch(() => undefined);
  throw new CurseForgeResponseError(
    message,
    response.status,
    Number(response.headers.get('Retry-After')),
  );
}

/** Backoff, including a catalog rate limit, must not consume the next attempt's deadline. */
export async function retryCurseForgeStep<T>(
  signal: AbortSignal | undefined,
  messages: TransferMessages & { http: (status: number) => string },
  run: () => Promise<T>,
  onRetry: (attempt: number) => void,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await run();
    } catch (error) {
      signal?.throwIfAborted();
      const response = error instanceof CurseForgeResponseError ? error : undefined;
      const network = response ? undefined : modpackNetworkError(error, messages);
      const transient = response && [408, 429, 500, 502, 503, 504].includes(response.status);
      if (attempt >= 3 && transient) {
        throw new ModpackNetworkError(messages.http(response.status), { cause: error });
      }
      if (attempt >= 3 || (!transient && !network)) {
        throw network ?? error;
      }
      onRetry(attempt + 1);
      const waitMs =
        response && response.retryAfter > 0
          ? Math.min(response.retryAfter, 60) * 1000
          : 500 * 2 ** (attempt - 1);
      await delay(waitMs, undefined, { signal });
    }
  }
}
