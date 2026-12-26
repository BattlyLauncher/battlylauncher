import { isAbsolute, resolve } from 'node:path';

import {
  battlyServiceAccount,
  isValidAccountId,
  normalizeAccountCollection,
  type AccountCollection,
} from '../../shared/accounts/account';
import { parseLegacyStorageDocument, type JsonValue } from '../../shared/storage/legacy-storage';
import { readBoundedRegularFile, writeFileAtomically } from '../files/atomic-file';
import { enqueueProfileWrite } from '../storage/profile-write-queue';

const maxStoreBytes = 16 * 1024 * 1024;

export class AccountStore {
  readonly #storePath: string;
  #writeQueue: Promise<void> = Promise.resolve();

  constructor(storePath: string) {
    if (!isAbsolute(storePath)) {
      throw new TypeError('Account store path must be absolute');
    }
    this.#storePath = resolve(storePath);
  }

  async #readValues(): Promise<Record<string, JsonValue>> {
    const content = await readBoundedRegularFile(this.#storePath, maxStoreBytes);
    let parsed: unknown;
    try {
      parsed = JSON.parse(content.toString('utf8')) as unknown;
    } catch {
      throw new TypeError('Account store is not valid JSON');
    }
    return { ...parseLegacyStorageDocument(parsed).values };
  }

