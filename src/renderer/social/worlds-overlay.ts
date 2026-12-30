import { openWorldsFriendPicker } from './worlds-friend-picker';
import { attempt, closeChoices } from '../overlay/ui';
import { closeWorldsModal, confirmLeaveWorld, worldsModalOpen } from '../overlay/worlds-modal';
import { hostStatus } from './worlds-host-status';
import { mountFileWarning } from './worlds-file-warning';
import { translateUiText } from '../i18n/dialog-text';
import { directConnectHelp, mountWorldsAddress } from './worlds-direct-connect';
import { decorateWorldsButtons } from './worlds-icons';
import { parseWorldsVersion } from '../../shared/social/worlds-version';
import { defaultWorldsShortcuts } from '../../shared/social/worlds-shortcuts';
import type { WorldsOverlayApi } from '../../shared/social/worlds-overlay-api';
import type { WorldsSnapshot } from '../../shared/social/battly-worlds-contract';
import { mountWorldsControls } from './worlds-controls';
import { mountWorldsHud } from './worlds-overlay-hud';
import logo from '../assets/icon.png?url';
import './battly-worlds.css';
import './worlds-overlay.css';
import '../styles/emoji.css';
import { mountPlayOverlay } from '../overlay';
import { mountOverlayHints } from '../overlay/hints';
import { startWindowLanguage } from '../i18n/window-language';
declare global {
  interface Window {
    worldsOverlay: WorldsOverlayApi;
  }
}
const api = window.worldsOverlay;
const hideHint = mountOverlayHints();
startWindowLanguage(
  () => api.language(),
  (text) =>
    /Macintosh|Mac OS X/.test(navigator.userAgent)
      ? text.replace(/\bCtrl(?=\s*(?:\+\s*)?[BH]\b)/g, '⌘')
      : text,
);
const el = <T extends HTMLElement = HTMLElement>(selector: string): T =>
  document.querySelector<T>(selector)!;
el<HTMLImageElement>('[data-logo]').src = logo;
let snapshot: WorldsSnapshot | undefined,
  version = '',
  busy = false,
  expanded = false,
  inviteKey = '';
