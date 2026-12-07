import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readBoundedRegularFile, writeFileAtomically } from '../files/atomic-file';
import { readBoundedResponseBytes } from '../network/read-bounded-response';
import type { MinecraftLaunchEventSink, MinecraftLaunchOptions } from './launcher-adapter';
import type { LoaderBuildService } from './loader-build-service';
import { OfficialVersionMetadata } from './official-version-metadata';

export const ornitheCatalog = 'https://meta.ornithemc.net/v3/versions/gen2';
const profileLimit = 1024 * 1024;
const jarLimit = 64 * 1024 * 1024;
const versionPart = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/;
const mavenPart = '[a-zA-Z0-9][a-zA-Z0-9._+-]*';
const coordinate = new RegExp(`^${mavenPart}:${mavenPart}:${mavenPart}$`);
const repositories = new Set([
  'https://maven.fabricmc.net/',
  'https://maven.ornithemc.net/releases/',
  'https://libraries.minecraft.net/',
]);
const entrypoints = new Set([
  'net.fabricmc.loader.impl.launch.knot.KnotClient',
  'net.fabricmc.loader.launch.knot.KnotClient',
]);
const metadata = new OfficialVersionMetadata();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function profile(value: unknown, minecraft: string, id: string) {
  if (
    !isRecord(value) ||
    (value.inheritsFrom !== minecraft && value.inheritsFrom !== `${minecraft}-vanilla`) ||
    typeof value.mainClass !== 'string' ||
    !entrypoints.has(value.mainClass) ||
    !Array.isArray(value.libraries) ||
    value.libraries.length < 1 ||
    value.libraries.length > 64 ||
    !isRecord(value.arguments) ||
    !Array.isArray(value.arguments.jvm) ||
    value.arguments.jvm.some(
      (argument) => argument !== '-Dfabric.fixPackageAccess=true' &&
        argument !== `-Dfabric.gameVersion=${minecraft}`,
    )
  ) {
    throw new TypeError('Invalid Ornithe profile');
  }
  const libraries = value.libraries.map((library: unknown) => {
    if (
      !isRecord(library) ||
      typeof library.name !== 'string' ||
      library.name.length > 240 ||
      !coordinate.test(library.name) ||
      typeof library.url !== 'string' ||
      !repositories.has(library.url)
    ) {
      throw new TypeError('Invalid Ornithe library');
    }
    return { name: library.name, url: library.url };
  });
  return {
    id,
    inheritsFrom: minecraft,
    mainClass: value.mainClass,
    arguments: { jvm: value.arguments.jvm as string[], game: [] },
    libraries,
  };
}

async function download(url: string, limit: number, fetcher: typeof fetch): Promise<Buffer> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(30_000), redirect: 'error' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Ornithe: HTTP ${response.status}`);
  }
  return readBoundedResponseBytes(response, limit);
}

async function ensureBase(root: string, minecraft: string, fetcher: typeof fetch): Promise<void> {
  const directory = join(root, 'versions', minecraft);
  const manifestPath = join(directory, `${minecraft}.json`);
  const readManifest = () => readBoundedRegularFile(manifestPath, profileLimit)
    .then((bytes) => JSON.parse(bytes.toString('utf8')) as unknown);
  let base = await readManifest().catch(() => undefined);
  if (!isRecord(base) || base.id !== minecraft || !isRecord(base.downloads)) {
    await metadata.refresh(root, minecraft);
    base = await readManifest();
  }
  const client = isRecord(base) && isRecord(base.downloads) ? base.downloads.client : undefined;
  if (
    !isRecord(client) ||
    typeof client.url !== 'string' ||
    typeof client.sha1 !== 'string' ||
    !/^[a-f0-9]{40}$/.test(client.sha1)
  ) {
    throw new TypeError('Invalid Minecraft client metadata for Ornithe');
  }
  const url = new URL(client.url);
  if (
    !['https://piston-data.mojang.com', 'https://launcher.mojang.com'].includes(url.origin) ||
    url.username || url.password || url.pathname !== `/v1/objects/${client.sha1}/client.jar`
  ) {
    throw new TypeError('Invalid Minecraft client URL for Ornithe');
  }
  const jar = join(directory, `${minecraft}.jar`);
  const hash = (bytes: Buffer) => createHash('sha1').update(bytes).digest('hex');
  const installed = await readBoundedRegularFile(jar, jarLimit).catch(() => undefined);
  if (installed && hash(installed) === client.sha1) {
    return;
  }
  const bytes = await download(url.href, jarLimit, fetcher);
  if (hash(bytes) !== client.sha1) {
    throw new Error('Minecraft client integrity check failed');
  }
  await writeFileAtomically(jar, bytes);
}

export async function prepareOrnithe(
  options: MinecraftLaunchOptions,
  catalog: LoaderBuildService,
  emit: MinecraftLaunchEventSink,
  fetcher: typeof fetch = fetch,
): Promise<MinecraftLaunchOptions> {
  const loader = options.core?.loader;
  if (loader?.type !== 'ornithe' || !loader.enabled) {
    return options;
  }
  const minecraft = options.version.id;
  if (!versionPart.test(minecraft)) {
    throw new TypeError('Invalid Minecraft version for Ornithe');
  }
  let build = loader.build;
  if (build === 'latest' || build === 'recommended') {
    const { builds } = await catalog.list('ornithe', minecraft);
    build = (builds.find((entry) => entry.isStable) ?? builds[0])?.version ?? '';
  }
  if (!versionPart.test(build)) {
    throw new TypeError('Invalid Ornithe loader version');
  }
  const id = `ornithe-loader-${build}-${minecraft}`;
  if (id.length > 128) {
    throw new TypeError('Ornithe profile identifier is too long');
  }
  const path = join(options.root, 'versions', id, `${id}.json`);
  emit({ type: 'phase', phase: 'loader' });
  await ensureBase(options.root, minecraft, fetcher);
  let cached = false;
  try {
    const bytes = await readBoundedRegularFile(path, profileLimit);
    profile(JSON.parse(bytes.toString('utf8')), minecraft, id);
    cached = true;
  } catch {
    // Missing or incomplete profiles can be rebuilt from the official catalog.
  }
  if (!cached) {
    const url = `${ornitheCatalog}/fabric-loader/${encodeURIComponent(minecraft)}/${encodeURIComponent(build)}/profile/json`;
    const bytes = await download(url, profileLimit, fetcher);
    const value = profile(JSON.parse(bytes.toString('utf8')), minecraft, id);
    await writeFileAtomically(path, JSON.stringify(value));
  }
  return {
    ...options,
    engine: 'minecraft-launcher-core',
    core: undefined,
    version: { ...options.version, customId: id },
  };
}
