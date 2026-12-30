import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readBoundedRegularFile, writeFileAtomically } from '../files/atomic-file';
import {
  newProfile,
  playPanels,
  type OverlayProfile,
  type LayoutName,
} from '../../shared/social/play-overlay';

export const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const bound = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
export function normalizeProfile(raw: unknown): OverlayProfile {
  const value = record(raw),
    out = newProfile();
  for (const key of [
    'duck',
    'animations',
    'notifications',
    'ptt',
    'warnMuted',
    'proximity',
  ] as const) {
    if (typeof value[key] === 'boolean') {
      out[key] = value[key];
    }
  }
  if (value.mode === 'competitive' || value.mode === 'streamer') {
    out.mode = value.mode;
  }
  if (typeof value.accent === 'string' && /^#[a-fA-F0-9]{6}$/.test(value.accent)) {
    out.accent = value.accent;
  }
  const layouts = record(value.layouts);
  for (const key of playPanels) {
    const w = record(layouts[key]);
    if (!Object.keys(w).length) {
      continue;
    }
    out.layouts[key] = {
      x: bound(w.x, 0, 1, 0),
      y: bound(w.y, 0, 1, 0),
      opacity: bound(w.opacity, 0.35, 1, 0.96),
      width: Math.round(bound(w.width, 278, 720, 350)),
      pinned: w.pinned === true,
    };
  }
  const keys = record(value.shortcuts);
  for (const id of Object.keys(out.shortcuts) as Array<keyof typeof out.shortcuts>) {
    const key = keys[id];
    if (
      typeof key === 'string' &&
      (id === 'talk'
        ? /^[0-9A-Z]$/
        : /^(?:Control\+(?:Shift\+)?|Alt\+(?:Shift\+)?)(?:[A-Z0-9]|F(?:[1-9]|1[0-2]))$/
      ).test(key) &&
      key !== 'Alt+F4'
    ) {
      out.shortcuts[id] = key;
    }
  }
  if (new Set(Object.values(out.shortcuts)).size !== Object.keys(out.shortcuts).length) {
    throw new Error('Elige atajos distintos para cada acción.');
  }
  return out;
}
/** Separate layouts for each account and installation. Never persist tokens, coordinates, messages or device IDs. */
export class ProfileStore {
  #writes = Promise.resolve();
  #all: Partial<Record<LayoutName, OverlayProfile>> = {};
  readonly path: string;
  constructor(root: string, directory: string, user: string) {
    this.path = join(
      root,
      'layouts',
      createHash('sha256')
        .update(JSON.stringify([directory, user]))
        .digest('hex') + '.json',
    );
  }
  async load() {
    try {
      const data = record(
        JSON.parse((await readBoundedRegularFile(this.path, 128 * 1024)).toString('utf8')),
      );
      for (const id of ['default', 'competitive', 'streamer'] as const) {
        if (data[id]) {
          this.#all[id] = { ...normalizeProfile(data[id]), mode: id };
        }
      }
      const current =
        data.active === 'streamer' || data.active === 'competitive' ? data.active : 'default';
      return this.#all[current] ?? newProfile();
    } catch {
      return newProfile();
    }
  }
  async save(raw: unknown, current: OverlayProfile) {
    let next = normalizeProfile(raw);
    if (next.mode !== current.mode) {
      const mode = next.mode;
      next = {
        ...current,
        layouts: {},
        notifications: mode !== 'competitive',
        ...this.#all[mode],
        mode,
      };
      next.shortcuts = current.shortcuts;
      next.ptt = current.ptt;
      next.warnMuted = current.warnMuted;
      next.proximity = current.proximity;
    }
    this.#all[next.mode] = next;
    const serialized = JSON.stringify({ ...this.#all, active: next.mode });
    const save = () => writeFileAtomically(this.path, serialized).then(() => undefined);
    this.#writes = this.#writes.then(save, save);
    await this.#writes;
    return next;
  }
}
