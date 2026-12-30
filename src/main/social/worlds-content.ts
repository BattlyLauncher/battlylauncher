import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { bypackDownloadUrl, bypackPath } from '../../shared/minecraft/bypack';
import {
  worldsContentLimits as limits,
  type WorldsFilePreview,
} from '../../shared/social/battly-worlds-contract';
import { pathExists, readBoundedRegularFile, writeExclusiveAndSync } from '../files/atomic-file';
import { withTransferDeadline } from '../mods/modpack-transfer';
import { VerifiedDownloader } from '../mods/verified-download';

interface FileMetadata extends WorldsFilePreview {
  readonly sha256: string;
  readonly digest: string;
  readonly enabled: boolean;
}

export interface ManualWorldsFile extends FileMetadata {
  readonly manual: true;
  readonly provider: 'curseforge';
  readonly projectId: number;
  readonly fileId: number;
  readonly slug: string;
}

interface DirectWorldsFile extends FileMetadata {
  readonly manual?: never;
  readonly url: string;
}

export type WorldsFile = ManualWorldsFile | DirectWorldsFile;

export interface WorldsContent {
  readonly version: 1 | 2;
  readonly id: string;
  readonly files: readonly WorldsFile[];
}

function invalid(): never {
  throw new Error('La lista de mods y paquetes de recursos de la sala no es válida.');
}

function validateName({ name, kind }: FileMetadata): void {
  if (
    typeof name !== 'string' ||
    name.length > 200 ||
    name.startsWith('.') ||
    /[/\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name) ||
    !name.toLowerCase().endsWith(kind === 'mod' ? '.jar' : '.zip')
  ) {
    invalid();
  }
  try {
    bypackPath(name);
  } catch {
    invalid();
  }
}

function catalogUrl({ url, provider }: DirectWorldsFile): string {
  if (typeof url !== 'string' || url.length > 2048 || /[\\#\p{Cc}]/u.test(url)) {
    invalid();
  }
  try {
    const parsed = new URL(bypackDownloadUrl(url, provider));
    if (
      !parsed.pathname.startsWith(provider === 'modrinth' ? '/data/' : '/files/') ||
      /%(?:2f|5c)/i.test(parsed.pathname)
    ) {
      invalid();
    }
    // ForgeCDN's legacy edge URL redirects to this fixed endpoint.
    if (parsed.hostname === 'edge.forgecdn.net') {
      parsed.hostname = 'mediafilez.forgecdn.net';
    }
    return parsed.href;
  } catch {
    return invalid();
  }
}

export function isWorldsContentId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
}

export function parseWorldsContent(raw: unknown): WorldsContent | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  const { version, id, files } = raw as WorldsContent;
  if (
    (version !== 1 && version !== 2) ||
    !isWorldsContentId(id) ||
    !Array.isArray(files) ||
    !files.length ||
    files.length > limits.files
  ) {
    invalid();
  }
  const seen = new Set<string>();
  let total = 0;
  const checked = files.map((file: WorldsFile): WorldsFile => {
    if (
      !file ||
      (file.kind !== 'mod' && file.kind !== 'pack') ||
      (file.provider !== 'modrinth' && file.provider !== 'curseforge') ||
      typeof file.enabled !== 'boolean' ||
      (file.kind === 'mod' && file.enabled) ||
      typeof file.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(file.sha256) ||
      seen.has(file.sha256) ||
      typeof file.digest !== 'string' ||
      !(file.provider === 'modrinth' ? /^[a-f0-9]{128}$/ : /^[a-f0-9]{40}$/).test(file.digest) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 1 ||
      file.size > limits.fileBytes ||
      (total += file.size) > limits.totalBytes
    ) {
      invalid();
    }
    seen.add(file.sha256);
    validateName(file);
    const { kind, name, size, provider, sha256, digest, enabled } = file;
    if (file.manual !== undefined) {
      if (
        version !== 2 ||
        file.manual !== true ||
        provider !== 'curseforge' ||
        'url' in file ||
        !Number.isSafeInteger(file.projectId) ||
        file.projectId <= 0 ||
        !Number.isSafeInteger(file.fileId) ||
        file.fileId <= 0 ||
        typeof file.slug !== 'string' ||
        !/^[a-z0-9][a-z0-9_-]{0,199}$/i.test(file.slug)
      ) {
        invalid();
      }
      const { projectId, fileId, slug } = file;
      return {
        kind,
        name,
        size,
        provider,
        sha256,
        digest,
        enabled,
        manual: true,
        projectId,
        fileId,
        slug,
      };
    }
    return { kind, name, size, provider, sha256, digest, enabled, url: catalogUrl(file) };
  });
  if (version === 2 && !checked.some((file) => file.manual)) {
    invalid();
  }
  return { version, id, files: checked };
}

