import { win32 } from 'node:path';
import type { MinecraftCrashIssue } from '../../shared/minecraft/crash-report-contract';
import { isMinecraftClientReadyMessage } from '../../shared/minecraft/launch-contract';
import type { DiagnosticSource } from './local-crash-diagnostics';
import { CoreLaunchFailure } from './core-launch-failure';
import { downloadTimeout } from './launch-download-retry';
import { fullscreenStartupFailed } from './legacy-game-options';
import { findWindowsFileHolders, windowsBlockPolicy } from './windows-file-holders';

type Guidance = NonNullable<MinecraftCrashIssue['guidance']>;

// See launch-diagnostics.md for reproductions, counterexamples and remedies.
const spawnDenied =
  /\bspawn(?:Sync)?(?:\s+(?:[^\r\n]{0,800}[\\/])?javaw?(?:\.exe)?)?\s+(?:EPERM|EACCES)\b/i;
const renameDenied = /\b(?:EPERM|EACCES|EBUSY):[^\r\n]{0,160}\brename\b/i;
const fileDenied =
  /\b(?:EPERM|EACCES|EBUSY):[^\r\n]{0,160}\b(?:open|unlink|truncate)\s+['"]([a-z]:[\\/][^\r\n"]{1,4096})['"]\s*$/i;
const missingVulkan =
  /(?:Failed to (?:locate|load) library:|UnsatisfiedLinkError:[^\r\n]{0,100})\s*['"]?vulkan-1\.dll\b/i;
const invalidVulkanDevice = /vkGetPhysicalDeviceProperties:\s*Invalid physicalDevice\b/i;
const memoryOption =
  /Picked up (_JAVA_OPTIONS|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS):[^\r\n]*?-Xm[sx]\d+/i;
const memoryError =
  /Java heap space|GC overhead limit exceeded|(?:initial|minimum) heap size set to a larger value than the maximum heap size|Could not reserve enough space/i;

function destination(line: string): string | undefined {
  // The target may contain spaces and apostrophes. Never inspect a guessed path.
  return fileDenied.exec(line)?.[1] ?? / -> ['"]([^\r\n"]{1,4096})['"]\s*$/i.exec(line)?.[1];
}

function visibleFile(line: string): string | undefined {
  const name = win32.basename(
    destination(line) ??
      /Failed to download (?:critical )?file: (.{1,256}?) - /i.exec(line)?.[1] ??
      '',
  );
  return /^[\p{L}\p{N}_. ()+-]{1,120}$/u.test(name) && !/^[a-f0-9]{32,}$/i.test(name)
    ? name
    : undefined;
}

export function isVulkanProbe(line: string): boolean {
  return missingVulkan.test(line) || /Failed to load Vulkan loader/i.test(line);
}

// A probe can appear twice (the launch transcript and latest.log); only one
// copy may include the later OpenGL fallback. Inspect the order within each.
export function recoveredVulkan(sources: readonly DiagnosticSource[]): boolean {
  return sources.some(({ content }) => {
    if (!missingVulkan.test(content) && !invalidVulkanDevice.test(content)) {
      return false;
    }
    let sawProbe = false;
    for (const line of content.split(/\r?\n/)) {
      if (/\[CHAT\]/i.test(line)) {
        continue;
      }
      if (missingVulkan.test(line) || invalidVulkanDevice.test(line)) {
        sawProbe = true;
      } else if (
        sawProbe &&
        (/Using graphics backend (?:OpenGL|Vulkan)|OpenGL (?:version|renderer):|joined the game/i.test(
          line,
        ) ||
          isMinecraftClientReadyMessage(line))
      ) {
        return true;
      }
    }
    return false;
  });
}

export function launchDiagnostics(
  sources: readonly DiagnosticSource[],
  recovered = recoveredVulkan(sources),
): MinecraftCrashIssue[] {
  const found = new Map<string, MinecraftCrashIssue>();
  // Prefer the terminal launcher exception over earlier retries and duplicate game logs.
  const ordered = [...sources].sort(
    (a, b) =>
      Number(b.name === 'battly-launch-error.txt') - Number(a.name === 'battly-launch-error.txt'),
  );
  for (const { name, content } of ordered) {
    const lines = content.split(/\r?\n/).filter((line) => !/\[CHAT\]/i.test(line));
    const find = (pattern: RegExp) => lines.find((line) => pattern.test(line));
    function record(
      id: string,
      title: string,
      description: string,
      line: string,
      guidance: Guidance = {},
      uncertain = false,
    ) {
      if (found.has(id)) {
        return;
      }
      found.set(id, {
        id,
        title,
        description,
        guidance,
        severity: uncertain ? 'warning' : 'critical',
        confidence: uncertain ? 'medium' : 'high',
        evidence: [{ file: name, line: line.trim().slice(0, 420) }],
        repairs: [],
      });
    }
    const fullscreen = find(/Couldn't toggle fullscreen/);
    if (fullscreen && fullscreenStartupFailed(lines.join('\n'))) {
      record(
        'legacy-fullscreen',
        'Minecraft 1.8.9 no pudo activar la pantalla completa',
        'En Ajustes, busca «Pantalla de Minecraft», desmarca «Iniciar Minecraft en pantalla completa» y vuelve a jugar.',
        fullscreen,
      );
    }
    const unavailable = lines.find((line, index) => {
      if (!line.includes('Caused by: java.io.FileNotFoundException:')) {
        return false;
      }
      for (const frame of lines.slice(index + 1, index + 33)) {
        if (!/^\s*at /.test(frame)) {
          break;
        }
        if (frame.includes('org.minimallycorrect.libloader.LibLoaderChained$Library.openStream(')) {
          return true;
        }
      }
      return false;
    });
    if (unavailable) {
      record(
        'libloader-file-missing',
        'LibLoader no encontró una de sus librerías',
        'Prueba a iniciar una copia de la instancia sin LibLoader. Si Forge indica que otro mod lo necesita, busca una versión compatible de ese mod.',
        unavailable,
      );
    }
    const denied = find(spawnDenied);
    if (
      denied &&
      (name === 'battly-launch-error.txt' ||
        /\bjavaw?(?:\.exe)?\b/i.test(denied) ||
        find(
          /Comando de Java preparado|minecraft-java-core launch failed: spawn|\[launch-memory\]/i,
        ))
    ) {
      record(
        'java-spawn-denied',
        'El sistema impidió iniciar Java',
        'Comprueba que puedes ejecutar el Java seleccionado en Battly. En Windows, revisa el historial de protección a la hora del fallo.',
        denied,
      );
    }
    const missing = find(/\bspawn(?:Sync)? (?:[^\r\n]{0,800}[\\/])?javaw?(?:\.exe)? ENOENT\b/i);
    if (missing) {
      record(
        'java-spawn-missing',
        'Comprueba la ruta de Java y la carpeta del juego',
        'Revisa la ruta de Java en los ajustes de esta versión o instancia. Si ya no existe, vuelve a la selección automática.',
        missing,
        {},
        true,
      );
    }
    const rename = find(renameDenied);
    const file = rename ?? find(fileDenied);
    if (file) {
      record(
        rename ? 'file-replace-denied' : 'access-denied',
        rename ? 'Battly no pudo sustituir el archivo' : 'El juego no puede acceder a un archivo',
        'Guarda la partida y cierra las otras instancias que usen ese archivo. Si sigue fallando, comprueba los permisos de la carpeta y el historial de protección.',
        file,
        { file: visibleFile(file) },
      );
    }
    const timeout = find(downloadTimeout);
    if (timeout) {
      const ms = /inactivity timeout after (\d{1,8}) ms/i.exec(timeout)?.[1];
      record(
        'download-inactivity',
        'La descarga dejó de recibir datos',
        'Vuelve a intentarlo con una conexión estable. Si se repite, prueba otra red de confianza.',
        timeout,
        { file: visibleFile(timeout), inactivityMs: ms ? Number(ms) : undefined },
      );
    }
    const hash = find(
      /(?:Minecraft core|Java download|Battly Client (?:library|built-in)) checksum mismatch|(?:Native archive|Minecraft client|Client download) integrity check failed|Verified download hash mismatch|Failed to download file, the file contents differ from what was expected|Failed to download (?:critical )?file: .+ - (?:SHA-1 mismatch|Download incomplete:|Downloaded JAR file appears to be corrupted)/i,
    );
    if (hash) {
      record(
        'download-integrity',
        'El archivo descargado no coincide con el original',
        'Repite la descarga. Si vuelve a fallar, comprueba si la red te pide iniciar sesión y prueba otra conexión.',
        hash,
      );
    }
    const invalidDevice = find(invalidVulkanDevice);
    const vulkan = find(missingVulkan);
    if (invalidDevice && !recovered) {
      record(
        'vulkan-device',
        'Vulkan no pudo consultar la tarjeta gráfica',
        'Actualiza el controlador de tu gráfica. Para probar con OpenGL, cierra Minecraft, guarda una copia de options.txt de esta instalación y cambia solo la línea preferredGraphicsBackend a preferredGraphicsBackend:"opengl".',
        invalidDevice,
      );
    } else if (vulkan && !recovered) {
      const fatal = /Exception in thread|Caused by:|FATAL/i.test(vulkan);
      record(
        'vulkan-loader',
        'Falta la biblioteca de Vulkan',
        'Actualiza el controlador de tu gráfica desde la web del fabricante. Si tu versión lo permite, prueba OpenGL. Evita descargar DLL sueltas.',
        vulkan,
        { file: 'vulkan-1.dll' },
        !fatal,
      );
    }
    const legacy = find(
      /ClassCastException:.*jdk\.internal\.loader\.ClassLoaders\$AppClassLoader cannot be cast to (?:class )?(?:java\.base\/)?java\.net\.URLClassLoader/i,
    );
    if (legacy && find(/net\.minecraft\.launchwrapper\.Launch\b/)) {
      record(
        'legacy-launchwrapper',
        'Este perfil de LaunchWrapper necesita Java 8',
        'Selecciona Java 8 solo para esta versión o instancia. Mantén la selección automática en los demás perfiles.',
        legacy,
      );
    }
    const forge = find(
      /IllegalAccessError:.*cpw\.mods\.modlauncher\.SecureJarHandler.*sun\.security\.util\.ManifestEntryVerifier/,
    );
    if (forge && find(/does not export sun\.security\.util/)) {
      record(
        'forge-java-module',
        'Forge no puede acceder a una clase de Java',
        'Actualiza Forge dentro de la misma versión de Minecraft y selecciona una versión de Java compatible con ese Forge.',
        forge,
      );
    }
    const mapping = find(/\.so(?:\.\d+)*:.*failed to map segment from shared object/i);
    if (mapping) {
      record(
        'linux-library-mapping',
        'Linux no pudo cargar una biblioteca nativa',
        'Comprueba si la carpeta de la biblioteca permite ejecutar archivos. Si es temporal, usa una carpeta privada en una unidad que lo permita.',
        mapping,
      );
    }
    const display = find(/X11: The DISPLAY environment variable is missing/i);
    if (display && find(/Failed to initialize GLFW|GLFW error 65550/i)) {
      record(
        'x11-display',
        'Minecraft no encuentra la pantalla de X11',
        'Abre Battly desde la sesión gráfica y comprueba que tiene acceso a X11 o XWayland.',
        display,
      );
    }
    const env = find(memoryOption);
    const heap = env && find(memoryError);
    if (
      env &&
      heap &&
      (/-Xmx\d+/i.test(env) || !/Java heap space|GC overhead limit exceeded/i.test(heap))
    ) {
      const options = env
        .match(/-Xm[sx]\d+[kmgt]?/gi)
        ?.slice(0, 4)
        .join(' ');
      record(
        'java-environment-memory',
        'Java recibió un límite de memoria externo',
        'Revisa los valores de -Xmx y -Xms en las variables de entorno de Java. Si los cambias, reinicia Battly para que se apliquen.',
        memoryOption.exec(env)?.[1] + ' ' + options + '\n' + heap,
      );
    }
  }
  return [...found.values()];
}

// Consult Windows only for the real terminal exception, never a pasted message,
// chat, prior log or unrelated process. The result is not appended to rawLog.
export async function inspectLaunchFailure(
  issue: MinecraftCrashIssue,
  error: unknown,
  gameDirectory: string,
  launchStartedAt: number,
): Promise<MinecraftCrashIssue> {
  if (!issue.guidance || !(error instanceof Error)) {
    return issue;
  }
  if (process.platform !== 'win32') {
    return issue;
  }
  const isSpawn = issue.id === 'java-spawn-denied' && spawnDenied.test(error.message);
  const isFile =
    (issue.id === 'file-replace-denied' && renameDenied.test(error.message)) ||
    (issue.id === 'access-denied' && fileDenied.test(error.message));
  if (!isSpawn && !isFile) {
    return issue;
  }
  const target = isFile
    ? destination(error.message)
    : error instanceof CoreLaunchFailure
      ? error.javaExecutable
      : undefined;
  const roots = [gameDirectory];
  const [holders, policy] = await Promise.all([
    target && isFile ? findWindowsFileHolders(target, roots) : [],
    target ? windowsBlockPolicy(target, launchStartedAt, isFile ? roots : undefined) : undefined,
  ]);
  return { ...issue, guidance: { ...issue.guidance, windows: { holders, policy } } };
}
