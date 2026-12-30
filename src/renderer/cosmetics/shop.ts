import type { AccountSummary } from '../../shared/accounts/account';
import type {
  CosmeticCatalog,
  CosmeticItem,
  CosmeticLibrary,
  CosmeticPack,
  CosmeticSlot,
} from '../../shared/skins/cosmetics';
import { uiLocale } from '../i18n/locale';
import { cosmeticCopy, cosmeticLanguage, type CosmeticCopy } from './locales/copy';
import { petPanel } from './pets';
import { petCopy } from './locales/pets';
import { cosmeticName } from './locales/names';
import { button, coin, el, icon, itemArt, pressed, slots, symbols, thumbnail } from './parts';
import { CosmeticViewer } from './voxel';
import './shop.css';
import { emotePanel } from './emotes';
import { emoteCopy } from './locales/emotes';
import { walletCopy } from './locales/wallet';
import { coinHistory } from './history';
import { cosmeticFavorites } from './favorites';

type Page = 'shop' | 'inventory' | 'wallet' | 'history' | 'emotes' | 'pets';
const featured = [
  'aurora',
  'cat',
  'jetpack',
  'hearts',
  'wizard',
  'dragon',
  'headphones',
  'stars',
  'cap',
  'angel',
  'samurai',
  'blade',
  'bee',
  'sprout',
  'visor',
  'orbit',
];
const failures: Record<string, keyof CosmeticCopy> = {
  ACCOUNT_REQUIRED: 'account',
  ACCOUNT_CHANGED: 'changed',
  PRICE_CHANGED: 'price',
  INVALID_PACK: 'price',
  INVALID_ITEM: 'invalid',
  INVALID_OUTFIT: 'invalid',
  NOT_OWNED: 'invalid',
  CHECKOUT_DISABLED: 'disabled',
  CHECKOUT_EXPIRED: 'unavailable',
  CHECKOUT_UNAVAILABLE: 'unavailable',
  RATE_LIMITED: 'rate',
  RATE_LIMIT: 'rate',
};

function normalize(text: string, locale: string) {
  return text.toLocaleLowerCase(locale).normalize('NFD').replace(/\p{M}/gu, '').trim();
}

