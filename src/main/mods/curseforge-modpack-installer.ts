import { readBoundedResponse, readBoundedResponseBytes } from '../network/read-bounded-response';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';

import * as yauzl from 'yauzl';
import { zipEntryStream } from '../minecraft/bypack-archive';
import type { ServerModpackTarget } from './server-modpack-target';

import { normalizeInstanceDraft, type InstanceSummary } from '../../shared/minecraft/instance';
import type { ModpackInstallProgressSink } from '../../shared/mods/modpack-install-contract';
import { writeFileAtomically } from '../files/atomic-file';
import {
  CurseForgeResponseError,
  ModpackNetworkError,
  rejectCurseForgeResponse,
  retryCurseForgeStep,
  withTransferDeadline,
} from './modpack-transfer';

const maximumArchiveBytes = 8 * 1024 ** 3;
const maximumExtractedBytes = 16 * 1024 ** 3;
const maximumEntries = 50_000;
const maximumFiles = 10_000;
const maximumDownloadBytes = 512 * 1024 * 1024;
const maximumIconBytes = 1024 * 1024;

interface CurseForgeFileReference {
  readonly fileId: number;
  readonly projectId: number;
}

interface CurseForgeManifest {
  readonly author: string;
  readonly files: readonly CurseForgeFileReference[];
  readonly loader: string | null;
  readonly loaderVersion: string | null;
  readonly minecraftVersion: string;
  readonly name: string;
  readonly image?: string;
  readonly overrides: string;
  readonly version: string;
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`Invalid CurseForge ${label}`);
  }
  return value as Record<string, unknown>;
}

function own(source: Record<string, unknown>, key: string): unknown {
  return Object.getOwnPropertyDescriptor(source, key)?.value as unknown;
}

function text(value: unknown, label: string, maximum: number, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > maximum) {
    throw new TypeError(`Invalid CurseForge ${label}`);
  }
  return value.trim();
}

function positiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) {
    throw new TypeError(`Invalid CurseForge ${label}`);
  }
  return Number(value);
}

function safeRelativePath(value: string): string {
  const normalized = value.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  if (
    !normalized ||
    /[:\0]/.test(normalized) ||
    normalized.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new TypeError('CurseForge archive contains an unsafe path');
  }
  return normalized;
}

function safeDestination(root: string, relativePath: string): string {
  const destination = resolve(root, ...safeRelativePath(relativePath).split('/'));
  const fromRoot = relative(root, destination);
  if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new TypeError('CurseForge destination escapes the instance');
  }
  return destination;
}

function parseLoader(value: string): {
  readonly loader: string | null;
  readonly version: string | null;
} {
  const normalized = value.toLowerCase();
  for (const loader of ['legacyfabric', 'neoforge', 'fabric', 'forge', 'quilt'] as const) {
    if (!normalized.startsWith(`${loader}-`) && !normalized.startsWith(`${loader}_`)) {
      continue;
    }
    return { loader, version: value.slice(loader.length + 1) || null };
  }
  return { loader: null, version: null };
}

function manifest(value: unknown, server = false): CurseForgeManifest {
  const source = objectValue(value, 'manifest');
  if (own(source, 'manifestType') !== 'minecraftModpack') {
    throw new TypeError('Unsupported CurseForge manifest type');
  }
  const minecraft = objectValue(own(source, 'minecraft'), 'Minecraft metadata');
  const modLoaders = own(minecraft, 'modLoaders');
  if (!Array.isArray(modLoaders) || modLoaders.length > 20) {
    throw new TypeError('Invalid CurseForge mod loaders');
  }
  const loaders = modLoaders as readonly unknown[];
  const preferred =
    loaders.find((entry) => own(objectValue(entry, 'loader'), 'primary') === true) ?? loaders[0];
  const parsedLoader = preferred
    ? parseLoader(text(own(objectValue(preferred, 'loader'), 'id'), 'loader id', 128))
    : { loader: null, version: null };
  if (server && preferred && !parsedLoader.loader) {throw new Error('Battly Servers no admite el modloader de este modpack.');}
  const rawFiles = own(source, 'files');
  if (!Array.isArray(rawFiles) || rawFiles.length > maximumFiles) {
    throw new TypeError('Invalid CurseForge file list');
  }
  const image = own(source, 'image');
  return {
    name: text(own(source, 'name'), 'name', 128),
    image: typeof image === 'string' && image.length <= 4096 ? image.trim() : undefined,
    author: text(own(source, 'author') ?? '', 'author', 128, true),
    version: text(own(source, 'version') ?? '', 'pack version', 128, true),
    minecraftVersion: text(own(minecraft, 'version'), 'Minecraft version', 128),
    loader: parsedLoader.loader,
    loaderVersion: parsedLoader.version,
    overrides: safeRelativePath(text(own(source, 'overrides') ?? 'overrides', 'overrides', 128)),
    files: rawFiles.map((entry) => {
      const file = objectValue(entry, 'file');
      return {
        projectId: positiveInteger(own(file, 'projectID'), 'project id'),
        fileId: positiveInteger(own(file, 'fileID'), 'file id'),
      };
    }),
  };
}

