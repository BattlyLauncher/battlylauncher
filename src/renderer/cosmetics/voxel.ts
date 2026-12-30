import { SkinObject } from 'skinview3d';
import { loadImage, loadSkinToCanvas } from 'skinview-utils';
import {
  BoxGeometry,
  BufferGeometry,
  Material,
  CanvasTexture,
  Color,
  DirectionalLight,
  HemisphereLight,
  InstancedMesh,
  Mesh,
  MeshLambertMaterial,
  NearestFilter,
  Object3D,
  OrthographicCamera,
  Scene,
  SRGBColorSpace,
  WebGLRenderer,
} from 'three';
import type {
  CosmeticBox,
  CosmeticEquipment,
  CosmeticItem,
  CosmeticSlot,
  Pet,
  PetColor,
  PetKind,
} from '../../shared/skins/cosmetics';
import { applyEmotePose, isEmote, type EmoteId } from './emote-pose';
import { petBoxes } from './pet-model';

// Model pixels are measured down from the neck, with the face towards -Z.
function voxel([anchor, x, y, z, w, h, d, rgb, tint, motion]: CosmeticBox, color: number) {
  return {
    anchor,
    x: x + w / 2,
    y: -y - h / 2,
    z: -z - d / 2,
    w,
    h,
    d,
    rgb: tint && color >= 0 ? color : rgb,
    motion,
  };
}
type Voxel = ReturnType<typeof voxel>;

const cardAngles: Record<CosmeticSlot, [number, number]> = {
  hat: [0.54, 0.32],
  face: [0.42, 0.22],
  back: [Math.PI + 0.52, 0.28],
  wings: [0.22, 0.18],
  aura: [0.32, 0.2],
};

function lit(rgb: number, brightness: number) {
  const channel = (shift: number) => Math.min(255, Math.round(((rgb >> shift) & 255) * brightness));
  return (channel(16) << 16) | (channel(8) << 8) | channel(0);
}

// The cards share a CPU raster surface. No per-card WebGL context, camera or render loop.
let surface: CanvasRenderingContext2D | null = null;
export function drawCosmetic(canvas: HTMLCanvasElement, item: CosmeticItem, color = -1): void {
  drawBoxes(canvas, item.boxes, color, ...cardAngles[item.slot]);
}

export function drawPet(canvas: HTMLCanvasElement, kind: PetKind, color: PetColor): void {
  const yaw = kind === 'fox' || kind === 'axolotl' ? 0.62 : 0.42;
  drawBoxes(canvas, petBoxes(kind, color, 0.24), -1, yaw, 0.21);
}

