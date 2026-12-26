import { acquireModInstallLock } from './mod-install-lock';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import type { ModInstallRequest, ModProjectType } from '../../shared/mods/mod-contract';
import type { ModrinthClient, ModrinthVersion, ModrinthVersionFile } from './modrinth-client';
import { modrinthDependencies } from './modrinth-dependencies';
import { installResourcePack, type PackFile } from './resource-pack-installer';
import { fileDigest, VerifiedDownloader } from './verified-download';
import { commitModFiles, modFileSnapshots, type ModFileCommit } from './mod-file-transaction';

const maxDependencies = 64;
const targetDirectory: Record<ModProjectType, string> = {
  mod: 'mods',
  modpack: 'mods',
  resourcepack: 'resourcepacks',
  shader: 'shaderpacks',
  datapack: 'datapacks',
};

export interface ModInstallOutcome {
  readonly installed: readonly string[];
  readonly requiredMods?: readonly string[];
}

export class ModInstaller {
  readonly #client: ModrinthClient;
  readonly #downloader: VerifiedDownloader;
  readonly #rootDirectory: string;

  constructor(client: ModrinthClient, rootDirectory: string, fetchImplementation = fetch) {
    if (!isAbsolute(rootDirectory)) {
      throw new TypeError('Mod installation root must be absolute');
    }
    this.#client = client;
    this.#rootDirectory = resolve(rootDirectory);
    this.#downloader = new VerifiedDownloader({
      archiveDirectory: join(this.#rootDirectory, '.replaced-mods'),
      fetchImplementation,
    });
  }

  async install(
    request: ModInstallRequest,
    signal?: AbortSignal,
    onProgress?: (current: number, total: number) => void,
    onFile?: (filename: string) => void,
    commit: ModFileCommit = commitModFiles,
  ): Promise<ModInstallOutcome> {
    const release = acquireModInstallLock(this.#rootDirectory);
    if (!release) {
      throw new Error('Espera a que termine la otra instalación de mods');
    }
    try {
      return await this.#install(request, commit, signal, onProgress, onFile);
    } finally {
      release();
    }
  }

  async #install(
    request: ModInstallRequest,
    commit: ModFileCommit,
    signal?: AbortSignal,
    onProgress?: (current: number, total: number) => void,
    onFile?: (filename: string) => void,
  ): Promise<ModInstallOutcome> {
    if (request.projectType === 'resourcepack') {
      const { files, requiredMods } = await this.#resolvePack(request, signal);
      return installResourcePack({
        root: this.#rootDirectory,
        files,
        loader: request.packModLoader,
        requiredMods,
        downloader: this.#downloader,
        signal,
        onProgress,
        onFile,
      });
    }
    const versions = await this.#resolveVersions(request, signal);
    const installed: string[] = [];
    let completed = 0;
    const files = versions.map((version, index) => {
      const file =
        index === versions.length - 1
          ? (version.files.find((file) => file.primary) ?? version.files[0])
          : (version.files.find((file) => file.filename.toLowerCase().endsWith('.jar')) ??
            version.files.find((file) => file.primary) ??
            version.files[0]);
      if (!file) {
        throw new Error(`Modrinth version has no downloadable file: ${version.id}`);
      }
      return file;
    });
    const total = files.reduce((sum, file) => sum + file.size, 0);
    if (request.projectType === 'mod' && !request.destinationServerId) {
      const root = this.#rootDirectory;
      await mkdir(root, { recursive: true });
      const replaced = await modFileSnapshots(
        root,
        files.map((file) => file.filename),
      );
      const staging = await mkdtemp(join(root, '.battly-modrinth-'));
      const incoming: string[] = [];
      try {
        for (const file of files) {
          signal?.throwIfAborted();
          const name = file.filename;
          onFile?.(name);
          if (
            replaced.has(name) &&
            (await fileDigest(join(root, 'mods', name), 'sha512')) === file.sha512
          ) {
            replaced.delete(name);
          } else {
            await this.#download(file, staging, signal, (current) =>
              onProgress?.(completed + current, total),
            );
            incoming.push(name);
          }
          completed += file.size;
          onProgress?.(completed, total);
          installed.push(name);
        }
        if (incoming.length) {
          await commit({ root, staging, incoming, replaced, signal });
        }
      } finally {
        await rm(staging, { recursive: true, force: true, maxRetries: 3 });
      }
      return { installed: installed.sort((left, right) => left.localeCompare(right)) };
    }
    for (const [index, file] of files.entries()) {
      const root = index === versions.length - 1;
      onFile?.(file.filename);
      const directoryName =
        root && request.projectType === 'datapack' && request.destinationWorld
          ? join('saves', request.destinationWorld, 'datapacks')
          : root
            ? targetDirectory[request.projectType]
            : 'mods';
      await this.#download(file, join(this.#rootDirectory, directoryName), signal, (current) =>
        onProgress?.(completed + current, total),
      );
      completed += file.size;
      onProgress?.(completed, total);
      installed.push(file.filename);
    }
    return { installed: installed.sort((left, right) => left.localeCompare(right)) };
  }

  // A pack targets Minecraft. Only the optional mod installation targets Fabric,
  // NeoForge, etc. Required parent packs still have to resolve as ZIPs.
  async #resolvePack(request: ModInstallRequest, signal?: AbortSignal) {
    const { gameVersion, packModLoader } = request;
    const packs = modrinthDependencies(this.#client, gameVersion, request.loader, signal);
    const mods = packModLoader
      ? modrinthDependencies(this.#client, gameVersion, packModLoader, signal)
      : undefined;
    const files: PackFile[] = [];
    const requiredMods = new Set<string>();
    const visited = new Map<string, string | undefined>();
    const visit = async (
      id: string | null,
      pin: string | null,
      parent: 'root' | 'resourcepack' | 'mod',
    ): Promise<void> => {
      signal?.throwIfAborted();
      const pinned = pin ? await this.#client.version(pin, signal) : undefined;
      const projectId = id ?? pinned?.projectId;
      if (!projectId || (pin && (pinned?.id !== pin || pinned.projectId !== projectId))) {
        throw new Error('No hay versiones compatibles');
      }
      if (visited.has(projectId)) {
        if (pin && visited.get(projectId) !== pin) {
          throw new Error('No hay versiones compatibles');
        }
        return;
      }
      if (visited.size >= maxDependencies) {
        throw new Error('Modrinth dependency limit exceeded');
      }
      const project =
        parent === 'resourcepack' ? await this.#client.project(projectId, signal) : null;
      const type = project ? project.projectType : parent === 'mod' ? 'mod' : 'resourcepack';
      if (type !== 'resourcepack' && type !== 'mod') {
        throw new Error('No hay versiones compatibles');
      }
      const resolver = type === 'mod' ? mods : packs;
      const loader = type === 'mod' ? packModLoader : request.loader;
      const version = pinned ?? (await resolver?.list(projectId))?.[0];
      visited.set(projectId, version?.id);
      if (version && version.projectId !== projectId) {
        throw new Error('No hay versiones compatibles');
      }
      if (
        !version ||
        !loader ||
        !version.gameVersions.includes(gameVersion) ||
        !version.loaders.includes(loader)
      ) {
        if (type === 'mod' && project) {
          requiredMods.add(project.title);
          return;
        }
        throw new Error('No hay versiones compatibles');
      }
      const file = version.files.find((entry) => entry.primary) ?? version.files[0];
      if (!file) {
        throw new Error('No se pudo verificar el archivo');
      }
      const resolved = type === 'mod' && mods ? await mods.forLoader(version) : version;
      for (const dep of resolved.dependencies) {
        if (dep.dependencyType === 'required') {
          await visit(dep.projectId, dep.versionId, type);
        }
      }
      files.push({
        filename: file.filename,
        download: { url: file.url, expectedSize: file.size, expectedSha512: file.sha512 },
        ...(type === 'mod' ? { modName: project?.title ?? version.name } : {}),
      });
    };
    await visit(request.projectId, request.versionId ?? null, 'root');
    return { files, requiredMods };
  }

  async #resolveVersions(
    request: ModInstallRequest,
    signal?: AbortSignal,
  ): Promise<readonly ModrinthVersion[]> {
    const { list, forLoader } = modrinthDependencies(
      this.#client,
      request.gameVersion,
      request.loader,
      signal,
    );
    const root = request.versionId
      ? await this.#client.version(request.versionId, signal)
      : (await list(request.projectId))[0];
    if (!root) {
      throw new Error('No compatible Modrinth version was found');
    }
    if (
      request.projectType === 'datapack' &&
      (root.projectId !== request.projectId ||
        !root.loaders.includes('datapack') ||
        !root.gameVersions.includes(request.gameVersion) ||
        !(root.files.find((file) => file.primary) ?? root.files[0])?.filename
          .toLowerCase()
          .endsWith('.zip'))
    ) {
      throw new Error('No hay versiones compatibles');
    }
    if (request.destinationServerId && root.projectId !== request.projectId) {
      throw new Error('La versión no pertenece al mod seleccionado');
    }
    const resolved: ModrinthVersion[] = [];
    const visited = new Set<string>();
    const visit = async (candidate: ModrinthVersion): Promise<void> => {
      if (visited.has(candidate.id)) {
        return;
      }
      if (request.destinationServerId) {
        if (
          !candidate.gameVersions.includes(request.gameVersion) ||
          !candidate.loaders.includes(request.loader)
        ) {
          throw new Error(
            `El mod ${candidate.name} no es compatible con la versión o loader del servidor.`,
          );
        }
        const project = await this.#client.project(candidate.projectId, signal);
        if (project.serverSide === 'unsupported') {
          throw new Error(
            `${project.title} solo funciona en el cliente y no se puede instalar en el servidor.`,
          );
        }
      }
      if (visited.size >= maxDependencies) {
        throw new Error('Modrinth dependency limit exceeded');
      }
      visited.add(candidate.id);
      const version = request.projectType === 'mod' ? await forLoader(candidate) : candidate;
      for (const dependency of version.dependencies) {
        if (dependency.dependencyType !== 'required') {
          continue;
        }
        let dependencyVersion: ModrinthVersion | undefined;
        if (dependency.versionId) {
          dependencyVersion = await this.#client.version(dependency.versionId, signal);
        } else if (dependency.projectId) {
          dependencyVersion = (await list(dependency.projectId))[0];
        }
        if (!dependencyVersion) {
          throw new Error(
            `Required Modrinth dependency is unavailable: ${dependency.projectId ?? ''}`,
          );
        }
        await visit(dependencyVersion);
      }
      resolved.push(candidate);
    };
    await visit(root);
    return resolved;
  }

  async #download(
    file: ModrinthVersionFile,
    destinationDirectory: string,
    signal?: AbortSignal,
    onProgress?: (current: number, total: number) => void,
  ): Promise<void> {
    await mkdir(destinationDirectory, { recursive: true });
    await this.#downloader.download(
      { url: file.url, expectedSize: file.size, expectedSha512: file.sha512 },
      join(destinationDirectory, file.filename),
      signal,
      onProgress,
    );
  }
}
