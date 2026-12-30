import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { bypackPath } from '../../shared/minecraft/bypack';
import { worldsContentLimits as limits } from '../../shared/social/battly-worlds-contract';
import { pathExists, readBoundedRegularFile } from '../files/atomic-file';
import { curseForgeFingerprint } from '../minecraft/bypack-sources';

interface HostFile {
  kind: 'mod' | 'pack';
  enabled: boolean;
  size: number;
  sha256: string;
  sha512: string;
  sha1: string;
  fingerprint: number;
}

export interface WorldsHostInventory {
  sharedContent: { version: 1; files: HostFile[] };
  // Only for identifying a rejected file by index in the local UI.
  names: string[];
}

interface Candidate {
  name: string;
  path: string;
  info: Stats;
  kind: HostFile['kind'];
  order: number;
}

export class InventoryError extends Error {}

// Paths and file names stay local, including when a limit is reported by the API.
export const inventoryLimitError = {
  count: () =>
    new InventoryError(
      `Hay más de ${limits.files} archivos entre los mods y los paquetes de recursos activos.`,
    ),
  file: (name: string) =>
    new InventoryError(
      `«${name}» supera el límite de ${limits.fileBytes / 1024 ** 2} MB por archivo.`,
    ),
  total: () =>
    new InventoryError(
      `Los mods y los paquetes de recursos activos superan el límite de ${limits.totalBytes / 1024 ** 3} GB en total.`,
    ),
};

function invalid(name: string): never {
  throw new InventoryError(
    `No se pudo verificar «${name}». Comprueba el archivo y vuelve a intentarlo.`,
  );
}

async function checkDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new TypeError('No se pudo leer el archivo.');
  }
}

async function packOrder(directory: string): Promise<Map<string, number>> {
  const enabled = new Map<string, number>();
  const options = join(directory, 'options.txt');
  if (!(await pathExists(options))) {
    return enabled;
  }
  try {
    const text = (await readBoundedRegularFile(options, 1024 ** 2)).toString('utf8');
    const line = /^resourcePacks:(.*)$/m.exec(text);
    if (line) {
      const packs: unknown = JSON.parse(line[1]);
      if (!Array.isArray(packs)) {
        invalid('options.txt');
      }
      for (const id of packs) {
        if (typeof id !== 'string') {
          invalid('options.txt');
        }
        const name = id.startsWith('file/') ? id.slice(5) : id;
        if (!enabled.has(name)) {
          enabled.set(name, enabled.size);
        }
      }
    }
    return enabled;
  } catch {
    return invalid('options.txt');
  }
}

async function candidates(directory: string, signal: AbortSignal): Promise<Candidate[]> {
  await checkDirectory(directory);
  const enabled = await packOrder(directory);
  const files: Candidate[] = [];
  let total = 0;
  for (const folder of ['mods', 'resourcepacks']) {
    const root = join(directory, folder);
    const mod = folder === 'mods';
    if (!(await pathExists(root))) {
      continue;
    }
    await checkDirectory(root);
    for await (const entry of await opendir(root)) {
      signal.throwIfAborted();
      const name = entry.name;
      if (name.startsWith('.')) {
        continue;
      }
      const order = mod ? -1 : (enabled.get(name) ?? -1);
      if (mod ? !name.toLowerCase().endsWith('.jar') : order < 0) {
        continue;
      }
      // Only local directory entries become paths. options.txt controls ordering, never paths.
      bypackPath(name);
      if (name.length > 200 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)) {
        throw new TypeError('No se pudo leer el archivo.');
      }
      const path = join(root, name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) {
        invalid(name);
      }
      if (order >= 0 && (info.isDirectory() || !name.toLowerCase().endsWith('.zip'))) {
        throw new InventoryError(
          `Comprime el paquete «${name}» en ZIP o desactívalo antes de compartir el mundo.`,
        );
      }
      if (info.isDirectory()) {
        continue;
      }
      if (!info.isFile() || !info.size) {
        invalid(name);
      }
      total += info.size;
      if (files.length >= limits.files) {
        throw inventoryLimitError.count();
      }
      if (info.size > limits.fileBytes) {
        throw inventoryLimitError.file(name);
      }
      if (total > limits.totalBytes) {
        throw inventoryLimitError.total();
      }
      files.push({ name, path, info, kind: mod ? 'mod' : 'pack', order });
    }
  }
  // Keep the active stack in Minecraft's order and the mod list deterministic.
  return files.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'mod' ? -1 : 1;
    }
    return a.order - b.order || (a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
  });
}

function unchanged(before: Stats, after: Stats): boolean {
  return (
    after.isFile() &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  );
}

async function identify(file: Candidate, signal: AbortSignal): Promise<HostFile> {
  const { path, info, name, kind, order } = file;
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!unchanged(info, await handle.stat())) {
      invalid(name);
    }
    const sha256 = createHash('sha256');
    const sha512 = createHash('sha512');
    const sha1 = createHash('sha1');
    // Both passes use this descriptor. Hash the raw bytes while counting the fingerprint bytes.
    const fingerprint = await curseForgeFingerprint(handle, {
      size: info.size,
      signal,
      onData(chunk) {
        sha256.update(chunk);
        sha512.update(chunk);
        sha1.update(chunk);
      },
    });
    if (!unchanged(info, await handle.stat()) || !unchanged(info, await lstat(path))) {
      invalid(name);
    }
    return {
      kind,
      enabled: order >= 0,
      size: info.size,
      sha256: sha256.digest('hex'),
      sha512: sha512.digest('hex'),
      sha1: sha1.digest('hex'),
      fingerprint,
    };
  } finally {
    await handle.close();
  }
}

export async function scanWorldsContent(
  directory: string,
  signal: AbortSignal,
): Promise<WorldsHostInventory> {
  signal.throwIfAborted();
  try {
    if (!isAbsolute(directory)) {
      throw new TypeError('No se pudo leer el archivo.');
    }
    const files: HostFile[] = [];
    const names: string[] = [];
    const seen = new Set<string>();
    for (const candidate of await candidates(directory, signal)) {
      signal.throwIfAborted();
      const file = await identify(candidate, signal).catch(() => invalid(candidate.name));
      if (seen.has(file.sha256)) {
        throw new InventoryError(
          `El archivo «${candidate.name}» está duplicado. Deja una sola copia.`,
        );
      }
      seen.add(file.sha256);
      files.push(file);
      names.push(candidate.name);
    }
    signal.throwIfAborted();
    return { sharedContent: { version: 1, files }, names };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof InventoryError) {
      throw error;
    }
    throw new Error(
      'No se pudo leer el contenido de la partida. Revisa los permisos y evita los enlaces simbólicos.',
      { cause: error },
    );
  }
}
