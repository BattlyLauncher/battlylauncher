import { isValidAccountId, type AccountCollection, type AccountSummary } from '../../shared/accounts/account';

type AccountAction = 'select' | 'remove';
type CheckCollection = (collection: AccountCollection) => void;

/** Project only the fields displayed in the support panel. Older profiles sometimes store an email as their name. */
export function supportAccounts(collection: AccountCollection) {
  return collection.accounts.map(({ uuid, name, type, selected, offline }) => ({
    id: uuid,
    name: name.includes('@') ? null : name,
    provider: type,
    selected,
    offline,
  }));
}

export class RemoteAccountChanges {
  #pending = false;

  async request(
    params: readonly unknown[],
    signal: AbortSignal,
    list: () => Promise<AccountCollection>,
    confirm: (action: AccountAction, account: AccountSummary, signal: AbortSignal) => Promise<boolean>,
    change: (action: AccountAction, id: string, check: CheckCollection) => Promise<unknown>,
  ) {
    const [action, id] = params;
    if (params.length !== 2 || (action !== 'select' && action !== 'remove') || !isValidAccountId(id)) {
      throw new Error('remote_account_invalid');
    }
    if (this.#pending) {throw new Error('remote_account_pending');}
    this.#pending = true;
    try {
      const before = await list();
      const target = before.accounts.find(account => account.uuid === id);
      if (!target) {throw new Error('remote_account_missing');}
      signal.throwIfAborted();
      if (action === 'select' && target.selected) {return { changed: false };}
      if (!await confirm(action, target, signal)) {throw new Error('remote_account_declined');}
      signal.throwIfAborted();
      await change(action, id, collection => {
        signal.throwIfAborted();
        const account = collection.accounts.find(item => item.uuid === id);
        if (collection.selectedAccountUuid !== before.selectedAccountUuid ||
            !account || account.type !== target.type || account.name !== target.name) {
          throw new Error('remote_account_changed');
        }
      });
      return { changed: true, sessionEnded: true };
    } finally {
      this.#pending = false;
    }
  }
}
