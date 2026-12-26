import { catalogParagraphParts, setUiText } from '../i18n/dialog-text';
import { setUserText } from '../i18n/ui-translator';

const paths = {
  close: 'M6 6l12 12M18 6L6 18',
  arrow: 'M14 4h6v6M20 4L9 15M10 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5',
  display: 'M8 21h8M12 17v4M5 3h14q2 0 2 2v10q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM12 6v8m-3-3 3 3 3-3',
  cube: 'M12 2 3 7v10l9 5 9-5V7L12 2Zm0 20V12l9-5M3 7l9 5m-4.5-7.5 9 5',
  next: 'm9 5 7 7-7 7',
  help: 'M3 14v-2a9 9 0 0 1 18 0v5q0 4-5 4h-3M5 11h1q1 0 1 1v5q0 1-1 1H5q-2 0-2-2v-3q0-2 2-2Zm14 0h-1q-1 0-1 1v5q0 1 1 1h1q2 0 2-2v-3q0-2-2-2Z',
  copy: 'M9 8h10q2 0 2 2v9q0 2-2 2H9q-2 0-2-2v-9q0-2 2-2ZM3 15V5a2 2 0 0 1 2-2h10',
  file: 'M14 2H5v20h14V7l-5-5Zm0 0v6h5M8 12h8M8 16h6',
  upload: 'M4 16v3q0 2 2 2h12q2 0 2-2v-3M12 2v13M6 8l6-6 6 6',
  back: 'M20 12H4M11 5l-7 7 7 7',
  wrench: 'M14 4a6 6 0 0 0-5 8L3 18a2 2 0 0 0 3 3l6-6a6 6 0 0 0 8-7l-4 4-4-4 4-4Z',
  play: 'M6 4v16l13-8Z',
  undo: 'M3 11h11a6 6 0 0 1 0 12M3 11l6-6m-6 6 6 6',
  save: 'M12 3v12M7 10l5 5 5-5M4 16v4h16v-4',
  history: 'M3 11a9 9 0 1 1 2.4 7M3 5v6h6M12 7v5l3 2',
};
type Icon = keyof typeof paths;

export function icon(name: Icon): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const path = document.createElementNS(ns, 'path');
  svg.setAttribute('class', 'cr-ico');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', label?: string) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (label) {
    setUiText(node, label);
  }
  return node;
}

export function literal(text: string) {
  const node = el('bdi');
  setUserText(node, text);
  return node;
}

export function paragraph(source: string) {
  const p = el('p');
  for (const sentence of catalogParagraphParts(source)) {
    if (p.childElementCount) {
      p.append(' ');
    }
    p.append(el('span', '', sentence));
  }
  return p;
}

export function button(
  label: string,
  run: () => void | Promise<void>,
  style = 'cr-btn',
  glyph?: Icon,
) {
  const node = el('button', style);
  node.type = 'button';
  if (glyph) {
    node.append(icon(glyph));
  }
  node.append(el('span', '', label));
  node.onclick = () => {
    void run();
  };
  return node;
}

export function fact(list: HTMLElement, label: string, value?: string | null) {
  if (!value) {
    return;
  }
  const item = el('div');
  const data = el('dd');
  data.append(literal(value));
  item.append(el('dt', '', label), data);
  list.append(item);
}

export function option(
  glyph: Icon | HTMLImageElement,
  title: string,
  description: string,
  action?: HTMLElement,
) {
  const row = el('div', 'cr-row');
  const copy = el('div');
  copy.append(el('h2', '', title));
  if (description) {
    copy.append(paragraph(description));
  }
  row.append(typeof glyph === 'string' ? icon(glyph) : glyph, copy);
  if (action) {
    row.append(action);
  }
  return row;
}
