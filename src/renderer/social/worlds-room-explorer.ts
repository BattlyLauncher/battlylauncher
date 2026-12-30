import { parseWorldsVersion } from '../../shared/social/worlds-version';
import type { WorldsPublicRoom } from '../../shared/social/battly-worlds-contract';
import { worldsIcon } from './worlds-icons';
import minecraft from '../legacy/assets/images/icons/minecraft.png?url';
import forge from '../legacy/assets/images/icons/forge.png?url';
import fabric from '../legacy/assets/images/icons/fabric.png?url';
import quilt from '../legacy/assets/images/icons/quilt.png?url';
import neoforge from '../legacy/assets/images/icons/neoforge.png?url';

const icons = new Map(
  Object.entries({ vanilla: minecraft, fabric, legacyfabric: fabric, forge, quilt, neoforge }),
);
const normalize = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const glyph = (
  d: string,
) => `<svg class="worlds-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
  stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const arrow = glyph('<path d="m6 9 6 6 6-6"/>');

interface Listing {
  room: WorldsPublicRoom;
  card: HTMLElement;
  search: string;
  version?: string;
}

// Keep the service's pagination and join buttons. Search and sort only the loaded page.
export function mountRoomExplorer(catalog: HTMLElement) {
  const toolbar = document.createElement('div');
  toolbar.className = 'sky-toolbar';
  toolbar.innerHTML = /* HTML */ `
    <label class="sky-search">
      ${glyph('<circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/>')}
      <input
        type="search"
        data-room-filter
        aria-label="Buscar"
        placeholder="Buscar por nombre o autor"
        autocomplete="off"
      />
    </label>
    <label class="sky-dropdown">
      <select
        aria-label="Versión de Minecraft"
        data-room-version-filter
      >
        <option value="">Todas las versiones</option>
      </select>
      ${arrow}
    </label>
    <label class="sky-dropdown">
      ${glyph('<path d="M4 5h11M4 11h7M4 17h3M17 10v10m-4-4 4 4 4-4"/>')}
      <select
        aria-label="Ordenar por"
        data-room-sort
      >
        <option value="default">Relevancia</option>
        <option value="players">Jugadores</option>
        <option value="name">Nombre</option>
      </select>
      ${arrow}
    </label>
  `;
  const search = toolbar.querySelector<HTMLInputElement>('[data-room-filter]')!;
  const version = toolbar.querySelector<HTMLSelectElement>('[data-room-version-filter]')!;
  const sort = toolbar.querySelector<HTMLSelectElement>('[data-room-sort]')!;
  const noMatches = document.createElement('div');
  noMatches.className = 'sky-no-matches';
  noMatches.hidden = true;
  noMatches.innerHTML = `<p role="status">No hay resultados</p><button class="bw-secondary">Limpiar filtros</button>`;
  let cards: Listing[] = [];
  let currentPage = 1;
  function apply(resetScroll = true) {
    const list = catalog.querySelector<HTMLElement>('.bw-public-list')!;
    const query = normalize(search.value.trim());
    const sorted = [...cards];
    if (sort.value === 'players') {
      sorted.sort((a, b) => b.room.playerCount - a.room.playerCount);
    }
    if (sort.value === 'name') {
      sorted.sort((a, b) =>
        a.room.title.localeCompare(b.room.title, undefined, { numeric: true, sensitivity: 'base' }),
      );
    }
    let found = 0;
    for (const entry of sorted) {
      entry.card.hidden =
        !entry.search.includes(query) || (!!version.value && entry.version !== version.value);
      if (!entry.card.hidden) {
        found++;
      }
    }
    const existing = list.querySelectorAll('.bw-public-room');
    if (sorted.some(({ card }, i) => existing[i] !== card)) {
      for (const { card } of sorted) {
        list.append(card);
      }
    }
    list.hidden = found === 0;
    noMatches.hidden = found > 0 || cards.length === 0;
    if (resetScroll) {
      list.scrollTop = 0;
    }
  }
  search.oninput = () => apply();
  sort.onchange = () => apply();
  version.onchange = () => apply();
  noMatches.querySelector('button')!.onclick = () => {
    search.value = '';
    version.value = '';
    apply();
    search.focus();
  };
  function mount() {
    const title = catalog.querySelector<HTMLElement>('.bw-section-title')!;
    const refresh = title.querySelector<HTMLButtonElement>('[data-refresh]')!;
    refresh.setAttribute('aria-label', 'Actualizar');
    refresh.title = 'Actualizar';
    refresh.innerHTML = worldsIcon('refresh');
    toolbar.append(refresh);
    title.replaceWith(toolbar);
    catalog.querySelector('.bw-hint')?.remove();
    const list = catalog.querySelector<HTMLElement>('.bw-public-list')!;
    list.setAttribute('aria-label', 'Salas públicas');
    list.after(noMatches);
    const pager = catalog.querySelector<HTMLElement>('.bw-pagination')!;
    pager.hidden = true;
    const message = catalog.querySelector<HTMLElement>('[data-public-message]')!;
    toolbar.after(message);
  }
  function page(rooms: readonly WorldsPublicRoom[], page: number) {
    const rows = catalog.querySelectorAll<HTMLElement>('.bw-public-room');
    const versions = new Set<string>();
    cards = rooms.map((room, i) => {
      const card = rows[i];
      const name = card.querySelector<HTMLElement>(
        '.bw-room-identity strong span:not(.bw-host-face-fallback)',
      )!;
      name.title = name.textContent ?? '';
      const build = parseWorldsVersion(room.version);
      const label = card.querySelector<HTMLElement>('.bw-room-version')!;
      label.setAttribute('translate', 'no');
      card.querySelector('small')!.setAttribute('translate', 'no');
      const displayVersion = build?.version;
      if (displayVersion) {
        versions.add(displayVersion);
      }
      const icon = new Image();
      icon.alt = '';
      icon.src = icons.get(build?.loader ?? '') ?? minecraft;
      const text = document.createElement('span');
      text.textContent = label.textContent;
      label.replaceChildren(icon, text);
      const players = card.querySelector<HTMLElement>('.bw-room-players')!;
      players.insertAdjacentHTML(
        'afterbegin',
        glyph(
          '<circle cx="9" cy="8" r="3.5"/><path d="M2 20v-1a6 6 0 0 1 6-5h2a6 6 0 0 1 6 5v1M16 5a3 3 0 0 1 0 6m2 3a5 5 0 0 1 4 5v1"/>',
        ),
      );
      card.querySelector('button')!.insertAdjacentHTML('afterbegin', worldsIcon('play'));
      return {
        room,
        card,
        version: displayVersion,
        search: normalize([room.title, room.hostUsername, room.version, build?.label].join(' ')),
      };
    });
    const selection = version.value;
    if (selection) {
      versions.add(selection);
    }
    version.replaceChildren(
      version.options[0],
      ...Array.from(versions)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        .map((v) => new Option(v, v)),
    );
    version.value = selection;
    catalog.querySelector<HTMLElement>('.bw-pagination')!.hidden = page === 1 && rooms.length < 24;
    apply(page !== currentPage);
    currentPage = page;
  }
  return { mount, page };
}
