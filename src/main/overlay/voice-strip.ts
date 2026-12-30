import type { WorldsSnapshot, WorldsVoiceStatus } from '../../shared/social/battly-worlds-contract';
import type { OverlayProfile } from '../../shared/social/play-overlay';
import { nativeImage } from 'electron';

/**
 * Voice can be the only overlay a player ever sees. Keep the compact path
 * independent of WebContents. Never put microphone data or account IDs on it.
 */
export class VoiceStrip {
  #speaking = new Map<string, number>();
  #avatars = new Map<string, string>();
  #hud: number[][] = [];
  hidden = false;
  constructor(readonly face?: (name: string) => Promise<string>) {}
  activity(speakers: readonly { userId: string; level: number }[]) {
    this.#speaking.clear();
    for (const s of speakers.slice(0, 32)) {
      this.#speaking.set(s.userId, s.level);
    }
  }
  #face(name: string) {
    if (!this.face || !/^[\w.+-]{1,64}$/.test(name)) {
      return '';
    }
    if (!this.#avatars.has(name)) {
      if (this.#avatars.size >= 48) {
        this.#avatars.delete(this.#avatars.keys().next().value!);
      }
      this.#avatars.set(name, '');
      void this.face(name)
        .then((url) => {
          if (
            !this.#avatars.has(name) ||
            !url.startsWith('data:image/png;base64,') ||
            url.length > 360000
          ) {
            return;
          }
          const png = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
          if (png.length < 32 || png.readUInt32BE(16) > 1024 || png.readUInt32BE(20) > 1024) {
            return;
          }
          const image = nativeImage.createFromBuffer(png);
          if (!image.isEmpty()) {
            this.#avatars.set(
              name,
              image.resize({ width: 8, height: 8, quality: 'good' }).toBitmap().toString('base64'),
            );
          }
        })
        .catch(() => {});
    }
    return this.#avatars.get(name) ?? '';
  }
  render(
    hud: unknown,
    room: WorldsSnapshot | undefined,
    status: WorldsVoiceStatus,
    profile: OverlayProfile | undefined,
    translate: (source: string) => string,
  ) {
    const header = Buffer.alloc(32);
    header.writeUInt32BE(0x424c5931, 0);
    if (this.hidden || profile?.layouts.voice?.pinned === false) {
      return header;
    }
    if (Array.isArray(hud)) {
      this.#hud = hud
        .slice(0, 36)
        .filter(
          (b): b is number[] =>
            Array.isArray(b) &&
            b.length === 4 &&
            b.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1000),
        );
    }
    const privateMode = profile?.mode === 'streamer';
    const rows: Array<{ name: string; face: string; level: number }> = [];
    const muted = status.muted || status.deafened;
    if (room) {
      for (const [index, u] of room.participants.entries()) {
        const level = this.#speaking.get(u.userId);
        if (level === undefined) {
          continue;
        }
        rows.push({
          name: privateMode
            ? u.username === room.username
              ? translate('Tú')
              : translate('Jugador {0}').replace('{0}', String(index + 1))
            : u.username.slice(0, 64),
          face: privateMode ? '' : this.#face(u.username),
          level: Math.max(1, Math.min(4, Math.round(level * 4))),
        });
        if (rows.length === 4) {
          break;
        }
      }
    }
    if (muted) {
      rows.push({
        name: translate(status.deafened ? 'Auriculares silenciados' : 'Micro silenciado'),
        face: '',
        level: 0,
      });
    }
    // 4 identifies the compact voice protocol. 2 means visible pixels.
    header.writeUInt32BE(rows.length ? 6 : 4, 4);
    if (!rows.length) {
      return header;
    }
    const layout = profile?.layouts.voice;
    const body = JSON.stringify({
      rows,
      hud: this.#hud,
      x: layout?.x ?? 0,
      y: layout?.y ?? 0,
      opacity: layout?.opacity ?? 0.96,
    });
    return Buffer.concat([header, Buffer.from(body)]);
  }
}
