export type CosmeticSlot = 'hat' | 'face' | 'back' | 'wings' | 'aura';
export type CosmeticRarity = 'common' | 'rare' | 'epic' | 'legendary';

/** Model pixels relative to the neck (anchor 0) or shoulders (anchor 1). */
export type CosmeticBox = readonly [
  anchor: number,
  x: number,
  y: number,
  z: number,
  width: number,
  height: number,
  depth: number,
  rgb: number,
  tintable: number,
  motion: number,
];

export interface CosmeticItem {
  readonly id: string;
  readonly name: string;
  readonly slot: CosmeticSlot;
  readonly price: number;
  readonly rarity: CosmeticRarity;
  readonly boxes: readonly CosmeticBox[];
}

export interface CosmeticPack {
  readonly id: string;
  readonly name: string;
  readonly coins: number;
  readonly priceCents: number;
  readonly currency: 'eur';
  readonly bonus: readonly string[];
}

export interface CosmeticCatalog {
  readonly items: readonly CosmeticItem[];
  readonly packs: readonly CosmeticPack[];
  readonly checkoutEnabled: boolean;
  readonly historyEnabled: boolean;
}

/** Missing slots are empty. Color -1 keeps the original model colors. */
export type CosmeticEquipment = Partial<Record<CosmeticSlot, { id: string; color: number }>>;

export interface CosmeticLibrary {
  readonly coins: number;
  readonly owned: readonly string[];
  readonly equipped: CosmeticEquipment;
}

export interface CoinEntry {
  readonly kind: 'cosmetic' | 'emote' | 'purchase' | 'credit' | 'debit' | 'plus' | 'refund';
  readonly amount: number;
  /** Unix milliseconds. Older records may have no date. */
  readonly at: number | null;
  /** Catalog ID of an item, emote or pack, when known. */
  readonly id?: string;
}

export interface CoinHistory {
  readonly coins: number;
  readonly entries: readonly CoinEntry[];
  readonly nextCursor: string | null;
}

export type EmoteAudience = 'solo' | 'friends' | 'open';

export interface EmoteItem {
  readonly id: string;
  readonly name: string;
  readonly price: number;
  readonly durationMs: number;
  readonly owned: boolean;
  readonly plusGift: boolean;
}

export interface EmoteGroup {
  readonly sessionId: string;
  readonly id: string;
  readonly audience: EmoteAudience;
  readonly host: string;
  readonly participants: number;
  readonly startedAt: number;
  readonly endsAt: number;
  readonly durationMs: number;
  readonly hosting: boolean;
}

/** All timestamps use the server clock in Unix milliseconds. */
export interface EmoteState {
  readonly groups: readonly EmoteGroup[];
  readonly current: EmoteGroup | null;
  readonly serverTime: number;
}

export interface EmoteCatalog extends EmoteState {
  readonly coins: number;
  readonly items: readonly EmoteItem[];
}

export interface CosmeticsApi {
  catalog(): Promise<CosmeticCatalog>;
  library(): Promise<CosmeticLibrary>;
  history(cursor?: string): Promise<CoinHistory>;
  purchase(id: string, price: number): Promise<CosmeticLibrary>;
  equip(equipped: CosmeticEquipment): Promise<CosmeticLibrary>;
  checkout(packId: string, priceCents: number): Promise<void>;
  emotes(): Promise<EmoteCatalog>;
  purchaseEmote(id: string, price: number): Promise<EmoteCatalog>;
  emoteGroups(): Promise<EmoteState>;
  playEmote(id: string, audience: EmoteAudience): Promise<EmoteState>;
  joinEmote(sessionId: string): Promise<EmoteState>;
  leaveEmote(): Promise<EmoteState>;
}
