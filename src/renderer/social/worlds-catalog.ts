import { setUserText } from '../i18n/ui-translator';
import { setUiText } from '../i18n/dialog-text';
import { parseWorldsVersion } from '../../shared/social/worlds-version';
import { formatPlayVersion } from '../../shared/minecraft/play-version-presentation';
import type { BattlyDesktopApi } from '../../shared/desktop-api';
import type { WorldsPublicRoom, WorldsSnapshot } from '../../shared/social/battly-worlds-contract';
export function mountWorldsCatalog(
  catalog: HTMLElement,
  api: Pick<BattlyDesktopApi, 'getWorldsPublicRooms' | 'worldsAction'> & {
    faceImageUrl?: (username: string) => string | Promise<string>;
  },
  joinRoom?: (code: string) => Promise<void>,
  canLoad: () => boolean = () => true,
  onPage?: (rooms: readonly WorldsPublicRoom[], page: number) => void,
) {
  let snapshot: WorldsSnapshot | undefined,
    page = 1,
    loading = false,
    catalogVersion = 0;
  const active = () => !!snapshot && !['idle', 'error'].includes(snapshot.state);
  const error = (value: unknown) =>
    value instanceof Error
      ? value.message
          .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
          .slice(0, 240)
      : 'No se pudieron cargar las salas';
  catalog.innerHTML = /* HTML */ `<div class="bw-section-title">
      <h2>Salas públicas</h2>
      <button
        class="bw-secondary"
        data-refresh
      >
        Actualizar
      </button>
    </div>
    <p class="bw-hint">
      Descubre mundos de la comunidad. Usa la misma versión y mods que el anfitrión.
    </p>
    <div class="bw-public-list"></div>
    <div class="bw-pagination">
      <button
        class="bw-secondary"
        data-prev
        disabled
      >
        Anterior</button
      ><span data-page>Página 1</span
      ><button
        class="bw-secondary"
        data-next
        disabled
      >
        Siguiente
      </button>
    </div>
    <p
      role="status"
      data-public-message
    ></p>`;
  async function loadRooms(background = false, requestedPage = page): Promise<void> {
    if (loading) {
      return;
    }
    if (!canLoad()) {
      if (!background) {
        catalog.querySelector('[data-public-message]')!.textContent =
          'Inicia sesión con una cuenta de Battly';
      }
      return;
    }
    loading = true;
    catalog.setAttribute('aria-busy', 'true');
    const request = ++catalogVersion;
    const status = catalog.querySelector('[data-public-message]')!;
    if (!background) {
      status.textContent = 'Buscando salas…';
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const rooms = await Promise.race([
        api.getWorldsPublicRooms(requestedPage),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('No se pudieron cargar las salas')), 20000);
        }),
      ]);
      if (request !== catalogVersion) {
        return;
      }
      page = requestedPage;
      const list = catalog.querySelector('.bw-public-list')!;
      list.replaceChildren();
      for (const room of rooms) {
        const card = document.createElement('article');
        card.className = 'bw-public-room';
        const title = document.createElement('strong');
        const face = document.createElement('img');
        face.className = 'bw-host-face';
        face.alt = '';
        face.loading = 'lazy';
        face.decoding = 'async';
        const fallback = document.createElement('span');
        fallback.className = 'bw-host-face-fallback';
        fallback.textContent = room.hostUsername.slice(0, 2).toUpperCase();
        face.onerror = () => {
          face.remove();
          title.prepend(fallback);
        };
        try {
          if (!api.faceImageUrl) {
            throw new Error('Avatar unavailable');
          }
          void Promise.resolve(api.faceImageUrl(room.hostUsername))
            .then((url) => {
              face.src = url;
            })
            .catch(() => {
              face.onerror?.(new Event('error'));
            });
        } catch {
          face.hidden = true;
          title.append(fallback);
        }
        title.append(face);
        const name = document.createElement('span');
        setUserText(name, room.title, `Mundo de ${room.hostUsername}`);
        title.append(name);
        const detail = document.createElement('small');
        detail.textContent = room.hostUsername;
        const version = document.createElement('span');
        version.className = 'bw-room-version';
        version.textContent =
          formatPlayVersion(parseWorldsVersion(room.version)?.label || room.version) || 'Minecraft';
        if (document.body.dataset.studio) {
          version.dataset.hudTip = 'clipped';
        } else {
          version.title = version.textContent;
        }
        const players = document.createElement('span');
        players.className = 'bw-room-players';
        setUiText(players, `${room.playerCount} en la sala`);
        const join = document.createElement('button');
        join.className = 'bw-primary';
        join.textContent = 'Unirme';
        join.disabled = active();
        join.onclick = () => {
          join.disabled = true;
          if (joinRoom) {
            status.textContent = '';
            void joinRoom(room.code)
              .catch((e) => {
                status.textContent = error(e);
              })
              .finally(() => {
                join.disabled = active();
              });
            return;
          }
          void api
            .worldsAction({ type: 'join', code: room.code })
            .then((next) => {
              update(next);
              status.textContent = next.message || 'Conectando con el mundo…';
            })
            .catch((e) => {
              status.textContent = error(e);
            })
            .finally(() => {
              join.disabled = active();
            });
        };
        const identity = document.createElement('div');
        identity.className = 'bw-room-identity';
        identity.append(title, detail);
        card.append(identity, version, players, join);
        list.append(card);
      }
      status.textContent = rooms.length ? '' : 'No hay salas públicas disponibles en esta página.';
      catalog.querySelector<HTMLButtonElement>('[data-next]')!.disabled = rooms.length < 24;
      catalog.querySelector<HTMLButtonElement>('[data-prev]')!.disabled = page <= 1;
      catalog.querySelector('[data-page]')!.textContent = `Página ${page}`;
      onPage?.(rooms, page);
    } catch (e) {
      if (request === catalogVersion) {
        status.textContent = error(e);
      }
    } finally {
      clearTimeout(timeout);
      if (request === catalogVersion) {
        loading = false;
        catalog.removeAttribute('aria-busy');
      }
    }
  }
  catalog.querySelector<HTMLButtonElement>('[data-refresh]')!.onclick = () => {
    void loadRooms();
  };
  catalog.querySelector<HTMLButtonElement>('[data-prev]')!.onclick = () => {
    void loadRooms(false, Math.max(1, page - 1));
  };
  catalog.querySelector<HTMLButtonElement>('[data-next]')!.onclick = () => {
    void loadRooms(false, page + 1);
  };
  function reset(): void {
    catalogVersion++;
    snapshot = undefined;
    loading = false;
    catalog.removeAttribute('aria-busy');
    page = 1;
    catalog.querySelector('.bw-public-list')!.replaceChildren();
    catalog.querySelector('[data-public-message]')!.textContent = '';
    catalog.querySelector('[data-page]')!.textContent = 'Página 1';
    catalog.querySelector<HTMLButtonElement>('[data-prev]')!.disabled = true;
    catalog.querySelector<HTMLButtonElement>('[data-next]')!.disabled = true;
    onPage?.([], 1);
  }
  function update(next: WorldsSnapshot): void {
    if (snapshot && snapshot.username !== next.username) {
      const retry = loading;
      reset();
      if (retry) {
        queueMicrotask(() => {
          void loadRooms();
        });
      }
    }
    snapshot = next;
    catalog.querySelectorAll<HTMLButtonElement>('.bw-public-room button').forEach((button) => {
      button.disabled = active();
    });
  }
  let refresh: number | undefined;
  if (typeof window !== 'undefined') {
    refresh = window.setInterval(() => {
      if (!catalog.isConnected) {
        window.clearInterval(refresh);
        return;
      }
      if (!document.hidden && catalog.getClientRects().length > 0) {
        void loadRooms(true);
      }
    }, 60_000);
  }
  return {
    update,
    loadRooms,
    reset,
    dispose() {
      if (refresh !== undefined) {
        window.clearInterval(refresh);
      }
      catalogVersion++;
    },
  };
}