function mismatch(): never {
  throw new Error(
    'Los mods o paquetes de recursos de esta instancia no coinciden con los de la sala. Crea una instancia nueva para este mundo.',
  );
}

async function checkDirectory(directory: string): Promise<void> {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    mismatch();
  }
}

export async function identifyWorldsFile(
  path: string,
  candidates: readonly WorldsFile[],
  signal?: AbortSignal,
): Promise<WorldsFile> {
  const info = await lstat(path);
  const possible = candidates.filter((file) => file.size === info.size);
  if (!info.isFile() || info.isSymbolicLink() || !possible.length) {
    mismatch();
  }
  const sha256 = createHash('sha256');
  const sha512 = possible.some((file) => file.provider === 'modrinth')
    ? createHash('sha512')
    : null;
  const sha1 = possible.some((file) => file.provider === 'curseforge') ? createHash('sha1') : null;
  let size = 0;
  for await (const chunk of createReadStream(path, { end: info.size, signal })) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    sha256.update(bytes);
    sha512?.update(bytes);
    sha1?.update(bytes);
  }
  const hash = sha256.digest('hex');
  const found = possible.find((file) => file.sha256 === hash);
  if (
    !found ||
    size !== info.size ||
    (found.provider === 'modrinth' ? sha512 : sha1)?.digest('hex') !== found.digest
  ) {
    mismatch();
  }
  return found;
}

/** Keep the source independent. A file can be replaced while the user is in the browser. */
async function copyVerified(source: string, target: string, file: WorldsFile, signal: AbortSignal) {
  let created = false;
  try {
    const info = await lstat(source);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== file.size) {
      return false;
    }
    const handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = await handle.stat();
      if (current.ino !== info.ino || current.dev !== info.dev || !current.isFile()) {
        return false;
      }
      const output = createWriteStream(target, { flags: 'wx' });
      output.once('open', () => {
        created = true;
      });
      await pipeline(handle.createReadStream({ end: file.size }), output, { signal });
    } finally {
      await handle.close();
    }
    await identifyWorldsFile(target, [file], signal);
    return true;
  } catch (error) {
    signal.throwIfAborted();
    if (created) {
      await unlink(target);
    }
    if (['EEXIST', 'ENOSPC', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw error;
    }
    return false;
  }
}

/** Only called inside InstanceStore's fresh staging directory, after local consent. */
export async function populateWorldsContent(
  content: WorldsContent,
  staging: string,
  signal: AbortSignal,
  progress?: (completed: number) => void,
  localFiles: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  signal.throwIfAborted();
  await checkDirectory(staging);
  await mkdir(join(staging, 'mods'));
  await mkdir(join(staging, 'resourcepacks'));
  const packs = ['vanilla'];
  const downloader = new VerifiedDownloader({
    fetchImplementation: async (input, init) => {
      const response = await fetch(input, { ...init, credentials: 'omit', redirect: 'error' });
      if (response.status !== 200 || response.redirected) {
        await response.body?.cancel();
        throw new Error('El catálogo no ha devuelto el archivo solicitado.');
      }
      return response;
    },
  });
  for (const [index, file] of content.files.entries()) {
    signal.throwIfAborted();
    const mod = file.kind === 'mod';
    // The catalog name is for display only. Match Mobile's collision-free local names.
    const filename = file.sha256 + (mod ? '.jar' : '.zip');
    const target = join(staging, mod ? 'mods' : 'resourcepacks', filename);
    const source = localFiles.get(file.sha256);
    const copied = source && (await copyVerified(source, target, file, signal));
    if (!copied && file.manual) {
      throw new Error(
        'El archivo no coincide con el de la sala. Elige la versión indicada en CurseForge.',
      );
    }
    if (!copied && !file.manual) {
      try {
        await withTransferDeadline(signal, 120_000, (attempt, progress) =>
          downloader.download(
            {
              url: file.url,
              expectedSize: file.size,
              ...(file.provider === 'modrinth'
                ? { expectedSha512: file.digest }
                : { expectedSha1: file.digest }),
            },
            target,
            attempt,
            progress,
          ),
        );
        await identifyWorldsFile(target, [file], signal);
      } catch {
        signal.throwIfAborted();
        throw new Error(`No se pudo descargar o verificar «${file.name}». Vuelve a intentarlo.`);
      }
    }
    if (file.enabled) {
      packs.push('file/' + filename);
    }
    progress?.(index + 1);
  }
  signal.throwIfAborted();
  if (packs.length > 1) {
    await writeExclusiveAndSync(
      join(staging, 'options.txt'),
      'resourcePacks:' + JSON.stringify(packs) + '\n',
    );
  }
  signal.throwIfAborted();
}

