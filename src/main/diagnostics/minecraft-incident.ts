import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { cpus, release, totalmem } from 'node:os';
import { join } from 'node:path';
import type { MinecraftCrashReport } from '../../shared/minecraft/crash-report-contract';
import { redactSupportText } from './redaction';

export interface MinecraftIncidentInput {
  report: MinecraftCrashReport;
  gameDirectory: string;
  version: string;
  loader?: string | null;
  loaderVersion?: string | null;
  safeMode?: boolean;
  installOnly?: boolean;
}

// Leave space for the transport envelope. Never reopen logs, unpack jars or run a system probe.
const budget = 57 * 1024;
const sensitive =
  /\[Not Secure\]|\b(?:chat|whisper|player|username|uuid|bearer|cookie|authorization|credentials?|session|email|profile|pinHash|private key|jwt|xuid|pin|otp|login)\b|setting user|logged in as|connecting to|accounts?|password|passwd|secret|session[-_ ]?id|(?:api|access|client)[-_ ]?key|token|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b|[\da-f]{32,}|[A-Za-z0-9_=-]{64,}|[^\s@]{1,128}@[^\s@]+\.\w+/i;

function safeLabel(value: unknown, limit = 160): string | undefined {
  if (typeof value !== 'string' || value.length > limit || sensitive.test(value)) {
    return;
  }
  return /^[\p{L}\p{N} _.,+()[\]#~%®™-]+$/u.test(value) ? value.trim() || undefined : undefined;
}

function technicalLine(value: string): string {
  if (sensitive.test(value)) {
    return '';
  }
  // Cut the entire path, including any spaces in folder names. Never forward a command line.
  return redactSupportText(
    value
      .replace(
        /(?:\w{2,12}:\/\/|www\.|[A-Za-z]:[\\/]|\\\\|(?:^|[\s"'(=:])\/|file:|--[a-z])[\s\S]*/i,
        ' [ruta]',
      )
      .replace(/(?:\.\.[\\/]|~[\\/]|[\w.-]{1,128}\\)[\s\S]*/, '[ruta]')
      .replace(/\b(?:[\da-f]{1,4}:){2,}[\da-f:]+/gi, '[IP]')
      .replace(/\b[\w=-]{40,}\b/g, '[id]')
      .replace(/[\p{Cc}\p{Cf}]/gu, ' '),
  ).trim();
}

function compact(value: string, limit: number, truncated: () => void): string {
  if (value.length <= limit) {
    return value;
  }
  truncated();
  const head = Math.floor(limit / 2);
  return value.slice(0, head) + '\n…\n' + value.slice(-(limit - head - 3));
}

function readRuntime(log: string) {
  type Memory = { minimumMiB?: unknown; maximumMiB?: unknown };
  const fields: {
    version?: string;
    loader?: string;
    loaderVersion?: string;
    minMemoryMiB?: number;
    maxMemoryMiB?: number;
  } = {};
  const mib = (n: unknown) =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 1048576 ? n : undefined;
  for (const match of log.matchAll(/\[launch-(context|memory)\] (\{[^\r\n]{1,16000}\})/g)) {
    try {
      const data = JSON.parse(match[2]) as Memory & {
        minecraft?: { id?: unknown };
        loader?: { enabled?: unknown; type?: unknown; build?: unknown };
        memory?: Memory;
      };
      if (match[1] === 'context') {
        fields.version = safeLabel(data.minecraft?.id, 64);
        fields.loader =
          data.loader?.enabled === false ? 'vanilla' : safeLabel(data.loader?.type, 64);
        fields.loaderVersion =
          fields.loader === 'vanilla' ? undefined : safeLabel(data.loader?.build, 64);
      }
      const memory = match[1] === 'context' ? data.memory : data;
      fields.minMemoryMiB = mib(memory?.minimumMiB) ?? fields.minMemoryMiB;
      fields.maxMemoryMiB = mib(memory?.maximumMiB) ?? fields.maxMemoryMiB;
    } catch {
      /* Older records and truncated lines can lack the full context. */
    }
  }
  const loaded =
    /Loading Minecraft ([\w.+-]+) with (Fabric|Quilt|Forge|NeoForge) Loader ([\w.+-]+)/i.exec(log);
  if (loaded) {
    fields.version = safeLabel(loaded[1], 64);
    fields.loader = loaded[2].toLowerCase();
    fields.loaderVersion = safeLabel(loaded[3], 64);
  }
  return fields;
}

function systemDetails(log: string, report: MinecraftCrashReport) {
  const driver = report.issues.find((i) => i.driver)?.driver;
  const gpu =
    /(?:Graphics card #\d+ name|OpenGL Renderer|OpenGL renderer string|Backend API):[ \t]*([^\r\n]{1,160})/i.exec(
      log,
    )?.[1];
  const java = /(?:Java Version:|Java is|Java version)[ \t"]+(\d[\d._+a-z-]{0,40})/i.exec(log)?.[1];
  return {
    os:
      process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux',
    osVersion: safeLabel(release()),
    arch: process.arch,
    ramMiB: Math.round(totalmem() / 1048576),
    cpu: safeLabel(cpus()[0]?.model.split('@')[0]),
    gpu: safeLabel(gpu?.split('/')[0]) ?? safeLabel(driver?.vendor),
    java,
    electron: process.versions.electron,
  };
}

// Use the same normalized, launch-scoped sources the local crash panel already selected.
// Keep Java exceptions and frames, including a nested cause even in long, repetitive traces.
function diagnosticDetails(report: MinecraftCrashReport, log: string, truncated: () => void) {
  const exception =
    /^(?:Caused by: |Suppressed: |Exception in thread "[^"]{1,100}" )?([\w.$]*(?:Exception|Error|Throwable|Failure))\b/;
  const frame = /^(?:at [\w.$@:/<>-]+\([^)]{1,450}\)|\.\.\. \d+ (?:more|common frames omitted))/;
  const clue =
    /^(?:GLFW error |WGL:|Mod loading error|Failure message:|Incompatible mods|Minecraft crashed|(?:# )?EXCEPTION_ACCESS_VIOLATION|minecraft-java-core launch failed|Could not reserve enough space|A fatal error has been detected)|(?:\/(?:FATAL|ERROR)\]|\[(?:ERROR|FATAL)\]).*(?:failed|exception|crash|unable|error|incompatible)/i;
  const lines = new Set<string>();
  const traces: string[][] = [];
  // StackOverflowError often repeats a few frames thousands of times.
  const cleanedFrames = new Map<string, string>();
  let trace: string[] | undefined;
  const firstEvidence = report.issues[0]?.evidence[0]?.line;
  for (const issue of report.issues.slice(0, 10)) {
    for (const mod of issue.mods?.slice(0, 12) ?? []) {
      const id = safeLabel(mod.id, 96);
      if (id) {
        lines.add(
          [issue.id, id, safeLabel(mod.version, 64), mod.missing ? 'missing' : '']
            .filter(Boolean)
            .join(' '),
        );
      }
    }
    if (issue.driver) {
      const { vendor, installed, required } = issue.driver;
      lines.add(
        [vendor, safeLabel(installed), 'required', safeLabel(required)].filter(Boolean).join(' '),
      );
    }
    for (const row of issue.evidence.slice(0, 5)) {
      const line = row.line.slice(0, 420);
      if (!/\[launch-context\]|^[\s{]*"/.test(line)) {
        lines.add(technicalLine(line));
      }
    }
  }
  for (const raw of log.split(/\r?\n/)) {
    if (!raw.trim() || raw.length > 4000) {
      continue;
    }
    // Forge module identifiers use '@' in stack frames. Strip the module prefix only
    // from recognized JVM frames, preserving the failing class and line number.
    const line = raw
      .trim()
      .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z +/, '')
      .replace(/^at (?:[A-Z_]+\/)?[\w.$-]{1,96}@[\w.+-]{1,64}\/(?=[\w.$<>]+\()/, 'at ');
    const cause = exception.test(line);
    const stack = trace && frame.test(line);
    if (!cause && !stack && !clue.test(line)) {
      continue;
    }
    if (line.length > 1400) {
      truncated();
    }
    const clean = cleanedFrames.get(line) ?? technicalLine(line.slice(0, 1400));
    if (stack && cleanedFrames.size < 64 && line.length <= 512) {
      cleanedFrames.set(line, clean);
    }
    if (!clean) {
      continue;
    }
    if (cause && (!trace || !/^(?:Caused by:|Suppressed:)/.test(line))) {
      trace = [];
      traces.push(trace);
    }
    if ((stack || cause) && trace) {
      trace.push(clean);
    } else {
      lines.add(clean);
    }
  }
  const chosen =
    traces.find((t) => firstEvidence && t.some((l) => l.includes(firstEvidence))) ?? traces.at(-1);
  const cause =
    chosen
      ?.slice()
      .reverse()
      .find((line) => line.startsWith('Caused by:')) ?? chosen?.[0];
  const errorName = cause?.match(exception)?.[1]?.split('.').pop()?.slice(0, 96);
  for (const t of traces) {
    if (t !== chosen) {
      for (const line of t) {
        lines.add(line);
      }
    }
  }
  lines.delete('');
  const context = compact([...lines].join('\n'), 22000, truncated);
  return {
    message: (
      cause ||
      technicalLine(report.issues[0]?.title ?? '') ||
      'Minecraft se cerró inesperadamente'
    ).slice(0, 1400),
    errorName,
    stack: chosen && compact(chosen.join('\n'), 9000, truncated),
    log: context || undefined,
  };
}

async function realDirectory(path: string) {
  const info = await lstat(path).catch(() => undefined);
  return info?.isDirectory() && !info.isSymbolicLink();
}

// Inspect only direct entries. A modpack can contain thousands of files.
async function listFiles(
  directory: string,
  pattern: RegExp,
  folders: boolean,
  limit: number,
  truncated: () => void,
) {
  const names: string[] = [];
  if (!(await realDirectory(directory))) {
    return names;
  }
  try {
    let examined = 0;
    for await (const entry of await opendir(directory, { bufferSize: 64 })) {
      if (++examined > 1200) {
        truncated();
        break;
      }
      if (!(entry.isFile() && pattern.test(entry.name)) && !(folders && entry.isDirectory())) {
        continue;
      }
      // Resource and shader packs can receive the 8-character "active: " marker.
      const clean = safeLabel(entry.name, folders ? 152 : 160);
      if (!clean || clean.startsWith('.') || entry.isSymbolicLink()) {
        continue;
      }
      if (names.length >= limit) {
        truncated();
        break;
      }
      names.push(clean);
    }
  } catch {
    truncated();
  }
  return names.sort();
}

async function readOptionsFile(file: string, truncated: () => void) {
  const maxBytes = 96 * 1024;
  try {
    const meta = await lstat(file);
    if (!meta.isFile() || meta.nlink !== 1 || meta.size > maxBytes) {
      truncated();
      return '';
    }
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.dev !== meta.dev ||
        info.ino !== meta.ino ||
        info.size > maxBytes
      ) {
        truncated();
        return '';
      }
      const bytes = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      return bytes.toString('utf8', 0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      truncated();
    }
    return '';
  }
}

const optionKey =
  /^(?:renderDistance|simulationDistance|graphicsMode|maxFps|fullscreen|enableVsync|mipmapLevels|biomeBlendRadius|entityDistanceScaling|particles|guiScale|ao|useVbo|renderClouds|preferredGraphicsBackend|enableGlDebug|enableFbo|fboEnable)$/;
const optionValue =
  /^(?:true|false|-?\d{1,6}(?:\.\d{1,10})?|fancy|fast|off|auto|default|opengl|vulkan)$/i;

// Never serialize the parsed config. Third-party mods can add arbitrary settings here.
function sodiumOptions(text: string, options: Map<string, string>) {
  if (!text) {
    return;
  }
  const section = (input: unknown, key: string): unknown => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(input, key)) {
      return;
    }
    return (input as Record<string, unknown>)[key];
  };
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    return;
  }
  const quality = section(settings, 'quality');
  const performance = section(settings, 'performance');
  const advanced = section(settings, 'advanced');
  for (const key of ['weather_quality', 'leaves_quality']) {
    const value = section(quality, key);
    if (typeof value === 'string' && /^(?:DEFAULT|FAST|FANCY)$/i.test(value)) {
      options.set('sodium.' + key, value.toUpperCase());
    }
  }
  const threads = section(performance, 'chunk_builder_threads');
  if (typeof threads === 'number' && Number.isInteger(threads) && threads >= 0 && threads <= 256) {
    options.set('sodium.chunk_builder_threads', String(threads));
  }
  const flags = {
    quality: ['vignette'],
    advanced: ['use_advanced_staging_buffers'],
    performance: [
      'use_translucent_face_sorting',
      'use_block_face_culling',
      'use_entity_culling',
      'use_fog_occlusion',
      'always_defer_chunk_updates',
      'animate_only_visible_textures',
      'use_no_error_context',
    ],
  };
  for (const [group, keys] of Object.entries(flags)) {
    const source = group === 'quality' ? quality : group === 'advanced' ? advanced : performance;
    for (const key of keys) {
      const value =
        key === 'always_defer_chunk_updates'
          ? (section(source, key + '_v2') ?? section(source, key))
          : section(source, key);
      if (typeof value === 'boolean') {
        options.set('sodium.' + key, String(value));
      }
    }
  }
}

async function inventory(input: MinecraftIncidentInput, truncated: () => void) {
  const root = input.gameDirectory;
  const options = new Map([
    ['safeMode', String(!!input.safeMode)],
    ['installOnly', String(!!input.installOnly)],
    ['clientReady', String(!!input.report.clientReady)],
  ]);
  const optionList = () => [...options].map(([key, value]) => key + '=' + value);
  // The safe-mode service has already restored the original files at this point.
  if (input.safeMode || input.installOnly || !(await realDirectory(root))) {
    return { options: optionList(), mods: [], resourcepacks: [], shaders: [], configs: [] };
  }
  const config = join(root, 'config');
  const hasConfig = await realDirectory(config);
  const [mods, packs, shaders, configs, settings, sodium, ...shaderSettings] = await Promise.all([
    listFiles(join(root, 'mods'), /\.jar$/i, false, 500, truncated),
    listFiles(join(root, 'resourcepacks'), /\.zip$/i, true, 100, truncated),
    listFiles(join(root, 'shaderpacks'), /\.zip$/i, true, 100, truncated),
    listFiles(config, /\.(?:toml|json5?|cfg|ini|properties|ya?ml|conf)$/i, false, 100, truncated),
    readOptionsFile(join(root, 'options.txt'), truncated),
    hasConfig ? readOptionsFile(join(config, 'sodium-options.json'), truncated) : '',
    readOptionsFile(join(root, 'optionsshaders.txt'), truncated),
    ...(hasConfig
      ? ['iris.properties', 'oculus.properties'].map((name) =>
          readOptionsFile(join(config, name), truncated),
        )
      : []),
  ]);
  const activePacks = new Set<string>();
  const activeShaders = new Set<string>();
  sodiumOptions(sodium, options);
  for (const line of settings.split(/\r?\n/)) {
    const split = line.indexOf(':');
    const key = line.slice(0, split),
      value = line.slice(split + 1);
    if (optionKey.test(key) && optionValue.test(value)) {
      options.set(key, value);
    }
    if (key !== 'resourcePacks') {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) {
        for (const pack of parsed.slice(0, 100)) {
          if (typeof pack === 'string') {
            activePacks.add(pack.replace(/^file\//, ''));
          }
        }
      }
    } catch {
      /* Invalid preferences do not invalidate the crash. */
    }
  }
  for (const text of shaderSettings) {
    const enabled = /^enableShaders=(true|false)\s*$/m.exec(text)?.[1];
    if (enabled) {
      options.set('enableShaders', enabled);
    }
    const selected = /^shaderPack=([^\r\n]{1,160})/m.exec(text)?.[1];
    if (enabled !== 'false' && selected) {
      activeShaders.add(selected.trim());
    }
  }
  const marked = (names: string[], active: Set<string>) =>
    [...active]
      .filter((name) => names.includes(name))
      .map((name) => 'active: ' + name)
      .concat(names.filter((name) => !active.has(name)));
  return {
    options: optionList(),
    mods,
    configs,
    resourcepacks: marked(packs, activePacks),
    shaders: marked(shaders, activeShaders),
  };
}

export async function buildMinecraftIncident(input: MinecraftIncidentInput) {
  const report = input.report;
  const raw = report.rawLog.slice(-180000);
  const log = raw.replace(/^.*(?:\[(?:System )?CHAT\]|\[Not Secure\]).*$/gim, '');
  let truncated =
    report.issues.length > 10 ||
    raw.length !== report.rawLog.length ||
    /\[(?:registro recortado|log truncated)\]/.test(log);
  const cut = () => {
    truncated = true;
  };
  const runtime = readRuntime(log);
  const issues = report.issues.slice(0, 10).map(({ id, title, confidence, severity, mods }) => ({
    id: id.slice(0, 96),
    title: technicalLine(title.slice(0, 160)).slice(0, 160) || id,
    confidence,
    severity,
    ...(mods?.length
      ? {
          mods: mods
            .slice(0, 8)
            .map((mod) => safeLabel(mod.id, 64))
            .filter((name): name is string => !!name && /^[a-z0-9._-]+$/i.test(name)),
        }
      : {}),
  }));
  const result = {
    category: issues[0]?.id ?? (report.exitCode === null ? 'game-start-failed' : 'game-exit-code'),
    ...diagnosticDetails(report, log, cut),
    exitCode: report.exitCode ?? undefined,
    system: systemDetails(log, report),
    game: {
      ...runtime,
      version: runtime.version ?? safeLabel(input.version, 64),
      loader: runtime.loader ?? safeLabel(input.loader, 64) ?? 'vanilla',
      loaderVersion:
        runtime.loaderVersion ??
        (runtime.loader === 'vanilla' ? undefined : safeLabel(input.loaderVersion, 64)),
      ...(await inventory(input, cut)),
    },
    issues,
    truncated,
  };
  // Bound actual serialized bytes including escaped characters. Keep the exception and the
  // active pack list before trimming long inventories or unrelated console context.
  const size = () => Buffer.byteLength(JSON.stringify(result));
  if (size() > budget) {
    result.truncated = true;
    if (result.log) {
      result.log = compact(result.log, 4000, cut);
    }
    let excess = size() - budget;
    for (const entries of [
      result.game.configs,
      result.game.mods,
      result.game.shaders,
      result.game.resourcepacks,
    ]) {
      while (entries.length && excess > 0) {
        excess -= Buffer.byteLength(JSON.stringify(entries.pop())) + (entries.length ? 1 : 0);
      }
    }
    if (excess > 0) {
      result.log = undefined;
      if (result.stack) {
        result.stack = compact(result.stack, 4000, cut);
      }
    }
  }
  return result;
}

export type MinecraftIncident = Awaited<ReturnType<typeof buildMinecraftIncident>>;
