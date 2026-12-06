import { normalizeInstanceDraft, type InstanceSummary } from '../../shared/minecraft/instance';
import type { ManagedJavaSnapshot } from '../../shared/settings/java-runtime-contract';
import type { RuntimeSettings, SettingsSnapshot } from '../../shared/settings/settings-contract';

const runtimeKeys = ['ramMinGb', 'ramMaxGb', 'autoRamEnabled', 'windowFullscreen', 'startupSoundEnabled', 'launchBoostEnabled',
  'windowWidth', 'windowHeight', 'hideLauncherOnGameStart', 'minimizeWhilePreparing', 'downloadConcurrency'] as const;
const integerLimits = new Map<string, [number, number]>([
  ['windowWidth', [320, 7680]], ['windowHeight', [240, 4320]], ['downloadConcurrency', [1, 500]],
]);
export type SupportRuntime = Pick<RuntimeSettings, (typeof runtimeKeys)[number]>;
const instanceKeys = ['name', 'description', 'version', 'loader', 'loaderVersion'];

function onlyKeys(value: unknown, keys: readonly string[], code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).some(key => !keys.includes(key))) throw new Error(code);
  return value as Record<string, unknown>;
}

export function supportSettingsPatch(value: unknown): Partial<SupportRuntime> {
  const envelope = onlyKeys(value, ['runtime'], 'remote_settings_invalid');
  const patch = onlyKeys(envelope.runtime, runtimeKeys, 'remote_settings_invalid');
  if (!Object.keys(patch).length) throw new Error('remote_settings_invalid');
  for (const [key, val] of Object.entries(patch)) {
    const limits = integerLimits.get(key);
    if (limits) {
      if (typeof val !== 'number' || !Number.isInteger(val) || val < limits[0] || val > limits[1]) {
        throw new Error('remote_settings_invalid');
      }
      continue;
    }
    if (key === 'ramMinGb' || key === 'ramMaxGb') {
      if (typeof val !== 'number' || !Number.isFinite(val) || val < 0.5 || val > 64) throw new Error('remote_ram_invalid');
    } else if (typeof val !== 'boolean') throw new Error('remote_settings_invalid');
  }
  return { ...patch } as Partial<SupportRuntime>;
}

export function supportJava(snapshot: ManagedJavaSnapshot) {
  return {
    selectedMajor: snapshot.selectedMajor,
    runtimes: snapshot.runtimes.map(({ major, installed, selected, version }) => ({
      major, installed, selected, version: version && /^[a-z\d][a-z\d.+_-]{0,79}$/i.test(version) ? version : null,
    })),
  };
}

export function supportRuntime(runtime: RuntimeSettings, premium: boolean): SupportRuntime {
  const { ramMinGb, ramMaxGb, autoRamEnabled, windowFullscreen, windowWidth, windowHeight,
    hideLauncherOnGameStart, minimizeWhilePreparing, downloadConcurrency } = runtime;
  return { ramMinGb, ramMaxGb, autoRamEnabled, windowFullscreen, windowWidth, windowHeight,
    hideLauncherOnGameStart, minimizeWhilePreparing, downloadConcurrency,
    startupSoundEnabled: premium && runtime.startupSoundEnabled, launchBoostEnabled: premium && runtime.launchBoostEnabled };
}

export function supportSettings(snapshot: SettingsSnapshot, java: ManagedJavaSnapshot, premium: boolean) {
  const { minimumGb, maximumGb, totalGb } = snapshot.autoRamRecommendation;
  return { runtime: supportRuntime(snapshot.runtime, premium),
    memory: { minimumGb, maximumGb, totalGb }, premium, java: supportJava(java) };
}

export function supportInstanceDraft(input: unknown) {
  return normalizeInstanceDraft(onlyKeys(input, instanceKeys, 'remote_instance_fields_invalid'));
}

export function supportInstance({ id, name, description, version, loader, loaderVersion }: InstanceSummary) {
  return { id, name, description, version, loader, loaderVersion };
}