export function openShop(account?: AccountSummary): HTMLDialogElement {
  const api = window.battly.cosmetics;
  const locale = cosmeticLanguage(document.documentElement.lang || uiLocale());
  const t = cosmeticCopy(locale);
  const w = walletCopy(locale);
  const favorites = account?.uuid ? cosmeticFavorites(account.uuid) : undefined;
  const number = new Intl.NumberFormat(locale);
  const euros = new Intl.NumberFormat(locale, { style: 'currency', currency: 'EUR' });
  const title = (item: CosmeticItem) => cosmeticName(item.id, item.name, locale);
  const dialog = el('dialog', 'cos-shop');
  dialog.translate = false;
  dialog.dir = locale === 'ar' ? 'rtl' : 'ltr';
  dialog.setAttribute('aria-label', t.title);
  dialog.addEventListener('keydown', (e) => e.stopPropagation());
  let catalog: CosmeticCatalog | undefined;
  let library: CosmeticLibrary | undefined;
  let viewer: CosmeticViewer | undefined;
  let page: Page = 'shop';
  let walletBack: Page = 'shop';
  let filter: CosmeticSlot | 'all' = 'all';
  let favoritesOnly = false;
  let selected: CosmeticItem | undefined;
  let tint = -1;
  let busy = false;
  let spinning = false;
  let pendingCheckout = false;
  let deferredReturn = false;
  let needsRefresh = false;
  let messageTimer: number | undefined;
  const byId = (id?: string) => catalog?.items.find((i) => i.id === id);
  const owned = (item: CosmeticItem) => !!library?.owned.includes(item.id);
  const worn = (item: CosmeticItem) => library?.equipped[item.slot]?.id === item.id;
  const shortfall = (item: CosmeticItem) =>
    t.missing.replace('{n}', number.format(item.price - (library?.coins ?? 0)));
  const header = el('div', 'cos-header');
  const heading = el('div', 'cos-heading');
  heading.append(icon('shirt'), el('strong', '', t.title));
  const tabs = el('div', 'cos-tabs');
  const shop = button('', t.shop, () => switchPage('shop'), 'store');
  const inventory = button('', t.inventory, () => switchPage('inventory'), 'box-open');
  const emoteTab = button(
    'em-tab',
    emoteCopy(locale).title,
    () => switchPage('emotes'),
    'person-running',
  );
  const petTab = button('pet-tab', petCopy(locale).title, () => switchPage('pets'), 'paw');
  tabs.append(shop, emoteTab, petTab, inventory);
  const wallet = button('cos-wallet', t.wallet, () => switchPage('wallet'));
  wallet.title = t.getCoins;
  const history = button(
    'cos-activity',
    w.history + ' · ' + t.wallet,
    () => switchPage('history'),
    'clock-rotate-left',
    true,
  );
  history.hidden = true;
  const refresh = button(
    'cos-square cos-refresh',
    t.refresh,
    () => {
      if (page === 'pets') {
        void pets.refresh();
      } else if (page === 'emotes') {
        void emotes.refresh();
      } else {
        void reload(true);
      }
    },
    'arrows-rotate',
    true,
  );
  const close = button('cos-square', t.close, () => dialog.close(), 'xmark', true);
  header.append(heading, tabs, wallet, history, refresh, close);

  const main = el('div', 'cos-main');
  const browse = el('div', 'cos-browse');
  const tools = el('div', 'cos-tools');
  const searchLabel = el('label', 'cos-search');
  const search = el('input', '');
  search.type = 'search';
  search.maxLength = 100;
  search.placeholder = t.search;
  search.setAttribute('aria-label', t.search);
  searchLabel.append(icon('magnifying-glass'), search);
  const sort = el('select', 'cos-sort');
  sort.setAttribute('aria-label', t.sort);
  for (const id of ['featured', 'low', 'high', 'name'] as const) {
    sort.add(new Option(t[id], id));
  }
  const count = el('span', 'cos-count');
  count.setAttribute('aria-live', 'polite');
  const saved = button(
    'cos-saved',
    w.favorites,
    () => {
      favoritesOnly = !favoritesOnly;
      renderGrid(true);
    },
    'heart',
  );
  saved.hidden = !favorites;
  saved.title = w.favorites;
  saved.setAttribute('aria-label', w.favorites);
  tools.append(searchLabel, sort, saved, count);
  const filters = el('div', 'cos-filters');
  for (const key of ['all', ...slots] as const) {
    const node = button(
      '',
      t[key],
      () => {
        filter = key;
        renderGrid(true);
      },
      symbols[key],
    );
    node.dataset.slot = key;
    filters.append(node);
  }
  search.addEventListener('input', () => renderGrid(true));
  sort.addEventListener('change', () => renderGrid(true));
  const grid = el('div', 'cos-grid');
  browse.append(tools, filters, grid);

  const fitting = el('div', 'cos-fitting');
  const stage = el('div', 'cos-stage');
  const model = el('canvas', 'cos-avatar');
  model.setAttribute('aria-label', t.preview);
  const identity = el('div', 'cos-identity');
  identity.append(icon('user'), el('span', '', account?.name ?? t.preview));
  const skinState = el('span', 'cos-skin-info');
  function skinNotice(message: string) {
    skinState.textContent = message;
    skinState.title = message;
  }
  const controls = el('div', 'cos-rotation');
  const spin = button(
    '',
    t.spin,
    () => {
      spinning = !spinning;
      viewer?.setSpinning(spinning);
      pressed(spin, spinning);
    },
    'arrows-rotate',
    true,
  );
  const zoomOut = button('cos-square', t.reset, () => select(undefined), 'rotate-left', true);
  controls.append(
    button('', t.left, () => viewer?.rotate(-Math.PI / 4), 'chevron-left', true),
    spin,
    button('', t.right, () => viewer?.rotate(Math.PI / 4), 'chevron-right', true),
  );
  stage.append(el('div', 'cos-dais'), model, identity, skinState, zoomOut, controls);
  const gear = el('div', 'cos-gear');
  const details = el('div', 'cos-details');
  fitting.append(stage, gear, details);
  const packs = el('div', 'cos-packs');
  packs.hidden = true;
  const banner = el('div', 'cos-banner');
  banner.setAttribute('role', 'status');
  banner.hidden = true;
  const confirmation = el('dialog', 'cos-shop cos-confirm');
  confirmation.translate = false;
  confirmation.setAttribute('aria-label', t.confirm);
  main.append(fitting, browse, packs);
  dialog.append(header, banner, main, confirmation);
  document.body.append(dialog);
  const panelOptions = {
    locale,
    signedIn: !!account,
    dialog,
    fitting,
    stage,
    main,
    viewer: () => viewer,
    balance: (coins: number) => {
      if (library) {
        library = { ...library, coins };
      }
      updateWallet(coins);
    },
    wallet: () => switchPage('wallet'),
    lock,
  };
  const emotes = emotePanel(panelOptions);
  const pets = petPanel({ ...panelOptions, confirmation });

  function tell(message = '', retry = false, autoHide = false): void {
    window.clearTimeout(messageTimer);
    messageTimer = undefined;
    banner.hidden = !message;
    banner.classList.toggle('is-error', retry);
    banner.replaceChildren(el('span', '', message));
    if (retry) {
      banner.append(button('', t.retry, () => void reload(true), 'arrows-rotate'));
    }
    if (message && autoHide) {
      messageTimer = window.setTimeout(() => tell(), 4000);
    }
  }

  function switchPage(next: Page) {
    if (busy || page === next) {
      return;
    }
    if (page === 'history' && library) {
      void leaveHistory(next);
      return;
    }
    showPage(next);
  }

  async function leaveHistory(next: Page) {
    // Gifts and offsetting transactions can change ownership without a net balance change.
    // Detach the list before refreshing so a pending page cannot overwrite the new balance.
    packs.replaceChildren(el('div', 'cos-empty', t.loading));
    lock(true);
    const previous = library;
    try {
      const current = await api.library();
      if (!dialog.open) {
        return;
      }
      library = current;
      syncSelection(previous);
    } catch (error) {
      if (!dialog.open) {
        return;
      }
      if (/ACCOUNT_(REQUIRED|CHANGED)/.test(String(error))) {
        dialog.close();
        return;
      }
      library = undefined;
      needsRefresh = true;
      report(error);
    } finally {
      if (dialog.open) {
        lock(false);
        showPage(next);
      }
    }
  }

  function showPage(next: Page) {
    const fromWallet = page === 'wallet' || page === 'history';
    const toWallet = next === 'wallet' || next === 'history';
    if (toWallet && !fromWallet) {
      walletBack = page;
    }
    if (fromWallet) {
      packs.replaceChildren();
      packs.scrollTop = 0;
    }
    if (page === 'emotes' || page === 'pets') {
      emotes.close();
      pets.close();
      fitting.dataset.zoom = selected?.slot ?? 'full';
      viewer?.focus(selected?.slot ?? null);
    }
    if (messageTimer && !banner.hidden && !needsRefresh && !pendingCheckout && library) {
      tell();
    }
    if (!toWallet && (!fromWallet || next !== walletBack)) {
      search.value = '';
      filter = 'all';
      favoritesOnly = false;
      grid.scrollTop = 0;
    }
    if (next === 'inventory' && selected && !owned(selected)) {
      select(undefined);
    }
    page = next;
    render();
  }

  function updateWallet(coins?: number) {
    const balance = coins === undefined ? '—' : number.format(coins);
    wallet.replaceChildren(coin(balance), icon('plus'));
    wallet.setAttribute('aria-label', t.wallet + ' · ' + balance + ' · ' + t.getCoins);
  }
  function render() {
    pressed(shop, page === 'shop');
    pressed(inventory, page === 'inventory');
    pressed(wallet, page === 'wallet');
    pressed(history, page === 'history');
    history.hidden = !account || !catalog?.historyEnabled;
    history.disabled = busy || !library;
    pressed(emoteTab, page === 'emotes');
    pressed(petTab, page === 'pets');
    updateWallet(library?.coins);
    packs.hidden = page !== 'wallet' && page !== 'history';
    fitting.hidden = !packs.hidden;
    const special = page === 'emotes' || page === 'pets';
    browse.hidden = !packs.hidden || special;
    gear.hidden = details.hidden = zoomOut.hidden = special;
    if (special) {
      fitting.dataset.zoom = page === 'pets' ? 'pet' : 'emote';
      viewer?.focus(null);
      viewer?.wear(catalog?.items ?? [], library?.equipped ?? {});
      if (page === 'pets') {
        pets.open();
      } else {
        emotes.open();
      }
      return;
    }
    if (!packs.hidden) {
      renderPacks();
    } else {
      renderGrid();
      renderPreview();
    }
  }

  const thumbs = new Map<string, HTMLImageElement>();
  // Rasterize the visible rows and the next one, sharing the cache across searches.
  const visible = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting || !dialog.open || !grid.contains(target)) {
          continue;
        }
        visible.unobserve(target);
        const item = byId(target.parentElement?.dataset.item);
        if (item) {
          const image = thumbnail(item);
          thumbs.set(item.id, image);
          target.replaceChildren(image);
        }
      }
    },
    { root: grid, rootMargin: '190px 0px' },
  );
  function renderGrid(reset = false) {
    visible.disconnect();
    pressed(saved, favoritesOnly);
    for (const child of filters.querySelectorAll('button')) {
      pressed(child, child.dataset.slot === filter);
    }
    const query = normalize(search.value, locale);
    const included = (item: CosmeticItem) => page === 'shop' || owned(item);
    const pool = catalog?.items.filter(included) ?? [];
    const items = pool.filter(
      (i) =>
        (!favoritesOnly || favorites?.has(i.id)) &&
        (filter === 'all' || i.slot === filter) &&
        normalize([title(i), i.name, i.id, t[i.slot], t[i.rarity]].join(' '), locale).includes(
          query,
        ),
    );
    const rank = (i: CosmeticItem) => {
      const n = featured.indexOf(i.id);
      return n < 0 ? featured.length : n;
    };
    items.sort((a, b) => {
      if (sort.value === 'low') {
        return a.price - b.price;
      }
      if (sort.value === 'high') {
        return b.price - a.price;
      }
      if (sort.value === 'name') {
        return title(a).localeCompare(title(b), locale);
      }
      return (page === 'inventory' ? Number(worn(b)) - Number(worn(a)) : 0) || rank(a) - rank(b);
    });
    count.textContent = number.format(items.length) + ' / ' + number.format(pool.length);
    const nodes = document.createDocumentFragment();
    for (const item of items) {
      const card = button('cos-card', title(item), () => select(item));
      card.dataset.item = item.id;
      card.dataset.tier = item.rarity;
      const label = card.firstElementChild!;
      label.className = 'cos-card-name';
      label.setAttribute('title', title(item));
      const art = el('span', 'cos-art');
      const badge = el('span', 'cos-tier', t[item.rarity]);
      const image = thumbs.get(item.id);
      if (image) {
        art.append(image);
      } else {
        visible.observe(art);
      }
      const price = el('span', 'cos-price');
      if (owned(item)) {
        price.classList.toggle('is-worn', worn(item));
        price.append(icon(worn(item) ? 'circle-check' : 'box-open'), worn(item) ? t.worn : t.owned);
      } else {
        price.append(item.price ? coin(number.format(item.price)) : t.free);
      }
      card.prepend(art);
      card.append(price, badge);
      pressed(card, selected?.id === item.id);
      if (favorites) {
        const tile = el('div', 'cos-tile');
        const heart = button(
          'cos-heart',
          '',
          () => {
            if (!favorites.toggle(item.id)) {
              tell(w.saveError, false, true);
              return;
            }
            if (!favoritesOnly) {
              syncHeart();
              return;
            }
            const adjacent = tile.nextElementSibling ?? tile.previousElementSibling;
            const next = adjacent?.querySelector<HTMLElement>('.cos-heart')?.dataset.favorite;
            renderGrid();
            (next ? grid.querySelector<HTMLElement>(`[data-favorite="${next}"]`) : saved)?.focus();
          },
          'heart',
          true,
        );
        heart.dataset.favorite = item.id;
        const syncHeart = () => {
          const active = favorites.has(item.id);
          pressed(heart, active);
          heart.title = (active ? w.remove : w.add) + ' · ' + title(item);
          heart.setAttribute('aria-label', heart.title);
          heart.firstElementChild!.classList.toggle('fa-regular', !active);
          heart.firstElementChild!.classList.toggle('fa-solid', active);
        };
        syncHeart();
        tile.append(card, heart);
        nodes.append(tile);
      } else {
        nodes.append(card);
      }
    }
    if (!items.length) {
      const empty = el('div', 'cos-empty');
      const emptySaved = favoritesOnly && !pool.some((item) => favorites?.has(item.id));
      const canClear = favoritesOnly || !!search.value || filter !== 'all';
      empty.append(
        icon(!catalog ? 'cloud' : emptySaved ? 'heart' : 'box-open'),
        el('span', '', !catalog ? (busy ? t.loading : t.error) : emptySaved ? w.none : t.noMatches),
      );
      if (canClear) {
        empty.append(
          button('', t.clear, () => {
            search.value = '';
            filter = 'all';
            favoritesOnly = false;
            renderGrid(true);
            search.focus();
          }),
        );
      } else if (page === 'inventory') {
        empty.append(button('', t.backToShop, () => switchPage('shop')));
      }
      nodes.append(empty);
    }
    grid.replaceChildren(nodes);
    if (reset) {
      grid.scrollTop = 0;
    }
  }

  function select(item?: CosmeticItem) {
    selected = item;
    tint = item && worn(item) ? library!.equipped[item.slot]!.color : -1;
    for (const card of grid.querySelectorAll('button[data-item]')) {
      pressed(card as HTMLElement, card.getAttribute('data-item') === item?.id);
    }
    fitting.dataset.zoom = item?.slot ?? 'full';
    viewer?.focus(item?.slot ?? null);
    renderPreview();
  }

  function preview() {
    if (!viewer) {
      stage.querySelector('.cos-fallback')?.remove();
      if (selected) {
        const art = thumbnail(selected, tint);
        art.classList.add('cos-fallback');
        stage.prepend(art);
      }
      return;
    }
    const outfit = { ...library?.equipped };
    if (selected) {
      outfit[selected.slot] = { id: selected.id, color: tint };
    }
    viewer?.wear(catalog?.items ?? [], outfit);
  }

  function renderPreview() {
    gear.replaceChildren();
    for (const slot of slots) {
      const current = library?.equipped[slot];
      const item = byId(current?.id);
      const slotButton = button(
        '',
        item ? t[slot] + ' · ' + title(item) : t[slot],
        () => {
          if (item) {
            select(item);
          } else {
            filter = slot;
            search.value = '';
            favoritesOnly = false;
            page = 'shop';
            render();
            grid.scrollTop = 0;
          }
        },
        symbols[slot],
        true,
      );
      if (item) {
        slotButton.replaceChildren(thumbnail(item, current?.color));
      }
      slotButton.dataset.gear = slot;
      pressed(slotButton, selected?.slot === slot);
      gear.append(slotButton);
    }
    details.replaceChildren();
    if (!selected) {
      preview();
      details.append(
        el('strong', '', t.preview),
        el(
          'span',
          'cos-muted',
          t.worn + ' · ' + Object.keys(library?.equipped ?? {}).length + ' / ' + slots.length,
        ),
      );
      return;
    }
    const item = selected;
    details.dataset.tier = item.rarity;
    const info = el('div', 'cos-info');
    info.append(
      el('strong', '', title(item)),
      el('span', 'cos-rarity', t[item.slot] + ' · ' + t[item.rarity]),
    );
    details.append(info);
    const mine = owned(item);
    const lacksFunds = library && !mine && item.price > library.coins;
    const action = button('cos-primary', '', () => {
      if (!library || needsRefresh) {
        void reload(true);
      } else if (lacksFunds) {
        switchPage('wallet');
      } else if (!mine) {
        confirmPurchase(item);
      } else {
        const equipped = { ...library.equipped };
        if (worn(item) && equipped[item.slot]?.color === tint) {
          delete equipped[item.slot];
        } else {
          equipped[item.slot] = { id: item.id, color: tint };
        }
        void change(() => api.equip(equipped), false);
      }
    });
    function updateAction() {
      action.disabled = busy || !account;
      if (!library || needsRefresh) {
        action.replaceChildren(icon('arrows-rotate'), busy ? t.loading : t.refresh);
      } else if (lacksFunds) {
        action.replaceChildren(icon('plus'), t.getCoins);
      } else if (!mine) {
        action.replaceChildren(icon('bag-shopping'), t.buy, coin(number.format(item.price)));
      } else {
        const removing = worn(item) && library.equipped[item.slot]?.color === tint;
        action.classList.toggle('is-remove', removing);
        action.replaceChildren(
          icon(removing ? 'minus' : 'check'),
          removing ? t.remove : worn(item) ? t.save : t.equip,
        );
      }
    }
    if (item.boxes.some((box) => box[8])) {
      const palette = el('div', 'cos-palette');
      palette.setAttribute('role', 'group');
      palette.setAttribute('aria-label', t.color);
      const input = el('input', 'cos-custom');
      input.type = 'color';
      input.title = t.custom;
      input.setAttribute('aria-label', t.custom);
      const colors = [-1, 0x68ccff, 0xa48aff, 0xff6694, 0xffad39, 0x69e5ae, 0xf5f8ff];
      function colorize(value: number) {
        tint = value;
        preview();
        for (const node of palette.querySelectorAll('button')) {
          pressed(node, Number(node.dataset.color) === tint);
        }
        input.value =
          '#' +
          (value < 0 ? item.boxes.find((box) => box[8])![7] : value).toString(16).padStart(6, '0');
        input.classList.toggle('is-custom', !colors.includes(value));
        updateAction();
      }
      for (const value of colors) {
        const hex = '#' + value.toString(16).padStart(6, '0');
        const swatch = button(
          '',
          value < 0 ? t.original : t.color + ' ' + hex,
          () => colorize(value),
          value < 0 ? 'rotate-left' : undefined,
          true,
        );
        swatch.dataset.color = String(value);
        if (value >= 0) {
          swatch.style.setProperty('--swatch', hex);
        }
        palette.append(swatch);
      }
      input.addEventListener('input', () => colorize(parseInt(input.value.slice(1), 16)));
      palette.append(input);
      colorize(tint);
      details.append(palette);
    } else {
      preview();
    }
    updateAction();
    if (lacksFunds) {
      details.append(el('span', 'cos-shortfall', shortfall(item)));
    }
    details.append(action);
  }

  function confirmPurchase(item: CosmeticItem) {
    if (!library || busy || confirmation.open) {
      return;
    }
    const row = (label: string, value: number) => {
      const line = el('div', 'cos-line');
      line.append(el('span', '', label), coin(number.format(value)));
      return line;
    };
    const actions = el('div', 'cos-actions');
    const cancel = button('', t.cancel, () => confirmation.close());
    const pay = button('cos-primary', t.buy, () => {
      confirmation.close();
      void change(() => api.purchase(item.id, item.price), true);
    });
    pay.append(coin(number.format(item.price)));
    actions.append(cancel, pay);
    confirmation.replaceChildren(
      el('strong', '', t.confirm),
      itemArt(item, tint),
      el('b', '', title(item)),
      row(t.balance, library.coins),
      row(t.remaining, library.coins - item.price),
      actions,
    );
    confirmation.showModal();
    cancel.focus();
  }

  async function change(operation: () => Promise<CosmeticLibrary>, purchase: boolean) {
    if (busy || !library) {
      return;
    }
    lock(true);
    tell();
    try {
      library = await operation();
      if (!dialog.open) {
        return;
      }
      if (!purchase && selected && !worn(selected)) {
        select(undefined);
      }
      tell(purchase ? t.bought : t.saved, false, true);
    } catch (error) {
      if (!dialog.open) {
        return;
      }
      report(error, true);
    } finally {
      if (dialog.open) {
        lock(false);
        render();
      }
    }
  }

  function report(error: unknown, uncertain = false) {
    const message = error instanceof Error ? error.message : String(error);
    const code = Object.keys(failures).find((key) => message.includes(key));
    if (uncertain || code === 'ACCOUNT_CHANGED' || code === 'PRICE_CHANGED') {
      needsRefresh = true;
    }
    if (code === 'ACCOUNT_CHANGED' || code === 'ACCOUNT_REQUIRED') {
      library = undefined;
    }
    if (message.includes('INSUFFICIENT_COINS')) {
      needsRefresh = true;
      tell(t.lowFunds, true);
    } else {
      tell(
        code ? t[failures[code]] : uncertain ? t.uncertain : t.error,
        !!account && code !== 'ACCOUNT_CHANGED' && code !== 'ACCOUNT_REQUIRED',
      );
    }
  }

  function lock(value: boolean) {
    busy = value;
    dialog.setAttribute('aria-busy', String(value));
    refresh.disabled = value;
    history.disabled = value || !library;
    main.inert = value;
    for (const node of [shop, inventory, wallet, emoteTab, petTab]) {
      node.disabled = value;
    }
    if (!value && deferredReturn) {
      deferredReturn = false;
      queueMicrotask(onReturn);
    }
  }

  async function reload(announce = false) {
    if (busy || !dialog.open || confirmation.open) {
      return;
    }
    pendingCheckout = false;
    if (page === 'history') {
      packs.replaceChildren();
    }
    lock(true);
    tell();
    const previous = library;
    if (!catalog) {
      render();
    }
    try {
      const [products, personal] = await Promise.allSettled([
        api.catalog(),
        account ? api.library() : Promise.resolve(undefined),
      ]);
      if (!dialog.open) {
        return;
      }
      if (products.status === 'fulfilled') {
        catalog = products.value;
        if (page === 'history' && !catalog.historyEnabled) {
          page = 'wallet';
        }
        thumbs.clear();
      }
      library = personal.status === 'fulfilled' ? personal.value : undefined;
      needsRefresh = products.status === 'rejected' || personal.status === 'rejected';
      if (products.status === 'rejected') {
        report(products.reason);
      } else if (personal.status === 'rejected') {
        report(personal.reason);
      } else if (!account) {
        tell(t.account);
      } else if (announce) {
        tell(t.updated, false, true);
      }
      syncSelection(previous);
    } finally {
      if (dialog.open) {
        lock(false);
        render();
      }
    }
  }

  function syncSelection(previous?: CosmeticLibrary) {
    if (selected) {
      selected = byId(selected.id);
      if (selected) {
        const old = previous?.equipped[selected.slot];
        const current = library?.equipped[selected.slot];
        if (old?.id !== current?.id || old?.color !== current?.color) {
          tint = current?.id === selected.id ? current.color : -1;
        }
      }
    } else if (!previous && catalog) {
      selected = byId('aurora') ?? catalog.items[0];
      viewer?.focus(selected?.slot ?? null);
      if (selected && worn(selected)) {
        tint = library!.equipped[selected.slot]!.color;
      }
    }
  }

  function renderPacks() {
    const back = button(
      '',
      walletBack === 'pets'
        ? petCopy(locale).title
        : walletBack === 'emotes'
          ? emoteCopy(locale).title
          : walletBack === 'inventory'
            ? t.inventory
            : t.backToShop,
      () => switchPage(walletBack),
      'arrow-left',
    );
    const heading = el('div', 'cos-pack-title');
    const activity = page === 'history';
    heading.append(back, el('strong', '', activity ? w.history + ' · ' + t.wallet : t.wallet));
    packs.classList.toggle('is-history', activity);
    if (activity) {
      heading.append(button('', t.getCoins, () => switchPage('wallet'), 'plus'));
      packs.replaceChildren(heading);
      if (library) {
        packs.append(
          coinHistory({
            dialog,
            locale,
            catalog,
            onBalance(coins) {
              if (library) {
                library = { ...library, coins };
                updateWallet(coins);
              }
            },
          }),
        );
      }
      return;
    }
    if (library && catalog?.historyEnabled) {
      heading.append(button('', w.history, () => switchPage('history'), 'clock-rotate-left'));
    }
    const list = el('div', 'cos-pack-list');
    for (const [index, pack] of (catalog?.packs ?? []).entries()) {
      const tile = el('div', 'cos-pack');
      tile.dataset.pack = pack.id;
      const stack = el('div', 'cos-stack');
      stack.setAttribute('aria-hidden', 'true');
      for (let n = 0; n <= index; n++) {
        stack.append(el('span', 'cos-coin'));
      }
      const extras = el('div', 'cos-bonuses');
      if (pack.bonus.length) {
        extras.append(el('b', '', t.bonus));
      }
      for (const id of pack.bonus) {
        const item = byId(id);
        if (!item) {
          continue;
        }
        const bonus = el('div', '');
        bonus.append(thumbnail(item), el('span', '', title(item)));
        if (owned(item)) {
          const badge = icon('circle-check');
          badge.title = t.owned;
          bonus.append(badge);
        }
        extras.append(bonus);
      }
      const buy = button(
        'cos-primary',
        euros.format(pack.priceCents / 100),
        () => void checkout(pack),
        'arrow-up-right-from-square',
      );
      buy.title = t.stripe;
      buy.setAttribute(
        'aria-label',
        t.stripe + ' · ' + pack.name + ' · ' + euros.format(pack.priceCents / 100),
      );
      buy.disabled = !catalog?.checkoutEnabled || !library || needsRefresh || pendingCheckout;
      tile.append(
        el('strong', '', pack.name),
        stack,
        el('b', '', number.format(pack.coins) + ' ' + t.wallet),
        extras,
        buy,
      );
      list.append(tile);
    }
    const note = el('div', 'cos-note');
    note.append(icon('lock'), el('span', '', catalog?.checkoutEnabled ? t.currency : t.disabled));
    packs.replaceChildren(heading, list, note);
  }

  async function checkout(pack: CosmeticPack) {
    if (busy || pendingCheckout || !catalog?.checkoutEnabled || !library || needsRefresh) {
      return;
    }
    lock(true);
    tell();
    let returned = false;
    const returnDuringCheckout = () => {
      returned = true;
    };
    window.addEventListener('focus', returnDuringCheckout);
    try {
      await api.checkout(pack.id, pack.priceCents);
      if (!dialog.open) {
        return;
      }
      pendingCheckout = true;
      tell(t.pending);
    } catch (error) {
      if (dialog.open) {
        report(error);
      }
    } finally {
      window.removeEventListener('focus', returnDuringCheckout);
      if (dialog.open) {
        lock(false);
        renderPacks();
        // An external browser can hand focus back before openExternal resolves.
        if (returned) {
          onReturn();
        }
      }
    }
  }

  function onReturn() {
    if (!pendingCheckout || !dialog.open) {
      return;
    }
    if (busy) {
      deferredReturn = true;
      return;
    }
    pendingCheckout = false;
    void reload(true).then(() => {
      if (page === 'emotes' && dialog.open) {
        emotes.refresh();
      }
      if (page === 'pets' && dialog.open) {
        void pets.refresh();
      }
    });
  }

  async function loadAvatar() {
    try {
      if (!account || !viewer) {
        return;
      }
      const snapshot = await window.battly.getSkins();
      if (!dialog.open) {
        return;
      }
      const current = snapshot.skins.find((item) => item.id === snapshot.currentSkinId);
      await viewer.loadSkin(
        current?.url || snapshot.currentSkinUrl || window.battly.skinImageUrl(account.name),
        current?.model ?? 'default',
      );
      if (dialog.open) {
        skinNotice('');
      }
    } catch {
      if (dialog.open) {
        skinNotice(t.fallback);
      }
    }
  }

  dialog.addEventListener(
    'close',
    () => {
      window.removeEventListener('focus', onReturn);
      window.clearTimeout(messageTimer);
      if (confirmation.open) {
        confirmation.close();
      }
      emotes.close();
      pets.close();
      viewer?.dispose();
      visible.disconnect();
      thumbs.clear();
      dialog.remove();
    },
    { once: true },
  );
  window.addEventListener('focus', onReturn);
  dialog.showModal();
  try {
    viewer = new CosmeticViewer(model);
    if (!account) {
      skinNotice(t.fallback);
    }
    void loadAvatar();
  } catch {
    controls.hidden = true;
    skinNotice(t.no3d);
  }
  void reload();
  return dialog;
}