  async list(): Promise<AccountCollection> {
    await this.#writeQueue;
    return normalizeAccountCollection(await this.#readValues());
  }

  async getInternal(uuid: string): Promise<Readonly<Record<string, JsonValue>> | null> {
    if (!isValidAccountId(uuid)) {
      throw new TypeError('Invalid account id');
    }
    await this.#writeQueue;
    const values = await this.#readValues();
    if (!Array.isArray(values.accounts)) {
      return null;
    }
    const account = values.accounts.find(
      (candidate) =>
        candidate !== null &&
        typeof candidate === 'object' &&
        !Array.isArray(candidate) &&
        candidate.uuid === uuid,
    );
    return account && typeof account === 'object' && !Array.isArray(account)
      ? { ...account }
      : null;
  }

  async selectedInternal(): Promise<Readonly<Record<string, JsonValue>> | null> {
    await this.#writeQueue;
    const values = await this.#readValues();
    const selected = normalizeAccountCollection(values).selectedAccountUuid;
    if (!selected || !Array.isArray(values.accounts)) {
      return null;
    }
    for (const candidate of values.accounts) {
      if (
        candidate !== null &&
        typeof candidate === 'object' &&
        !Array.isArray(candidate) &&
        candidate.uuid === selected
      ) {
        return { ...candidate };
      }
    }
    return null;
  }

  async selectedBattlyInternal(): Promise<Readonly<Record<string, JsonValue>> | null> {
    return (await this.serviceContext()).battly;
  }

  async serviceContext(): Promise<{
    readonly collection: AccountCollection;
    readonly battly: Readonly<Record<string, JsonValue>> | null;
  }> {
    await this.#writeQueue;
    const values = await this.#readValues();
    const collection = normalizeAccountCollection(values);
    const identity = battlyServiceAccount(collection.accounts);
    const account =
      identity &&
      Array.isArray(values.accounts) &&
      values.accounts.find((candidate): candidate is Record<string, JsonValue> =>
        savedBattlyAccount(candidate, identity.uuid),
      );
    return { collection, battly: account ? { ...account } : null };
  }

  linkBattly(microsoftUuid: string, battlyUuid: string | null): Promise<AccountCollection> {
    return this.#mutate(microsoftUuid, (values, collection) => {
      if (
        !collection.accounts.some(
          (account) => account.uuid === microsoftUuid && account.type === 'microsoft',
        )
      ) {
        throw new Error('Selecciona una cuenta de Microsoft guardada.');
      }
      const links: JsonValue[] = collection.accounts.flatMap((account) =>
        account.uuid !== microsoftUuid && account.linkedBattlyUuid
          ? [{ microsoftUuid: account.uuid, battlyUuid: account.linkedBattlyUuid }]
          : [],
      );
      if (battlyUuid !== null) {
        if (
          !isValidAccountId(battlyUuid) ||
          !Array.isArray(values.accounts) ||
          !collection.accounts.some(
            (account) => account.uuid === battlyUuid && account.type === 'battly',
          ) ||
          !values.accounts.some((candidate) => savedBattlyAccount(candidate, battlyUuid))
        ) {
          throw new Error('Inicia sesión con la cuenta de Battly antes de vincularla.');
        }
        links.push({ microsoftUuid, battlyUuid });
      }
      values['battly-service-links'] = links;
    });
  }

  add(account: Readonly<Record<string, JsonValue>>): Promise<AccountCollection> {
    return this.#save(account, false);
  }

  saveAuthenticated(account: Readonly<Record<string, JsonValue>>): Promise<AccountCollection> {
    return this.#save(account, true);
  }

  // A background refresh must never add a removed account, replace a newer login
  // or switch back to an account the player has just deselected.
  updateMicrosoftSession(
    previous: Readonly<Record<string, JsonValue>>,
    next: Readonly<Record<string, JsonValue>>,
  ): Promise<AccountCollection> {
    return this.#enqueue((values) => {
      if (
        previous.type !== 'microsoft' ||
        next.type !== 'microsoft' ||
        !isValidAccountId(previous.uuid) ||
        previous.uuid !== next.uuid ||
        !Array.isArray(values.accounts) ||
        !normalizeAccountCollection({ accounts: [next] }).accounts.length
      ) {
        throw new TypeError('No se pudo iniciar sesión');
      }
      const current = values.accounts.find(
        (entry): entry is Record<string, JsonValue> =>
          entry !== null &&
          typeof entry === 'object' &&
          !Array.isArray(entry) &&
          entry.uuid === previous.uuid,
      );
      if (
        !current ||
        current.type !== 'microsoft' ||
        current.refresh_token !== previous.refresh_token ||
        current.access_token !== previous.access_token
      ) {
        throw new Error('La cuenta de lanzamiento ha cambiado');
      }
      Object.assign(current, next);
    });
  }

  #save(
    account: Readonly<Record<string, JsonValue>>,
    refreshExisting: boolean,
  ): Promise<AccountCollection> {
    return this.#enqueue((values) => {
      const projected = normalizeAccountCollection({ accounts: [account] });
      const validated = projected.accounts[0];
      if (!validated) {
        throw new TypeError('Authentication provider returned an invalid account');
      }
      const sourceAccounts = values.accounts;
      if (sourceAccounts !== undefined && !Array.isArray(sourceAccounts)) {
        throw new TypeError('Account store has no valid account list');
      }
      const existing = normalizeAccountCollection(values).accounts.find(
        (candidate) => candidate.uuid === validated.uuid,
      );
      if (existing) {
        if (!refreshExisting) {
          throw new TypeError('Account already exists');
        }
        if (existing.type !== validated.type || validated.type === 'unknown') {
          throw new TypeError('Authenticated account conflicts with an existing account type');
        }
        // Replace credentials only after the provider authenticated this identity.
        // Do not merge stale tokens or overwrite another account with the same name.
        values.accounts = (sourceAccounts ?? []).map((candidate) =>
          candidate !== null &&
          typeof candidate === 'object' &&
          !Array.isArray(candidate) &&
          candidate.uuid === validated.uuid
            ? { ...account }
            : candidate,
        );
      } else {
        values.accounts = [...(sourceAccounts ?? []), { ...account }];
      }
      values['selected-account'] = validated.uuid;
    });
  }

  select(
    uuid: string,
    check?: (collection: AccountCollection) => void,
  ): Promise<AccountCollection> {
    return this.#mutate(uuid, (values, accounts) => {
      check?.(accounts);
      if (!accounts.accounts.some((account) => account.uuid === uuid)) {
        throw new TypeError('Account not found');
      }
      values['selected-account'] = uuid;
    });
  }

  remove(
    uuid: string,
    check?: (collection: AccountCollection) => void,
  ): Promise<AccountCollection> {
    return this.#mutate(uuid, (values, accounts) => {
      check?.(accounts);
      if (!accounts.accounts.some((account) => account.uuid === uuid)) {
        throw new TypeError('Account not found');
      }
      const sourceAccounts = values.accounts;
      if (!Array.isArray(sourceAccounts)) {
        throw new TypeError('Account store has no account list');
      }
      values.accounts = sourceAccounts.filter(
        (candidate) =>
          candidate === null ||
          typeof candidate !== 'object' ||
          Array.isArray(candidate) ||
          candidate.uuid !== uuid,
      );
      if (accounts.selectedAccountUuid === uuid) {
        delete values['selected-account'];
      }
      if (Array.isArray(values['battly-service-links'])) {
        values['battly-service-links'] = accounts.accounts.flatMap((account) =>
          account.uuid !== uuid && account.linkedBattlyUuid && account.linkedBattlyUuid !== uuid
            ? [{ microsoftUuid: account.uuid, battlyUuid: account.linkedBattlyUuid }]
            : [],
        );
      }
    });
  }

  removeAll(): Promise<AccountCollection> {
    return this.#enqueue((values) => {
      values.accounts = [];
      delete values['selected-account'];
      delete values['battly-service-links'];
    });
  }

  #mutate(
    uuid: string,
    mutation: (values: Record<string, JsonValue>, accounts: AccountCollection) => void,
  ): Promise<AccountCollection> {
    if (!isValidAccountId(uuid)) {
      return Promise.reject(new TypeError('Invalid account id'));
    }
    return this.#enqueue((values) => {
      mutation(values, normalizeAccountCollection(values));
    });
  }

  #enqueue(
    mutation: (values: Record<string, JsonValue>) => void | Promise<void>,
  ): Promise<AccountCollection> {
    let result: AccountCollection | undefined;
    const operation = this.#writeQueue.then(() =>
      enqueueProfileWrite(this.#storePath, async () => {
        const values = await this.#readValues();
        await mutation(values);
        await writeFileAtomically(this.#storePath, `${JSON.stringify(values, null, 2)}\n`);
        result = normalizeAccountCollection(values);
      }),
    );
    this.#writeQueue = operation.catch(() => undefined);
    return operation.then(() => {
      if (!result) {
        throw new Error('Account mutation did not complete');
      }
      return result;
    });
  }
}

function savedBattlyAccount(value: JsonValue, uuid: string): value is Record<string, JsonValue> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.uuid === uuid &&
    value.type === 'battly' &&
    typeof value.token === 'string' &&
    value.token.length > 0 &&
    value.token.length <= 8192
  );
}
