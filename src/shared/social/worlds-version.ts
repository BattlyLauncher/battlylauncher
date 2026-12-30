import type {
  InstalledPlayVersion,
  PlayVersionLaunchRequest,
} from '../minecraft/play-version-contract';
import type { InstanceSummary } from '../minecraft/instance';
import { neoForgeMinecraftVersion } from '../minecraft/play-version-presentation';

export interface WorldsVersion {
  version: string;
  loader: string;
  loaderVersion: string;
  label: string;
}
const names: Record<string, string> = {
  vanilla: 'Minecraft',
  fabric: 'Fabric',
  legacyfabric: 'Legacy Fabric',
  ornithe: 'Ornithe',
  quilt: 'Quilt',
  forge: 'Forge',
  neoforge: 'NeoForge',
  optifine: 'OptiFine',
};
const game =
  '(?:\\d{2}w\\d{2}[a-z]|(?:1\\.\\d{1,2}|[2-9]\\d\\.\\d{1,2})(?:\\.\\d{1,2})?(?:[- ](?:pre(?:-release)?|rc|snapshot)[- ]?\\d+)?)';

function neoForgeGame(build: string): string | null {
  // Mobile also accepts 26.1.2-15-beta. Keep the original build for the download.
  const dashed = /^((?:2[6-9]|[3-9]\d)\.\d{1,2}(?:\.\d{1,2})?)-\d+(?:-beta)?$/i.exec(build);
  if (dashed) {
    return dashed[1].replace(/^(\d+\.\d+)\.0$/, '$1');
  }
  if (!/^\d{2}\.\d{1,2}\.\d+(?:\.\d+)?(?:-(?:alpha|beta|rc)(?:[.-]?\d+)?)?$/i.test(build)) {
    return null;
  }
  return neoForgeMinecraftVersion(build);
}

/** A custom ID is opaque: never interpret it as a filesystem path or download URL. */
export function isWorldsVersionId(value: string): boolean {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._+ -]{0,95}$/.test(value) &&
    !value.includes('..')
  );
}

export function normalizeWorldsOptiFineBuild(value: string, version: string): string {
  let build = value.replace(/\.jar$/i, '').replace(/^preview[_-]/i, '');
  build = build.replace(/^OptiFine[_ -]*/i, '');
  if (build.startsWith(version)) {
    build = build.slice(version.length).replace(/^[_ -]+/, '');
  }
  return build.replace(/^HD[_ -]*/i, '').replace(/[ -]+/g, '_');
}

