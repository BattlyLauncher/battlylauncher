import type { WorldsSnapshot } from '../../shared/social/battly-worlds-contract';
import { worldsIcon } from './worlds-icons';
import { mountRoomExplorer } from './worlds-room-explorer';
import { setUserText } from '../i18n/ui-translator';
import { onWorldsPreferences, worldsPreferences } from './worlds-preferences';
import { formatWorldsShortcut } from '../../shared/social/worlds-shortcuts';
import logo from '../assets/battly-logo.png?url';
import cube from '../legacy/assets/images/icons/minecraft.png?url';
import './battly-worlds-view.css';
import './worlds-session.css';

const iconPaths = {
  ticket: 'M3 5h18v5a2 2 0 0 0 0 4v5H3v-5a2 2 0 0 0 0-4Zm12 0v2m0 4v2m0 4v2',
  mail: 'M3 5h18v14H3z M3 6l9 7 9-7',
};
function symbol(name: keyof typeof iconPaths) {
  return `<svg class="worlds-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="${iconPaths[name]}"/></svg>`;
}

export function createWorldsView() {
  const dialog = document.createElement('dialog');
  dialog.className = 'bw-dialog';
  dialog.id = 'battly-worlds';
  dialog.dataset.view = 'public';
  dialog.setAttribute('aria-labelledby', 'bw-title');
  dialog.innerHTML = /* HTML */ `
    <header class="sky">
      <div
        class="sky-scene"
        aria-hidden="true"
      ></div>
      <h1
        id="bw-title"
        dir="ltr"
        translate="no"
      >
        <img
          alt=""
          src="${logo}"
        />Battly <span>Worlds</span>
      </h1>
      <div class="sky-actions">
        <div class="sky-profile">
          <img
            alt=""
            hidden
          /><span data-account>Tu cuenta de Battly</span>
        </div>
        <button
          data-close
          aria-label="Cerrar Battly Worlds"
        >
          ${worldsIcon('close')}
        </button>
      </div>
    </header>
    <div
      class="sky-tabs"
      role="tablist"
      aria-label="Modo de conexión"
    >
      <button
        role="tab"
        id="bw-public-tab"
        aria-controls="bw-public"
        aria-selected="true"
        data-tab="public"
      >
        ${worldsIcon('globe')}<span>Salas públicas</span>
      </button>
      <button
        role="tab"
        id="bw-join-tab"
        aria-controls="bw-join"
        aria-selected="false"
        tabindex="-1"
        data-tab="join"
      >
        ${symbol('ticket')}<span>Con código</span>
      </button>
      <button
        role="tab"
        id="bw-host-tab"
        aria-controls="bw-host"
        aria-selected="false"
        tabindex="-1"
        data-tab="host"
      >
        ${worldsIcon('room')}<span data-help-label>Cómo compartir</span
        ><span
          data-session-label
          hidden
          >Sala</span
        >
      </button>
      <button
        role="tab"
        id="bw-invites-tab"
        aria-controls="bw-invites-panel"
        aria-selected="false"
        tabindex="-1"
        data-tab="invites"
      >
        ${symbol('mail')}<span>Invitaciones</span><b data-invite-count>0</b>
      </button>
    </div>
    <div
      data-notice
      role="status"
      hidden
    ></div>
    <div class="sky-body">
      <section
        id="bw-public"
        role="tabpanel"
        data-ad-surface
        aria-labelledby="bw-public-tab"
      ></section>
      <form
        id="bw-join"
        role="tabpanel"
        aria-labelledby="bw-join-tab"
        data-join
        hidden
      >
        <div
          class="sky-join-art"
          aria-hidden="true"
        ></div>
        <div class="sky-code">
          <h2>¿Tienes un código?</h2>
          <p>Escríbelo y únete al mundo de tus amigos.</p>
          <input
            type="text"
            name="code"
            maxlength="6"
            minlength="6"
            pattern="[a-zA-Z0-9]{6}"
            required
            dir="ltr"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            aria-label="Código de la sala"
            placeholder="ABC123"
          />
          <button
            type="submit"
            class="bw-primary"
          >
            ${worldsIcon('play')} Unirme
          </button>
        </div>
      </form>
      <section
        id="bw-host"
        role="tabpanel"
        aria-labelledby="bw-host-tab"
        hidden
      >
        <div data-host>
          <h2>Crear una sala</h2>
          <ol class="sky-steps">
            <li>
              <img
                alt=""
                src="${cube}"
              />
              <div>
                <strong>Entra en tu mundo</strong>
                <p>Abre Minecraft desde Jugar.</p>
              </div>
            </li>
            <li>
              ${worldsIcon('globe')}
              <div>
                <strong>Ábrelo en LAN</strong>
                <p>Esc → Abrir en LAN → Iniciar mundo LAN.</p>
              </div>
            </li>
            <li>
              ${worldsIcon('invite')}
              <div>
                <strong>Comparte desde el overlay</strong>
                <kbd
                  data-keys
                  dir="ltr"
                ></kbd>
                <p>Crea la sala desde tu mundo y comparte el código con tus amigos.</p>
                <p>
                  Los invitados podrán descargar tus mods y paquetes de recursos desde Modrinth y
                  CurseForge.
                </p>
              </div>
            </li>
          </ol>
          <button
            class="bw-primary"
            data-open-game-panel
            hidden
          >
            Abrir panel de Minecraft
          </button>
        </div>
        <div
          data-session
          hidden
        >
          <div class="sky-session-info">
            <h2 data-status></h2>
            <div
              class="sky-details"
              hidden
            >
              <span data-room-title></span><span data-visibility></span>
            </div>
            <p data-instructions></p>
            <div
              data-address
              hidden
            ></div>
            <div
              data-code-box
              hidden
            >
              <div>
                <small>Código de sala</small
                ><strong
                  data-code
                  dir="ltr"
                  translate="no"
                ></strong>
              </div>
              <button
                class="bw-secondary"
                data-copy
              >
                ${worldsIcon('copy')} Copiar
              </button>
            </div>
            <p data-room-version></p>
          </div>
          <div class="sky-roster">
            <h3>Jugadores <span data-total></span></h3>
            <div data-roster></div>
            <div
              data-members
              hidden
            ></div>
          </div>
        </div>
        <div class="sky-session-actions">
          <button
            class="bw-secondary"
            data-leave
          >
            ${worldsIcon('leave')} Salir de la sala
          </button>
          <button
            class="bw-primary"
            data-connection-open
            hidden
          >
            Abrir conexión e iniciar Minecraft
          </button>
        </div>
      </section>
      <section
        id="bw-invites-panel"
        role="tabpanel"
        aria-labelledby="bw-invites-tab"
        hidden
      >
        <div data-invites></div>
      </section>
    </div>
  `;
  const get = <T extends HTMLElement = HTMLElement>(key: string) => dialog.querySelector<T>(key)!;
  const catalog = mountRoomExplorer(get('#bw-public'));
  let mac = false;
  const shortcut = () => {
    get('[data-keys]').textContent = formatWorldsShortcut(worldsPreferences().shortcuts.menu, mac);
  };
  shortcut();
  onWorldsPreferences(shortcut);
  const input = get<HTMLInputElement>('[name=code]');
  input.onpaste = (event) => {
    const code = event.clipboardData?.getData('text').replace(/[\s-]/g, '');
    if (code && /^[a-z0-9]{6}$/i.test(code)) {
      event.preventDefault();
      input.value = code.toUpperCase();
    }
  };
  input.oninput = () => {
    const caret = input.selectionStart;
    input.value = input.value.toUpperCase();
    if (caret !== null) {
      input.setSelectionRange(caret, caret);
    }
  };
  get('[data-tab=join]').addEventListener('click', () => queueMicrotask(() => input.focus()));
  const profile = get<HTMLImageElement>('.sky-profile img');
  const face = (image: HTMLImageElement, username: string) => {
    image.onerror = () => {
      image.hidden = true;
    };
    image.hidden = !username;
    if (username) {
      image.src = window.battly.faceImageUrl(username);
    } else {
      image.removeAttribute('src');
    }
  };
  let owner = '';
  let lastMembers = '';
  const avatars = new Map<string, HTMLImageElement>();
  return {
    dialog,
    ...catalog,
    setPlatform(platform: string) {
      mac = platform === 'darwin';
      shortcut();
    },
    session(snapshot?: WorldsSnapshot) {
      const current = snapshot?.username ?? '';
      if (current !== owner) {
        owner = current;
        face(profile, owner);
      }
      const active = !!snapshot && !['idle', 'error'].includes(snapshot.state);
      dialog.toggleAttribute('data-in-room', active);
      get('[data-help-label]').hidden = active;
      get('[data-session-label]').hidden = !active;
      get<HTMLButtonElement>('[data-tab=join]').disabled = active;
      get('[data-invite-count]').hidden = !snapshot?.invites.length;
      const connected = snapshot?.state === 'hosting' || snapshot?.state === 'joined';
      get('.sky-details').hidden = snapshot?.state !== 'hosting';
      const title = get('[data-room-title]');
      setUserText(title, snapshot?.roomTitle);
      title.hidden = !snapshot?.roomTitle;
      get('[data-visibility]').textContent = snapshot?.isPublic ? 'Pública' : 'Privada';
      const people = connected ? snapshot.participants : [];
      const names = new Map<string, string>();
      if (connected) {
        for (const name of [current, ...snapshot.members, ...people.map((p) => p.username)]) {
          if (name) {
            names.set(name.toLowerCase(), name);
          }
        }
      }
      const key = JSON.stringify([
        [...names],
        people.map((p) => [p.username, p.voiceConnected, p.muted]),
      ]);
      if (lastMembers === key) {
        return;
      }
      lastMembers = key;
      get('.sky-roster').hidden = !names.size;
      get('[data-total]').textContent = String(names.size);
      for (const id of avatars.keys()) {
        if (!names.has(id)) {
          avatars.delete(id);
        }
      }
      get('[data-roster]').replaceChildren(
        ...Array.from(names, ([id, name]) => {
          const row = document.createElement('div');
          let player = avatars.get(id);
          if (!player) {
            player = new Image();
            player.alt = '';
            face(player, name);
            avatars.set(id, player);
          }
          const label = document.createElement('span');
          setUserText(label, name);
          row.append(player, label);
          const member = people.find((p) => p.username.toLowerCase() === id);
          if (member?.voiceConnected) {
            const voice = document.createElement('span');
            voice.className = member.muted ? 'sky-muted' : 'sky-mic';
            voice.setAttribute('role', 'img');
            voice.title = member.muted ? 'Micrófono silenciado' : 'Micrófono activo';
            voice.setAttribute('aria-label', voice.title);
            voice.innerHTML = worldsIcon(member.muted ? 'micOff' : 'mic');
            row.append(voice);
          }
          return row;
        }),
      );
    },
  };
}
