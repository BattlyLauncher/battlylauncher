import type { AuthRequest } from '../../shared/auth/auth-contract';
import type { MinecraftCorePackage } from '../../shared/minecraft/core-package';
import { parseLegacyStorageDocument } from '../../shared/storage/legacy-storage';
import type { MinecraftCoreRuntime } from '../minecraft/minecraft-core-runtime';
import {
  AuthCancelledError,
  type AuthProvider,
  type AuthenticatedAccount,
} from './auth-coordinator';

export interface MicrosoftRuntimeConfiguration {
  readonly clientId: string;
  readonly corePackage: MinecraftCorePackage;
}

export interface MicrosoftProviderOptions {
  readonly loadConfiguration: (preferCache?: boolean) => Promise<MicrosoftRuntimeConfiguration>;
  readonly runtime: MinecraftCoreRuntime;
}

export class MicrosoftSignInRequired extends Error {
  constructor() {
    super(
      'Vuelve a iniciar sesión con la cuenta seleccionada. No compartas los tokens del registro.',
    );
  }
}

function stringField(source: Record<string, unknown>, key: string, maxLength = 8192): string {
  const value = Object.getOwnPropertyDescriptor(source, key)?.value as unknown;
  if (typeof value !== 'string' || !value || value.length > maxLength) {
    throw new TypeError(`Microsoft authentication returned an invalid ${key}`);
  }
  return value;
}

export class MicrosoftProvider implements AuthProvider {
  readonly method = 'microsoft' as const;
  readonly #loadConfiguration: MicrosoftProviderOptions['loadConfiguration'];
  readonly #runtime: MinecraftCoreRuntime;

  constructor(options: MicrosoftProviderOptions) {
    this.#loadConfiguration = options.loadConfiguration;
    this.#runtime = options.runtime;
  }

  async authenticate(request: AuthRequest, signal: AbortSignal): Promise<AuthenticatedAccount> {
    if (request.method !== this.method) {
      throw new TypeError('Invalid Microsoft authentication request');
    }
    if (signal.aborted) {
      throw new AuthCancelledError();
    }
    const configuration = await this.#loadConfiguration();
    const core = await this.#runtime.load(configuration.corePackage);
    if (signal.aborted) {
      throw new AuthCancelledError();
    }
    const result = await new core.Microsoft(configuration.clientId).getAuth();
    if (signal.aborted || result === false) {
      throw new AuthCancelledError();
    }
    return this.#account(result);
  }

  async refresh(
    account: AuthenticatedAccount,
    signal?: AbortSignal,
  ): Promise<AuthenticatedAccount> {
    if (account.type !== this.method || !account.refresh_token) {
      throw new MicrosoftSignInRequired();
    }
    const configuration = await this.#loadConfiguration(true);
    signal?.throwIfAborted();
    const core = await this.#runtime.load(configuration.corePackage);
    signal?.throwIfAborted();
    const client = new core.Microsoft(configuration.clientId);
    if (!client.refresh) {
      throw new Error('No se pudo iniciar sesión');
    }
    // The core can return the unchanged token when its local expiry is far away.
    // We also need a real refresh on a 401, regardless of that timestamp.
    const result = await client.refresh({
      // The bundled core concatenates this value into a form body. Encode only on the wire.
      refresh_token: encodeURIComponent(stringField(account, 'refresh_token')),
      meta: { access_token_expires_in: 0 },
    });
    const refreshed = this.#account(result, account);
    const id = (value: string) => value.replaceAll('-', '').toLowerCase();
    if (id(stringField(refreshed, 'uuid', 64)) !== id(stringField(account, 'uuid', 64))) {
      throw new MicrosoftSignInRequired();
    }
    return { ...refreshed, uuid: account.uuid };
  }

  #account(result: unknown, previous?: AuthenticatedAccount): AuthenticatedAccount {
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      throw new TypeError('Microsoft authentication returned invalid data');
    }
    const source = result as Record<string, unknown>;
    const error = Object.getOwnPropertyDescriptor(source, 'error')?.value as unknown;
    if (error === 'invalid_grant' || error === 'interaction_required') {
      throw new MicrosoftSignInRequired();
    }
    if (error) {
      throw new Error('No se pudo iniciar sesión');
    }
    const account = {
      type: 'microsoft',
      access_token: stringField(source, 'access_token'),
      client_token: stringField(source, 'client_token'),
      uuid: stringField(source, 'uuid', 64),
      name: stringField(source, 'name', 64),
      refresh_token: stringField(
        previous && !Object.getOwnPropertyDescriptor(source, 'refresh_token')?.value
          ? previous
          : source,
        'refresh_token',
      ),
      user_properties:
        (Object.getOwnPropertyDescriptor(source, 'user_properties')?.value as unknown) ?? '{}',
      meta: (Object.getOwnPropertyDescriptor(source, 'meta')?.value as unknown) ?? {
        type: 'microsoft',
      },
    };
    return parseLegacyStorageDocument({ account }).values.account as AuthenticatedAccount;
  }
}
