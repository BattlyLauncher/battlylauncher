import { formatPlayVersion } from '../../shared/minecraft/play-version-presentation';
import { worldsPreferences } from './worlds-preferences';
import { hostStatus } from './worlds-host-status';
import { mountFileWarning } from './worlds-file-warning';
import { prepareWorldsPlayRequest } from './worlds-launch';
import { directConnectHelp, mountWorldsAddress } from './worlds-direct-connect';
import { mountWorldsConnectionDialog } from './worlds-connection-dialog';
import { matchesWorldsVersion, parseWorldsVersion } from '../../shared/social/worlds-version';
import { mountWorldsCatalog } from './worlds-catalog';
import type { PlayVersionLaunchRequest } from '../../shared/minecraft/play-version-contract';
import type { WorldsAction, WorldsSnapshot } from '../../shared/social/battly-worlds-contract';
import logo from '../assets/icon.png?url';
import { setUserText } from '../i18n/ui-translator';
import { translateUiText } from '../i18n/dialog-text';
import './battly-worlds.css';
import './battly-worlds-panel.css';
import { createWorldsView } from './battly-worlds-view';
import { worldsIcon } from './worlds-icons';
import type { MinecraftLaunchEvent } from '../../shared/minecraft/launch-contract';
import type { InstanceSummary } from '../../shared/minecraft/instance';

