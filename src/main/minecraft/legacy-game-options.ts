import { randomUUID } from 'node:crypto';
import {
  constants,
  copyFileSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { MinecraftLaunchEventSink, MinecraftLaunchOptions } from './launcher-adapter';
import { prepareAccessibilityOnboarding } from './accessibility-onboarding';
import { prepareCustomClientSettings } from './custom-client-settings';
import { isInside } from './repair-files';

export function fullscreenStartupFailed(log: string): boolean {
  const failure = log.indexOf(
    "[Client thread/ERROR]: Couldn't toggle fullscreen\n" +
      'org.lwjgl.LWJGLException: Failed to set display mode (-2)',
  );
  // The vanilla 1.8.9 startup frame distinguishes this from pressing F11 in a running game.
  const startup = log.indexOf('at ave.am(SourceFile:486) [1.8.9.jar:', failure);
  const fatal = log.indexOf(
    '[Client thread/FATAL]: Unreported exception thrown!\n' +
      'java.lang.RuntimeException: No OpenGL context found in the current thread',
    startup,
  );
  return failure >= 0 && startup > failure && fatal > startup;
}

function recoverWindowedLaunch(
  options: MinecraftLaunchOptions,
  emit: MinecraftLaunchEventSink,
  args: readonly unknown[],
): void {
  if (
    options.installOnly ||
    options.version.id !== '1.8.9' ||
    options.version.customId ||
    options.core?.loader.enabled ||
    options.window?.fullscreen !== false ||
    [...(options.gameArguments ?? []), ...args].some(
      (arg) => typeof arg === 'string' && /^--fullscreen(?:=|$)/.test(arg),
    )
  ) {
    return;
  }
  const file = join(options.gameDirectory, 'options.txt');
  const logs = join(options.gameDirectory, 'logs');
  const latest = join(logs, 'latest.log');
  try {
    if (
      !isInside(realpathSync(options.root), realpathSync(options.gameDirectory)) ||
      lstatSync(logs).isSymbolicLink()
    ) {
      return;
    }
    const config = lstatSync(file);
    const log = lstatSync(latest);
    if (
      !config.isFile() ||
      !log.isFile() ||
      config.size > 1024 * 1024 ||
      log.size > 1024 * 1024 ||
      config.mtimeMs > log.mtimeMs
    ) {
      return;
    }
    // Only the ASCII setting changes, even for an old file in a local code page.
    const original = readFileSync(file, 'latin1');
    const updated = original.replace(/^fullscreen:true$/gm, 'fullscreen:false');
    if (
      original === updated ||
      !fullscreenStartupFailed(readFileSync(latest, 'utf8').replaceAll('\r\n', '\n'))
    ) {
      return;
    }
    const pending = `${file}.${randomUUID()}.pending`;
    writeFileSync(pending, updated, { encoding: 'latin1', flag: 'wx', mode: config.mode });
    try {
      copyFileSync(file, `${file}.battly-before-fullscreen.bak`, constants.COPYFILE_EXCL);
      renameSync(pending, file);
    } catch {
      unlinkSync(pending);
      return;
    }
  } catch {
    // Missing evidence, a previous backup or a read-only profile must not prevent launch.
    return;
  }
  emit({
    type: 'log',
    stream: 'game',
    message:
      '[Battly/INFO] Minecraft 1.8.9 will start in a window after the previous fullscreen failure. Original settings saved in options.txt.battly-before-fullscreen.bak',
  });
}

export function prepareLegacyGameOptionsBeforeSpawn(
  options: MinecraftLaunchOptions,
  emit: MinecraftLaunchEventSink,
  gameArguments?: readonly unknown[],
): void {
  // Installed profiles can supply a literal --gameDir instead of the placeholder.
  const index = gameArguments?.lastIndexOf('--gameDir') ?? -1;
  const declared = index >= 0 ? gameArguments?.[index + 1] : undefined;
  let validGameDirectory = index < 0;
  if (typeof declared === 'string' && isAbsolute(declared)) {
    const directory = resolve(declared);
    const fromRoot = relative(resolve(options.root), directory);
    if (!isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`)) {
      options = { ...options, gameDirectory: directory };
      validGameDirectory = true;
    }
  }
  prepareCustomClientSettings(options);
  prepareAccessibilityOnboarding(options);
  // Wait for the final arguments to respect profile-specific --gameDir and --fullscreen.
  if (gameArguments && validGameDirectory) {
    recoverWindowedLaunch(options, emit, gameArguments);
  }
  // 1.7's fixed occlusion buffer cannot hold the chunks requested by newer options files.
  if (options.installOnly || !/^1\.7(?:\.\d+)?$/.test(options.version.id)) {
    return;
  }
  const path = join(options.gameDirectory, 'options.txt');
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  const corrected = source.replace(
    /^(renderDistance:)(\d+)(\r?)$/gm,
    (line: string, prefix: string, value: string, ending: string) =>
      Number(value) > 16 ? `${prefix}16${ending}` : line,
  );
  if (corrected === source) {
    return;
  }
  // Keep the first original options file; repeated launches must not replace this backup.
  try {
    copyFileSync(path, `${path}.battly-before-1.7.bak`, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }
  writeFileSync(path, corrected, 'utf8');
  emit({
    type: 'log',
    stream: 'game',
    message: '[Battly/INFO] Minecraft 1.7 render distance limited to 16 chunks for compatibility',
  });
}

// Keep preparation errors as rejected promises for existing async callers.
// eslint-disable-next-line @typescript-eslint/require-await
export async function prepareLegacyGameOptions(
  options: MinecraftLaunchOptions,
  emit: MinecraftLaunchEventSink,
): Promise<void> {
  prepareLegacyGameOptionsBeforeSpawn(options, emit);
}
