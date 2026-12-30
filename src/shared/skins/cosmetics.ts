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
  readonly kind:
    'cosmetic' | 'emote' | 'pet' | 'gift' | 'purchase' | 'credit' | 'debit' | 'plus' | 'refund';
  readonly amount: number;
  /** Unix milliseconds. Older records may have no date. */
  readonly at: number | null;
  /** Item, emote, pet species or pack ID, scoped to the entry kind. */
  readonly id?: string;
}

export interface CoinHistory {
  readonly coins: number;
  readonly entries: readonly CoinEntry[];
  readonly nextCursor: string | null;
}

export const petKinds = ['cat', 'bee', 'owl', 'fox', 'axolotl', 'dragon'] as const;
export const petColors = ['mint', 'ember', 'frost', 'lilac', 'sun'] as const;
export type PetKind = (typeof petKinds)[number];
export type PetColor = (typeof petColors)[number];

export interface Pet {
  readonly kind: PetKind;
  readonly color: PetColor;
  readonly name: string;
}

export interface PetItem {
  readonly kind: PetKind;
  readonly price: number;
  readonly owned: boolean;
}

export interface PetCatalog {
  readonly coins: number;
  readonly pet: Pet | null;
  readonly petCatalog: readonly PetItem[];
  readonly petShopEnabled: boolean;
}

export interface PetPurchase {
  readonly coins: number;
  readonly kind: PetKind;
  readonly owned: true;
}

/** Match the badges API's NFC normalization and Unicode code-point limit. */
export function normalizePetName(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const name = value.trim().normalize('NFC');
  return name.length <= 32 &&
    [...name].length <= 16 &&
    /^[\p{L}\p{N}_-]+(?: [\p{L}\p{N}_-]+)*$/u.test(name)
    ? name
    : null;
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
  pets(): Promise<PetCatalog>;
  purchasePet(kind: PetKind, price: number, confirm: true): Promise<PetPurchase>;
  equipPet(pet: Pet | null): Promise<Pet | null>;
  emotes(): Promise<EmoteCatalog>;
  purchaseEmote(id: string, price: number): Promise<EmoteCatalog>;
  emoteGroups(): Promise<EmoteState>;
  playEmote(id: string, audience: EmoteAudience): Promise<EmoteState>;
  joinEmote(sessionId: string): Promise<EmoteState>;
  leaveEmote(): Promise<EmoteState>;
}
