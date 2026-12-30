import { createHash, randomUUID } from 'node:crypto';
import type {
  CoinEntry,
  CoinHistory,
  CosmeticBox,
  CosmeticCatalog,
  CosmeticEquipment,
  CosmeticItem,
  CosmeticLibrary,
  CosmeticPack,
  CosmeticSlot,
  CosmeticsApi,
  EmoteAudience,
  EmoteCatalog,
  EmoteGroup,
  EmoteItem,
  EmoteState,
  Pet,
  PetCatalog,
  PetColor,
  PetItem,
  PetKind,
  PetPurchase,
} from '../../shared/skins/cosmetics';
import { normalizePetName, petColors, petKinds } from '../../shared/skins/cosmetics';
import { readBoundedResponse } from '../network/read-bounded-response';

const apiRoot = 'https://api.battlylauncher.com/api/v2/';
const endpoint = apiRoot + 'cosmetics/';
const unavailable = 'COSMETICS_UNAVAILABLE';
const publicErrors = new Set([
  'INVALID_ITEM',
  'INVALID_OUTFIT',
  'INVALID_PACK',
  'INVALID_PET',
  'INVALID_PET_PURCHASE',
  'PET_NOT_OWNED',
  'PET_SHOP_PAUSED',
  'PRICE_CHANGED',
  'INSUFFICIENT_COINS',
  'NOT_OWNED',
  'CHECKOUT_DISABLED',
  'CHECKOUT_EXPIRED',
  'CHECKOUT_UNAVAILABLE',
  'GROUP_CLOSED',
  'FRIENDS_ONLY',
  'PRIVACY',
  'RATE_LIMIT',
  'HISTORY_CHANGED',
]);
type Identity = { readonly token: string };
type Inventory = 'library' | 'emotes' | 'pets';
type Route =
  | 'catalog'
  | 'library'
  | 'history'
  | `history?cursor=${string}`
  | 'purchase'
  | 'equip'
  | 'checkout'
  | 'badges/me'
  | 'badges/pet'
  | 'badges/pet/purchase'
  | 'emotes'
  | `emotes/${'purchase' | 'groups' | 'play' | 'join' | 'leave'}`;

// Bind purchases to the session that loaded the balance without retaining a bearer after logout.
function sessionKey({ token }: Identity): string {
  return createHash('sha256').update(token).digest('hex');
}

function record(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 120 && !!value.trim();
}

function amount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function slot(value: unknown): value is CosmeticSlot {
  return (
    value === 'hat' || value === 'face' || value === 'back' || value === 'wings' || value === 'aura'
  );
}

function ids(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 1000 &&
    value.every(validId) &&
    new Set(value).size === value.length
  );
}

function box(value: unknown): value is CosmeticBox {
  return (
    Array.isArray(value) &&
    value.length === 10 &&
    value.every(Number.isFinite) &&
    (value[0] === 0 || value[0] === 1) &&
    value.slice(1, 4).every((n: number) => Math.abs(n) <= 128) &&
    value.slice(4, 7).every((n) => n > 0 && n <= 128) &&
    amount(value[7]) &&
    value[7] <= 0xffffff &&
    (value[8] === 0 || value[8] === 1) &&
    amount(value[9]) &&
    value[9] <= 255
  );
}

function item(value: unknown): CosmeticItem {
  if (!record(value)) {
    throw new Error(unavailable);
  }
  const { id, name, slot: position, price, rarity, boxes } = value;
  if (
    !validId(id) ||
    !validName(name) ||
    !slot(position) ||
    !amount(price) ||
    (rarity !== 'common' && rarity !== 'rare' && rarity !== 'epic' && rarity !== 'legendary') ||
    !Array.isArray(boxes) ||
    !boxes.length ||
    boxes.length > 512 ||
    !boxes.every(box)
  ) {
    throw new Error(unavailable);
  }
  return { id, name, slot: position, price, rarity, boxes };
}

