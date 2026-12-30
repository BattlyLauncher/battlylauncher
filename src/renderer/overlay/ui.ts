import { translateUiText } from '../../shared/catalog-text';
import type {
  WorldsSnapshot,
  WorldsVoiceStatus,
  WorldsEvent,
} from '../../shared/social/battly-worlds-contract';
import type {
  GameSample,
  OverlayProfile,
  PlayControls,
  PlayPanel,
  StudioEvent,
  StudioInfo,
  PlayOverlayApi,
  RelayMessage,
  RelayAction,
} from '../../shared/social/play-overlay';
import type { WorldsOverlayApi } from '../../shared/social/worlds-overlay-api';
import { closeInlineSelect } from '../ui/inline-select';

export type Child = Node | string | null | false | undefined;
export type Task = () => unknown;
export function phrase(source: string, ...values: (string | number)[]) {
  return translateUiText(source).replace(/\{(\d+)\}/g, (_, n: string) =>
    String(values[Number(n)] ?? ''),
  );
}
export function node<T extends keyof HTMLElementTagNameMap>(
  tag: T,
  cls = '',
  ...children: Child[]
): HTMLElementTagNameMap[T] {
  const el = document.createElement(tag);
  if (cls) {
    el.className = cls;
  }
  for (const item of children) {
    if (item) {
      el.append(item);
    }
  }
  return el;
}
export function raw(label: string, cls = '') {
  const el = node('span', cls, label);
  el.dataset.i18nDynamic = '';
  return el;
}
export const row = (...children: Child[]) => node('div', 'row', ...children);
export const gap = () => node('div', 'spacer');
export const hint = (line: string) => node('p', '', line);
export const note = (line: string) => node('p', 'note', line);
export const line = (...children: Child[]) => node('div', 'line', ...children);
export const wrap = (...children: Child[]) => node('div', 'wrap', ...children);
export const section = (...children: Child[]) => node('div', 'section', ...children);
export const stack = (...children: Child[]) => node('div', 'stack', ...children);
export const label = (title: string, detail?: string, custom = false) =>
  node(
    'div',
    'spacer',
    node('b', '', custom ? raw(title) : title),
    detail ? node('small', '', custom ? raw(detail) : detail) : null,
  );
export const ic = (code: string) => {
  const i = node('i', '', String.fromCodePoint(parseInt(code, 16)));
  i.ariaHidden = 'true';
  return i;
};
export const formatTime = (s: number) =>
  Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
export const err = (e: unknown) =>
  e instanceof Error
    ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '').slice(0, 200)
    : 'No se pudo completar la acción.';
export function report(error: unknown) {
  window.dispatchEvent(new CustomEvent('play-error', { detail: err(error) }));
}
export function attempt(task: Task) {
  try {
    void Promise.resolve(task()).catch(report);
  } catch (e) {
    report(e);
  }
}
export function button(title: string, action: Task, icon = '', cls = '', iconOnly = false) {
  const b = node('button', cls, icon ? ic(icon) : null, !iconOnly && node('span', 'text', title));
  b.type = 'button';
  if (iconOnly) {
    b.dataset.hudTip = '';
  }
  b.setAttribute('aria-label', title);
  b.addEventListener('click', () => {
    if (b.getAttribute('aria-busy') === 'true') {
      return;
    }
    try {
      const result = action();
      if (result instanceof Promise) {
        b.setAttribute('aria-busy', 'true');
        void result.catch(report).finally(() => b.removeAttribute('aria-busy'));
      }
    } catch (error) {
      report(error);
    }
  });
  return b;
}
export const iconButton = (title: string, icon: string, task: Task, cls = '') =>
  button(title, task, icon, 'icon ' + cls, true);
