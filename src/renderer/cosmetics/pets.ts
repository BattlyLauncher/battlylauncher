import {
  petColors,
  normalizePetName,
  type Pet,
  type PetCatalog,
  type PetColor,
  type PetItem,
  type PetKind,
} from '../../shared/skins/cosmetics';
import { cosmeticCopy } from './locales/copy';
import { petCopy } from './locales/pets';
import { button, coin, el, icon, pressed } from './parts';
import { petPalettes } from './pet-model';
import { drawPet, type CosmeticViewer } from './voxel';
import './pets.css';

const colors: Record<PetKind, PetColor> = {
  cat: 'mint',
  bee: 'sun',
  owl: 'frost',
  fox: 'ember',
  axolotl: 'lilac',
  dragon: 'mint',
};
const ink = (color: PetColor) => '#' + petPalettes[color].main.toString(16).padStart(6, '0');

export function petArt(kind: PetKind, color = colors[kind]) {
  const canvas = el('canvas', 'pet-art');
  canvas.width = 352;
  canvas.height = 230;
  canvas.setAttribute('aria-hidden', 'true');
  drawPet(canvas, kind, color);
  return canvas;
}

interface Options {
  locale: string;
  signedIn: boolean;
  dialog: HTMLDialogElement;
  confirmation: HTMLDialogElement;
  fitting: HTMLElement;
  stage: HTMLElement;
  main: HTMLElement;
  viewer: () => CosmeticViewer | undefined;
  balance: (coins: number) => void;
  lock: (busy: boolean) => void;
  wallet: () => void;
}

