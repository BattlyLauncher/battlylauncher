export const supportPanels = ['home', 'mods', 'news', 'servers', 'instances', 'downloads', 'social', 'accounts', 'worlds', 'music', 'play'] as const;
export type SupportPanel = typeof supportPanels[number];
export type SupportLauncherPointer = { pointer: 'click' | 'scroll'; frame: number; x: number; y: number; delta?: number };
export type SupportLauncherAction = SupportPanel | 'next-news' | 'previous-news' | 'next-mods' | 'previous-mods' | 'close-mod' | 'back-downloads' | { mod: string } | { catalog: string } | SupportLauncherPointer;
export type SupportLauncherSnapshot = {
  panel: SupportPanel | null;
  items: string[];
  previous: boolean;
  next: boolean;
  transfer?: { state: string; percent: number | null };
  catalogChoices?: string[];
  detail?: { title: string; description: string };
};
export function supportPanel(value: unknown): value is SupportPanel {
  return typeof value === 'string' && supportPanels.some(name => name === value);
}
export function supportLauncherAction(value: unknown): value is SupportLauncherAction {
  if (value && typeof value === 'object' && 'pointer' in value) {
    const action = value as Partial<SupportLauncherPointer>;
    return typeof action.frame === 'number' && Number.isSafeInteger(action.frame) && action.frame > 0 &&
      [action.x, action.y].every(n => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < 1000) &&
      (action.pointer === 'click' || action.pointer === 'scroll' &&
        typeof action.delta === 'number' && Number.isInteger(action.delta) && Math.abs(action.delta) <= 480);
  }
  if (value && typeof value === 'object' && 'mod' in value) {
    return typeof value.mod === 'string' && value.mod.trim().length > 0 && value.mod.length <= 120;
  }
  if (value && typeof value === 'object' && 'catalog' in value) {
    return typeof value.catalog === 'string' && value.catalog.trim().length > 0 && value.catalog.length <= 120;
  }
  return value === 'back-downloads' || value === 'close-mod' || value === 'next-news' || value === 'previous-news' || value === 'next-mods' || value === 'previous-mods' || (supportPanel(value) && value !== 'play' && value !== 'music');
}
export type SupportMirrorCommand = { id: string; type: 'start' | 'stop' | 'navigate' | 'inspect'; action?: SupportLauncherAction; request?: string; panel?: SupportPanel };
