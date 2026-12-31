import { LaunchModDuplicatesError } from './launch-mod-preflight';
import { inspectLaunchFailure } from './launch-diagnostics';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  directoryStamp,
  fileStamp,
  isInside,
  moveExclusive,
  moveRepairFiles,
  requireAbsent,
  safeRepairPath,
  type FileMove,
} from './repair-files';
import { acquireModInstallLock, isModInstallLocked } from '../mods/mod-install-lock';
import { commitModFiles, type ModFileCommit } from '../mods/mod-file-transaction';
import { redactSupportText } from '../diagnostics/redaction';
import {
  CrashRepairHistory,
  type RepairFile,
  type RepairRecord,
  type RepairUndo,
} from './crash-repair-history';
import { readBoundedRegularFile } from '../files/atomic-file';
import { isProtectedDataPath } from '../storage/protected-data';
import { copyFile, lstat, mkdir, open, readdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { freemem, totalmem } from 'node:os';
import { readCrashModInventory } from './crash-mod-inventory';
import { mixinInventoryStamp, readMixinEvidence, resolveMixinConflict } from './mixin-conflicts';
import { CrashModDetails, dependencyModHints, type CrashModHint } from './crash-mod-details';
import { inspectLocalMod } from '../mods/local-mod-compatibility';
import { fabricNamespaceContext } from './fabric-crash-context';
import {
  analyzeDependencyFacts,
  planDependencySolutions,
  dependencyRuntime,
  dependencyEngineVersion,
} from './dependency-intelligence';
import {
  additionalDiagnostics,
  normalizeDiagnosticText,
  optiFineStartupExit,
  rankDiagnostics,
  diagnosticFingerprint,
} from './local-crash-diagnostics';

import type {
  MinecraftCrashEvidence,
  MinecraftCrashIssue,
  MinecraftCrashRepair,
  MinecraftCrashRepairHistoryEntry,
  MinecraftCrashRepairResult,
  MinecraftCrashReport,
  MinecraftCrashSource,
} from '../../shared/minecraft/crash-report-contract';
import type { MinecraftLaunchExit } from './launcher-adapter';
import type { InstanceStore } from './instance-store';
import type { SettingsStore } from '../settings/settings-store';
import { normalizeInstanceDraft } from '../../shared/minecraft/instance';
import { isMinecraftGracefulShutdownMessage } from '../../shared/minecraft/launch-contract';
import {
  detectSodiumDriverFailure,
  sodiumDriverDescription,
  type SodiumDriverFailure,
} from '../../shared/minecraft/sodium-driver';

const maximumSourceBytes = 2 * 1024 * 1024;
const maximumCombinedCharacters = 180_000;
const maximumEvidenceLineCharacters = 420;

// Forge can display its loading error screen and then exit with code zero.
// Ordinary ERROR lines (for example Realms authentication) are not fatal evidence.
const fatalFailurePattern =
  /---- Minecraft Crash Report ----|Crash report saved to\b|ModLoadingException:|java\.lang\.Exception: Mod Loading has failed|\[[^\r\n]*?FATAL\][^\r\n]*Error during pre-loading phase/i;
const exhaustedHeapPattern = /Java heap space|GC overhead limit exceeded/i;
const fatalHeapExhaustionPattern =
  /(?:Caused by:|Exception in thread "[^"\r\n]+")\s+(?:java\.lang\.)?OutOfMemoryError:\s*(?:Java heap space|GC overhead limit exceeded)/i;
const heapReservationPattern =
  /Could not reserve enough space|(?:Could not|Unable to) allocate [^\r\n]*\b(?:Java|object) heap/i;
const invalidHeapSizePattern =
  /Invalid (?:initial|minimum|maximum) heap size|Too small (?:initial|minimum|maximum) heap|(?:Initial|Minimum) heap size set to a larger value than the maximum heap size|Incompatible (?:initial|minimum) and maximum heap sizes/i;

type RepairOperation =
  | { readonly kind: 'adjust-memory'; readonly maximumGb: number }
  | { readonly kind: 'disable-mod'; readonly path: string; readonly mixinStamp?: string }
  | {
      readonly kind: 'install-mod-dependency';
      readonly dependencyId: string;
      readonly owners: readonly string[];
      readonly requiredVersion: string;
      readonly gameVersion: string;
      readonly loader: string;
    }
  | { readonly kind: 'resolve-mod-conflict'; readonly paths: readonly string[] }
  | { readonly kind: 'quarantine-file'; readonly path: string }
  | { readonly kind: 'remove-jvm-argument'; readonly argument: string }
  | { readonly kind: 'install-mesa' };

interface StoredRepair extends MinecraftCrashRepair {
  readonly operation: RepairOperation;
  readonly restored?: { directoryStamp: string; undo: RepairUndo };
}

interface StoredReport {
  readonly gameDirectory: string;
  readonly rawLog: string;
  readonly instanceId: string | null;
  readonly repairs: Map<string, StoredRepair>;
  readonly applied: Map<string, StoredRepair>;
  readonly expiresAt: number;
  readonly files: Map<string, string>;
}

interface HistoryOptions {
  readonly userData: string;
  readonly isGameDirectory: (directory: string) => boolean;
  readonly canModifyMods?: (directory: string) => boolean;
}

export interface CrashAnalysisInput {
  readonly clientReady?: boolean;
  readonly exit: MinecraftLaunchExit | null;
  readonly gameDirectory: string;
  readonly instanceId: string | null;
  readonly launchLogPath: string;
  readonly launchStartedAt: number;
  readonly launchError?: unknown;
  readonly sodiumDriverLog?: string;
}

export interface CrashModDependencyInstallRequest {
  readonly commit: ModFileCommit;
  readonly onProgress?: (phase: 'searching' | 'installing', mod: string) => void;
  readonly dependencyId: string;
  readonly requiredVersion: string;
  readonly gameVersion: string;
  readonly loader: string;
  readonly gameDirectory: string;
}

export type CrashModDependencyInstaller = (
  request: CrashModDependencyInstallRequest,
) => Promise<readonly string[]>;

interface LoadedSource extends Omit<MinecraftCrashSource, 'modifiedAt'> {
  // Keep the filesystem's sub-millisecond precision until the report is serialized.
  readonly modifiedAtMs: number;
  readonly content: string;
}

function safeId(prefix: string): string {
  return `${prefix}-${randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

async function prepareFileRestore(
  record: RepairRecord,
  files: readonly RepairFile[],
  restoredFiles?: Map<string, string>,
) {
  const root = record.gameDirectory;
  const modChange = record.kind === 'mod-update' || record.kind === 'mod-install';
  const backupRoot = join(
    root,
    modChange ? '.replaced-mods' : '.battly-crash-backups',
    record.reportId,
  );
  const moves: FileMove[] = [];
  if (!files.length) {
    throw new Error('No quedan archivos que restaurar.');
  }
  for (const { relativePath, installed, backup } of files) {
    const target = resolve(root, relativePath);
    const allowed =
      record.kind === 'install-mesa'
        ? relativePath === 'opengl32.dll'
        : record.kind === 'quarantine-file'
          ? isInside(join(root, 'config'), target) && /\.(toml|json|cfg|properties)$/i.test(target)
          : dirname(target) === join(root, 'mods') && /\.jar$/i.test(target);
    if (!allowed || relative(root, target) !== relativePath || (!installed && !backup)) {
      throw new Error('No se pudo verificar el archivo de la reparación.');
    }
    await safeRepairPath(root, target);
    if (installed) {
      if ((await fileStamp(target)) !== installed) {
        throw new Error('El archivo instalado cambió después de la reparación.');
      }
      const archive = join(backupRoot, 'installed-dependencies', record.repairId, basename(target));
      await safeRepairPath(root, archive);
      await requireAbsent(archive);
      moves.push({ from: target, to: archive, stamp: installed });
    } else {
      await requireAbsent(target);
    }
    if (backup) {
      const source = join(backupRoot, modChange ? basename(target) : relativePath);
      await safeRepairPath(root, source);
      if ((await fileStamp(source)) !== backup) {
        throw new Error('La copia de seguridad cambió. No se ha restaurado el archivo.');
      }
      moves.push({ from: source, to: target, stamp: backup });
    }
  }
  return () =>
    moveRepairFiles(root, moves, (move, stamp) => {
      if (isInside(backupRoot, move.from)) {
        restoredFiles?.set(move.to, stamp);
      }
    });
}

function argumentStamp(args: string): string {
  return createHash('sha256').update(args).digest('hex');
}

function cleanLine(value: string): string {
  return [...value.replaceAll('\0', '')]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code === 9 || code >= 32;
    })
    .join('')
    .trim()
    .slice(0, maximumEvidenceLineCharacters);
}

function redact(content: string): string {
  return content
    .replace(/\b(access[_-]?token|client[_-]?token)\s*[=:]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~-]{12,}/gi, 'Bearer [redacted]')
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi,
      '[uuid]',
    );
}

function errorText(value: unknown, depth = 0): string {
  if (depth > 5) {
    return '[cause truncated]';
  }
  if (value instanceof Error && value.cause !== undefined) {
    return `${value.message}\n${value.stack ?? ''}\nCaused by: ${errorText(value.cause, depth + 1)}`;
  }
  if (value instanceof Error) {
    return `${value.message}\n${value.stack ?? ''}`;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return 'Error desconocido durante el lanzamiento';
}

async function readTail(path: string): Promise<string> {
  if (isProtectedDataPath(path)) {
    const content = await readBoundedRegularFile(path, 128 * 1024 * 1024);
    if (content.length <= maximumSourceBytes) {
      return redact(content.toString('utf8'));
    }
    const head = Math.floor(maximumSourceBytes / 3);
    return redact(
      content.subarray(0, head).toString('utf8') +
        '\n[log truncated]\n' +
        content.subarray(-(maximumSourceBytes - head)).toString('utf8'),
    );
  }
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new TypeError('Unsafe crash source');
  }
  const length = Math.min(metadata.size, maximumSourceBytes);
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    if (metadata.size <= length) {
      await handle.read(buffer, 0, length, 0);
      return redact(buffer.toString('utf8'));
    }
    const headLength = Math.floor(length / 3);
    await handle.read(buffer, 0, headLength, 0);
    await handle.read(
      buffer,
      headLength,
      length - headLength,
      metadata.size - (length - headLength),
    );
    return redact(
      buffer.subarray(0, headLength).toString('utf8') +
        '\n[registro recortado]\n' +
        buffer.subarray(headLength).toString('utf8'),
    );
  } finally {
    await handle.close();
  }
}

async function newestFiles(directory: string, pattern: RegExp, limit: number): Promise<string[]> {
  try {
    const directoryInfo = await lstat(directory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
      return [];
    }
    const entries = await readdir(directory, { withFileTypes: true });
    const files = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && pattern.test(entry.name))
        .slice(0, 200)
        .map(async (entry) => {
          const path = join(directory, entry.name);
          return { path, modifiedAt: (await stat(path)).mtimeMs };
        }),
    );
    return files
      .sort((left, right) => right.modifiedAt - left.modifiedAt)
      .slice(0, limit)
      .map((entry) => entry.path);
  } catch {
    return [];
  }
}

async function loadSource(path: string): Promise<LoadedSource | null> {
  try {
    const metadata = await stat(path);
    return {
      name: basename(path),
      path,
      modifiedAtMs: metadata.mtimeMs,
      content: await readTail(path),
    };
  } catch {
    return null;
  }
}

function evidence(source: LoadedSource, pattern: RegExp): MinecraftCrashEvidence[] {
  const match = source.content.split(/\r?\n/).find((line) => pattern.test(line));
  if (!match) {
    return [];
  }
  let displayLine = match;
  try {
    const parsed = JSON.parse(match) as { readonly event?: { readonly message?: unknown } };
    if (typeof parsed.event?.message === 'string') {
      displayLine = parsed.event.message;
    }
  } catch {
    // Plain Minecraft logs are not JSON and should be shown as-is.
  }
  return [{ file: source.name, line: cleanLine(displayLine) }];
}

function matchingEvidence(
  sources: readonly LoadedSource[],
  pattern: RegExp,
): MinecraftCrashEvidence[] {
  return sources.flatMap((source) => evidence(source, pattern)).slice(0, 4);
}

function repair(
  kind: StoredRepair['kind'],
  label: string,
  description: string,
  operation: RepairOperation,
  requiresFileSelection = false,
): StoredRepair {
  return { id: safeId('repair'), kind, label, description, operation, requiresFileSelection };
}

function publicRepair(value: StoredRepair): MinecraftCrashRepair {
  return {
    id: value.id,
    kind: value.kind,
    label: value.label,
    description: value.description,
    requiresFileSelection: value.requiresFileSelection,
    ...(value.mod ? { mod: value.mod } : {}),
  };
}

function issue(
  id: string,
  title: string,
  description: string,
  severity: MinecraftCrashIssue['severity'],
  confidence: MinecraftCrashIssue['confidence'],
  evidence: readonly MinecraftCrashEvidence[],
  repairs: readonly StoredRepair[] = [],
): MinecraftCrashIssue {
  return { id, title, description, severity, confidence, evidence, repairs };
}

function openGlDriverIssue(sources: readonly LoadedSource[]): MinecraftCrashIssue {
  return issue(
    'opengl-driver',
    'OpenGL no está disponible',
    'El controlador gráfico no ofrece el contexto OpenGL requerido. Battly dispone de recuperación automática con Mesa3D para fallos compatibles en Windows, limitada a un reintento. Si sigue fallando, revisa el controlador del fabricante.',
    'critical',
    'high',
    matchingEvidence(sources, /GLFW error 6554[23]|WGL:|OpenGL|Pixel format not accelerated/i),
  );
}

function disableSodium(files: readonly string[], description: string): StoredRepair[] {
  return files.length === 1
    ? [
        repair('disable-mod', 'Desactivar Sodium', description, {
          kind: 'disable-mod',
          path: files[0],
        }),
      ]
    : [];
}

function disableRepairIds(repairs: readonly StoredRepair[]): Map<string, string> {
  const ids = new Map<string, string>();
  for (const fix of repairs) {
    if (fix.operation.kind === 'disable-mod') {
      ids.set(fix.operation.path, fix.id);
    }
  }
  return ids;
}

async function diagnoseSodiumDriver(
  driver: SodiumDriverFailure,
  sources: readonly LoadedSource[],
  gameDirectory: string,
) {
  const inventory = await readCrashModInventory(gameDirectory);
  const repairs = disableSodium(
    inventory.filesById.get('sodium') ?? [],
    'Si el juego sigue esperando, Battly cerrará este intento antes de desactivar Sodium. Podrás deshacer el cambio.',
  );
  const diagnostic = issue(
    'sodium-driver',
    'Sodium necesita un controlador gráfico más reciente',
    sodiumDriverDescription(driver),
    'critical',
    'high',
    matchingEvidence(sources, /Graphics Driver is not compatible/i),
    repairs,
  );
  const mods = await new CrashModDetails(gameDirectory).describe(
    ['sodium'],
    inventory,
    disableRepairIds(repairs),
  );
  return { issues: [{ ...diagnostic, driver, mods }], repairs };
}

function classVersionToJava(value: number): number | null {
  const major = value - 44;
  return major >= 8 && major <= 30 ? major : null;
}

function unrecognizedJvmArgument(content: string): string | null {
  const match = content.match(/Unrecognized VM option ['“]?([^'”\r\n]+)['”]?/i);
  if (!match) {
    return null;
  }
  const argument = match[1].trim();
  return /^-?[A-Za-z0-9:+._=/-]{1,180}$/.test(argument) ? argument : null;
}

// FML doesn't print the file name here. Only its own TOML parser stack identifies
// config/fml.toml. Other NightConfig consumers read unrelated files.
function failedFmlConfig(source: LoadedSource): boolean {
  if (!source.content.includes('FMLConfig.loadFrom')) {
    return false;
  }
  let toml = false;
  let framesLeft = 0;
  for (const line of source.content.split(/\r?\n/)) {
    if (/\[CHAT\]/i.test(line)) {
      framesLeft = 0;
    } else if (line.includes('com.electronwill.nightconfig.core.io.ParsingException:')) {
      toml = false;
      framesLeft = 32;
    } else if (framesLeft && /^\s*at\s+/.test(line)) {
      framesLeft--;
      if (line.includes('com.electronwill.nightconfig.toml.TomlParser.parse(')) {
        toml = true;
      } else if (toml && line.includes('net.neoforged.fml.loading.FMLConfig.loadFrom(')) {
        return true;
      }
    } else {
      framesLeft = 0;
    }
  }
  return false;
}

function referencedConfigPath(content: string, gameDirectory: string): string | null {
  const patterns = [
    /(?:Failed loading|Failed to load|Parsing error in) config(?:uration)? file[: ]+['"]?([^'"\r\n]+\.(?:toml|json|cfg|properties))/i,
  ];
  for (const pattern of patterns) {
    const value = content.match(pattern)?.[1] ?? content.match(pattern)?.[0];
    if (!value) {
      continue;
    }
    const candidate = resolve(gameDirectory, value.trim().replaceAll(/[\\/]/g, '/'));
    if (isInside(join(gameDirectory, 'config'), candidate)) {
      return candidate;
    }
  }
  return null;
}

async function detectIssues(
  sources: readonly LoadedSource[],
  gameDirectory: string,
  currentMemoryGb: number,
  inventoryLoader?: string,
): Promise<{ readonly issues: MinecraftCrashIssue[]; readonly repairs: StoredRepair[] }> {
  const content = sources.map((source) => source.content).join('\n');
  const issues: MinecraftCrashIssue[] = [];
  const allRepairs: StoredRepair[] = [];
  const runtime = dependencyRuntime(content);
  const mixins = readMixinEvidence(sources);
  const mixinStamp = mixins ? await mixinInventoryStamp(gameDirectory) : undefined;
  const modDetails = new CrashModDetails(
    gameDirectory,
    inventoryLoader ?? runtime.loader ?? undefined,
  );
  const modHints = new Map<MinecraftCrashIssue, Iterable<CrashModHint>>();
  const add = (value: MinecraftCrashIssue, hints?: Iterable<CrashModHint>): void => {
    issues.push(value);
    allRepairs.push(...(value.repairs as StoredRepair[]));
    if (hints) {
      modHints.set(value, hints);
    }
  };

  let inventory: Awaited<ReturnType<typeof readCrashModInventory>> = {
    filesById: new Map(),
    complete: false,
  };
  let inventoryPending: Promise<typeof inventory> | undefined;
  const getInventory = (): Promise<typeof inventory> =>
    (inventoryPending ??= readCrashModInventory(
      gameDirectory,
      inventoryLoader ?? (mixins ? runtime.loader ?? undefined : undefined),
      mixins?.configs,
    ).then((value) => (inventory = value)));
  const matchingFiles = async (ids: ReadonlySet<string>): Promise<string[]> => {
    if (!ids.size) {
      return [];
    }
    const current = await getInventory();
    return [...new Set([...ids].flatMap((id) => current.filesById.get(id) ?? []))].sort();
  };
  // Quilt lists mandatory duplicates separately from its dependency solver errors.
  // Only offer local files whose own metadata declares the reported ID.
  const duplicateIds = new Set(
    [...content.matchAll(/Duplicate mandatory mod ids\s*\[([^\]\r\n]+)\]/gi)]
      .flatMap((match) => match[1].split(/[,\s]+/))
      .filter((id) => /^[a-z0-9_.-]{1,128}$/i.test(id))
      .map((id) => id.toLowerCase()),
  );
  if (
    /Invalid Services found OptiFine|Error loading OptiFine ZIP file|Service failed to load OptiFine/i.test(
      content,
    )
  ) {
    const current = await getInventory();
    if ((current.filesById.get('optifine')?.length ?? 0) > 1) {
      duplicateIds.add('optifine');
    }
  }
  if (duplicateIds.size) {
    const current = await getInventory();
    const groups = [...duplicateIds].map((id) => ({
      id,
      files: current.filesById.get(id) ?? [],
    }));
    const files = [
      ...new Set(groups.filter((group) => group.files.length > 1).flatMap((group) => group.files)),
    ];
    add(
      issue(
        'duplicate-mods',
        'Hay identificadores de mods duplicados',
        'El loader ha encontrado varias versiones del mismo mod: {0}. Conserva una sola versión compatible. Elige qué archivo desactivar; Battly guardará una copia para deshacer el cambio.'.replace(
          '{0}',
          [...duplicateIds].join(', '),
        ),
        'critical',
        'high',
        matchingEvidence(sources, /Duplicate mandatory mod ids/i),
        await Promise.all(
          files.map(async (path) => {
            const action = repair(
              'disable-mod',
              'Desactivar ' + basename(path),
              'Desactivar {0}. Las otras versiones se conservarán. Battly guardará una copia para deshacer el cambio.'.replace(
                '{0}',
                basename(path),
              ),
              { kind: 'disable-mod', path },
            );
            const metadata = await modDetails.inspect(path);
            return metadata && duplicateIds.has(metadata.id)
              ? {
                  ...action,
                  mod: {
                    name: metadata.name ?? metadata.id,
                    version: metadata.version ?? null,
                    gameVersion: metadata.gameVersion ?? null,
                  },
                }
              : action;
          }),
        ),
      ),
      duplicateIds,
    );
  }
  const dependencyFacts = [...analyzeDependencyFacts(content)];
  if (dependencyFacts.some((fact) => fact.kind === 'unsatisfied')) {
    await getInventory();
    for (let index = 0; index < dependencyFacts.length; index++) {
      const fact = dependencyFacts[index];
      if (fact.kind === 'unsatisfied' && fact.dependency) {
        if (inventory.filesById.has(fact.dependency)) {
          dependencyFacts[index] = { ...fact, kind: 'mismatch' };
        } else if (inventory.complete) {
          dependencyFacts[index] = { ...fact, kind: 'missing' };
        }
      }
    }
  }
  for (let index = 0, checked = 0; index < dependencyFacts.length && checked < 8; index++) {
    const fact = dependencyFacts[index];
    if (fact.family !== 'quilt' || !fact.sourceFile || fact.owner) {
      continue;
    }
    await getInventory();
    const path = join(gameDirectory, 'mods', fact.sourceFile);
    if (![...inventory.filesById.values()].some((paths) => paths.includes(path))) {
      continue;
    }
    checked++;
    const info = await lstat(path);
    if (info.size > 32 * 1024 * 1024 || !info.isFile() || info.isSymbolicLink()) {
      continue;
    }
    const metadata = await inspectLocalMod(path, {
      filename: fact.sourceFile,
      enabled: true,
      size: info.size,
      modifiedAt: info.mtime.toISOString(),
    });
    if (
      metadata.id &&
      (!fact.displayOwner || fact.displayOwner === metadata.name) &&
      metadata.requirements?.some(
        (requirement) => requirement.id === fact.dependency && requirement.kind === 'required',
      )
    ) {
      dependencyFacts[index] = { ...fact, owner: metadata.id };
    }
  }
  const dependencyPlans = planDependencySolutions(dependencyFacts);
  // NO_CANDIDATE also means an installed version is outside the accepted range.
  // Never add another copy just because the solver found no compatible candidate.
  const installIds = new Set(
    dependencyPlans.flatMap((plan) =>
      plan.kind === 'install' && plan.dependency ? [plan.dependency] : [],
    ),
  );
  if (installIds.size) {
    await getInventory();
  }
  const presentDependencies = new Set([...installIds].filter((id) => inventory.filesById.has(id)));
  const dependencyOwners = (dependency: string): string[] => [
    ...new Set(
      dependencyFacts.flatMap((fact) =>
        (fact.dependency === dependency ||
          (fact.dependency === 'fabric' && dependency === 'fabric-api')) &&
        fact.owner
          ? [fact.owner]
          : [],
      ),
    ),
  ];
  const canInstallDependency = (dependency: string): boolean =>
    inventory.complete &&
    !presentDependencies.has(dependency) &&
    dependencyOwners(dependency).length > 0 &&
    dependencyOwners(dependency).every((owner) => inventory.filesById.get(owner)?.length === 1);
  const runtimeGameVersion = runtime.gameVersion;
  const runtimeLoader = runtime.loader;

  if (exhaustedHeapPattern.test(content)) {
    const totalGb = Math.max(2, Math.floor(totalmem() / 1024 ** 3));
    const freeGb = Math.max(0.5, Math.floor((freemem() / 1024 ** 3) * 2) / 2);
    const recommended = Math.min(
      totalGb - 2,
      currentMemoryGb + Math.min(2, Math.max(0, freeGb - 2)),
    );
    const fixes =
      recommended > currentMemoryGb
        ? [
            repair(
              'adjust-memory',
              `Asignar ${recommended} GB`,
              'Aumenta el máximo de RAM dejando un margen de 2 GB para el sistema.',
              { kind: 'adjust-memory', maximumGb: recommended },
            ),
          ]
        : [];
    add(
      issue(
        'java-heap',
        'Minecraft se quedó sin memoria Java',
        fixes.length
          ? 'Minecraft usó toda la RAM que tenía asignada. Puedes aumentar el límite de este perfil.'
          : 'Cierra otras aplicaciones para liberar memoria. Si tienes muchos mods, prueba a iniciar con menos.',
        'critical',
        'high',
        matchingEvidence(sources, exhaustedHeapPattern),
        fixes,
      ),
    );
  }

  if (heapReservationPattern.test(content)) {
    const recommended = Math.max(
      1,
      Math.min(currentMemoryGb - 1, Math.floor(freemem() / 1024 ** 3)),
    );
    const fixes =
      currentMemoryGb > recommended
        ? [
            repair(
              'adjust-memory',
              `Reducir a ${recommended} GB`,
              'Reduce la reserva para que la JVM pueda arrancar.',
              { kind: 'adjust-memory', maximumGb: recommended },
            ),
          ]
        : [];
    add(
      issue(
        'jvm-reservation',
        'Java no pudo reservar la memoria solicitada',
        'La reserva configurada supera la memoria que Java puede obtener en este momento. Cierra aplicaciones pesadas o reduce la RAM.',
        'critical',
        'high',
        matchingEvidence(sources, heapReservationPattern),
        fixes,
      ),
    );
  }

  if (invalidHeapSizePattern.test(content)) {
    add(
      issue(
        'invalid-heap-size',
        'Java ha rechazado la RAM configurada',
        'En Ajustes > RAM, comprueba que la memoria mínima no supere la máxima y que ambas sean válidas. Si la instancia tiene su propia configuración de RAM, revísala también.',
        'critical',
        'high',
        matchingEvidence(sources, invalidHeapSizePattern),
      ),
    );
  }

  const classVersion = Number(content.match(/class file version\s+(\d+)/i)?.[1]);
  const requiredJava = Number.isFinite(classVersion) ? classVersionToJava(classVersion) : null;
  if (/UnsupportedClassVersionError|class file version/i.test(content)) {
    const kotlin =
      /UnsupportedClassVersionError:\s*thedarkcolour\/kotlinforforge\/KotlinLanguageProvider\b/i.test(
        content,
      );
    const versions = new Set(
      [...content.matchAll(/Found mod file (kotlinforforge-[\w.+-]+\.jar)\b/gi)].map(
        (match) => match[1],
      ),
    );
    add(
      issue(
        'wrong-java',
        kotlin
          ? 'Kotlin for Forge necesita otra versión de Java'
          : 'La versión de Java no es compatible',
        kotlin && versions.size > 1
          ? 'Forge encontró varias versiones de Kotlin for Forge. Deja una sola edición compatible con tu versión de Minecraft, Forge y el Java de esta instancia.'
          : requiredJava
            ? `Este contenido necesita Java ${requiredJava} o superior. Selecciona esa versión en Ajustes > Java.`
            : 'El juego o un mod fue compilado para una versión de Java distinta. Revisa Ajustes > Java.',
        'critical',
        'high',
        matchingEvidence(sources, /UnsupportedClassVersionError|class file version/i),
      ),
    );
  }

  if (
    /(?:NoClassDefFoundError:\s*joptsimple\/OptionSpec|ClassNotFoundException:\s*joptsimple\.OptionSpec)/i.test(
      content,
    )
  ) {
    add(
      issue(
        'loader-inheritance',
        'Faltan librerías base de Minecraft',
        'Falta joptsimple en el classpath. Repara o reinstala el loader para recuperar las librerías de la versión base; este diagnóstico no demuestra que ya estén reparadas.',
        'critical',
        'high',
        matchingEvidence(
          sources,
          /NoClassDefFoundError:\s*joptsimple\/OptionSpec|ClassNotFoundException:\s*joptsimple\.OptionSpec/i,
        ),
      ),
    );
  }

  const badArgument = unrecognizedJvmArgument(content);
  if (badArgument) {
    const fix = repair(
      'remove-jvm-argument',
      `Quitar ${badArgument}`,
      'Elimina únicamente el argumento que Java ha rechazado.',
      { kind: 'remove-jvm-argument', argument: badArgument },
    );
    add(
      issue(
        'bad-jvm-argument',
        'Java rechazó un argumento JVM',
        'Hay un argumento no reconocido en la configuración de la instancia.',
        'critical',
        'high',
        matchingEvidence(sources, /Unrecognized VM option/i),
        [fix],
      ),
    );
  }

  const loaderFacts = dependencyFacts.filter(
    (fact) =>
      ['fml', 'legacy-forge', 'quilt'].includes(fact.family) &&
      ['missing', 'mismatch', 'runtime', 'conflict'].includes(fact.kind) &&
      (fact.owner || fact.family === 'quilt'),
  );
  if (loaderFacts.length) {
    const owners = new Set(loaderFacts.flatMap((fact) => (fact.owner ? [fact.owner] : [])));
    const files = await matchingFiles(owners);
    const fixes: StoredRepair[] = files.length
      ? [
          repair(
            'resolve-mod-conflict',
            'Resolver incompatibilidad automáticamente',
            'Desactiva temporalmente el mod incompatible detectado y conserva una copia reversible.',
            { kind: 'resolve-mod-conflict', paths: files },
          ),
        ]
      : [];
    if (runtimeGameVersion && runtimeLoader) {
      for (const plan of dependencyPlans) {
        if (
          plan.kind !== 'install' ||
          !plan.dependency ||
          !canInstallDependency(plan.dependency) ||
          !plan.constraint ||
          !loaderFacts.some(
            (fact) => fact.kind === 'missing' && fact.dependency === plan.dependency,
          )
        ) {
          continue;
        }
        fixes.push(
          repair(
            'install-mod-dependency',
            `Instalar ${plan.dependency} (${plan.constraint})`,
            `Busca e instala desde Modrinth una edición de ${plan.dependency} compatible con Minecraft ${runtimeGameVersion} y ${runtimeLoader}.`,
            {
              kind: 'install-mod-dependency',
              dependencyId: plan.dependency,
              owners: dependencyOwners(plan.dependency),
              requiredVersion: plan.constraint,
              gameVersion: runtimeGameVersion,
              loader: runtimeLoader,
            },
          ),
        );
      }
    }
    add(
      issue(
        'fml-incompatible-mods',
        'Mods incompatibles con esta versión de Minecraft',
        'El loader ha detectado requisitos incompatibles o dependencias ausentes. Revisa los requisitos indicados antes de instalar otros mods.',
        'critical',
        'high',
        loaderFacts.slice(0, 12).map((fact) => ({
          file:
            sources.find((source) => source.content.includes(fact.evidence.split('\n')[0]))?.name ??
            'Minecraft',
          line: fact.evidence.slice(0, maximumEvidenceLineCharacters),
        })),
        fixes,
      ),
      dependencyModHints(loaderFacts),
    );
  }

  const fabricVersionConflicts: string[][] = [
    ...content.matchAll(
      /HARD_DEP_INCOMPATIBLE_PRESELECTED\s+([a-z0-9_.-]+)\s+([^\s{]+)\s+\{depends minecraft @ \[([^\]]+)\]\}/gi,
    ),
  ];
  const readableRequirements = [
    ...content.matchAll(
      /(?:El mod|Mod)\s+['"]([^'"\r\n]+)['"]\s+\(([a-z0-9_.-]+)\)\s+(\S+)\s+(?:requires|needs|necesita)\s+([^\r\n]+?)(?=,\s*(?:but|pero|which|que)\b|$)/gim,
    ),
  ];
  if (
    fabricVersionConflicts.length ||
    /Incompatible mods found!|Mod resolution failed/i.test(content) ||
    readableRequirements.length ||
    dependencyFacts.some((fact) => fact.family === 'fabric')
  ) {
    const implicatedIds = new Set(fabricVersionConflicts.map((match) => match[1].toLowerCase()));
    const missingDependencies = new Map<string, Set<string>>();
    for (const match of readableRequirements) {
      const requirement = match[4];
      const dependency = /['"]\s*\(([a-z0-9_.-]+)\)/i.exec(requirement)?.[1]?.toLowerCase();
      if (!dependency) {
        continue;
      }
      if (dependency === 'minecraft') {
        implicatedIds.add(match[2].toLowerCase());
        if (
          !fabricVersionConflicts.some(
            (conflict) => conflict[1].toLowerCase() === match[2].toLowerCase(),
          )
        ) {
          fabricVersionConflicts.push([match[0], match[2], match[3], requirement]);
        }
      } else if (!['java', 'fabricloader', 'quilt_loader'].includes(dependency)) {
        // Retain unknown predicates verbatim: they must never become an unrestricted install.
        const constraint =
          /(?:version|versión)\s+['"]?(\d+(?:\.\d+){1,2})(?=['"\s,]|$)/i.exec(requirement)?.[1] ??
          requirement;
        const ranges = missingDependencies.get(dependency) ?? new Set<string>();
        ranges.add(
          /or later|o superior|at least|al menos/i.test(requirement) ? requirement : constraint,
        );
        missingDependencies.set(dependency, ranges);
      }
    }
    for (const match of content.matchAll(
      /HARD_DEP(?:_NO_CANDIDATE)?\s+([a-z0-9_.-]+)\s+[^\s{]+\s+\{depends ([a-z0-9_.-]+) @ \[([^\]]+)\]\}/gi,
    )) {
      if (['minecraft', 'java', 'fabricloader', 'quilt_loader'].includes(match[2])) {
        continue;
      }
      implicatedIds.add(match[1].toLowerCase());
      const ranges = missingDependencies.get(match[2]) ?? new Set<string>();
      ranges.add(match[3].trim());
      missingDependencies.set(match[2], ranges);
    }
    const fabricFacts = dependencyFacts.filter((fact) => fact.family === 'fabric');
    for (const fact of fabricFacts) {
      if (fact.owner) {
        implicatedIds.add(fact.owner);
      }
      if (fact.dependency && ['missing', 'mismatch'].includes(fact.kind) && fact.required) {
        const ranges = missingDependencies.get(fact.dependency) ?? new Set<string>();
        ranges.add(fact.required);
        missingDependencies.set(fact.dependency, ranges);
      }
    }
    const files = await matchingFiles(implicatedIds);
    const individualFixes = files.map((path) =>
      repair(
        'disable-mod',
        `Desactivar ${basename(path)}`,
        'Aparta temporalmente el mod incompatible; la acción se puede deshacer.',
        { kind: 'disable-mod', path },
      ),
    );
    const dependencyFixes =
      runtimeGameVersion && runtimeLoader
        ? dependencyPlans
            .filter(
              (plan) =>
                plan.kind === 'install' &&
                plan.dependency &&
                canInstallDependency(plan.dependency) &&
                plan.constraint &&
                dependencyFacts.some(
                  (fact) =>
                    fact.family === 'fabric' &&
                    (fact.dependency === plan.dependency ||
                      (fact.dependency === 'fabric' && plan.dependency === 'fabric-api')),
                ),
            )
            .map((plan) => {
              const dependencyId = plan.dependency!,
                requiredVersion = plan.constraint!;
              return repair(
                'install-mod-dependency',
                `Instalar ${dependencyId} (${requiredVersion})`,
                `Busca e instala desde Modrinth una edición de ${dependencyId} compatible con Minecraft ${runtimeGameVersion} y ${runtimeLoader}.`,
                {
                  kind: 'install-mod-dependency',
                  dependencyId,
                  owners: dependencyOwners(dependencyId),
                  requiredVersion,
                  gameVersion: runtimeGameVersion,
                  loader: runtimeLoader,
                },
              );
            })
        : [];
    const fixes = files.length
      ? [
          repair(
            'resolve-mod-conflict',
            'Resolver incompatibilidad automáticamente',
            files.length === 1
              ? 'Desactiva temporalmente el mod incompatible detectado y conserva una copia reversible.'
              : `Desactiva temporalmente los ${files.length} mods incompatibles detectados y conserva una copia reversible.`,
            { kind: 'resolve-mod-conflict', paths: files },
          ),
          ...individualFixes,
          ...dependencyFixes,
        ]
      : dependencyFixes;
    // Fabric repeats solver results in the launch log, latest.log and the crash report.
    // Keep distinct versions and constraints, even for the same mod.
    const requirements = new Set(
      fabricVersionConflicts.map(
        ([, id, version, range]) =>
          `${id.toLowerCase()} ${version} necesita Minecraft ${range.trim().replace(/\s*,\s*/g, '–')}`,
      ),
    );
    const conflictText = requirements.size
      ? [...requirements].join('. ')
      : 'Fabric no pudo resolver el conjunto de mods instalado';
    const dependencyText = missingDependencies.size
      ? ` También faltan dependencias: ${[...missingDependencies].map(([id, ranges]) => `${id} (${[...ranges].join(' ∧ ')})`).join(', ')}.`
      : '';
    // Conflicting solver pairs describe both sides. Neither side alone authorizes a repair.
    const solverMods = [
      ...content.matchAll(
        /\bHARD_NEGATIVE_DEP(?:_INCOMPATIBLE_PRESELECTED)?\s+([a-z0-9_.-]+)\s+([^\s{]+)\s+\{breaks ([a-z0-9_.-]+) @ \[[^\]\r\n]+\]\}/gi,
      ),
    ].flatMap((match) => [{ id: match[1], version: match[2] }, { id: match[3] }]);
    if (solverMods.length) {
      await getInventory();
    }
    add(
      issue(
        'fabric-incompatible-mods',
        'Mods incompatibles con esta versión de Minecraft',
        `${conflictText}.${dependencyText} Instala ediciones de esos mods compatibles con la versión de la instancia o cambia la versión de Minecraft.`,
        'critical',
        fabricVersionConflicts.length || missingDependencies.size ? 'high' : 'medium',
        matchingEvidence(
          sources,
          /HARD_DEP_INCOMPATIBLE_PRESELECTED|Incompatible mods found!|Mod resolution failed/i,
        ),
        fixes,
      ),
      [...implicatedIds, ...dependencyModHints(fabricFacts), ...solverMods],
    );
  }

  const namespace = fabricNamespaceContext(sources);
  if (namespace) {
    const ownerIds = new Set(namespace.owners.keys());
    if (!ownerIds.size && namespace.moduleId) {
      ownerIds.add(namespace.moduleId);
    }
    const files = await matchingFiles(ownerIds);
    const fixes = files.length
      ? [
          repair(
            'resolve-mod-conflict',
            'Apartar los mods que incluyen el módulo incompatible',
            `Desactiva ${files.map((path) => basename(path)).join(', ')} de forma reversible. Después instala ediciones compatibles; otros mods pueden necesitar estas dependencias.`,
            { kind: 'resolve-mod-conflict', paths: files },
          ),
        ]
      : [];
    const owners = [...namespace.owners].map(([id, version]) => `${id} ${version}`).join(', ');
    const older = namespace.olderMods.map(([id, version]) => `${id} ${version}`).join(', ');
    add(
      issue(
        'fabric-namespace-mismatch',
        'Un mod usa nombres de clases incompatibles con Minecraft',
        `El módulo ${namespace.moduleId ?? '—'} usa ${namespace.from}, pero Minecraft ${namespace.gameVersion ?? '—'} necesita ${namespace.to}.` +
          (owners ? ` El inventario lo sitúa dentro de: ${owners}.` : '') +
          (older
            ? ` También aparecen versiones etiquetadas para Minecraft 1.x: ${older}. Revisa todas antes de volver a iniciar.`
            : '') +
          (namespace.from === 'named'
            ? ' Parece una compilación de desarrollo: instala el JAR publicado para jugar.'
            : ' Instala versiones de los mods para este Minecraft y loader, o usa una instancia con la versión que requieren.') +
          ' Cambiar Java, aumentar RAM o renombrar el namespace del archivo no corrige esta incompatibilidad.',
        'critical',
        'high',
        namespace.evidence,
        fixes,
      ),
      [...ownerIds].map((id) => ({ id, version: namespace.owners.get(id) })),
    );
  }

  const sodiumRuntime = sources
    .map((source) => {
      if (
        !/Sodium-EarlyDriverScanner|sodium\.client\.compatibility\.checks\.PreLaunchChecks\.checkLwjglRuntimeVersion/i.test(
          source.content,
        )
      ) {
        return null;
      }
      return source.content.match(
        /currently active LWJGL version is not compatible\.[\s\S]{0,160}?Installed version:\s*([a-z0-9_.+-]{1,80})\s*Required version:\s*([a-z0-9_.+-]{1,80})/i,
      );
    })
    .find((match) => match && match[1] !== match[2]);
  if (sodiumRuntime) {
    const files = await matchingFiles(new Set(['sodium']));
    add(
      issue(
        'sodium-lwjgl-conflict',
        'Sodium no es compatible con las librerías del juego',
        'Esta edición de Sodium requiere LWJGL {0}, pero el juego está usando {1}. Battly puede desactivar Sodium de forma reversible. Después podrás instalar una edición compatible con esta versión de Minecraft.'
          .replace('{0}', sodiumRuntime[2])
          .replace('{1}', sodiumRuntime[1]),
        'critical',
        'high',
        matchingEvidence(
          sources,
          /Sodium-EarlyDriverScanner|Installed version:|Required version:|checkLwjglRuntimeVersion/i,
        ),
        disableSodium(
          files,
          'Desactiva temporalmente Sodium y guarda una copia para deshacer el cambio. Las librerías de Minecraft se conservarán.',
        ),
      ),
      ['sodium'],
    );
  }

  const rendererFailure =
    /^(?!.*\[CHAT\]).{0,500}NullPointerException:.{0,500}\bnet\.fabricmc\.fabric\.api\.renderer\.v1\.RendererAccess\.getRenderer\(\)" is null/m;
  const failedRenderer = sources.find((source) => rendererFailure.test(source.content));
  if (failedRenderer) {
    const lines = failedRenderer.content.split(/\r?\n/);
    const failure = lines.findIndex((line) => rendererFailure.test(line));
    const continuity = /^\s*at (?:knot\/\/)?me\.pepperbell\.continuity\./.test(
      lines[failure + 1] ?? '',
    );
    const files = continuity ? await matchingFiles(new Set(['continuity'])) : [];
    add(
      issue(
        'fabric-missing-renderer',
        'El renderizador de Fabric no está disponible',
        continuity
          ? 'Continuity intentó dibujar un bloque sin un renderizador de Fabric activo. Prueba a desactivar Continuity y vuelve al mismo sitio. Si funciona, revisa la compatibilidad con tus mods gráficos.'
          : 'Un mod necesita el renderizador de Fabric. Comprueba que Fabric API y tus mods gráficos sean compatibles entre sí y con esta versión de Minecraft.',
        'critical',
        'high',
        evidence(failedRenderer, rendererFailure),
        files.length === 1
          ? [
              repair(
                'disable-mod',
                'Desactivar Continuity',
                'Battly guardará una copia para que puedas volver a activarlo.',
                { kind: 'disable-mod', path: files[0] },
              ),
            ]
          : [],
      ),
      continuity ? ['continuity'] : undefined,
    );
  }

  if (/Found \d+ non-fabric mods?:/i.test(content)) {
    add(
      issue(
        'fabric-ignored-jars',
        'Fabric ha ignorado archivos que no reconoce como mods',
        'Revisa los JAR del aviso e instala su edición para Fabric y esta versión de Minecraft. Este aviso, por sí solo, no demuestra la causa del cierre y no requiere borrar esos archivos.',
        'warning',
        'high',
        matchingEvidence(sources, /Found \d+ non-fabric mods?:/i),
        [],
      ),
    );
  }

  if (mixins) {
    const { ids, conflict, evidence, path } = resolveMixinConflict(
      mixins,
      mixinStamp ? await getInventory() : { filesById: new Map(), complete: false },
    );
    const fixes = path && mixinStamp
      ? [
          repair(
            'disable-mod',
            `Desactivar ${basename(path)}`,
            'Battly guardará una copia para que puedas deshacer el cambio.',
            { kind: 'disable-mod', path, mixinStamp },
          ),
        ]
      : [];
    const diagnostic = issue(
      'mixin-conflict',
      'Conflicto entre mods o mixins',
      conflict
        ? `Minecraft no pudo aplicar el cambio de ${conflict.failed}.`
        : 'Un mixin no pudo aplicarse. Revisa los últimos mods añadidos o actualizados.',
      'critical',
      conflict ? 'high' : 'medium',
      evidence.map(({ file, line }) => ({ file, line: cleanLine(line) })),
      fixes,
    );
    add(conflict ? { ...diagnostic, mixinConflict: conflict } : diagnostic, ids);
  }

  const fmlSource = sources.find(failedFmlConfig);
  const configPath = fmlSource
    ? join(gameDirectory, 'config', 'fml.toml')
    : referencedConfigPath(content, gameDirectory);
  if (configPath) {
    const fixes: StoredRepair[] = [];
    try {
      await safeRepairPath(gameDirectory, configPath);
      const info = await lstat(configPath);
      if (info.isFile() && (!fmlSource || info.mtimeMs <= fmlSource.modifiedAtMs)) {
        fixes.push(
          repair(
            'quarantine-file',
            `Restablecer ${basename(configPath)}`,
            'Battly guardará el archivo original para que el juego genere uno nuevo al iniciar.',
            { kind: 'quarantine-file', path: configPath },
          ),
        );
      }
    } catch {
      // Do not suggest moving a missing file or following a link outside the instance.
    }
    if (fmlSource || fixes.length) {
      add(
        issue(
          'broken-config',
          fmlSource ? 'NeoForge no pudo leer fml.toml' : 'Archivo de configuración dañado',
          fmlSource
            ? 'El fallo está en config/fml.toml de esta instalación. Restablece solo ese archivo. Puedes conservar tus mundos, mods y demás ajustes.'
            : 'El juego no pudo leer el archivo de configuración indicado.',
          fmlSource ? 'critical' : 'warning',
          'high',
          fmlSource
            ? [
                ...evidence(fmlSource, /ParsingException:/),
                ...evidence(fmlSource, /FMLConfig\.loadFrom/),
              ]
            : matchingEvidence(sources, /Failed loading|Failed to load|Parsing error/i),
          fixes,
        ),
      );
    }
  }

  if (
    /GLFW error 65542|WGL: The driver does not appear to support OpenGL|Pixel format not accelerated/i.test(
      content,
    )
  ) {
    add(openGlDriverIssue(sources));
  }

  if (/There is not enough space on the disk|No space left on device|ENOSPC/i.test(content)) {
    add(
      issue(
        'disk-full',
        'No queda espacio suficiente en el disco',
        'Libera espacio en la unidad de Battly y vuelve a iniciar. No se modifica ningún archivo automáticamente.',
        'critical',
        'high',
        matchingEvidence(sources, /not enough space|No space left|ENOSPC/i),
      ),
    );
  }

  if (
    /ZipException|zip END header not found|invalid LOC header|invalid distance too far back/i.test(
      content,
    )
  ) {
    add(
      issue(
        'corrupt-jar',
        'Hay un JAR corrupto o incompleto',
        'El log contiene un error ZIP. Reinstala el mod o la versión nombrada en la misma línea.',
        'warning',
        'high',
        matchingEvidence(
          sources,
          /ZipException|zip END header|invalid LOC header|invalid distance/i,
        ),
      ),
    );
  }

  if (/InvalidModuleDescriptorException|Invalid module-info:/i.test(content)) {
    const paths = [
      ...new Set(
        [...content.matchAll(/Failed to create secure jar for "([^"\r\n]+\.jar)"/gi)].map((match) =>
          resolve(gameDirectory, match[1].replaceAll('\\', '/')),
        ),
      ),
    ].slice(0, 8);
    const fixes: StoredRepair[] = [];
    for (const path of paths) {
      // Only the exact local JAR named by the loader may be offered for repair.
      if (resolve(dirname(path)) !== resolve(join(gameDirectory, 'mods'))) {
        continue;
      }
      try {
        await safeRepairPath(gameDirectory, path);
        await fileStamp(path);
        fixes.push(
          repair(
            'disable-mod',
            `Desactivar ${basename(path)}`,
            'Aparta este mod para poder volver a iniciar. Puedes deshacer el cambio.',
            { kind: 'disable-mod', path },
          ),
        );
      } catch {
        // Missing files and links never authorize a repair.
      }
    }
    add(
      issue(
        'invalid-mod-module',
        'No se puede cargar uno de tus mods',
        `El loader ha rechazado ${paths.length ? paths.map((path) => basename(path)).join(', ') : 'el módulo de un mod'}. Desactiva el archivo indicado y descarga una edición compatible con tu versión de Minecraft y tu loader.`,
        'critical',
        'high',
        matchingEvidence(
          sources,
          /Failed to create secure jar|InvalidModuleDescriptorException|Invalid module-info:/i,
        ),
        fixes,
      ),
    );
  }

  if (dependencyFacts.some((fact) => fact.kind === 'wrong-loader')) {
    add(
      issue(
        'ignored-wrong-loader',
        'Hay mods de otro loader que no se han cargado',
        'Estos archivos se han ignorado. Usa ediciones para el loader seleccionado; este aviso por sí solo no demuestra la causa del cierre.',
        'warning',
        'high',
        dependencyFacts
          .filter((fact) => fact.kind === 'wrong-loader')
          .slice(0, 6)
          .map((fact) => ({ file: 'Minecraft', line: fact.evidence.slice(0, 420) })),
      ),
    );
  }
  const conflicting = new Set(
    dependencyPlans
      .filter((plan) => plan.reason === 'empty-intersection')
      .map((plan) => plan.dependency),
  );
  if (conflicting.size) {
    add(
      issue(
        'dependency-unsatisfiable',
        'Las dependencias exigen versiones que se contradicen',
        'No existe una versión que cumpla todos los rangos detectados. Cambia una de las versiones de los mods que la necesitan antes de instalar la dependencia.',
        'critical',
        'high',
        matchingEvidence(sources, /requires|HARD_DEP|Expected range/i),
      ),
      dependencyModHints(dependencyFacts.filter((fact) => conflicting.has(fact.dependency))),
    );
  }
  const expertGuidance = {
    runtime: [
      'dependency-loader-installation',
      'La instalación del loader está incompleta',
      'Repara o reinstala el loader antes de añadir dependencias. Sus archivos principales no son mods normales.',
    ],
    language: [
      'dependency-language',
      'Falta un proveedor de lenguaje para cargar los mods',
      'Comprueba la versión del loader y la dependencia de lenguaje indicada. No es un problema de RAM.',
    ],
    cycle: [
      'dependency-cycle',
      'Los mods tienen un ciclo en el orden de carga',
      'Los requisitos de orden se contradicen. Cambia una de las versiones implicadas; añadir más dependencias no resuelve este ciclo.',
    ],
    environment: [
      'dependency-environment',
      'Un mod o dependencia es para otro entorno',
      'Usa una edición para cliente o servidor según esta instalación. No se descarga ni se elimina un mod solo por el nombre de una clase.',
    ],
    nested: [
      'dependency-nested',
      'Las librerías incluidas dentro de los mods no coinciden',
      'Comprueba las versiones de los mods que incluyen estas librerías. No extraigas ni sustituyas archivos dentro de los JAR.',
    ],
    duplicate: [
      'duplicate-mods',
      'Hay identificadores de mods duplicados',
      'Conserva una sola versión de cada mod indicado. No se elige un archivo automáticamente: dos archivos pueden declarar el mismo identificador.',
    ],
    linkage: [
      'binary-mod-conflict',
      'Una librería o mod no coincide con sus dependencias',
      'Instala versiones del mod y sus dependencias compatibles entre sí y con este loader. La clase que recibe la llamada no identifica por sí sola al mod culpable.',
    ],
  } as const;
  for (const [kind, [id, title, description]] of Object.entries(expertGuidance)) {
    const facts = dependencyFacts.filter(
      (fact) => fact.kind === kind && !fact.owner &&
        !(mixins && fact.rule === 'mixin-target' && !fact.evidence.includes('IllegalAccessError:')),
    );
    if (!facts.length || issues.some((entry) => entry.id === id)) {
      continue;
    }
    add(
      issue(
        id,
        title,
        description,
        'critical',
        facts.every((fact) => fact.confidence === 'high') ? 'high' : 'medium',
        facts.slice(0, 6).map((fact) => ({
          file:
            sources.find((source) => source.content.includes(fact.evidence))?.name ?? 'Minecraft',
          line: fact.evidence.slice(0, maximumEvidenceLineCharacters),
        })),
      ),
    );
  }
  for (const diagnostic of additionalDiagnostics(sources)) {
    if (!issues.some((issue) => issue.id === diagnostic.id)) {
      add(diagnostic);
    }
  }
  const ranked = rankDiagnostics(issues, sources);
  for (const [index, diagnostic] of ranked.entries()) {
    let hints = modHints.get(diagnostic);
    if (diagnostic.id === 'duplicate-mods' && !hints) {
      const ids = [
        ...content.matchAll(
          /Mod ID:\s*'([a-z0-9_.-]+)',\s*Mod files:|Mod ([a-z0-9_.-]+) is present in multiple files|Duplicate mod ID:\s*['"]?([a-z0-9_.-]+)/gi,
        ),
      ].map((match) => (match[1] ?? match[2] ?? match[3]).toLowerCase());
      if (ids.length) {
        const current = await getInventory();
        hints = ids.filter((id) => (current.filesById.get(id)?.length ?? 0) > 1);
      }
    }
    if (hints) {
      const mods = await modDetails.describe(
        hints,
        inventory,
        disableRepairIds(diagnostic.repairs as readonly StoredRepair[]),
      );
      if (mods.length) {
        ranked[index] = { ...diagnostic, mods };
      }
    }
  }
  const visible = new Set(ranked.flatMap((entry) => entry.repairs));
  return { issues: ranked, repairs: allRepairs.filter((fix) => visible.has(fix)) };
}

export class CrashAnalysisService {
  readonly #instances: InstanceStore;
  readonly #settings: SettingsStore;
  readonly #reports = new Map<string, StoredReport>();
  readonly #history: CrashRepairHistory;
  #repairBusy = false;
  readonly #installModDependency: CrashModDependencyInstaller | null;

  constructor(
    settings: SettingsStore,
    instances: InstanceStore,
    installModDependency: CrashModDependencyInstaller | null = null,
    private readonly historyOptions?: HistoryOptions,
  ) {
    this.#settings = settings;
    this.#instances = instances;
    this.#installModDependency = installModDependency;
    this.#history = new CrashRepairHistory(historyOptions?.userData);
  }

  get repairBusy(): boolean {
    return this.#repairBusy;
  }

  /** Called after all downloads have been verified, with the installer's directory lock held. */
  modCommit(instanceId: string | null = null): ModFileCommit {
    return async (plan) => {
      if (this.#repairBusy) {
        throw new Error('Ya hay una reparación en curso');
      }
      this.#repairBusy = true;
      try {
        const gameDirectory = resolve(plan.root);
        const target = { gameDirectory, instanceId };
        const stamp = await this.#checkDirectory(target);
        const records = await this.#history.read();
        const reportId = safeId('crash');
        const backup = join(gameDirectory, '.replaced-mods', reportId);
        if (this.historyOptions?.canModifyMods?.(gameDirectory) === false) {
          throw new Error('Cierra Minecraft antes de modificar el contenido de esta instancia');
        }
        await commitModFiles(plan, backup, async (files) => {
          if ((await this.#checkDirectory(target)) !== stamp) {
            throw new Error('La carpeta del juego cambió después de la reparación.');
          }
          const update = files.some((file) => file.backup);
          await this.#history.write([
            {
              ...target,
              directoryStamp: stamp,
              repairId: safeId('applied'),
              reportId,
              kind: update ? 'mod-update' : 'mod-install',
              label: update ? 'Actualización de mods' : 'Instalación de mods',
              appliedAt: new Date().toISOString(),
              undoneAt: null,
              undo: { type: 'files', files },
            },
            ...records,
          ]);
        });
      } finally {
        this.#repairBusy = false;
      }
    };
  }

  logForExport(reportId: unknown): string {
    const report = typeof reportId === 'string' && this.#reports.get(reportId);
    if (!report || !report.rawLog.trim()) {
      throw new Error('El registro de este diagnóstico ya no está disponible.');
    }
    return redactSupportText(report.rawLog);
  }

  async analyze(input: CrashAnalysisInput): Promise<MinecraftCrashReport | null> {
    const numericCleanExit =
      input.exit !== null &&
      input.exit.code === 0 &&
      input.exit.signal === null &&
      !input.launchError;
    const preflight = input.launchError instanceof LaunchModDuplicatesError;
    const gameDirectory = resolve(input.gameDirectory);
    // Sodium can wait in a native error dialog before it exits or flushes latest.log.
    // Use this launch's live output only, never a previous session's files.
    const liveDriver = input.sodiumDriverLog !== undefined;
    const readLogs = !preflight && !liveDriver;
    const candidates = new Set<string>(
      readLogs ? [input.launchLogPath, join(gameDirectory, 'logs', 'latest.log')] : [],
    );
    if (readLogs) {
      for (const path of await newestFiles(
        join(gameDirectory, 'crash-reports'),
        /\.(?:txt|log)$/i,
        3,
      )) {
        candidates.add(path);
      }
      for (const path of await newestFiles(gameDirectory, /^hs_err_pid\d+\.log$/i, 2)) {
        candidates.add(path);
      }
    }
    const loaded = (await Promise.all([...candidates].map(loadSource))).filter(
      (value): value is LoadedSource => value !== null,
    );
    const recent = loaded.filter(
      (source) =>
        source.path === input.launchLogPath ||
        source.modifiedAtMs >= input.launchStartedAt - 2_000,
    );
    if (liveDriver) {
      recent.push({
        name: basename(input.launchLogPath),
        path: input.launchLogPath,
        modifiedAtMs: Date.now(),
        content: redact(input.sodiumDriverLog.slice(-maximumCombinedCharacters)),
      });
    } else if (input.launchError) {
      recent.push({
        name: preflight ? 'battly-mod-preflight.txt' : 'battly-launch-error.txt',
        path: 'Battly',
        modifiedAtMs: Date.now(),
        content: redact(preflight ? input.launchError.message : errorText(input.launchError)),
      });
    }
    const perSource = Math.floor(maximumCombinedCharacters / Math.max(1, recent.length));
    for (let index = 0; index < recent.length; index++) {
      const source = recent[index];
      const bounded =
        source.content.length > perSource
          ? source.content.slice(0, Math.floor(perSource / 3)) +
            '\n[registro recortado]\n' +
            source.content.slice(-Math.floor((perSource * 2) / 3) + 30)
          : source.content;
      const content = normalizeDiagnosticText(bounded).replace(
        /(Picked up (?:_JAVA_OPTIONS|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS):)([^\r\n]*)/gi,
        (_line: string, label: string, args: string) =>
          label +
          ' ' +
          (args
            .match(/-Xm[sx]\d+[kmgt]?/gi)
            ?.slice(0, 4)
            .join(' ') ?? '[redacted]'),
      );
      recent[index] = { ...source, content };
    }
    const combinedRecentLogs = recent.map((source) => source.content).join('\n');
    const driver = recent
      .map((source) => detectSodiumDriverFailure(source.content))
      .find((failure) => failure !== null);
    if (liveDriver && !driver) {
      return null;
    }
    const openGlFailure = numericCleanExit && input.exit?.openGlStartupFailure === true;
    const hasFatalFailure =
      !!driver ||
      fatalFailurePattern.test(combinedRecentLogs) ||
      (numericCleanExit && !input.clientReady && recent.some(failedFmlConfig)) ||
      fatalHeapExhaustionPattern.test(combinedRecentLogs) ||
      heapReservationPattern.test(combinedRecentLogs) ||
      invalidHeapSizePattern.test(combinedRecentLogs);
    if (numericCleanExit && !hasFatalFailure && !openGlFailure) {
      return null;
    }
    const coreReportedGracefulExit =
      input.exit !== null &&
      input.exit.code === null &&
      input.exit.signal === null &&
      !input.launchError &&
      !hasFatalFailure &&
      isMinecraftGracefulShutdownMessage(combinedRecentLogs);
    if (coreReportedGracefulExit) {
      return null;
    }
    let detected: Awaited<ReturnType<typeof detectIssues>>;
    if (driver) {
      detected = await diagnoseSodiumDriver(driver, recent, gameDirectory);
    } else if (openGlFailure && !hasFatalFailure) {
      detected = { issues: [openGlDriverIssue(recent)], repairs: [] };
    } else {
      const settings = await this.#settings.snapshot();
      const currentMemoryGb = input.instanceId
        ? (normalizeInstanceDraft(await this.#instances.readInternal(input.instanceId))
            .launchProfile?.ramMaxGb ?? settings.runtime.ramMaxGb)
        : settings.runtime.ramMaxGb;
      detected = await detectIssues(
        recent,
        gameDirectory,
        currentMemoryGb,
        preflight ? input.launchError.loader : undefined,
      );
      if (detected.issues[0]?.guidance && input.launchError) {
        detected.issues[0] = await inspectLaunchFailure(
          detected.issues[0],
          input.launchError,
          gameDirectory,
          input.launchStartedAt,
        );
      }
    }
    if (hasFatalFailure && !detected.issues.some((entry) => entry.severity === 'critical')) {
      detected.issues.unshift(
        issue(
          'reported-game-crash',
          'Minecraft ha registrado un fallo',
          'Minecraft ha guardado un informe de error aunque el proceso haya cerrado con normalidad. Revisa los detalles del registro antes de volver a iniciar.',
          'critical',
          'high',
          matchingEvidence(recent, fatalFailurePattern),
        ),
      );
    }
    if (
      !detected.issues.length &&
      !input.clientReady &&
      !input.launchError &&
      input.exit?.signal === null
    ) {
      const observed = optiFineStartupExit(
        recent.find((source) => source.path === input.launchLogPath),
        input.exit.code,
      );
      if (observed) {
        detected.issues.push(observed);
      }
    }
    const abnormalExit =
      input.exit !== null && (input.exit.code !== 0 || input.exit.signal !== null);
    if (
      !abnormalExit &&
      !input.launchError &&
      !detected.issues.some((issue) => issue.severity === 'critical')
    ) {
      return null;
    }
    const id = safeId('crash');
    const files = new Map<string, string>();
    for (const fix of detected.repairs) {
      const paths =
        fix.operation.kind === 'resolve-mod-conflict'
          ? fix.operation.paths
          : 'path' in fix.operation
            ? [fix.operation.path]
            : [];
      for (const path of paths) {
        try {
          await safeRepairPath(gameDirectory, path);
          files.set(path, await fileStamp(path));
        } catch {
          /* Unsafe or changed targets will be rejected when applying. */
        }
      }
    }
    const rawLog = recent
      .map((source) => `===== ${source.name} =====\n${source.content}`)
      .join('\n\n')
      .slice(-maximumCombinedCharacters);
    this.#reports.set(id, {
      expiresAt: Date.now() + 30 * 60 * 1000,
      rawLog,
      files,
      applied: new Map(),
      gameDirectory,
      instanceId: input.instanceId,
      repairs: new Map(detected.repairs.map((entry) => [entry.id, entry])),
    });
    while (this.#reports.size > 12) {
      this.#reports.delete(this.#reports.keys().next().value as string);
    }
    return {
      id,
      createdAt: new Date().toISOString(),
      exitCode: input.exit?.code ?? null,
      ...(preflight ? { stage: 'preflight' as const } : {}),
      ...(input.clientReady && !preflight && !driver && !openGlFailure
        ? { clientReady: true }
        : {}),
      instanceId: input.instanceId,
      issues: detected.issues.map((entry) => ({
        ...entry,
        repairs: (entry.repairs as readonly StoredRepair[]).map(publicRepair),
      })),
      sources: recent
        .filter((source) => source.path !== 'Battly')
        .map((source) => ({
          name: source.name,
          path: source.path,
          modifiedAt: new Date(source.modifiedAtMs).toISOString(),
        })),
      fingerprint: diagnosticFingerprint(detected.issues),
      engineVersion: dependencyEngineVersion,
      summary: detected.issues.length
        ? `Revisar primero: ${detected.issues[0].title}. ${detected.issues.length} diagnóstico(s) con evidencia local.`
        : 'Battly no ha encontrado una solución automática. Guarda los registros y compártelos en Discord para que podamos ayudarte.',
      rawLog,
    };
  }

  async apply(
    reportId: string,
    repairId: string,
    mesaLibraryPath?: string,
    onProgress?: CrashModDependencyInstallRequest['onProgress'],
  ): Promise<MinecraftCrashRepairResult> {
    const report = this.#reports.get(reportId);
    const repair = report?.repairs.get(repairId);
    if (!report || !repair) {
      throw new TypeError('Crash repair is no longer available');
    }
    if (this.#repairBusy) {
      throw new Error('Ya hay una reparación en curso');
    }
    if (Date.now() > report.expiresAt) {
      throw new Error(
        'El diagnóstico ha caducado. Inicia de nuevo para analizar el estado actual.',
      );
    }
    const release =
      repair.operation.kind === 'install-mod-dependency'
        ? undefined
        : acquireModInstallLock(report.gameDirectory);
    if (repair.operation.kind !== 'install-mod-dependency' && !release) {
      throw new Error('Espera a que termine la otra instalación de mods');
    }
    this.#repairBusy = true;
    try {
      const paths =
        repair.operation.kind === 'resolve-mod-conflict'
          ? repair.operation.paths
          : 'path' in repair.operation
            ? [repair.operation.path]
            : [];
      for (const path of paths) {
        await safeRepairPath(report.gameDirectory, path);
        if (!report.files.has(path) || (await fileStamp(path)) !== report.files.get(path)) {
          throw new Error('El archivo cambió después del diagnóstico. No se aplicó la reparación.');
        }
      }
      const records = await this.#history.read();
      const stamp = await this.#checkDirectory(report);
      if (repair.restored && repair.restored.directoryStamp !== stamp) {
        throw new Error('La carpeta del juego cambió después de la reparación.');
      }
      const expected = repair.restored?.undo;
      const operation = repair.operation;
      if (operation.kind === 'disable-mod' && operation.mixinStamp) {
        if (this.historyOptions?.canModifyMods?.(report.gameDirectory) === false) {
          throw new Error('Cierra Minecraft antes de modificar el contenido de esta instancia');
        }
        if ((await mixinInventoryStamp(report.gameDirectory)) !== operation.mixinStamp) {
          throw new Error('El archivo cambió después del diagnóstico. No se aplicó la reparación.');
        }
      }
      let undo: RepairUndo;
      if (operation.kind === 'adjust-memory') {
        undo = await this.#adjustMemory(report, operation.maximumGb, expected);
      } else if (operation.kind === 'remove-jvm-argument') {
        undo = await this.#removeJvmArgument(report, operation.argument, expected);
      } else if (operation.kind === 'install-mod-dependency') {
        undo = await this.#installDependency(report, reportId, operation, onProgress);
      } else if (operation.kind === 'install-mesa') {
        if (expected) {
          const target = join(report.gameDirectory, 'opengl32.dll');
          if (!report.files.has(target)) {
            await requireAbsent(target);
          } else if ((await fileStamp(target)) !== report.files.get(target)) {
            throw new Error(
              'El archivo cambió después del diagnóstico. No se aplicó la reparación.',
            );
          }
        }
        undo = await this.#installMesa(report, mesaLibraryPath, reportId);
      } else {
        undo = await this.#quarantine(report, paths, reportId);
      }
      const appliedId = safeId('applied');
      const record: RepairRecord = {
        reportId,
        repairId: appliedId,
        kind: operation.kind,
        label:
          operation.kind === 'remove-jvm-argument'
            ? 'Quitar argumento JVM'
            : cleanLine(redactSupportText(repair.label)),
        instanceId: report.instanceId,
        gameDirectory: report.gameDirectory,
        directoryStamp: stamp,
        appliedAt: new Date().toISOString(),
        undoneAt: null,
        undo,
      };
      try {
        await this.#history.write([record, ...records]);
      } catch (error) {
        const restore = await this.#prepareUndo(record);
        await restore();
        throw new Error('No se pudo guardar la reparación. Se ha deshecho el cambio.', {
          cause: error,
        });
      }
      report.repairs.delete(repairId);
      report.applied.set(appliedId, repair);
      return {
        ok: true,
        message: 'Solución aplicada. Puedes deshacerla antes de volver a iniciar.',
        repairId: appliedId,
      };
    } finally {
      release?.();
      this.#repairBusy = false;
    }
  }

  async #checkDirectory({
    gameDirectory,
    instanceId,
  }: Pick<StoredReport, 'gameDirectory' | 'instanceId'>) {
    if (this.historyOptions) {
      const current = instanceId
        ? resolve(await this.#instances.directoryPathInternal(instanceId)) === gameDirectory
        : this.historyOptions.isGameDirectory(gameDirectory);
      if (!current) {
        throw new Error('La carpeta del juego cambió después de la reparación.');
      }
    }
    return directoryStamp(gameDirectory);
  }

  async getRepairHistory(): Promise<readonly MinecraftCrashRepairHistoryEntry[]> {
    const records = await this.#history.read();
    return Promise.all(
      records.map(async (record) => {
        const { repairId, reportId, kind, label, instanceId, appliedAt, undoneAt } = record;
        const canUndo =
          !this.#repairBusy &&
          !isModInstallLocked(record.gameDirectory) &&
          !!record.undo &&
          (await this.#prepareUndo(record).then(
            () => true,
            () => false,
          ));
        const modNames =
          (kind === 'mod-update' || kind === 'mod-install') && record.undo?.type === 'files'
            ? record.undo.files.map((file) => basename(file.relativePath))
            : undefined;
        return {
          repairId,
          reportId,
          kind,
          label,
          instanceId,
          appliedAt,
          undoneAt,
          canUndo,
          modNames,
        };
      }),
    );
  }

  async rollback(repairId: string): Promise<MinecraftCrashRepairResult> {
    if (this.#repairBusy) {
      throw new Error('Ya hay una reparación en curso');
    }
    let release: (() => void) | undefined;
    this.#repairBusy = true;
    try {
      const records = await this.#history.read();
      const record = records.find((entry) => entry.repairId === repairId);
      if (!record?.undo || record.undoneAt) {
        return { ok: false, message: 'Esta reparación ya no se puede deshacer.', repairId: null };
      }
      release = acquireModInstallLock(record.gameDirectory);
      if (!release) {
        throw new Error('Espera a que termine la otra instalación de mods');
      }
      const restoredFiles = new Map<string, string>();
      const restore = await this.#prepareUndo(record, restoredFiles);
      await restore();
      const undoneAt = new Date().toISOString();
      const previous = new Map(
        record.undo.type === 'files'
          ? record.undo.files.map((file) => [file.relativePath, file.previous] as const)
          : [],
      );
      await this.#history.write(
        records.map((entry) => {
          if (entry === record) {
            return { ...entry, undo: null, undoneAt };
          }
          if (
            !previous.size ||
            entry.gameDirectory !== record.gameDirectory ||
            entry.directoryStamp !== record.directoryStamp ||
            entry.undo?.type !== 'files'
          ) {
            return entry;
          }
          // Keep the older change reversible only when the exact file it installed came back.
          const files = entry.undo.files.map((file) => {
            const stamp = restoredFiles.get(join(record.gameDirectory, file.relativePath));
            return stamp && file.installed && previous.get(file.relativePath) === file.installed
              ? { ...file, installed: stamp }
              : file;
          });
          return { ...entry, undo: { ...entry.undo, files } };
        }),
      );
      const report = this.#reports.get(record.reportId);
      const repair = report?.applied.get(repairId);
      if (report && repair && report.expiresAt >= Date.now()) {
        for (const [path, stamp] of restoredFiles) {
          report.files.set(path, stamp);
        }
        report.repairs.set(repair.id, {
          ...repair,
          restored: { directoryStamp: record.directoryStamp, undo: record.undo },
        });
        report.applied.delete(repairId);
      }
      return {
        ok: true,
        message:
          record.kind === 'mod-update' || record.kind === 'mod-install'
            ? 'Battly ha restaurado el estado anterior.'
            : 'La reparación se ha deshecho.',
        repairId: null,
      };
    } finally {
      release?.();
      this.#repairBusy = false;
    }
  }

  // The list and the actual rollback use the same checks. Never reuse a plan from the list.
  async #prepareUndo(
    record: RepairRecord,
    restoredFiles?: Map<string, string>,
  ): Promise<() => Promise<void>> {
    const { instanceId, undo } = record;
    if (!undo || (await this.#checkDirectory(record)) !== record.directoryStamp) {
      throw new Error('La carpeta del juego cambió después de la reparación.');
    }
    if (undo.type === 'files') {
      return prepareFileRestore(record, undo.files, restoredFiles);
    }
    const ramChanged = 'La RAM cambió después de reparar. No se sobrescribirá.';
    if (undo.type === 'global-memory' && !instanceId) {
      const current = await this.#settings.snapshot();
      const { runtime } = current;
      if (
        runtime.ramMinGb !== undo.after.ramMinGb ||
        runtime.ramMaxGb !== undo.after.ramMaxGb ||
        runtime.autoRamEnabled !== undo.after.autoRamEnabled
      ) {
        throw new Error(ramChanged);
      }
      return async () => {
        await this.#settings.save({ ...current, runtime: { ...runtime, ...undo.before } });
      };
    }
    if (!instanceId) {
      throw new Error('No se pudo verificar la instancia.');
    }
    const current = normalizeInstanceDraft(await this.#instances.readInternal(instanceId));
    const profile = current.launchProfile;
    if (!profile) {
      throw new Error('La configuración de la instancia ha cambiado.');
    }
    if (undo.type === 'jvm') {
      const args = profile.jvmArgs.split(/\s+/);
      let next = 0;
      const previous = undo.layout.map((value) => value ?? args[next++]).join('');
      if (
        argumentStamp(profile.jvmArgs) !== undo.after ||
        argumentStamp(previous) !== undo.before
      ) {
        throw new Error('Los argumentos cambiaron después de reparar. No se sobrescribirán.');
      }
      return async () => {
        await this.#instances.update(instanceId, {
          ...current,
          launchProfile: { ...profile, jvmArgs: previous },
        });
      };
    }
    if (
      undo.type !== 'instance-memory' ||
      profile.ramMinGb !== undo.after.ramMinGb ||
      profile.ramMaxGb !== undo.after.ramMaxGb
    ) {
      throw new Error(ramChanged);
    }
    return async () => {
      await this.#instances.update(instanceId, {
        ...current,
        launchProfile: { ...profile, ...undo.before },
      });
    };
  }

  async #adjustMemory(
    report: StoredReport,
    maximumGb: number,
    expected?: RepairUndo,
  ): Promise<RepairUndo> {
    const changed = 'La RAM cambió después de reparar. No se sobrescribirá.';
    if (report.instanceId) {
      const original = normalizeInstanceDraft(
        await this.#instances.readInternal(report.instanceId),
      );
      const profile = original.launchProfile ?? {
        javaPath: '',
        javaVersion: 'global' as const,
        jvmArgs: '',
        ramMinGb: null,
        ramMaxGb: null,
      };
      const { ramMinGb, ramMaxGb } = profile;
      if (
        expected?.type === 'instance-memory' &&
        (ramMinGb !== expected.before.ramMinGb || ramMaxGb !== expected.before.ramMaxGb)
      ) {
        throw new Error(changed);
      }
      const after = { ramMinGb: Math.min(ramMinGb ?? 1, maximumGb), ramMaxGb: maximumGb };
      await this.#instances.update(report.instanceId, {
        ...original,
        launchProfile: { ...profile, ...after },
      });
      return { type: 'instance-memory', before: { ramMinGb, ramMaxGb }, after };
    }
    const original = await this.#settings.snapshot();
    const { ramMinGb, ramMaxGb, autoRamEnabled } = original.runtime;
    if (
      expected?.type === 'global-memory' &&
      (ramMinGb !== expected.before.ramMinGb ||
        ramMaxGb !== expected.before.ramMaxGb ||
        autoRamEnabled !== expected.before.autoRamEnabled)
    ) {
      throw new Error(changed);
    }
    const after = {
      autoRamEnabled: false,
      ramMinGb: Math.min(ramMinGb, maximumGb),
      ramMaxGb: maximumGb,
    };
    await this.#settings.save({ ...original, runtime: { ...original.runtime, ...after } });
    return { type: 'global-memory', before: { ramMinGb, ramMaxGb, autoRamEnabled }, after };
  }

  async #removeJvmArgument(
    report: StoredReport,
    argument: string,
    expected?: RepairUndo,
  ): Promise<RepairUndo> {
    if (!report.instanceId) {
      throw new Error('Abre Ajustes > Java para editar los argumentos globales');
    }
    const original = normalizeInstanceDraft(await this.#instances.readInternal(report.instanceId));
    const profile = original.launchProfile;
    if (!profile) {
      throw new Error('La instancia no tiene argumentos JVM propios');
    }
    const before = argumentStamp(profile.jvmArgs);
    if (expected?.type === 'jvm' && expected.before !== before) {
      throw new Error('Los argumentos cambiaron después de reparar. No se sobrescribirán.');
    }
    const variants = new Set([argument, argument.startsWith('-') ? argument : '-' + argument]);
    const args = profile.jvmArgs.split(/(\s+)/);
    if (!args.some((value) => variants.has(value))) {
      throw new Error('El argumento ya no está en la instancia');
    }
    // Keep only removed tokens and spacing. Unrelated JVM values may contain credentials.
    const layout = args.map((value, i) => (i % 2 || variants.has(value) ? value : null));
    const retained = args.flatMap((value, i) =>
      layout[i] === null ? [args[i - 1] ?? '', value] : [],
    );
    const nextArgs = retained.join('').trim();
    await this.#instances.update(report.instanceId, {
      ...original,
      launchProfile: { ...profile, jvmArgs: nextArgs },
    });
    return { type: 'jvm', before, after: argumentStamp(nextArgs), layout };
  }

  async #quarantine(
    report: StoredReport,
    targets: readonly string[],
    reportId: string,
  ): Promise<RepairUndo> {
    if (!targets.length) {
      throw new Error('No quedan archivos que apartar.');
    }
    const files: RepairFile[] = [];
    const moves: FileMove[] = [];
    for (const target of new Set(targets)) {
      const relativePath = relative(report.gameDirectory, target);
      const backup = join(report.gameDirectory, '.battly-crash-backups', reportId, relativePath);
      await safeRepairPath(report.gameDirectory, backup);
      await requireAbsent(backup);
      moves.push({ from: target, to: backup, stamp: report.files.get(target)! });
    }
    await moveRepairFiles(report.gameDirectory, moves, (move, stamp) => {
      files.push({
        relativePath: relative(report.gameDirectory, move.from),
        backup: stamp,
        previous: move.stamp,
        installed: null,
      });
    });
    return { type: 'files', files };
  }

  async #installDependency(
    report: StoredReport,
    reportId: string,
    operation: Extract<RepairOperation, { readonly kind: 'install-mod-dependency' }>,
    onProgress?: CrashModDependencyInstallRequest['onProgress'],
  ): Promise<RepairUndo> {
    if (!this.#installModDependency) {
      throw new Error('La instalación automática de dependencias no está disponible');
    }
    for (const [path, stamp] of report.files) {
      if (
        isInside(join(report.gameDirectory, 'mods'), path) &&
        (await fileStamp(path).catch(() => '')) !== stamp
      ) {
        throw new Error('El archivo cambió después del diagnóstico. No se aplicó la reparación.');
      }
    }
    const currentInventory = await readCrashModInventory(report.gameDirectory);
    if (
      !currentInventory.complete ||
      currentInventory.filesById.has(operation.dependencyId) ||
      !operation.owners.length ||
      operation.owners.some((owner) => currentInventory.filesById.get(owner)?.length !== 1)
    ) {
      throw new Error(
        'La lista de mods ha cambiado o no se pudo comprobar completa. Vuelve a analizar antes de instalar dependencias.',
      );
    }
    const modsDirectory = join(report.gameDirectory, 'mods');
    const existing = new Set((await readdir(modsDirectory)).map((name) => name.toLowerCase()));
    const committed: RepairFile[] = [];
    const installed = [
      ...new Set(
        (
          await this.#installModDependency({
            commit: async (plan) => {
              if (resolve(plan.root) !== report.gameDirectory || committed.length) {
                throw new Error('No se pudo verificar la instancia.');
              }
              const backup = join(report.gameDirectory, '.battly-crash-backups', reportId, 'mods');
              await commitModFiles(plan, backup, (files) => {
                committed.push(...files);
              });
            },
            onProgress,
            dependencyId: operation.dependencyId,
            requiredVersion: operation.requiredVersion,
            gameVersion: operation.gameVersion,
            loader: operation.loader,
            gameDirectory: report.gameDirectory,
          })
        ).map((path) => resolve(path)),
      ),
    ];
    if (committed.length) {
      return { type: 'files', files: committed };
    }
    if (!installed.length) {
      throw new Error('Modrinth no devolvió ningún archivo instalable');
    }
    const files: RepairFile[] = [];
    for (const target of installed) {
      if (dirname(target) !== modsDirectory || !/\.jar$/i.test(target)) {
        throw new TypeError('Installed dependency escapes the mods directory');
      }
      // The installer can return pre-existing dependencies it merely verified.
      if (existing.has(basename(target).toLowerCase())) {
        continue;
      }
      await safeRepairPath(report.gameDirectory, target);
      files.push({
        relativePath: relative(report.gameDirectory, target),
        installed: await fileStamp(target),
        backup: null,
      });
    }
    if (!files.length) {
      throw new Error('No se instalaron dependencias nuevas.');
    }
    return { type: 'files', files };
  }

  async #installMesa(
    report: StoredReport,
    selectedPath: string | undefined,
    reportId: string,
  ): Promise<RepairUndo> {
    if (process.platform !== 'win32') {
      throw new Error('Mesa3D local sólo está disponible en Windows');
    }
    if (
      !selectedPath ||
      !isAbsolute(selectedPath) ||
      basename(selectedPath).toLowerCase() !== 'opengl32.dll'
    ) {
      throw new CrashRepairFileRequiredError();
    }
    const info = await lstat(selectedPath);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size < 100_000 ||
      info.size > 100 * 1024 * 1024
    ) {
      throw new TypeError('El DLL de Mesa3D no es válido');
    }
    const handle = await open(selectedPath, 'r');
    try {
      const signature = Buffer.alloc(2);
      await handle.read(signature, 0, 2, 0);
      if (signature.toString('ascii') !== 'MZ') {
        throw new TypeError('El archivo no es una biblioteca de Windows');
      }
    } finally {
      await handle.close();
    }
    const target = join(report.gameDirectory, 'opengl32.dll');
    const backup = join(report.gameDirectory, '.battly-crash-backups', reportId, 'opengl32.dll');
    await safeRepairPath(report.gameDirectory, target);
    await safeRepairPath(report.gameDirectory, backup);
    await requireAbsent(backup);
    let previous: string | null = null;
    try {
      const targetInfo = await lstat(target);
      if (!targetInfo.isFile() || targetInfo.isSymbolicLink()) {
        throw new TypeError('El opengl32.dll actual no es seguro');
      }
      await mkdir(dirname(backup), { recursive: true });
      await moveExclusive(target, backup);
      previous = await fileStamp(backup);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    try {
      await copyFile(selectedPath, target, constants.COPYFILE_EXCL);
    } catch (error) {
      if (previous) {
        await moveExclusive(backup, target);
      }
      throw error;
    }
    return {
      type: 'files',
      files: [
        { relativePath: 'opengl32.dll', installed: await fileStamp(target), backup: previous },
      ],
    };
  }
}

export class CrashRepairFileRequiredError extends Error {
  constructor() {
    super('Selecciona el archivo opengl32.dll de Mesa3D');
    this.name = 'CrashRepairFileRequiredError';
  }
}
