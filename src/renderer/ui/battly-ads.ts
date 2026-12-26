import { isAdSlot, type AdSlot } from '../../shared/battly-ads';
import { setUiText } from '../i18n/dialog-text';
import { instanceAdPlacement } from './instance-ad';
import './battly-ads.css';

const rotationInterval = 5 * 60_000;
const emptyRetryInterval = 60_000;
const modsAdPositions = new WeakMap<HTMLElement, number>();

export function placeModsAd(slot: HTMLElement): void {
  const cards = slot.parentElement?.querySelectorAll(':scope > .b-mods-mod-item');
  if (!cards?.length) {return;}

  // Keep the first result organic and insert between results when there is room.
  const lastGap = Math.max(1, cards.length - 1);
  const previous = modsAdPositions.get(slot) ?? 0;
  const skipPrevious = lastGap > 1 && previous > 0 && previous <= lastGap;
  let gap = 1 + Math.floor(Math.random() * (lastGap - Number(skipPrevious)));
  if (skipPrevious && gap >= previous) {gap++;}
  modsAdPositions.set(slot, gap);

  if (cards[gap]) {cards[gap].before(slot);}
  else {cards[gap - 1].after(slot);}
  slot.dispatchEvent(new Event('battly:ad-moved'));
}

export function mountBattlyAds(): void {
  const dismissed = new Set<string>();
  for (const slot of document.querySelectorAll<HTMLElement>('[data-ad-slot]')) {
    const placement = slot.dataset.adSlot;
    if (!isAdSlot(placement)) {continue;}
    mountPlacement(slot, placement, dismissed);
  }
}