function pack(value: unknown): CosmeticPack {
  if (!record(value)) {
    throw new Error(unavailable);
  }
  const { id, name, coins, priceCents, currency, bonus } = value;
  if (
    !validId(id) ||
    !validName(name) ||
    !amount(coins) ||
    !coins ||
    !amount(priceCents) ||
    !priceCents ||
    currency !== 'eur' ||
    !ids(bonus)
  ) {
    throw new Error(unavailable);
  }
  return { id, name, coins, priceCents, currency, bonus };
}

function outfit(value: unknown, error = unavailable): CosmeticEquipment {
  if (!record(value)) {
    throw new Error(error);
  }
  const equipped: CosmeticEquipment = {};
  for (const [position, piece] of Object.entries(value)) {
    if (
      !slot(position) ||
      !record(piece) ||
      Object.keys(piece).length !== 2 ||
      !validId(piece.id) ||
      typeof piece.color !== 'number' ||
      !Number.isInteger(piece.color) ||
      piece.color < -1 ||
      piece.color > 0xffffff
    ) {
      throw new Error(error);
    }
    equipped[position] = { id: piece.id, color: piece.color };
  }
  return equipped;
}

function library(data: Record<string, unknown>): CosmeticLibrary {
  const { coins, owned } = data;
  // Refunds may leave a negative balance.
  if (typeof coins !== 'number' || !Number.isSafeInteger(coins) || !ids(owned)) {
    throw new Error(unavailable);
  }
  const equipped = outfit(data.equipped);
  if (Object.values(equipped).some((piece) => !owned.includes(piece.id))) {
    throw new Error(unavailable);
  }
  return { coins, owned, equipped };
}

function validCursor(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,16}\.\d{1,8}$/.test(value);
}

function coinEntry(value: unknown): CoinEntry {
  if (!record(value)) {
    throw new Error(unavailable);
  }
  const { kind, amount: delta, at, id } = value;
  if (
    (kind !== 'cosmetic' &&
      kind !== 'emote' &&
      kind !== 'pet' &&
      kind !== 'gift' &&
      kind !== 'purchase' &&
      kind !== 'credit' &&
      kind !== 'debit' &&
      kind !== 'plus' &&
      kind !== 'refund') ||
    typeof delta !== 'number' ||
    !Number.isSafeInteger(delta) ||
    ((kind === 'pet' || kind === 'gift') && delta >= 0) ||
    (at !== null && (!amount(at) || at > 8_640_000_000_000_000)) ||
    (id !== undefined && !validId(id))
  ) {
    throw new Error(unavailable);
  }
  return { kind, amount: delta, at, ...(id !== undefined && { id }) };
}

function validPetKind(value: unknown): value is PetKind {
  return petKinds.some((kind) => kind === value);
}

function validPetColor(value: unknown): value is PetColor {
  return petColors.some((color) => color === value);
}

function pet(value: unknown, error = unavailable): Pet | null {
  if (value === null) {
    return null;
  }
  if (!record(value) || !validPetKind(value.kind) || !validPetColor(value.color)) {
    throw new Error(error);
  }
  const name = normalizePetName(value.name);
  if (!name) {
    throw new Error(error);
  }
  return { kind: value.kind, color: value.color, name };
}

function petCatalog(data: Record<string, unknown>): PetCatalog {
  const { coins, petShopEnabled, petCatalog: items } = data;
  if (
    typeof coins !== 'number' ||
    !Number.isSafeInteger(coins) ||
    typeof petShopEnabled !== 'boolean' ||
    !Array.isArray(items) ||
    !items.length ||
    items.length > petKinds.length
  ) {
    throw new Error(unavailable);
  }
  const current = pet(data.pet);
  const seen = new Set<PetKind>();
  const catalog = items.map((entry: unknown): PetItem => {
    if (
      !record(entry) ||
      !validPetKind(entry.kind) ||
      seen.has(entry.kind) ||
      !amount(entry.price) ||
      typeof entry.owned !== 'boolean'
    ) {
      throw new Error(unavailable);
    }
    seen.add(entry.kind);
    return { kind: entry.kind, price: entry.price, owned: entry.owned };
  });
  if (current && !catalog.some((entry) => entry.kind === current.kind && entry.owned)) {
    throw new Error(unavailable);
  }
  return { coins, petShopEnabled, pet: current, petCatalog: catalog };
}