function isDirectory(entry: yauzl.Entry): boolean {
  return entry.fileName.endsWith('/');
}

async function archiveEntries(zip: yauzl.ZipFile, signal?: AbortSignal): Promise<yauzl.Entry[]> {
  if (zip.entryCount > maximumEntries) {throw new TypeError('CurseForge entry limit exceeded');}
  const entries: yauzl.Entry[] = [];
  let bytes = 0;
  for await (const entry of zip.eachEntry()) {
    signal?.throwIfAborted();
    const type = (entry.externalFileAttributes >>> 16) & 0o170000;
    if (type !== 0 && type !== (isDirectory(entry) ? 0o040000 : 0o100000)) {
      throw new TypeError('CurseForge symbolic links are not supported');
    }
    bytes += entry.uncompressedSize;
    if (bytes > maximumExtractedBytes) {throw new TypeError('CurseForge size limit exceeded');}
    entries.push(entry);
  }
  return entries;
}

async function* checkedEntry(zip: yauzl.ZipFile, entry: yauzl.Entry, signal?: AbortSignal): AsyncGenerator<Buffer> {
  signal?.throwIfAborted();
  const stream = await zipEntryStream(zip, entry);
  let checksum = 0;
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    const bytes = chunk as Buffer;
    checksum = crc32(bytes, checksum);
    yield bytes;
  }
  if (checksum !== entry.crc32) {throw new TypeError('Invalid CurseForge archive');}
}

async function readEntry(zip: yauzl.ZipFile, entry: yauzl.Entry, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const bytes of checkedEntry(zip, entry, signal)) {chunks.push(bytes);}
  return Buffer.concat(chunks);
}

function findManifestEntry(entries: readonly yauzl.Entry[]): {
  readonly entry: yauzl.Entry;
  readonly rootPrefix: string;
} | null {
  const candidates = entries.filter(
    (entry) => !isDirectory(entry) && /(?:^|\/)manifest\.json$/i.test(entry.fileName),
  );
  const root = candidates.find((entry) => !entry.fileName.includes('/'));
  if (root) {
    return { entry: root, rootPrefix: '' };
  }
  if (candidates.length !== 1) {
    return null;
  }
  const entry = candidates[0];
  if (!entry) {
    return null;
  }
  const rootPrefix = entry.fileName.slice(0, -'manifest.json'.length);
  return rootPrefix && !rootPrefix.slice(0, -1).includes('/') ? { entry, rootPrefix } : null;
}

async function packIconDataUrl(
  zip: yauzl.ZipFile,
  entries: readonly yauzl.Entry[],
  overridePrefix: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const candidates = entries
    .filter((entry) => {
      if (isDirectory(entry) || entry.uncompressedSize > maximumIconBytes) {
        return false;
      }
      if (!entry.fileName.toLowerCase().startsWith(overridePrefix.toLowerCase())) {
        return false;
      }
      return /(?:^|\/)(?:modpack[-_ ]?icon|icon|logo)\.(?:png|jpe?g|webp)$/i.test(entry.fileName);
    })
    .sort((left, right) => {
      const preferred = (entry: yauzl.Entry): number =>
        /(?:^|\/)modpack[-_ ]?icon\./i.test(entry.fileName) ? 0 : 1;
      return preferred(left) - preferred(right) || left.fileName.length - right.fileName.length;
    });
  for (const entry of candidates) {
    const icon = imageDataUrl(await readEntry(zip, entry, signal));
    if (icon) {return icon;}
  }
  return undefined;
}

