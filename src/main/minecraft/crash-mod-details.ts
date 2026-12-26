import { lstat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { MinecraftCrashMod } from '../../shared/minecraft/crash-report-contract';
import { inspectLocalMod } from '../mods/local-mod-compatibility';
import type { CrashModInventory } from './crash-mod-inventory';
import type { DependencyFact } from './dependency-intelligence';

type Hint = Pick<MinecraftCrashMod, 'id' | 'version' | 'missing'> & { readonly name?: string };
export type CrashModHint = string | Hint;

export function dependencyModHints(facts: readonly DependencyFact[]): Hint[] {
  const hints: Hint[] = [];
  for (const fact of facts) {
    if (fact.owner) {
      hints.push({ id: fact.owner, name: fact.displayOwner, version: fact.ownerVersion });
    }
    if (fact.dependency && fact.kind !== 'runtime') {
      hints.push({
        id: fact.dependency,
        name: fact.displayDependency,
        missing: fact.kind === 'missing',
        version: fact.kind !== 'missing' ? (fact.installed ?? undefined) : undefined,
      });
    }
  }
  return hints;
}

function label(value?: string | null): string | undefined {
  const cleaned = value?.replace(/[\p{Cc}\p{Cf}<>]/gu, '').trim();
  return cleaned && !/^[a-z][\w+.-]*:[/\\]|^[/\\]/i.test(cleaned)
    ? cleaned.slice(0, 120)
    : undefined;
}

function version(value?: string | null): string | undefined {
  return value && /^[a-z0-9._+~-]{1,96}$/i.test(value) ? value : undefined;
}

function png(data: string | null): string | undefined {
  const prefix = 'data:image/png;base64,';
  if (!data?.startsWith(prefix)) {
    return;
  }
  const bytes = Buffer.from(data.slice(prefix.length), 'base64');
  if (
    bytes.length < 45 ||
    bytes.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452' ||
    ![bytes.readUInt32BE(16), bytes.readUInt32BE(20)].every((n) => n > 0 && n <= 1024) ||
    bytes.toString('hex', bytes.length - 12) !== '0000000049454e44ae426082'
  ) {
    return;
  }
  return data;
}

interface LocalDetails {
  readonly id: string;
  readonly name?: string;
  readonly version?: string;
  readonly gameVersion?: string;
  readonly icon?: string;
}

/** Reuse the diagnosis inventory. Log text can identify a mod, never a path or a remote image. */
export class CrashModDetails {
  readonly #cache = new Map<string, Promise<LocalDetails | undefined>>();
  #remainingBytes = 64 * 1024 * 1024;
  #remainingIconCharacters = 1024 * 1024;

  constructor(
    private readonly root: string,
    private readonly loader?: string,
  ) {}

  inspect(path: string): Promise<LocalDetails | undefined> {
    const saved = this.#cache.get(path);
    if (saved) {
      return saved;
    }
    if (
      this.#cache.size >= 24 ||
      dirname(path) !== join(this.root, 'mods') ||
      !/\.jar$/i.test(path)
    ) {
      return Promise.resolve(undefined);
    }
    const pending = this.#read(path).catch(() => undefined);
    this.#cache.set(path, pending);
    return pending;
  }

  async #read(path: string): Promise<LocalDetails | undefined> {
    const directory = await lstat(dirname(path));
    if (!directory.isDirectory() || directory.isSymbolicLink()) {
      return;
    }
    const file = await lstat(path);
    if (
      !file.isFile() ||
      file.isSymbolicLink() ||
      file.size > Math.min(this.#remainingBytes, 32 * 1024 * 1024)
    ) {
      return;
    }
    this.#remainingBytes -= file.size;
    const filename = basename(path);
    const mod = await inspectLocalMod(
      path,
      { filename, size: file.size, enabled: true, modifiedAt: file.mtime.toISOString() },
      this.loader,
      { maxIconBytes: 128 * 1024, maxJarBytes: file.size },
    );
    if (mod.id && /^[a-z0-9_.-]{1,120}$/i.test(mod.id)) {
      return {
        id: mod.id.toLowerCase(),
        name: mod.name === filename ? undefined : label(mod.name),
        version: version(mod.version),
        gameVersion: version(mod.gameVersion),
        icon: png(mod.iconDataUrl),
      };
    }
  }

  async describe(
    hints: Iterable<CrashModHint>,
    inventory: CrashModInventory,
    repairIds: ReadonlyMap<string, string>,
  ): Promise<MinecraftCrashMod[]> {
    const unique = new Map<string, Hint>();
    for (const hint of hints) {
      const item = typeof hint === 'string' ? { id: hint } : hint;
      const id = item.id.toLowerCase();
      if (
        !/^[a-z0-9_.-]{1,120}$/.test(id) ||
        /^(minecraft|java|forge|neoforge|fabric-?loader|quilt_loader)$/.test(id)
      ) {
        continue;
      }
      const prev = unique.get(id);
      unique.set(id, {
        id,
        name: label(item.name) ?? prev?.name,
        version: version(item.version) ?? prev?.version,
        missing: item.missing || prev?.missing,
      });
    }
    const mods: MinecraftCrashMod[] = [];
    for (const hint of unique.values()) {
      if (mods.length >= 24) {
        break;
      }
      const id = hint.id;
      const paths =
        inventory.filesById.get(id) ??
        (id === 'fabric' ? inventory.filesById.get('fabric-api') : undefined);
      const name = hint.name ?? (id === 'sodium' ? 'Sodium' : id);
      if (!paths?.length) {
        mods.push({
          id,
          name,
          ...(hint.missing ? { missing: true } : hint.version ? { version: hint.version } : {}),
        });
        continue;
      }
      for (const path of paths) {
        const meta = await this.inspect(path);
        const local =
          meta?.id === id || (meta?.id === 'fabric-api' && id === 'fabric') ? meta : undefined;
        const installed = local?.version ?? (paths.length === 1 ? hint.version : undefined);
        const icon = local?.icon;
        const repairId = repairIds.get(path);
        const includeIcon = icon && icon.length <= this.#remainingIconCharacters;
        if (includeIcon) {
          this.#remainingIconCharacters -= icon.length;
        }
        mods.push({
          id,
          name: local?.name ?? name,
          file: basename(path)
            .replace(/[\p{Cc}\p{Cf}<>]/gu, '')
            .slice(0, 255),
          ...(installed ? { version: installed } : {}),
          ...(includeIcon ? { icon } : {}),
          ...(repairId ? { repairId } : {}),
        });
        if (mods.length >= 24) {
          return mods;
        }
      }
    }
    return mods;
  }
}