/** Parse a room label, not an arbitrary client/modpack title. Unknown labels require selection. */
export function parseWorldsVersion(raw: string): WorldsVersion | null {
  if (typeof raw !== 'string' || raw.length > 128) {
    return null;
  }
  const input = raw
    .trim()
    .replace(/\.jar$/i, '')
    .replace(/^preview[_-](?=OptiFine)/i, '')
    .replace(/\s+/g, ' ')
    .replace(/-OptiFine_OptiFine_/i, '-OptiFine_');
  let version: string, loader: string, loaderVersion: string;
  const fabric = input.match(
    new RegExp(
      `^(?:Minecraft )?(legacyfabric|fabric|quilt|ornithe)-loader-([\\w.+-]+?)-(${game})$`,
      'i',
    ),
  );
  const optifineWords = input.match(
    new RegExp(`^(?:OptiFine )?(${game})[ _-]+(?:OptiFine[ _-]+)?HD[ _-]+([\\w -]+)$`, 'i'),
  );
  const optifinePrefix = input.match(
    new RegExp(`^OptiFine[_-](${game})[_-](?:HD[_-])?([\\w.+-]+)$`, 'i'),
  );
  const neoPrefix = input.match(/^neoforge-(\d{2}\.[\w.+-]+)$/i);
  const forgePrefix = input.match(new RegExp(`^forge-(${game})-(.+)$`, 'i'));
  const forge = input.match(
    new RegExp(`^(?:Minecraft )?(${game})-(neoforge|forge)-?([\\w.+-]+)?$`, 'i'),
  );
  const optifine = input.match(
    new RegExp(`^(?:Minecraft )?(${game})[-_ ]OptiFine(?:[-_]([\\w.+-]+))?$`, 'i'),
  );
  if (optifineWords) {
    version = optifineWords[1];
    loader = 'optifine';
    loaderVersion = optifineWords[2];
  } else if (optifinePrefix) {
    version = optifinePrefix[1];
    loader = 'optifine';
    loaderVersion = optifinePrefix[2];
  } else if (neoPrefix) {
    const detected = neoForgeGame(neoPrefix[1]);
    if (!detected) {
      return null;
    }
    version = detected;
    loader = 'neoforge';
    loaderVersion = neoPrefix[1];
  } else if (fabric) {
    [, loader, loaderVersion, version] = fabric;
  } else if (forgePrefix) {
    version = forgePrefix[1];
    loader = 'forge';
    loaderVersion = forgePrefix[2];
  } else if (forge) {
    version = forge[1];
    loader = forge[2];
    loaderVersion = forge[3] || '';
  } else if (optifine) {
    version = optifine[1];
    loader = 'optifine';
    loaderVersion = optifine[2] || '';
  } else {
    const label = input.match(
      new RegExp(
        `^(?:(Minecraft|Vanilla|Legacy ?Fabric|Fabric|Quilt|Ornithe|NeoForge|Forge|OptiFine)[: -]+)?(${game})(?:[ -]+(Legacy ?Fabric|Fabric|Quilt|Ornithe|NeoForge|Forge|OptiFine))?(?: \\(([\\w.+_-]+)\\))?$`,
        'i',
      ),
    );
    if (!label) {
      return null;
    }
    version = label[2];
    loader = (label[3] || label[1] || 'vanilla').replace(/ /g, '').toLowerCase();
    loaderVersion = label[4] || '';
    if (loader === 'minecraft') {
      loader = 'vanilla';
    }
  }
  loader = loader.toLowerCase();
  if (loader === 'optifine') {
    loaderVersion = normalizeWorldsOptiFineBuild(loaderVersion, version);
  }
  version = version
    .toLowerCase()
    .replace(/ pre(?:-release)? ?/, '-pre-')
    .replace(/ rc ?/, '-rc');
  if (loader === 'forge' && loaderVersion && !loaderVersion.startsWith(version + '-')) {
    loaderVersion = version + '-' + loaderVersion;
  }
  if (loader === 'neoforge' && loaderVersion) {
    const detected = neoForgeGame(loaderVersion);
    // Older PC rooms advertised Minecraft 1.21 as 1.21.0 for NeoForge 21.0.x.
    if (detected && version === detected + '.0') {
      version = detected;
    }
  }
  return {
    version,
    loader,
    loaderVersion,
    label: `${names[loader]} ${version}${loaderVersion ? ` (${loaderVersion})` : ''}`,
  };
}

export function matchesWorldsVersion(instance: InstanceSummary, target: WorldsVersion): boolean {
  const detected = parseWorldsVersion(instance.version);
  const version = detected?.version || instance.version.toLowerCase();
  const loader = (instance.loader || detected?.loader || 'vanilla').toLowerCase();
  let build = instance.loaderVersion || detected?.loaderVersion || '';
  if (loader === 'forge' && build && !build.startsWith(version + '-')) {
    build = version + '-' + build;
  }
  if (loader === 'optifine') {
    build = normalizeWorldsOptiFineBuild(build, version);
  }
  return (
    version === target.version &&
    loader === target.loader &&
    (!target.loaderVersion || build.toLowerCase() === target.loaderVersion.toLowerCase())
  );
}

/** Compare the running game with the room in the same direction as a join.
 * Matching the version does not imply the mod files match. */
export function runningWorldsVersionMatches(gameId: string, roomId: string): boolean {
  try {
    const room = parseWorldsVersion(worldsVersionId(roomId));
    const game = parseWorldsVersion(worldsVersionId(gameId));
    if (!room || !game || game.version !== room.version) {
      return false;
    }
    return (
      room.loader === 'vanilla' ||
      (room.loader === game.loader &&
        (room.loaderVersion === 'latest' || room.loaderVersion === game.loaderVersion))
    );
  } catch {
    // User-defined version labels can be opaque to this build.
    return false;
  }
}

