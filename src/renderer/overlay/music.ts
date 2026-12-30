import { phrase } from './ui';
import {
  node,
  button,
  iconButton,
  ic,
  label,
  line,
  check,
  range,
  row,
  raw,
  formatTime,
  hint,
  pressed,
  report,
  type Surface,
  type Widget,
} from './ui';
import type { MusicSync } from '../../shared/social/play-overlay';
import type { MusicPlaybackState } from '../../shared/music/music-contract';
import icon from '../assets/icon.png?url';

function songCover() {
  let previous: MusicPlaybackState | undefined;
  let image: HTMLImageElement;
  return (track: MusicPlaybackState) => {
    if (
      previous &&
      previous.trackId === track.trackId &&
      previous.thumbnailUrl === track.thumbnailUrl
    ) {
      return image;
    }
    previous = track;
    const el = node('img', 'cover');
    image = el;
    el.alt = '';
    el.referrerPolicy = 'no-referrer';
    const sources = new Set<string>();
    // Battly Music returns img.youtube.com. Use the same CDN as the launcher and overlay CSP.
    const src = track.thumbnailUrl?.replace(
      /^https:\/\/img\.youtube\.com\//i,
      'https://i.ytimg.com/',
    );
    if (
      src &&
      /^https:\/\/(?:i\.ytimg\.com|i\.scdn\.co|lh3\.googleusercontent\.com|api\.battlylauncher\.com|cdn\.battlylauncher\.com)\//i.test(
        src,
      )
    ) {
      sources.add(src);
    }
    if (track.trackId && /^[\w-]{11}$/.test(track.trackId)) {
      sources.add(`https://i.ytimg.com/vi/${track.trackId}/mqdefault.jpg`);
      sources.add(`https://i.ytimg.com/vi/${track.trackId}/hqdefault.jpg`);
    }
    const candidates = sources.values();
    const next = () => {
      const url = candidates.next().value;
      if (!url) {
        el.onload = el.onerror = null;
        el.src = icon;
        return;
      }
      el.src = url;
    };
    el.onerror = next;
    el.onload = () => {
      // Missing YouTube sizes sometimes load as a 120px placeholder with HTTP 200.
      if (el.naturalWidth <= 120 && el.src.startsWith('https://i.ytimg.com/')) {
        next();
      } else {
        el.onload = el.onerror = null;
      }
    };
    next();
    return el;
  };
}

