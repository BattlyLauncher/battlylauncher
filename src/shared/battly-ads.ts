const adSlots = ['home', 'mods', 'music', 'instances', 'worlds', 'launch'] as const;
export type AdSlot = (typeof adSlots)[number];

export function isAdSlot(value: unknown): value is AdSlot {
  return adSlots.some(slot => slot === value);
}

export type AdLayout = 'text-image' | 'text-only' | 'image-only';

export interface BattlyAd {
  readonly layoutType?: AdLayout;
  readonly id?: string;
  readonly title: string;
  readonly description: string;
  readonly image: string | null;
  readonly video?: string;
  readonly target: string;
  readonly clickUrl?: string;
  readonly view: string;
}
