import { supportLauncherAction, supportPanel, type SupportLauncherPointer, type SupportLauncherSnapshot, type SupportMirrorCommand } from '../../shared/social/support-launcher';

const selectors = {
  music: '[data-music-title]',
  social: '[data-social-count]',
  home: '[data-home-news-title], [data-string-id="home.status"]',
  mods: '.b-mods-mod-item .b-mod-project-title',
  news: '[data-news-slide]:not([hidden]) :is(h1,h2,h3)',
  servers: '.b-servers-menu-list [data-server-tab], [data-string-id="servers.createServer"]',
};
function visible(element: HTMLElement): boolean {
  return !element.closest('[hidden]') && element.getClientRects().length > 0;
}
function labelText(item: HTMLElement): string {
  return (item.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}
function sharedName(item: HTMLElement): string {
  const name = labelText(item);
  return /[\\/]|(?:^|\s)[a-z]:|@|(?:bearer|password|token)\s*[:=]/i.test(name) ? '' : name;
}
const librarySelectors = { play: '[data-play-dialog]', instances: '[data-instances-dialog]', downloads: '[data-download-dialog]' };
const publicDownloadLabels = '[data-download-loaders] .texto, [data-download-vanilla-type-panel] label .texto, [data-download-versions] label .texto, [data-download-loader-versions] label .texto, [data-download-labymod-versions] label .texto, [data-download-battly-client-versions] label .texto';
function chooseCatalogItem(element: HTMLElement): HTMLInputElement | null {
  return element.closest('label')?.querySelector<HTMLInputElement>('input[type=radio]:is([name=download-loader],[name=download-vanilla-type],[name=download-version],[name=download-loader-version]):not(:disabled)') || null;
}
function sharedView(): SupportLauncherSnapshot {
  const panel = document.body.dataset.panel;
  const hidden: SupportLauncherSnapshot = { panel: null, items: [], previous: false, next: false };
  const accounts = panel === 'settings' && document.querySelector<HTMLElement>('[data-settings-view="accounts"].is-active');
  if (!accounts && !supportPanel(panel)) {return hidden;}
  const overlays = [...document.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"], .modal.is-active, input[type="password"]')].filter(visible);
  if (overlays.length > 1) {return hidden;}
  const overlay = overlays[0];
  if (accounts) {
    return !overlay && visible(accounts) ? { panel: 'accounts', items: [], previous: false, next: false } : hidden;
  }
  if (!supportPanel(panel) || panel === 'accounts' || panel === 'worlds') {return hidden;}
  if (overlay?.matches('dialog.bw-dialog[open]')) {
    return { panel: 'worlds', items: [], previous: false, next: false };
  }
  const modDetail = panel === 'mods' && overlay?.matches('dialog[data-mod-detail-dialog][open]') ? overlay : null;
  if (overlay && !modDetail) {
    if (overlay.matches('[data-launch-dialog], [data-instance-launch-dialog]')) {
      const meter = overlay.querySelector<HTMLProgressElement>('[data-launch-progress],[data-instance-launch-progress]');
      if (!meter) {return hidden;}
      const state = document.body.dataset.launchState || 'preparing';
      const percent = meter.hasAttribute('value') && meter.max > 0 ? Math.round(meter.value * 100 / meter.max) : null;
      return { panel: 'downloads', items: [], previous: false, next: false, transfer: {
        state: ['preparing','running','exited','ready','failed'].includes(state) ? state : 'preparing', percent,
      } };
    }
    if (overlay.matches(librarySelectors.play)) {
      return { panel: 'play', items: [], previous: false, next: false };
    }
    if (overlay.matches(librarySelectors.instances)) {
      const items = [...overlay.querySelectorAll<HTMLElement>('[data-instance-card]')].filter(visible).map(card => {
        const name = card.querySelector<HTMLElement>('.card-header-title > span:first-child');
        const version = card.querySelector<HTMLElement>('.instance-version-badge');
        return [name && visible(name) && sharedName(name), version && visible(version) && sharedName(version)].filter(Boolean).join(' · ');
      }).filter(Boolean).slice(0, 24);
      return { panel: 'instances', items, previous: false, next: false };
    }
    if (overlay.matches(librarySelectors.downloads)) {
      const nodes = [...overlay.querySelectorAll<HTMLElement>(publicDownloadLabels)].filter(visible).slice(0, 24);
      const back = overlay.querySelector<HTMLButtonElement>('[data-download-back]');
      return { panel: 'downloads', items: nodes.map(sharedName).filter(Boolean),
        catalogChoices: nodes.filter(item => chooseCatalogItem(item)).map(sharedName).filter(Boolean),
        previous: Boolean(back && visible(back) && !back.disabled), next: false };
    }
    return hidden;
  }
  if (panel === 'instances' || panel === 'downloads' || panel === 'play') {return hidden;}
  const root = document.querySelector<HTMLElement>('[data-panel-view="' + panel + '"]');
  if (!root || !visible(root)) {return { panel: null, items: [], previous: false, next: false };}
  if (modDetail && visible(modDetail)) {
    const title = modDetail.querySelector('[data-mod-detail-title]')?.textContent?.trim().slice(0, 120) || '';
    const description = modDetail.querySelector('[data-mod-detail-description]')?.textContent?.trim().slice(0, 450) || '';
    return { panel, items: [], previous: false, next: false, detail: { title, description } };
  }
  const items = [...root.querySelectorAll<HTMLElement>(selectors[panel])].filter(visible)
    .map(labelText).filter(Boolean).slice(0, 24);
  const canStep = (next: boolean): boolean => {
    const selector = pageControl(panel, next);
    const button = selector && root.querySelector<HTMLButtonElement>(selector);
    return Boolean(button && visible(button) && !button.disabled);
  };
  return { panel, items, previous: canStep(false), next: canStep(true) };
}
function pageControl(panel: string, next: boolean): string {
  if (panel === 'news') {return next ? '[data-news-next]' : '[data-news-back]';}
  if (panel === 'mods') {return next ? '[data-mod-page="next"], #nextPage' : '[data-mod-page="previous"], #prevPage';}
  return '';
}
const sharedControls = {
  social: 'button[data-social-scope], button[data-worlds-open]',
  accounts: '',
  music: 'button[data-music-featured], button[data-panel="home"]',
  play: 'button[data-play-close], button[data-play-sort-toggle]',
  worlds: 'button[data-tab], button[data-close]',
  home: '[data-instances-open], [data-downloads-open], button[data-panel="social"]',
  mods: '[data-mod-reset], .b-mods-mod-item .b-mod-project-title, [data-mod-page], #nextPage, #prevPage',
  news: '[data-news-next], [data-news-back]',
  servers: 'button[data-server-tab="general"], button[data-server-tab="resources"]',
  instances: '[data-instances-close], [data-instances-list-view], [data-instances-grid-view], button[data-instances-sort-toggle]',
  downloads: '[data-download-back], [data-download-close]',
};

function useSharedPointer(state: SupportLauncherSnapshot, action: SupportLauncherPointer): boolean {
  if (!state.panel || state.transfer) {return false;}
  const selector = state.panel === 'accounts' ? '[data-settings-view="accounts"].is-active' :
    state.panel === 'worlds' ? 'dialog.bw-dialog[open]' :
    state.detail ? 'dialog[data-mod-detail-dialog][open]' :
    state.panel === 'instances' || state.panel === 'downloads' || state.panel === 'play' ? librarySelectors[state.panel] :
    '[data-panel-view="' + state.panel + '"]';
  const root = document.querySelector<HTMLElement>(selector);
  const hit = document.elementFromPoint(action.x * innerWidth / 1000, action.y * innerHeight / 1000);
  if (!hit || !root) {return false;}
  // The mounted home template and the shell use different bars. Never click through a dialog.
  if (action.pointer === 'click' && !state.detail && !['downloads', 'instances', 'worlds', 'accounts', 'play'].includes(state.panel)) {
    const control = hit.closest<HTMLElement>('button:not(:disabled,[aria-disabled="true"]), a[role="button"][data-panel="news"]');
    if (control && visible(control) && (
      ((control.closest('[data-backend-bottom-bar]') || (state.panel === 'home' && root.contains(control) && control.closest('[data-bottom-bar]'))) &&
        control.matches('[data-more-options],[data-panel="music"],[data-play-open],[data-instances-open],[data-downloads-open],[data-servers-options],[data-worlds-open],[data-panel="mods"],[data-panel="servers"],[data-panel="news"]')) ||
      (root.contains(control) && control.matches('[data-panel="home"]'))
    )) {
      control.click();
      return true;
    }
  }
  if (!root.contains(hit)) {return false;}
  if (action.pointer === 'scroll') {
    for (let element = hit instanceof HTMLElement ? hit : hit.parentElement; element && root.contains(element); element = element.parentElement) {
      if (element.scrollHeight > element.clientHeight && /^(?:auto|scroll)$/.test(getComputedStyle(element).overflowY)) {
        element.scrollBy({ top: action.delta, behavior: 'instant' });
        return true;
      }
    }
    return false;
  }
  const controls = state.detail ? '[data-mod-detail-close], button[data-mod-detail-tab]' : sharedControls[state.panel];
  const target = controls && hit.closest<HTMLElement>(controls);
  if (target && root.contains(target) && !target.matches(':disabled,[aria-disabled="true"]')) {
    target.click();
    return true;
  }
  if (state.panel === 'mods' && !state.detail && !hit.closest('button,a,input,select,textarea')) {
    const card = hit.closest<HTMLElement>('.b-mods-mod-item');
    if (card && root.contains(card)) { card.click(); return true; }
  }
  if (state.panel !== 'downloads') {return false;}
  const label = hit.closest('label');
  const choice = label?.querySelector<HTMLElement>(publicDownloadLabels);
  const button = choice && root.contains(choice) ? chooseCatalogItem(choice) : null;
  if (!button) {return false;}
  button.click();
  return true;
}

export function mountSupportLauncher(navigate: (panel: string) => Promise<void>): void {
  let stream = '', previous = '', timer: ReturnType<typeof setTimeout> | undefined;
  const send = (request?: string, error?: string): void => {
    if (!stream) {return;}
    const state = sharedView();
    const signature = JSON.stringify(state);
    if (!request && signature === previous) {return;}
    if (!request) {previous = signature;}
    window.battly.publishSupportLauncher(stream, state, request, error);
  };
  const observer = new MutationObserver(() => {
    if (!sharedView().panel) {
      clearTimeout(timer);
      timer = undefined;
      send();
      return;
    }
    if (!timer) {timer = setTimeout(() => { timer = undefined; send(); }, 50);}
  });
  const stop = (): void => {
    observer.disconnect(); clearTimeout(timer); timer = undefined; previous = ''; stream = '';
  };
  const receive = async ({ type, id, action, request, panel }: SupportMirrorCommand): Promise<void> => {
    if (type === 'start') {
      stop();
      stream = id;
      observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true,
        attributeFilter: ['data-panel', 'open', 'hidden', 'class', 'disabled', 'value', 'max', 'data-download-page', 'data-launch-state', 'style'] });
      send();
      return;
    }
    if (!stream || id !== stream) {return;}
    if (type === 'stop') { stop(); return; }
    if (type === 'inspect') { send(request); return; }
    const before = sharedView();
    if (!before.panel || !supportLauncherAction(action)) { send(request, 'remote_launcher_private'); return; }
    if (typeof action === 'object' && 'pointer' in action) {
      const applied = panel === before.panel && useSharedPointer(before, action);
      send(request, applied ? undefined : 'remote_launcher_control_unavailable');
      return;
    }
    try {
      if (before.transfer) {throw Error();}
      const library = before.panel === 'instances' || before.panel === 'downloads' || before.panel === 'play' ? before.panel : null;
      if (action === 'back-downloads') {
        if (before.panel !== 'downloads' || !before.previous) {throw Error();}
        document.querySelector<HTMLButtonElement>('[data-download-dialog] [data-download-back]')?.click();
      } else if (typeof action === 'object' && 'catalog' in action) {
        if (before.panel !== 'downloads' || !before.catalogChoices?.includes(action.catalog)) {throw Error();}
        const match = [...document.querySelectorAll<HTMLElement>(publicDownloadLabels)].filter(item => visible(item) && sharedName(item) === action.catalog);
        if (match.length !== 1) {throw Error();}
        chooseCatalogItem(match[0])?.click();
      } else if (before.detail) {
        if (action !== 'close-mod') {throw Error();}
        document.querySelector<HTMLDialogElement>('dialog[data-mod-detail-dialog][open]')?.close();
      } else if (typeof action === 'object') {
        if (before.panel !== 'mods' || !before.items.includes(action.mod)) {throw Error();}
        const matches = [...document.querySelectorAll<HTMLElement>('[data-panel-view="mods"] .b-mods-mod-item .b-mod-project-title')]
          .filter(item => visible(item) && item.textContent?.trim() === action.mod);
        if (matches.length !== 1) {throw Error();}
        matches[0].closest<HTMLElement>('.b-mods-mod-item')?.click();
      } else if (supportPanel(action)) {
        if (before.panel === 'worlds' && action !== 'worlds') {
          document.querySelector<HTMLDialogElement>('dialog.bw-dialog[open]')?.close();
        }
        if (before.panel !== action) {
          if (library) {
            const close = document.querySelector<HTMLButtonElement>(librarySelectors[library] + (library === 'instances' ? ' button[data-instances-close]' : library === 'play' ? ' button[data-play-close]' : ' button[data-download-close]'));
            if (!close) {throw Error();}
            close.click();
          }
          if (action === 'instances' || action === 'downloads') {
            const open = document.querySelector<HTMLButtonElement>(action === 'instances' ? '[data-instances-open]' : '[data-downloads-open]');
            if (!open || open.disabled) {throw Error();}
            open.click();
          } else if (action === 'accounts') {
            await navigate('settings');
            document.querySelector<HTMLButtonElement>('[data-settings-tab="accounts"]')?.click();
          } else if (action === 'worlds') {
            await navigate('social');
            document.querySelector<HTMLButtonElement>('[data-panel-view="social"] [data-worlds-open]')?.click();
          } else {await navigate(action);}
        }
      }
      else {
        const next = action.startsWith('next-');
        if (!action.endsWith('-' + before.panel) || !(next ? before.next : before.previous)) {throw Error();}
        const root = document.querySelector('[data-panel-view="' + before.panel + '"]');
        root?.querySelector<HTMLButtonElement>(pageControl(before.panel, next))?.click();
      }
      if (id === stream) {send(request);}
    } catch { if (id === stream) {send(request, 'remote_launcher_unavailable');} }
  };
  const unsubscribe = window.battly.onSupportLauncher((command) => {
    void receive(command).catch(() => undefined);
  });
  window.addEventListener('beforeunload', () => { stop(); unsubscribe(); }, { once: true });
}
