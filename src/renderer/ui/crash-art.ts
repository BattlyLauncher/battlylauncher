import files from '../assets/crash/files.svg';
import graphics from '../assets/crash/graphics.svg';
import java from '../assets/crash/java.svg';
import memory from '../assets/crash/memory.svg';
import mods from '../assets/crash/mods.svg';
import network from '../assets/crash/network.svg';
import repaired from '../assets/crash/repaired.svg';
import unknown from '../assets/crash/unknown.svg';
import watchdog from '../assets/crash/watchdog.svg';

export function crashArt(issueId: string): string {
  switch (issueId) {
    case 'repaired':
      return repaired;
    case 'watchdog':
      return watchdog;
    case 'sodium-driver':
    case 'sodium-lwjgl-conflict':
    case 'opengl-driver':
    case 'opengl-gpu-fence':
    case 'gpu-native-crash':
    case 'vulkan-loader':
    case 'vulkan-device':
    case 'legacy-fullscreen':
    case 'x11-display':
      return graphics;
    case 'java-heap':
    case 'jvm-reservation':
    case 'invalid-heap-size':
    case 'native-memory':
    case 'metaspace':
    case 'java-environment-memory':
      return memory;
    case 'wrong-java':
    case 'java-spawn-denied':
    case 'java-spawn-missing':
    case 'bad-jvm-argument':
    case 'bytecode-verification':
    case 'legacy-launchwrapper':
    case 'forge-java-module':
    case 'native-architecture':
    case 'native-library':
    case 'linux-library-mapping':
    case 'stack-overflow':
      return java;
    case 'download-inactivity':
    case 'download-integrity':
    case 'dns-failure':
    case 'tls-certificate':
    case 'session-expired':
      return network;
    case 'disk-full':
    case 'file-replace-denied':
    case 'access-denied':
    case 'corrupt-jar':
    case 'broken-config':
    case 'world-corruption':
    case 'world-lock':
      return files;
    case 'duplicate-mods':
    case 'binary-mod-conflict':
    case 'mixin-conflict':
    case 'fabric-missing-renderer':
    case 'friendsandfoes-crown':
    case 'missing-class':
    case 'libloader-file-missing':
    case 'loader-inheritance':
    case 'optifine-forge-unavailable':
    case 'optifine-service-load':
    case 'optifine-windows-exit-126':
    case 'fabric-class-tweaker':
    case 'fabric-incompatible-mods':
    case 'fabric-ignored-jars':
    case 'fabric-namespace-mismatch':
    case 'fml-incompatible-mods':
    case 'invalid-mod-module':
    case 'ignored-wrong-loader':
    case 'dependency-unsatisfiable':
    case 'dependency-loader-installation':
    case 'dependency-language':
    case 'dependency-cycle':
    case 'dependency-environment':
    case 'dependency-nested':
      return mods;
    default:
      return unknown;
  }
}
