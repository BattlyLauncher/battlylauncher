import { phrase } from './ui';
import type {
  GamePosition,
  LayoutName,
  OverlayProfile,
  PlayPanel,
} from '../../shared/social/play-overlay';
import { newProfile, playPanels } from '../../shared/social/play-overlay';
import { defaultWorldsShortcuts, formatWorldsShortcut } from '../../shared/social/worlds-shortcuts';
import {
  button,
  iconButton,
  check,
  icons,
  node,
  raw,
  ic,
  hint,
  note,
  label,
  row,
  line,
  section,
  select,
  range,
  textInput,
  wrap,
  attempt,
  type Surface,
  type Widget,
} from './ui';
const fmt = (n: number | undefined, suffix: string) =>
  n === undefined ? '—' : Math.round(n) + suffix;
const coords = (p: GamePosition) => [p.x, p.y, p.z].map(Math.round).join(' · ');
const kb: Record<keyof OverlayProfile['shortcuts'], string> = {
  mute: 'Silenciar micro',
  deafen: 'Auriculares',
  shot: 'Captura',
  clip: 'Guardar clip',
  talk: 'Pulsar para hablar',
};
export function utilities(ui: Surface) {
  let optionsBody: HTMLElement,
    metricsBody: HTMLElement,
    mapBody: HTMLElement,
    card: PlayPanel = 'voice';
  let lastFrames: Array<{ at: number; fps: number }> = [];
  const durationFmt = new Intl.NumberFormat(document.documentElement.lang || undefined, {
    maximumFractionDigits: 1,
  });
  const getting = false;
  const markers = new Map<string, { name: string; position: GamePosition; label: string }>();
  let waypoint = '';
  const current = node('div', 'note');
  const locations = node('div', 'stack');
  const forms = node('div', 'stack');
  let bindings = defaultWorldsShortcuts;
  const offShortcuts = ui.api.onShortcuts?.((keys) => {
    bindings = keys;
    if (optionsBody && ui.visible('options')) {
      settings();
    }
  });
  function settings() {
    const p = ui.prefs;
    const box = node('div', 'pad');
    optionsBody.replaceChildren(box);
    const layout = select(
      'Perfil',
      [
        ['default', 'Normal'],
        ['competitive', 'Competitivo'],
        ['streamer', 'Streamer'],
      ],
      p.mode,
      (v) => ui.profile({ mode: v as LayoutName }),
    );
    const color = node('div', 'palette');
    for (const accent of ['#77cdff', '#68edbd', '#ffe261', '#c3a5ff', '#ff9eb9', '#ffb17a']) {
      const swatch = iconButton(accent, '', async () => {
        await ui.profile({ accent });
        settings();
      });
      swatch.style.backgroundColor = accent;
      swatch.setAttribute('aria-pressed', String(p.accent === accent));
      color.append(swatch);
    }
    const panels = playPanels.map((id) => [id, icons[id][0]] as const);
    const which = select('Panel', panels, card, (v) => {
      card = v as PlayPanel;
      settings();
    });
    const saved = p.layouts[card],
      opacity = range('Opacidad', Math.round((saved?.opacity ?? 1) * 100), 35, 100, (n) => {
        p.layouts[card] = {
          x: card === 'voice' ? 0 : ['music', 'request'].includes(card) ? 1 : 0.5,
          y: card === 'request' ? 1 : 0,
          width: document.getElementById(card)?.offsetWidth || 350,
          pinned: card === 'voice',
          ...saved,
          opacity: n / 100,
        };
        ui.saveLayout();
        ui.refresh();
      });
    const amount = raw(opacity.value + '%');
    opacity.oninput = () => {
      amount.textContent = opacity.value + '%';
      document.getElementById(card)!.style.opacity = String(opacity.valueAsNumber / 100);
    };
    const mode = ui.privateMode
      ? 'Oculta nombres, mensajes y códigos.'
      : p.mode === 'competitive'
        ? 'Sin avisos. Fija solo lo que necesites.'
        : 'Los cambios se guardan para esta instancia.';
    box.append(
      node('label', 'option', 'Perfil', layout),
      hint(mode),
      section(
        check('Mostrar avisos al jugar', p.notifications, (notifications) =>
          ui.profile({ notifications }),
        ),
        check('Animaciones', p.animations, (animations) => ui.profile({ animations })),
        check('Usar el color de Battly', !p.accent, async (use) => {
          await ui.profile({ accent: use ? '' : '#77cdff' });
          settings();
        }),
        node('div', 'option', 'Color de los botones', color),
        node('label', 'option', 'Panel', which),
        node('div', 'row opacity-control', 'Opacidad', opacity, amount),
        button('Restablecer posiciones', ui.reset, 'f2ea'),
      ),
      section(
        line(
          node('h3', '', 'Atajos de teclado'),
          button('Restaurar', async () => {
            await ui.profile({ shortcuts: newProfile().shortcuts });
            settings();
          }),
        ),
        hint(
          'Pulsa un atajo para cambiarlo. Mantén Ctrl o Alt y pulsa una tecla. Para hablar basta con una letra.',
        ),
      ),
    );
    for (const action of Object.keys(kb) as Array<keyof typeof kb>) {
      const key = button(p.shortcuts[action].replace('Control', 'Ctrl'), () => {
        key.textContent = 'Pulsa una tecla';
        key.dataset.listening = 'true';
        key.focus();
      });
      key.onblur = () => {
        delete key.dataset.listening;
        key.textContent = ui.prefs.shortcuts[action].replace('Control', 'Ctrl');
      };
      key.onkeydown = (e) => {
        if (!key.dataset.listening || e.repeat) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        const glyph = e.key.toUpperCase();
        if (!/^([A-Z0-9]|F([1-9]|1[0-2]))$/.test(glyph)) {
          return;
        }
        if (
          action === 'talk' &&
          (!/^[A-Z0-9]$/.test(glyph) || e.ctrlKey || e.altKey || e.shiftKey)
        ) {
          return;
        }
        if (action !== 'talk' && (e.ctrlKey === e.altKey || e.metaKey)) {
          return;
        }
        const next =
          action === 'talk'
            ? glyph
            : (e.ctrlKey ? 'Control+' : 'Alt+') + (e.shiftKey ? 'Shift+' : '') + glyph;
        if (
          [bindings.menu, bindings.visibility, 'Alt+F4'].some(
            (v) => v.replace('CommandOrControl', 'Control') === next,
          ) ||
          Object.entries(p.shortcuts).some(([k, v]) => k !== action && v === next)
        ) {
          ui.toast('Elige otro atajo.', true);
          return;
        }
        attempt(async () => {
          await ui.profile({ shortcuts: { ...ui.prefs.shortcuts, [action]: next } });
          settings();
        });
      };
      box.append(line(kb[action], key));
    }
    const mac = /Mac OS X/.test(navigator.userAgent);
    box.append(
      line('Abrir el overlay', node('kbd', '', formatWorldsShortcut(bindings.menu, mac))),
      line('Ocultar al jugar', node('kbd', '', formatWorldsShortcut(bindings.visibility, mac))),
      line('Volver a Minecraft', node('kbd', '', 'Esc')),
    );
  }
  const values = [
    'FPS',
    'Tiempo de fotograma · p99',
    'RAM de Minecraft',
    'Memoria de Java',
    'CPU de Minecraft',
    'GPU 3D',
    'Latencia',
    'RAM disponible',
  ];
  function renderMetrics() {
    const s = ui.sample;
    const grid = node('div', 'stats');
    const latency = s.ping ?? s.roomPing;
    const numbers = [
      fmt(s.fps, ''),
      s.p99 === undefined ? '—' : durationFmt.format(s.p99) + ' ms',
      fmt(s.gameMiB, ' MiB'),
      s.heapMiB === undefined ? '—' : fmt(s.heapMiB, '') + ' / ' + fmt(s.maxHeapMiB, ' MiB'),
      fmt(s.cpu, ' %'),
      fmt(s.gpu, ' %'),
      fmt(latency, ' ms'),
      fmt(s.availableMiB, ' MiB'),
    ];
    values.forEach((v, i) => {
      const label = node('small', '', v);
      if (i === 6 && latency !== undefined) {
        label.replaceChildren(
          raw(phrase(v) + ' · ' + (s.ping === undefined ? 'Battly' : 'Minecraft')),
        );
      }
      grid.append(node('div', '', label, node('b', '', numbers[i])));
    });
    const graph = node('canvas', 'chart');
    const max = Math.max(60, Math.ceil(Math.max(0, ...lastFrames.map((v) => v.fps)) / 30) * 30);
    const plot = node(
      'div',
      'plot',
      node('div', 'scale', raw(max + ' FPS'), raw(String(max / 2)), raw('0')),
      node('div', 'history', graph, node('div', 'range', raw('−30 s'), raw('−15 s'), raw('0 s'))),
    );
    graph.width = 600;
    graph.height = 126;
    const g = graph.getContext('2d');
    if (g) {
      g.strokeStyle = '#40516a';
      g.lineWidth = 1;
      for (let i = 0; i < 5; i++) {
        g.beginPath();
        g.moveTo(0, i * 28 + 7);
        g.lineTo(600, i * 28 + 7);
        g.stroke();
      }
      const latest = lastFrames.at(-1);
      if (latest) {
        const height = (fps: number) => 119 - (fps / max) * 112;
        const x = (at: number) => 594 - ((latest.at - at) / 30000) * 594;
        const fill = g.createLinearGradient(0, 0, 0, 119);
        fill.addColorStop(0, '#64edbd38');
        fill.addColorStop(1, '#64edbd00');
        g.fillStyle = fill;
        g.beginPath();
        g.moveTo(x(lastFrames[0].at), 119);
        for (const point of lastFrames) {
          g.lineTo(x(point.at), height(point.fps));
        }
        g.lineTo(594, 119);
        g.fill();
        g.strokeStyle = '#64edbd';
        g.lineWidth = 3;
        g.lineJoin = 'round';
        g.beginPath();
        for (const point of lastFrames) {
          g.lineTo(x(point.at), height(point.fps));
        }
        g.stroke();
        g.beginPath();
        g.fillStyle = '#64edbd';
        g.arc(594, height(latest.fps), 5, 0, Math.PI * 2);
        g.fill();
      }
    }
    const description =
      (s.availableMiB ?? 4096) < 1024
        ? 'Queda poca RAM libre. Cierra programas antes de aumentar la memoria de Java.'
        : s.heapMiB && s.maxHeapMiB && s.heapMiB / s.maxHeapMiB > 0.94
          ? 'Java está cerca del límite de memoria. Comprueba si hay tirones al cargar terreno.'
          : (s.gpu ?? 0) > 95
            ? 'La GPU está al límite. Prueba a bajar los shaders o la resolución.'
            : (s.p99 ?? 0) > 50
              ? 'Se han detectado tirones. Prueba a reducir la distancia de renderizado.'
              : (latency ?? 0) > 180
                ? 'La conexión tiene retraso. Comprueba tu red.'
                : '';
    const box = node(
      'div',
      'pad',
      grid,
      s.fps !== undefined
        ? plot
        : hint('Los FPS y la memoria de Java requieren un cliente con telemetría de juego.'),
      description && note(description),
    );
    if (!ui.info.native) {
      box.append(
        hint('La latencia se mide hasta Battly Worlds. Solo se muestran contadores disponibles.'),
      );
    }
    metricsBody.replaceChildren(box);
  }
  function updateMarkers() {
    const pos = ui.sample.position;
    current.textContent = ui.privateMode
      ? 'Posición oculta'
      : pos
        ? coords(pos) + ' · ' + pos.dimension.replace(/^minecraft:/, '')
        : 'Usa Battly Client para compartir tu posición actual.';
    locations.replaceChildren();
    for (const [id, m] of markers) {
      const dist = distance(m.position);
      const pin = iconButton('Seguir este punto', 'f3c5', () => {
        waypoint = waypoint === id ? '' : id;
        updateMarkers();
      });
      if (id === waypoint) {
        pin.classList.add('on');
      }
      locations.append(
        row(
          pin,
          label(
            ui.privateMode ? 'Punto de encuentro' : m.label,
            ui.privateMode ? '' : ui.display(m.name) + ' · ' + coords(m.position),
            true,
          ),
          raw(dist),
          iconButton('Quitar', 'f00d', () => {
            markers.delete(id);
            updateMarkers();
          }),
        ),
      );
    }
    if (!markers.size) {
      locations.append(hint('Los puntos compartidos desaparecen al salir de la sala.'));
    }
  }
  function distance(to: GamePosition) {
    const p = ui.sample.position;
    if (!p || ui.privateMode) {
      return '';
    }
    if (p.dimension !== to.dimension) {
      return to.dimension.replace(/^minecraft:/, '');
    }
    const dx = to.x - p.x,
      dz = to.z - p.z;
    const n = Math.hypot(dx, to.y - p.y, dz);
    const bearing = (Math.atan2(-dx, dz) * 180) / Math.PI;
    const dir =
      p.yaw !== undefined
        ? ['↑', '→', '↓', '←'][((Math.round((bearing - p.yaw) / 90) % 4) + 4) % 4] + ' '
        : '';
    return dir + Math.round(n) + ' m';
  }
  function renderMap() {
    const name = textInput('Nombre del punto', 48);
    const manual = (label: string) => {
      const el = textInput(label, 10);
      el.type = 'number';
      el.max = '30000000';
      el.min = '-30000000';
      return el;
    };
    const x = manual('X'),
      y = manual('Y'),
      z = manual('Z');
    const dimension = select(
      'Dimensión',
      [
        ['minecraft:overworld', 'Superficie'],
        ['minecraft:the_nether', 'Nether'],
        ['minecraft:the_end', 'End'],
      ],
      'minecraft:overworld',
      () => {},
    );
    const manualBox = section(row(x, y, z), dimension);
    manualBox.hidden = !!ui.sample.position;
    const share = async () => {
      if (ui.privateMode) {
        throw new Error('Desactiva el modo streamer antes de compartir tu posición.');
      }
      if (!ui.snapshot?.code) {
        throw new Error('Entra en una sala de Battly Worlds.');
      }
      const position = manualBox.hidden
        ? ui.sample.position
        : {
            x: x.valueAsNumber,
            y: y.valueAsNumber,
            z: z.valueAsNumber,
            dimension: dimension.value,
          };
      if (
        !position ||
        ![position.x, position.y, position.z].every(
          (v) => Number.isFinite(v) && Math.abs(v) <= 30000000,
        )
      ) {
        throw new Error('Revisa las coordenadas.');
      }
      const title = name.value.trim() || 'Punto de encuentro';
      await ui.relay({ type: 'marker', position, label: title });
      addMarker(ui.info.username, position, title);
      name.value = '';
      ui.toast('Punto compartido con la sala.');
    };
    forms.replaceChildren(current);
    if (!ui.privateMode) {
      forms.append(
        name,
        manualBox,
        wrap(
          button('Manual', () => {
            manualBox.hidden = !!ui.sample.position && !manualBox.hidden;
          }),
          button('Compartir', share, 'f3c5', 'accent'),
        ),
      );
    }
    mapBody.replaceChildren(node('div', 'pad', forms, locations));
    updateMarkers();
  }
  function addMarker(name: string, position: GamePosition, label: string) {
    if (markers.size >= 16) {
      markers.delete(markers.keys().next().value!);
    }
    const id = name + '/' + label;
    markers.set(id, { position, name, label });
    waypoint = id;
    updateMarkers();
  }
  const metrics: Widget = {
    mount(el) {
      metricsBody = el;
    },
    render: renderMetrics,
    receive(e) {
      if (e.type === 'metrics') {
        if (e.sample.fps !== undefined) {
          const at = e.sample.frameSampleAt ?? Date.now();
          const last = lastFrames.at(-1)?.at;
          if (at !== last) {
            if (last !== undefined && (at - last > 3000 || at < last)) {
              lastFrames = [];
            }
            lastFrames.push({ at, fps: e.sample.fps });
            lastFrames = lastFrames.filter((v) => v.at >= at - 30000).slice(-100);
          }
        }
        if (ui.visible('metrics')) {
          renderMetrics();
        }
      }
    },
    compact(el) {
      const s = ui.sample;
      if (
        s.fps === undefined &&
        s.gameMiB === undefined &&
        s.ping === undefined &&
        s.roomPing === undefined
      ) {
        return;
      }
      el.hidden = false;
      el.replaceChildren(
        ic('f201'),
        raw(
          [fmt(s.fps, ' FPS'), fmt(s.gameMiB, ' MiB'), fmt(s.ping ?? s.roomPing, ' ms')]
            .filter((s) => s !== '—')
            .join(' · '),
        ),
      );
    },
  };
  const map: Widget = {
    retain: () => !!(markers.size || waypoint || getting),
    mount(el) {
      mapBody = el;
    },
    render: renderMap,
    message({ data, from }) {
      if (data.type !== 'marker') {
        return;
      }
      addMarker(from.username, data.position, data.label);
      ui.toast(phrase('{0} ha compartido un punto de encuentro.', ui.display(from.username)));
    },
    world(e) {
      if (e.type === 'closed' || (e.type === 'snapshot' && !e.snapshot.code)) {
        waypoint = '';
        markers.clear();
        updateMarkers();
      }
    },
    receive(e) {
      if (e.type === 'metrics' && ui.visible('map')) {
        updateMarkers();
      }
    },
    compact(el) {
      const m = markers.get(waypoint);
      if (!m || ui.privateMode) {
        return;
      }
      el.hidden = false;
      el.replaceChildren(ic('f3c5'), raw(m.label, 'cut'), raw(distance(m.position)));
    },
  };
  const options: Widget = {
    mount(el) {
      optionsBody = el;
    },
    render: settings,
    dispose() {
      offShortcuts?.();
    },
  };
  return { metrics, map, options };
}
