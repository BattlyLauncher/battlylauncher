import { constants, copyFile, link, lstat, readdir, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { resolve, relative, join, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { TextDecoder } from 'node:util';
import { readPrivateFileWindow } from '../files/read-private-file-window';
import { redactSupportText } from '../diagnostics/redaction';
import { formatLog4jText } from '../../shared/minecraft/log4j-log';
const contentRoots = new Set([
  'instances',
  'versions',
  'mods',
  'resourcepacks',
  'shaderpacks',
  'saves',
  'logs',
  'config',
]);
const maximumTextBytes = 16 * 1024;
const protectedFilename =
  /^(?:\.env(?:\..*)?|.*(?:account|credential|authentication|oauth|secret|token|keyring|keystore|password|vault).*|private.*|cookies?(?:\..*)?|local storage|session storage|indexeddb|\.remote-.*|\.git|\.ssh|\.gnupg|battly-data(?:\..*)?|launcher_profiles(?:\..*)?|usercache\.json|login data|web data)$/i;
const privateKeyExtension = /\.(?:pem|pfx|key|p12|jks|db|sqlite3?)(?:-(?:wal|shm))?$/i;
const privatePlayerData = /^(?:banned-(?:ips|players)\.json|ops\.json|whitelist\.json|user(?:name)?cache\.json|playerdata|chatlogs?|realms_persistence\.json|socialInteractions\.json|id_(?:rsa|ed25519)|\.netrc|\.npmrc)$/i;
const accessibleName = (name: string): boolean =>
  !protectedFilename.test(name) && !privateKeyExtension.test(name) && !privatePlayerData.test(name);
const logExtension = /\.(?:log|jsonl)(?:\.gz)?$/i;
const textExtension = /\.(?:log|jsonl|txt|json|cfg|conf|properties|toml|ini|ya?ml|xml|md|csv|lang|mcmeta)$/i;
const previewBytes = 56 * 1024;
const pngOrJpeg = /\.(?:png|jpe?g)$/i;
const crashFile = /(?:^|\/)(?:crash-reports\/[^/]+\.(?:txt|log)|hs_err_pid\d+\.log)$/i;
const catalogCrashPath = /^(?:instances\/[A-Za-z0-9_-]+\/)?(?:crash-reports\/[^/]+\.(?:txt|log)|hs_err_pid\d+\.log)$/i;
const archivePattern = /^(?:instances\/[^/]+\/)?(?:mods\/[^/]+\.jar(?:\.disabled)?|(?:resourcepacks|shaderpacks)\/[^/]+\.zip)$/i;
const archiveId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const settingsFile = /^(?:instances\/[^/]+\/)?(?:options\.txt|config\/(?:[^/]+\/)*[^/]+\.(?:cfg|conf|properties|toml|ini))$/i;
const uploadFolder = /^(?:instances\/[A-Za-z0-9_-]+\/)?config$/;
const newConfig = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.(?:cfg|conf|properties|toml|ini)$/;
const settingLine = /^(\s*[a-zA-Z0-9_.-]+\s*[:=]\s*)(true|false|-?\d+(?:\.\d+)?)(\s*)$/;
const revisionOf = (text: string) => createHash('sha256').update(text).digest('hex');
const pendingWrites = new Set<string>();
async function exclusively<T>(file: string, operation: () => Promise<T>): Promise<T> {
  if (pendingWrites.has(file)) {throw new Error('remote_file_changed');}
  pendingWrites.add(file);
  try { return await operation(); } finally { pendingWrites.delete(file); }
}

// Only scalar settings can be created, never scripts, paths or arbitrary text.
function validConfig(name: string, text: string): boolean {
  const seen = new Set<string>();
  let section = '';
  for (const line of text.split(/\r?\n/)) {
    if (!line) {continue;}
    const header = line.match(/^\[([a-zA-Z][a-zA-Z0-9_.-]{0,79})\]$/);
    if (header && /\.(?:ini|toml)$/.test(name)) {
      section = header[1];
      continue;
    }
    const match = line.match(/^[ \t]*([a-zA-Z][a-zA-Z0-9_.-]{0,79})[ \t]*=[ \t]*(?:true|false|-?\d{1,10}(?:\.\d{1,6})?)[ \t]*$/);
    if (!match) {return false;}
    const key = section + '/' + match[1];
    if (seen.has(key) || /(?:credential|token|password|secret|api[_-]?key|session|authorization|cookie)/i.test(key)) {return false;}
    seen.add(key);
  }
  return seen.size > 0;
}

function isSettingEdit(original: string, updated: string): boolean {
  const before = original.split(/\r?\n/);
  const after = updated.split(/\r?\n/);
  if (before.length !== after.length) {return false;}
  return after.every((line, index) => {
    if (line === before[index]) {return true;}
    const old = before[index].match(settingLine);
    const next = line.match(settingLine);
    return !!old && !!next && old[1] === next[1] && next[2].length <= 16 &&
      /^(true|false)$/.test(old[2]) === /^(true|false)$/.test(next[2]);
  });
}

export class RemoteFiles {
  constructor(private readonly root: string, private readonly sensitiveValue = '') {}

  private redact(value: string): string {
    return redactSupportText(value, this.sensitiveValue);
  }

  private async contentPath(value: unknown, options: { write?: boolean; allowMissing?: boolean } = {}): Promise<string> {
    if (typeof value !== 'string' || value.length > 2048 || value.includes('\0')) {
      throw new TypeError('Invalid content path');
    }
    const parts = value === '' ? [] : value.replaceAll('\\', '/').split('/');
    if (parts.some((part) => !accessibleName(part))) {
      throw new Error('Protected file');
    }
    if (
      (options.write && (parts.length < 2 || !contentRoots.has(parts[0]))) ||
      parts.some((part) => !part || part === '.' || part === '..' || /[:<>|?*]|[ .]$/.test(part) ||
        /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part))
    ) {
      throw new Error('Path outside Battly content');
    }

    const target = resolve(this.root, ...parts);
    const local = relative(resolve(this.root), target);
    if (local.startsWith('..')) {
      throw new Error('Path outside Battly content');
    }

    let current = resolve(this.root);
    if ((await lstat(current)).isSymbolicLink()) {
      throw new Error('Linked root is not accessible remotely');
    }
    for (let index = 0; index < parts.length; index += 1) {
      current = join(current, parts[index]);
      try {
        if ((await lstat(current)).isSymbolicLink()) {
          throw new Error('Links are not accessible remotely');
        }
      } catch (error) {
        const missingFinalEntry =
          options.allowMissing &&
          index === parts.length - 1 &&
          (error as NodeJS.ErrnoException).code === 'ENOENT';
        if (missingFinalEntry) {
          break;
        }
        throw error;
      }
    }
    return target;
  }

  async list(value: unknown, page: unknown = undefined, search: unknown = undefined): Promise<unknown> {
    const directory = await this.contentPath(value ?? '');
    const query = typeof search === 'string' ? search.trim().slice(0, 120).toLowerCase() : '';
    const offset = page === undefined ? 0 : Number(page);
    if (!Number.isSafeInteger(offset) || offset < 0) {throw new RangeError('remote_file_offset_invalid');}
    const entries = (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => (entry.isDirectory() || entry.isFile()) && accessibleName(entry.name) && entry.name.toLowerCase().includes(query))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) ||
        a.name.localeCompare(b.name, undefined, { numeric: true }));
    const limit = page === undefined ? 800 : 100;
    const listed = await Promise.all(
      entries
        .slice(offset, offset + limit)
        .map(async (entry) => {
          try {
            const metadata = await lstat(join(directory, entry.name));
            if (metadata.isSymbolicLink()) {
              return undefined;
            }
            const relativePath = relative(this.root, join(directory, entry.name)).replaceAll('\\', '/');
            return { name: entry.name, isDirectory: metadata.isDirectory(), size: metadata.size, modifiedAt: metadata.mtimeMs,
              writable: metadata.isFile() && archivePattern.test(relativePath),
              movable: metadata.isFile() && archivePattern.test(relativePath) };
          } catch (error) {
            // Minecraft puede mover un temporal entre readdir y lstat.
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              return undefined;
            }
            throw error;
          }
        }),
    );
    const items = listed.filter((entry) => entry !== undefined);
    const next = offset + limit < entries.length ? offset + limit : null;
    const folder = relative(this.root, directory).replaceAll('\\', '/');
    const canUpload = uploadFolder.test(folder);
    return page === undefined ? items : {
      canUpload, configUploadBytes: canUpload ? previewBytes : 0, items, total: entries.length, next,
      canMake: contentRoots.has(folder.split('/')[0]), search: true, archive: true,
    };
  }

  async crashReports(instanceIds: readonly string[]) {
    const files: { id: string; name: string; modifiedAt: number }[] = [];
    async function inspect(folder: string, remote: RemoteFiles) {
      try {
        const directory = await remote.contentPath(folder);
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
          const id = [folder, entry.name].filter(Boolean).join('/');
          if (!entry.isFile() || !accessibleName(entry.name) || !catalogCrashPath.test(id)) {continue;}
          const info = await lstat(join(directory, entry.name)).catch(() => undefined);
          if (info?.isFile() && !info.isSymbolicLink()) {files.push({ id, name: id, modifiedAt: info.mtimeMs });}
        }
      } catch (error) {
        if (!['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '') &&
            !(error instanceof Error && error.message === 'Links are not accessible remotely')) {throw error;}
      }
    }
    const directories = ['', ...instanceIds.filter(id => /^[A-Za-z0-9_-]+$/.test(id)).map(id => 'instances/' + id)];
    for (let start = 0; start < directories.length; start += 4) {
      await Promise.all(directories.slice(start, start + 4).flatMap(dir => [
        inspect(dir, this), inspect(dir ? dir + '/crash-reports' : 'crash-reports', this),
      ]));
    }
    return files.sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, 100);
  }

  async crashPreview(value: unknown) {
    if (typeof value !== 'string' || !catalogCrashPath.test(value)) {throw new Error('remote_log_invalid');}
    const result = await this.preview(value);
    return { logs: result.content, truncated: result.truncated };
  }

  async preview(value: unknown, tail = false): Promise<{
    content: string; kind: 'text' | 'log' | 'image'; truncated: boolean; editable: boolean; configActions?: boolean; revision?: string;
  }> {
    const file = await this.contentPath(value);
    const log = logExtension.test(file) || /[/\\](?:logs|crash-reports)[/\\]/i.test(file) && /\.txt$/i.test(file);
    if (pngOrJpeg.test(file)) {
      const { content: bytes, truncated } = await readPrivateFileWindow(file, 2 * 1024 * 1024, false, false);
      if (truncated) {throw new Error('remote_image_too_large');}
      const mime = bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'image/png' :
        bytes.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg' : null;
      if (!mime) {throw new Error('remote_preview_unsupported');}
      if (bytes.length > 120 * 1024) {
        if (mime !== 'image/png' || bytes.length < 24 || bytes.toString('ascii', 12, 16) !== 'IHDR') {
          throw new Error('remote_image_too_large');
        }
        const width = bytes.readUInt32BE(16);
        const height = bytes.readUInt32BE(20);
        if (!width || !height || width * height > 8_000_000) {throw new Error('remote_image_too_large');}
        const { nativeImage } = await import('electron');
        const image = nativeImage.createFromBuffer(bytes);
        if (image.isEmpty()) {throw new Error('remote_preview_unsupported');}
        const thumb = image.resize(width >= height ? { width: Math.min(width, 640) } : { height: Math.min(height, 640) }).toJPEG(55);
        if (thumb.length > 120 * 1024) {throw new Error('remote_image_too_large');}
        return { kind: 'image', content: `data:image/jpeg;base64,${thumb.toString('base64')}`, truncated: true, editable: false };
      }
      return { kind: 'image', content: `data:${mime};base64,${bytes.toString('base64')}`, truncated: false, editable: false };
    }
    if (!log && !textExtension.test(file)) {throw new Error('remote_preview_unsupported');}
    let bytes: Buffer;
    let truncated: boolean;
    if (log && /\.gz$/i.test(file)) {
      const compressed = await readPrivateFileWindow(file, 2 * 1024 * 1024, false, false);
      if (compressed.truncated) {throw new Error('remote_log_too_large');}
      const expanded = gunzipSync(compressed.content, { maxOutputLength: 4 * 1024 * 1024 });
      truncated = expanded.length > previewBytes;
      bytes = tail ? expanded.subarray(-previewBytes) : expanded.subarray(0, previewBytes);
    } else if (log) {
      ({ content: bytes, truncated } = await readPrivateFileWindow(file, previewBytes, tail));
    } else {
      ({ content: bytes, truncated } = await readPrivateFileWindow(file, previewBytes, tail, false));
    }
    if (bytes.includes(0)) {throw new Error('Binary file');}
    // Preserve the original BOM for saves and backups. Never re-encode damaged UTF-8.
    let text = new TextDecoder('utf-8', { ignoreBOM: !log }).decode(bytes);
    // At a window boundary a fragment may contain a private value without its identifying field.
    if (truncated) {
      const boundary = tail ? text.indexOf('\n') : text.lastIndexOf('\n');
      text = boundary < 0 ? '' : tail ? text.slice(boundary + 1) : text.slice(0, boundary + 1);
    }
    const relativePath = relative(this.root, file).replaceAll('\\', '/');
    const crash = crashFile.test(relativePath);
    // JVM dumps can include environment variables, raw memory and the launch command. Share diagnostic lines only.
    const visible = crash ? text.split(/\r?\n/).filter(line =>
      /^(?:---- Minecraft Crash Report|Time:|Description:|(?:Caused by: |Suppressed: )?(?:[A-Za-z_$][\w$]*\.)+[\w$]*(?:Exception|Error)\b|\s+at [\w.$/]+\(|#\s*(?:A fatal error|Problematic frame:|[CJjVv]\s+\[|(?:SIG[A-Z]+|EXCEPTION_[A-Z_]+)\b)|\s*Minecraft Version(?: ID)?:)/.test(line)).join('\n') : text;
    const content = this.redact(log && !crash ? formatLog4jText(visible) : visible);
    const editable = !log && !truncated && bytes.length <= previewBytes && content === text && Buffer.from(text).equals(bytes) &&
      settingsFile.test(relative(this.root, file).replaceAll('\\', '/')) && text.split(/\r?\n/).some(line => settingLine.test(line));
    return { kind: log ? 'log' : 'text', content, truncated, editable, configActions: editable, ...(editable ? { revision: revisionOf(text) } : {}) };
  }

  async read(value: unknown): Promise<string> {
    const file = await this.contentPath(value);
    if (crashFile.test(relative(this.root, file).replaceAll('\\', '/'))) {return (await this.preview(value)).content;}
    const { content: bytes, truncated } = await readPrivateFileWindow(file, maximumTextBytes, false, false);
    if (truncated || !textExtension.test(file)) {
      throw new Error('Only text files up to 16 KiB can be opened');
    }
    if (bytes.includes(0)) {
      throw new Error('Binary file');
    }
    return this.redact(bytes.toString('utf8'));
  }

  async createConfig(value: unknown, text: unknown, signal: AbortSignal,
    approve: (path: string, preview: string) => Promise<boolean>) {
    const file = await this.contentPath(value, { write: true, allowMissing: true });
    const path = relative(this.root, file).replaceAll('\\', '/');
    const parts = path.split('/');
    const name = parts.pop()!;
    if (!uploadFolder.test(parts.join('/')) || !newConfig.test(name) ||
        typeof text !== 'string' || Buffer.byteLength(text) > previewBytes ||
        !validConfig(name, text) || this.redact(text) !== text) {
      throw new Error('remote_config_invalid');
    }
    await exclusively(file, async () => {
      signal.throwIfAborted();
      if (!await approve(path, text)) {throw new Error('remote_config_denied');}
      await this.contentPath(path, { write: true, allowMissing: true });
      signal.throwIfAborted();
      try { await writeFile(file, text, { flag: 'wx', mode: 0o600 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {throw new Error('remote_file_changed', {cause:error});}
        throw error;
      }
    });
  }

  async write(value: unknown, text: unknown, revision: unknown = undefined, signal?: AbortSignal): Promise<void> {
    if (typeof text !== 'string' || Buffer.byteLength(text) > previewBytes) {
      throw new Error('File size limit');
    }
    const file = await this.contentPath(value);
    if (!settingsFile.test(relative(this.root, file).replaceAll('\\', '/'))) {throw new Error('remote_settings_read_only');}
    await exclusively(file, async () => {
      const current = await this.preview(value);
      if (revision !== undefined && revision !== current.revision) {throw new Error('remote_file_changed');}
      if (!current.editable || !isSettingEdit(current.content, text)) {throw new Error('remote_settings_read_only');}
      if (current.content === text) {return;}
      signal?.throwIfAborted();
      const trash = await this.trashDirectory();
      const id = randomUUID();
      const original = relative(this.root, file).replaceAll('\\', '/');
      const temporary = join(dirname(file), '.remote-' + randomUUID());
      await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
      try {
        await writeFile(join(trash, id), current.content, { flag: 'wx', mode: 0o600 });
        await writeFile(join(trash, id + '.json'), JSON.stringify({ original, date: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
        if ((await this.preview(value)).revision !== current.revision) {throw new Error('remote_file_changed');}
        signal?.throwIfAborted();
        await rename(temporary, file);
      } catch (error) {
        await Promise.all([id, id + '.json'].map(name => unlink(join(trash, name)).catch(() => undefined)));
        throw error;
      }
      finally { await unlink(temporary).catch(() => undefined); }
    });
  }

  async make(value: unknown): Promise<void> {
    await mkdir(await this.contentPath(value, { write: true, allowMissing: true }));
  }

  async move(value: unknown, target: unknown, signal: AbortSignal): Promise<void> {
    const source = await this.contentPath(value, { write: true });
    const destination = await this.contentPath(target, { write: true, allowMissing: true });
    const packKind = (path: string) => {
      const name = relative(this.root, path).replaceAll('\\', '/');
      return archivePattern.test(name) ? name.split('/').at(-2) : undefined;
    };
    const kind = packKind(source);
    if (!kind || packKind(destination) !== kind || !(await lstat(source)).isFile()) {
      throw new Error('remote_move_unsupported');
    }
    if (source === destination) {return;}
    await exclusively(source, () => exclusively(destination, async () => {
      signal.throwIfAborted();
      try { await link(source, destination); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {throw new Error('remote_restore_conflict', { cause: error });}
        throw error;
      }
      try { await unlink(source); }
      catch (error) {
        await unlink(destination);
        throw error;
      }
    }));
  }

  private async trashDirectory() {
    await this.contentPath('');
    const trash = join(this.root, '.remote-trash');
    await mkdir(trash, { recursive: true, mode: 0o700 });
    const info = await lstat(trash);
    if (!info.isDirectory() || info.isSymbolicLink()) {throw new Error('Invalid archive directory');}
    return trash;
  }

  async archive(value: unknown): Promise<void> {
    const file = await this.contentPath(value, value === 'options.txt' ? {} : { write: true });
    const original = relative(this.root, file).replaceAll('\\', '/');
    if (!(await lstat(file)).isFile() || (!archivePattern.test(original) &&
        (!settingsFile.test(original) || !(await this.preview(value)).editable))) {throw new Error('remote_archive_unsupported');}
    const trash = await this.trashDirectory();
    const id = randomUUID();
    const receipt = join(trash, id + '.json');
    await exclusively(file, async () => {
      await writeFile(receipt, JSON.stringify({ original, date: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
      try { await rename(file, join(trash, id)); }
      catch (error) { await unlink(receipt); throw error; }
    });
  }

  private async archivedItem(trash: string, id: unknown) {
    if (typeof id !== 'string' || !archiveId.test(id)) {throw new Error('remote_archive_invalid');}
    const receipt = await readPrivateFileWindow(join(trash, id + '.json'), 4096, false, false);
    if (receipt.truncated) {throw new Error('remote_archive_invalid');}
    const metadata = JSON.parse(receipt.content.toString('utf8')) as Record<string, unknown> | null;
    const original: unknown = metadata?.original;
    if (!metadata || typeof original !== 'string') {throw new Error('remote_archive_invalid');}
    const path = original.replaceAll('\\', '/');
    if ((!archivePattern.test(path) && !settingsFile.test(path)) || path.split('/').some(part => !accessibleName(part)) ||
        typeof metadata.date !== 'string' || !Number.isFinite(Date.parse(metadata.date))) {throw new Error('remote_archive_invalid');}
    const info = await lstat(join(trash, id));
    if (!info.isFile() || info.isSymbolicLink()) {throw new Error('remote_archive_invalid');}
    return { id, path, date: metadata.date, size: info.size };
  }

  async archived(page: unknown = 0) {
    const offset = Number(page);
    if (!Number.isSafeInteger(offset) || offset < 0) {throw new RangeError('remote_file_offset_invalid');}
    const trash = await this.trashDirectory();
    const ids = (await readdir(trash)).filter(name => archiveId.test(name)).sort();
    const items = await Promise.all(ids.slice(offset, offset + 100).map(id => this.archivedItem(trash, id).catch(() => null)));
    return { items: items.filter(item => item !== null), next: offset + 100 < ids.length ? offset + 100 : null };
  }

  async restore(id: unknown) {
    const trash = await this.trashDirectory();
    const item = await this.archivedItem(trash, id);
    const destination = await this.contentPath(item.path, { write: item.path !== 'options.txt', allowMissing: true });
    const archived = join(trash, item.id);
    await exclusively(destination, async () => {
      try {
        // Both operations refuse to overwrite a newly installed pack. FAT volumes lack hard links.
        try { await link(archived, destination); }
        catch (error) {
          if (!['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EPERM', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code || '')) {throw error;}
          await copyFile(archived, destination, constants.COPYFILE_EXCL);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {throw error;}
        const [from, to] = await Promise.all([lstat(archived), lstat(destination)]);
        // Resume interrupted cleanup only for the exact link created from this receipt.
        if (!from.ino || !to.isFile() || to.ino !== from.ino || to.dev !== from.dev) {throw new Error('remote_restore_conflict', { cause: error });}
      }
      await unlink(archived);
      await unlink(join(trash, item.id + '.json'));
    });
  }
}