function validAudience(value: unknown): value is EmoteAudience {
  return value === 'solo' || value === 'friends' || value === 'open';
}

function validSession(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value);
}

function emoteItem(value: unknown): EmoteItem {
  if (!record(value)) {
    throw new Error(unavailable);
  }
  const { id, name, price, durationMs, owned, plusGift } = value;
  if (
    !validId(id) ||
    !validName(name) ||
    !amount(price) ||
    !amount(durationMs) ||
    !durationMs ||
    typeof owned !== 'boolean' ||
    typeof plusGift !== 'boolean'
  ) {
    throw new Error(unavailable);
  }
  return { id, name, price, durationMs, owned, plusGift };
}

function emoteGroup(value: unknown): EmoteGroup {
  if (!record(value)) {
    throw new Error(unavailable);
  }
  const { sessionId, id, audience, host, participants, startedAt, endsAt, durationMs, hosting } =
    value;
  if (
    !validSession(sessionId) ||
    !validId(id) ||
    !validAudience(audience) ||
    !validName(host) ||
    !amount(participants) ||
    !participants ||
    !amount(startedAt) ||
    !amount(endsAt) ||
    endsAt <= startedAt ||
    !amount(durationMs) ||
    !durationMs ||
    typeof hosting !== 'boolean'
  ) {
    throw new Error(unavailable);
  }
  return { sessionId, id, audience, host, participants, startedAt, endsAt, durationMs, hosting };
}

function emoteState(data: Record<string, unknown>): EmoteState {
  const { groups, current, serverTime } = data;
  if (!Array.isArray(groups) || groups.length > 1000 || !amount(serverTime)) {
    throw new Error(unavailable);
  }
  return {
    groups: groups.map(emoteGroup),
    current: current === null ? null : emoteGroup(current),
    serverTime,
  };
}

function emoteCatalog(data: Record<string, unknown>): EmoteCatalog {
  const { items, coins } = data;
  if (
    !Array.isArray(items) ||
    items.length > 1000 ||
    typeof coins !== 'number' ||
    !Number.isSafeInteger(coins)
  ) {
    throw new Error(unavailable);
  }
  const models = items.map(emoteItem);
  if (new Set(models.map((model) => model.id)).size !== models.length) {
    throw new Error(unavailable);
  }
  return { ...emoteState(data), coins, items: models };
}

function stripeUrl(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > 8192 ||
    !value.startsWith('https://checkout.stripe.com/') ||
    /[\s\\]/.test(value)
  ) {
    throw new Error('CHECKOUT_UNAVAILABLE');
  }
  const url = new URL(value);
  if (
    url.origin !== 'https://checkout.stripe.com' ||
    url.username ||
    url.password ||
    url.pathname === '/'
  ) {
    throw new Error('CHECKOUT_UNAVAILABLE');
  }
  return url.href;
}

export class CosmeticsService implements CosmeticsApi {
  readonly #owners: Partial<Record<Inventory, string>> = {};
  #historyAvailability?: { enabled: boolean; expires: number };

  constructor(
    private readonly activeIdentity: () => Promise<Identity>,
    private readonly openExternal: (url: string) => Promise<void>,
    private readonly request: typeof fetch = fetch,
  ) {}

