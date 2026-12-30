// Window-manager tooltips don't appear in the texture sent to Minecraft.
export function mountOverlayHints() {
  const hint = document.createElement('div');
  hint.id = 'hud-hint';
  hint.popover = 'manual';
  hint.setAttribute('aria-hidden', 'true');
  document.body.append(hint);
  let timer: number | undefined;
  let current: HTMLElement | null = null;
  const hide = () => {
    clearTimeout(timer);
    current = null;
    if (hint.matches(':popover-open')) {
      hint.hidePopover();
    }
  };
  function show(event: Event) {
    const target =
      event.target instanceof Element ? event.target.closest<HTMLElement>('[data-hud-tip]') : null;
    if (target === current) {
      return;
    }
    hide();
    if (!target || (event.type === 'focusin' && !target.matches(':focus-visible'))) {
      return;
    }
    current = target;
    timer = window.setTimeout(() => {
      if (
        !target.isConnected ||
        target.closest('[inert]') ||
        !target.checkVisibility({ visibilityProperty: true }) ||
        target.ariaExpanded === 'true'
      ) {
        return;
      }
      const label = target.firstElementChild ?? target;
      if (target.dataset.hudTip === 'clipped' && label.scrollWidth <= label.clientWidth) {
        return;
      }
      hint.textContent = target.ariaDescription || target.ariaLabel || target.textContent;
      if (!hint.textContent) {
        return;
      }
      hint.showPopover({ source: target });
      const box = target.getBoundingClientRect();
      const left = box.left + (box.width - hint.offsetWidth) / 2;
      hint.style.left = Math.max(6, Math.min(innerWidth - hint.offsetWidth - 6, left)) + 'px';
      hint.style.top =
        (box.top > hint.offsetHeight + 12 ? box.top - hint.offsetHeight - 7 : box.bottom + 7) +
        'px';
      timer = window.setTimeout(hide, 3200);
    }, 420);
  }
  document.addEventListener('pointerover', show);
  document.addEventListener('focusin', show);
  for (const type of ['pointerdown', 'keydown', 'scroll', 'blur', 'resize']) {
    window.addEventListener(type, hide, true);
  }
  return hide;
}
