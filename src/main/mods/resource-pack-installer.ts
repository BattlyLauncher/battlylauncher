import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  fileStamp,
  moveRepairFiles,
  safeRepairPath,
  type FileMove,
} from '../minecraft/repair-files';
import { readCrashModIds as readModIds } from '../minecraft/crash-mod-metadata';
import { fileDigest, type VerifiedDownload, type VerifiedDownloader } from './verified-download';

export interface PackFile {
  readonly filename: string;
  readonly download: VerifiedDownload;
  readonly modName?: string;
}

// Different catalogs, versions and renamed JARs can provide the same mod.
// Never enable a disabled mod or replace an existing mod to install a resource pack.
async function installedIds(root: string, signal?: AbortSignal) {
  const directory = join(root, 'mods');
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw error;
    },
  );
  const ids = new Set<string>();
  const jars = entries.filter(
    (entry) => entry.isFile() && /\.(jar|disabledmod)$/i.test(entry.name),
  );
  for (let i = 0; i < jars.length; i += 4) {
    signal?.throwIfAborted();
    const batch = await Promise.all(
      jars.slice(i, i + 4).map((entry) => readModIds(join(directory, entry.name))),
    );
    batch.forEach((identifiers) => identifiers.forEach((id) => ids.add(id)));
  }
  return ids;
}

interface PackInstall {
  root: string;
  files: readonly PackFile[];
  loader?: string;
  requiredMods: ReadonlySet<string>;
  downloader: VerifiedDownloader;
  signal?: AbortSignal;
  onProgress?: (current: number, total: number) => void;
  onFile?: (filename: string) => void;
  beforeCommit?: () => void;
}

/** Stage the complete download before changing either resourcepacks or mods. */
export async function installResourcePack(plan: PackInstall) {
  const { root, files, loader, downloader, signal, onProgress, onFile, beforeCommit } = plan;
  const requiredMods = new Set(plan.requiredMods);
  const total = files.reduce((sum, file) => sum + file.download.expectedSize, 0);
  if (total > 2 * 1024 ** 3) {
    throw new Error('No se pudo verificar el archivo');
  }
  await mkdir(root, { recursive: true });
  const staging = await mkdtemp(join(root, '.battly-pack-'));
  const backup = join(root, '.replaced-mods', randomUUID());
  const moves: FileMove[] = [];
  const paths = new Set<string>();
  const installed: string[] = [];
  let existing: Set<string> | undefined;
  let completed = 0;
  try {
    for (const { filename, download, modName } of files) {
      signal?.throwIfAborted();
      const mod = modName !== undefined;
      if (
        (mod && !loader) ||
        !filename.toLowerCase().endsWith(mod ? '.jar' : '.zip') ||
        // eslint-disable-next-line no-control-regex -- Disallow Windows devices, streams and path components.
        /[<>:"/\\|?*\x00-\x1f]|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\./i.test(filename) ||
        paths.has(filename.toLowerCase())
      ) {
        throw new Error('No se pudo verificar el archivo');
      }
      paths.add(filename.toLowerCase());
      const target = join(root, mod ? 'mods' : 'resourcepacks', filename);
      await safeRepairPath(root, target);
      onFile?.(filename);
      const previous = await fileStamp(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') {
          throw error;
        }
      });
      if (
        previous &&
        (await fileDigest(target, download.expectedSha512 ? 'sha512' : 'sha1')) ===
          (download.expectedSha512 ?? download.expectedSha1)
      ) {
        completed += download.expectedSize;
        onProgress?.(completed, total);
        installed.push(filename);
        continue;
      }
      const path = join(staging, filename);
      await downloader.download(download, path, signal, (bytes) =>
        onProgress?.(completed + bytes, total),
      );
      completed += download.expectedSize;
      if (mod && loader) {
        const ids = await readModIds(path, loader);
        if (!ids.size) {
          throw new Error('No se pudo verificar el archivo');
        }
        existing ??= await installedIds(root, signal);
        if (previous || [...ids].some((id) => existing?.has(id))) {
          requiredMods.add(modName);
          continue;
        }
        for (const id of ids) {
          existing.add(id);
        }
      }
      if (previous) {
        moves.push({ from: target, to: join(backup, filename), stamp: previous });
      }
      moves.push({ from: path, to: target, stamp: await fileStamp(path) });
      installed.push(filename);
    }
    signal?.throwIfAborted();
    beforeCommit?.();
    await moveRepairFiles(root, moves, () => signal?.throwIfAborted());
    return { installed, ...(requiredMods.size ? { requiredMods: [...requiredMods] } : {}) };
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}
