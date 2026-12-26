import { lstat, readdir } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  identifyWorldsFile,
  type ManualWorldsFile,
  type WorldsContent,
  type WorldsFile,
} from './worlds-content';

type Candidates = Map<number, WorldsFile[]>;

async function realDirectory(path: string) {
  const info = await lstat(path).catch(() => undefined);
  return info?.isDirectory() && !info.isSymbolicLink();
}

/** Search only installed content. Never take a path or a download URL from a peer. */
export async function installedWorldsFiles(
  content: WorldsContent,
  directories: readonly string[],
  signal: AbortSignal,
  verified?: (completed: number) => void,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const missing: Record<WorldsFile['kind'], Candidates> = { mod: new Map(), pack: new Map() };
  for (const file of content.files) {
    const sizes = missing[file.kind];
    sizes.set(file.size, [...(sizes.get(file.size) ?? []), file]);
  }
  for (const directory of directories) {
    signal.throwIfAborted();
    if (found.size === content.files.length) {
      break;
    }
    if (!(await realDirectory(directory))) {
      continue;
    }
    for (const kind of ['mod', 'pack'] as const) {
      const sizes = missing[kind];
      const root = join(directory, kind === 'mod' ? 'mods' : 'resourcepacks');
      if (!sizes.size || !(await realDirectory(root))) {
        continue;
      }
      const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        signal.throwIfAborted();
        if (!sizes.size) {
          break;
        }
        if (
          !entry.isFile() ||
          entry.name.startsWith('.') ||
          extname(entry.name).toLowerCase() !== (kind === 'mod' ? '.jar' : '.zip')
        ) {
          continue;
        }
        const path = join(root, entry.name);
        const info = await lstat(path).catch(() => undefined);
        if (!info?.isFile()) {
          continue;
        }
        const files = sizes.get(info.size);
        if (!files) {
          continue;
        }
        const match = await identifyWorldsFile(path, files, signal).catch(() => undefined);
        if (!match) {
          continue;
        }
        found.set(match.sha256, path);
        verified?.(found.size);
        files.splice(files.indexOf(match), 1);
        if (!files.length) {
          sizes.delete(info.size);
        }
      }
    }
  }
  signal.throwIfAborted();
  return found;
}

export interface WorldsFilePicker {
  open(url: string): Promise<void>;
  select(name: string, extension: 'jar' | 'zip'): Promise<string | undefined>;
}

/** Lives only for one missing file in the current, locally confirmed join attempt. */
export class ManualWorldsDownload {
  #chosen?: string;
  #busy = false;
  #checked = new Map<string, string>();
  constructor(
    readonly file: ManualWorldsFile,
    readonly index: number,
    private readonly downloads: string,
    private readonly signal: AbortSignal,
  ) {}

  async action(action: unknown, picker: WorldsFilePicker): Promise<void> {
    this.signal.throwIfAborted();
    if (this.#busy || this.#chosen) {
      return;
    }
    this.#busy = true;
    try {
      const { slug, fileId, kind, name } = this.file;
      if (action === 'open') {
        const category = kind === 'mod' ? 'mc-mods' : 'texture-packs';
        await picker
          .open(`https://www.curseforge.com/minecraft/${category}/${slug}/files/${fileId}`)
          .catch(() => {
            throw new Error('No se pudo abrir CurseForge. Vuelve a intentarlo.');
          });
      } else if (action === 'select') {
        const path = await picker.select(name, kind === 'mod' ? 'jar' : 'zip');
        this.signal.throwIfAborted();
        if (!path) {
          return;
        }
        if (
          extname(path).toLowerCase() !== extname(name).toLowerCase() ||
          !(await this.#matches(path))
        ) {
          throw new Error(
            'El archivo no coincide con el de la sala. Elige la versión indicada en CurseForge.',
          );
        }
        this.#chosen = path;
      } else {
        throw new TypeError('Acción de BattlyWorlds no válida');
      }
    } finally {
      this.#busy = false;
    }
  }

  async #matches(path: string): Promise<boolean | undefined> {
    // A browser or antivirus can still hold the finished file open. Retry I/O
    // errors on the next scan, but don't hash the same wrong version every second.
    const match = await identifyWorldsFile(path, [this.file], this.signal).catch(
      (error: NodeJS.ErrnoException) => (error.code ? undefined : false),
    );
    this.signal.throwIfAborted();
    return match === undefined ? undefined : Boolean(match);
  }

  async #scan(): Promise<string | undefined> {
    if (!(await realDirectory(this.downloads))) {
      return;
    }
    const ext = extname(this.file.name);
    const stem = basename(this.file.name, ext).toLowerCase();
    const entries = await readdir(this.downloads, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      this.signal.throwIfAborted();
      if (!entry.isFile() || extname(entry.name).toLowerCase() !== ext.toLowerCase()) {
        continue;
      }
      const name = entry.name.slice(0, -ext.length).toLowerCase();
      // Browsers append a number to a duplicate download. Ignore partial downloads.
      if (name !== stem && name.replace(/ \(\d+\)$/, '') !== stem) {
        continue;
      }
      const path = join(this.downloads, entry.name);
      const info = await lstat(path).catch(() => undefined);
      if (!info?.isFile() || info.size !== this.file.size) {
        continue;
      }
      const stamp = [info.ino, info.mtimeMs, info.ctimeMs].join(':');
      if (this.#checked.get(path) === stamp) {
        continue;
      }
      const matches = await this.#matches(path);
      if (matches) {
        return path;
      }
      if (matches === false) {
        this.#checked.set(path, stamp);
      }
    }
  }

  async wait(notify: () => void, download?: () => Promise<string | undefined>): Promise<string> {
    const existing = await this.#scan();
    this.signal.throwIfAborted();
    if (existing) {
      return existing;
    }
    const fetched = await download?.();
    this.signal.throwIfAborted();
    if (fetched) {
      return fetched;
    }
    notify();
    for (;;) {
      await delay(1000, undefined, { signal: this.signal });
      if (this.#chosen) {
        return this.#chosen;
      }
      if (this.#busy) {
        continue;
      }
      const found = await this.#scan();
      if (found) {
        return found;
      }
    }
  }
}
