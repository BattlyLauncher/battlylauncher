import type { BrowserWindow, NativeImage, WebContents } from 'electron';
import { deflateRaw } from 'node:zlib';
import { promisify } from 'node:util';
import { record } from './profile';
import { changedRegion } from './changed-pixels';
import type { GameSample, OverlayProfile } from '../../shared/social/play-overlay';
const pack = promisify(deflateRaw);
type Shortcut = keyof OverlayProfile['shortcuts'];
const bounded = (value: unknown, max: number) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(0, value)) : 0;
interface Hooks {
  sample: (value: GameSample) => void;
  expanded: (opened: boolean) => void;
  shortcut: (key: Shortcut, held?: boolean) => void;
  shortcuts: () => OverlayProfile['shortcuts'] | undefined;
  visibility: () => boolean;
}
/** Authenticated, local compositor for Battly Client. Only outbound pixels from the
 * overlay are sent. There is no game capture or system input in this transport. */
export class NativeSurface {
  static asleep() {
    const header = Buffer.alloc(32);
    header.writeUInt32BE(0x424c5931, 0);
    return Promise.resolve(header);
  }
  #wc: WebContents;
  #open = false;
  #hidden = false;
  #active = false;
  #w = 0;
  #h = 0;
  #frame?: NativeImage;
  #previous?: Buffer;
  #pending = false;
  #generation = 0;
  #refresh?: ReturnType<typeof setTimeout>;
  #seq = 0;
  #stale?: ReturnType<typeof setTimeout>;
  #pressed = false;
  #talking = false;
  #lastMove = '';
  #drawing = false;
  #closed = false;
  #join?: { port: number; valid: () => boolean; finish: (ok: boolean) => void };
  #lastSample = 0;
  #lastHud = '';
  #localPort = 0;
  #full = true;
  constructor(
    readonly window: BrowserWindow,
    readonly hooks: Hooks,
    hidden = false,
  ) {
    this.#hidden = hidden;
    const c = (this.#wc = window.webContents);
    c.setFrameRate(10);
    // The first viewport can arrive before navigation commits. Electron
    // still reports isLoadingMainFrame() from inside did-finish-load.
    c.on('did-stop-loading', () => this.#syncZoom());
    c.on('paint', (_event, _dirty, image) => {
      if (!this.#drawing || image.isEmpty()) {
        return;
      }
      const { width, height } = image.getSize();
      // Discard late paints from before F11. Fractional Windows scaling can
      // round each side by one CSS pixel when applying setContentSize.
      if (
        width > 4096 ||
        height > 3072 ||
        width * height > 7000000 ||
        Math.abs(width - this.#w) > 2 ||
        Math.abs(height - this.#h) > 2
      ) {
        return;
      }
      if (this.#frame?.getSize().width !== width || this.#frame?.getSize().height !== height) {
        this.#full = true;
      }
      this.#frame = image;
      this.#pending = true;
    });
    c.stopPainting();
  }
  #syncZoom() {
    if (this.#closed || !this.#w || this.#wc.isDestroyed() || this.#wc.isLoadingMainFrame()) {
      return;
    }
    // Keep the mockup's proportions, but let Chromium rasterize the type
    // at the final resolution instead of enlarging the finished bitmap.
    const zoom = Math.max(1, this.#w / 1536, this.#h / 960);
    if (Math.abs(this.#wc.getZoomFactor() - zoom) > 0.0001) {
      this.#wc.setZoomFactor(zoom);
    }
  }
  get open() {
    return this.#open;
  }
  get hidden() {
    return this.#hidden;
  }
  get talking() {
    return this.#talking;
  }
  joinWorld(port: number, valid: () => boolean): Promise<void> {
    const invalid = () => new Error('La sala cambió. Vuelve a entrar antes de iniciar Minecraft.');
    if (
      !this.#active ||
      !this.#open ||
      this.#closed ||
      this.#join ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      port === this.#localPort ||
      !valid()
    ) {
      return Promise.reject(invalid());
    }
    // Drop the intent on any focus, menu or session transition. It must not be
    // delivered later if the user reopens the overlay in a different world.
    return new Promise<void>((resolve, reject) => {
      const finish = (ok: boolean) => {
        clearTimeout(timeout);
        this.#join = undefined;
        if (ok) {
          resolve();
        } else {
          reject(invalid());
        }
      };
      const timeout = setTimeout(() => finish(false), 1500);
      this.#join = { port, valid, finish };
    });
  }
  setOpen(next: boolean) {
    next = next && this.#active;
    if (this.#open === next) {
      return;
    }
    this.#open = next;
    this.release();
    if (this.#wc.isDestroyed()) {
      return;
    }
    if (next) {
      this.#hidden = false;
      this.#wc.focus();
    }
    this.#wc.setFrameRate(next ? 30 : 8);
    this.#generation++;
    this.#frame = undefined;
    this.#previous = undefined;
    this.#pending = false;
    this.hooks.expanded(next);
    this.#full = true;
    clearTimeout(this.#refresh);
    // Invalidate after the card transition. A compositor may reuse its older
    // tiles while restoring a previously hidden surface, especially on F11.
    this.#refresh = setTimeout(() => {
      if (this.#drawing && !this.#closed && !this.#wc.isDestroyed()) {
        this.#wc.invalidate();
      }
    }, 210);
    this.update();
  }
  release() {
    this.#join?.finish(false);
    if (!this.#wc.isDestroyed() && this.#pressed) {
      this.#wc.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: -1, y: -1 });
    }
    this.#pressed = false;
    this.#lastMove = '';
    if (this.#talking) {
      this.#talking = false;
      this.hooks.shortcut('talk', false);
    }
  }
  update() {
    if (this.#closed || this.#wc.isDestroyed()) {
      return;
    }
    const visible = this.#active && !this.#hidden && (this.#open || this.hooks.visibility());
    if (visible === this.#drawing) {
      return;
    }
    this.#drawing = visible;
    this.#generation++;
    if (visible) {
      this.#full = true;
      this.#wc.startPainting();
      this.#wc.invalidate();
    } else {
      this.#wc.stopPainting();
      this.#frame = undefined;
      this.#previous = undefined;
      this.#pending = false;
    }
  }
  close() {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    // A poll may still be compressing the last frame. Its reply must release
    // the game's input grab and retire the texture even if no more polls arrive.
    this.#open = false;
    this.#active = false;
    this.#drawing = false;
    if (
      !this.#wc.isDestroyed() &&
      !this.#wc.isLoadingMainFrame() &&
      this.#wc.getZoomFactor() !== 1
    ) {
      this.#wc.setZoomFactor(1);
    }
    this.#generation++;
    clearTimeout(this.#stale);
    clearTimeout(this.#refresh);
    this.release();
    this.#frame = undefined;
    this.#previous = undefined;
    this.#pending = false;
  }
  #input(raw: unknown) {
    const e = record(raw),
      type = e.type,
      c = this.#wc;
    if (type === 'close') {
      this.setOpen(false);
      return;
    }
    if (!this.#active) {
      return;
    }
    if (type === 'open') {
      this.setOpen(true);
      return;
    }
    if (type === 'hide') {
      this.#hidden = !this.#hidden;
      if (this.#hidden) {
        this.setOpen(false);
      }
      this.update();
      return;
    }
    if (type === 'shortcut' && typeof e.key === 'string') {
      const opts = this.hooks.shortcuts();
      if (!opts) {
        return;
      }
      const key = (Object.keys(opts) as Shortcut[]).find((k) => opts[k] === e.key);
      if (!key) {
        return;
      }
      if (key === 'talk') {
        if (this.#open || (e.held === true && !this.#active)) {
          return;
        }
        this.#talking = e.held === true;
      }
      this.hooks.shortcut(key, e.held === true);
      return;
    }
    if (!this.#open) {
      return;
    }
    if (type === 'keyBinding') {
      const chord = e.key;
      if (
        typeof chord === 'string' &&
        /^(?:Control\+)?(?:Alt\+)?(?:Shift\+)?(?:[A-Z0-9]|F(?:[1-9]|1[0-2]))$/.test(chord)
      ) {
        c.send('play:event', { type: 'key', chord });
      }
      return;
    }
    if (type === 'char') {
      if (
        typeof e.text === 'string' &&
        [...e.text].length === 1 &&
        e.text.charCodeAt(0) >= 32 &&
        e.text.charCodeAt(0) !== 127
      ) {
        void c.insertText(e.text);
      }
      return;
    }
    if (type === 'key') {
      if (
        typeof e.key === 'string' &&
        [
          // A picker or confirmation may consume Escape before the game menu.
          'Escape',
          'Enter',
          'Backspace',
          'Tab',
          'Delete',
          'Left',
          'Right',
          'Home',
          'End',
          'Up',
          'Down',
          'Space',
        ].includes(e.key)
      ) {
        const modifiers: Electron.InputEvent['modifiers'] = e.shift === true ? ['shift'] : [];
        c.sendInputEvent({ type: 'keyDown', keyCode: e.key, modifiers });
        c.sendInputEvent({ type: 'keyUp', keyCode: e.key, modifiers });
      }
      return;
    }
    const drawn = this.#frame?.getSize();
    const x = Math.round(bounded(e.x, 1) * ((drawn?.width ?? this.#w) - 1)),
      y = Math.round(bounded(e.y, 1) * ((drawn?.height ?? this.#h) - 1));
    if (type === 'scroll') {
      c.sendInputEvent({
        type: 'mouseWheel',
        x,
        y,
        deltaY: Math.round(bounded(e.amount, 10) - bounded(-Number(e.amount), 10)) * 64,
        deltaX: 0,
        canScroll: true,
      });
    } else if (type === 'move') {
      const id = x + ':' + y;
      if (this.#lastMove === id) {
        return;
      }
      this.#lastMove = id;
      c.sendInputEvent({
        type: 'mouseMove',
        x,
        y,
        modifiers: this.#pressed ? ['leftbuttondown'] : [],
      });
    } else if (type === 'down' || type === 'up') {
      this.#pressed = type === 'down';
      c.sendInputEvent({
        type: this.#pressed ? 'mouseDown' : 'mouseUp',
        x,
        y,
        button: 'left',
        clickCount: 1,
      });
    }
  }
  #flags(replacing = !this.#frame && this.#seq !== 0) {
    // A visible header without pixels tells OverlayChannel to reuse its texture.
    // During a menu/HUD handoff that would flash the old menu over gameplay.
    // Bit 4 keeps the quick poll interval while bit 2 is clear to retire it.
    return (this.#open ? 1 : 0) | (this.#drawing ? (replacing ? 4 : 2) : 0);
  }
  async poll(data: Record<string, unknown>) {
    if (this.#closed || this.#wc.isDestroyed()) {
      throw new Error('Partida cerrada.');
    }
    clearTimeout(this.#stale);
    this.#stale = setTimeout(() => {
      this.#active = false;
      this.setOpen(false);
      this.release();
      this.update();
    }, 2300);
    this.#stale.unref();
    const w = bounded(data.width, 32768),
      h = bounded(data.height, 32768);
    this.#active = data.active === true && w >= 240 && h >= 160;
    if (!this.#active) {
      this.setOpen(false);
      this.release();
    } else if (data.resetInput === true) {
      // A quick round trip through another window can fit between polls.
      this.release();
    }
    if (this.#active) {
      // 1:1 on Full HD and 16:10 displays, exact 2x on 4K. Bound both
      // dimensions so an ultrawide desktop cannot allocate a huge texture.
      const scale = Math.min(1, 1920 / w, 1200 / h);
      const width = Math.max(300, Math.round(w * scale)),
        height = Math.max(200, Math.round(h * scale));
      if (this.#w !== width || this.#h !== height) {
        this.release();
        this.#w = width;
        this.#h = height;
        this.window.setContentSize(width, height);
        this.#syncZoom();
        this.#frame = undefined;
        this.#full = true;
        this.#generation++;
        this.#previous = undefined;
        this.#wc.invalidate();
      }
    }
    if (data.sample && Date.now() - this.#lastSample >= 300) {
      const sample = record(data.sample);
      if (Array.isArray(sample.hud)) {
        const boxes = sample.hud
          .slice(0, 36)
          .filter(
            (b): b is number[] =>
              Array.isArray(b) &&
              b.length === 4 &&
              b.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1000),
          );
        const area = sample.toastArea;
        const notice = Array.isArray(area)
          ? boxes.find((b) => b.every((n, i) => n === area[i]))
          : undefined;
        this.#localPort = Number.isSafeInteger(sample.localPort)
          ? bounded(sample.localPort, 65535)
          : 0;
        const layout = JSON.stringify([boxes, notice, this.#localPort]);
        if (layout !== this.#lastHud && !this.#wc.isLoadingMainFrame()) {
          this.#lastHud = layout;
          this.#wc.send('play:event', { type: 'hud', boxes, notice, localPort: this.#localPort });
        }
      }
      const value: GameSample = {};
      // The first sample after F11 or restoring the game can lack frame
      // timings. Reporting zero here creates a phantom freeze on the chart.
      if (typeof sample.fps === 'number') {
        value.fps = bounded(sample.fps, 100000);
      }
      if (typeof sample.heapMiB === 'number' && typeof sample.maxHeapMiB === 'number') {
        value.heapMiB = bounded(sample.heapMiB, 1048576);
        value.maxHeapMiB = bounded(sample.maxHeapMiB, 1048576);
      }
      if (typeof sample.p99 === 'number') {
        value.p99 = bounded(sample.p99, 60000);
      }
      if (typeof sample.ping === 'number' && sample.ping >= 0) {
        value.ping = bounded(sample.ping, 60000);
      }
      const p = record(sample.position);
      if (
        typeof p.dimension === 'string' &&
        /^[a-zA-Z0-9_:./-]{1,80}$/.test(p.dimension) &&
        [p.x, p.y, p.z].every(
          (n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 31000000,
        )
      ) {
        value.position = {
          x: Number(p.x),
          y: Number(p.y),
          z: Number(p.z),
          dimension: p.dimension,
          yaw: typeof p.yaw === 'number' ? p.yaw : 0,
        };
      }
      this.hooks.sample(value);
      this.#lastSample = Date.now();
    }
    if (Array.isArray(data.events)) {
      for (const e of data.events.slice(0, 48)) {
        this.#input(e);
      }
    }
    this.update();
    const frame = this.#frame;
    const flag = this.#flags();
    const header = Buffer.alloc(32);
    header.writeUInt32BE(0x424c5931, 0);
    header.writeUInt32BE(flag, 4);
    header.writeUInt32BE(this.#seq, 8);
    if (this.#join) {
      const next = this.#join;
      if (
        data.canJoin === true &&
        next.port !== this.#localPort &&
        this.#open &&
        this.#active &&
        next.valid()
      ) {
        header.writeUInt32BE(flag | 8, 4);
        header.writeUInt16BE(next.port, 24);
        next.finish(true);
        return header;
      }
      next.finish(false);
    }
    if (!frame || !this.#drawing) {
      return header;
    }
    const { width, height } = frame.getSize();
    const full = this.#full || data.seq !== this.#seq;
    if (!this.#pending && !full) {
      return header;
    }
    const generation = this.#generation;
    this.#pending = false;
    // A paint can change pixels just outside Chromium's damage rectangle
    // (e.g. antialiasing while dragging). Diff the complete bitmap and send
    // only its changed region, including when several paints were coalesced.
    const bitmap = frame.toBitmap();
    const diff = changedRegion(full ? undefined : this.#previous, bitmap, width, height);
    if (!diff) {
      return header;
    }
    this.#full = false;
    const bytes = await pack(diff.pixels, { level: 1 }).catch((error: unknown) => {
      this.#full = true;
      throw error;
    });
    if (generation !== this.#generation) {
      header.writeUInt32BE(this.#flags(true), 4);
      this.#full = true;
      return header;
    }
    this.#previous = bitmap;
    this.#seq = (this.#seq + 1) >>> 0;
    header.writeUInt32BE(this.#seq, 8);
    [width, height, diff.left, diff.top, diff.width, diff.height].forEach((value, i) =>
      header.writeUInt16BE(value, 12 + i * 2),
    );
    return Buffer.concat([header, bytes]);
  }
}