  async #identity(): Promise<Identity> {
    const identity = await this.activeIdentity().catch(() => null);
    if (!identity?.token) {
      throw new Error('ACCOUNT_REQUIRED');
    }
    return identity;
  }

  async #send(
    route: Route,
    identity?: Identity,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    let data: unknown;
    try {
      const base = route.startsWith('badges/') ? apiRoot : endpoint;
      response = await this.request(base + route, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(route === 'checkout' ? 30_000 : 15_000),
        headers: {
          Accept: 'application/json',
          ...(identity && { Authorization: 'Bearer ' + identity.token }),
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
      });
      if (response.status === 401 || response.status === 429) {
        await response.body?.cancel();
      } else {
        const max = route === 'catalog' ? 2 * 1024 * 1024 : 128 * 1024;
        data = JSON.parse(await readBoundedResponse(response, max)) as unknown;
      }
    } catch {
      throw new Error(unavailable);
    }
    if (response.status === 401) {
      throw new Error('ACCOUNT_REQUIRED');
    }
    if (response.status === 429) {
      throw new Error(
        route.startsWith('emotes') || route.startsWith('badges/') ? 'RATE_LIMIT' : 'RATE_LIMITED',
      );
    }
    if (!record(data)) {
      throw new Error(unavailable);
    }
    if (!response.ok || data.error) {
      const code = data.error ?? data.code;
      throw new Error(typeof code === 'string' && publicErrors.has(code) ? code : unavailable);
    }
    if (identity && identity.token !== (await this.#identity()).token) {
      throw new Error('ACCOUNT_CHANGED');
    }
    return data;
  }

  // The shop and the authenticated history endpoint can be rolled out separately.
  // Probe without a token or a response body until the catalog advertises support.
  async #historyEnabled(): Promise<boolean> {
    if (this.#historyAvailability && this.#historyAvailability.expires > Date.now()) {
      return this.#historyAvailability.enabled;
    }
    try {
      const response = await this.request(endpoint + 'history', {
        method: 'HEAD',
        redirect: 'error',
        signal: AbortSignal.timeout(1500),
      });
      if (response.status !== 401 && response.status !== 404) {
        return false;
      }
      const enabled = response.status === 401;
      this.#historyAvailability = { enabled, expires: Date.now() + 300_000 };
      return enabled;
    } catch {
      return false;
    }
  }

  async catalog(): Promise<CosmeticCatalog> {
    const data = await this.#send('catalog');
    if (
      !Array.isArray(data.items) ||
      data.items.length > 1000 ||
      !Array.isArray(data.packs) ||
      data.packs.length > 100 ||
      typeof data.checkoutEnabled !== 'boolean'
    ) {
      throw new Error(unavailable);
    }
    const items = data.items.map(item);
    const packs = data.packs.map(pack);
    const itemIds = new Set(items.map((i) => i.id));
    if (
      itemIds.size !== items.length ||
      new Set(packs.map((p) => p.id)).size !== packs.length ||
      packs.some((p) => p.bonus.some((id) => !itemIds.has(id)))
    ) {
      throw new Error(unavailable);
    }
    const historyEnabled =
      typeof data.historyEnabled === 'boolean' ? data.historyEnabled : await this.#historyEnabled();
    return { items, packs, checkoutEnabled: data.checkoutEnabled, historyEnabled };
  }

  async library(): Promise<CosmeticLibrary> {
    const identity = await this.#identity();
    const snapshot = library(await this.#send('library', identity));
    this.#owners.library = sessionKey(identity);
    return snapshot;
  }

  async #owner(scope: Inventory = 'library'): Promise<Identity> {
    const identity = await this.#identity();
    if (this.#owners[scope] !== sessionKey(identity)) {
      throw new Error('ACCOUNT_CHANGED');
    }
    return identity;
  }

  async history(cursor?: unknown): Promise<CoinHistory> {
    if (cursor !== undefined && !validCursor(cursor)) {
      throw new Error(unavailable);
    }
    const {
      coins,
      entries,
      nextCursor = null,
    } = await this.#send(
      cursor ? `history?cursor=${encodeURIComponent(cursor)}` : 'history',
      await this.#owner(),
    );
    if (
      typeof coins !== 'number' ||
      !Number.isSafeInteger(coins) ||
      !Array.isArray(entries) ||
      entries.length > 50 ||
      (nextCursor !== null &&
        (!validCursor(nextCursor) || nextCursor === cursor || !entries.length))
    ) {
      throw new Error(unavailable);
    }
    return { coins, entries: entries.map(coinEntry), nextCursor };
  }

  async purchase(id: unknown, price: unknown): Promise<CosmeticLibrary> {
    if (!validId(id) || !amount(price)) {
      throw new Error('INVALID_ITEM');
    }
    return library(await this.#send('purchase', await this.#owner(), { id, price }));
  }

  async pets(): Promise<PetCatalog> {
    const identity = await this.#identity();
    const snapshot = petCatalog(await this.#send('badges/me', identity));
    this.#owners.pets = sessionKey(identity);
    return snapshot;
  }

  async purchasePet(kind: unknown, price: unknown, confirm: unknown): Promise<PetPurchase> {
    if (!validPetKind(kind) || !amount(price) || confirm !== true) {
      throw new Error('INVALID_PET_PURCHASE');
    }
    const result = await this.#send('badges/pet/purchase', await this.#owner('pets'), {
      kind,
      price,
      confirm,
    });
    const { coins } = result;
    if (
      result.kind !== kind ||
      result.owned !== true ||
      typeof coins !== 'number' ||
      !Number.isSafeInteger(coins)
    ) {
      throw new Error(unavailable);
    }
    return { coins, kind, owned: true };
  }

  async equipPet(value: unknown): Promise<Pet | null> {
    const selected = pet(value, 'INVALID_PET');
    const result = await this.#send(
      'badges/pet',
      await this.#owner('pets'),
      selected ? { ...selected } : { kind: 'off' },
    );
    const current = pet(result.pet);
    if (
      current?.kind !== selected?.kind ||
      current?.name !== selected?.name ||
      current?.color !== selected?.color
    ) {
      throw new Error(unavailable);
    }
    return current;
  }

  async emotes(): Promise<EmoteCatalog> {
    const identity = await this.#identity();
    const snapshot = emoteCatalog(await this.#send('emotes', identity));
    this.#owners.emotes = sessionKey(identity);
    return snapshot;
  }

  async purchaseEmote(id: unknown, price: unknown): Promise<EmoteCatalog> {
    if (!validId(id) || !amount(price)) {
      throw new Error('INVALID_ITEM');
    }
    return emoteCatalog(
      await this.#send('emotes/purchase', await this.#owner('emotes'), { id, price }),
    );
  }

  async emoteGroups(): Promise<EmoteState> {
    const identity = this.#owners.emotes ? await this.#owner('emotes') : await this.#identity();
    return emoteState(await this.#send('emotes/groups', identity));
  }

  async playEmote(id: unknown, audience: unknown): Promise<EmoteState> {
    if (!validId(id) || !validAudience(audience)) {
      throw new Error('INVALID_ITEM');
    }
    return emoteState(
      await this.#send('emotes/play', await this.#owner('emotes'), { id, audience }),
    );
  }

  async joinEmote(sessionId: unknown): Promise<EmoteState> {
    if (!validSession(sessionId)) {
      throw new Error('GROUP_CLOSED');
    }
    return emoteState(await this.#send('emotes/join', await this.#owner('emotes'), { sessionId }));
  }

  async leaveEmote(): Promise<EmoteState> {
    return emoteState(await this.#send('emotes/leave', await this.#owner('emotes'), {}));
  }

  async equip(value: unknown): Promise<CosmeticLibrary> {
    const equipped = outfit(value, 'INVALID_OUTFIT');
    const identity = await this.#owner();
    const result = await this.#send('equip', identity, { equipped });
    if ('owned' in result) {
      return library(result);
    }
    // The original equip endpoint only returns the new outfit.
    outfit(result.equipped);
    return library(await this.#send('library', identity));
  }

  async checkout(packId: unknown, priceCents: unknown): Promise<void> {
    if (!validId(packId) || !amount(priceCents) || !priceCents) {
      throw new Error('INVALID_PACK');
    }
    const result = await this.#send('checkout', await this.#owner(), {
      packId,
      priceCents,
      requestId: randomUUID(),
    });
    try {
      await this.openExternal(stripeUrl(result.url));
    } catch {
      throw new Error('CHECKOUT_UNAVAILABLE');
    }
  }
}