const extras = mountWorldsControls(
  el('[data-visibility]'),
  el('[data-view=voice]'),
  document.createElement('section'),
  api,
  true,
);
const note = (message: string): void => {
  el('.hud-toast').textContent = message;
  el('.hud-toast').hidden = !message;
};
const hud = mountWorldsHud(api, note);
const fileWarning = mountFileWarning(el('[data-help]'));
const showAddress = mountWorldsAddress(
  el('[data-address]'),
  (text) => api.writeClipboardText(text),
  note,
);
let lanPrompt = false;
let shortcuts = defaultWorldsShortcuts;
api.onShortcuts?.((keys) => {
  shortcuts = keys;
});
let summaryRoom = '';
let summaryUntil = 0;
let summaryTimer: ReturnType<typeof setTimeout> | undefined;
function updateRoomSummary(value: WorldsSnapshot): void {
  const room =
    value.hostContent === 'failed'
      ? 'failed'
      : ['hosting', 'joined'].includes(value.state)
        ? value.code
        : '';
  if (room === summaryRoom) {
    return;
  }
  clearTimeout(summaryTimer);
  summaryTimer = undefined;
  summaryRoom = room;
  summaryUntil = room ? Date.now() + 10000 : 0;
  if (room) {
    summaryTimer = setTimeout(showCompactRoom, 10000);
  }
}
window.addEventListener('beforeunload', () => clearTimeout(summaryTimer));
function showCompactRoom(): void {
  const failed = snapshot?.hostContent === 'failed';
  el('[data-room-summary]').hidden =
    lanPrompt ||
    !snapshot ||
    snapshot.state === 'idle' ||
    (snapshot.state === 'error' && !failed) ||
    (!!summaryRoom && Date.now() >= summaryUntil);
  el('[data-compact-state]').textContent = el('[data-status]').textContent;
  el('[data-compact-code]').textContent = snapshot?.code || '';
  const omitted = snapshot?.omittedFileCount;
  el('[data-compact-error]').hidden = !failed && !omitted;
  el('[data-compact-error]').textContent = failed
    ? [translateUiText(snapshot?.message ?? ''), snapshot?.diagnosticReference]
        .filter(Boolean)
        .join(' · ')
    : omitted
      ? translateUiText('Archivos sin compartir') + ' · ' + omitted
      : '';
}
api.onLanPrompt((visible) => {
  lanPrompt = visible;
  document.body.dataset.lanState = String(visible);
  el('[data-lan-prompt]').hidden = !visible;
  showCompactRoom();
});
const respondLan = (accept: boolean): void => {
  void api
    .respondLan(accept)
    .catch(() => note('No se pudo responder al aviso. Vuelve a intentarlo.'));
};
el('[data-lan-accept]').onclick = () => respondLan(true);
el('[data-lan-ignore]').onclick = () => respondLan(false);
document.addEventListener('keydown', (event) => {
  if (
    !lanPrompt ||
    worldsModalOpen() ||
    event.repeat ||
    event.isComposing ||
    (event.target instanceof Element &&
      event.target.closest('input, textarea, select, [contenteditable=true]'))
  ) {
    return;
  }
  const key = [
    (event.ctrlKey || event.metaKey) && 'CommandOrControl',
    event.altKey && 'Alt',
    event.shiftKey && 'Shift',
    event.key.toUpperCase(),
  ]
    .filter(Boolean)
    .join('+');
  if (key !== shortcuts.acceptLan && key !== shortcuts.dismissLan) {
    return;
  }
  event.preventDefault();
  respondLan(key === shortcuts.acceptLan);
});
function render(value: WorldsSnapshot): void {
  if (
    snapshot &&
    (snapshot.username !== value.username ||
      snapshot.code !== value.code ||
      snapshot.state !== value.state)
  ) {
    closeWorldsModal(false);
    closeChoices();
  }
  if (snapshot?.hostContent === 'failed' && !value.message) {
    note('');
  }
  snapshot = value;
  updateRoomSummary(value);
  extras.update(value);
  const active = !['idle', 'error'].includes(value.state);
  const sharing = hostStatus(value.hostContent);
  fileWarning(value);
  el('[data-status]').textContent = {
    idle: 'Tu mundo con amigos',
    starting: 'Preparando la sala…',
    scanning: 'Esperando el mundo LAN',
    connecting: sharing?.title ?? 'Conectando…',
    hosting: 'Tu sala está abierta',
    joined: 'Conexión con la sala preparada',
    error: sharing?.title ?? 'No se pudo conectar',
  }[value.state];
  showCompactRoom();
  const roomVersion = parseWorldsVersion(value.version || version);
  el('[data-version]').textContent = roomVersion?.label || value.version || version;
  const manualAddress = showAddress(
    value.state === 'joined' &&
      (value.sharedContentId ||
        (roomVersion?.loader === 'forge' && roomVersion.version === '1.18.2'))
      ? value.address
      : '',
  );
  el('[data-public-help]').hidden = value.state === 'hosting';
  if (api.studio) {
    const visibility = el('[data-room-visibility]');
    visibility.hidden = !['hosting', 'joined'].includes(value.state);
    visibility.dataset.listed = String(value.isPublic);
    visibility.textContent = value.isPublic ? 'Pública' : 'Privada';
    el('[data-public-help]').textContent =
      value.state === 'joined'
        ? 'Solo el anfitrión puede hacerlo.'
        : 'Crea una sala y abre tu mundo en LAN para publicarlo.';
    el('.hud-actions').hidden = !active;
  }
  el('[data-help]').hidden = value.hostContent === 'failed';
  el('[data-help]').textContent =
    sharing?.help ??
    (manualAddress
      ? directConnectHelp
      : value.state === 'joined'
        ? 'En Multijugador, selecciona «BattlyWorlds - pulsa para entrar» en la lista de mundos LAN.'
        : value.state === 'hosting'
          ? 'Comparte el código o invita a tus amigos. Mantén el mundo abierto.'
          : 'En Minecraft: Esc → Abrir en LAN → Iniciar mundo LAN. Battly detectará el mundo automáticamente.');
  el('[data-host]').hidden = active;
  el('[data-join]').hidden = active;
  el<HTMLButtonElement>('[data-leave]').disabled = !active || busy;
  el<HTMLButtonElement>('[data-copy]').disabled = !value.code;
  el<HTMLButtonElement>('[data-open-invite]').disabled =
    !['hosting', 'joined'].includes(value.state) || busy;
  hud.snapshot(value);
  el('.hud-members').textContent = value.members.length
    ? `En la sala: ${value.members.join(', ')}`
    : '';
  if (value.message) {
    note([translateUiText(value.message), value.diagnosticReference].filter(Boolean).join(' · '));
  }
  const key = JSON.stringify([value.invites, active, busy]);
  if (key === inviteKey) {
    return;
  }
  inviteKey = key;
  const list = el('.hud-invites');
  list.replaceChildren();
  for (const invite of value.invites) {
    const card = document.createElement('article');
    card.className = 'bw-invite';
    const text = document.createElement('p');
    text.textContent = `${invite.fromUsername} te invita · ${invite.version}`;
    const accept = document.createElement('button');
    accept.className = 'bw-primary';
    accept.textContent = 'Aceptar';
    accept.disabled = active || busy;
    accept.onclick = () => {
      void act({ type: 'join', code: invite.code });
    };
    const decline = document.createElement('button');
    decline.className = 'bw-secondary';
    decline.textContent = 'Descartar';
    decline.disabled = busy;
    decline.onclick = () => {
      void act({ type: 'dismiss', inviteId: invite.inviteId });
    };
    card.append(text, accept, decline);
    list.append(card);
  }
}
async function act(action: Parameters<WorldsOverlayApi['worldsAction']>[0]): Promise<void> {
  if (busy) {
    return;
  }
  busy = true;
  note('Un momento…');
  try {
    const result = await api.worldsAction(action);
    note(
      result.message
        ? [translateUiText(result.message), result.diagnosticReference].filter(Boolean).join(' · ')
        : action.type === 'invite'
          ? 'Invitación enviada.'
          : '',
    );
    render(result);
  } catch (error) {
    note(
      error instanceof Error
        ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
        : 'No se pudo completar la operación',
    );
  } finally {
    busy = false;
    if (snapshot) {
      render(snapshot);
    }
  }
}
el('[data-toggle]').onclick = () => {
  if (lanPrompt) {
    return;
  }
  expanded = !expanded;
  void api.expand(expanded);
  document.body.dataset.expanded = String(expanded);
  el('[data-toggle]').setAttribute('aria-expanded', String(expanded));
};
api.onExpanded((value) => {
  hideHint();
  if (!value) {
    closeWorldsModal(false);
    closeChoices();
    clearCodeError();
  }
  if (expanded !== value) {
    animateOverlay();
  }
  expanded = value;
  document.body.dataset.expanded = String(value);
  el('[data-toggle]').setAttribute('aria-expanded', String(value));
});
api.onGameVersion((value) => {
  version = value;
  el('[data-version]').textContent = value;
});
api.onWorldsEvent((event) => {
  if (event.type === 'snapshot') {
    render(event.snapshot);
  }
  if (event.type === 'invite') {
    note(`${event.invite.fromUsername} te invita a jugar. La invitación está en Sala.`);
  }
  if (event.type === 'notice') {
    note(event.message);
  }
  if (event.type === 'closed') {
    closeWorldsModal(false);
    closeChoices();
    note(event.message);
  }
  if (event.type === 'presence') {
    hud.presence(event.username, event.joined);
  }
});
for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-page]')) {
  button.onclick = () => {
    el('.hud-body').scrollTop = 0;
    document.querySelectorAll<HTMLElement>('[data-view]').forEach((view) => {
      view.hidden = view.dataset.view !== button.dataset.page;
    });
    document
      .querySelectorAll<HTMLElement>('button[data-page]')
      .forEach((tab) => tab.setAttribute('aria-pressed', String(tab === button)));
  };
}
el('[data-host]').onclick = () => {
  if (!version) {
    note('Espera a que Battly identifique la versión de Minecraft.');
    return;
  }
  void act({ type: 'host', version });
};
el('[data-leave]').onclick = () => {
  if (snapshot?.state === 'hosting' || snapshot?.state === 'joined') {
    confirmLeaveWorld(snapshot.state === 'hosting', () => act({ type: 'leave' }));
    return;
  }
  void act({ type: 'leave' });
};
const codeInput = el<HTMLInputElement>('[data-join] input');
const codeError = el('#worlds-code-error');
const clearCodeError = () => {
  codeInput.removeAttribute('aria-invalid');
  codeError.textContent = '';
};
codeInput.oninput = clearCodeError;
el<HTMLFormElement>('[data-join]').onsubmit = (event) => {
  event.preventDefault();
  if (!codeInput.validity.valid) {
    codeInput.setAttribute('aria-invalid', 'true');
    codeError.textContent = translateUiText('Introduce el código de sala de seis caracteres');
    codeInput.focus();
    return;
  }
  clearCodeError();
  void act({ type: 'join', code: codeInput.value.toUpperCase() });
};
el('[data-copy]').onclick = async () => {
  const code = snapshot?.code;
  if (!code) {
    return;
  }
  const button = el<HTMLButtonElement>('[data-copy]');
  button.disabled = true;
  try {
    if ((await api.writeClipboardText(code)) !== true) {
      throw new Error('Clipboard write failed');
    }
    note('Copiado.');
  } catch {
    note('Selecciona el código y cópialo manualmente.');
  } finally {
    button.disabled = !snapshot?.code;
  }
};
// Both views use the same room. A newer event can arrive while the initial
// request is in flight, especially when returning from a full-screen switch.
async function initialRoom(signedIn = true): Promise<WorldsSnapshot | undefined> {
  if (!snapshot && signedIn) {
    const initial = await api.getWorldsSnapshot().catch(() => undefined);
    if (initial && !snapshot) {
      render(initial);
    }
  }
  if (!snapshot) {
    note('Selecciona una cuenta de Battly en el launcher.');
  }
  return snapshot;
}
el('[data-open-invite]').onclick = () => {
  openWorldsFriendPicker(api, () => snapshot, note);
};

