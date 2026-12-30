import type { WorldsVoiceCommand } from '../../shared/social/battly-worlds-contract';
import {
  phrase,
  node,
  ic,
  iconButton,
  button,
  check,
  label,
  hint,
  range,
  line,
  select,
  row,
  section,
  pressed,
  raw,
  type Surface,
  type Widget,
} from './ui';

function setLevel(el: Element, level: number) {
  // Follow the measured voice level. An infinite animation forces the
  // entire offscreen view to repaint even when the audio is steady.
  const strength = Math.min(1, Math.max(0, level * 2));
  [8, 14, 10, 6].forEach((peak, i) => {
    const bar = el.children.item(i) as HTMLElement;
    const height = Math.round(4 + peak * strength) + 'px';
    if (bar.style.height !== height) {
      bar.style.height = height;
    }
  });
}
function wave(level: number) {
  const el = node('span', 'wave');
  for (let i = 0; i < 4; i++) {
    el.append(node('span'));
  }
  setLevel(el, level);
  return el;
}
export function voicePanel(ui: Surface): Widget {
  let body: HTMLElement,
    details = '';
  const signal = node('span', 'signal'),
    pings = new Map<string, number>();
  const entries = new Map<string, HTMLButtonElement>();
  const group = () => ui.info.joinedParty;
  const users = () => {
    const values = group()?.users ?? ui.snapshot?.participants ?? [];
    const self = ui.info.username || ui.snapshot?.username || '';
    const result = values.map((u) => ({
      userId: u.userId,
      username: u.username,
      muted: u.muted,
      voiceConnected: u.voiceConnected,
      self: u.username === self || u.userId === ui.info.self,
    }));
    if (self && !result.some((u) => u.self)) {
      result.unshift({
        userId: ui.info.self,
        username: self,
        muted: ui.status.muted,
        voiceConnected: ui.status.connected,
        self: true,
      });
    }
    return result.sort((a, b) => Number(b.self) - Number(a.self));
  };
  const room = () => !!ui.snapshot && ['hosting', 'joined'].includes(ui.snapshot.state);
  const control = (command: WorldsVoiceCommand) => ui.api.worldsVoiceCommand(command);
  const connect = async () => {
    if (!group() && !room()) {
      await ui.relay({ type: 'party-new' });
      ui.toast('Grupo de voz creado. Invita a tus amigos.', true);
    }
    await control({ type: 'connect' });
  };
  const silence = async (mic: boolean) => {
    if (!ui.status.connected) {
      await connect();
      return;
    }
    await control(
      mic
        ? { type: 'mute', value: !ui.status.muted }
        : { type: 'deafen', value: !ui.status.deafened },
    );
  };
  const updateActivity = () => {
    for (const [id, el] of entries) {
      const on = ui.speakers.has(id);
      if (el.classList.contains('speaking') !== on) {
        el.classList.toggle('speaking', on);
        el.lastElementChild?.replaceWith(
          on ? wave(ui.speakers.get(id) ?? 0) : ic(el.dataset.icon!),
        );
      } else if (on) {
        const bars = el.querySelector('.wave');
        if (bars) {
          setLevel(bars, ui.speakers.get(id) ?? 0);
        }
      }
    }
  };
  function render() {
    const list = node('div');
    list.id = 'members';
    entries.clear();
    const status = ui.status;
    for (const u of users()) {
      const muted = u.self ? status.muted || status.deafened : u.muted;
      const connected = u.self ? status.connected : u.voiceConnected;
      const glyph = !connected ? 'f4e2' : muted ? 'f131' : 'f130';
      const el = button(
        ui.display(u.username),
        () => {
          if (u.self) {
            ui.controls.voiceDevices = !ui.controls.voiceDevices;
          } else {
            details = details === u.userId ? '' : u.userId;
          }
          render();
        },
        '',
        'person',
      );
      const name = node('b', 'spacer', raw(ui.display(u.username)));
      el.replaceChildren(ui.face(u.username), name);
      if (u.self && !ui.privateMode) {
        el.append(node('small', '', 'Tú'));
      } else if (pings.has(u.userId)) {
        el.append(node('small', '', pings.get(u.userId) + ' ms'));
      }
      el.append(ic(glyph));
      el.dataset.icon = glyph;
      entries.set(u.userId, el);
      list.append(el);
      if (!u.self && details === u.userId) {
        const val = Math.round(
          (status.volumes?.find((v) => v.userId === u.userId)?.volume ?? 1) * 100,
        );
        const percent = raw(val + '%');
        const slider = range('Volumen de voz', val, 0, 100, (n) => {
          return control({ type: 'volume', userId: u.userId, volume: n / 100 });
        });
        slider.oninput = () => (percent.textContent = slider.value + '%');
        const detail = node('div', 'pad', line('Volumen de voz', percent), slider);
        detail.id = 'detail';
        list.append(detail);
      }
    }
    const mic = button(
      status.muted ? 'Activar micrófono' : 'Silenciar micrófono',
      () => silence(true),
      status.muted ? 'f131' : 'f130',
      status.muted ? 'danger' : '',
      true,
    );
    const ear = button(
      status.deafened ? 'Activar auriculares' : 'Silenciar auriculares',
      () => silence(false),
      'f025',
      status.deafened ? 'danger' : '',
      true,
    );
    mic.id = 'mic';
    ear.id = 'ear';
    pressed(mic, status.muted);
    pressed(ear, status.deafened);
    const actions = node('footer');
    actions.id = 'controls';
    if (status.connected) {
      actions.append(
        mic,
        ear,
        button('Invitar', () => ui.open('social'), 'f234', 'accent'),
      );
    } else {
      const primary = button(
        group() || room() ? 'Conectar voz' : 'Crear grupo de voz',
        connect,
        'f130',
        'accent',
      );
      actions.append(
        primary,
        iconButton('Invitar amigos', 'f234', () => ui.open('social')),
      );
    }
    const prefs = iconButton('Ajustes de voz', 'f1de', () => {
      ui.controls.voiceDevices = !ui.controls.voiceDevices;
      render();
    });
    pressed(prefs, ui.controls.voiceDevices);
    actions.append(prefs);
    body.replaceChildren(list);
    if (!list.children.length) {
      body.append(
        node('div', 'pad', hint('Selecciona tu cuenta de Battly para hablar con tus amigos.')),
      );
    }
    if (status.error) {
      body.append(node('div', 'pad', hint(status.error)));
    }
    if (ui.prefs.ptt && status.connected) {
      body.append(
        node(
          'div',
          'pad',
          row(
            ic(status.transmitting ? 'f130' : 'f131'),
            hint(
              status.transmitting
                ? 'Hablando'
                : phrase('Mantén {0} para hablar', ui.prefs.shortcuts.talk),
            ),
          ),
        ),
      );
    }
    body.append(actions);
    if (ui.controls.voiceDevices) {
      const inputs = select(
        'Micrófono',
        [
          ['', 'Predeterminado'],
          ...(status.devices ?? []).map((d) => [d.deviceId, d.label] as const),
        ],
        status.inputDeviceId ?? '',
        (deviceId) => control({ type: 'input', deviceId }),
      );
      const output = select(
        'Salida',
        [
          ['', 'Predeterminada'],
          ...(status.outputs ?? []).map((d) => [d.deviceId, d.label] as const),
        ],
        status.outputDeviceId ?? '',
        (deviceId) => control({ type: 'output', deviceId }),
      );
      const box = node(
        'div',
        'pad',
        node('label', 'form', 'Micrófono', inputs),
        node('label', 'form', 'Auriculares o altavoces', output),
        section(
          check('Supresión de ruido', status.suppression !== false, (v) =>
            control({ type: 'suppression', value: v }),
          ),
          check('Cancelar eco', status.echo !== false, (v) => control({ type: 'echo', value: v })),
          check('Bajar la música cuando habléis', ui.prefs.duck, (duck) => ui.profile({ duck })),
          check(
            'Pulsar para hablar',
            ui.prefs.ptt,
            async (ptt) => {
              if (ptt && !ui.info.canTalkKey) {
                render();
                throw new Error('El seguimiento de teclas no está disponible en esta ventana.');
              }
              await ui.profile({ ptt });
              render();
            },
            phrase('Tecla {0}', ui.prefs.shortcuts.talk),
          ),
          check(
            'Avisar si hablo silenciado',
            ui.prefs.warnMuted,
            (warnMuted) => ui.profile({ warnMuted }),
            'Mantiene el micro activo para analizar el volumen solo en este equipo.',
          ),
          check(
            'Voz de proximidad',
            ui.prefs.proximity,
            (proximity) => ui.profile({ proximity }),
            'Comparte tu posición en la sala con Battly Client. El volumen baja al alejarte.',
          ),
        ),
      );
      if (room()) {
        box.append(button('Canales de la sala', () => ui.advanced('voice'), 'f0c0'));
      }
      if (status.connected) {
        box.append(
          button('Desconectar voz', () => control({ type: 'disconnect' }), 'f3dd', 'danger'),
        );
      }
      if (group()) {
        box.append(
          button('Salir del grupo', () => ui.relay({ type: 'party-exit' }), 'f2f5', 'danger'),
        );
      }
      body.append(box);
    }
    updateActivity();
  }
  let compactKey = '';
  return {
    onOpen(show) {
      if (!show) {
        details = '';
      }
    },
    mount(container, header) {
      body = container;
      header.append(signal);
    },
    title: () =>
      group()
        ? 'Grupo de voz'
        : room()
          ? ui.privateMode
            ? 'Battly Worlds'
            : ui.snapshot?.roomTitle || 'Battly Worlds'
          : 'Voz',
    render,
    world(ev) {
      if (ev.type === 'voice' && ev.event.type === 'activity') {
        updateActivity();
        return;
      }
      if (ev.type === 'closed') {
        pings.clear();
      }
      if (ui.visible('voice') && (ev.type === 'voice' || ev.type === 'snapshot')) {
        render();
      }
    },
    message(m) {
      if (m.data.type === 'room-info') {
        pings.set(m.from.userId, m.data.ping);
        return;
      }
      if (m.data.type === 'voice-group' && ui.visible('voice')) {
        render();
      }
    },
    receive(ev) {
      if (ev.type === 'metrics') {
        const ms = ev.sample.roomPing ?? ev.sample.ping;
        if (ms !== undefined) {
          signal.replaceChildren(ic('f012'), ms + ' ms');
        } else {
          signal.replaceChildren();
        }
      }
      if (ev.type === 'hotkey' && (ev.key === 'mute' || ev.key === 'deafen')) {
        if (!ui.status.connected) {
          ui.toast('Conecta la voz antes de usar este atajo.', true);
          return;
        }
        void silence(ev.key === 'mute').catch(() => ui.toast('No se pudo cambiar el audio.'));
      }
    },
    compact(el) {
      if (!ui.status.connected) {
        return;
      }
      const who = users()
        .filter((u) => ui.speakers.has(u.userId))
        .slice(0, 4);
      const muted = ui.status.deafened || ui.status.muted;
      if (!who.length && !muted) {
        return;
      }
      el.hidden = false;
      const key =
        String(ui.privateMode) +
        who.map((u) => u.userId).join('|') +
        ':' +
        muted +
        ':' +
        ui.status.deafened;
      if (key === compactKey && el.childNodes.length) {
        el.querySelectorAll('.wave').forEach((bars, i) =>
          setLevel(bars, ui.speakers.get(who[i].userId) ?? 0),
        );
        return;
      }
      compactKey = key;
      const group = node('div', 'speaker-group');
      for (const u of who) {
        group.append(
          row(
            ui.face(u.username),
            label(ui.display(u.username), undefined, true),
            wave(ui.speakers.get(u.userId) ?? 0),
          ),
        );
      }
      if (muted) {
        group.append(
          row(
            ic(ui.status.deafened ? 'f025' : 'f131'),
            node('small', '', ui.status.deafened ? 'Auriculares silenciados' : 'Micro silenciado'),
          ),
        );
      }
      el.replaceChildren(group);
    },
  };
}
