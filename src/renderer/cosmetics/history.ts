import type { CoinEntry, CosmeticCatalog } from '../../shared/skins/cosmetics';
import { emoteName } from './emote-art';
import { cosmeticCopy } from './locales/copy';
import { emoteCopy } from './locales/emotes';
import { cosmeticName } from './locales/names';
import { walletCopy } from './locales/wallet';
import { button, coin, el, icon, thumbnail } from './parts';
import { petCopy } from './locales/pets';
import { petKinds } from '../../shared/skins/cosmetics';
import { petArt } from './pets';

const symbols: Record<CoinEntry['kind'], string> = {
  cosmetic: 'shirt',
  gift: 'gift',
  pet: 'paw',
  emote: 'person-running',
  plus: 'gift',
  credit: 'circle-plus',
  debit: 'circle-minus',
  purchase: 'coins',
  refund: 'rotate-left',
};

interface Options {
  dialog: HTMLDialogElement;
  locale: string;
  catalog?: CosmeticCatalog;
  onBalance: (balance: number) => void;
}

export function coinHistory({ dialog, locale, catalog, onBalance }: Options) {
  const t = walletCopy(locale);
  const copy = cosmeticCopy(locale);
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
  const amounts = new Intl.NumberFormat(locale, { signDisplay: 'exceptZero' });
  const panel = el('section', 'cos-history');
  panel.setAttribute('aria-label', t.history + ' · ' + copy.wallet);
  const list = el('ol', 'cos-transactions');
  const status = el('div', 'cos-history-status');
  status.setAttribute('role', 'status');
  panel.append(list, status);
  let pending = false;

  function transaction({ kind, amount, at, id }: CoinEntry) {
    const row = el('li', 'cos-transaction');
    row.dataset.kind = kind;
    const art = el('span', 'cos-entry-art');
    const item =
      (kind === 'cosmetic' || kind === 'gift') && catalog?.items.find((entry) => entry.id === id);
    const pet = kind === 'pet' && petKinds.find((key) => key === id);
    let name: string | undefined;
    if (item) {
      name = cosmeticName(item.id, item.name, locale);
      art.append(thumbnail(item));
    } else if (pet) {
      name = petCopy(locale)[pet];
      art.append(petArt(pet));
    } else {
      art.append(icon(symbols[kind]));
      if (id && kind === 'emote') {
        name = emoteName({ id, name: id }, emoteCopy(locale));
      } else if (id && (kind === 'purchase' || kind === 'refund')) {
        name = catalog?.packs.find((pack) => pack.id === id)?.name ?? id;
      } else if (id && (kind === 'cosmetic' || kind === 'gift')) {
        name = cosmeticName(id, id, locale);
      }
    }
    const description = el('div', 'cos-entry-label');
    description.append(el('strong', '', name ?? t[kind]));
    if (name) {
      description.append(el('span', '', t[kind]));
    }
    const time = el('time', '', at === null ? t.undated : dates.format(at));
    if (at !== null) {
      time.dateTime = new Date(at).toISOString();
    }
    const delta = coin(amounts.format(amount));
    delta.classList.toggle('is-positive', amount > 0);
    row.append(art, description, time, delta);
    return row;
  }

  async function load(cursor?: string) {
    if (pending) {
      return;
    }
    pending = true;
    panel.setAttribute('aria-busy', 'true');
    status.replaceChildren(el('span', '', copy.loading));
    try {
      const page = await window.battly.cosmetics.history(cursor);
      if (!panel.isConnected || !dialog.open) {
        return;
      }
      onBalance(page.coins);
      const rows = page.entries.map(transaction);
      list.append(...rows);
      status.replaceChildren();
      if (!list.childElementCount) {
        status.append(icon('clock-rotate-left'), el('span', '', t.empty));
      } else if (page.nextCursor) {
        const next = page.nextCursor;
        status.append(button('', t.more, () => void load(next), 'chevron-down'));
      }
      if (cursor && rows[0]) {
        rows[0].tabIndex = -1;
        rows[0].focus({ preventScroll: true });
        rows[0].scrollIntoView({ block: 'nearest' });
      }
    } catch (error) {
      if (!panel.isConnected || !dialog.open) {
        return;
      }
      if (/ACCOUNT_(REQUIRED|CHANGED)/.test(String(error))) {
        dialog.close();
        return;
      }
      if (cursor && String(error).includes('HISTORY_CHANGED')) {
        // A new wallet version invalidates the offset. Start again without mixing pages.
        list.replaceChildren();
        queueMicrotask(() => void load());
        return;
      }
      const message = String(error).includes('RATE_LIMITED') ? copy.rate : t.unavailable;
      const retry = button('', copy.retry, () => void load(cursor), 'arrows-rotate');
      status.replaceChildren(el('span', '', message), retry);
      if (cursor) {
        retry.focus();
      }
    } finally {
      pending = false;
      panel.setAttribute('aria-busy', 'false');
    }
  }

  void load();
  return panel;
}
