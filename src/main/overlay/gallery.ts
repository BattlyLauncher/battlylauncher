import { desktopCapturer, dialog, nativeImage, shell, type BrowserWindow } from 'electron';
import { join } from 'node:path';
import { lstat, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { readBoundedRegularFile, writeFileAtomically } from '../files/atomic-file';
import type { ClipEntry } from '../../shared/social/play-overlay';
import { record } from './profile';
import { askCaptureConsent } from './capture-consent';

const valid = /^Battly-\d{13}-[a-f0-9]{8}\.(png|webm)$/;
const maxBytes = 48 * 1024 * 1024;

export class GameGallery {
  #next?: { hwnd: string; until: number };
  #target = '';
  #win?: BrowserWindow;
  #authorized = new Set<string>();
  #last = 0;
  #asking?: AbortController;
  constructor(
    readonly folder: string,
    private readonly t: (text: string) => string = (text) => text,
  ) {}
  use(handle: string) {
    if (!/^[1-9]\d{0,18}$/.test(handle) || handle === this.#target) {
      return;
    }
    this.#target = handle;
    this.#asking?.abort();
    this.#next = undefined;
    this.#authorized.clear();
  }
  get available() {
    return !!this.#target;
  }
  attach(win: BrowserWindow) {
    this.#asking?.abort();
    this.#win = win;
    const session = win.webContents.session;
    const permitted = () =>
      this.#win === win &&
      !win.isDestroyed() &&
      this.#next?.hwnd === this.#target &&
      this.#next.until > Date.now();
    session.setPermissionRequestHandler((wc, permission, done, details) => {
      // Some Electron versions identify getDisplayMedia as media with no device types.
      // getUserMedia requests for the camera or microphone always remain denied.
      const capture =
        permission === 'display-capture' ||
        (permission === 'media' && 'mediaTypes' in details && details.mediaTypes?.length === 0);
      done(
        capture &&
          details.isMainFrame &&
          permitted() &&
          wc === win.webContents &&
          details.requestingUrl === wc.getURL(),
      );
    });
    session.setDisplayMediaRequestHandler((req, done) => {
      const permit = this.#next;
      this.#next = undefined;
      const allowed = () =>
        permit &&
        permit.hwnd === this.#target &&
        permit.until > Date.now() &&
        this.#win === win &&
        !win.isDestroyed() &&
        req.frame === win.webContents.mainFrame &&
        req.videoRequested &&
        !req.audioRequested;
      if (!allowed()) {
        done({});
        return;
      }
      // The window tracker identifies the Minecraft HWND owned by this launch's PID.
      // Never pick a screen, the focused window or a window matched by title.
      void desktopCapturer
        .getSources({
          types: ['window'],
          thumbnailSize: { width: 0, height: 0 },
          fetchWindowIcons: false,
        })
        .then(
          (sources) => {
            const source = sources.find((item) =>
              item.id.startsWith('window:' + this.#target + ':'),
            );
            done(source && allowed() ? { video: source } : {});
          },
          () => done({}),
        );
    });
    win.once('closed', () => {
      if (this.#win === win) {
        this.#win = undefined;
        this.#authorized.clear();
        this.#next = undefined;
      }
    });
  }
  clear() {
    this.#asking?.abort();
    this.#target = '';
    this.#next = undefined;
    this.#authorized.clear();
    this.#win = undefined;
  }
  async authorize(input: unknown) {
    const { kind, reuse } = record(input);
    if (
      !this.#target ||
      !this.#win ||
      this.#win.isDestroyed() ||
      this.#asking ||
      (kind !== 'record' && kind !== 'share' && kind !== 'screenshot')
    ) {
      return false;
    }
    const win = this.#win,
      hwnd = this.#target;
    this.#next = undefined;
    // The local game can forward UI events. Keep consent outside that input path.
    if (kind !== 'screenshot' || !this.#authorized.has('photos')) {
      this.#asking = new AbortController();
      try {
        const answer = await askCaptureConsent(
          win,
          {
            cancel: this.t('Cancelar'),
            allow: this.t(
              kind === 'share'
                ? 'Compartir Minecraft'
                : kind === 'record'
                  ? 'Activar clips'
                  : 'Permitir capturas',
            ),
            message: this.t(
              kind === 'share'
                ? '¿Compartir Minecraft con tu sala de Battly Worlds?'
                : kind === 'record'
                  ? '¿Activar los clips de 30 segundos?'
                  : '¿Permitir capturas de Minecraft durante esta partida?',
            ),
            detail: this.t(
              kind === 'share'
                ? 'Los jugadores de la sala verán la ventana de Minecraft, incluidos el chat y el overlay del juego. El escritorio y el audio quedan fuera.'
                : kind === 'record'
                  ? 'Battly conservará en memoria los últimos 30 segundos de Minecraft, sin audio. Tú eliges qué clips guardar en este equipo.'
                  : 'Las capturas se guardarán en este equipo. Solo se capturará la ventana de Minecraft.',
            ),
          },
          this.#asking.signal,
        );
        if (!answer || this.#win !== win || win.isDestroyed() || hwnd !== this.#target) {
          return false;
        }
      } finally {
        this.#asking = undefined;
      }
    }
    if (kind === 'screenshot') {
      this.#authorized.add('photos');
    }
    this.#authorized.add(kind);
    if (reuse !== true) {
      this.#next = { hwnd: this.#target, until: Date.now() + 5000 };
    }
    return true;
  }
  async save(raw: unknown) {
    const { movie, data } = record(raw);
    if (
      !this.#authorized.has(movie ? 'record' : 'screenshot') ||
      Date.now() - this.#last < 400 ||
      !(data instanceof Uint8Array) ||
      !data.byteLength ||
      data.byteLength > maxBytes
    ) {
      throw new Error('No se pudo guardar la captura.');
    }
    const buf = Buffer.from(data);
    this.#last = Date.now();
    if (movie) {
      if (
        buf.length < 128 ||
        buf.readUInt32BE(0) !== 0x1a45dfa3 ||
        !buf.subarray(0, 128).includes('webm')
      ) {
        throw new Error('Vídeo no válido.');
      }
    } else {
      if (
        buf.length < 33 ||
        buf.readUInt32BE(0) !== 0x89504e47 ||
        buf.readUInt32BE(16) > 8192 ||
        buf.readUInt32BE(20) > 8192 ||
        nativeImage.createFromBuffer(buf).isEmpty()
      ) {
        throw new Error('Imagen no válida.');
      }
      this.#authorized.delete('screenshot');
    }
    await writeFileAtomically(
      join(
        this.folder,
        'Battly-' + Date.now() + '-' + randomUUID().slice(0, 8) + (movie ? '.webm' : '.png'),
      ),
      buf,
    );
  }
  async list(): Promise<ClipEntry[]> {
    const names = (await readdir(this.folder).catch(() => [] as string[]))
      .filter((n) => valid.test(n))
      .sort()
      .reverse()
      .slice(0, 100);
    const entries = await Promise.all(
      names.map(async (name) => {
        const st = await lstat(join(this.folder, name)).catch(() => null);
        if (!st?.isFile() || st.size > maxBytes) {
          return [];
        }
        return [{ name, bytes: st.size, movie: name.endsWith('.webm'), at: st.mtimeMs }];
      }),
    );
    return entries.flat();
  }
  async open(name: unknown, thumbnail: boolean) {
    if (typeof name !== 'string' || !valid.test(name)) {
      throw new Error('Elige una captura de la galería.');
    }
    const file = join(this.folder, name),
      meta = await lstat(file);
    if (!meta.isFile() || meta.size > maxBytes) {
      throw new Error('Captura no disponible.');
    }
    if (!thumbnail) {
      const error = await shell.openPath(file);
      if (error) {
        throw new Error('No se pudo abrir la captura.');
      }
      return;
    }
    if (!name.endsWith('.png')) {
      return '';
    }
    return nativeImage
      .createFromBuffer(await readBoundedRegularFile(file, maxBytes))
      .resize({ width: 192 })
      .toDataURL();
  }
  async lyrics() {
    const selection = await dialog.showOpenDialog({
      title: 'Letra sincronizada',
      filters: [{ name: 'LRC', extensions: ['lrc'] }],
      properties: ['openFile'],
    });
    const path = selection.filePaths[0];
    if (!path || selection.canceled || !path.toLowerCase().endsWith('.lrc')) {
      return '';
    }
    return (await readBoundedRegularFile(path, 128 * 1024)).toString('utf8');
  }
}