export function parseLrc(source: string) {
  const result: { at: number; line: string }[] = [];
  for (const entry of source.split(/\r?\n/)) {
    const line = entry.replace(/\[\d{1,3}:\d\d(?:[.:]\d{1,3})?\]/g, '').trim();
    if (!line) {
      continue;
    }
    for (const t of entry.matchAll(/\[(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?\]/g)) {
      result.push({
        at: Number(t[1]) * 60 + Number(t[2]) + Number('0.' + (t[3] ?? 0)),
        line: line.slice(0, 240),
      });
    }
  }
  return result.sort((a, b) => a.at - b.at).slice(0, 2000);
}
export function musicPanel(ui: Surface): Widget {
  let body: HTMLElement,
    sharing = false,
    listening = '',
    lastShare = 0,
    lastTrack = '',
    trackKey = '',
    compactKey = '';
  let lyrics: ReturnType<typeof parseLrc> = [];
  const lyric = node('p', 'note');
  const times = [node('span'), node('span')];
  const seek = range('Posición', 0, 0, 1, (value) => ui.call('playback', { type: 'seek', value }));
  seek.id = 'seek';
  seek.step = '0.1';
  const friends = new Map<string, { name: string; song: MusicSync }>();
  const extra = iconButton('Cola y volumen', 'f03a', () => {
    ui.controls.musicQueue = !ui.controls.musicQueue;
    render();
  });
  const cover = songCover();
  const compactCover = songCover();
  function progress() {
    const m = ui.info.music,
      d = m.duration ?? 0,
      t = m.currentTime ?? 0;
    if (document.activeElement !== seek && !seek.matches(':active')) {
      seek.max = String(Math.max(1, d));
      seek.value = String(t);
    }
    seek.disabled = d <= 0;
    times[0].textContent = formatTime(t);
    times[1].textContent = formatTime(d);
    if (lyrics.length) {
      let n = lyrics.length - 1;
      while (n >= 0 && lyrics[n].at > t) {
        n--;
      }
      lyric.textContent = lyrics[n]?.line ?? '♪';
    }
    lyric.hidden = !lyrics.length;
  }
  async function share() {
    const m = ui.info.music;
    lastShare = Date.now();
    const song =
      sharing && m.trackId
        ? {
            id: m.trackId,
            time: m.currentTime ?? 0,
            title: m.title,
            artist: m.artist,
            playing: m.playing,
          }
        : null;
    await ui.relay({ type: 'music', song });
  }
  function render() {
    const m = ui.info.music,
      playing = m.playing;
    pressed(extra, ui.controls.musicQueue);
    const track = row(
      cover(m),
      label(m.title || 'Battly Music', m.artist || 'Sin reproducción', !!m.title),
    );
    track.id = 'track';
    if (m.title) {
      const toggle = button(
        playing ? 'Pausar' : 'Reproducir',
        () => ui.call('playback', 'play-pause'),
        playing ? 'f04c' : 'f04b',
        '',
        true,
      );
      toggle.id = 'toggle';
      track.append(
        toggle,
        iconButton('Siguiente canción', 'f051', () => ui.call('playback', 'next')),
      );
    }
    track.append(extra);
    const bar = node('div', 'row seek', times[0], seek, times[1]);
    bar.hidden = !m.title;
    body.replaceChildren(track, bar);
    track.style.paddingBottom = m.title ? '' : '16px';
    if (lyrics.length && !ui.privateMode) {
      body.append(node('div', 'pad', lyric));
    }
    if (!ui.controls.musicQueue) {
      progress();
      return;
    }
    const panel = node('div', 'pad');
    if (m.title) {
      const vol = range('Volumen', m.overlay?.volume ?? 100, 0, 100, (value) =>
        ui.call('playback', { type: 'volume', value }),
      );
      const percent = raw(vol.value + '%');
      vol.oninput = () => {
        percent.textContent = vol.value + '%';
      };
      panel.append(
        row(ic('f028'), vol, percent),
        line(
          iconButton('Anterior', 'f048', () => ui.call('playback', 'previous')),
          button(
            lyrics.length ? 'Quitar letra' : 'Abrir letra .lrc',
            async () => {
              if (lyrics.length) {
                lyrics = [];
              } else {
                const text = await ui.call('lyrics');
                if (!text) {
                  return;
                }
                lyrics = parseLrc(text);
                if (!lyrics.length) {
                  throw new Error('Elige un archivo LRC con tiempos.');
                }
              }
              render();
            },
            'f15c',
          ),
          iconButton('Siguiente', 'f051', () => ui.call('playback', 'next')),
        ),
      );
      if (ui.snapshot?.code && m.trackId && !ui.privateMode) {
        panel.append(
          check(
            'Escuchar juntos',
            sharing,
            async (v) => {
              sharing = v;
              try {
                await share();
              } catch (e) {
                sharing = false;
                render();
                throw e;
              }
            },
            'Comparte el título y el minuto de la canción con la sala.',
          ),
        );
      }
    } else {
      panel.append(hint('Inicia una canción en Battly Music para controlarla aquí.'));
    }
    for (const [id, f] of friends) {
      const active = listening === id;
      panel.append(
        line(
          label(ui.display(f.name), f.song.title, true),
          button(
            active ? 'Dejar de seguir' : 'Seguir',
            async () => {
              await ui.call('listen', { userId: active ? '' : id });
              listening = active ? '' : id;
              render();
            },
            'f025',
          ),
        ),
      );
    }
    if (friends.size) {
      panel.append(hint('Para escuchar juntos, añade la misma canción a tu cola.'));
    }
    if (m.overlay?.queue.length) {
      panel.append(node('h3', '', 'Cola de reproducción'));
      for (const q of m.overlay.queue) {
        const b = button(
          q.title,
          () => ui.call('playback', { type: 'queue', index: q.index }),
          '',
          'line',
        );
        b.replaceChildren(
          label(q.title, q.artist, true),
          ic(m.overlay.queueIndex === q.index ? 'f028' : 'f04b'),
        );
        b.style.textAlign = 'start';
        pressed(b, m.overlay.queueIndex === q.index);
        panel.append(b);
      }
    }
    body.append(panel);
    progress();
  }
  const key = () =>
    [
      ui.info.music.trackId,
      ui.info.music.title,
      ui.info.music.artist,
      ui.info.music.thumbnailUrl,
      ui.info.music.playing,
      ui.info.music.overlay?.volume,
      ui.info.music.overlay?.queue.length,
    ].join(':');
  function stop() {
    friends.clear();
    sharing = false;
    listening = '';
  }
  return {
    retain: () => !!(sharing || listening || lyrics.length || friends.size),
    mount(container) {
      body = container;
    },
    title: () => 'Battly Music',
    render,
    world(ev) {
      if (ev.type === 'closed' || (ev.type === 'snapshot' && !ev.snapshot.code)) {
        stop();
      }
    },
    receive(ev) {
      if (ev.type === 'connected' && !ev.value) {
        stop();
      }
      if (ev.type !== 'playback') {
        return;
      }
      if (ev.state.trackId !== lastTrack) {
        lyrics = [];
        lastTrack = ev.state.trackId ?? '';
      }
      const next = key();
      if (next !== trackKey) {
        if (ui.visible('music')) {
          render();
        }
        trackKey = next;
        if (sharing) {
          void share().catch(report);
        }
      } else if (ui.visible('music')) {
        progress();
      }
    },
    message({ data, from }) {
      if (data.type !== 'music') {
        return;
      }
      const prev = friends.get(from.userId);
      if (!data.song) {
        friends.delete(from.userId);
        if (listening === from.userId) {
          listening = '';
        }
      } else {
        friends.set(from.userId, { name: from.username, song: data.song });
      }
      if (!prev && data.song) {
        ui.toast(phrase('{0} ha compartido su música.', ui.display(from.username)));
      }
      if (ui.visible('music') && data.song?.id !== prev?.song.id) {
        render();
      }
    },
    compact(el) {
      const m = ui.info.music;
      if (!m.title || !m.playing || ui.privateMode) {
        return;
      }
      el.hidden = false;
      const key = [m.trackId, m.title, m.artist, m.thumbnailUrl].join('/');
      if (compactKey === key && el.childNodes.length) {
        return;
      }
      compactKey = key;
      el.replaceChildren(compactCover(m), label(m.title, m.artist, true), ic('f001'));
    },
    tick() {
      if (sharing && (Date.now() - lastShare > 3500 || ui.privateMode)) {
        if (ui.privateMode) {
          sharing = false;
        }
        void share().catch(() => {
          sharing = false;
        });
      }
    },
  };
}