function drawBoxes(
  canvas: HTMLCanvasElement,
  model: readonly CosmeticBox[],
  color: number,
  yaw: number,
  pitch: number,
): void {
  const target = canvas.getContext('2d', { willReadFrequently: true });
  if (!target || !canvas.width || !canvas.height) {
    return;
  }
  target.clearRect(0, 0, canvas.width, canvas.height);
  if (!model.length) {
    return;
  }
  surface ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!surface) {
    return;
  }
  const width = canvas.width * 2;
  const height = canvas.height * 2;
  if (surface.canvas.width !== width) {
    surface.canvas.width = width;
  }
  if (surface.canvas.height !== height) {
    surface.canvas.height = height;
  }
  const pixels = surface.createImageData(width, height);
  const depth = new Float32Array(width * height).fill(-Infinity);
  const cy = Math.cos(yaw),
    sy = Math.sin(yaw);
  const cp = Math.cos(pitch),
    sp = Math.sin(pitch);

  // Orthographic right, up and view axes. Fit the actual projected silhouette.
  const ux = cy,
    uz = sy,
    vx = sy * sp,
    vy = cp,
    vz = -cy * sp;
  const nx = -sy * cp,
    ny = sp,
    nz = cy * cp;
  let left = Infinity,
    bottom = Infinity,
    right = -Infinity,
    top = -Infinity;
  const boxes = model.map((box) => {
    const { x, y, z, w, h, d, rgb } = voxel(box, color);
    const u = ux * x + uz * z,
      v = vx * x + vy * y + vz * z;
    const du = (Math.abs(ux) * w + Math.abs(uz) * d) / 2;
    const dv = (Math.abs(vx) * w + Math.abs(vy) * h + Math.abs(vz) * d) / 2;
    left = Math.min(left, u - du);
    right = Math.max(right, u + du);
    bottom = Math.min(bottom, v - dv);
    top = Math.max(top, v + dv);
    return { x, y, z, w, h, d, rgb, u, v, du, dv };
  });
  const scale = 0.9 * Math.min(width / (right - left), height / (top - bottom));
  const x0 = (width - (left + right) * scale) / 2;
  const y0 = (height + (top + bottom) * scale) / 2;
  for (const box of boxes) {
    const { x, y, z, w, h, d, u, v, du, dv, rgb } = box;
    const x1 = Math.floor(x0 + (u - du) * scale),
      x2 = Math.ceil(x0 + (u + du) * scale);
    const y1 = Math.floor(y0 - (v + dv) * scale),
      y2 = Math.ceil(y0 - (v - dv) * scale);
    const dx = Math.abs(w / nx),
      dy = Math.abs(h / ny),
      dz = Math.abs(d / nz);
    const side = lit(rgb, 0.72),
      lid = lit(rgb, 1.16);
    // Intersect a parallel ray with the three box slabs. A depth buffer handles
    // overlapping boxes (brims, patches, lenses) where painter's order fails.
    for (let row = y1; row < y2; row++) {
      const b = (y0 - row - 0.5) / scale;
      const ty = (y - vy * b) / ny + dy / 2;
      for (let col = x1; col < x2; col++) {
        const a = (col + 0.5 - x0) / scale;
        const tx = (x - ux * a - vx * b) / nx + dx / 2;
        const tz = (z - uz * a - vz * b) / nz + dz / 2;
        const t = Math.min(tx, ty, tz);
        const i = row * width + col;
        if (t <= depth[i] || t < Math.max(tx - dx, ty - dy, tz - dz)) {
          continue;
        }
        depth[i] = t;
        const face = t === ty ? lid : t === tx ? side : rgb;
        pixels.data[4 * i] = face >> 16;
        pixels.data[4 * i + 1] = (face >> 8) & 255;
        pixels.data[4 * i + 2] = face & 255;
        pixels.data[4 * i + 3] = 255;
      }
    }
  }
  surface.putImageData(pixels, 0, 0);
  target.drawImage(surface.canvas, 0, 0, canvas.width, canvas.height);
}

