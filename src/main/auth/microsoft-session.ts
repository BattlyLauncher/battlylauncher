import type { AccountStore } from '../accounts/account-store';
import { networkAvailable } from '../network/connectivity';
import type { AuthenticatedAccount } from './auth-coordinator';
import { MicrosoftSignInRequired, type MicrosoftProvider } from './microsoft-provider';

const renewBefore = 5 * 60_000;
const retryAfter = 60_000;

function expiresAt(account: AuthenticatedAccount): number {
  const meta = account.meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return 0;
  }
  // Both epoch seconds and milliseconds are used by released core versions.
  const raw = Number(meta.access_token_expires_in);
  return Number.isFinite(raw) ? (raw < 1e12 ? raw * 1000 : raw) : 0;
}

function refreshDelay(account: AuthenticatedAccount): number {
  return Math.max(retryAfter, expiresAt(account) - Date.now() - renewBefore);
}

function waitFor<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return work;
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () =>
      reject(
        signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'),
      );
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener('abort', abort, { once: true });
    }
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

type PendingRefresh = {
  account: AuthenticatedAccount;
  result: Promise<AuthenticatedAccount>;
};

class RefreshUnavailable extends Error {}

function sameCredentials(a: AuthenticatedAccount, b: AuthenticatedAccount): boolean {
  return a.access_token === b.access_token && a.refresh_token === b.refresh_token;
}

export class MicrosoftSessionService {
  readonly #pending = new Map<string, PendingRefresh>();
  #timer?: NodeJS.Timeout;
  #generation = 0;
  #stopped = false;

  constructor(
    private readonly store: AccountStore,
    private readonly provider: Pick<MicrosoftProvider, 'refresh'>,
  ) {}

  stop(): void {
    this.#stopped = true;
    this.#generation++;
    clearTimeout(this.#timer);
  }

  /** Run in the background on startup and whenever the selected account changes. */
  async watch(startup = false): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const generation = ++this.#generation;
    let delay = retryAfter;
    try {
      const selected = await this.store.selectedInternal();
      if (
        generation !== this.#generation ||
        this.#stopped ||
        selected?.type !== 'microsoft' ||
        !selected.refresh_token
      ) {
        return;
      }
      if (networkAvailable()) {
        const account = await this.forLaunch(selected, undefined, startup);
        delay = refreshDelay(account);
        startup = false;
      }
    } catch (error) {
      // A revoked grant needs an explicit sign-in. Keep the saved account and its links.
      if (error instanceof MicrosoftSignInRequired) {
        return;
      }
    }
    if (generation === this.#generation && !this.#stopped) {
      this.#schedule(delay, startup);
    }
  }

  #schedule(delay: number, startup = false): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.watch(startup), Math.min(delay, 2_147_483_647));
    this.#timer.unref();
  }

  async forLaunch(
    account: AuthenticatedAccount,
    signal?: AbortSignal,
    force = false,
  ): Promise<AuthenticatedAccount> {
    signal?.throwIfAborted();
    if (account.type !== 'microsoft' || !networkAvailable()) {
      return account;
    }
    const uuid = account.uuid;
    if (typeof uuid !== 'string') {
      throw new MicrosoftSignInRequired();
    }
    const expiry = expiresAt(account);
    let pending = this.#pending.get(uuid);
    if (!pending || !sameCredentials(pending.account, account)) {
      if (
        !force &&
        account.access_token &&
        (expiry > Date.now() + renewBefore || (!expiry && !account.refresh_token))
      ) {
        return account;
      }
      const result = this.#renew(account).finally(() => {
        if (this.#pending.get(uuid)?.result === result) {
          this.#pending.delete(uuid);
        }
      });
      pending = { account, result };
      this.#pending.set(uuid, pending);
    }
    // Cancelling one launch must not interrupt another caller's credential rotation.
    try {
      return await waitFor(pending.result, signal);
    } catch (error) {
      // A transient outage should not invalidate the current, still usable access token.
      if (
        !force &&
        account.access_token &&
        expiry > Date.now() &&
        (error instanceof RefreshUnavailable || error instanceof MicrosoftSignInRequired)
      ) {
        const selected = await this.store.selectedInternal();
        signal?.throwIfAborted();
        if (selected?.type === 'microsoft' && selected.uuid === uuid && !this.#stopped) {
          return selected;
        }
      }
      throw error;
    }
  }

  async #renew(account: AuthenticatedAccount): Promise<AuthenticatedAccount> {
    const current = await this.store.selectedInternal();
    if (this.#stopped || current?.type !== 'microsoft' || current.uuid !== account.uuid) {
      throw new Error('La cuenta de lanzamiento ya no está seleccionada');
    }
    if (!sameCredentials(current, account)) {
      return current;
    }
    let refreshed: AuthenticatedAccount;
    try {
      const deadline = AbortSignal.timeout(30_000);
      refreshed = await waitFor(this.provider.refresh(current, deadline), deadline);
    } catch (error) {
      if (error instanceof MicrosoftSignInRequired) {
        throw error;
      }
      // Never pass responses from the core (which can include tokens) to launch logs.
      throw new RefreshUnavailable('No se pudo iniciar sesión');
    }
    if (this.#stopped) {
      throw new Error('La cuenta de lanzamiento ya no está seleccionada');
    }
    const saved = await this.store.updateMicrosoftSession(current, refreshed);
    if (this.#stopped || saved.selectedAccountUuid !== current.uuid) {
      throw new Error('La cuenta de lanzamiento ya no está seleccionada');
    }
    // A forced refresh after a 401 can replace a token long before its previous deadline.
    if (this.#timer) {
      this.#schedule(refreshDelay(refreshed));
    }
    return { ...current, ...refreshed };
  }
}