export function bindBattlyWorlds(
  launch: (
    request: PlayVersionLaunchRequest,
    label: string,
    progress: (event: MinecraftLaunchEvent) => void,
  ) => void,
  launchInstance: (instance: InstanceSummary, address: { host: string; port: number }) => void,
  serviceAccount?: () => string | undefined,
  layout: ReturnType<typeof createWorldsView> | { dialog: HTMLDialogElement } = createWorldsView(),
): void {
  const { dialog } = layout;
  const view = 'session' in layout ? layout : undefined;
  document.body.append(dialog);
  const el = <T extends HTMLElement = HTMLElement>(selector: string): T =>
    dialog.querySelector<T>(selector)!;
  void window.battly
    .getAppInfo()
    .then((info) => {
      view?.setPlatform(info.platform);
      el('[data-open-game-panel]').hidden = info.platform !== 'linux';
    })
    .catch(() => undefined);
  el('[data-open-game-panel]').onclick = () => {
    void window.battly.openWorldsGamePanel().catch((error: unknown) => {
      const notice = el('[data-notice]');
      notice.textContent = error instanceof Error ? error.message : 'No se pudo abrir el panel.';
      notice.hidden = false;
    });
  };
  const host = el('[data-host]');
  const fileWarning = mountFileWarning(el('[data-instructions]'));
  const join = el<HTMLFormElement>('[data-join]');
  const code = join.elements.namedItem('code') as HTMLInputElement;
  join.before(el('#bw-public'));
  host.hidden = true;
  el('#bw-public').hidden = false;
  const extras = mountWorldsCatalog(
    el('#bw-public'),
    window.battly,
    (code) => act({ type: 'join', code }),
    () => !serviceAccount || !!serviceAccount(),
    view?.page,
  );
  view?.mount();
  let snapshot: WorldsSnapshot | undefined;
  let busy = false;
  let launchPending = false;
  let launchAttempt = 0;
  let preparingFiles: (() => boolean) | undefined;
  let verifiedRoom: (() => boolean) | undefined;
  let refreshing = false;
  let generation = 0;
  let accountRevision = 0;
  let renderedLists = '';
  let catalogAccount = '';
  let lastRefresh = 0;
  const seenInvites = new Set<string>();
  let invitationTimer: ReturnType<typeof setTimeout> | undefined;
  const hideInvitation = (): void => {
    clearTimeout(invitationTimer);
    invitation.hidden = true;
  };
  const connection = mountWorldsConnectionDialog(
    (raw, instanceId) => {
      void launchVersion(raw, instanceId);
    },
    () => {
      void cancelConnection();
    },
    (room) => void act({ type: 'join', code: room }),
  );
  async function cancelConnection(): Promise<void> {
    launchAttempt++;
    if (launchPending) {
      try {
        await window.battly.cancelLaunch();
      } catch (error) {
        connection.fail(readable(error));
        return;
      }
    }
    launchPending = false;
    busy = false;
    await act({ type: 'leave' });
  }
  const invitation = document.createElement('button');
  invitation.className = 'bw-invitation-toast';
  invitation.type = 'button';
  invitation.dataset.worldsOpen = '';
  invitation.hidden = true;
  document.body.append(invitation);

  const notice = (text: string): void => {
    el('[data-notice]').textContent = text;
    el('[data-notice]').hidden = !text;
  };
  const showAddress = mountWorldsAddress(
    el('[data-address]'),
    (text) => window.battly.writeClipboardText(text),
    notice,
  );
  const readable = (error: unknown): string =>
    error instanceof Error
      ? error.message
          .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
          .slice(0, 300)
      : 'No se pudo completar la operación. Vuelve a intentarlo.';
  const selectTab = (tab: string): void => {
    if (view && tab === 'join' && snapshot && !['idle', 'error'].includes(snapshot.state)) {
      tab = 'host';
    }
    dialog.dataset.view = tab;
    if (view) {
      el('#bw-host').hidden = tab !== 'host';
    }
    host.hidden = tab !== 'host' || (!!snapshot && !['idle', 'error'].includes(snapshot.state));
    join.hidden = tab !== 'join' || snapshot?.state === 'joined' || snapshot?.state === 'hosting';
    el('#bw-public').hidden = tab !== 'public';
    el('#bw-invites-panel').hidden = tab !== 'invites';
    if (dialog.open && tab === 'public' && el('#bw-public').dataset.loaded !== 'true') {
      el('#bw-public').dataset.loaded = 'true';
      void extras.loadRooms();
    }
    dialog.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((button) => {
      const selected = button.dataset.tab === tab;
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
  };

  function render(): void {
    if (!snapshot) {
      return;
    }
    if (catalogAccount && catalogAccount !== snapshot.username) {
      el('#bw-public').dataset.loaded = '';
    }
    catalogAccount = snapshot.username;
    extras.update(snapshot);
    const target = parseWorldsVersion(snapshot.version);
    connection.update(snapshot, busy);
    if (!verifiedRoom?.()) {
      verifiedRoom = undefined;
    }
    const manualAddress = showAddress(verifiedRoom ? snapshot.address : '');
    el('[data-connection-open]').hidden =
      snapshot.state !== 'joined' ||
      (manualAddress && document.body.dataset.launchState === 'running');
    const active = !['idle', 'error'].includes(snapshot.state);
    setUserText(el('[data-account]'), snapshot.username);
    el('[data-session]').hidden =
      !active ||
      (!view && !snapshot.hostContent && ['starting', 'connecting'].includes(snapshot.state));
    const newSession = view && active && !dialog.hasAttribute('data-in-room');
    view?.session(snapshot);
    selectTab(newSession ? 'host' : dialog.dataset.view || 'public');
    const sharing = hostStatus(snapshot.hostContent);
    const labels: Record<string, [string, string]> = {
      starting: ['Preparando BattlyWorlds', 'Estamos preparando la conexión.'],
      scanning: [
        'Esperando tu mundo en LAN',
        'Entra en tu mundo de Minecraft y selecciona Esc → Abrir en LAN → Iniciar mundo LAN. El código aparecerá automáticamente.',
      ],
      connecting: [
        sharing?.title ?? 'Conectando la sala',
        sharing?.help ?? 'Mantén Battly abierto mientras establecemos la conexión.',
      ],
      hosting: [
        'Tu mundo está listo',
        sharing?.help ??
          'Comparte el código o invita a un amigo. Mantén el mundo abierto en LAN y Battly en ejecución.',
      ],
      joined: [
        'Conexión con la sala preparada',
        manualAddress
          ? directConnectHelp
          : snapshot.sharedContentId
            ? 'Abre la conexión para comprobar los archivos que comparte el anfitrión.'
            : 'En Multijugador, selecciona «BattlyWorlds - pulsa para entrar» en la lista de mundos LAN.',
      ],
    };
    const status = labels[snapshot.state];
    el('[data-status]').textContent = status?.[0] || '';
    el('[data-instructions]').textContent = status?.[1] || '';
    fileWarning(snapshot);
    el('[data-code-box]').hidden = !snapshot.code;
    el('[data-code]').textContent = snapshot.code;
    el('[data-room-version]').textContent = snapshot.version
      ? `Versión del mundo: ${formatPlayVersion(target?.label || snapshot.version)}`
      : '';
    el('[data-members]').textContent = snapshot.members.length
      ? `En la sala: ${snapshot.members.join(', ')}`
      : '';
    el<HTMLButtonElement>('[data-leave]').disabled = busy;
    for (const button of dialog.querySelectorAll<HTMLButtonElement>(
      '[data-host] button, #bw-join button, [data-invite], [data-accept], [data-dismiss]',
    )) {
      button.disabled = busy || active;
    }
    el('[data-invite-count]').textContent = String(snapshot.invites.length);
    for (const badge of document.querySelectorAll<HTMLElement>('[data-worlds-count]')) {
      badge.textContent = String(snapshot.invites.length);
      badge.hidden = !snapshot.invites.length;
    }
    const lists = JSON.stringify([snapshot.invites, snapshot.inviteError, snapshot.state, busy]);
    if (lists === renderedLists) {
      return;
    }
    renderedLists = lists;
    const invites = el('[data-invites]');
    invites.replaceChildren();
    const text = (parent: HTMLElement, tag: string, content: string): HTMLElement => {
      const item = document.createElement(tag);
      item.textContent = content;
      parent.append(item);
      return item;
    };
    if (snapshot.inviteError) {
      text(invites, 'p', snapshot.inviteError).className = 'bw-hint';
    }
    if (!snapshot.invites.length && !snapshot.inviteError) {
      const empty = document.createElement('div');
      empty.className = 'bw-invite-empty';
      empty.innerHTML = `${worldsIcon('invite')}<strong>${view ? 'Sin invitaciones' : 'La próxima aventura te espera'}</strong><p>Cuando te inviten a un mundo, podrás entrar desde aquí.</p>`;
      invites.append(empty);
    }
    for (const invite of snapshot.invites) {
      const card = document.createElement('article');
      card.className = 'bw-invite';
      const identity = document.createElement('div');
      identity.className = 'bw-invite-identity';
      const avatar = document.createElement('img');
      avatar.className = 'bw-invite-avatar';
      avatar.alt = '';
      avatar.src = window.battly.faceImageUrl(invite.fromUsername);
      avatar.onerror = () => {
        avatar.onerror = null;
        avatar.src = logo;
      };
      const sender = document.createElement('strong');
      setUserText(sender, invite.fromUsername);
      identity.append(avatar, sender);
      card.append(identity);
      text(
        card,
        'small',
        formatPlayVersion(parseWorldsVersion(invite.version)?.label || invite.version) ||
          'Te invita a su mundo',
      );
      const actions = document.createElement('div');
      actions.className = 'bw-invite-actions';
      const accept = document.createElement('button');
      accept.textContent = 'Unirme';
      accept.className = 'bw-primary';
      accept.disabled = busy || active;
      accept.onclick = () => {
        void act({ type: 'join', code: invite.code });
      };
      const dismiss = document.createElement('button');
      dismiss.textContent = 'Descartar';
      dismiss.className = 'bw-secondary';
      dismiss.disabled = busy;
      dismiss.onclick = () => {
        void act({ type: 'dismiss', inviteId: invite.inviteId });
      };
      actions.append(accept, dismiss);
      card.append(actions);
      invites.append(card);
    }
  }

  async function act(action: WorldsAction): Promise<void> {
    if (busy) {
      return;
    }
    busy = true;
    const revision = accountRevision;
    generation++;
    if (action.type === 'join' || action.type === 'discord-join') {
      connection.open(action.type === 'join' ? action.code : 'Discord');
    }
    notice('');
    render();
    try {
      const next = await window.battly.worldsAction(action);
      if (revision !== accountRevision) {
        return;
      }
      snapshot = next;
      notice(snapshot.message || (action.type === 'invite' ? 'Invitación enviada.' : ''));
    } catch (error) {
      if (revision !== accountRevision) {
        return;
      }
      notice(readable(error));
      if (action.type === 'join' || action.type === 'discord-join') {
        connection.fail(readable(error));
      }
    } finally {
      if (revision === accountRevision) {
        busy = false;
        renderedLists = '';
        render();
      }
    }
  }

  function clearSession() {
    snapshot = undefined;
    fileWarning();
    hideInvitation();
    renderedLists = '';
    el('[data-invites]').replaceChildren();
    el('[data-invite-count]').textContent = '0';
    el('[data-code]').textContent = '';
    el('[data-members]').textContent = '';
    showAddress('');
    for (const badge of document.querySelectorAll<HTMLElement>('[data-worlds-count]')) {
      badge.hidden = true;
    }
    el('[data-account]').textContent = 'Inicia sesión con una cuenta de Battly';
    el('[data-account]').removeAttribute('translate');
    el('[data-session]').hidden = true;
    view?.session();
    el('[data-connection-open]').hidden = true;
    if (view) {
      selectTab(dialog.dataset.view || 'public');
    }
  }

  let roomAccount = serviceAccount?.();
  window.addEventListener('battly:account-changed', () => {
    const next = serviceAccount?.();
    if (roomAccount === next) {
      return;
    }
    roomAccount = next;
    generation++;
    accountRevision++;
    launchAttempt++;
    refreshing = false;
    busy = false;
    launchPending = false;
    lastRefresh = 0;
    seenInvites.clear();
    verifiedRoom = undefined;
    preparingFiles = undefined;
    connection.close();
    code.value = '';
    extras.reset();
    catalogAccount = '';
    el('#bw-public').dataset.loaded = '';
    notice('');
    clearSession();
    if (dialog.open && dialog.dataset.view === 'public') {
      selectTab('public');
    }
  });

  async function refresh(): Promise<void> {
    if (serviceAccount && !serviceAccount()) {
      if (snapshot || dialog.open) {
        clearSession();
      }
      return;
    }
    if (document.body.dataset.simpleMode === 'true' && !dialog.open) {
      return;
    }
    if (busy || refreshing || (!dialog.open && Date.now() - lastRefresh < 15000)) {
      return;
    }
    refreshing = true;
    lastRefresh = Date.now();
    const current = generation;
    const revision = accountRevision;
    try {
      const next = await window.battly.getWorldsSnapshot();
      if (current !== generation) {
        return;
      }
      if (JSON.stringify(next) === JSON.stringify(snapshot)) {
        return;
      }
      if (next.username !== snapshot?.username) {
        seenInvites.clear();
        renderedLists = '';
      }
      if (!next.invites.length) {
        hideInvitation();
      }
      if (dialog.open && next.message !== snapshot?.message) {
        notice(next.message);
      }
      snapshot = next;
      render();
    } catch (error) {
      if (current !== generation) {
        return;
      }
      clearSession();
      if (dialog.open) {
        notice(readable(error));
      }
    } finally {
      if (revision === accountRevision) {
        refreshing = false;
      }
    }
  }

  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element) || !event.target.closest('[data-worlds-open]')) {
      return;
    }
    if (!dialog.open) {
      // Minecraft may have started while the room itself stayed unchanged.
      if (snapshot && (!serviceAccount || serviceAccount())) {
        render();
      }
      dialog.showModal();
    }
    hideInvitation();
    void refresh();
    if (view && event.target.closest('[data-worlds-open="invites"]')) {
      selectTab('invites');
    } else if (!dialog.dataset.view || dialog.dataset.view === 'public') {
      el('#bw-public').dataset.loaded = '';
      selectTab('public');
    }
  });
  el('[data-close]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    generation++;
    el('#bw-public').dataset.loaded = '';
  });
  join.onsubmit = (event) => {
    event.preventDefault();
    void act({ type: 'join', code: code.value.trim().toUpperCase() });
  };
  el('[data-leave]').onclick = () => {
    void act({ type: 'leave' });
  };
  for (const button of dialog.querySelectorAll<HTMLButtonElement>('[data-tab]')) {
    button.onclick = () => selectTab(button.dataset.tab!);
    button.onkeydown = (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
        return;
      }
      event.preventDefault();
      const tabs = Array.from(
        dialog.querySelectorAll<HTMLButtonElement>('[data-tab]:enabled'),
        (tab) => tab.dataset.tab!,
      );
      const index = tabs.indexOf(button.dataset.tab!);
      const tab =
        event.key === 'Home'
          ? tabs[0]
          : event.key === 'End'
            ? tabs[tabs.length - 1]
            : tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      selectTab(tab);
      el(`[data-tab="${tab}"]`).focus();
    };
  }
  const launchVersion = async (raw: string, instanceId?: string | null): Promise<void> => {
    if (busy) {
      return;
    }
    if (['preparing', 'running'].includes(document.body.dataset.launchState || '')) {
      connection.close();
      notice(
        verifiedRoom?.()
          ? directConnectHelp
          : snapshot?.sharedContentId
            ? 'Esta sala comparte archivos. Cierra Minecraft y abre la conexión para comprobarlos antes de entrar.'
            : 'En Multijugador, selecciona «BattlyWorlds - pulsa para entrar» en la lista de mundos LAN.',
      );
      return;
    }
    const room = snapshot?.code,
      username = snapshot?.username,
      contentId = snapshot?.sharedContentId,
      address = snapshot?.address || '';
    const attempt = ++launchAttempt;
    const current = () =>
      attempt === launchAttempt &&
      snapshot?.code === room &&
      snapshot?.username === username &&
      snapshot?.version === raw &&
      snapshot?.sharedContentId === contentId &&
      snapshot?.address === address &&
      snapshot?.state === 'joined';
    busy = true;
    if (contentId && instanceId !== undefined) {
      // Closing while getInstances() is pending must cancel this attempt too.
      connection.preparingContent();
    }
    render();
    try {
      const target = parseWorldsVersion(raw);
      if (contentId && (!target || instanceId === '')) {
        throw new Error('Elige una instancia compatible con los archivos de la sala.');
      }
      if (target && instanceId !== '') {
        const compatible = (await window.battly.getInstances()).filter((instance) =>
          matchesWorldsVersion(instance, target),
        );
        if (!current()) {
          throw new Error('La sala cambió. Vuelve a entrar antes de iniciar Minecraft.');
        }
        if (
          instanceId === undefined &&
          (contentId ||
            snapshot?.omittedFileCount ||
            compatible.length ||
            target.loader !== 'vanilla')
        ) {
          const files = contentId ? await window.battly.getWorldsFiles(contentId) : undefined;
          if (current()) {
            connection.chooseInstance(compatible, files);
          }
          return;
        }
        if (instanceId !== undefined) {
          let instance = compatible.find((entry) => entry.id === instanceId);
          const port = Number(/^127\.0\.0\.1:(\d{1,5})$/.exec(address)?.[1]);
          if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error('La dirección de la sala no es válida.');
          }
          if (contentId) {
            try {
              preparingFiles = current;
              instance = await window.battly.prepareWorldsInstance(contentId, instanceId);
            } catch (error) {
              if (!current()) {
                return;
              }
              const files = await window.battly.getWorldsFiles(contentId);
              if (current()) {
                connection.chooseInstance(compatible, files, readable(error));
              }
              return;
            } finally {
              if (preparingFiles === current) {
                preparingFiles = undefined;
              }
            }
          }
          if (!current() || !instance || !matchesWorldsVersion(instance, target)) {
            throw new Error('La instancia seleccionada ya no está disponible para esta sala.');
          }
          connection.close();
          dialog.close();
          launchInstance(instance, { host: '127.0.0.1', port });
          verifiedRoom = current;
          return;
        }
      }
      const request = await prepareWorldsPlayRequest(
        window.battly,
        raw,
        address,
        current,
        (message) => connection.preparing(message),
      );
      if (attempt !== launchAttempt) {
        return;
      }
      if (snapshot?.code !== room) {
        throw new Error('La sala cambió. Vuelve a entrar antes de iniciar Minecraft.');
      }
      dialog.close();
      launchPending = true;
      launch(request, parseWorldsVersion(raw)?.label || raw, (event) => {
        if (attempt !== launchAttempt) {
          return;
        }
        if (
          event.type === 'client-ready' ||
          event.type === 'exit' ||
          (event.type === 'state' && ['failed', 'exited'].includes(event.state))
        ) {
          launchPending = false;
        }
        connection.progress(event);
      });
    } catch (error) {
      if (attempt !== launchAttempt) {
        return;
      }
      notice(readable(error));
      connection.fail(readable(error));
    } finally {
      if (attempt === launchAttempt) {
        busy = false;
        render();
      }
    }
  };
  el('[data-connection-open]').onclick = () => {
    if (snapshot?.state === 'joined') {
      connection.open(snapshot.code);
      render();
    }
  };
  el('[data-copy]').onclick = () => {
    const value = snapshot?.code;
    if (value) {
      void window.battly
        .writeClipboardText(value)
        .then((copied) =>
          notice(
            copied
              ? 'Copiado al portapapeles.'
              : 'No se pudo copiar. Puedes seleccionar el código y copiarlo manualmente.',
          ),
        )
        .catch(() =>
          notice('No se pudo copiar. Puedes seleccionar el código y copiarlo manualmente.'),
        );
    }
  };
  window.battly.onWorldsEvent((event) => {
    if (serviceAccount && !serviceAccount() && event.type !== 'open') {
      return;
    }
    if (event.type === 'content-progress' || event.type === 'content-manual') {
      if (event.id !== snapshot?.sharedContentId || !preparingFiles?.()) {
        return;
      }
      if (event.type === 'content-manual') {
        connection.waitForFile(event);
      } else {
        connection.preparingContent(event.completed, event.total);
      }
      return;
    }
    if (event.type === 'snapshot') {
      // An earlier poll must not overwrite the room just announced by the service.
      generation++;
      if (
        event.snapshot.diagnosticReference &&
        event.snapshot.diagnosticReference !== snapshot?.diagnosticReference &&
        event.snapshot.state !== 'error'
      ) {
        notice(
          translateUiText('Referencia de diagnóstico') + ' · ' + event.snapshot.diagnosticReference,
        );
      }
      if (worldsPreferences().connectionAlerts && event.snapshot.message !== snapshot?.message) {
        notice(event.snapshot.message);
      }
      snapshot = event.snapshot;
      render();
    }
    if (event.type === 'invite') {
      if (!worldsPreferences().invitations) {
        return;
      }
      if (seenInvites.has(event.invite.inviteId)) {
        return;
      }
      seenInvites.add(event.invite.inviteId);
      if (dialog.open || document.body.dataset.panel === 'login') {
        return;
      }
      hideInvitation();
      invitationTimer = setTimeout(hideInvitation, 15000);
      invitation.dataset.worldsOpen = 'invites';
      invitation.textContent = `${event.invite.fromUsername} te invita a jugar · Abrir BattlyWorlds`;
      invitation.hidden = dialog.open;
    }
    if (event.type === 'notice' && worldsPreferences().connectionAlerts) {
      notice(event.message);
    }
    if (event.type === 'closed') {
      verifiedRoom = undefined;
      showAddress('');
      notice(event.message);
      if (!dialog.open) {
        hideInvitation();
        invitation.dataset.worldsOpen = '';
        invitation.textContent = event.message;
        invitation.hidden = false;
        invitationTimer = setTimeout(hideInvitation, 15000);
      }
    }
    if (event.type === 'presence' && worldsPreferences().connectionAlerts) {
      notice(`${event.username} ${event.joined ? 'ha entrado en' : 'ha salido de'} la sala.`);
    }
    if (event.type === 'open') {
      document.querySelector<HTMLButtonElement>('[data-worlds-open]')?.click();
    }
  });
  const timer = setInterval(() => {
    void refresh();
  }, 1500);
  window.battly.onProtocolAction((action) => {
    if (action.type !== 'worlds-discord') {
      return;
    }
    if (!dialog.open) {
      dialog.showModal();
    }
    selectTab('join');
    void act({ type: 'discord-join', secret: action.secret });
  });
  window.addEventListener(
    'beforeunload',
    () => {
      clearInterval(timer);
      extras.dispose();
      hideInvitation();
    },
    { once: true },
  );
}
