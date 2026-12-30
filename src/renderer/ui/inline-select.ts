let nextId = 0;

export function closeInlineSelect(restoreFocus = false): boolean {
  const list = document.querySelector<HTMLElement>('.bw-inline-select-options:popover-open');
  if (!list) {
    return false;
  }
  list.hidePopover();
  if (restoreFocus) {
    list.parentElement
      ?.querySelector<HTMLButtonElement>('.bw-inline-select-trigger')
      ?.focus({ preventScroll: true });
  }
  return true;
}

/** In-window picker: never creates an OS popup behind an always-on-top overlay. */
export function mountInlineSelect(select: HTMLSelectElement): () => void {
  const wrapper = document.createElement('div');
  wrapper.className = 'bw-inline-select';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'bw-inline-select-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  const caption = document.createElement('span');
  caption.className = 'bw-inline-select-caption';
  trigger.append(caption);
  const list = document.createElement('div');
  list.className = 'bw-inline-select-options';
  list.id = `bw-inline-options-${++nextId}`;
  // The DOM top layer escapes drawer clipping and light-dismisses without global listeners.
  list.popover = 'auto';
  trigger.popoverTargetElement = list;
  trigger.style.anchorName = `--${list.id}`;
  list.style.positionAnchor = trigger.style.anchorName;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', select.getAttribute('aria-label') || 'Micrófono');
  trigger.setAttribute('aria-controls', list.id);
  trigger.setAttribute('aria-expanded', 'false');
  list.hidden = true;
  list.addEventListener('beforetoggle', (event) => {
    list.hidden = event.newState === 'closed';
    trigger.setAttribute('aria-expanded', String(!list.hidden));
  });
  wrapper.append(trigger, list);
  select.hidden = true;
  select.after(wrapper);
  const options = (): HTMLButtonElement[] => [
    ...list.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
  ];
  let revision = '';
  const refresh = (): void => {
    // Voice snapshots replace the backing options even when the devices haven't changed.
    const snapshot = JSON.stringify([
      select.disabled,
      select.selectedIndex,
      ...Array.from(select.options, (o) => [o.value, o.textContent, o.disabled]),
    ]);
    if (snapshot === revision) {
      return;
    }
    revision = snapshot;
    if (list.matches(':popover-open')) {
      closeInlineSelect(true);
    }
    caption.textContent =
      select.selectedOptions[0]?.textContent || select.options[0]?.textContent || '';
    trigger.dataset.hudTip = '';
    trigger.setAttribute(
      'aria-label',
      `${select.getAttribute('aria-label') || 'Micrófono'}: ${caption.textContent}`,
    );
    trigger.disabled = select.disabled || ![...select.options].some((option) => !option.disabled);
    list.replaceChildren();
    for (const option of select.options) {
      const item = document.createElement('button');
      item.type = 'button';
      item.tabIndex = -1;
      item.disabled = option.disabled;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(option.selected));
      const label = document.createElement('span');
      label.className = 'bw-inline-select-option-label';
      label.textContent = option.textContent;
      item.append(label);
      item.dataset.hudTip = 'clipped';
      item.addEventListener('click', () => {
        closeInlineSelect(true);
        if (select.value === option.value) {
          return;
        }
        select.value = option.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      list.append(item);
    }
    const enabled = options();
    const active = enabled.find((item) => item.ariaSelected === 'true') ?? enabled[0];
    if (active) {
      active.autofocus = true;
    }
  };
  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (list.hidden) {
        trigger.click();
      }
    }
  });
  list.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') {
      closeInlineSelect(true);
      return;
    }
    const items = options(),
      index = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number | undefined;
    if (event.key === 'ArrowDown') {
      next = Math.min(items.length - 1, index + 1);
    }
    if (event.key === 'ArrowUp') {
      next = Math.max(0, index - 1);
    }
    if (event.key === 'Home') {
      next = 0;
    }
    if (event.key === 'End') {
      next = items.length - 1;
    }
    if (next !== undefined) {
      event.preventDefault();
      items[next]?.focus();
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeInlineSelect(true);
    }
  });
  wrapper.addEventListener('focusout', (event) => {
    if (!wrapper.contains(event.relatedTarget as Node | null) && list.matches(':popover-open')) {
      list.hidePopover();
    }
  });
  select.addEventListener('change', refresh);
  refresh();
  return refresh;
}
