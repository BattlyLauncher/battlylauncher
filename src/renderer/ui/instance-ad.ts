// The same slot owns its impression, dismissal and undo state across searches.
export function replaceInstanceContent(list: HTMLElement, content?: Node): void {
  const slot = list.querySelector<HTMLElement>(':scope > [data-ad-slot="instances"]');
  list.replaceChildren(...(content ? [content] : []));
  if (slot) {
    list.append(slot);
  }
  list.dataset.adReady = String(Boolean(list.querySelector(':scope > [data-instance-card]')));
}

export function instanceAdPlacement(list: HTMLElement, slot: HTMLElement) {
  let previous = 0;
  let gridWidth = -1;
  let columns = 1;
  return (shuffle = false): void => {
    if (list.dataset.adReady !== 'true' || !list.clientWidth) {
      return;
    }
    const cards = list.querySelectorAll<HTMLElement>(':scope > [data-instance-card]');
    if (!cards.length) {
      return;
    }

    // Read the resolved auto-fill tracks so zoom, scrollbars and view changes
    // cannot create implicit columns or leave a hole at the end of a row.
    const width = list.classList.contains('grid-view') ? list.clientWidth : 0;
    if (gridWidth !== width) {
      gridWidth = width;
      slot.style.gridColumn = '';
      columns = width ? getComputedStyle(list).gridTemplateColumns.split(' ').length : 1;
    }
    let span = Math.min(3, columns);
    const gaps: number[] = [];
    for (let gap = 1; gap < cards.length; gap++) {
      if ((gap % columns) + span <= columns) {
        gaps.push(gap);
      }
    }
    if (!gaps.length) {
      // A short row still starts with an instance. Fit the space beside it.
      gaps.push(1);
      span = Math.min(span, Math.max(1, columns - 1));
    }
    if (shuffle || !gaps.includes(previous)) {
      const choices = gaps.length > 1 ? gaps.filter((gap) => gap !== previous) : gaps;
      previous = choices[Math.floor(Math.random() * choices.length)];
    }
    slot.style.gridColumn = `span ${span}`;
    const before = cards[previous - 1];
    if (before.nextElementSibling !== slot) {
      before.after(slot);
      slot.dispatchEvent(new Event('battly:ad-moved'));
    }
  };
}
