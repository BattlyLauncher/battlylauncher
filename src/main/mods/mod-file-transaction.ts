import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import type { RepairFile } from '../minecraft/crash-repair-history';
import {
  fileStamp,
  moveRepairFiles,
  safeRepairPath,
  type FileMove,
} from '../minecraft/repair-files';

export interface ModFilePlan {
  readonly root: string;
  readonly staging: string;
  readonly incoming: readonly string[];
  readonly replaced: ReadonlyMap<string, string>;
  readonly signal?: AbortSignal;
  readonly installing?: (index: number) => void;
}

export type ModFileCommit = (plan: ModFilePlan) => Promise<void>;

function validateNames(names: readonly string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    const key = name.toLowerCase();
    if (
      seen.has(key) ||
      !key.endsWith('.jar') ||
      name.length > 255 ||
      name !== basename(name) ||
      // eslint-disable-next-line no-control-regex -- Never accept path components, device names or alternate streams.
      /[<>:"/\\|?*\x00-\x1f]|^(?:con|prn|aux|nul|com\d|lpt\d)\./i.test(name)
    ) {
      throw new TypeError('La ruta de instalación del mod no es válida.');
    }
    seen.add(key);
  }
}

/** Snapshot only the destinations selected by the installer, before downloading. */
export async function modFileSnapshots(root: string, names: readonly string[]) {
  validateNames(names);
  const snapshots = new Map<string, string>();
  for (const name of names) {
    const path = join(root, 'mods', name);
    await safeRepairPath(root, path);
    try {
      snapshots.set(name, await fileStamp(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
  return snapshots;
}

/** The installer holds the destination lock. Commit the entire graph and its undo record together. */
export async function commitModFiles(
  plan: ModFilePlan,
  backup = join(plan.root, '.replaced-mods', randomUUID()),
  save?: (files: readonly RepairFile[]) => Promise<void> | void,
): Promise<void> {
  const { root, staging, incoming, replaced, signal } = plan;
  validateNames(incoming);
  validateNames([...replaced.keys()]);
  if (process.platform === 'win32') {
    const oldNames = new Set([...replaced.keys()].map((name) => name.toLowerCase()));
    if (incoming.some((name) => oldNames.has(name.toLowerCase()) && !replaced.has(name))) {
      throw new TypeError('La ruta de instalación del mod no es válida.');
    }
  }
  const moves: FileMove[] = [];
  const files = new Map<string, RepairFile>();
  const mods = join(root, 'mods');
  for (const [name, stamp] of replaced) {
    moves.push({
      from: join(mods, name),
      to: join(backup, name),
      stamp,
      before: () => signal?.throwIfAborted(),
    });
  }
  for (const [index, name] of incoming.entries()) {
    const from = join(staging, name);
    await safeRepairPath(root, from);
    moves.push({
      from,
      to: join(mods, name),
      stamp: await fileStamp(from),
      before: () => {
        signal?.throwIfAborted();
        plan.installing?.(index);
      },
    });
  }
  await moveRepairFiles(
    root,
    moves,
    (move, stamp) => {
      const name = basename(move.to);
      const relativePath = join('mods', name);
      if (move.from === join(mods, name)) {
        files.set(name, { relativePath, backup: stamp, installed: null, previous: move.stamp });
      } else {
        files.set(name, {
          relativePath,
          backup: null,
          ...files.get(name),
          installed: stamp,
        });
      }
    },
    async () => {
      signal?.throwIfAborted();
      if (files.size) {
        await save?.([...files.values()]);
      }
    },
  );
}