// Studio icons are bound to actions, independently of the selected language.
if (!api.studio) {
  decorateWorldsButtons(document.body);
}

function animateOverlay(): void {
  if (api.studio) {
    return;
  }
  if (
    document.body.dataset.animations === 'false' ||
    matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return;
  }
  const shell = el('.hud-shell');
  for (const animation of shell.getAnimations()) {
    animation.cancel();
  }
  shell.animate(
    [
      { opacity: 0.4, transform: 'translateY(5px) scale(.97)' },
      { opacity: 1, transform: 'translateY(0) scale(1)' },
    ],
    { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' },
  );
}
api.onReveal(animateOverlay);
const dismissStudioLayer = mountPlayOverlay(api, initialRoom);
// The Minecraft bridge sends a key pair without the char event Chromium uses
// for Enter. Keep browser text editing and handlers on individual fields intact.
document.addEventListener('keydown', (event) => {
  if (!expanded || event.defaultPrevented || event.isComposing) {
    return;
  }
  const target = event.target;
  if ((event.key === 'Enter' || event.key === ' ') && target instanceof HTMLButtonElement) {
    event.preventDefault();
    if (!event.repeat) {
      target.click();
    }
  } else if (event.key === 'Enter' && target instanceof HTMLInputElement && target.form) {
    event.preventDefault();
    if (!event.repeat) {
      target.form.requestSubmit();
    }
  }
});
document.addEventListener(
  'keydown',
  (event) => {
    if (event.key !== 'Escape' || event.isComposing || !expanded) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || closeChoices(true) || closeWorldsModal() || dismissStudioLayer?.()) {
      return;
    }
    attempt(() => api.expand(false));
  },
  true,
);
import '../styles/scrollbars.css';