/** Local 64 × 64 skin for the fitting room, including a separate fringe and hood. */
export function createMannequinSkin(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d')!;
  const palette: Record<string, string> = {
    h: '#42252a',
    b: '#673a2d',
    c: '#995035',
    s: '#ffbc87',
    t: '#e59166',
    w: '#f5f6ea',
    e: '#1e3547',
    i: '#39c8cd',
    y: '#ffcc35',
    o: '#e89712',
    n: '#182238',
    d: '#10182a',
    a: '#343f56',
    l: '#54637a',
  };
  const rect = (x: number, y: number, w: number, h: number, color: string) => {
    ctx.fillStyle = palette[color];
    ctx.fillRect(x, y, w, h);
  };
  const patch = (x: number, y: number, pixels: string[]) =>
    pixels.forEach((line, j) => {
      [...line].forEach((key, i) => {
        if (key !== '.') {
          rect(x + i, y + j, 1, 1, key);
        }
      });
    });
  rect(0, 0, 32, 16, 'h');
  rect(16, 0, 8, 8, 't');
  rect(3, 12, 18, 4, 't');
  rect(5, 11, 14, 4, 's');
  patch(8, 8, [
    'bbccbbhb',
    'hbbbsbcb',
    'htssssbh',
    'tsssssst',
    'swessews',
    'swissiws',
    'tsstssst',
    'tttssstt',
  ]);
  rect(40, 0, 8, 8, 'h');
  patch(40, 4, ['.bb.....', '..bb..b.', '.b.cb.bb', 'bcbhbbbc']);
  patch(40, 8, ['bcbhbbbc', '.bbc.b.h', '..b.....']);
  patch(32, 8, ['hbhbbbcb', 'hh.b..bb', '.h.h...h', '.......h']);
  patch(48, 8, ['chbbbcbh', '.b..h.hh', 'h......h']);
  patch(56, 8, ['bhhbbhbh', 'h..bhb.h', '..b..h..']);
  rect(16, 16, 24, 16, 'n');
  patch(20, 20, [
    'yyttttyo',
    'ayyttyya',
    'aoywwyoa',
    'nnynnyan',
    'nnynnyan',
    'nnlnnlan',
    'aannnnaa',
    'nnaaaann',
    'nannnnan',
    'annnnnna',
    'dddddddd',
    'nnnnnnnn',
  ]);
  rect(16, 36, 24, 1, 'y');
  patch(32, 36, ['yyyyyyyy', 'oyyyyyyo', '.oyyyyo.', '..oooo..']);
  for (const [x, y] of [
    [40, 16],
    [32, 48],
  ]) {
    rect(x, y, 16, 16, 'n');
    rect(x, y + 4, 16, 1, 'a');
    rect(x, y + 8, 16, 1, 'y');
    rect(x, y + 12, 16, 1, 'd');
    rect(x, y + 13, 16, 1, 'a');
    rect(x, y + 14, 16, 2, 's');
    rect(x + 8, y, 4, 4, 't');
  }
  for (const [x, y] of [
    [0, 16],
    [16, 48],
  ]) {
    rect(x, y, 16, 16, 'a');
    rect(x, y + 4, 16, 1, 'd');
    rect(x, y + 6, 16, 1, 'n');
    rect(x + 5, y + 9, 2, 1, 'l');
    rect(x, y + 12, 16, 3, 'd');
    rect(x + 4, y + 13, 4, 1, 'y');
    rect(x, y + 15, 16, 1, 'w');
  }
  return canvas;
}

// Wire motion codes. Parts of one solid (e.g. a propeller) move about a common
// pivot, while particles are phase-shifted independently of the array order.
const Motion = {
  Float: 1,
  Flap: 2,
  Pulse: 3,
  Orbit: 4,
  Rise: 5,
  Fall: 6,
  Spark: 7,
  Rotor: 8,
  Sway: 9,
  Fire: 10,
  Glint: 11,
  Drift: 12,
} as const;
function pose(v: Voxel, t: number, node: Object3D, color: Color, wing: boolean) {
  const { x, y, z, w, h, d, rgb, motion } = v;
  node.position.set(x, y, z);
  node.scale.set(w, h, d);
  node.rotation.set(0, 0, 0);
  color.setHex(rgb);
  const phase = x * 1.7 + y * 0.73 + z * 2.3;
  switch (motion) {
    case Motion.Float:
      node.position.y += 0.36 * Math.sin(t * 2.2);
      break;
    case Motion.Pulse:
      color.multiplyScalar(1.05 + 0.32 * Math.sin(t * 3.2));
      break;
    case Motion.Orbit:
    case Motion.Rotor:
      node.rotation.y = (motion === Motion.Orbit ? 1.05 : 6) * t;
      node.position.applyEuler(node.rotation);
      break;
    case Motion.Rise:
    case Motion.Fall: {
      const cycle = t * 0.4 + phase - Math.floor(t * 0.4 + phase);
      node.position.y += (cycle - 0.5) * (motion === Motion.Rise ? 4 : -4);
      node.scale.multiplyScalar(Math.sin(Math.PI * cycle));
      break;
    }
    case Motion.Spark:
      node.scale.multiplyScalar(0.75 + 0.4 * Math.sin(4 * t + phase));
      node.rotation.y = 2 * t;
      break;
    case Motion.Sway:
      node.rotation.z = Math.sin(t * 2) * 0.07;
      node.position.y -= 8;
      node.position.applyEuler(node.rotation);
      node.position.y += 8;
      break;
    case Motion.Fire:
      node.scale.y *= 1 + 0.25 * Math.sin(8 * t + phase);
      node.position.y += (node.scale.y - h) / 2;
      break;
    case Motion.Glint:
      color.multiplyScalar(1 + 0.85 * Math.max(0, Math.sin(t * 3 - x * 0.55)) ** 8);
      break;
    case Motion.Drift:
      // Separate boxes form one outlined bubble or flower. Keep them together.
      node.position.x += Math.sin(t) * 0.55;
      node.position.y += Math.cos(1.6 * t) * 0.75;
      break;
  }
  // Highlights, sparks and flames on a wing follow the same joint as its feathers.
  if (wing || motion === Motion.Flap) {
    const side = Math.sign(x);
    const angle = side * (0.17 + 0.2 * Math.sin(t * 2.5));
    const px = node.position.x - side * 2,
      pz = node.position.z + 3;
    node.position.x = Math.cos(angle) * px + Math.sin(angle) * pz + side * 2;
    node.position.z = Math.cos(angle) * pz - Math.sin(angle) * px - 3;
    node.rotation.y += angle;
  }
  node.updateMatrix();
}

