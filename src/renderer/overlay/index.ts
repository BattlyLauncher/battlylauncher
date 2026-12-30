import { phrase } from './ui';
import { closeWorldsModal } from './worlds-modal';
import type { WorldsOverlayApi } from '../../shared/social/worlds-overlay-api';
import { formatWorldsShortcut } from '../../shared/social/worlds-shortcuts';
import type { WorldsEvent, WorldsSnapshot } from '../../shared/social/battly-worlds-contract';
import {
  overlayTint,
  playControls,
  playPanels,
  type PlayPanel,
  type StudioInfo,
  type StudioEvent,
  type WidgetLayout,
} from '../../shared/social/play-overlay';
import {
  attempt,
  button,
  closeChoices,
  faceCache,
  iconButton,
  ic,
  icons,
  node,
  pressed,
  type Surface,
  type Modules,
} from './ui';
import { voicePanel } from './voice';
import { socialPanels } from './social';
import { musicPanel } from './music';
import { utilities } from './utilities';
import { mediaPanels } from './media';
import logo from '../assets/icon.png?url';
import './studio.css';
import './worlds-hud.css';
import './worlds-drawer.css';

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const small = () => innerWidth <= 620 || innerHeight <= 440;
const defaults = (id: PlayPanel): WidgetLayout => ({
  x: id === 'voice' || id === 'world' ? 0 : id === 'music' || id === 'request' ? 1 : 0.5,
  y: id === 'request' ? 1 : 0,
  width: Math.round(clamp(innerWidth * 0.25, 305, 370)),
  opacity: 1,
  pinned: id === 'voice' || id === 'world',
});
// Try the saved point first, then the edges of the viewport and each obstacle.
// A temporary shift must never become part of the player's saved layout.
function nearestSlot(
  startX: number,
  startY: number,
  width: number,
  height: number,
  gap: number,
  maxX: number,
  maxY: number,
  rects: number[][],
): [number, number] | undefined {
  const xs = [startX, gap, maxX],
    ys = [startY, gap, maxY];
  for (const [x, y, w, h] of rects) {
    xs.push(Math.ceil(x + w + 8), Math.floor(x - width - 8));
    ys.push(Math.ceil(y + h + 8), Math.floor(y - height - 8));
  }
  let best: [number, number] | undefined,
    cost = Infinity;
  for (const x of xs) {
    for (const y of ys) {
      if (x < gap || x > maxX || y < gap || y > maxY) {
        continue;
      }
      const d = (x - startX) ** 2 + (y - startY) ** 2;
      if (
        d >= cost ||
        rects.some(
          ([rx, ry, rw, rh]) =>
            x < rx + rw + 5 && x + width + 5 > rx && y < ry + rh + 5 && y + height + 5 > ry,
        )
      ) {
        continue;
      }
      if (!d) {
        return [x, y];
      }
      cost = d;
      best = [x, y];
    }
  }
  return best;
}
export function mountPlayOverlay(
  api: WorldsOverlayApi,
  initialRoom: (signedIn?: boolean) => Promise<WorldsSnapshot | undefined>,
) {
  if (!api.studio) {
    void initialRoom();
    return;
  }
  document.body.dataset.studio = 'true';
  const studio = api.studio;
  let init = false,
    preparingLan = false,
    expanded = document.body.dataset.expanded === 'true',
    pending: (WorldsEvent | StudioEvent)[] = [];
  let ui: ReturnType<typeof create> | undefined;
  const receive = (e: StudioEvent | WorldsEvent) => {
    if (!init) {
      if (pending.length >= 60) {
        pending.shift();
      }
      pending.push(e);
      return;
    }
    ui?.receive(e);
  };
  const dispose = studio.onEvent(receive);
  const end = api.onWorldsEvent(receive);
  api.onLanPrompt((_visible, preparing) => {
    preparingLan = preparing;
    ui?.setPreparing(preparing);
  });
  api.onExpanded((value) => {
    expanded = value;
    ui?.switchMode(value);
  });
  window.addEventListener(
    'beforeunload',
    () => {
      dispose();
      end();
      ui?.dispose();
    },
    { once: true },
  );
  async function start() {
    const state = await studio.call('state');
    ui = create(api, state);
    ui.setPreparing(preparingLan);
    init = true;
    ui.switchMode(expanded);
    for (const ev of pending) {
      receive(ev);
    }
    pending = [];
    if (!ui.hasSnapshot()) {
      void initialRoom(!!state.username).then((snapshot) => {
        if (snapshot && !ui?.hasSnapshot()) {
          receive({ type: 'snapshot', snapshot });
        }
      });
    }
  }
  void start().catch(() => {
    delete document.body.dataset.studio;
    void initialRoom();
  });
  return () => ui?.dismissLayer();
}
function create(api: WorldsOverlayApi, info: StudioInfo) {
  const studio = api.studio!;
  const root = node('div', 'play'),
    workspace = node('main'),
    nav = node('nav'),
    tools = node('div', 'tools'),
    toast = node('div'),
    compact = node('div');
  root.id = 'studio';
  workspace.id = 'workspace';
  toast.id = 'toast';
  toast.setAttribute('role', 'status');
  tools.hidden = toast.hidden = true;
  compact.id = 'compact';
  root.append(workspace, nav, tools, compact, toast);
  document.body.append(root);
  let hideTimer: number | undefined, layoutTimer: number | undefined;
  let current: PlayPanel = info.resumePanels?.at(-1) ?? 'voice',
    nextRoom = false,
    anchor = current,
    opened = false,
    focus = 10,
    visibility = '',
    gesture: (() => void) | undefined;
  const visible = new Set<PlayPanel>(info.resumePanels ?? ['voice', 'music']);
  const pinned = new Map<PlayPanel, HTMLElement>();
  let reservations: number[][] = [],
    compactFrame = 0;
  const panels = new Map<
    PlayPanel,
    { el: HTMLElement; title: HTMLElement; pin: HTMLButtonElement; body: HTMLElement }
  >();
  const items = new Map<PlayPanel, HTMLButtonElement>();
  const saveOps: Promise<unknown>[] = [];
  const abbreviations = new Map<string, number>();
  const privateMode = () => ui.prefs.mode === 'streamer';
  const ui: Surface = {
    api,
    info,
    controls: playControls(info.resumeControls),
    call: (key, ...args) => studio.call(key, ...args),
    prefs: info.profile,
    expanded: false,
    preparingLan: false,
    menuKey: 'Ctrl + B',
    status: { connected: false, muted: false, deafened: false, error: '' },
    speakers: new Map(),
    sample: {},
    get privateMode() {
      return privateMode();
    },
    open,
    advanced,
    refresh,
    saveLayout,
    reset,
    close: () => attempt(() => api.expand(false)),
    visible: (id) =>
      ui.expanded &&
      visible.has(id) &&
      (current === id ||
        (!panels.get(id)?.el.classList.contains('parked') &&
          !small() &&
          !(innerWidth <= 1110 && isTool(current)))),
    relay: (action, to) => studio.call('relay', { action, to }),
    profile: async (value) => {
      const save = async () => {
        const prev = ui.prefs.mode;
        const next = await studio.call('options', { ...ui.prefs, ...value });
        ui.prefs = next;
        if (prev !== next.mode) {
          hideToast();
          advancedClose();
          if (next.mode === 'competitive') {
            visible.clear();
            visible.add('options');
            anchor = 'options';
            bring('options');
          } else {
            visible.add('voice');
            visible.add('music');
          }
          for (const [id, p] of panels) {
            p.el.removeAttribute('style');
            if (visible.has(id)) {
              modules[id].render();
            } else {
              p.body.scrollTop = 0;
            }
          }
          for (const [id, p] of panels) {
            if (!visible.has(id) && next.mode === 'streamer') {
              p.el.hidden = true;
            }
          }
          modules.options.render();
        }
        refresh();
      };
      const op = (saveOps.at(-1) ?? Promise.resolve()).then(save, save);
      saveOps.push(op);
      try {
        await op;
      } finally {
        void saveOps.splice(saveOps.indexOf(op), 1);
      }
    },
    toast(message, force = false) {
      if (!force && !ui.prefs.notifications && !ui.expanded) {
        return;
      }
      if (!message) {
        return;
      }
      toast.textContent = privateMode() && !force ? 'Actividad nueva en Battly' : message;
      toast.hidden = false;
      clearTimeout(hideTimer);
      hideTimer = window.setTimeout(hideToast, ui.expanded ? 4200 : 3300);
      updateVisibility();
    },
    display(name) {
      if (name === info.username) {
        return privateMode() ? 'Tú' : name || 'Tú';
      }
      if (!privateMode()) {
        return name;
      }
      if (!abbreviations.has(name)) {
        abbreviations.set(name, abbreviations.size + 1);
      }
      return phrase('Jugador {0}', abbreviations.get(name)!);
    },
    face(name) {
      const stub = node(
        'span',
        'face stub',
        privateMode() ? '•' : name.charAt(0).toUpperCase() || 'B',
      );
      stub.ariaHidden = 'true';
      if (!name || privateMode()) {
        return stub;
      }
      if (!faceCache.has(name)) {
        if (faceCache.size >= 96) {
          faceCache.delete(faceCache.keys().next().value!);
        }
        faceCache.set(
          name,
          api.faceImageUrl(name).catch(() => {
            faceCache.delete(name);
            return '';
          }),
        );
      }
      void faceCache.get(name)!.then((src) => {
        if (!src || privateMode() || !stub.isConnected || !src.startsWith('data:image/')) {
          return;
        }
        const img = node('img', 'face');
        img.src = src;
        img.alt = '';
        stub.replaceWith(img);
      });
      return stub;
    },
  };
  function hideToast() {
    toast.hidden = true;
    updateVisibility();
  }
  window.addEventListener('play-error', (event) => ui.toast(String((event as CustomEvent).detail)));
  const drawer = document.querySelector<HTMLElement>('.hud-shell')!;
  const drawerCode = node('button', 'drawer-code');
  drawerCode.type = 'button';
  drawerCode.hidden = true;
  drawer.querySelector('.hud-status')!.append(drawerCode);
  const modules: Modules = {
    ...socialPanels(ui, drawerCode),
    ...utilities(ui),
    ...mediaPanels(ui),
    voice: voicePanel(ui),
    music: musicPanel(ui),
  };
  const list = Object.values(modules);
  const brand = node('img');
  brand.src = logo;
  brand.alt = '';
  const miniBrand = brand.cloneNode() as HTMLImageElement;
  const shortcutHint = node('kbd', '', 'Ctrl + B');
  const reopen = node('button', '', miniBrand, shortcutHint);
  const prompt = document.querySelector<HTMLElement>('[data-lan-prompt]')!;
  // Keep the LAN question independent of the legacy settings drawer.
  document.body.append(prompt);
  const promptObserver = new ResizeObserver(() => arrangeCompact());
  promptObserver.observe(prompt);
  reopen.id = 'reopen';
  reopen.tabIndex = -1;
  const offShortcuts = api.onShortcuts?.((keys) => {
    ui.menuKey = formatWorldsShortcut(keys.menu, /Mac OS X/.test(navigator.userAgent));
    shortcutHint.textContent = ui.menuKey;
    updateMini('world');
    arrangeCompact();
  });
  compact.append(reopen);
  reopen.hidden = true;
  const more = iconButton('Más herramientas', 'f00a', () => {
    tools.hidden = !tools.hidden;
    pressed(more, !tools.hidden);
  });
  const streamer = iconButton('Modo streamer', 'f519', () =>
    ui.profile({ mode: privateMode() ? 'default' : 'streamer' }),
  );
  streamer.id = 'privacy';
  const restore = iconButton('Restablecer posiciones', 'f2ea', reset);
  restore.id = 'reset';
  const resume = button('Volver al juego', ui.close);
  resume.id = 'resume';
  resume.append(node('kbd', '', 'Esc'));
  const closeTools = () => {
    tools.hidden = true;
    pressed(more, false);
  };
  let drawerOpener: HTMLElement | undefined;
  const closeDrawer = button('Volver', () => advancedClose(true), 'f060', 'back');
  const drawerTitle = node('h2', 'drawer-title', 'Battly ', node('span', '', 'Worlds'));
  drawerTitle.translate = false;
  const drawerHeader = drawer.querySelector<HTMLElement>('.hud-header')!;
  drawerHeader.querySelector('[data-room-visibility]')!.before(drawerTitle);
  drawerHeader.append(closeDrawer);
  // Keep the tabs and actions reachable even with a long list of voice participants.
  drawerHeader.after(drawer.querySelector('.hud-body > nav')!);
  drawer.querySelector('[data-page=public]')!.textContent = 'Visibilidad';
  function advancedClose(restoreFocus = false) {
    closeWorldsModal(false);
    closeChoices();
    document.body.dataset.drawer = 'false';
    for (const panel of panels.values()) {
      panel.el.inert = false;
    }
    if (restoreFocus) {
      (drawerOpener?.isConnected ? drawerOpener : items.get('world'))?.focus({
        preventScroll: true,
      });
    }
    drawerOpener = undefined;
  }
  function advanced(tab: 'room' | 'public' | 'voice') {
    if (privateMode()) {
      ui.toast('Desactiva el modo streamer para ver los datos de la sala.', true);
      return;
    }
    closeTools();
    hideToast();
    if (document.activeElement instanceof HTMLElement && !drawer.contains(document.activeElement)) {
      drawerOpener = document.activeElement;
    }
    document.body.dataset.drawer = 'true';
    for (const panel of panels.values()) {
      panel.el.inert = true;
    }
    const page = drawer.querySelector<HTMLButtonElement>('[data-page="' + tab + '"]')!;
    page.click();
    page.focus({ preventScroll: true });
  }
  function title(id: PlayPanel) {
    const p = panels.get(id);
    if (!p) {
      return;
    }
    const value = modules[id].title?.() || icons[id][0];
    if (p.title.dataset.original !== value) {
      p.title.dataset.original = value;
      p.title.textContent = value;
    }
  }
  function bring(id: PlayPanel) {
    current = id;
    for (const [key, p] of panels) {
      p.el.classList.toggle('front', key === id);
    }
    panels.get(id)!.el.style.zIndex = String(++focus);
    if (focus > 450) {
      let rank = 0;
      for (const p of [...panels.values()].sort(
        (a, b) => Number(a.el.style.zIndex) - Number(b.el.style.zIndex),
      )) {
        p.el.style.zIndex = String(++rank);
      }
      focus = rank;
    }
  }
  const isTool = (id: PlayPanel) => !['voice', 'music', 'request'].includes(id);
  function open(id: PlayPanel, show = true) {
    advancedClose();
    closeTools();
    if (show) {
      // Utility cards share the middle column. A pinned HUD copy is independent.
      if (isTool(id)) {
        for (const other of visible) {
          if (other === id || !isTool(other)) {
            continue;
          }
          visible.delete(other);
          modules[other].onOpen?.(false);
        }
      }
      visible.add(id);
      anchor = id;
      bring(id);
      if (!ui.expanded) {
        attempt(() => api.expand(true));
        return;
      }
      modules[id].render();
      modules[id].onOpen?.(true);
    } else {
      visible.delete(id);
      modules[id].onOpen?.(false);
      if (current === id && visible.size) {
        bring([...visible].at(-1)!);
      }
      if (anchor === id) {
        anchor = current;
      }
    }
    refresh();
  }
  function position(id: PlayPanel, el: HTMLElement, locked = false) {
    const w = ui.prefs.layouts[id];
    if (!w && !locked) {
      el.style.opacity = '';
      return;
    }
    const v = w ?? defaults(id);
    const gap = locked
      ? 16
      : Math.min(innerHeight < 700 ? 16 : 40, Math.max(14, innerWidth * 0.03));
    if (!locked) {
      el.style.width = Math.max(200, Math.min(innerWidth - gap * 2, v.width)) + 'px';
      el.style.top = '0';
      el.style.left = '0';
    }
    el.style.opacity = String(v.opacity);
    el.style.right = el.style.bottom = 'auto';
    el.style.translate = 'none';
    el.style.left =
      gap + Math.round(v.x * Math.max(0, innerWidth - el.offsetWidth - 2 * gap)) + 'px';
    el.style.top =
      gap +
      Math.round(v.y * Math.max(0, innerHeight - el.offsetHeight - 2 * gap - (locked ? 0 : 80))) +
      'px';
  }
  function saveLayout() {
    clearTimeout(layoutTimer);
    layoutTimer = window.setTimeout(
      () => attempt(() => ui.profile({ layouts: ui.prefs.layouts })),
      200,
    );
  }
  function setupDrag(id: PlayPanel, bar: HTMLElement, p: HTMLElement, resize = false) {
    bar.onpointerdown = (e) => {
      if (small() || e.button !== 0 || (e.target as Element).closest('button,input,select')) {
        return;
      }
      gesture?.();
      bring(id);
      const rect = p.getBoundingClientRect(),
        x = e.clientX,
        y = e.clientY;
      const gap = Math.min(innerHeight < 700 ? 16 : 40, Math.max(14, innerWidth * 0.03));
      let moved = false;
      const prev = ui.prefs.layouts[id] ?? defaults(id);
      function norm(value: number, max: number) {
        return value <= 15 || max <= 0 ? 0 : value >= max - 15 ? 1 : clamp(value / max, 0, 1);
      }
      const move = (ev: PointerEvent) => {
        const dx = ev.clientX - x,
          dy = ev.clientY - y;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 3) {
          return;
        }
        moved = true;
        p.style.transform = '';
        p.style.marginTop = '';
        p.style.maxHeight = '';
        const width = Math.round(clamp(rect.width + (resize ? dx : 0), 278, 720));
        const layout = {
          ...prev,
          width,
          x: norm(rect.left - gap + (resize ? 0 : dx), innerWidth - width - 2 * gap),
          y: norm(rect.top - gap + (resize ? 0 : dy), innerHeight - rect.height - 2 * gap - 80),
        };
        ui.prefs.layouts[id] = layout;
        position(id, p);
      };
      const finish = () => {
        gesture = undefined;
        bar.removeEventListener('pointermove', move);
        bar.removeEventListener('lostpointercapture', finish);
        if (bar.hasPointerCapture(e.pointerId)) {
          bar.releasePointerCapture(e.pointerId);
        }
        p.classList.remove('dragging', 'floating');
        if (moved) {
          anchor = id;
          fitWorkspace();
          saveLayout();
        }
      };
      gesture = finish;
      bar.setPointerCapture(e.pointerId);
      bar.addEventListener('pointermove', move);
      bar.addEventListener('lostpointercapture', finish);
      p.classList.add('dragging', 'floating');
      e.preventDefault();
    };
  }
  function reset() {
    clearTimeout(layoutTimer);
    ui.prefs.layouts = {};
    for (const [id, p] of panels) {
      p.el.removeAttribute('style');
      const pin = isPinned(id);
      pressed(p.pin, pin);
    }
    for (const id of visible) {
      if (isTool(id)) {
        modules[id].onOpen?.(false);
      }
    }
    visible.clear();
    visible.add('voice');
    visible.add('music');
    if (ui.snapshot?.invites.length) {
      visible.add('request');
    }
    anchor = 'voice';
    bring('voice');
    closeTools();
    advancedClose();
    saveLayout();
    refresh();
    ui.toast('Posiciones restablecidas.', true);
  }
  const sizeObserver = new ResizeObserver((entries) => {
    if (!ui.expanded || gesture) {
      return;
    }
    for (const entry of entries) {
      const el = entry.target as HTMLElement;
      if (!el.hidden) {
        position(el.id as PlayPanel, el);
      }
    }
    fitWorkspace();
  });
  for (const id of playPanels) {
    const [name, icon] = icons[id];
    const tab = button(name, () => open(id, !ui.visible(id)), icon, '', id === 'request');
    tab.id = 'show-' + id;
    items.set(id, tab);
    const title = node('h2', '', name);
    const pin = iconButton(
      'Fijar al jugar',
      'f08d',
      () => {
        const v = ui.prefs.layouts[id] ?? {
          ...defaults(id),
          width: el.offsetWidth,
          pinned: isPinned(id),
        };
        v.pinned = !v.pinned;
        ui.prefs.layouts[id] = v;
        refresh();
        saveLayout();
      },
      'pin',
    );
    const header = node('header', '', ic('f58e'), title);
    const body = node('div', 'scroller');
    const el = node('section', 'pane', header, body);
    el.id = id;
    el.hidden = true;
    el.setAttribute('aria-label', name);
    const mini = node('div', 'speaker');
    mini.id = 'mini-' + id;
    if (modules[id].compact) {
      mini.hidden = true;
      pinned.set(id, mini);
      compact.append(mini);
    }
    panels.set(id, { el, title, pin, body });
    modules[id].mount?.(body, header);
    if (modules[id].compact) {
      header.append(pin);
    }
    if (!['voice', 'music'].includes(id)) {
      header.append(iconButton('Cerrar', 'f00d', () => open(id, false)));
    }
    workspace.append(el);
    sizeObserver.observe(el);
    const grip = node('div', 'grip');
    el.append(grip);
    setupDrag(id, header, el);
    setupDrag(id, grip, el, true);
    el.onpointerdown = () => bring(id);
  }
  nav.append(
    brand,
    node('b', '', 'Battly'),
    node('span', 'sep'),
    items.get('voice')!,
    items.get('music')!,
    items.get('world')!,
    items.get('request')!,
    more,
    streamer,
    restore,
    node('span', 'sep'),
    resume,
  );
  for (const id of ['social', 'map', 'metrics', 'gallery', 'stream', 'options'] as const) {
    tools.append(items.get(id)!);
  }
  root.onpointerdown = (e) => {
    if (!tools.hidden && !tools.contains(e.target as Node) && !more.contains(e.target as Node)) {
      closeTools();
    }
    if (e.target === workspace) {
      advancedClose();
    }
  };
  function updateVisibility() {
    const live =
      [...pinned.values()].some((p) => !p.hidden) ||
      !toast.hidden ||
      !reopen.hidden ||
      !!compact.querySelector('.activeMedia:not([hidden])');
    const metrics = ui.visible('metrics') || !!ui.prefs.layouts.metrics?.pinned;
    const telemetry =
      metrics ||
      ui.visible('voice') ||
      ui.visible('world') ||
      ui.visible('map') ||
      !!ui.prefs.layouts.map?.pinned;
    const idle =
      !ui.expanded &&
      toast.hidden &&
      !saveOps.length &&
      !info.joinedParty &&
      !(ui.prefs.proximity && ui.snapshot?.code) &&
      !metrics &&
      ![...pinned].some(([id, el]) => id !== 'voice' && !el.hidden) &&
      !list.some((m) => m.retain?.());
    const resumePanels = idle ? [...visible].filter((id) => id !== current) : undefined;
    if (resumePanels && visible.has(current)) {
      resumePanels.push(current);
    }
    const resumeControls = idle ? ui.controls : undefined;
    const value =
      String(live) +
      metrics +
      telemetry +
      idle +
      (resumePanels?.join() ?? '') +
      (resumeControls ? JSON.stringify(resumeControls) : '');
    if (value === visibility) {
      return;
    }
    visibility = value;
    void ui
      .call('visible', { live, metrics, telemetry, idle, resumePanels, resumeControls })
      .catch(() => {});
  }
  function isPinned(id: PlayPanel) {
    return (
      ui.prefs.layouts[id]?.pinned ??
      (id === 'voice' || (id === 'world' && ui.prefs.mode !== 'competitive'))
    );
  }
  function updateMini(id: PlayPanel) {
    const mini = pinned.get(id);
    if (!mini) {
      return;
    }
    const allowed = isPinned(id) || (id === 'world' && ui.preparingLan);
    mini.hidden = true;
    if (!allowed || ui.expanded) {
      return;
    }
    modules[id].compact?.(mini);
    if (!mini.hidden) {
      mini.style.opacity = String(ui.prefs.layouts[id]?.opacity ?? 0.97);
    }
  }
  // Place the small cards around the existing Battly Client widgets. The user's
  // saved anchors stay unchanged if a temporary message or another widget moves.
  function arrangeCompact() {
    if (compactFrame || ui.expanded) {
      return;
    }
    compactFrame = requestAnimationFrame(() => {
      compactFrame = 0;
      if (ui.expanded) {
        return;
      }
      const gap = 12,
        W = innerWidth,
        H = innerHeight;
      const rects = reservations.map(([x, y, w, h]) => [
        (x * W) / 1000,
        (y * H) / 1000,
        (w * W) / 1000,
        (h * H) / 1000,
      ]);
      rects.push([W * 0.45, H * 0.42, W * 0.1, H * 0.16], [W * 0.32, H * 0.83, W * 0.36, H * 0.17]);
      for (const el of [activeMedia, reopen, toast, prompt]) {
        if (el.hidden) {
          continue;
        }
        const r = el.getBoundingClientRect();
        rects.push([r.x, r.y, r.width, r.height]);
      }
      const widgets = [...pinned].filter(([, el]) => !el.hidden);
      for (const [id, mini] of widgets) {
        const v = ui.prefs.layouts[id] ?? defaults(id);
        const width = mini.offsetWidth,
          height = mini.offsetHeight;
        const maxX = Math.max(gap, W - width - gap),
          maxY = Math.max(gap, H - height - gap);
        const startX = gap + Math.round(v.x * (maxX - gap)),
          startY = gap + Math.round(v.y * (maxY - gap));
        const [bx, by] = nearestSlot(startX, startY, width, height, gap, maxX, maxY, rects) ?? [
          startX,
          startY,
        ];
        mini.style.left = bx + 'px';
        mini.style.top = by + 'px';
        rects.push([bx, by, width, height]);
      }
    });
  }
  let gameNotice: number[] | undefined;
  function baseLeft(id: PlayPanel, el: HTMLElement) {
    return el.offsetLeft - (isTool(id) && !el.style.translate && !small() ? el.offsetWidth / 2 : 0);
  }
  // Minecraft draws its tutorial toasts above the overlay. Keep room for those
  // as well as the dock, without moving a card underneath a pointer mid-drag.
  function fitWorkspace(priority: PlayPanel = anchor) {
    if (!ui.expanded || gesture) {
      return;
    }
    const rects: number[][] = [];
    if (gameNotice) {
      const [x, y, w, h] = gameNotice;
      rects.push([
        (x * innerWidth) / 1000,
        (y * innerHeight) / 1000,
        (w * innerWidth) / 1000,
        (h * innerHeight) / 1000,
      ]);
    }
    const edge = gameNotice ? Math.ceil(rects[0][1] + rects[0][3]) + 10 : 0;
    const bottom = nav.offsetTop - 8;
    const order = [priority, ...visible].filter(
      (id, i, ids) => visible.has(id) && ids.indexOf(id) === i,
    );
    for (const id of order) {
      const { el } = panels.get(id)!;
      const left = baseLeft(id, el);
      const width = el.offsetWidth;
      const top = el.offsetTop - (parseFloat(el.style.marginTop) || 0);
      const move =
        gameNotice &&
        left + width > rects[0][0] - 6 &&
        (id !== 'request' || el.style.top) &&
        bottom - edge > 88
          ? Math.max(0, edge - top)
          : 0;
      el.style.marginTop = move ? move + 'px' : '';
      el.style.maxHeight = move ? Math.floor(bottom - edge) + 'px' : '';
      const height = el.offsetHeight,
        y = el.offsetTop;
      const slot =
        small() || (innerWidth <= 1110 && isTool(current))
          ? [left, y]
          : nearestSlot(left, y, width, height, 8, innerWidth - width - 8, bottom - height, rects);
      // On resize a previously displaced card may now hold focus. Give it
      // priority for this pass only, so returning to full size is reversible.
      if (!slot && id === current && priority !== current) {
        fitWorkspace(current);
        return;
      }
      el.classList.toggle('parked', !slot && id !== current);
      const [x0, y0] = slot ?? [left, y];
      el.style.transform =
        x0 !== left || y0 !== y ? 'translate(' + (x0 - left) + 'px,' + (y0 - y) + 'px)' : '';
      if (!el.classList.contains('parked')) {
        rects.push([x0, y0, width, height]);
      }
      pressed(items.get(id)!, ui.visible(id));
    }
  }
  function refresh() {
    root.classList.toggle('static', !ui.prefs.animations);
    const accent = ui.prefs.accent || overlayTint(info.accent);
    root.style.setProperty('--blue', accent);
    drawer.style.setProperty('--blue', accent);
    pressed(streamer, privateMode());
    for (const [id, p] of panels) {
      pressed(p.pin, isPinned(id));
      const show = visible.has(id);
      p.el.hidden = !show;
      if (show && ui.expanded) {
        title(id);
        position(id, p.el);
      } else {
        pressed(items.get(id)!, false);
      }
      if (!ui.expanded) {
        updateMini(id);
      }
    }
    if (!ui.expanded) {
      indicator();
    }
    fitWorkspace();
    arrangeCompact();
    updateVisibility();
  }
  function switchMode(value: boolean) {
    if (opened && ui.expanded === value) {
      return;
    }
    opened = true;
    gesture?.();
    ui.expanded = value;
    root.classList.toggle('play', !value);
    advancedClose();
    closeTools();
    hideToast();
    if (value) {
      if (nextRoom) {
        nextRoom = false;
        open('world');
      }
      if (!visible.size) {
        visible.add('voice');
      }
      if (items.get('request')?.classList.contains('has-alert') && !small()) {
        visible.add('request');
      }
      if (!visible.has(current)) {
        current = visible.values().next().value!;
      }
      anchor = current;
      bring(current);
      for (const id of visible) {
        modules[id].render();
        modules[id].onOpen?.(true);
      }
    } else {
      for (const id of visible) {
        modules[id].onOpen?.(false);
      }
      (document.activeElement as HTMLElement)?.blur?.();
    }
    refresh();
  }
  const activeMedia = node('div', 'activeMedia');
  activeMedia.hidden = true;
  compact.append(activeMedia);
  function indicator() {
    const media = info.media;
    activeMedia.hidden = !media.sharing && !media.recording;
    activeMedia.textContent = [
      media.sharing ? 'Compartiendo Minecraft' : '',
      media.recording ? '● ' + phrase('{0} s', media.seconds) : '',
    ]
      .filter(Boolean)
      .join(' · ');
    reopen.hidden =
      ui.prefs.mode === 'competitive' ||
      pinned.get('world')?.hidden === false ||
      !(!activeMedia.hidden || [...pinned.values()].some((p) => !p.hidden));
  }
  function receive(ev: WorldsEvent | StudioEvent) {
    if (ev.type === 'release') {
      closeChoices();
      gesture?.();
      return;
    }
    if (ev.type === 'hud') {
      reservations = ev.boxes;
      gameNotice = ev.notice;
      if (ui.localPort !== ev.localPort) {
        ui.localPort = ev.localPort;
        if (ui.visible('world') && ui.snapshot?.state === 'joined') {
          modules.world.render();
        }
      }
      fitWorkspace();
      arrangeCompact();
      return;
    }
    if (ev.type === 'key') {
      if (!ui.expanded) {
        return;
      }
      const focused = document.activeElement;
      if (focused?.closest('input,textarea,select,[contenteditable=true]')) {
        return;
      }
      const chord = ev.chord.split('+'),
        key = chord.pop()!;
      // The native bridge forwards key chords instead of DOM key events.
      if (prompt.hidden && !focused?.matches('[data-listening]')) {
        return;
      }
      (prompt.hidden ? (focused ?? root) : prompt).dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key,
          ctrlKey: chord.includes('Control'),
          altKey: chord.includes('Alt'),
          shiftKey: chord.includes('Shift'),
        }),
      );
      return;
    }
    if (ev.type === 'theme') {
      info.accent = ev.accent;
      if (!ui.prefs.accent) {
        root.style.setProperty('--blue', overlayTint(info.accent));
        drawer.style.setProperty('--blue', overlayTint(info.accent));
      }
    }
    if (ev.type === 'capabilities') {
      Object.assign(info, ev);
    }
    if (ev.type === 'connected') {
      info.available = ev.value;
      if (!ev.value) {
        info.joinedParty = null;
        info.self = '';
      }
    }
    if (ev.type === 'notice' || ev.type === 'closed') {
      ui.toast(ev.message);
    }
    if (ev.type === 'voice-warning') {
      ui.toast('Estás hablando con el micro silenciado.', true);
    }
    if (ev.type === 'metrics') {
      ui.sample = ev.sample;
    }
    if (ev.type === 'playback') {
      info.music = ev.state;
    }
    if (ev.type === 'relay') {
      if (ev.message.data.type === 'voice-group') {
        info.joinedParty = ev.message.data.group;
      }
      for (const m of list) {
        m.message?.(ev.message);
      }
    }
    if (ev.type === 'voice') {
      if (ev.event.type === 'status') {
        ui.status = ev.event.status;
        if (ui.status.error) {
          ui.toast(ui.status.error);
        }
      }
      if (ev.event.type === 'activity') {
        ui.speakers = new Map(ev.event.speakers.map((s) => [s.userId, s.level]));
      }
    }
    if (ev.type === 'snapshot') {
      if (
        !ui.expanded &&
        ev.snapshot.state === 'hosting' &&
        (ev.snapshot.code !== ui.snapshot?.code || ui.snapshot?.state !== 'hosting')
      ) {
        nextRoom = true;
      } else if (
        !ui.expanded &&
        !ui.preparingLan &&
        ev.snapshot.state === 'error' &&
        ev.snapshot.hostContent === 'failed' &&
        ui.snapshot &&
        !['idle', 'error'].includes(ui.snapshot.state)
      ) {
        // Host registration can still fail after the LAN command has completed.
        nextRoom = true;
        ui.toast(ev.snapshot.message || 'No se pudo compartir el mundo');
      } else if (['idle', 'error'].includes(ev.snapshot.state) && !ui.preparingLan) {
        nextRoom = false;
      }
      ui.snapshot = ev.snapshot;
    }
    if (ev.type === 'presence') {
      ui.toast(
        phrase(
          ev.joined ? '{0} ha entrado en la sala.' : '{0} ha salido de la sala.',
          ui.display(ev.username),
        ),
      );
    }
    if (
      [
        'invite',
        'snapshot',
        'voice',
        'presence',
        'closed',
        'content-progress',
        'content-manual',
        'open',
        'notice',
      ].includes(ev.type)
    ) {
      for (const m of list) {
        m.world?.(ev as WorldsEvent);
      }
    } else {
      for (const m of list) {
        m.receive?.(ev as StudioEvent);
      }
    }
    if (ev.type === 'voice' && ev.event.type === 'activity') {
      updateMini('voice');
      arrangeCompact();
      updateVisibility();
      return;
    }
    if (ev.type === 'playback') {
      updateMini('music');
      arrangeCompact();
      updateVisibility();
      return;
    }
    refresh();
  }
  window.addEventListener('resize', () => {
    gesture?.();
    refresh();
  });
  window.addEventListener('blur', () => gesture?.());
  const tickTimer = window.setInterval(() => {
    if (
      ui.expanded ||
      !activeMedia.hidden ||
      ui.info.media.recording ||
      ui.info.media.sharing ||
      ui.info.available
    ) {
      for (const m of list) {
        m.tick?.();
      }
    }
    if (!ui.expanded) {
      indicator();
      arrangeCompact();
      updateVisibility();
    }
  }, 1000);
  return {
    switchMode,
    receive,
    dismissLayer() {
      if (
        document.activeElement instanceof HTMLElement &&
        document.activeElement.matches('[data-listening]')
      ) {
        document.activeElement.blur();
      } else if (document.body.dataset.drawer === 'true') {
        advancedClose(true);
      } else if (!tools.hidden) {
        closeTools();
        more.focus({ preventScroll: true });
      } else {
        return false;
      }
      return true;
    },
    setPreparing(value: boolean) {
      ui.preparingLan = value;
      if (value) {
        nextRoom = true;
      }
      if (ui.visible('world')) {
        modules.world.render();
      }
      refresh();
    },
    hasSnapshot: () => !!ui.snapshot,
    dispose() {
      offShortcuts?.();
      clearTimeout(layoutTimer);
      clearTimeout(hideTimer);
      clearInterval(tickTimer);
      sizeObserver.disconnect();
      promptObserver.disconnect();
      cancelAnimationFrame(compactFrame);
      for (const m of list) {
        m.dispose?.();
      }
    },
  };
}