export function petPanel(options: Options) {
  const { locale, dialog, confirmation, fitting, stage, main } = options;
  const t = petCopy(locale),
    c = cosmeticCopy(locale);
  const api = window.battly.cosmetics;
  const format = new Intl.NumberFormat(locale);
  const drafts = new Map<PetKind, Pet>();
  const panel = el('section', 'pet-panel');
  panel.setAttribute('aria-label', t.title);
  const toolbar = el('div', 'pet-tools');
  const all = button('', c.all, () => filter(false), 'grip');
  const mine = button('', t.mine, () => filter(true), 'paw');
  const counter = el('span', 'pet-count');
  toolbar.append(all, mine, counter);
  const grid = el('div', 'pet-grid');
  const status = el('div', 'pet-status');
  status.setAttribute('role', 'status');
  const editor = el('div', 'pet-editor');
  panel.append(toolbar, status, grid);
  main.append(panel);
  fitting.append(editor);
  panel.hidden = editor.hidden = true;
  const name = el('input', 'pet-name');
  name.type = 'text';
  name.autocomplete = 'off';
  name.spellcheck = false;
  name.dir = 'auto';
  const tally = el('span', 'pet-tally');
  const label = el('label', 'pet-label');
  label.append(el('span', '', t.name), tally, name);
  const hint = el('span', 'pet-hint', t.invalid);
  hint.id = 'cos-pet-name-hint';
  name.setAttribute('aria-describedby', hint.id);
  const palette = el('div', 'pet-colors');
  palette.setAttribute('role', 'group');
  palette.setAttribute('aria-label', c.color);
  const colorLabel = el('span', 'pet-color-label');
  palette.append(colorLabel);
  const actions = el('div', 'pet-actions');
  const cost = el('div', 'pet-cost');
  const act = button('cos-primary pet-action', '', () => activate());
  const remove = button('pet-remove', c.remove, () => void equip(null), 'minus', true);
  actions.append(act, remove);
  editor.append(label, hint, palette, cost, actions);
  let generation = 0,
    active = false,
    writing = false,
    ownedOnly = false,
    refreshNeeded = false;
  let catalog: PetCatalog | undefined;
  let selection: PetKind | undefined;
  const valid = (id: number) => active && dialog.open && id === generation;
  const selected = () => catalog?.petCatalog.find((item) => item.kind === selection);
  const current = () => selection && drafts.get(selection);
  function draft(kind: PetKind): Pet {
    return drafts.get(kind) ?? { kind, name: t[kind], color: colors[kind] };
  }
  function note(message = '', retry = false) {
    status.hidden = !message;
    status.replaceChildren(el('span', '', message));
    status.classList.toggle('is-error', retry);
    if (retry) {
      status.append(button('', c.retry, () => void load(), 'arrows-rotate'));
    }
  }
  function filter(owned: boolean) {
    if (!catalog || writing) {
      return;
    }
    ownedOnly = owned;
    if (owned && !selected()?.owned) {
      selection = catalog.pet?.kind ?? catalog.petCatalog.find((x) => x.owned)?.kind;
    }
    render();
  }
  function preview(pet: Pet | null) {
    stage.querySelector('.cos-fallback')?.remove();
    const viewer = options.viewer();
    if (viewer) {
      viewer.setPet(pet);
    } else if (pet) {
      const fallback = petArt(pet.kind, pet.color);
      fallback.classList.add('cos-fallback');
      stage.prepend(fallback);
    }
  }
  function choose(kind: PetKind) {
    if (selection !== kind && !writing && !refreshNeeded) {
      note();
    }
    selection = kind;
    const pet = draft(kind);
    drafts.set(kind, pet);
    name.value = pet.name;
    name.placeholder = t[kind];
    for (const card of grid.querySelectorAll<HTMLButtonElement>('[data-pet]')) {
      pressed(card, card.dataset.pet === kind);
    }
    preview(pet);
    update();
  }
  function update() {
    const pet = current(),
      item = selected();
    if (!pet || !catalog || !item) {
      return;
    }
    const clean = normalizePetName(pet.name);
    name.setAttribute('aria-invalid', String(!clean));
    tally.textContent =
      format.format([...pet.name.normalize('NFC')].length) + ' / ' + format.format(16);
    hint.hidden = !!clean;
    const worn = catalog.pet?.kind === item.kind;
    const dirty = worn && (catalog.pet?.name !== clean || catalog.pet.color !== pet.color);
    for (const node of palette.querySelectorAll('button')) {
      pressed(node, node.dataset.petColor === pet.color);
    }
    colorLabel.textContent = t[pet.color];
    cost.hidden = true;
    const paused = !catalog.petShopEnabled && !item.owned;
    const short = item.price - catalog.coins;
    act.disabled = writing;
    remove.hidden = !(worn && dirty);
    act.classList.toggle('is-remove', worn && !dirty && !refreshNeeded);
    if (refreshNeeded) {
      act.replaceChildren(icon('arrows-rotate'), c.refresh);
      remove.hidden = true;
    } else if (item.owned) {
      act.disabled = writing || !clean;
      act.replaceChildren(
        icon(worn && !dirty ? 'minus' : 'check'),
        dirty ? t.save : worn ? c.remove : c.equip,
      );
    } else if (paused) {
      cost.hidden = false;
      cost.textContent = t.paused;
      act.replaceChildren(icon('lock'), c.buy);
      act.disabled = true;
    } else if (short > 0) {
      cost.hidden = false;
      cost.textContent = c.missing.replace('{n}', format.format(short));
      act.replaceChildren(icon('plus'), c.getCoins);
    } else {
      act.replaceChildren(icon('bag-shopping'), c.buy, coin(format.format(item.price)));
    }
  }
  name.addEventListener('input', () => {
    const pet = current();
    if (pet) {
      drafts.set(pet.kind, { ...pet, name: name.value });
      update();
    }
  });
  for (const color of petColors) {
    const swatch = button(
      '',
      t[color],
      () => {
        const pet = current();
        if (!pet) {
          return;
        }
        const next = { ...pet, color };
        drafts.set(next.kind, next);
        const tile = grid.querySelector<HTMLElement>('[data-pet="' + next.kind + '"]');
        const art = tile?.querySelector('canvas');
        if (art) {
          drawPet(art, next.kind, color);
        }
        tile?.style.setProperty('--pet-hue', ink(color));
        preview(next);
        update();
      },
      'check',
      true,
    );
    swatch.dataset.petColor = color;
    swatch.style.setProperty('--pet-hue', ink(color));
    palette.append(swatch);
  }

  function render() {
    const list = catalog?.petCatalog ?? [];
    const owned = list.filter((x) => x.owned);
    pressed(all, !ownedOnly);
    pressed(mine, ownedOnly);
    counter.textContent = format.format(owned.length) + ' / ' + format.format(list.length);
    counter.title = t.mine;
    grid.replaceChildren();
    const visible = ownedOnly ? owned : list;
    for (const item of visible) {
      const pet = draft(item.kind);
      const card = button('pet-card', '', () => choose(item.kind));
      card.dataset.pet = item.kind;
      card.style.setProperty('--pet-hue', ink(pet.color));
      card.title = t[item.kind];
      const art = el('span', 'pet-scene');
      art.append(petArt(item.kind, pet.color));
      const info = el('span', 'pet-info');
      const price = el('span', 'pet-price');
      const equipped = catalog?.pet?.kind === item.kind;
      price.classList.toggle('is-equipped', equipped);
      if (equipped) {
        price.append(icon('circle-check'), t.active);
      } else if (!item.price) {
        price.append(c.free);
      } else if (item.owned) {
        price.append(icon('box-open'), c.owned);
      } else {
        price.append(coin(format.format(item.price)));
      }
      info.append(el('strong', '', t[item.kind]), price);
      card.replaceChildren(art, info);
      grid.append(card);
    }
    editor.hidden = !visible.length;
    if (!visible.length) {
      grid.append(el('div', 'cos-empty', c.noMatches));
      preview(null);
      return;
    }
    const first =
      visible.find((x) => x.kind === selection) ??
      visible.find((x) => x.kind === catalog?.pet?.kind) ??
      visible[0];
    choose(first.kind);
  }

  function errorMessage(error: unknown, mutating: boolean) {
    const code = String(error);
    if (code.includes('ACCOUNT_CHANGED')) {
      dialog.close();
      return;
    }
    const messages: Record<string, string> = {
      ACCOUNT_REQUIRED: c.account,
      PRICE_CHANGED: c.price,
      INSUFFICIENT_COINS: c.lowFunds,
      PET_SHOP_PAUSED: t.paused,
      PET_NOT_OWNED: t.notOwned,
      RATE_LIMIT: c.rate,
    };
    const key = Object.keys(messages).find((k) => code.includes(k));
    refreshNeeded = true;
    note(key ? messages[key] : mutating ? c.uncertain : c.error, true);
    update();
  }
  async function load() {
    if (writing || !active || confirmation.open) {
      return;
    }
    const epoch = ++generation;
    editor.hidden = toolbar.hidden = true;
    grid.replaceChildren();
    if (!options.signedIn) {
      note(c.account);
      return;
    }
    note(c.loading);
    try {
      const data = await api.pets();
      if (!valid(epoch)) {
        return;
      }
      if (data.pet) {
        const old = catalog?.pet;
        if (
          !drafts.has(data.pet.kind) ||
          old?.kind !== data.pet.kind ||
          old.name !== data.pet.name ||
          old.color !== data.pet.color
        ) {
          drafts.set(data.pet.kind, data.pet);
        }
      }
      catalog = data;
      refreshNeeded = false;
      options.balance(data.coins);
      toolbar.hidden = false;
      note();
      render();
    } catch (e) {
      if (valid(epoch)) {
        errorMessage(e, false);
      }
    }
  }
  async function change(operation: () => Promise<void>) {
    if (!active || writing || refreshNeeded) {
      return;
    }
    const epoch = ++generation;
    const previousPet = catalog?.pet;
    writing = true;
    options.lock(true);
    note(c.loading);
    try {
      await operation();
      if (valid(epoch)) {
        render();
        if (previousPet && !catalog?.pet) {
          preview(null);
        }
      }
    } catch (e) {
      if (valid(epoch)) {
        errorMessage(e, true);
      }
    } finally {
      if (valid(epoch)) {
        writing = false;
        options.lock(false);
        update();
      }
    }
  }
  function equip(pet: Pet | null) {
    return change(async () => {
      const result = await api.equipPet(pet);
      if (!active || !dialog.open || !catalog) {
        return;
      }
      catalog = { ...catalog, pet: result };
      if (result) {
        drafts.set(result.kind, result);
      }
      note();
    });
  }
  function confirm(item: PetItem, pet: Pet, stock: PetCatalog) {
    const row = (text: string, n: number) => {
      const line = el('div', 'cos-line');
      line.append(el('span', '', text), coin(format.format(n)));
      return line;
    };
    const art = el('div', 'pet-confirm-art');
    art.style.setProperty('--pet-hue', ink(pet.color));
    art.append(petArt(item.kind, pet.color));
    const actions = el('div', 'cos-actions');
    const cancel = button('', c.cancel, () => confirmation.close());
    const pay = button('cos-primary pet-pay', c.buy, () => {
      if (!confirmation.open || !active || writing || catalog !== stock) {
        return;
      }
      confirmation.close();
      void change(async () => {
        const result = await api.purchasePet(item.kind, item.price, true);
        if (!active || !dialog.open) {
          return;
        }
        catalog = {
          ...stock,
          coins: result.coins,
          petCatalog: stock.petCatalog.map((x) =>
            x.kind === result.kind ? { ...x, owned: true } : x,
          ),
        };
        options.balance(result.coins);
        note(t.bought);
      });
    });
    pay.append(coin(format.format(item.price)));
    actions.append(cancel, pay);
    confirmation.replaceChildren(
      el('strong', '', c.confirm),
      art,
      el('b', '', t.title + ' · ' + t[item.kind]),
      row(c.balance, stock.coins),
      row(c.remaining, stock.coins - item.price),
      actions,
    );
    confirmation.showModal();
    cancel.focus();
  }
  function activate() {
    const item = selected(),
      pet = current();
    if (!active || writing || !catalog || !item || !pet || confirmation.open) {
      return;
    }
    if (refreshNeeded) {
      return void load();
    }
    if (!item.owned) {
      if (!catalog.petShopEnabled) {
        return;
      }
      if (catalog.coins < item.price) {
        return options.wallet();
      }
      return confirm(item, pet, catalog);
    }
    const clean = normalizePetName(pet.name);
    if (!clean) {
      return;
    }
    const old = catalog.pet;
    void equip(
      old?.kind === item.kind && old.name === clean && old.color === pet.color
        ? null
        : { ...pet, name: clean },
    );
  }
  function open() {
    if (active) {
      return;
    }
    active = true;
    panel.hidden = false;
    options.viewer()?.setEmote(null);
    options.viewer()?.focus(null);
    preview(null);
    void load();
  }
  function close() {
    if (!active) {
      return;
    }
    active = false;
    generation++;
    panel.hidden = editor.hidden = true;
    preview(null);
    if (confirmation.open) {
      confirmation.close();
    }
  }
  return { open, close, refresh: load };
}