export const pressed = (b: HTMLElement, on: boolean) => {
  b.setAttribute('aria-pressed', String(on));
  b.classList.toggle('on', on);
};
export function check(
  title: string,
  on: boolean,
  change: (value: boolean) => unknown,
  detail = '',
) {
  const el = node('input');
  el.type = 'checkbox';
  el.checked = on;
  el.onchange = () => attempt(() => change(el.checked));
  return node('label', 'option', node('span', '', title, detail && node('small', '', detail)), el);
}
export function range(
  title: string,
  n: number,
  min: number,
  max: number,
  change: (n: number) => unknown,
) {
  const el = node('input');
  el.type = 'range';
  el.min = String(min);
  el.max = String(max);
  el.value = String(n);
  el.setAttribute('aria-label', title);
  el.onchange = () => attempt(() => change(el.valueAsNumber));
  return el;
}
let dismissChoices: ((restoreFocus?: boolean) => boolean) | undefined;
export function closeChoices(restoreFocus = false): boolean {
  const handled = dismissChoices?.(restoreFocus) ?? false;
  return closeInlineSelect(restoreFocus) || handled;
}
/** Render the list inside the same texture. Chromium popup windows cannot be drawn by Minecraft. */
export function select(
  title: string,
  items: readonly (readonly [string, string])[],
  value: string,
  change: (v: string) => unknown,
) {
  const el = button(
    items.find(([id]) => id === value)?.[1] ?? items[0]?.[1] ?? title,
    show,
    '',
    'choice',
  );
  el.dataset.hudTip = '';
  el.value = value;
  el.dataset.choice = title;
  el.setAttribute('aria-label', title);
  el.setAttribute('aria-haspopup', 'listbox');
  el.setAttribute('aria-expanded', 'false');
  el.append(ic('f078'));
  el.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      show();
    }
  });
  function show() {
    if (el.getAttribute('aria-expanded') === 'true') {
      closeChoices();
      return;
    }
    closeChoices();
    const root = document.getElementById('studio');
    if (!root || !items.length) {
      return;
    }
    const menu = node('div', 'choiceList');
    menu.id = 'studio-options';
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', title);
    el.setAttribute('aria-controls', menu.id);
    el.setAttribute('aria-expanded', 'true');
    const controller = new AbortController(),
      opts = { signal: controller.signal, capture: true };
    // A voice snapshot can redraw the device controls while the list still has focus.
    const trigger = () =>
      el.isConnected
        ? el
        : root.querySelector<HTMLButtonElement>(`[data-choice="${CSS.escape(title)}"]`);
    const close = (dismissChoices = (restoreFocus = false) => {
      const visible = menu.isConnected;
      controller.abort();
      menu.remove();
      el.removeAttribute('aria-controls');
      el.setAttribute('aria-expanded', 'false');
      dismissChoices = undefined;
      if (restoreFocus) {
        trigger()?.focus({ preventScroll: true });
      }
      return visible;
    });
    const choices = items.map(([id, text]) => {
      const option = button(text, () => {
        close(true);
        const current = trigger();
        if (!current || current.value === id) {
          return;
        }
        current.querySelector('.text')!.textContent = text;
        current.value = id;
        return change(id);
      });
      option.setAttribute('aria-selected', String(id === el.value));
      option.setAttribute('role', 'option');
      option.tabIndex = -1;
      return option;
    });
    menu.append(...choices);
    root.append(menu);
    const rect = el.getBoundingClientRect();
    const width = Math.min(innerWidth - 20, Math.max(rect.width, 216));
    const down = innerHeight - rect.bottom,
      above = rect.top > down && down < Math.min(255, menu.scrollHeight + 22);
    menu.style.width = width + 'px';
    menu.style.left = Math.max(10, Math.min(innerWidth - width - 10, rect.right - width)) + 'px';
    menu.style.maxHeight = Math.min(320, (above ? rect.top : down) - 14) + 'px';
    menu.style[above ? 'bottom' : 'top'] =
      (above ? innerHeight - rect.top : rect.bottom) + 4 + 'px';
    const selected = choices.find((c) => c.ariaSelected === 'true') ?? choices[0];
    selected?.focus({ preventScroll: true });
    selected?.scrollIntoView({ block: 'nearest' });
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!menu.contains(e.target as Node) && !el.contains(e.target as Node)) {
          close();
        }
      },
      opts,
    );
    document.addEventListener(
      'focusin',
      (e) => {
        if (!menu.contains(e.target as Node) && e.target !== el) {
          close();
        }
      },
      opts,
    );
    document.addEventListener(
      'scroll',
      (e) => {
        if (e.target !== menu) {
          close();
        }
      },
      opts,
    );
    window.addEventListener('resize', () => close(), opts);
    window.addEventListener('blur', () => close(), { signal: controller.signal });
    menu.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(true);
        return;
      }
      if (e.key === 'Tab') {
        close(true);
        return;
      }
      if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        choices[e.key === 'Home' ? 0 : choices.length - 1]?.focus();
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') {
        return;
      }
      e.preventDefault();
      const next =
        choices.indexOf(document.activeElement as HTMLButtonElement) +
        (e.key === 'ArrowDown' ? 1 : -1);
      choices[(next + choices.length) % choices.length]?.focus();
    });
  }
  return el;
}
export function textInput(title: string, maxLength: number, onSubmit?: (value: string) => unknown) {
  const input = node('input');
  input.type = 'text';
  input.autocomplete = 'off';
  input.placeholder = title;
  input.maxLength = maxLength;
  input.setAttribute('aria-label', title);
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing && onSubmit) {
      e.preventDefault();
      attempt(() => onSubmit(input.value.trim()));
    }
  };
  return input;
}
export function gauge(completed: number, total: number) {
  const percent = Math.max(0, Math.min(100, total ? (100 * completed) / total : 0));
  const inner = node('i');
  inner.style.width = percent + '%';
  return row(node('div', 'road spacer', inner), raw(Math.floor(percent) + '%'));
}
export const faceCache = new Map<string, Promise<string>>();
export const icons: Record<PlayPanel, [string, string]> = {
  voice: ['Voz', 'f025'],
  music: ['Música', 'f001'],
  world: ['Battly Worlds', 'f57d'],
  social: ['Amigos', 'f500'],
  request: ['Invitaciones', 'f0f3'],
  options: ['Ajustes', 'f1de'],
  metrics: ['Rendimiento', 'f201'],
  gallery: ['Capturas', 'f030'],
  map: ['Puntos de encuentro', 'f3c5'],
  stream: ['Compartir partida', 'f03d'],
};
export interface Surface {
  info: StudioInfo;
  controls: PlayControls;
  prefs: OverlayProfile;
  api: WorldsOverlayApi;
  call: PlayOverlayApi['call'];
  snapshot?: WorldsSnapshot;
  preparingLan: boolean;
  menuKey: string;
  status: WorldsVoiceStatus;
  sample: GameSample;
  localPort?: number;
  speakers: Map<string, number>;
  expanded: boolean;
  privateMode: boolean;
  open: (id: PlayPanel, show?: boolean) => void;
  advanced: (tab: 'room' | 'public' | 'voice') => void;
  visible: (id: PlayPanel) => boolean;
  toast: (message: string, force?: boolean) => void;
  face: (name: string) => HTMLElement;
  display: (name: string) => string;
  profile: (value: Partial<OverlayProfile>) => Promise<void>;
  relay: (action: RelayAction, to?: string) => Promise<void>;
  refresh: () => void;
  saveLayout: () => void;
  reset: () => void;
  close: () => void;
}
export interface Widget {
  render: () => void;
  title?: () => string;
  mount?: (body: HTMLElement, header: HTMLElement) => void;
  compact?: (el: HTMLElement) => void;
  world?: (event: WorldsEvent) => void;
  receive?: (event: StudioEvent) => void;
  message?: (message: RelayMessage) => void;
  tick?: () => void;
  onOpen?: (show: boolean) => void;
  dispose?: () => void;
  retain?: () => boolean;
}
export type Modules = Record<PlayPanel, Widget>;
