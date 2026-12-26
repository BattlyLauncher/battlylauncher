import { SkinObject } from 'skinview3d';
import {
  BufferGeometry,
  CanvasTexture,
  DirectionalLight,
  HemisphereLight,
  Material,
  Mesh,
  NearestFilter,
  OrthographicCamera,
  Scene,
  SRGBColorSpace,
  WebGLRenderer,
} from 'three';
import type { EmoteItem } from '../../shared/skins/cosmetics';
import { applyEmotePose } from './emote-pose';
import type { EmoteCopy } from './locales/emotes';
import { el, icon } from './parts';
import { createMannequinSkin } from './voxel';

// Each thumbnail is a representative frame of the same gesture as the live preview.
const frames = {
  wave: [770, -0.29, '#60d9ff', 'hand'],
  clap: [570, 0.66, '#98dc9a', 'hands-clapping'],
  bow: [1160, -0.86, '#a7a5ff', 'person'],
  cheer: [485, 0.18, '#ffd059', 'trophy'],
  shuffle: [1110, 0.35, '#f494ce', 'music'],
  spin: [1090, 0.22, '#6fe9d9', 'rotate'],
  robot: [720, -0.34, '#75a9ff', 'robot'],
  heart: [2380, 0, '#ff7899', 'heart'],
  jumpjack: [585, 0.1, '#ffa666', 'star'],
  salute: [940, -0.39, '#75e7c2', 'medal'],
} as const satisfies Partial<Record<keyof EmoteCopy, [number, number, string, string]>>;
function known(id: string): id is keyof typeof frames {
  return Object.hasOwn(frames, id);
}
export function emoteName(item: Pick<EmoteItem, 'id' | 'name'>, t: EmoteCopy) {
  return known(item.id) ? t[item.id] : item.name;
}

const posters = new Map<string, string>();
export function preparePosters(items: readonly EmoteItem[]) {
  const missing = items.filter((item) => known(item.id) && !posters.has(item.id));
  if (!missing.length) {
    return;
  }
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 228;
  const context = canvas.getContext('webgl2', { alpha: true, antialias: true });
  if (!context) {
    return;
  }
  const renderer = new WebGLRenderer({ canvas, context, alpha: true, antialias: true });
  const skin = new SkinObject();
  const scene = new Scene();
  const camera = new OrthographicCamera(-19, 19, 19, -19, 1, 160);
  const texture = new CanvasTexture(createMannequinSkin());
  texture.colorSpace = SRGBColorSpace;
  texture.magFilter = texture.minFilter = NearestFilter;
  texture.generateMipmaps = false;
  skin.map = texture;
  const light = new DirectionalLight(0xfff8ec, 2.1);
  light.position.set(-5, 9, 8);
  scene.add(skin, light, new HemisphereLight(0xffffff, 0xe0e8ff, 2.1));
  try {
    for (const { id, durationMs } of missing) {
      if (!known(id)) {
        continue;
      }
      const [elapsed, angle] = frames[id];
      skin.rotation.y = angle;
      applyEmotePose(skin, id, elapsed, durationMs);
      const center = id === 'bow' ? -11 : id === 'cheer' || id === 'jumpjack' ? -4 : -7;
      camera.position.set(0, center + 6, 80);
      camera.lookAt(0, center, 0);
      renderer.render(scene, camera);
      posters.set(id, canvas.toDataURL());
    }
  } finally {
    skin.traverse((part) => {
      if (!(part instanceof Mesh)) {
        return;
      }
      if (part.geometry instanceof BufferGeometry) {
        part.geometry.dispose();
      }
      if (part.material instanceof Material) {
        part.material.dispose();
      }
    });
    texture.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
  }
}

export function emoteArt(item: EmoteItem) {
  const art = el('span', 'em-art');
  const src = posters.get(item.id);
  const [, , accent, glyph] = known(item.id) ? frames[item.id] : [0, 0, '#83cfff', 'person'];
  art.style.setProperty('--em-accent', accent);
  art.setAttribute('aria-hidden', 'true');
  if (src) {
    const img = el('img', '');
    img.src = src;
    img.draggable = false;
    img.alt = '';
    art.append(img);
  }
  art.append(icon(glyph));
  return art;
}