function imageDataUrl(bytes: Buffer): string | undefined {
  const signature = bytes.subarray(0, 12).toString('hex');
  const type = signature.startsWith('89504e470d0a1a0a')
    ? 'png'
    : signature.startsWith('ffd8ff')
      ? 'jpeg'
      : signature.startsWith('52494646') && signature.endsWith('57454250') ? 'webp' : undefined;
  return type && `data:image/${type};base64,${bytes.toString('base64')}`;
}

function safeDownloadUrl(value: unknown): string {
  const url = new URL(text(value, 'download URL', 4096));
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !['edge.forgecdn.net', 'media.forgecdn.net', 'mediafilez.forgecdn.net'].includes(url.hostname)
  ) {
    throw new TypeError('Invalid CurseForge download URL');
  }
  // ForgeCDN's legacy edge host redirects to this fixed CDN endpoint.
  // Canonicalize it locally rather than following a server-controlled Location.
  if (url.hostname === 'edge.forgecdn.net') {
    url.hostname = 'mediafilez.forgecdn.net';
  }
  return url.toString();
}

interface CurseForgeDownload {
  readonly filename: string;
  readonly url: string;
  readonly sha1: string;
  readonly size: number;
}

function safeFilename(value: unknown): string {
  const filename = text(value, 'filename', 255);
  // Reject control characters as well as reserved path characters.
  if (
    basename(filename) !== filename ||
    // eslint-disable-next-line no-control-regex -- Los nombres no pueden contener caracteres C0.
    /[\\/:*?"<>|\x00-\x1f]/.test(filename) ||
    /[. ]$/.test(filename) ||
    filename === '.' ||
    filename === '..'
  ) {
    throw new TypeError('Invalid CurseForge filename');
  }
  return filename;
}

function forgeCdnUrl(fileId: number, filename: string): string {
  const id = String(fileId);
  const group = id.slice(0, -3) || '0';
  const tail = String(Number(id.slice(-3)));
  return `https://edge.forgecdn.net/files/${group}/${tail}/${encodeURIComponent(filename)}`;
}

async function responseJson(response: Response): Promise<unknown> {
  const textValue = await readBoundedResponse(
    response,
    2 * 1024 * 1024,
    'CurseForge response is too large',
  );
  return JSON.parse(textValue) as unknown;
}

export interface CurseForgeModpackInstallerOptions {
  readonly apiBaseUrl?: string;
  readonly fetchImplementation?: typeof fetch;
  readonly imageFetchImplementation?: typeof fetch;
  readonly createId?: () => string;
}

export class CurseForgeModpackInstaller {
  readonly #apiBase: URL;
  readonly #createId: () => string;
  readonly #fetch: typeof fetch;
  readonly #imageFetch: typeof fetch;
  readonly #instancesRoot: string;

  constructor(instancesRoot: string, options: CurseForgeModpackInstallerOptions = {}) {
    if (!isAbsolute(instancesRoot)) {
      throw new TypeError('Instances root must be absolute');
    }
    this.#instancesRoot = resolve(instancesRoot);
    this.#fetch = options.fetchImplementation ?? fetch;
    this.#imageFetch = options.imageFetchImplementation ?? fetch;
    this.#createId = options.createId ?? (() => randomUUID().replaceAll('-', '').slice(0, 12));
    this.#apiBase = new URL(options.apiBaseUrl ?? 'https://api.battlylauncher.com/curseforge/');
    const loopback = ['127.0.0.1', 'localhost', '::1'].includes(this.#apiBase.hostname);
    if (
      this.#apiBase.username ||
      this.#apiBase.password ||
      (this.#apiBase.protocol !== 'https:' && !(this.#apiBase.protocol === 'http:' && loopback))
    ) {
      throw new TypeError('CurseForge API base URL must use HTTPS');
    }
  }

  async install(
    archivePath: string,
    signal?: AbortSignal,
    onProgress?: ModpackInstallProgressSink,
    onMetadata?: (instance: InstanceSummary) => Promise<void>,
    server?: ServerModpackTarget,
  ): Promise<InstanceSummary> {
    onProgress?.({
      phase: 'reading',
      current: 0,
      total: 1,
      item: basename(archivePath),
      message: 'Leyendo manifest.json…',
    });
    if (!isAbsolute(archivePath) || !archivePath.toLowerCase().endsWith('.zip')) {
      throw new TypeError('Invalid CurseForge archive path');
    }
    const archiveInfo = await lstat(archivePath);
    if (
      !archiveInfo.isFile() ||
      archiveInfo.isSymbolicLink() ||
      archiveInfo.size > maximumArchiveBytes
    ) {
      throw new TypeError('Invalid CurseForge archive');
    }
    const zip = await yauzl.openPromise(archivePath, { lazyEntries: true, autoClose: false, validateEntrySizes: true });
    try {
      return await this.#installArchive(zip, archivePath, signal, onProgress, onMetadata, server);
    } finally {
      zip.close();
    }
  }

  async #installArchive(
    zip: yauzl.ZipFile,
    archivePath: string,
    signal?: AbortSignal,
    onProgress?: ModpackInstallProgressSink,
    onMetadata?: (instance: InstanceSummary) => Promise<void>,
    server?: ServerModpackTarget,
  ): Promise<InstanceSummary> {
    const entries = await archiveEntries(zip, signal);
    const manifestLocation = findManifestEntry(entries);
    if (!manifestLocation || manifestLocation.entry.uncompressedSize > 2 * 1024 * 1024) {
      throw new TypeError('CurseForge pack has no valid manifest.json');
    }
    const manifestBytes = await readEntry(zip, manifestLocation.entry, signal);
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestBytes.toString('utf8').replace(/^\uFEFF/, '')) as unknown;
    } catch {
      throw new TypeError('CurseForge manifest is not valid JSON');
    }
    const source = objectValue(parsed, 'manifest');
    const isServerPack = Boolean(server && typeof own(source, 'serverPackCreatorVersion') === 'string');
    const pack: CurseForgeManifest = isServerPack
      ? {
          name: text(server?.name ?? basename(archivePath, '.zip'), 'name', 128),
          author: '',
          version: '',
          minecraftVersion: text(own(source, 'minecraftVersion'), 'Minecraft version', 128),
          loader: text(own(source, 'modloader'), 'modloader', 32).toLowerCase(),
          loaderVersion: text(own(source, 'modloaderVersion'), 'loader version', 128),
          overrides: '',
          files: [],
        }
      : manifest(parsed, Boolean(server));
    onProgress?.({
      phase: 'reading',
      current: 1,
      total: 1,
      item: pack.name,
      message: `Manifiesto leído: ${pack.name}`,
    });
    const id = this.#createId();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
      throw new TypeError('Invalid instance id');
    }
    await mkdir(this.#instancesRoot, { recursive: true });
    const staging = join(this.#instancesRoot, `.installing-${id}`);
    const target = join(this.#instancesRoot, id);
    await mkdir(staging);
    try {
      const overridePrefix = isServerPack
        ? manifestLocation.rootPrefix
        : manifestLocation.rootPrefix + pack.overrides + '/';
      const iconDataUrl = server ? undefined :
        await this.#manifestIcon(pack.image, signal) ?? await packIconDataUrl(zip, entries, overridePrefix, signal);
      const draft = normalizeInstanceDraft({
        name: pack.name,
        description: [pack.author && `Por ${pack.author}`, pack.version]
          .filter(Boolean)
          .join(' · '),
        version: pack.minecraftVersion,
        loader: pack.loader,
        loaderVersion: pack.loaderVersion,
        ...(iconDataUrl ? { iconDataUrl } : {}),
      });
      await onMetadata?.({ ...draft, id });
      await server?.checkMetadata({ ...draft, id });
      const overrideEntries = entries.filter(
        (entry) =>
          !isDirectory(entry) &&
          entry.fileName.toLowerCase().startsWith(overridePrefix.toLowerCase()) &&
          (!server || server.acceptPath(safeRelativePath(entry.fileName.slice(overridePrefix.length)))),
      );
      let extracted = 0;
      let lastReported = 0;
      const totalOverrides = Math.max(1, overrideEntries.length);
      const reportEvery = Math.max(1, Math.ceil(totalOverrides / 100));
      let nextOverride = 0;
      const workers = Array.from({ length: Math.min(8, overrideEntries.length) }, async () => {
        try {
          while (nextOverride < overrideEntries.length) {
            signal?.throwIfAborted();
            const entry = overrideEntries[nextOverride++];
            const relativePath = entry.fileName.slice(overridePrefix.length);
            const destination = safeDestination(staging, relativePath);
            await mkdir(dirname(destination), { recursive: true });
            await pipeline(checkedEntry(zip, entry, signal), createWriteStream(destination, { flags: 'wx' }), { signal });
            extracted += 1;
            if (
              extracted === totalOverrides ||
              extracted === 1 ||
              extracted - lastReported >= reportEvery
            ) {
              lastReported = extracted;
              onProgress?.({
                phase: 'extracting',
                current: extracted,
                total: totalOverrides,
                item: relativePath,
                message: `Extrayendo archivos (${extracted}/${totalOverrides})`,
              });
            }
          }
        } catch (error) {
          nextOverride = overrideEntries.length;
          throw error;
        }
      });
      const result = (await Promise.allSettled(workers)).find((worker) => worker.status === 'rejected');
      if (result) {
        throw result.reason;
      }
      signal?.throwIfAborted();
      await this.#downloadFiles(pack.files, staging, signal, onProgress);
      signal?.throwIfAborted();
      await writeFileAtomically(
        join(staging, 'instance.json'),
        `${JSON.stringify(
          {
            ...draft,
            iconDataUrl: undefined,
            curseforge: { manifestType: 'minecraftModpack', files: pack.files },
          },
          null,
          2,
        )}\n`,
      );
      if (iconDataUrl) {
        await writeFileAtomically(
          join(staging, 'icon.png'),
          Buffer.from(iconDataUrl.slice(iconDataUrl.indexOf(',') + 1), 'base64'),
        );
      }
      onProgress?.({
        phase: 'writing',
        current: 1,
        total: 1,
        item: 'instance.json',
        message: 'Guardando la instancia…',
      });
      signal?.throwIfAborted();
      await rename(staging, target);
      onProgress?.({
        phase: 'complete',
        current: 1,
        total: 1,
        item: pack.name,
        message: `${pack.name} instalado correctamente`,
      });
      return { id, ...draft };
    } catch (error) {
      await rm(staging, {
        recursive: true,
        force: true,
        maxRetries: 30,
        retryDelay: 250,
      }).catch(() => undefined);
      throw error;
    }
  }

  async #manifestIcon(image: string | undefined, signal?: AbortSignal): Promise<string | undefined> {
    if (!image) {return undefined;}
    try {
      const url = safeDownloadUrl(image);
      const timeout = AbortSignal.timeout(6000);
      const response = await this.#imageFetch(url, {
        headers: { accept: 'image/png,image/jpeg,image/webp' },
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return undefined;
      }
      return imageDataUrl(await readBoundedResponseBytes(response, maximumIconBytes, 'CurseForge image is too large'));
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  }

  async #downloadFiles(
    files: readonly CurseForgeFileReference[],
    root: string,
    signal?: AbortSignal,
    onProgress?: ModpackInstallProgressSink,
  ): Promise<void> {
    const stop = new AbortController();
    const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    let completed = 0;
    let next = 0;
    const destinations = new Set<string>();
    let firstError: Error | undefined;
    // The catalog has eight transfer slots shared by all clients.
    const workers = Array.from({ length: Math.min(3, files.length) }, async () => {
      while (next < files.length && !active.aborted) {
        const reference = files[next++];
        const report = (name: string, message: string) => {
          onProgress?.({
            phase: 'downloading-files',
            current: completed,
            total: files.length,
            item: name,
            message,
          });
        };
        try {
          const metadata = await this.#resolveDownload(reference, active, report);
          const destination = safeDestination(root, `mods/${metadata.filename}`);
          const key = metadata.filename.toLowerCase();
          if (destinations.has(key)) {
            throw new Error('Duplicate CurseForge destination');
          }
          destinations.add(key);
          const name = metadata.filename;
          await this.#transferFile(metadata, destination, active, report);
          completed++;
          report(name, `Descargado ${name}`);
        } catch (error) {
          firstError ??=
            error instanceof Error ? error : new Error('No se pudo descargar un archivo del ModPack');
          stop.abort();
        }
      }
    });
    await Promise.all(workers);
    signal?.throwIfAborted();
    if (firstError) {
      throw firstError;
    }
  }

  // Worlds supplies a catalog reference and a checksum, never a peer-provided URL or path.
  async installVerifiedFile(
    reference: CurseForgeFileReference & {
      readonly size: number;
      readonly digest: string;
      readonly kind: 'mod' | 'pack';
    },
    destination: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    positiveInteger(reference.projectId, 'project id');
    positiveInteger(reference.fileId, 'file id');
    try {
      const metadata = await this.#resolveDownload(reference, signal);
      if (
        metadata.size !== reference.size ||
        metadata.sha1 !== reference.digest ||
        !metadata.filename.toLowerCase().endsWith(reference.kind === 'mod' ? '.jar' : '.zip')
      ) {
        throw new TypeError('No se pudo verificar el archivo de CurseForge.');
      }
      await this.#transferFile(metadata, destination, signal);
      return true;
    } catch (error) {
      signal.throwIfAborted();
      // Only a catalog/transport failure can fall back to the official file page.
      if (error instanceof CurseForgeResponseError || error instanceof ModpackNetworkError) {
        return false;
      }
      throw error;
    }
  }

  async #resolveDownload(
    reference: CurseForgeFileReference,
    active: AbortSignal,
    report?: (name: string, message: string) => void,
  ): Promise<CurseForgeDownload> {
    const item = `${reference.projectId}/${reference.fileId}`;
    const metadata = await retryCurseForgeStep(
      active,
      {
        timeout: `Se agotó el tiempo de espera al consultar el archivo ${reference.fileId} del proyecto ${reference.projectId} en CurseForge. Vuelve a intentarlo.`,
        interrupted: `Se interrumpió la conexión al consultar el archivo ${reference.fileId} del proyecto ${reference.projectId} en CurseForge. Vuelve a intentarlo.`,
        http: (status) =>
          `No se pudo consultar el archivo ${reference.fileId} del proyecto ${reference.projectId} en CurseForge (HTTP ${status}). Vuelve a intentarlo en unos minutos.`,
      },
      () =>
        withTransferDeadline(active, 75_000, (attempt) => this.#fileMetadata(reference, attempt)),
      (attempt) =>
        report?.(item, `Consultando de nuevo el archivo ${item} en CurseForge (${attempt}/3)`),
    );
    active.throwIfAborted();
    return metadata;
  }

  async #transferFile(
    metadata: CurseForgeDownload,
    destination: string,
    active: AbortSignal,
    report?: (name: string, message: string) => void,
  ): Promise<void> {
    const name = metadata.filename;
    const displayName = name.slice(0, 210);
    report?.(name, `Descargando ${name}`);
    await retryCurseForgeStep(
      active,
      {
        timeout: `Se agotó el tiempo de espera al descargar «${displayName}» de CurseForge. Vuelve a intentarlo.`,
        interrupted: `Se interrumpió la conexión al descargar «${displayName}» de CurseForge. Vuelve a intentarlo.`,
        http: (status) =>
          `No se pudo descargar «${displayName}» de CurseForge (HTTP ${status}). Vuelve a intentarlo en unos minutos.`,
      },
      () =>
        withTransferDeadline(active, 120_000, (attempt, progress) =>
          this.#download(metadata, destination, attempt, progress),
        ),
      (attempt) => report?.(name, `Reintentando ${name} (${attempt}/3)`),
    );
  }

  async #fileMetadata(
    reference: CurseForgeFileReference,
    signal: AbortSignal,
  ): Promise<CurseForgeDownload> {
    const response = await this.#fetch(
      new URL(`mod/${reference.projectId}/file/${reference.fileId}`, this.#apiBase),
      {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal,
      },
    );
    if (!response.ok) {
      return rejectCurseForgeResponse(
        response,
        `CurseForge metadata failed (${response.status}): ${reference.projectId}/${reference.fileId}`,
      );
    }
    const envelope = objectValue(await responseJson(response), 'metadata response');
    const wrapped = objectValue(own(envelope, 'data'), 'metadata data');
    const file = objectValue(own(wrapped, 'data') ?? wrapped, 'file metadata');
    if (own(file, 'id') !== reference.fileId || own(file, 'modId') !== reference.projectId) {
      throw new TypeError('CurseForge file identity mismatch');
    }
    const size = positiveInteger(own(file, 'fileLength'), 'file size');
    if (size > maximumDownloadBytes) {
      throw new TypeError('CurseForge file is too large');
    }
    const hashes = own(file, 'hashes');
    if (!Array.isArray(hashes) || hashes.length > 16) {
      throw new TypeError('Missing CurseForge SHA-1');
    }
    const sha1Entries = hashes
      .map((item) => objectValue(item, 'hash'))
      .filter((item) => own(item, 'algo') === 1);
    if (sha1Entries.length !== 1) {
      throw new TypeError('Missing or ambiguous CurseForge SHA-1');
    }
    const sha1 = own(sha1Entries[0], 'value');
    if (typeof sha1 !== 'string' || !/^[a-f0-9]{40}$/i.test(sha1)) {
      throw new TypeError('Invalid CurseForge SHA-1');
    }
    const filename = safeFilename(own(file, 'fileName'));
    let urlValue = own(file, 'downloadUrl');
    if (typeof urlValue !== 'string' || !urlValue) {
      // CurseForge deliberately returns null for some third-party files even though its CDN
      // artifact is public. The legacy Battly importer silently skipped those files, leaving
      // broken packs. Resolve the canonical ForgeCDN path from the file id and safe filename.
      urlValue = forgeCdnUrl(reference.fileId, filename);
    }
    return { filename, url: safeDownloadUrl(urlValue), sha1: sha1.toLowerCase(), size };
  }

  async #download(
    metadata: CurseForgeDownload,
    destination: string,
    signal: AbortSignal,
    progress: () => void,
  ): Promise<void> {
    const response = await this.#fetch(safeDownloadUrl(metadata.url), {
      redirect: 'error',
      signal,
    });
    if (!response.ok || !response.body) {
      return rejectCurseForgeResponse(
        response,
        `CurseForge download failed (${response.status}): ${metadata.filename}`,
      );
    }
    const length = response.headers.get('content-length');
    if (length !== null && Number(length) !== metadata.size) {
      await response.body.cancel();
      throw new TypeError('CurseForge file size mismatch');
    }
    await mkdir(dirname(destination), { recursive: true });
    const temporary = `${destination}.battly-download`;
    const handle = await open(temporary, 'wx');
    let bytes = 0;
    const digest = createHash('sha1');
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value.byteLength) {
          progress();
        }
        bytes += value.byteLength;
        if (bytes > metadata.size) {
          await reader.cancel();
          throw new Error('CurseForge file is too large');
        }
        digest.update(value);
        await handle.writeFile(value);
      }
      if (bytes !== metadata.size || digest.digest('hex') !== metadata.sha1) {
        throw new TypeError('CurseForge file integrity mismatch');
      }
      await handle.sync();
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      await handle.close();
      await rm(temporary, { force: true });
      throw error;
    } finally {
      reader.releaseLock();
    }
    await handle.close();
    await rename(temporary, destination);
  }
}
