import { neoForgeMinecraftVersion } from '../minecraft/play-version-presentation';

/** Hide Minecraft's default port in status text without changing connection addresses. */
export function formatPresenceServer(text: string): string {
  return text.replace(/:25565(?=$|[\s,;·)\]])/gu, '');
}

const gameVersion = String.raw`(?:1\.\d+(?:\.\d+)?|(?:2[6-9]|[3-9]\d)\.\d+(?:\.\d+)?)(?:-(?:pre|rc|snapshot)-?\d+)?|\d{2}w\d{2}[a-z]`;
const loaders = String.raw`legacy[ -]?fabric|neoforge|optifine|minecraft|fabric|quilt|forge|vanilla|ornithe|labymod|horizon`;
const versionOnly = new RegExp(`^(${gameVersion})(?:\\s+\\([^)]+\\))?$`, 'i');
const loaderFirst = new RegExp(`^(${loaders})[ _-]+(${gameVersion})(?:\\s+\\([^)]+\\))?$`, 'i');
const gameFirst = new RegExp(`^(${gameVersion})[ _-]+(${loaders})(?:[-_][\\w.+-]+)?$`, 'i');
const legacyForgeId = new RegExp(`^(${gameVersion})-(forge)\\1-\\d+(?:\\.\\d+)+$`, 'i');
const forgeId = new RegExp(`^(forge)-(${gameVersion})-\\d+(?:\\.\\d+)+$`, 'i');
const loaderId = new RegExp(
  `^(legacyfabric|fabric|quilt|ornithe)-loader-\\d+\\.\\d+(?:\\.\\d+)?(?:-[a-z]+[\\d.]*)?-(${gameVersion})$`,
  'i',
);

export function parseMinecraftPresence(text: string): { loader: string; version: string } | null {
  // Some launchers prefix the installed ID (including its loader) with Minecraft.
  const value = text.trim().replace(/^minecraft\s+/i, '');
  const vanilla = versionOnly.exec(value);
  if (vanilla) {
    return { loader: 'vanilla', version: vanilla[1] };
  }
  const neoForgeId = /^neoforge[ _-]+(\d{2}\.\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)$/i.exec(value);
  const neoForgeGame = neoForgeId && neoForgeMinecraftVersion(neoForgeId[1]);
  if (neoForgeGame) {
    return { loader: 'neoforge', version: neoForgeGame };
  }
  const prefixed = loaderFirst.exec(value) ?? loaderId.exec(value) ?? forgeId.exec(value);
  const suffixed = prefixed ? null : (gameFirst.exec(value) ?? legacyForgeId.exec(value));
  const loader = (prefixed?.[1] ?? suffixed?.[2])?.toLowerCase().replace(/[ -]/g, '');
  const version = prefixed?.[2] ?? suffixed?.[1];
  if (!loader || !version) {
    return null;
  }
  return { loader: loader === 'minecraft' ? 'vanilla' : loader, version };
}

export function formatPresenceVersion(text: string): string {
  const names: Record<string, string> = {
    fabric: 'Fabric',
    legacyfabric: 'Legacy Fabric',
    quilt: 'Quilt',
    forge: 'Forge',
    neoforge: 'NeoForge',
    optifine: 'OptiFine',
    vanilla: 'Minecraft',
    minecraft: 'Minecraft',
  };
  return text.replace(
    /\b(?:legacyfabric|neoforge|optifine|minecraft|fabric|quilt|forge|vanilla)\b/gi,
    (name) => names[name.toLowerCase()],
  );
}
