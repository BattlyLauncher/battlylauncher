import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readBoundedRegularFile, writeFileAtomically } from '../files/atomic-file';

export interface CachedVersionHandler {
  options: {
    root: string;
    directory?: string;
    cache?: string;
    version: { number: string };
    overrides: { versionJson?: string };
  };
  version?: unknown;
}

/** MCLC only falls back for ENOTFOUND and can hang/throw inside request callbacks.
 * Read its installed metadata before that request path, including its on-disk cache. */
export async function cachedLauncherVersion(
  handler: CachedVersionHandler,
): Promise<Record<string, unknown> | null> {
  const { options } = handler;
  const id = options.version.number;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._+ -]{0,127}$/.test(id)) {
    return null;
  }
  const paths = [
    options.overrides.versionJson,
    join(options.directory ?? join(options.root, 'versions', id), `${id}.json`),
    join(options.root, 'versions', id, `${id}.json`),
    join(options.cache ?? join(options.root, 'cache'), 'json', `${id}.json`),
  ];
  for (const path of paths) {
    if (!path) {
      continue;
    }
    try {
      const value: unknown = JSON.parse(
        (await readBoundedRegularFile(path, 4 * 1024 * 1024)).toString('utf8'),
      );
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        continue;
      }
      const data = value as Record<string, unknown>;
      if (data.id !== id || typeof data.mainClass !== 'string' || !Array.isArray(data.libraries)) {
        continue;
      }
      handler.version = data;
      return data;
    } catch {
      /* Corrupt caches never replace usable installed metadata. */
    }
  }
  return null;
}

interface Handler {
  options: {
    root: string;
    version: { custom?: string; number: string };
    overrides: { assetRoot?: string; assetIndex?: string; url: { resource: string } };
  };
  version: { assetIndex: { url: string; id?: string; sha1?: string } };
  client: { emit(event: string, data: unknown): void };
  isLegacy(): boolean;
  downloadAsync(
    url: string,
    directory: string,
    name: string,
    retry: boolean,
    type: string,
  ): Promise<unknown>;
}

/** Reuse immutable Mojang objects only when their content matches the URL hash. */
export async function reusableMojangObject(url: string, file: string): Promise<boolean> {
  const match =
    /^https:\/\/(?:launcher\.mojang\.com|piston-data\.mojang\.com)\/v1\/objects\/([a-f0-9]{40})\//.exec(
      url,
    );
  if (!match) {
    return false;
  }
  try {
    return (
      createHash('sha1')
        .update(await readFile(file))
        .digest('hex') === match[1]
    );
  } catch {
    return false;
  }
}

type AssetObjects = Record<string, { hash: string; size: number }>;
const indexId = /^[a-zA-Z0-9][a-zA-Z0-9._+ -]{0,127}$/;

async function modernAssetIndex(handler: Handler, directory: string): Promise<AssetObjects> {
  const { overrides, version } = handler.options;
  const metadata = handler.version.assetIndex;
  const id = overrides.assetIndex || metadata.id || version.custom || version.number;
  if (
    typeof id !== 'string' ||
    !indexId.test(id) ||
    (metadata.sha1 && !/^[a-f0-9]{40}$/i.test(metadata.sha1))
  ) {
    throw new Error('Invalid Minecraft asset index');
  }
  // MCLC expands --assetIndex after getAssets. It must name the file we checked,
  // including when the client profile and the vanilla release have different IDs.
  overrides.assetIndex = id;
  const name = `${id}.json`;
  const target = join(directory, name);
  const expected = metadata.sha1?.toLowerCase();
  const read = async (path: string) => {
    const bytes = await readBoundedRegularFile(path, 16 * 1024 ** 2);
    if (expected && createHash('sha1').update(bytes).digest('hex') !== expected) {
      throw new Error('Minecraft asset index verification failed');
    }
    const { objects } = JSON.parse(bytes.toString('utf8')) as { objects: AssetObjects };
    if (!objects || typeof objects !== 'object' || Array.isArray(objects)) {
      throw new Error('Invalid Minecraft asset index');
    }
    return { bytes, objects };
  };
  const cached = await read(target).catch(() => null);
  if (cached) {
    return cached.objects;
  }
  // Older Battly and LabyMod installs saved the same index under the profile or game ID.
  if (expected) {
    for (const alias of new Set([metadata.id, version.custom, version.number])) {
      if (!alias || alias === id || !indexId.test(alias)) {
        continue;
      }
      const previous = await read(join(directory, `${alias}.json`)).catch(() => null);
      if (previous) {
        await writeFileAtomically(target, previous.bytes);
        return previous.objects;
      }
    }
  }
  await mkdir(directory, { recursive: true });
  const stage = await mkdtemp(join(directory, '.asset-index-'));
  try {
    await handler.downloadAsync(metadata.url, stage, name, true, 'asset-json');
    const pending = join(stage, name);
    const index = await read(pending);
    await rename(pending, target);
    return index.objects;
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

/** One index pass, bounded filesystem work, and progress only at visible intervals. */
export async function checkModernAssets(this: Handler): Promise<void> {
  const root = resolve(this.options.overrides.assetRoot || join(this.options.root, 'assets'));
  const entries = Object.values(await modernAssetIndex(this, join(root, 'indexes')));
  let cursor = 0,
    completed = 0,
    last = 0;
  await Promise.all(
    Array.from({ length: Math.min(32, entries.length) }, async () => {
      while (cursor < entries.length) {
        const asset = entries[cursor++];
        if (
          !/^[a-f0-9]{40}$/.test(asset.hash) ||
          !Number.isSafeInteger(asset.size) ||
          asset.size < 0
        ) {
          throw new Error('Invalid Minecraft asset index');
        }
        const directory = join(root, 'objects', asset.hash.slice(0, 2));
        const file = join(directory, asset.hash);
        const metadata = await stat(file).catch(() => null);
        if (!metadata?.isFile() || metadata.size !== asset.size) {
          await this.downloadAsync(
            `${this.options.overrides.url.resource}/${asset.hash.slice(0, 2)}/${asset.hash}`,
            directory,
            asset.hash,
            true,
            'assets',
          );
          const bytes = await readFile(file);
          if (
            bytes.length !== asset.size ||
            createHash('sha1').update(bytes).digest('hex') !== asset.hash
          ) {
            throw new Error('Minecraft asset verification failed');
          }
        }
        completed++;
        if (completed === entries.length || Date.now() - last >= 100) {
          last = Date.now();
          this.client.emit('battly-check', {
            task: completed,
            total: entries.length,
            type: 'assets',
          });
        }
      }
    }),
  );
}