function mountPlacement(slot: HTMLElement, placement: AdSlot, dismissed: Set<string>): void {
  const surface = slot.closest<HTMLElement>('[data-ad-surface]');
  const placeInstance = placement === 'instances' && surface ? instanceAdPlacement(surface, slot) : null;
  let panelWasActive = false;
  const dialog = slot.closest<HTMLElement>('dialog, .modal[aria-modal="true"]');
  let generation = 0;
  let pending = false;
  let creativeReady = false;
  let visible = false;
  let sent = false;
  let view: string | null = null;
  let creativeKey: string | null = null;
  let previousId: string | undefined;
  let timer: number | undefined;
  let undoTimer: number | undefined;
  let refreshTimer: number | undefined;
  let nextRequest = 0;
  const eligible = () =>
    navigator.onLine &&
    document.body.dataset.accounts === 'ready' &&
    document.body.dataset.battlyPlus !== 'true';
  const inPanel = () => {
    if (dialog?.matches('dialog:not([open]), .modal:not(.is-active), [hidden]')) {return false;}
    if (placement === 'launch') {
      const active = dialog?.hasAttribute('data-modpack-install-dialog')
        ? dialog.hasAttribute('data-launch-ad-active')
        : ['preparing', 'running'].includes(document.body.dataset.launchState ?? '');
      if (!active) {return false;}
    }
    if (surface && (surface.hidden || surface.dataset.adReady === 'false' || !surface.getClientRects().length)) {return false;}
    const panel = slot.closest<HTMLElement>('[data-panel-view]')?.dataset.panelView;
    return dialog ? true : document.body.dataset.panel === (panel || placement);
  };
  const unobscured = () =>
    [...document.querySelectorAll('dialog[open], .modal.is-active[aria-modal="true"]:not([hidden])')]
      .every(open => open.contains(slot));
  const inView = () =>
    eligible() &&
    inPanel() &&
    visible &&
    creativeKey !== null &&
    !dismissed.has(creativeKey) &&
    !slot.hidden &&
    !document.hidden &&
    document.hasFocus() &&
    unobscured();

  const checkVisibility = () => {
    window.clearTimeout(timer);
    if (!view || sent || !inView()) {return;}
    if (Date.now() >= nextRequest) {return;}
    timer = window.setTimeout(async () => {
      if (!view || sent || !inView()) {return;}
      const current = generation;
      sent = true;
      const click = await window.battly.recordBattlyAdView(view).catch(() => null);
      if (click && current === generation) {
        const link = slot.querySelector('a');
        if (link) {link.href = click;}
      }
    }, 1000);
  };

  const refresh = async () => {
    window.clearTimeout(refreshTimer);
    if (!eligible() || (placement === 'launch' && !inPanel())) {
      window.clearTimeout(undoTimer);
      undoTimer = undefined;
      ++generation;
      pending = false;
      view = null;
      creativeKey = null;
      previousId = undefined;
      slot.hidden = true;
      slot.querySelector('video')?.pause();
      slot.replaceChildren();
      nextRequest = 0;
      checkVisibility();
      return;
    }
    const activePanel = inPanel();
    if (activePanel) {placeInstance?.(!panelWasActive);}
    panelWasActive = activePanel;
    if (activePanel && view) {
      slot.hidden = !creativeReady || (creativeKey !== null && dismissed.has(creativeKey));
    }
    if (!activePanel || !unobscured() || document.hidden || pending || undoTimer !== undefined) {
      checkVisibility();
      return;
    }
    const remaining = nextRequest - Date.now();
    if (remaining > 0) {
      refreshTimer = window.setTimeout(() => void refresh(), remaining);
      checkVisibility();
      return;
    }
    pending = true;
    const requested = generation;
    const ad = await window.battly
      .getBattlyAd(placement, document.documentElement.lang, previousId)
      .catch(() => null);
    if (requested !== generation) {return;}
    pending = false;
    if (!eligible() || !inPanel() || !unobscured() || document.hidden) {return;}
    const interval = ad ? rotationInterval : emptyRetryInterval;
    nextRequest = Date.now() + interval;
    refreshTimer = window.setTimeout(() => void refresh(), interval);
    const key = ad ? ad.id || JSON.stringify([ad.target, ad.title]) : null;
    if (ad?.id) {previousId = ad.id;}
    // Keep an already counted impression (and its click URL) if it is the only ad available.
    if (key !== null && key === creativeKey && sent && !slot.hidden) {return;}
    if (creativeKey !== null && key !== null && key !== creativeKey && !dismissed.has(key)) {
      if (placement === 'mods') {placeModsAd(slot);}
      placeInstance?.(true);
    }
    const current = ++generation;
    slot.querySelector('video')?.pause();
    slot.replaceChildren();
    slot.hidden = !ad || (key !== null && dismissed.has(key));
    creativeKey = slot.hidden ? null : key;
    view = slot.hidden ? null : ad?.view ?? null;
    sent = false;
    if (!ad || key === null || slot.hidden) {return;}

    const videoUrl = placement === 'launch' ? ad.video : undefined;
    const layout = ad.layoutType ?? (ad.image ? 'text-image' : 'text-only');
    if (placement === 'launch' && !videoUrl && !ad.image) {
      slot.hidden = true;
      view = null;
      creativeKey = null;
      return;
    }
    slot.dataset.adLayout = videoUrl ? 'video' : placement === 'launch' ? 'image-only' : layout;
    const mediaRequired = slot.dataset.adLayout === 'image-only' || Boolean(videoUrl);
    creativeReady = !mediaRequired;
    slot.hidden = !creativeReady;
    const link = document.createElement('a');
    if (slot.classList.contains('battly-sponsored--mod')) {link.classList.add('b-mods-mod-item');}
    link.href = ad.clickUrl ?? ad.target;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const body = document.createElement('span');
    const badge = document.createElement('small');
    setUiText(badge, 'Patrocinado');
    const title = document.createElement('strong');
    title.textContent = ad.title;
    body.append(badge);
    if (mediaRequired) {
      link.setAttribute('aria-label', [badge.textContent, ad.title].join(' · '));
    } else {
      body.append(title);
    }
    if (layout !== 'image-only' && ad.description) {
      const description = document.createElement('span');
      description.textContent = ad.description;
      body.append(description);
    }
    const showCreative = () => {
      if (current !== generation || !eligible() || dismissed.has(key)) {return;}
      creativeReady = true;
      slot.hidden = false;
      checkVisibility();
    };
    const hideCreative = () => {
      if (current !== generation) {return;}
      view = null;
      creativeKey = null;
      slot.hidden = true;
      slot.replaceChildren();
      checkVisibility();
    };
    let video: HTMLVideoElement | undefined;
    if (videoUrl) {
      video = document.createElement('video');
      video.autoplay = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      video.muted = true;
      video.playsInline = true;
      video.disablePictureInPicture = true;
      video.disableRemotePlayback = true;
      video.preload = 'metadata';
      if (ad.image) {video.poster = ad.image;}
      video.addEventListener('contextmenu', event => event.preventDefault());
      video.addEventListener('loadedmetadata', showCreative, { once: true });
      video.addEventListener('error', hideCreative, { once: true });
      video.src = videoUrl;
      link.append(video);
    } else if (ad.image && (layout !== 'text-only' || placement === 'launch')) {
      const image = document.createElement('img');
      image.alt = '';
      image.referrerPolicy = 'no-referrer';
      image.addEventListener('error', () => {
        if (mediaRequired) {hideCreative();}
        else {image.remove();}
      }, { once: true });
      if (mediaRequired) {
        image.addEventListener('load', showCreative, { once: true });
      }
      image.src = ad.image;
      link.append(image);
    }
    if (!videoUrl) {link.append(body);}
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'battly-sponsored-dismiss';
    const icon = document.createElement('span');
    icon.textContent = '×';
    icon.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'battly-sponsored-dismiss-label';
    setUiText(label, 'Ocultar anuncio');
    close.append(icon, label);
    close.addEventListener('click', () => {
      const restoreFocus = document.activeElement === close;
      dismissed.add(key);
      video?.pause();
      ++generation;
      pending = false;
      view = null;
      creativeKey = null;
      checkVisibility();

      const notice = document.createElement('div');
      notice.className = 'battly-sponsored-feedback';
      const message = document.createElement('span');
      message.setAttribute('role', 'status');
      setUiText(message, 'Anuncio oculto');
      const undo = document.createElement('button');
      undo.type = 'button';
      setUiText(undo, 'Deshacer');
      notice.append(message, undo);
      slot.replaceChildren(notice);
      if (restoreFocus) {undo.focus({ preventScroll: true });}
      undoTimer = window.setTimeout(() => {
        undoTimer = undefined;
        if (document.activeElement === undo) {
          const container = slot.parentElement;
          if (container && !container.hasAttribute('tabindex')) {
            container.tabIndex = -1;
            container.focus({ preventScroll: true });
            container.removeAttribute('tabindex');
          } else {
            container?.focus({ preventScroll: true });
          }
        }
        slot.hidden = true;
        slot.replaceChildren();
        void refresh();
      }, 8000);
      undo.addEventListener('click', () => {
        if (!eligible() || !inPanel() || !unobscured()) {return;}
        window.clearTimeout(undoTimer);
        undoTimer = undefined;
        dismissed.delete(key);
        if (Date.now() >= nextRequest) {
          slot.hidden = true;
          slot.replaceChildren();
          void refresh();
          return;
        }
        creativeKey = key;
        view = ad.view;
        slot.replaceChildren(link, close);
        if (video?.autoplay) {void video.play().catch(() => undefined);}
        // A visible notice is not evidence that the restored creative was visible.
        visible = false;
        observer.unobserve(slot);
        observer.observe(slot);
        if (restoreFocus) {close.focus({ preventScroll: true });}
        void refresh();
      });
    });
    slot.append(link, close);
    checkVisibility();
  };

  const visibilityOptions = { threshold: [0.5], trackVisibility: true, delay: 150 };
  const observer = new IntersectionObserver(([entry]) => {
    visible = Boolean(
      entry &&
      entry.intersectionRatio >= 0.5 &&
      (entry as IntersectionObserverEntry & { isVisible?: boolean }).isVisible !== false,
    );
    checkVisibility();
  }, visibilityOptions);
  observer.observe(slot);
  if (placement === 'mods' || placeInstance) {
    slot.addEventListener('battly:ad-moved', () => {
      visible = false;
      checkVisibility();
      observer.unobserve(slot);
      observer.observe(slot);
    });
  }
  if (placeInstance && surface) {
    new ResizeObserver(() => {
      if (eligible() && inPanel()) {placeInstance();}
    }).observe(surface);
  }
  new MutationObserver(() => void refresh()).observe(document.body, {
    attributes: true,
    attributeFilter: ['data-panel', 'data-accounts', 'data-battly-plus', ...(placement === 'launch' ? ['data-launch-state'] : [])],
  });
  if (surface || dialog) {
    const observer = new MutationObserver(() => void refresh());
    if (surface) {observer.observe(surface, { attributeFilter: ['class', 'hidden', 'style', 'data-ad-ready'] });}
    if (dialog && dialog !== surface) {observer.observe(dialog, { attributeFilter: ['class', 'hidden', 'open', 'data-launch-ad-active'] });}
  }
  document.addEventListener('visibilitychange', () => void refresh());
  document.addEventListener('toggle', () => void refresh(), true);
  window.addEventListener('focus', () => void refresh());
  window.addEventListener('blur', checkVisibility);
  window.addEventListener('online', () => void refresh());
  window.addEventListener('offline', () => void refresh());
  void refresh();
}