async function activePacks(directory: string): Promise<string[]> {
  const options = join(directory, 'options.txt');
  if (!(await pathExists(options))) {
    return [];
  }
  try {
    const text = (await readBoundedRegularFile(options, 1024 ** 2)).toString('utf8');
    const value = /^resourcePacks:(.*)$/m.exec(text)?.[1];
    const packs: unknown = JSON.parse(value ?? '[]');
    if (!Array.isArray(packs) || packs.some((pack) => typeof pack !== 'string')) {
      mismatch();
    }
    return (packs as string[])
      .filter((pack) => pack.startsWith('file/') || /\.zip$/i.test(pack))
      .map((pack) => pack.replace(/^file\//, ''));
  } catch {
    return mismatch();
  }
}

/** Existing installations can use the original catalog names or a player's own names. */
/** A read-only preflight. Compare bytes, not filenames (packs can rename the same mod). */
export async function compareWorldsContent(
  content: WorldsContent,
  directory: string,
  signal?: AbortSignal,
) {
  await checkDirectory(directory);
  const missing: string[] = [];
  let extra = 0;
  for (const kind of ['mod', 'pack'] as const) {
    const folder = join(directory, kind === 'mod' ? 'mods' : 'resourcepacks');
    const expected = content.files.filter((f) => f.kind === kind);
    if (await pathExists(folder)) {
      await checkDirectory(folder);
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        signal?.throwIfAborted();
        if (
          !entry.isFile() ||
          !entry.name.toLowerCase().endsWith(kind === 'mod' ? '.jar' : '.zip')
        ) {
          continue;
        }
        const found = await identifyWorldsFile(join(folder, entry.name), expected, signal).catch(
          () => null,
        );
        signal?.throwIfAborted();
        if (found) {
          expected.splice(expected.indexOf(found), 1);
        } else if (kind === 'mod') {
          extra++;
        }
      }
    }
    missing.push(...expected.map((f) => f.name));
  }
  return { missing, extra };
}

export async function verifyWorldsContent(
  content: WorldsContent,
  directory: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  await checkDirectory(directory);
  const names = new Map<string, string>();
  const active = await activePacks(directory);
  const activeNames = new Set(active);
  const enabled = content.files.filter((file) => file.enabled);
  if (active.length !== enabled.length || activeNames.size !== active.length) {
    mismatch();
  }
  for (const kind of ['mod', 'pack'] as const) {
    const folder = join(directory, kind === 'mod' ? 'mods' : 'resourcepacks');
    const expected = content.files.filter((file) => file.kind === kind);
    // Older hosts also list inactive ZIPs. Verify those inventories as before.
    const activeOnly = kind === 'pack' && expected.every((file) => file.enabled);
    if (!(await pathExists(folder))) {
      if (expected.length) {
        mismatch();
      }
      continue;
    }
    await checkDirectory(folder);
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (activeOnly && !activeNames.has(entry.name)) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        mismatch();
      }
      if (!entry.name.toLowerCase().endsWith(kind === 'mod' ? '.jar' : '.zip')) {
        continue;
      }
      const file = await identifyWorldsFile(join(folder, entry.name), expected, signal);
      names.set(file.sha256, entry.name);
      expected.splice(expected.indexOf(file), 1);
    }
    if (expected.length) {
      mismatch();
    }
  }
  signal?.throwIfAborted();
  if (enabled.some((file, i) => names.get(file.sha256) !== active[i])) {
    mismatch();
  }
}
