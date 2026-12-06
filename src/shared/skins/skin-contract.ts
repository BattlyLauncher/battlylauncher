export type SkinModel = 'default' | 'slim';

export interface SkinLibraryItem {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly model: SkinModel;
}

export interface SkinLibrarySnapshot {
  readonly currentSkinId: string | null;
  readonly currentSkinUrl: string;
  readonly limitReached: boolean;
  readonly premium: boolean;
  readonly skins: readonly SkinLibraryItem[];
}

export interface SkinActionResult {
  readonly message: string;
  readonly snapshot: SkinLibrarySnapshot;
}

export interface CommunitySkin extends SkinLibraryItem {
  readonly author: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly downloads: number;
  readonly rating: number;
  readonly createdAt: string;
}

export interface CommunitySkinPage {
  readonly skins: readonly CommunitySkin[];
  readonly page: number;
  readonly pages: number;
}

export function normalizeSkinId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new TypeError('Invalid skin id');
  }
  return value;
}

export interface CapeLibraryItem {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly deletable: boolean;
}
export interface CapeLibrarySnapshot {
  readonly established: string | null;
  readonly premium: boolean;
  readonly capes: readonly CapeLibraryItem[];
}
export interface CapeActionResult {
  readonly message: string;
  readonly snapshot: CapeLibrarySnapshot;
}
