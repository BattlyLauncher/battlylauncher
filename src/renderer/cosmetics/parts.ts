import type { CosmeticItem, CosmeticSlot } from '../../shared/skins/cosmetics';
import { drawCosmetic } from './voxel';

export const slots: readonly CosmeticSlot[] = ['hat', 'face', 'back', 'wings', 'aura'];
export const symbols = {
  all: 'grip',
  hat: 'hat-wizard',
  face: 'glasses',
  back: 'shield-halved',
  wings: 'feather-pointed',
  aura: 'wand-magic-sparkles',
};

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
  const node = document.createElement(tag);
  node.className = cls;
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

export function icon(name: string) {
  const node = el('i', 'fa-solid fa-' + name);
  node.setAttribute('aria-hidden', 'true');
  return node;
}

export function button(
  cls: string,
  label: string,
  action: () => void,
  symbol?: string,
  compact = false,
) {
  const node = el('button', cls);
  node.type = 'button';
  if (symbol) {
    node.append(icon(symbol));
  }
  if (!compact) {
    node.append(el('span', '', label));
  } else {
    node.title = label;
    node.setAttribute('aria-label', label);
  }
  node.addEventListener('click', action);
  return node;
}

export function coin(amount: string) {
  const value = el('span', 'cos-money');
  value.append(el('span', 'cos-coin'), document.createTextNode(amount));
  return value;
}

// Reusing one raster surface avoids keeping a graphics context per card. Static images also
// survive Chromium discarding hidden canvas buffers when switching to the wallet or resizing.
let raster: HTMLCanvasElement | undefined;
const originals = new WeakMap<CosmeticItem, string>();
export function thumbnail(item: CosmeticItem, color = -1) {
  const image = el('img', 'cos-model');
  image.alt = '';
  image.draggable = false;
  let url = color === -1 ? originals.get(item) : undefined;
  if (!url) {
    if (!raster) {
      raster = document.createElement('canvas');
      raster.width = 240;
      raster.height = 170;
    }
    drawCosmetic(raster, item, color);
    url = raster.toDataURL();
    if (color === -1) {
      originals.set(item, url);
    }
  }
  image.src = url;
  return image;
}

export function itemArt(item: CosmeticItem, color = -1) {
  const art = el('span', 'cos-art');
  art.dataset.tier = item.rarity;
  art.append(thumbnail(item, color));
  return art;
}

export function pressed(node: HTMLElement, value: boolean) {
  node.setAttribute('aria-pressed', String(value));
}