/** IDs consumed by Mobile's VersionResolver and MinecraftDownloader, never display labels. */
export function worldsVersionId(raw: string): string {
  // The overlay sees the installed profile ID, while Battly Client sends the game ID.
  const nativeClient = /^battly(?:-client)?[- ](\d+\.\d+(?:\.\d+)?)$/i.exec(raw);
  if (nativeClient) {
    return nativeClient[1];
  }
  const v = parseWorldsVersion(raw);
  if (!v && isWorldsVersionId(raw)) {
    return raw;
  }
  if (!v) {
    throw new Error(
      'No se reconoce la versión del mundo. Selecciona una versión de Minecraft válida.',
    );
  }
  const build = v.loaderVersion === 'latest' ? '' : v.loaderVersion;
  switch (v.loader) {
    case 'vanilla':
      return v.version;
    case 'fabric':
    case 'legacyfabric':
    case 'quilt':
    case 'ornithe':
      return build ? `${v.loader}-loader-${build}-${v.version}` : `${v.version}-${v.loader}`;
    case 'forge':
      return `${v.version}-forge${build ? '-' + build.replace(v.version + '-', '') : ''}`;
    case 'neoforge':
      // Only omit the explicit game ID when the receiver can recover it exactly.
      if (build && neoForgeGame(build) === v.version) {
        return `neoforge-${build}`;
      }
      return `${v.version}-neoforge${build ? '-' + build : ''}`;
    case 'optifine':
      return `${v.version}-OptiFine${build ? '_HD_' + build : ''}`;
    default:
      throw new Error('Cargador no reconocido');
  }
}

export function findWorldsPlayVersion(
  raw: string,
  installed: readonly InstalledPlayVersion[],
): InstalledPlayVersion | undefined {
  const target = parseWorldsVersion(raw);
  return (
    installed.find((entry) => entry.id === raw) ||
    (target
      ? installed.find((entry) => {
          const parsed = parseWorldsVersion(entry.id);
          const loader = entry.custom ? parsed?.loader || entry.loader : entry.loader;
          const version = parsed?.version || entry.version;
          let build = entry.loaderVersion || parsed?.loaderVersion || '';
          if (loader === 'forge' && build && !build.startsWith(version + '-')) {
            build = version + '-' + build;
          }
          if (loader === 'optifine') {
            build = normalizeWorldsOptiFineBuild(build, version);
          }
          return (
            version === target.version &&
            loader === target.loader &&
            (!target.loaderVersion || build.toLowerCase() === target.loaderVersion.toLowerCase())
          );
        })
      : undefined)
  );
}
export function worldsPlayRequest(
  raw: string,
  installed: readonly InstalledPlayVersion[],
  address: string,
): PlayVersionLaunchRequest {
  const entry = findWorldsPlayVersion(raw, installed),
    target = parseWorldsVersion(raw) || (entry ? parseWorldsVersion(entry.id) : null);
  if (!target && !entry) {
    throw new Error('No se reconoce esta versión. Selecciona una versión instalada.');
  }
  const connection = address.match(/^127\.0\.0\.1:(\d{1,5})$/);
  if (address && !connection) {
    throw new Error('La dirección de la sala no es válida');
  }
  return {
    version: target?.version || entry!.version,
    custom: Boolean(entry?.custom && !target),
    customVersion: entry?.custom && !target ? entry.id : '',
    installedVersionId: entry && (entry.custom || target?.loader === 'optifine') ? entry.id : '',
    loader: target?.loader || entry!.loader,
    loaderVersion: target?.loaderVersion || entry?.loaderVersion || 'latest',
    requiredJavaVersion: entry?.requiredJavaVersion || '',
    safeMode: false,
    directConnect: connection ? { host: '127.0.0.1', port: Number(connection[1]) } : null,
  };
}
