import { openWorldsModal } from '../overlay/worlds-modal';
import { setOverlayAvatar } from './worlds-avatar';
import type { SocialFriend } from '../../shared/social/social-contract';
import type { WorldsSnapshot } from '../../shared/social/battly-worlds-contract';
import type { WorldsOverlayApi } from '../../shared/social/worlds-overlay-api';
import { worldsIcon } from './worlds-icons';

export function openWorldsFriendPicker(
  api: WorldsOverlayApi,
  snapshot: () => WorldsSnapshot | undefined,
  notice: (text: string) => void,
) {
  const current = snapshot();
  if (!current?.code || !['hosting', 'joined'].includes(current.state)) {
    notice('Conecta tu sala para invitar a tus amigos.');
    return;
  }
  const modal = openWorldsModal('Invitar a la aventura', 'invite', 'friends');
  if (!modal) {
    return;
  }
  const { dialog, close } = modal;
  dialog.insertAdjacentHTML(
    'beforeend',
    /* HTML */ ` <form novalidate>
        <input
          type="search"
          aria-label="Buscar nombre de usuario"
          maxlength="64"
          placeholder="Escribe un nombre…"
          autocomplete="off"
        />
        <button
          class="primary"
          type="submit"
        >
          ${worldsIcon('globe')} Buscar en Battly
        </button>
      </form>
      <p
        role="status"
        data-message
      ></p>
      <div class="hud-friend-list"></div>
      <button
        type="button"
        data-refresh
      >
        ${worldsIcon('refresh')} Actualizar amigos
      </button>`,
  );
  const search = dialog.querySelector('input')!;
  const list = dialog.querySelector<HTMLElement>('.hud-friend-list')!;
  const message = dialog.querySelector<HTMLElement>('[data-message]')!;
  const refresh = dialog.querySelector<HTMLButtonElement>('[data-refresh]')!;
  const searchButton = dialog.querySelector<HTMLButtonElement>('form button')!;
  let friends: readonly SocialFriend[] = [],
    results: readonly string[] | null = null,
    revision = 0,
    busy = false,
    loading = false,
    searching = false;
  const { code: room, username: owner } = current;
  const validRoom = () => {
    const current = snapshot();
    return (
      dialog.isConnected &&
      current?.username === owner &&
      current.code === room &&
      ['hosting', 'joined'].includes(current.state)
    );
  };
  const error = (value: unknown) =>
    value instanceof Error
      ? value.message
          .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
          .slice(0, 240)
      : 'No se pudo completar la operación.';
  function render(): void {
    list.replaceChildren();
    const query = search.value.trim().toLowerCase();
    const names = results || friends.map((friend) => friend.username);
    const entries = names
      .filter(
        (name) => name.toLowerCase() !== owner.toLowerCase() && name.toLowerCase().includes(query),
      )
      .map((username) => ({
        username,
        friend: friends.find((friend) => friend.username.toLowerCase() === username.toLowerCase()),
      }));
    entries.sort(
      (a, b) =>
        Number(b.friend?.status === 'online') - Number(a.friend?.status === 'online') ||
        a.username.toLowerCase().localeCompare(b.username.toLowerCase()),
    );
    for (const { username, friend } of entries) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'hud-friend-row';
      row.disabled = busy || !validRoom();
      row.setAttribute('aria-label', `Invitar a ${username}`);
      const avatar = document.createElement('span');
      avatar.className = 'friend-avatar';
      avatar.setAttribute('aria-hidden', 'true');
      avatar.translate = false;
      avatar.textContent = username.slice(0, 2).toUpperCase();
      const face = document.createElement('img');
      face.alt = '';
      face.loading = 'lazy';
      setOverlayAvatar(face, username, api);
      face.onerror = () => {
        face.hidden = true;
      };
      avatar.append(face);
      const info = document.createElement('span');
      const name = document.createElement('strong');
      name.setAttribute('translate', 'no');
      name.textContent = username;
      const state = document.createElement('small');
      state.textContent = friend
        ? friend.status === 'online'
          ? 'Conectado'
          : 'Desconectado'
        : 'Usuario de Battly';
      state.className = friend?.status === 'online' ? 'is-online' : '';
      info.append(name, state);
      row.append(avatar, info);
      row.insertAdjacentHTML('beforeend', worldsIcon('invite'));
      row.onclick = () => {
        void invite(username);
      };
      list.append(row);
    }
    if (!entries.length) {
      const empty = document.createElement('p');
      empty.textContent = query
        ? 'No hay coincidencias. Puedes buscar este nombre en Battly.'
        : 'Todavía no hay amigos. Busca un usuario para invitarlo.';
      list.append(empty);
    }
    refresh.disabled = busy || loading;
    searchButton.disabled = busy || searching;
    search.disabled = busy;
  }
  async function invite(username: string): Promise<void> {
    if (busy) {
      return;
    }
    if (!validRoom()) {
      message.textContent = 'La sala ha cambiado. Cierra esta lista y vuelve a abrirla.';
      return;
    }
    revision++;
    busy = true;
    message.textContent = `Invitando a ${username}…`;
    render();
    try {
      await api.worldsAction({ type: 'invite', username });
      if (!validRoom()) {
        return;
      }
      close();
      notice(`Invitación enviada a ${username}.`);
    } catch (e) {
      message.textContent = error(e);
    } finally {
      if (dialog.isConnected) {
        busy = false;
        render();
      }
    }
  }
  async function load(): Promise<void> {
    const request = ++revision;
    results = null;
    message.textContent = 'Cargando amigos…';
    loading = true;
    refresh.disabled = true;
    try {
      const loaded = await api.friends();
      if (!validRoom()) {
        return;
      }
      friends = loaded;
      if (request === revision) {
        message.textContent = '';
      }
      if (!results && !busy) {
        render();
      }
    } catch (e) {
      if (request === revision) {
        message.textContent = error(e);
      }
    } finally {
      loading = false;
      refresh.disabled = busy;
    }
  }
  search.oninput = () => {
    revision++;
    searching = false;
    results = null;
    message.textContent = '';
    render();
  };
  dialog.querySelector('form')!.onsubmit = (event) => {
    event.preventDefault();
    if (busy || searchButton.disabled || !validRoom()) {
      return;
    }
    const query = search.value.trim();
    if (query.length < 2) {
      message.textContent = 'Escribe al menos dos caracteres.';
      return;
    }
    const request = ++revision;
    searching = true;
    searchButton.disabled = true;
    message.textContent = 'Buscando usuarios…';
    void api
      .searchUsers(query)
      .then((users) => {
        if (request !== revision || !validRoom()) {
          return;
        }
        results = users;
        message.textContent = 'Resultados de Battly';
        render();
      })
      .catch((e) => {
        if (request === revision) {
          message.textContent = error(e);
        }
      })
      .finally(() => {
        if (request === revision) {
          searching = false;
          searchButton.disabled = false;
        }
      });
  };
  refresh.onclick = () => {
    searching = false;
    searchButton.disabled = false;
    void load();
  };
  search.focus();
  void load();
}