type Layer = { slot: CosmeticSlot; mesh: InstancedMesh; boxes: Voxel[] };
const framing = {
  full: { bottom: -24, top: 9, width: 19, angle: 0.39 },
  face: { bottom: -2, top: 9, width: 14, angle: 0.16 },
  hat: { bottom: -3, top: 9, width: 15, angle: 0.43 },
  back: { bottom: -15, top: 5, width: 19, angle: Math.PI + 0.41 },
  wings: { bottom: -24, top: 12, width: 20, angle: -0.14 },
  aura: { bottom: -24, top: 12, width: 20, angle: 0.26 },
};

// Widths in model pixels include outstretched arms, even when viewed side-on.
// Keep a fixed camera distance for the whole loop to avoid zooming with each step.
const gestureWidth: Record<EmoteId, number> = {
  wave: 30,
  clap: 30,
  bow: 31,
  cheer: 29,
  shuffle: 30,
  spin: 32,
  robot: 32,
  heart: 25,
  jumpjack: 32,
  salute: 27,
};
const bowCenter = 7.5;

interface Playback {
  id: EmoteId;
  durationMs?: number;
  startedAt: number;
  pausedAt?: number;
}

/** One scene and at most one instanced draw per accessory. */
export class CosmeticViewer {
  private readonly scene = new Scene();
  private readonly camera = new OrthographicCamera(-1, 1, 1, -1, 1, 160);
  private readonly skin = new SkinObject();
  private readonly renderer: WebGLRenderer;
  private readonly geometry = new BoxGeometry();
  private readonly material = new MeshLambertMaterial();
  private readonly node = new Object3D();
  private readonly color = new Color();
  private readonly resize = new ResizeObserver(() => this.fit());
  private readonly events = new AbortController();
  private readonly reduced = matchMedia('(prefers-reduced-motion: reduce)');
  private layers: Layer[] = [];
  private pet?: {
    kind: PetKind;
    color: PetColor;
    mesh: InstancedMesh;
    elapsed: number;
    sampled: number;
  };
  private selected: CosmeticSlot | null = null;
  private emote?: Playback;
  private spinning = false;
  private animated = false;
  private motionTime = 0;
  private disposed = false;
  private generation = 0;
  private frame = 0;
  private previous = 0;
  private yaw = framing.full.angle;
  private drag?: { id: number; x: number };

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new WebGLRenderer({ canvas, alpha: true });
    const key = new DirectionalLight(0xfff8ec, 2.15);
    key.position.set(-5, 9, 8);
    const rim = new DirectionalLight(0xb7dfff, 1.65);
    rim.position.set(6, 4, -6);
    this.scene.add(this.skin, key, rim, new HemisphereLight(0xffffff, 0xd0d5ff, 1.75));
    this.skin.rotation.y = this.yaw;
    applyEmotePose(this.skin, null, 0);
    this.setTexture(createMannequinSkin(), 'default');
    this.bindInput();
    this.resize.observe(canvas);
    this.fit();
  }

  private setTexture(source: HTMLCanvasElement, model: 'slim' | 'default'): void {
    const map = new CanvasTexture(source);
    map.colorSpace = SRGBColorSpace;
    map.magFilter = map.minFilter = NearestFilter;
    map.generateMipmaps = false;
    this.skin.map?.dispose();
    this.skin.modelType = model;
    this.skin.map = map;
    this.schedule();
  }

  async loadSkin(url: string, model: 'slim' | 'default'): Promise<void> {
    const generation = ++this.generation;
    const image = await loadImage({ src: url, referrerPolicy: 'no-referrer' });
    if (this.disposed || generation !== this.generation) {
      return;
    }
    const source = document.createElement('canvas');
    loadSkinToCanvas(source, image);
    this.setTexture(source, model);
  }

  wear(items: readonly CosmeticItem[], equipped: CosmeticEquipment): void {
    if (this.disposed) {
      return;
    }
    this.clearLayers();
    this.animated = false;
    for (const item of items) {
      const option = equipped[item.slot];
      if (option?.id !== item.id) {
        continue;
      }
      const voxels = item.boxes.map((box) => voxel(box, option.color));
      this.animated ||= voxels.some((v) => v.motion !== 0);
      for (const anchor of [0, 1]) {
        const boxes = voxels.filter((box) => box.anchor === anchor);
        if (!boxes.length) {
          continue;
        }
        const mesh = new InstancedMesh(this.geometry, this.material, boxes.length);
        mesh.frustumCulled = false;
        // SkinObject centres its torso six pixels below the shoulders.
        mesh.position.y = anchor ? 6 : 0;
        (anchor ? this.skin.body : this.skin.head).add(mesh);
        this.layers.push({ slot: item.slot, mesh, boxes });
      }
    }
    this.fit();
  }

  setPet(pet: Pick<Pet, 'kind' | 'color'> | null): void {
    if (this.disposed) {
      return;
    }
    if (!pet) {
      if (!this.pet) {
        return;
      }
      this.pet.mesh.removeFromParent();
      this.pet.mesh.dispose();
      this.pet = undefined;
    } else if (this.pet?.kind === pet.kind) {
      if (this.pet.color === pet.color) {
        return;
      }
      this.pet.color = pet.color;
      this.pet.sampled = -1;
    } else {
      // The injector reserves 80 boxes, including blinking eyes and the greeting heart.
      const mesh = this.pet?.mesh ?? new InstancedMesh(this.geometry, this.material, 80);
      if (!this.pet) {
        mesh.frustumCulled = false;
        this.scene.add(mesh);
      }
      this.pet = { kind: pet.kind, color: pet.color, mesh, elapsed: 0, sampled: -1 };
    }
    this.fit();
  }

  private posePet(dt: number): boolean {
    const pet = this.pet;
    if (!pet?.mesh.visible) {
      return false;
    }
    const { mesh, kind, color } = pet;
    // Both models turn with the drag, keeping the pet beside the player through a full turn.
    mesh.rotation.y = this.skin.rotation.y - 2 * framing.full.angle;
    pet.elapsed += dt;
    if (pet.elapsed - pet.sampled < 0.033) {
      return false;
    }
    pet.sampled = pet.elapsed;
    const t = pet.elapsed;
    const greet = t < 2.8 ? Math.sin((Math.PI * t) / 2.8) : 0;
    const boxes = petBoxes(kind, color, t, 0, 0, greet);
    mesh.position.y = -16 + 0.81 * Math.sin(t * 3.25) + greet * (3.3 - 1.45 * Math.cos(t * 10));
    mesh.count = boxes.length;
    boxes.forEach((box, i) => {
      pose(voxel(box, -1), t, this.node, this.color, false);
      mesh.setMatrixAt(i, this.node.matrix);
      mesh.setColorAt(i, this.color);
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) {
      mesh.instanceColor.needsUpdate = true;
    }
    return true;
  }

  private fit(): void {
    const { clientWidth: width, clientHeight: height } = this.canvas;
    if (this.disposed || !width || !height) {
      return;
    }
    // Supersampling also avoids MSAA leaking neighbouring texels at skin UV seams.
    const dpr = Math.min(2, Math.max(window.devicePixelRatio || 1, 1.5));
    const w = Math.round(width * dpr),
      h = Math.round(height * dpr);
    if (w !== this.canvas.width || h !== this.canvas.height) {
      this.renderer.setSize(w, h, false);
    }
    const gesture = this.emote?.id;
    const slot = gesture ? null : this.selected;
    const preset = framing[slot ?? 'full'];
    let { top, bottom } = preset;
    let span = preset.width;
    for (const layer of this.layers) {
      if (slot && layer.slot !== slot) {
        continue;
      }
      for (const box of layer.boxes) {
        top = Math.max(top, box.y + box.h / 2 + 1);
        bottom = Math.min(bottom, box.y - box.h / 2 - 1);
        const depth = box.z - (gesture === 'bow' ? bowCenter : 0);
        span = Math.max(span, Math.hypot(2 * Math.abs(box.x) + box.w, 2 * Math.abs(depth) + box.d));
      }
    }
    if (gesture) {
      if (gesture === 'bow') {
        span = Math.max(span, 2 * top + 5);
      }
      if (gesture === 'shuffle' || gesture === 'robot') {
        span += 3;
      }
      if (gesture === 'cheer' || gesture === 'jumpjack') {
        top += 3;
      }
      top = Math.max(top, 10);
      span = Math.max(span, gestureWidth[gesture]);
    }
    let centerX = 0;
    if (this.pet) {
      this.pet.mesh.visible = !slot && !gesture;
      if (this.pet.mesh.visible) {
        // Reserve the entire turning radius of the tail and unfolded wings.
        centerX = 9;
        this.pet.mesh.position.x = span / 2 + centerX;
        span += 2 * centerX;
      }
    }
    const aspect = width / height;
    const size = Math.max(top - bottom, span / aspect) * 0.56;
    const center = (top + bottom) / 2;
    this.camera.top = size;
    this.camera.bottom = -size;
    this.camera.left = -size * aspect;
    this.camera.right = size * aspect;
    this.camera.position.set(centerX, center + (slot === 'hat' ? 13 : 7), 80);
    this.camera.lookAt(centerX, center, 0);
    this.camera.updateProjectionMatrix();
    this.schedule();
  }

  focus(slot: CosmeticSlot | null): void {
    this.selected = slot;
    this.yaw = framing[slot ?? 'full'].angle;
    this.fit();
  }

  rotate(deltaRadians: number): void {
    this.yaw += deltaRadians;
    this.skin.rotation.y = this.yaw;
    this.schedule();
  }

  setSpinning(value: boolean): void {
    this.spinning = value;
    this.schedule();
  }

  setEmote(id: string | null, durationMs?: number, elapsedMs = 0): void {
    if (this.disposed) {
      return;
    }
    if (isEmote(id)) {
      const offset = Number.isFinite(elapsedMs) ? elapsedMs : 0;
      this.emote = { id, durationMs, startedAt: performance.now() - offset };
      if (this.selected) {
        this.selected = null;
        this.yaw = framing.full.angle;
      }
    } else {
      this.emote = undefined;
      applyEmotePose(this.skin, null, 0);
    }
    this.fit();
  }

  setEmotePaused(paused: boolean): void {
    const playback = this.emote;
    if (!playback || this.disposed || paused === (playback.pausedAt !== undefined)) {
      return;
    }
    const now = performance.now();
    if (playback.pausedAt === undefined) {
      playback.pausedAt = now;
    } else {
      playback.startedAt += now - playback.pausedAt;
      playback.pausedAt = undefined;
    }
    this.schedule();
  }

  private bindInput(): void {
    const options = { signal: this.events.signal };
    const canvas = this.canvas;
    canvas.addEventListener(
      'pointerdown',
      (event) => {
        if (!event.isPrimary || event.button !== 0) {
          return;
        }
        canvas.setPointerCapture(event.pointerId);
        this.drag = { id: event.pointerId, x: event.clientX };
      },
      options,
    );
    canvas.addEventListener(
      'pointermove',
      (event) => {
        if (this.drag?.id !== event.pointerId) {
          return;
        }
        this.rotate(
          ((event.clientX - this.drag.x) * Math.PI * 2) / Math.max(240, canvas.clientWidth),
        );
        this.drag.x = event.clientX;
      },
      options,
    );
    canvas.addEventListener(
      'lostpointercapture',
      (event) => {
        if (this.drag?.id === event.pointerId) {
          this.drag = undefined;
        }
      },
      options,
    );
    canvas.addEventListener('webglcontextrestored', () => this.schedule(), options);
    this.reduced.addEventListener('change', () => this.schedule(), options);
    document.addEventListener('visibilitychange', () => this.schedule(), options);
  }

  private schedule(): void {
    if (!this.disposed && !this.frame) {
      this.frame = requestAnimationFrame(this.render);
    }
  }

  private readonly render = (time: number): void => {
    this.frame = 0;
    if (document.hidden || !this.canvas.clientWidth || !this.canvas.clientHeight) {
      return;
    }
    const dt = Math.min(0.06, (time - this.previous) / 1000);
    this.previous = time;
    if (this.spinning && !this.drag) {
      this.yaw += dt * 0.65;
    }
    const diff = this.yaw - this.skin.rotation.y;
    const turn = Math.atan2(Math.sin(diff), Math.cos(diff));
    const easing = !this.reduced.matches && Math.abs(turn) > 0.002;
    this.skin.rotation.y = easing
      ? this.skin.rotation.y + turn * (1 - Math.exp(-14 * dt))
      : this.yaw;
    const playback = this.emote;
    if (playback) {
      const elapsedMs = (playback.pausedAt ?? performance.now()) - playback.startedAt;
      applyEmotePose(this.skin, playback.id, elapsedMs, playback.durationMs);
      // The bow reaches well past the feet. Frame the space ahead of the player
      // as they turn, without moving the actual joints or changing the zoom.
      if (playback.id === 'bow') {
        this.camera.position.x = bowCenter * Math.sin(this.skin.rotation.y);
      }
    }
    const movingGear = this.animated && !this.reduced.matches && playback?.pausedAt === undefined;
    const movingPet = this.pet?.mesh.visible && !this.reduced.matches;
    const petChanged = this.posePet(movingPet ? dt : 0);
    // Match the injector's 33 ms cadence when only the companion is animated.
    if (movingPet && !petChanged && !movingGear && !easing && !this.spinning && !this.drag) {
      this.schedule();
      return;
    }
    if (movingGear) {
      this.motionTime += dt;
    }
    for (const { mesh, boxes, slot } of this.layers) {
      boxes.forEach((v, i) => {
        pose(v, this.motionTime, this.node, this.color, slot === 'wings');
        mesh.setMatrixAt(i, this.node.matrix);
        mesh.setColorAt(i, this.color);
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) {
        mesh.instanceColor.needsUpdate = true;
      }
    }
    this.renderer.render(this.scene, this.camera);
    if (
      easing ||
      this.spinning ||
      movingGear ||
      movingPet ||
      (playback && playback.pausedAt === undefined)
    ) {
      this.schedule();
    }
  };

  private clearLayers(): void {
    for (const layer of this.layers) {
      layer.mesh.removeFromParent();
      layer.mesh.dispose();
    }
    this.layers = [];
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.events.abort();
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    this.clearLayers();
    this.pet?.mesh.dispose();
    this.geometry.dispose();
    this.material.dispose();
    this.skin.map?.dispose();
    this.skin.traverse((part) => {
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
    this.renderer.dispose();
  }
}
