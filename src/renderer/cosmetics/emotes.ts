import type {
  EmoteAudience,
  EmoteCatalog,
  EmoteGroup,
  EmoteItem,
  EmoteState,
} from '../../shared/skins/cosmetics';
import type { CosmeticViewer } from './voxel';
import { cosmeticCopy } from './locales/copy';
import { emoteCopy } from './locales/emotes';
import { emoteArt, emoteName, preparePosters } from './emote-art';
import { button, coin, el, icon, pressed } from './parts';
import './emotes.css';

interface Options {
  locale: string;
  signedIn: boolean;
  dialog: HTMLDialogElement;
  fitting: HTMLElement;
  stage: HTMLElement;
  main: HTMLElement;
  viewer: () => CosmeticViewer | undefined;
  balance: (coins: number) => void;
  wallet: () => void;
  lock: (busy: boolean) => void;
}

const audiences = { solo: 'user', friends: 'user-group', open: 'earth-americas' } as const;
type Mode = 'catalog' | 'moves' | 'groups';

export function emotePanel(options: Options) {
  const { locale, dialog, stage, fitting, main } = options;
  const t = emoteCopy(locale);
  const c = cosmeticCopy(locale);
  const api = window.battly.cosmetics;
  const number = new Intl.NumberFormat(locale);
  const seconds = new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: 'second',
    unitDisplay: 'short',
    maximumFractionDigits: 1,
  });
  const name = (item: EmoteItem) => emoteName(item, t);
  const formatSeconds = (ms: number) => seconds.format(Math.max(0, ms) / 1000);
  const clean = (text: string) =>
    text.trim().toLocaleLowerCase(locale).normalize('NFD').replace(/\p{M}/gu, '');
  let catalog: EmoteCatalog | undefined;
  let state: EmoteState | undefined;
  let selected: EmoteItem | undefined;
  let audience: EmoteAudience = 'solo';
  let mode: Mode = 'catalog';
  let active = false;
  let paused = false;
  let fetching: number | undefined;
  let revision = 0;
  let pollTimer: number | undefined;
  let clockTimer: number | undefined;
  let localOffset = 0;
  let clockSample: { measuredAt: number; roundTrip: number } | undefined;
  let displayedSession = '';
  let previewStart = 0;
  let previewDuration = 1;
  let pauseTime = 0;
  let waiting = false;
  let needsRefresh = false;
  const now = () => performance.now() + localOffset;
  const session = () => (state?.current && state.current.endsAt > now() ? state.current : null);
  const available = () =>
    state?.groups.filter(
      (g) =>
        g.audience !== 'solo' &&
        !g.hosting &&
        g.sessionId !== session()?.sessionId &&
        g.endsAt > now() &&
        lookup(g.id),
    ) ?? [];
  const lookup = (id: string) => catalog?.items.find((i) => i.id === id);
  const isLive = () => active && dialog.open;
  const mainPanel = el('div', 'em-panel');
  const footer = el('div', 'em-footer');
  const live = el('div', 'em-live');
  const switcher = el('div', 'em-switcher');
  const modes = el('div', 'em-modes');
  const count = el('span', 'em-count', '0');
  for (const key of ['catalog', 'moves', 'groups'] as const) {
    const option = button(
      '',
      t[key],
      () => {
        mode = key;
        renderBrowse();
      },
      { catalog: 'grip', moves: 'box-open', groups: 'users' }[key],
    );
    option.dataset.mode = key;
    if (key === 'groups') {
      option.append(count);
    }
    modes.append(option);
  }
  const offer = el('div', 'em-offer');
  offer.append(icon('gift'), el('span', '', t.plus));
  const tools = el('div', 'cos-tools');
  const searchLabel = el('label', 'cos-search');
  const search = el('input', '');
  search.type = 'search';
  search.maxLength = 80;
  search.placeholder = t.search;
  search.setAttribute('aria-label', t.search);
  searchLabel.append(icon('magnifying-glass'), search);
  const sort = el('select', 'cos-sort');
  sort.setAttribute('aria-label', c.sort);
  for (const key of ['featured', 'name', 'low', 'high'] as const) {
    sort.add(new Option(c[key], key));
  }
  const filter = el('select', 'cos-sort em-filter');
  filter.setAttribute('aria-label', t.catalog);
  filter.add(new Option(c.all, 'all'));
  filter.add(new Option(c.free, 'free'));
  filter.add(new Option(c.owned, 'owned'));
  filter.add(new Option(t.gift, 'plus'));
  filter.addEventListener('change', renderCards);
  tools.append(searchLabel, filter, sort);
  search.addEventListener('input', renderCards);
  sort.addEventListener('change', renderCards);
  const groupTools = el('div', 'cos-tools em-group-tools');
  const hostLabel = el('label', 'cos-search');
  const hostSearch = el('input', '');
  hostSearch.type = 'search';
  hostSearch.maxLength = 80;
  hostSearch.placeholder = t.host + ' / ' + t.title;
  hostSearch.setAttribute('aria-label', hostSearch.placeholder);
  hostLabel.append(icon('magnifying-glass'), hostSearch);
  const scope = el('select', 'cos-sort');
  scope.setAttribute('aria-label', t.audience);
  scope.add(new Option(c.all, 'all'));
  scope.add(new Option(t.friends, 'friends'));
  scope.add(new Option(t.open, 'open'));
  groupTools.append(hostLabel, scope);
  hostSearch.addEventListener('input', renderGroups);
  scope.addEventListener('change', renderGroups);
  const cards = el('div', 'em-cards');
  const list = el('div', 'em-list');
  const note = el('div', 'em-note');
  note.setAttribute('role', 'status');
  note.hidden = true;
  const connection = el('span', 'em-connection');
  connection.hidden = true;
  connection.title = t.offline;
  connection.append(icon('triangle-exclamation'), t.offline);
  switcher.append(modes, connection);
  mainPanel.append(switcher, note, live, offer, tools, groupTools, cards, list);
  const confirm = el('dialog', 'cos-shop cos-confirm em-confirm');
  confirm.translate = false;
  const replay = button(
    'cos-square em-replay',
    t.replay,
    () => playPreview(),
    'rotate-right',
    true,
  );
  const pause = button('cos-square em-pause', t.pause, togglePause, 'pause', true);
  const playback = el('div', 'em-playback');
  playback.append(pause, replay);
  const timeline = el('div', 'em-timeline');
  const progress = el('div', '');
  timeline.append(progress);
  const tag = el('div', 'em-tag');
  stage.append(playback, timeline, tag);
  main.append(mainPanel);
  fitting.append(footer);
  dialog.append(confirm);
  const surfaces = [mainPanel, footer, playback, timeline, tag];
  for (const node of surfaces) {
    node.hidden = true;
  }

  function announce(message = '', retry = false) {
    note.replaceChildren(el('span', '', message));
    note.hidden = !message;
    note.classList.toggle('is-error', retry);
    if (retry) {
      note.append(button('', c.retry, () => void load(), 'arrows-rotate'));
    }
  }
  function explain(error: unknown, mutating = false) {
    const message = error instanceof Error ? error.message : String(error);
    const errors: Record<string, string> = {
      ACCOUNT_CHANGED: c.changed,
      ACCOUNT_REQUIRED: c.account,
      PRICE_CHANGED: c.price,
      INSUFFICIENT_COINS: c.lowFunds,
      GROUP_CLOSED: t.closed,
      FRIENDS_ONLY: t.friendsOnly,
      PRIVACY: t.privacy,
      NOT_OWNED: t.notOwned,
      RATE_LIMIT: c.rate,
    };
    const code = Object.keys(errors).find((k) => message.includes(k));
    needsRefresh =
      !code || !['GROUP_CLOSED', 'FRIENDS_ONLY', 'PRIVACY', 'RATE_LIMIT'].includes(code);
    announce(
      code ? errors[code] : mutating ? c.uncertain : t.unavailable,
      needsRefresh || !catalog,
    );
  }
  function playPreview() {
    const group = session();
    const synced = group?.id === selected?.id && group;
    const elapsed = synced ? Math.max(0, now() - synced.startedAt) : 0;
    previewDuration = synced ? synced.durationMs : (selected?.durationMs ?? 1);
    previewStart = performance.now() - elapsed;
    paused = false;
    options.viewer()?.setEmote(selected?.id ?? null, previewDuration, elapsed);
    updateControls();
  }
  function togglePause() {
    if (!selected) {
      return;
    }
    const time = performance.now();
    if (!paused) {
      pauseTime = time;
    } else if (session()?.id === selected.id) {
      playPreview();
      return;
    } else {
      previewStart += time - pauseTime;
    }
    paused = !paused;
    options.viewer()?.setEmotePaused(paused);
    updateControls();
  }
  function updateControls() {
    pause.title = paused ? t.resume : t.pause;
    pause.setAttribute('aria-label', pause.title);
    pause.replaceChildren(icon(paused ? 'play' : 'pause'));
    const synced = !!selected && selected.id === session()?.id;
    tag.textContent = synced ? t.inGame : t.preview;
    tag.classList.toggle('is-live', synced);
    tag.hidden = !active || !selected || !options.viewer();
    timeline.hidden = tag.hidden;
    playback.hidden = tag.hidden || synced;
  }
  function choose(item: EmoteItem) {
    selected = item;
    if (!needsRefresh) {
      announce();
    }
    playPreview();
    markSelection();
    renderActions();
  }
  function markSelection() {
    for (const node of mainPanel.querySelectorAll<HTMLButtonElement>('[data-move]')) {
      pressed(node, node.dataset.move === selected?.id);
    }
  }
  function renderCards() {
    const query = clean(search.value);
    const items = (catalog?.items ?? []).filter(
      (i) =>
        (mode === 'moves'
          ? i.owned
          : filter.value === 'all' ||
            (filter.value === 'free' && !i.price) ||
            (filter.value === 'owned' && i.owned) ||
            (filter.value === 'plus' && i.plusGift)) && clean(name(i) + ' ' + i.id).includes(query),
    );
    if (sort.value === 'name') {
      items.sort((a, b) => name(a).localeCompare(name(b), locale));
    }
    if (sort.value === 'low' || sort.value === 'high') {
      items.sort((a, b) => (a.price - b.price) * (sort.value === 'low' ? 1 : -1));
    }
    const nodes = document.createDocumentFragment();
    for (const item of items) {
      const card = button('em-card', name(item), () => choose(item));
      card.dataset.move = item.id;
      card.title = name(item);
      const art = emoteArt(item);
      art.append(el('span', 'em-duration', formatSeconds(item.durationMs)));
      if (item.plusGift) {
        const badge = el('span', 'em-gift', t.gift);
        badge.prepend(icon('gift'));
        art.append(badge);
      }
      card.prepend(art);
      const status = el('span', 'em-price');
      if (item.owned) {
        status.append(icon('check'), item.price === 0 ? c.free : c.owned);
      } else {
        status.append(coin(number.format(item.price)));
      }
      card.append(status);
      nodes.append(card);
    }
    if (!items.length) {
      const empty = el('div', 'cos-empty');
      empty.append(
        icon('magnifying-glass'),
        el('span', '', c.noMatches),
        button('', c.clear, () => {
          search.value = '';
          filter.value = 'all';
          mode = 'catalog';
          renderBrowse();
        }),
      );
      nodes.append(empty);
    }
    cards.replaceChildren(nodes);
    cards.scrollTop = 0;
    markSelection();
  }
  function renderBrowse() {
    for (const node of modes.querySelectorAll('button')) {
      pressed(node, node.dataset.mode === mode);
    }
    const ready = !!catalog;
    tools.hidden = cards.hidden = mode === 'groups' || !ready;
    offer.hidden = mode === 'groups' || !ready;
    groupTools.hidden = list.hidden = mode !== 'groups' || !ready;
    filter.hidden = mode === 'moves';
    modes.inert = !ready;
    if (!ready) {
      cards.replaceChildren();
      list.replaceChildren();
      return;
    }
    if (mode === 'moves' && !selected?.owned) {
      const firstOwned = catalog?.items.find((i) => i.owned);
      if (firstOwned) {
        choose(firstOwned);
      }
    }
    if (mode !== 'groups') {
      renderCards();
    }
    renderGroups();
  }

  function timer(group: EmoteGroup) {
    const value = el('span', 'em-time');
    value.title = t.remaining;
    value.dataset.session = group.sessionId;
    value.dataset.until = String(group.endsAt);
    value.append(icon('clock'), el('span', ''));
    return value;
  }
  function facts(group: EmoteGroup) {
    const row = el('div', 'em-facts');
    const host = el('span', '');
    host.title = t.host;
    host.append(icon('crown'), el('bdi', '', group.host));
    const total = el('span', 'em-total');
    total.title = t.people;
    total.append(icon('users'), el('span', '', number.format(group.participants)));
    const audience = el('span', '');
    audience.append(icon(audiences[group.audience]), t[group.audience]);
    row.append(host, audience, total);
    return row;
  }
  function refreshTimes() {
    const stamp = now();
    for (const node of dialog.querySelectorAll<HTMLElement>('.em-time[data-until]')) {
      const left = Math.max(0, Math.ceil((Number(node.dataset.until) - stamp) / 1000));
      const text = seconds.format(left);
      if (node.lastElementChild!.textContent !== text) {
        node.lastElementChild!.textContent = text;
      }
    }
  }
  function renderGroups() {
    const current = session();
    const groups = available();
    const liveId = current?.sessionId ?? '';
    count.textContent = number.format(groups.length);
    // Keep controls mounted on routine polls so a click or keyboard focus survives a refresh.
    if (liveId !== displayedSession) {
      displayedSession = liveId;
      live.replaceChildren();
      if (current) {
        const item = lookup(current.id);
        const info = el('div', 'em-room-info');
        info.append(el('strong', '', t.inGame + ' · ' + (item ? name(item) : current.id)));
        if (current.audience !== 'solo') {
          info.append(facts(current));
        }
        const leave = button(
          'em-leave',
          current.audience === 'solo' ? t.stop : t.leave,
          () => {
            const latest = session();
            if (latest?.sessionId === current.sessionId) {
              confirmLeave(latest);
            }
          },
          'right-from-bracket',
        );
        live.append(info, timer(current), leave);
      }
      if (selected && current?.id === selected.id) {
        playPreview();
      }
      updateControls();
      renderActions();
    } else if (
      current &&
      !paused &&
      selected?.id === current.id &&
      (Math.abs(current.startedAt - localOffset - previewStart) > 80 ||
        current.durationMs !== previewDuration)
    ) {
      // Re-align after e.g. a delayed join acknowledgement, without restarting on each poll.
      playPreview();
    }
    live.hidden = !current;
    const total = live.querySelector('.em-total span');
    if (current && total) {
      total.textContent = number.format(current.participants);
    }
    if (mode === 'groups') {
      const rows = new Map(
        [...list.querySelectorAll<HTMLElement>('.em-room')].map((row) => [row.dataset.room, row]),
      );
      const query = clean(hostSearch.value);
      const matches = groups.filter(
        (g) =>
          (scope.value === 'all' || scope.value === g.audience) &&
          (!query || clean(g.host + ' ' + name(lookup(g.id)!)).includes(query)),
      );
      const emptyMode = matches.length ? '' : groups.length ? 'filtered' : 'none';
      const previousEmpty = list.querySelector<HTMLElement>('.cos-empty');
      if (previousEmpty && previousEmpty.dataset.reason !== emptyMode) {
        previousEmpty.remove();
      }
      for (const group of matches) {
        const item = lookup(group.id)!;
        const row = rows.get(group.sessionId) ?? el('div', 'em-room');
        if (!row.dataset.room) {
          row.dataset.room = group.sessionId;
          const chooseBtn = button('em-look', name(item), () => choose(lookup(group.id) ?? item));
          chooseBtn.dataset.move = item.id;
          chooseBtn.prepend(emoteArt(item));
          const info = el('div', 'em-room-info');
          info.append(el('strong', '', name(item)), facts(group));
          const join = button(
            'em-join cos-primary',
            t.join,
            () => {
              const latest = available().find((g) => g.sessionId === group.sessionId);
              if (latest) {
                confirmJoin(latest, lookup(latest.id)!);
              }
            },
            'user-plus',
          );
          row.append(chooseBtn, info, timer(group), join);
          list.append(row);
        }
        row.querySelector('.em-total span')!.textContent = number.format(group.participants);
        const join = row.querySelector<HTMLButtonElement>('.em-join')!;
        join.disabled = !!current || needsRefresh;
        join.title = current ? t.active : t.join;
        rows.delete(group.sessionId);
      }
      for (const row of rows.values()) {
        row.remove();
      }
      if (emptyMode && !list.querySelector('.cos-empty')) {
        const empty = el('div', 'cos-empty');
        empty.dataset.reason = emptyMode;
        if (emptyMode === 'filtered') {
          empty.append(
            icon('magnifying-glass'),
            el('span', '', c.noMatches),
            button('', c.clear, () => {
              scope.value = 'all';
              hostSearch.value = '';
              renderGroups();
            }),
          );
        } else {
          empty.append(
            icon('users'),
            el('strong', '', t.empty),
            el('span', '', t.start),
            button(
              '',
              t.moves,
              () => {
                mode = 'moves';
                search.value = '';
                renderBrowse();
              },
              'box-open',
            ),
          );
        }
        list.append(empty);
      }
      markSelection();
    }
    const expires = new Map(groups.map((group) => [group.sessionId, group.endsAt]));
    if (current) {
      expires.set(current.sessionId, current.endsAt);
    }
    for (const timer of dialog.querySelectorAll<HTMLElement>('.em-time[data-session]')) {
      const until = expires.get(timer.dataset.session!);
      if (until !== undefined) {
        timer.dataset.until = String(until);
      }
    }
    if (confirm.open && confirm.dataset.session) {
      const valid =
        confirm.dataset.intent === 'join'
          ? !current && groups.some((g) => g.sessionId === confirm.dataset.session)
          : liveId === confirm.dataset.session;
      if (!valid) {
        confirm.close();
        announce(t.closed);
      }
    }
    refreshTimes();
  }

  function renderActions() {
    footer.replaceChildren();
    const item = selected;
    if (!item || !catalog) {
      return;
    }
    const summary = el('div', 'em-selection');
    summary.append(el('strong', '', name(item)), el('span', '', formatSeconds(item.durationMs)));
    footer.append(summary);
    if (needsRefresh) {
      footer.append(button('cos-primary', c.refresh, () => void load(), 'arrows-rotate'));
      return;
    }
    if (!item.owned) {
      if (session()?.id === item.id) {
        footer.append(el('span', 'em-hint', t.temporary));
      }
      const missing = item.price - catalog.coins;
      const buy = button(
        'cos-primary',
        missing > 0 ? c.getCoins : c.buy,
        () => {
          if (missing > 0) {
            options.wallet();
          } else {
            confirmPurchase(item);
          }
        },
        missing > 0 ? 'plus' : 'bag-shopping',
      );
      if (missing > 0) {
        footer.append(
          el('span', 'cos-shortfall', c.missing.replace('{n}', number.format(missing))),
        );
      } else {
        buy.append(coin(number.format(item.price)));
      }
      footer.append(buy);
      return;
    }
    const selector = el('div', 'em-audience');
    selector.setAttribute('role', 'group');
    selector.setAttribute('aria-label', t.audience);
    const explanation = el('span', 'em-hint');
    const action = button('cos-primary', '', () => {
      if (session() || !owned(item)) {
        return;
      }
      void run(() => api.playEmote(item.id, audience), 'play');
    });
    action.disabled = !!session();
    function reflect() {
      for (const node of selector.querySelectorAll('button')) {
        pressed(node, node.dataset.audience === audience);
      }
      explanation.textContent = session()
        ? t.active
        : t[audience === 'solo' ? 'soloHint' : audience === 'friends' ? 'friendsHint' : 'openHint'];
      action.replaceChildren(
        icon(audience === 'solo' ? 'play' : 'users'),
        audience === 'solo' ? t.play : t.create,
      );
    }
    for (const value of Object.keys(audiences) as EmoteAudience[]) {
      const option = button(
        '',
        t[value],
        () => {
          audience = value;
          reflect();
        },
        audiences[value],
      );
      option.dataset.audience = value;
      selector.append(option);
    }
    reflect();
    footer.append(selector, explanation, action);
  }

  function owned(item: EmoteItem) {
    return !!lookup(item.id)?.owned;
  }

  function ask(
    intent: 'purchase' | 'join' | 'leave',
    heading: string,
    body: HTMLElement[],
    ok: string,
    accept: () => void,
    sessionId = '',
    price?: number,
  ) {
    if (waiting || confirm.open || !isLive()) {
      return;
    }
    const cancel = button('', c.cancel, () => confirm.close());
    const proceed = button('cos-primary', ok, () => {
      if (!confirm.open || waiting || !isLive()) {
        return;
      }
      confirm.close();
      accept();
    });
    if (price !== undefined) {
      proceed.append(coin(number.format(price)));
    }
    const actions = el('div', 'cos-actions');
    actions.append(cancel, proceed);
    confirm.dataset.intent = intent;
    confirm.dataset.session = sessionId;
    confirm.setAttribute('aria-label', heading);
    confirm.replaceChildren(el('strong', '', heading), ...body, actions);
    confirm.showModal();
    cancel.focus();
  }

  function confirmPurchase(item: EmoteItem) {
    if (!catalog || owned(item) || needsRefresh) {
      return;
    }
    const line = (label: string, value: number) => {
      const row = el('div', 'cos-line');
      row.append(el('span', '', label), coin(number.format(value)));
      return row;
    };
    ask(
      'purchase',
      c.confirm,
      [
        emoteArt(item),
        el('b', '', name(item)),
        line(c.balance, catalog.coins),
        line(c.remaining, catalog.coins - item.price),
      ],
      c.buy,
      () => void run(() => api.purchaseEmote(item.id, item.price), 'purchase'),
      '',
      item.price,
    );
  }
  function confirmJoin(group: EmoteGroup, item: EmoteItem) {
    if (session() || needsRefresh || group.endsAt <= now()) {
      return;
    }
    choose(item);
    const body = [
      emoteArt(item),
      el('b', '', name(item)),
      timer(group),
      el('span', '', t.joinHint),
    ];
    if (!owned(item)) {
      body.push(el('span', 'em-temporary', t.temporary));
    }
    ask(
      'join',
      t.joinTitle.replace('{host}', () => group.host),
      body,
      t.join,
      () => {
        if (session() || !available().some((g) => g.sessionId === group.sessionId)) {
          announce(t.closed);
          return;
        }
        void run(() => api.joinEmote(group.sessionId), 'join');
      },
      group.sessionId,
    );
    refreshTimes();
  }
  function confirmLeave(group: EmoteGroup) {
    if (session()?.sessionId !== group.sessionId) {
      return;
    }
    const solo = group.audience === 'solo';
    ask(
      'leave',
      solo ? t.stopTitle : t.leaveTitle,
      [el('span', '', t.leaveHint), timer(group)],
      solo ? t.stop : t.leave,
      () => {
        if (session()?.sessionId !== group.sessionId) {
          return;
        }
        void run(() => api.leaveEmote(), 'leave');
      },
      group.sessionId,
    );
    refreshTimes();
  }

  function applyState(value: EmoteState, start: number) {
    const end = performance.now();
    const roundTrip = end - start;
    const offset = value.serverTime - (start + end) / 2;
    // Keep a recent low-latency sample. A slow join response can otherwise shift
    // the whole animation by half its latency until the next group refresh.
    if (
      !clockSample ||
      end - clockSample.measuredAt > 20000 ||
      roundTrip <= clockSample.roundTrip ||
      Math.abs(localOffset - offset) > Math.max(1000, roundTrip)
    ) {
      localOffset = offset;
      clockSample = { measuredAt: end, roundTrip };
    }
    state = value;
    connection.hidden = true;
  }
  function applyCatalog(value: EmoteCatalog) {
    catalog = value;
    options.balance(value.coins);
    try {
      preparePosters(value.items);
    } catch {
      /* The catalog still works with its icon fallback. */
    }
    selected = lookup(selected?.id ?? session()?.id ?? '') ?? catalog.items[0];
    renderBrowse();
    playPreview();
  }
  async function run(
    operation: () => Promise<EmoteState | EmoteCatalog>,
    intent: 'play' | 'purchase' | 'join' | 'leave' | 'load',
  ) {
    if (waiting || !isLive()) {
      return;
    }
    const token = ++revision;
    const start = performance.now();
    waiting = true;
    options.lock(true);
    announce(catalog ? '' : c.loading);
    try {
      const value = await operation();
      if (token !== revision || !isLive()) {
        return;
      }
      applyState(value, start);
      if ('items' in value) {
        needsRefresh = false;
        applyCatalog(value);
      } else {
        renderGroups();
      }
      announce(intent === 'purchase' ? t.bought : '');
    } catch (error) {
      if (token !== revision || !isLive()) {
        return;
      }
      explain(error, intent !== 'load');
      if (String(error).includes('GROUP_CLOSED') && state) {
        state = {
          ...state,
          current: state.current?.sessionId === confirm.dataset.session ? null : state.current,
          groups: state.groups.filter((g) => g.sessionId !== confirm.dataset.session),
        };
      }
      renderGroups();
    } finally {
      if (token === revision) {
        waiting = false;
        options.lock(false);
        renderActions();
      }
    }
  }
  function load() {
    if (!options.signedIn) {
      announce(c.account);
      return;
    }
    if (!confirm.open) {
      void run(() => api.emotes(), 'load');
    }
  }
  async function poll() {
    if (!isLive() || document.hidden || !catalog || waiting || fetching === revision) {
      return;
    }
    const token = revision;
    fetching = token;
    const start = performance.now();
    try {
      const value = await api.emoteGroups();
      if (token !== revision || !isLive()) {
        return;
      }
      applyState(value, start);
      renderGroups();
    } catch (error) {
      if (token !== revision || !isLive()) {
        return;
      }
      connection.hidden = false;
      if (String(error).includes('ACCOUNT_')) {
        explain(error);
        renderActions();
      }
    } finally {
      if (fetching === token) {
        fetching = undefined;
      }
    }
  }
  function tick() {
    if (document.hidden || !isLive()) {
      return;
    }
    if (
      (session()?.sessionId ?? '') !== displayedSession ||
      count.textContent !== number.format(available().length)
    ) {
      renderGroups();
    } else {
      refreshTimes();
    }
    if (selected && !paused) {
      const progressValue =
        ((performance.now() - previewStart) % previewDuration) / previewDuration;
      progress.style.transform = 'scaleX(' + progressValue + ')';
    }
  }
  const onVisibilityChange = () => void poll();
  function open() {
    if (active) {
      return;
    }
    active = true;
    mainPanel.hidden = footer.hidden = false;
    live.hidden = connection.hidden = true;
    renderBrowse();
    load();
    pollTimer = window.setInterval(() => void poll(), 4000);
    clockTimer = window.setInterval(tick, 100);
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  function close() {
    if (!active) {
      return;
    }
    active = false;
    revision++;
    waiting = false;
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.clearInterval(pollTimer);
    window.clearInterval(clockTimer);
    if (confirm.open) {
      confirm.close();
    }
    for (const node of surfaces) {
      node.hidden = true;
    }
    options.viewer()?.setEmote(null);
    state = catalog = undefined;
    clockSample = undefined;
    displayedSession = '';
    count.textContent = '0';
    live.replaceChildren();
    footer.replaceChildren();
    announce();
  }
  return { open, close, refresh: load };
}
