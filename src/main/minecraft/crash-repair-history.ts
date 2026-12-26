import { lstat, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type { MinecraftCrashRepairHistoryEntry } from '../../shared/minecraft/crash-report-contract';
import { instanceIdPattern, type InstanceLaunchProfile } from '../../shared/minecraft/instance';
import type { RuntimeSettings } from '../../shared/settings/settings-contract';
import { writeFileAtomically } from '../files/atomic-file';
import {
  decodePrivateData,
  isEncryptedData,
  isProtectedDataPath,
  registerPrivateMetadataRoot,
} from '../storage/protected-data';

type GlobalMemory = Pick<RuntimeSettings, 'ramMinGb' | 'ramMaxGb' | 'autoRamEnabled'>;
type InstanceMemory = Pick<InstanceLaunchProfile, 'ramMinGb' | 'ramMaxGb'>;

export interface RepairFile {
  readonly relativePath: string;
  readonly installed: string | null;
  readonly backup: string | null;
  /** Identity of the previous file before moving it changed its ctime. */
  readonly previous?: string;
}

export type RepairUndo =
  | { type: 'global-memory'; before: GlobalMemory; after: GlobalMemory }
  | { type: 'instance-memory'; before: InstanceMemory; after: InstanceMemory }
  | { type: 'jvm'; layout: (string | null)[]; before: string; after: string }
  | { type: 'files'; files: readonly RepairFile[] };

export interface RepairRecord extends Omit<MinecraftCrashRepairHistoryEntry, 'canUndo'> {
  readonly gameDirectory: string;
  readonly directoryStamp: string;
  readonly undo: RepairUndo | null;
}

const limit = 50;
const maximumBytes = 4 * 1024 * 1024;
const invalidHistory = 'No se pudo verificar el historial de reparaciones.';

function validRecord(entry: RepairRecord): boolean {
  return (
    !!entry &&
    /^applied-[a-f0-9]{16}$/.test(entry.repairId) &&
    /^crash-[a-f0-9]{16}$/.test(entry.reportId) &&
    (entry.instanceId === null || instanceIdPattern.test(entry.instanceId)) &&
    typeof entry.label === 'string' &&
    entry.label.length <= 420 &&
    Number.isFinite(Date.parse(entry.appliedAt)) &&
    (entry.undoneAt === null ||
      (entry.undo === null && Number.isFinite(Date.parse(entry.undoneAt)))) &&
    typeof entry.directoryStamp === 'string' &&
    typeof entry.gameDirectory === 'string' &&
    isAbsolute(entry.gameDirectory) &&
    [
      'adjust-memory',
      'remove-jvm-argument',
      'disable-mod',
      'quarantine-file',
      'install-mod-dependency',
      'resolve-mod-conflict',
      'install-mesa',
      'mod-update',
      'mod-install',
    ].includes(entry.kind)
  );
}

/** Undo data is private. Never load a manifest from an instance or a downloaded modpack. */
export class CrashRepairHistory {
  readonly #file?: string;
  #memory: readonly RepairRecord[] = [];

  constructor(userData?: string) {
    if (userData) {
      // This file has no legacy plaintext format. Keep it out of the startup migration.
      const root = join(userData, 'repairs');
      registerPrivateMetadataRoot(root, ['history.json']);
      this.#file = join(root, 'v1', 'history.json');
    }
  }

  async read(): Promise<readonly RepairRecord[]> {
    if (!this.#file) {
      return this.#memory;
    }
    if (!isProtectedDataPath(this.#file)) {
      throw new Error(invalidHistory);
    }
    for (const path of [dirname(dirname(this.#file)), dirname(this.#file), this.#file]) {
      const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          return null;
        }
        throw error;
      });
      if (!info) {
        return [];
      }
      if (
        info.isSymbolicLink() ||
        (path === this.#file ? !info.isFile() || info.size > maximumBytes * 2 : !info.isDirectory())
      ) {
        throw new Error(invalidHistory);
      }
    }
    const bytes = await readFile(this.#file);
    if (!isEncryptedData(bytes)) {
      throw new Error(invalidHistory);
    }
    const data = JSON.parse(decodePrivateData(this.#file, bytes).toString('utf8')) as {
      version: number;
      records: RepairRecord[];
    };
    if (
      data?.version !== 1 ||
      !Array.isArray(data.records) ||
      data.records.length > limit ||
      !data.records.every(validRecord)
    ) {
      throw new Error(invalidHistory);
    }
    return data.records;
  }

  async write(entries: readonly RepairRecord[]): Promise<void> {
    const records = entries.slice(0, limit);
    if (!this.#file) {
      this.#memory = records;
      return;
    }
    const payload = JSON.stringify({ version: 1, records });
    if (
      !isProtectedDataPath(this.#file) ||
      Buffer.byteLength(payload) > maximumBytes ||
      !records.every(validRecord)
    ) {
      throw new Error(invalidHistory);
    }
    await writeFileAtomically(this.#file, payload);
  }
}
