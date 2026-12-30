import { phrase } from './ui';
import { mountWorldsCatalog } from '../social/worlds-catalog';
import { confirmWorlds, confirmLeaveWorld, worldsModalOpen } from './worlds-modal';
import { fileWarning } from '../social/worlds-file-warning';
import { hostStatus } from '../social/worlds-host-status';
import type {
  WorldsAction,
  WorldsInvite,
  WorldsEvent,
} from '../../shared/social/battly-worlds-contract';
import type { SocialSnapshot } from '../../shared/social/social-contract';
import type { PlayOperations, PlayPeer } from '../../shared/social/play-overlay';
import {
  parseWorldsVersion,
  runningWorldsVersionMatches,
} from '../../shared/social/worlds-version';
import {
  node,
  ic,
  iconButton,
  button,
  check,
  label,
  hint,
  note,
  gauge,
  line,
  wrap,
  row,
  section,
  raw,
  textInput,
  stack,
  type Surface,
  type Widget,
} from './ui';

type Ask = {
  from: PlayPeer;
  at: number;
  version?: string;
  party?: string;
  admin?: boolean;
  room?: WorldsInvite;
};
const version = (v?: string) => (v ? (parseWorldsVersion(v)?.label ?? v) : '');
export function socialPanels(ui: Surface, drawerCode: HTMLButtonElement) {
  let contacts: SocialSnapshot | undefined,
    loading = false,
    loadError = '',
    last = 0;
  let friendBody: HTMLElement, roomBody: HTMLElement, inviteBody: HTMLElement;
  let peer = '',
    query = '',
    draft = '',
    codeVisible = false;
  let forget: ReturnType<typeof setTimeout> | undefined;
  const reveal = button(
    'Ver código',
    () => {
      if (ui.privateMode || !joined()) {
        return;
      }
      codeVisible = !codeVisible;
      updateCode();
      clearTimeout(forget);
      if (codeVisible) {
        forget = setTimeout(conceal, 8000);
      }
    },
    'f070',
    'roomCode',
  );
  function updateCode() {
    reveal.hidden = ui.privateMode || !joined();
    const show = codeVisible && !reveal.hidden;
    const text = show ? ui.snapshot!.code : 'Código';
    reveal.replaceChildren(ic(show ? 'f06e' : 'f070'), show ? raw(text) : node('span', '', text));
    reveal.dataset.hudTip = '';
    reveal.setAttribute('aria-label', show ? 'Ocultar código' : 'Ver código');
    updateDrawerCode();
  }
  function showWorldCode() {
    return codeVisible || (ui.snapshot?.state === 'hosting' && !hostCodeHidden);
  }
  function toggleWorldCode() {
    if (ui.privateMode || !joined()) {
      return;
    }
    if (ui.snapshot?.state === 'hosting') {
      hostCodeHidden = showWorldCode();
      codeVisible = false;
    } else {
      reveal.click();
    }
    renderRoom();
  }
  function updateDrawerCode() {
    drawerCode.hidden = ui.privateMode || !joined();
    if (drawerCode.hidden) {
      if (drawerCode.hasChildNodes()) {
        drawerCode.replaceChildren();
      }
      return;
    }
    const show = showWorldCode();
    const displayed = drawerCode.querySelector('[data-i18n-dynamic]')?.textContent;
    if (drawerCode.hasChildNodes() && displayed === (show ? ui.snapshot!.code : undefined)) {
      return;
    }
    drawerCode.dataset.hudTip = '';
    drawerCode.setAttribute('aria-label', phrase(show ? 'Ocultar código' : 'Ver código'));
    drawerCode.replaceChildren(
      ic(show ? 'f070' : 'f06e'),
      show ? raw(ui.snapshot!.code) : node('span', '', 'Ver código'),
    );
  }
  drawerCode.onclick = toggleWorldCode;
  function conceal() {
    clearTimeout(forget);
    codeVisible = false;
    updateCode();
    if (ui.visible('world')) {
      renderRoom();
    }
  }
  let host = false,
    moderator = false,
    code = '';
  let progress: Extract<WorldsEvent, { type: 'content-progress' | 'content-manual' }> | undefined,
    installing = '';
  const transfer = node('div', 'stack');
  const liveRows = new Map<string, { progress: HTMLElement; ping: HTMLElement }>();
  const directory = node('div', 'directory');
  let catalog: ReturnType<typeof mountWorldsCatalog> | undefined;
  const closeCatalog = () => {
    catalog?.dispose();
    catalog = undefined;
    directory.replaceChildren();
  };
  function browseRooms() {
    if (ui.privateMode) {
      ui.toast('Desactiva el modo streamer para ver los datos de la sala.', true);
      return;
    }
    if (!ui.snapshot || joined() || catalog) {
      return;
    }
    catalog = mountWorldsCatalog(
      directory,
      ui.api,
      async (room) => {
        closeCatalog();
        renderRoom();
        try {
          await action({ type: 'join', code: room });
        } catch (error) {
          // The catalog has been replaced by the connection panel.
          ui.toast(error instanceof Error ? error.message : 'No se pudo completar la acción.');
        }
      },
      () => ui.visible('world') && !ui.privateMode && !!ui.snapshot && !joined(),
    );
    renderRoom();
    void catalog.loadRooms();
  }
  const waiting = new Map<string, Ask>();
  const answering = new Set<string>();
  const traces = new Map<
    string,
    { name: string; messages: { mine: boolean; text: string }[]; unread: number }
  >();
  const checks = new Map<string, PlayOperations['compare'][1]>();
  const downloads = new Map<string, { completed: number; total: number }>();
  const pings = new Map<string, number>();
  const replies = new Map<string, number>();
  const joined = () => !!ui.snapshot?.code && ['hosting', 'joined'].includes(ui.snapshot.state);
  const friendName = (id: string) =>
    traces.get(id)?.name ?? contacts?.friends.find((f) => f.userId === id)?.username ?? '';
  const action = async (a: WorldsAction) => {
    ui.snapshot = await ui.api.worldsAction(a);
    roomChange(true);
    ui.refresh();
    if (ui.snapshot.state === 'error' && a.type !== 'dismiss') {
      throw new Error(ui.snapshot.message || 'No se pudo completar la acción.');
    }
  };
  function addMessage(id: string, name: string, text: string, mine: boolean) {
    const log = traces.get(id) ?? { name, messages: [], unread: 0 };
    log.messages.push({ mine, text });
    if (!mine && (!ui.visible('social') || id !== peer)) {
      log.unread++;
    }
    if (log.messages.length > 60) {
      log.messages.shift();
    }
    if (traces.size >= 48 && !traces.has(id)) {
      traces.delete(traces.keys().next().value!);
    }
    traces.set(id, log);
    badge(true);
  }
  function badge(refreshInbox = false) {
    const unread = Array.from(traces.values()).reduce((sum, t) => sum + t.unread, 0);
    const dot = document.getElementById('show-request');
    const count = unread + waiting.size + (contacts?.receivedRequests.length ?? 0);
    if (dot) {
      dot.dataset.count = count ? String(Math.min(99, count)) : '';
      dot.classList.toggle('has-alert', count > 0);
    }
    if (refreshInbox && ui.visible('request') && !waiting.size) {
      renderRequests();
    }
  }
  async function refresh() {
    if (loading) {
      return;
    }
    loading = true;
    loadError = '';
    last = Date.now();
    if (!contacts && !peer) {
      renderFriends();
    }
    try {
      const previous = contacts;
      const next = await ui.call('social');
      if (contacts === previous) {
        contacts = next;
      }
    } catch {
      loadError = 'No se han podido cargar tus amigos.';
    } finally {
      loading = false;
      badge(true);
      if (ui.visible('social') && !peer && document.activeElement?.tagName !== 'INPUT') {
        renderFriends();
      }
    }
  }
  async function send() {
    const id = peer,
      text = draft.trim();
    if (!text || !peer || ui.privateMode) {
      return;
    }
    await ui.relay({ type: 'message', text }, id);
    addMessage(id, friendName(id), text, true);
    if (peer === id) {
      draft = '';
      renderFriends();
      friendBody.querySelector('input')?.focus();
    }
  }
  function invite(name: string, id: string) {
    return iconButton(
      ui.info.joinedParty ? 'Invitar a la llamada' : 'Invitar al mundo',
      'f234',
      async () => {
        if (ui.info.joinedParty) {
          await ui.relay({ type: 'invite-voice', party: ui.info.joinedParty.code }, id);
        } else {
          await action({ type: 'invite', username: name });
        }
        ui.toast('Invitación enviada.');
      },
    );
  }
  function friendRequest(name: string) {
    const answer = async (yes: boolean) => {
      if (answering.has(name)) {
        return;
      }
      answering.add(name);
      try {
        contacts = await ui.call('friend', { username: name, action: yes ? 'accept' : 'reject' });
        if (ui.visible('social') && !peer) {
          renderFriends();
        }
        badge(true);
      } finally {
        answering.delete(name);
      }
    };
    const card = row(
      ui.face(name),
      label(ui.display(name), 'Solicitud de amistad'),
      iconButton('Rechazar', 'f00d', () => answer(false)),
      iconButton('Aceptar', 'f00c', () => answer(true), 'accent'),
    );
    card.classList.add('friendRequest');
    return card;
  }
  function renderFriends() {
    const box = node('div', 'pad');
    friendBody.replaceChildren(box);
    if (peer) {
      const id = peer,
        name = friendName(id),
        log = traces.get(id);
      const back = iconButton('Volver a amigos', 'f060', () => {
        peer = '';
        draft = '';
        renderFriends();
      });
      box.append(
        row(
          back,
          ui.face(name),
          label(ui.display(name)),
          (joined() || ui.info.joinedParty) && invite(name, id),
        ),
      );
      if (ui.privateMode) {
        box.append(note('Mensajes ocultos en modo streamer.'));
        return;
      }
      if (log) {
        log.unread = 0;
      }
      badge(true);
      const chat = node('div', 'chat');
      for (const m of log?.messages ?? []) {
        chat.append(node('div', m.mine ? 'sent' : '', raw(m.text)));
      }
      const reply = textInput('Escribe una respuesta', 500, send);
      reply.value = draft;
      reply.oninput = () => {
        draft = reply.value;
      };
      box.append(
        chat,
        row(reply, iconButton('Enviar', 'f1d8', send, 'accent')),
        hint('Solo mientras estáis conectados. Los mensajes se borran al cerrar el juego.'),
      );
      chat.scrollTop = chat.scrollHeight;
      return;
    }
    const filter = textInput('Buscar o añadir amigos', 64);
    const add = iconButton('Enviar solicitud', 'f234', async () => {
      if (!query.trim()) {
        filter.focus();
        return;
      }
      contacts = await ui.call('friend', { action: 'send', username: query.trim() });
      badge(true);
      query = '';
      ui.toast('Solicitud enviada.');
      renderFriends();
    });
    filter.value = query;
    const roster = stack();
    filter.oninput = () => {
      query = filter.value;
      renderRows();
    };
    box.append(row(filter, add, iconButton('Actualizar', 'f2f1', refresh)));
    if (loadError) {
      box.append(note(loadError));
    }
    if (!contacts && loading) {
      box.append(hint('Buscando amigos…'));
    }
    for (const name of contacts?.receivedRequests ?? []) {
      box.append(friendRequest(name));
    }
    const renderRows = () => {
      roster.replaceChildren();
      const list = (contacts?.friends ?? [])
        .filter((f) => ui.display(f.username).toLowerCase().includes(query.trim().toLowerCase()))
        .sort((a, b) => Number(b.status === 'online') - Number(a.status === 'online'));
      if (contacts && !list.length) {
        roster.append(
          hint(
            query
              ? 'Escribe el nombre completo y pulsa el botón de añadir.'
              : 'Todavía no tienes amigos en Battly.',
          ),
        );
      }
      for (const f of list) {
        const online = f.status === 'online',
          name = ui.display(f.username);
        const status = online
          ? ui.privateMode
            ? 'En línea'
            : version(f.gameVersion) || f.activity || 'En línea'
          : 'Sin conexión';
        const id = f.userId;
        const reply = iconButton('Mensaje privado', 'f4ad', () => {
          peer = id;
          draft = '';
          renderFriends();
          friendBody.querySelector('input')?.focus();
        });
        const unread = traces.get(id)?.unread;
        if (unread) {
          reply.append(raw(String(unread)));
        }
        const item = row(ui.face(f.username), label(name, status, true), reply);
        if (online && (joined() || ui.info.joinedParty)) {
          item.append(invite(f.username, id));
        }
        if (online && !joined()) {
          item.append(
            iconButton('Pedir entrar a su mundo', 'f090', async () => {
              if (Date.now() - (replies.get(id) ?? 0) < 15000) {
                throw new Error('Ya has enviado una solicitud.');
              }
              await ui.relay({ type: 'request', version: ui.info.version }, id);
              replies.set(id, Date.now());
              ui.toast('Solicitud enviada.');
            }),
          );
        }
        roster.append(item);
      }
    };
    if (!ui.info.joinedParty) {
      box.append(
        button(
          'Crear grupo de voz',
          async () => {
            await ui.relay({ type: 'party-new' });
            ui.open('voice');
          },
          'f025',
        ),
      );
    } else {
      box.append(
        button('Salir del grupo de voz', () => ui.relay({ type: 'party-exit' }), 'f2f5', 'danger'),
      );
    }
    box.append(roster);
    renderRows();
  }
  function updateTransfer() {
    transfer.replaceChildren();
    const file = progress;
    transfer.hidden = !file;
    if (!file) {
      return;
    }
    transfer.append(gauge(file.completed, file.total));
    if (file.type === 'content-manual' && installing === file.id) {
      const ask = (action: 'open' | 'select') =>
        ui.call('manual', { id: file.id, index: file.index, action });
      transfer.append(
        note(
          ui.privateMode ? 'Hay un archivo que debes seleccionar desde Battly Worlds.' : file.name,
        ),
        wrap(
          button('Abrir CurseForge', () => ask('open'), 'f35d'),
          button('Elegir archivo…', () => ask('select'), 'f07c', 'accent'),
        ),
      );
    }
  }
  function updateParticipant(id: string) {
    const entry = liveRows.get(id);
    if (!entry) {
      return;
    }
    const ping = pings.get(id);
    entry.ping.textContent = ping ? ping + ' ms' : '';
    entry.ping.hidden = !ping;
    const active = downloads.get(id);
    entry.progress.hidden = !active;
    entry.progress.replaceChildren(...(active ? [gauge(active.completed, active.total)] : []));
  }
  function renderRoom() {
    updateDrawerCode();
    liveRows.clear();
    const s = ui.snapshot;
    const box = node('div', 'pad');
    roomBody.replaceChildren(box);
    const controls = wrap(button('Sala y conexión', () => ui.advanced('room'), 'f1e6'));
    if (!s) {
      closeCatalog();
      box.append(hint('Selecciona tu cuenta de Battly para jugar con amigos.'));
      return;
    }
    const idle = !ui.preparingLan && (s.state === 'idle' || s.state === 'error');
    if (catalog) {
      if (idle && !ui.privateMode) {
        catalog.update(s);
        const back = button(
          'Volver',
          () => {
            closeCatalog();
            renderRoom();
          },
          'f060',
        );
        box.append(wrap(back), directory);
        return;
      }
      closeCatalog();
    }
    if (!joined()) {
      const codeError = note('Introduce el código de sala de seis caracteres');
      codeError.id = 'studio-code-error';
      codeError.setAttribute('role', 'alert');
      codeError.hidden = true;
      const join = (value: string) => {
        const code = value.trim().toUpperCase();
        if (!/^[A-Z0-9]{6}$/.test(code)) {
          codeError.hidden = false;
          input.setAttribute('aria-invalid', 'true');
          input.focus();
          return;
        }
        return action({ type: 'join', code });
      };
      const input = textInput('Código de sala', 6, join);
      input.setAttribute('aria-describedby', codeError.id);
      input.oninput = () => {
        codeError.hidden = true;
        input.removeAttribute('aria-invalid');
      };
      if (ui.privateMode) {
        input.type = 'password';
      }
      box.append(
        label(version(ui.info.version) || 'Minecraft'),
        hint(
          idle
            ? 'Comparte tu mundo LAN o únete con el código que te ha enviado tu amigo.'
            : roomProgress(),
        ),
      );
      if (idle) {
        controls.append(button('Salas públicas', browseRooms, 'f57d'));
        box.append(
          button(
            'Compartir mundo LAN',
            () => action({ type: 'host', version: ui.info.version }),
            'f1e0',
            'accent',
          ),
          row(
            input,
            button('Entrar', () => join(input.value)),
          ),
          codeError,
        );
      } else {
        box.append(button('Cancelar', () => action({ type: 'leave' })));
      }
      if (!ui.privateMode && s.message) {
        box.append(note(s.message));
      }
      box.append(controls);
      return;
    }
    const hosting = s.state === 'hosting';
    if (hosting) {
      controls.append(button('Visibilidad', () => ui.advanced('public'), 'f57d'));
    }
    const header = node(
      'div',
      'worldBanner',
      label(
        ui.privateMode ? 'Battly Worlds' : s.roomTitle || 'Battly Worlds',
        version(s.version),
        true,
      ),
      node(
        'span',
        'worldCount',
        ic('f0c0'),
        raw(s.participants.length + ' / ' + (s.maxGuests ? 1 + s.maxGuests : '–')),
      ),
    );
    box.append(header);
    if (s.omittedFileCount) {
      box.append(fileWarning(s, ui.privateMode));
    }
    if (!hosting && ui.localPort && s.address === '127.0.0.1:' + ui.localPort) {
      box.append(row(ic('f058'), label('Conectado al mundo')));
    } else if (!hosting && s.address && ui.info.native) {
      box.append(
        button(
          'Jugar en esta sala',
          () =>
            confirmWorlds(
              'Entrar',
              'Saldrás de la partida actual para entrar en esta sala.',
              async () => {
                await ui.call('connect', { code: s.code });
              },
            ),
          'f04b',
          'accent full',
        ),
      );
    }
    if (!ui.privateMode) {
      const copy = (title: string, value: string) =>
        iconButton(title, 'f0c5', async () => {
          if (await ui.api.writeClipboardText(value)) {
            ui.toast('Copiado.', true);
          }
        });
      const showCode = showWorldCode();
      const toggleCode = button(
        showCode ? 'Ocultar código' : 'Ver código',
        toggleWorldCode,
        showCode ? 'f070' : 'f06e',
        'worldCode',
      );
      if (showCode) {
        toggleCode.querySelector('.text')!.replaceChildren(raw(s.code));
      }
      box.append(
        node(
          'div',
          'row worldActions',
          toggleCode,
          copy('Copiar código', s.code),
          button('Invitar', () => ui.open('social'), 'f234', 'accent'),
        ),
      );
      if (!hosting && s.address) {
        box.append(
          line(label('Conexión directa', s.address, true), copy('Copiar dirección', s.address)),
        );
      }
    }
    if (s.sharedContentId && !hosting) {
      const id = s.sharedContentId;
      const prepare = button(
        installing ? 'Preparando…' : 'Preparar una instancia nueva',
        () =>
          confirmWorlds(
            'Preparar una instancia nueva',
            'Se descargarán los archivos de la sala en una instancia independiente. La partida actual seguirá abierta.',
            async () => {
              if (installing) {
                return;
              }
              installing = id;
              progress = undefined;
              renderRoom();
              try {
                const result = await ui.call('prepare', id);
                if (result) {
                  ui.toast(phrase('Instancia preparada. {0}', result.name));
                }
              } finally {
                installing = '';
                progress = undefined;
                renderRoom();
              }
            },
          ),
        'f019',
        'accent',
      );
      prepare.disabled = !!installing;
      if (installing === id) {
        box.append(
          line(
            prepare,
            button('Cancelar', () => ui.call('cancelPrepare', id), 'f00d', 'danger'),
          ),
        );
      } else {
        box.append(prepare);
      }
      updateTransfer();
      box.append(transfer);
    }
    if (hosting) {
      box.append(
        check('Mostrar en salas públicas', s.isPublic, async (isPublic) => {
          try {
            await action({ type: 'visibility', title: s.roomTitle || 'Battly Worlds', isPublic });
          } finally {
            renderRoom();
          }
        }),
      );
    }
    if (moderator && !host) {
      box.append(
        note('Puedes expulsar participantes. El mundo sigue abierto en el equipo del anfitrión.'),
      );
    }
    const members = section();
    for (const p of s.participants) {
      const id = p.userId,
        ping = node('small'),
        self = p.username === s.username;
      const item = row(
        ui.face(p.username),
        label(
          ui.display(p.username),
          [
            self ? phrase('Tú') : '',
            p.voiceConnected ? phrase(p.muted ? 'Silenciado' : 'En voz') : '',
          ]
            .filter(Boolean)
            .join(' · '),
        ),
      );
      item.append(ping);
      const download = node('div');
      liveRows.set(id, { ping, progress: download });
      updateParticipant(id);
      members.append(item, download);
      if (!self && (host || moderator)) {
        const menu = wrap();
        menu.hidden = true;
        const perform = (label: string, type: 'kick' | 'ban' | 'grant' | 'revoke' | 'handover') =>
          button(
            label,
            () => {
              confirmWorlds(
                label,
                ui.display(p.username) +
                  (type === 'handover'
                    ? ' · ' +
                      phrase(
                        'Delegar la moderación y retirar los permisos de los demás ayudantes. El anfitrión deberá mantener su mundo abierto.',
                      )
                    : ''),
                async () => {
                  await ui.relay({ type }, id);
                  ui.toast(
                    type === 'handover'
                      ? 'Propuesta enviada. Tiene un minuto para aceptarla.'
                      : 'Permisos de la sala actualizados.',
                  );
                  menu.hidden = true;
                },
                type === 'kick' || type === 'ban',
              );
            },
            '',
            type === 'kick' || type === 'ban' ? 'danger' : '',
          );
        menu.append(perform('Expulsar', 'kick'));
        if (host) {
          menu.append(
            perform('Bloquear en esta sala', 'ban'),
            perform('Hacer moderador', 'grant'),
            perform('Quitar permisos', 'revoke'),
            perform('Delegar moderación', 'handover'),
          );
        }
        item.append(
          iconButton('Gestionar participante', 'f142', () => {
            menu.hidden = !menu.hidden;
          }),
        );
        members.append(menu);
      }
    }
    box.append(
      members,
      controls,
      button(
        hosting ? 'Cerrar la sala' : 'Salir de la sala',
        () => confirmLeaveWorld(hosting, () => action({ type: 'leave' })),
        'f2f5',
        'danger',
      ),
    );
  }
  function notify(key: string, ask: Ask) {
    if (waiting.has(key)) {
      return;
    }
    waiting.set(key, ask);
    badge();
    ui.toast(
      phrase(
        ask.admin
          ? '{0} te ofrece moderar la sala.'
          : ask.party
            ? '{0} te invita a una llamada.'
            : ask.room
              ? '{0} te invita a jugar.'
              : '{0} quiere entrar a tu mundo.',
        ui.display(ask.from.username),
      ),
    );
    if (ui.expanded) {
      ui.open('request');
    } else {
      renderRequests();
    }
  }
  let hostCodeHidden = false;
  let lastRoomSummary = '';
  function roomProgress(compact = false) {
    const s = ui.snapshot;
    if (s?.state === 'scanning') {
      return compact
        ? 'Esperando el mundo LAN'
        : 'Abre el mundo en LAN desde el menú de pausa de Minecraft.';
    }
    return (
      hostStatus(s?.hostContent)?.title ??
      (s?.state === 'connecting' ? 'Conectando…' : 'Preparando la sala…')
    );
  }
  function roomChange(force = false) {
    const s = ui.snapshot;
    if (s?.code !== code) {
      if (s?.omittedFileCount && !ui.visible('world')) {
        ui.toast(phrase('Archivos sin compartir') + ' · ' + s.omittedFileCount, true);
      }
      force = true;
      for (const [id, a] of waiting) {
        if (a.admin || (!a.party && !a.room)) {
          waiting.delete(id);
        }
      }
      code = s?.code ?? '';
      hostCodeHidden = false;
      host = moderator = codeVisible = false;
      downloads.clear();
      pings.clear();
      progress = undefined;
    }
    updateDrawerCode();
    for (const [key, a] of waiting) {
      if (a.room && !s?.invites.some((inv) => inv.inviteId === key)) {
        waiting.delete(key);
      }
    }
    for (const inv of s?.invites ?? []) {
      notify(inv.inviteId, {
        from: { userId: '', username: inv.fromUsername },
        at: inv.createdAt ?? Date.now(),
        version: inv.version,
        room: inv,
      });
    }
    if (
      ui.visible('world') &&
      (force || (!roomBody.contains(document.activeElement) && !worldsModalOpen()))
    ) {
      renderRoom();
    }
    if (ui.visible('request')) {
      renderRequests();
    }
    badge();
  }
  function renderRequests() {
    updateCode();
    inviteBody.replaceChildren();
    const box = node('div', 'requestBody stack');
    inviteBody.append(box);
    const entry = waiting.entries().next().value;
    if (!entry) {
      const requests = contacts?.receivedRequests ?? [];
      for (const name of requests) {
        box.append(friendRequest(name));
      }
      const unread = [...traces.entries()].filter(([, log]) => log.unread);
      for (const [id, log] of unread) {
        box.append(
          button(
            ui.display(log.name) + ' · ' + log.unread,
            () => {
              peer = id;
              ui.open('social');
            },
            'f4ad',
          ),
        );
      }
      if (!unread.length && !requests.length) {
        box.append(hint('Sin invitaciones pendientes.'));
      }
      box.append(button('Ver amigos', () => ui.open('social'), 'f500', 'full'));
      return;
    }
    const [key, ask] = entry;
    const name = ui.display(ask.from.username);
    box.append(
      row(
        ui.face(ask.from.username),
        label(
          phrase(
            ask.admin
              ? '{0} te ofrece moderar la sala'
              : ask.party
                ? '{0} te invita a voz'
                : ask.room
                  ? '{0} te invita a jugar'
                  : '{0} quiere entrar',
            name,
          ),
          ask.party ? 'Grupo de amigos' : version(ask.version),
        ),
      ),
    );
    if (ask.admin) {
      box.append(
        hint('Podrás expulsar jugadores. El anfitrión seguirá alojando el mundo en su equipo.'),
      );
    } else if (ask.room) {
      const checked = checks.get(key);
      if (checked) {
        const issues = checked.missing.length + checked.extra;
        const same = runningWorldsVersionMatches(ui.info.version, checked.version);
        box.append(
          hint(
            [
              same
                ? phrase('Coincide la versión.')
                : phrase('El mundo usa {0}.', version(checked.version)),
              checked.total
                ? issues
                  ? phrase(
                      'Faltan {0} archivos y sobran {1} mods. Puedes preparar una instancia al entrar.',
                      checked.missing.length,
                      checked.extra,
                    )
                  : phrase('Los archivos compartidos coinciden.')
                : phrase('Sin archivos compartidos.'),
            ].join(' '),
          ),
        );
        if (checked.omittedFileCount) {
          box.append(fileWarning(checked));
        }
        if (checked.missing.length && !ui.privateMode) {
          box.append(hint(checked.missing.slice(0, 3).join(', ')));
        }
      } else {
        box.append(
          button(
            'Comprobar versión y archivos',
            async () => {
              const result = await ui.call('compare', key);
              checks.set(key, result);
              renderRequests();
            },
            'f00e',
            'full',
          ),
        );
      }
    } else if (!ask.party) {
      const target = ui.snapshot?.state === 'hosting' ? ui.snapshot.version : '';
      const match =
        ask.version && target
          ? runningWorldsVersionMatches(ask.version, target)
            ? phrase('Coincide la versión.')
            : phrase('El mundo usa {0}.', version(target))
          : '';
      box.append(
        hint(
          [
            match,
            phrase(
              'Al aceptar, recibirá una invitación a tu sala y podrá comprobar los mods antes de jugar.',
            ),
          ]
            .filter(Boolean)
            .join(' '),
        ),
      );
    } else {
      box.append(
        hint('Te unirás al grupo. Tu micrófono seguirá apagado hasta que conectes la voz.'),
      );
    }
    async function answer(yes: boolean) {
      if (ask.admin) {
        await ui.relay({ type: yes ? 'accept-admin' : 'decline-admin' }, ask.from.userId);
        if (yes) {
          ui.open('world');
        }
      } else if (ask.room) {
        if (yes) {
          await action({ type: 'join', code: ask.room.code });
        }
        await action({ type: 'dismiss', inviteId: ask.room.inviteId }).catch((e) => {
          if (!yes) {
            throw e;
          }
        });
        if (yes) {
          ui.open('world');
        }
      } else if (ask.party) {
        if (yes) {
          await ui.relay({ type: 'party-join', party: ask.party });
          ui.open('voice');
        }
      } else {
        if (yes) {
          await action({ type: 'invite', username: ask.from.username });
        }
        await ui.relay({ type: yes ? 'allow' : 'decline' }, ask.from.userId).catch(() => {});
      }
      waiting.delete(key);
      checks.delete(key);
      badge();
      if (!waiting.size) {
        ui.open('request', false);
      } else {
        renderRequests();
      }
    }
    box.append(
      row(
        button('Rechazar', () => answer(false)),
        button('Aceptar', () => answer(true), '', 'accent'),
      ),
    );
    if (waiting.size > 1) {
      box.append(
        button(
          phrase('Siguiente') + ' · ' + waiting.size,
          () => {
            waiting.delete(key);
            waiting.set(key, ask);
            renderRequests();
          },
          'f061',
          'full',
        ),
      );
    }
  }
  const social: Widget = {
    retain: () =>
      !!(
        traces.size ||
        waiting.size ||
        peer ||
        draft ||
        query ||
        installing ||
        answering.size ||
        loading ||
        contacts?.receivedRequests.length
      ),
    mount(el) {
      friendBody = el;
    },
    render: renderFriends,
    onOpen(show) {
      if (show && Date.now() - last > 10000) {
        void refresh();
      }
    },
    tick() {
      if (ui.visible('social') && !peer && Date.now() - last > 30000) {
        void refresh();
      }
    },
    message({ data, from }) {
      if (data.type === 'message') {
        addMessage(from.userId, from.username, data.text, false);
        if (!ui.visible('social') || peer !== from.userId) {
          ui.toast(ui.display(from.username) + ' · ' + data.text.slice(0, 84));
        }
        if (ui.visible('social') && (!peer || peer === from.userId)) {
          const focus = friendBody.contains(document.activeElement);
          renderFriends();
          if (focus) {
            friendBody.querySelector('input')?.focus();
          }
        }
      }
      if (data.type === 'voice-group' && ui.visible('social')) {
        renderFriends();
      }
    },
  };
  const request: Widget = {
    mount(el, header) {
      inviteBody = el;
      header.append(reveal);
      updateCode();
    },
    onOpen(show) {
      if (!show) {
        conceal();
      }
    },
    dispose() {
      clearTimeout(forget);
    },
    render: renderRequests,
    title: () => (waiting.size ? 'Battly Worlds' : 'Invitaciones'),
    tick() {
      for (const [key, ask] of waiting) {
        if ((ask.room?.expiresAt ?? ask.at + (ask.room ? 3600000 : 60000)) < Date.now()) {
          waiting.delete(key);
          badge();
          if (!ui.expanded) {
            ui.refresh();
          }
          if (ui.visible('request')) {
            renderRequests();
          }
        }
      }
    },
    message({ data, from }) {
      if (data.type === 'admin-request') {
        notify('admin:' + from.userId, { from, at: Date.now(), admin: true });
      }
      if (data.type === 'admin-response') {
        ui.toast(
          phrase(
            data.accepted ? '{0} ha aceptado moderar la sala.' : '{0} ha rechazado la propuesta.',
            ui.display(from.username),
          ),
        );
      }
      if (data.type === 'invite-voice') {
        notify(data.party, { from, at: Date.now(), party: data.party });
      }
      if (data.type === 'request') {
        notify(from.userId, { from, at: Date.now(), version: data.version });
      }
      if (data.type === 'answered') {
        ui.toast(
          data.allowed
            ? 'Invitación aceptada. Revisa Battly Worlds.'
            : 'Han rechazado tu solicitud.',
        );
      }
    },
  };
  const world: Widget = {
    mount(el) {
      roomBody = el;
    },
    onOpen(show) {
      if (!show) {
        closeCatalog();
      }
    },
    dispose: closeCatalog,
    render: renderRoom,
    compact(el) {
      const s = ui.snapshot;
      const active = s && !['idle', 'error'].includes(s.state);
      const pending = waiting.size;
      if (!active && !ui.preparingLan && !pending) {
        return;
      }
      el.hidden = false;
      const hosting = s?.state === 'hosting' && !!s.code;
      const room = hosting && !ui.privateMode && !hostCodeHidden ? s.code : '';
      const status = hosting
        ? 'Tu sala está abierta'
        : joined()
          ? 'Battly Worlds'
          : active || ui.preparingLan
            ? roomProgress(true)
            : 'Invitaciones';
      const count = joined() ? s!.participants.length : 0;
      const omitted = hosting ? s.omittedFileCount : 0;
      const key = JSON.stringify([status, room, count, pending, omitted, ui.menuKey]);
      if (key === lastRoomSummary) {
        return;
      }
      // Avoid replacing the card on every voice or metrics update.
      lastRoomSummary = key;
      const details = node('div', 'worldDetails', node('b', '', status));
      if (room) {
        details.append(raw(room, 'worldKey'));
      }
      if (omitted) {
        details.append(
          node('small', 'worldWarning', phrase('Archivos sin compartir') + ' · ' + omitted),
        );
      }
      const stats = node('div', 'worldStats');
      if (count) {
        stats.append(node('span', 'worldCount', ic('f0c0'), raw(String(count))));
      }
      if (pending) {
        stats.append(node('span', 'worldCount alert', ic('f0f3'), raw(String(pending))));
      }
      stats.append(node('kbd', 'worldCount', raw(ui.menuKey)));
      el.replaceChildren(details, stats);
    },
    world(ev) {
      if (ev.type === 'snapshot') {
        roomChange();
      }
      if (ev.type === 'invite') {
        notify(ev.invite.inviteId, {
          from: { userId: '', username: ev.invite.fromUsername },
          at: Date.now(),
          version: ev.invite.version,
          room: ev.invite,
        });
      }
      if (
        (ev.type === 'content-progress' || ev.type === 'content-manual') &&
        ev.id === ui.snapshot?.sharedContentId
      ) {
        progress = ev;
        updateTransfer();
        if (ev.type === 'content-manual') {
          ui.toast('Hay un archivo que debes seleccionar desde Battly Worlds.');
        }
      }
    },
    message({ data, from }) {
      if (data.type === 'room-info') {
        pings.set(from.userId, data.ping);
        updateParticipant(from.userId);
        return;
      }
      if (data.type === 'progress' || data.type === 'progress-end') {
        if (data.type === 'progress' && data.completed < data.total) {
          downloads.set(from.userId, data);
        } else {
          downloads.delete(from.userId);
        }
        updateParticipant(from.userId);
        return;
      } else if (data.type === 'access') {
        if (host === data.host && moderator === data.moderator) {
          return;
        }
        host = data.host;
        moderator = data.moderator;
      } else if (data.type === 'removed') {
        ui.toast('El anfitrión ha cerrado tu acceso a la sala.');
      } else {
        return;
      }
      if (ui.visible('world')) {
        renderRoom();
      }
    },
  };
  return { world, request, social };
}
