import { lstat, readdir } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { MixinArchive, readCrashModIds } from './crash-mod-metadata';

export interface CrashModInventory {
  readonly filesById: ReadonlyMap<string, readonly string[]>;
  readonly complete: boolean;
  readonly mixins?: MixinIndex;
}

interface MixinIndex {
  readonly configs: Map<string, { path: string; classes: ReadonlySet<string> } | null>;
  readonly owners: Map<string, { id: string; aliases: ReadonlySet<string> }>;
  readonly required: Set<string>;
  complete: boolean;
}

export interface MixinOwner {
  readonly id: string;
  readonly path: string;
  readonly canDisable: boolean;
}

const builtins = new Set([
  'minecraft',
  'java',
  'forge',
  'neoforge',
  'fabricloader',
  'fabric-loader',
  'quilt_loader',
]);

export function resolveDeclaredMod(
  inventory: CrashModInventory,
  id: string,
): MixinOwner | undefined {
  const index = inventory.mixins;
  const normalized = id.toLowerCase();
  const paths = inventory.filesById.get(normalized);
  if (!index || paths?.length !== 1 || builtins.has(normalized)) {
    return;
  }
  const owner = index.owners.get(paths[0]);
  if (!owner || owner.id !== normalized) {
    return;
  }
  return {
    id: owner.id,
    path: paths[0],
    canDisable:
      index.complete &&
      !index.required.has(owner.id) &&
      ![...owner.aliases].some((alias) => index.required.has(alias)),
  };
}

/** Present but ambiguous resources must not fall back to a claimed owner from the log. */
export function hasMixinConfig(inventory: CrashModInventory, config: string): boolean {
  return inventory.mixins?.configs.has(config) ?? false;
}

export function resolveMixinOwner(
  inventory: CrashModInventory,
  config: string,
  explicitId?: string,
  mixinClass?: string,
): MixinOwner | undefined {
  const entry = inventory.mixins?.configs.get(config);
  if (!entry || (mixinClass !== undefined && !entry.classes.has(mixinClass.replaceAll('/', '.')))) {
    return;
  }
  const owner = inventory.mixins?.owners.get(entry.path);
  if (!owner || (explicitId !== undefined && explicitId.toLowerCase() !== owner.id)) {
    return;
  }
  return resolveDeclaredMod(inventory, owner.id);
}

/** One bounded metadata pass per diagnosis. Incomplete scans cannot prove absence. */
export async function readCrashModInventory(
  root: string,
  loader?: string,
  mixinConfigs?: ReadonlySet<string>,
): Promise<CrashModInventory> {
  const filesById = new Map<string, string[]>();
  const requested =
    mixinConfigs &&
    new Set(
      [...mixinConfigs]
        .slice(0, 128)
        .filter(
          (name) =>
            /^[a-z0-9._+/-]{1,240}\.json$/i.test(name) &&
            !/^(?:fabric|quilt)\.mod\.json$/i.test(name) &&
            !name.split('/').some((part) => !part || part === '.' || part === '..'),
        ),
    );
  const mixins: MixinIndex | undefined = requested && {
    configs: new Map(),
    owners: new Map(),
    required: new Set(),
    complete: requested.size === mixinConfigs?.size,
  };
  let complete = true;
  try {
    const directory = join(root, 'mods'),
      info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      return { filesById, complete: false };
    }
    const entries = await readdir(directory, { withFileTypes: true });
    const jars = entries.filter((entry) => extname(entry.name).toLowerCase() === '.jar');
    if (jars.length > 1000 || jars.some((entry) => !entry.isFile() || entry.isSymbolicLink())) {
      complete = false;
      if (mixins) {
        mixins.complete = false;
      }
    }
    const candidates = jars
      .filter((entry) => entry.isFile() && !entry.isSymbolicLink())
      .slice(0, 1000);
    const deadline = Date.now() + 5000;
    let next = 0;
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (next < candidates.length && Date.now() < deadline) {
          const entry = candidates[next++],
            path = join(directory, entry.name);
          const archive = requested && new MixinArchive(requested);
          const ids = await readCrashModIds(path, loader, archive);
          if (mixins && archive) {
            // A plain library without a mod descriptor can still contain a
            // colliding resource. Count it, but never offer to move that JAR.
            for (const [name, classes] of archive.configs) {
              const valid = classes?.size && !mixins.configs.has(name);
              mixins.configs.set(name, valid ? { path, classes } : null);
            }
            if (!archive.complete) {
              mixins.complete = false;
            } else if (ids.size === 1 && archive.declarations === 1 && !archive.ambiguous) {
              mixins.owners.set(path, { id: [...ids][0], aliases: archive.aliases });
            }
            for (const id of archive.required) {
              mixins.required.add(id);
            }
          }
          if (!ids.size) {
            complete = false;
          }
          for (const id of ids) {
            const paths = filesById.get(id) ?? [];
            paths.push(path);
            filesById.set(id, paths);
          }
        }
      }),
    );
    if (next < candidates.length) {
      complete = false;
      if (mixins) {
        mixins.complete = false;
      }
    }
  } catch {
    return { filesById, complete: false };
  }
  return { filesById, complete, ...(mixins && { mixins }) };
}
