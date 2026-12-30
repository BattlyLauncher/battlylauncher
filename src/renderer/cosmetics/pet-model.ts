import type { CosmeticBox, PetKind, PetColor } from '../../shared/skins/cosmetics';

// Keep these in sync with DragonModel.Scales in the Battly injector.
export const petPalettes = {
  mint: { main: 0x49d5ab, dark: 0x1d877f, belly: 0xb4ffd8, crest: 0xffb954 },
  ember: { main: 0xef6144, dark: 0x983044, belly: 0xffc97e, crest: 0xffdf68 },
  frost: { main: 0x72c6ff, dark: 0x4065aa, belly: 0xd7f8ff, crest: 0x91fbed },
  lilac: { main: 0xb78bff, dark: 0x6949a6, belly: 0xffd5fc, crest: 0xff92bd },
  sun: { main: 0xffbf39, dark: 0xc76a26, belly: 0xffed9b, crest: 0xff8653 },
} as const satisfies Record<PetColor, { main: number; dark: number; belly: number; crest: number }>;

const { sin, cos } = Math;
const INK = 0x202137,
  CREAM = 0xfff0d7,
  ROSE = 0xff909e,
  GOLD = 0xffb335;
const EYE = 0x182439,
  IVORY = 0xfff0cc;

/** PetModel and DragonModel in the injector's model pixels, relative to the paws. */
export function petBoxes(
  kind: PetKind,
  color: PetColor,
  t = 0,
  perch = 0,
  sleep = 0,
  greet = 0,
): CosmeticBox[] {
  const s = petPalettes[color];
  const boxes: CosmeticBox[] = [];
  const scale = 0.8 - 0.21 * perch;
  const flight = 1 - perch;
  const breath = 0.13 * sin(t * ((kind === 'dragon' ? 2.8 : 2.9) - sleep));
  const blink =
    sleep > 0.5 || (kind === 'dragon' ? cos(t * 1.59 + 1.72) : cos(t * 1.53 + 1.26)) > 0.994;
  function box(rgb: number, x: number, y: number, z: number, w: number, h: number, d: number) {
    boxes.push([
      1,
      (x - w / 2) * scale,
      (y - h / 2) * scale,
      (z - d / 2) * scale,
      w * scale,
      h * scale,
      d * scale,
      rgb,
      0,
      0,
    ]);
  }
  function eye(x: number, y: number, z: number, size: number) {
    if (blink) {
      box(INK, x, y + 0.24, z, size, 0.27, 0.16);
    } else {
      box(INK, x, y, z, size, size * 1.16, 0.19);
      box(0xffffff, x + 0.19 * size, y - 0.24 * size, z - 0.12, 0.43 * size, 0.43 * size, 0.1);
      box(s.belly, x - 0.19 * size, y + 0.32 * size, z - 0.12, 0.32 * size, 0.18 * size, 0.1);
    }
  }

  function paws(fox: boolean) {
    const chest = -2.96 + breath + 0.5 * sleep;
    const h = chest - 2.19 + sleep * 1.36 - greet * (0.42 + 0.37 * sin(t * 9));
    box(s.main, 0, chest, 0.73, 4.45, 4.1, 5.34);
    box(CREAM, 0, chest + 0.31, -0.79, 3.15, 3.38, 2.78);
    box(s.belly, 0, chest - 1.03, -1.48, 3.77, 1.28, 1.71);
    for (let d = -1; d <= 1; d += 2) {
      for (let leg = -1; leg <= 1; leg += 2) {
        const stride = d * leg * sin(t * (fox ? 7 : 5)) * flight;
        const wave = d === 1 && leg === -1 ? greet * (1 + 0.4 * sin(t * 12)) : 0;
        const x = d * 1.42 + wave * 0.69,
          z = 1.49 * leg + 0.65 + 0.61 * stride - 1.63 * wave;
        const foot = -0.49 * flight + 0.27 * stride - 0.92 * wave;
        box(fox ? INK : s.main, x, foot - 1.12, z, 1.3, 1.95, 1.42);
        box(fox ? 0x3e3343 : CREAM, x, foot - 0.41, z - 0.28, 1.41, 0.82, 1.66);
      }
    }
    if (fox) {
      foxFace(h);
    } else {
      catFace(h, chest);
    }
    // The fox brush sweeps sideways. The tabby's curled tail flicks just at the tip.
    let x = 0,
      y = chest + 0.39;
    for (let i = 0; i < 7; i++) {
      const sway = sin(t * (fox ? 4.4 : 2.5) - i * 0.38) * (1 - 0.78 * sleep);
      if (fox) {
        x += 0.46 * sway + 0.25 * sleep;
        y -= 0.53 + 0.24 * cos(t * 3 - i * 0.49);
        const size = 3.38 - 0.52 * Math.abs(i - 3);
        box(i < 5 ? s.main : CREAM, x, y, 3.2 + i * 0.97, size, size, 1.49);
      } else {
        x += 0.1 + 0.05 * i * sway;
        y -= i < 2 ? 0.4 : 0.96;
        const z = 3.22 + Math.min(i, 2) * 0.9 - Math.max(0, i - 4) * 0.65;
        box(i === 6 ? CREAM : i % 2 === 0 ? s.main : s.dark, x, y, z, 1.19, 1.32, 1.27);
      }
    }
  }

  function foxFace(h: number) {
    box(s.main, 0, h, -2.61, 6.08, 4.61, 4.66);
    box(CREAM, 0, h + 1.66, -2.87, 5.68, 1.58, 4.44);
    box(CREAM, 0, h + 1.09, -5.39, 2.38, 1.47, 1.72);
    box(INK, 0, h + 0.55, -6.24, 1.12, 0.77, 0.46);
    box(INK, 0, h + 1.13, -6.26, 0.21, 0.5, 0.15);
    for (let d = -1; d <= 1; d += 2) {
      const flick = 0.39 * Math.pow(Math.max(0, cos(t * 3 + d)), 12) * (1 - sleep);
      const ear = h - 2.82 + sleep * 0.75 + flick;
      box(s.dark, d * 2.05, ear, -2.16, 2.01, 1.79, 1.67);
      box(ROSE, d * 2.19, ear - 0.06, -3.03, 1.19, 1.13, 0.14);
      box(0x48374b, d * 2.45, ear - 1.15, -2.02, 1.33, 1.01, 1.52);
      box(0x48374b, d * 2.74, ear - 1.9, -1.87, 0.77, 0.64, 1.14);
      box(CREAM, d * 3.08, h + 0.96, -3.49, 1.32, 1.15, 3.23);
      box(CREAM, d * 3.64, h + 0.45, -3.1, 0.77, 0.68, 2.22);
      box(s.belly, d * 1.87, h - 1.64, -4.95, 0.96, 0.37, 0.16);
      eye(d * 1.83, h - 0.35, -4.96, 1.36);
    }
  }

  function catFace(h: number, chest: number) {
    box(0xe5485e, 0, chest, -1.45, 4.64, 0.75, 2.19);
    box(GOLD, 0, chest + 0.69, -2.67, 0.92, 0.95, 0.56);
    box(INK, 0, chest + 0.85, -2.96, 0.22, 0.39, 0.09);
    box(s.main, 0, h, -2.56, 6.51, 4.76, 4.77);
    box(s.dark, 0, h - 1.87, -4.96, 0.72, 1.21, 0.15);
    box(CREAM, 0, h + 1.42, -4.94, 2.93, 1.34, 0.82);
    box(ROSE, 0, h + 0.84, -5.36, 0.86, 0.59, 0.25);
    box(INK, 0, h + 1.32, -5.36, 0.22, 0.48, 0.14);
    for (let d = -1; d <= 1; d += 2) {
      const ear = h - 2.82 + 0.6 * sleep + 0.21 * sin(t * 4 + d);
      box(INK, d * 0.33, h + 1.57, -5.36, 0.55, 0.19, 0.14);
      box(s.main, d * 2.22, ear, -3.25, 2.05, 1.54, 1.67);
      box(s.main, d * 2.65, ear - 1.05, -3.25, 1.18, 0.81, 1.63);
      box(ROSE, d * 2.36, ear - 0.16, -4.1, 1.13, 1.04, 0.18);
      box(s.dark, d * 1.05, h - 2.05, -4.96, 0.61, 0.8, 0.14);
      for (let i = 0; i < 2; i++) {
        box(INK, d * (3.17 - i * 0.19), h + 0.98 + i * 0.54, -5.04, 2.12, 0.17, 0.24);
        box(s.dark, d * 3.25, h - 0.83 + i * 0.94, -1.14, 0.17, 0.52, 1.83 - i * 0.5);
      }
      eye(d * 1.85, h - 0.19, -4.97, 1.48);
    }
  }

  function owl() {
    const chest = -3.27 + 0.52 * sleep + breath;
    const h = chest - 2.56 + sleep * 1.04 - 0.46 * greet * sin(t * 11);
    const look = 0.46 * sin(t * 2.5) * (1 - sleep);
    box(s.main, 0, chest, 0.49, 5.31, 4.36, 4.68);
    box(CREAM, 0, chest + 0.63, -0.32, 4.19, 3.2, 4.12);
    box(s.dark, 0, chest + 0.21, 3.39, 3.6, 1.37, 2.8);
    box(s.main, look, h, -0.85, 6.72, 4.97, 4.99);
    box(GOLD, look, h + 0.85, -3.85, 1.19, 0.77, 1.12);
    box(0xe6792c, look, h + 1.43, -3.87, 0.62, 0.52, 0.69);
    for (let d = -1; d <= 1; d += 2) {
      const x = look + d * 1.56;
      box(s.dark, look + d * 2.47, h - 2.65, -1.54, 1.77, 1.15, 2.35);
      box(s.dark, look + d * 3.02, h - 3.42, -1.55, 0.81, 0.76, 1.59);
      box(CREAM, x, h, -3.37, 3.07, 3.41, 0.47);
      box(CREAM, x, h, -3.38, 2.38, 4.08, 0.42);
      box(GOLD, x, h, -3.61, 2.57, 2.71, 0.21);
      eye(x, h, -3.72, 1.98);
      box(s.dark, d * 1.28, -1.04 - 0.6 * flight, 0.11, 1.16, 1.87, 1.07);
      for (let i = 0; i < 2; i++) {
        box(GOLD, d * (0.91 + 0.71 * i), -0.39 - 0.6 * flight, -0.52, 0.62, 0.78, 1.91);
        box(s.dark, d * (0.59 + 0.59 * i), chest + 0.83 + 0.64 * i, -2.41, 0.69, 0.36, 0.17);
      }
      // Primaries fan out in flight, then stack down the sides of the chest.
      for (let i = 0; i < 5; i++) {
        const lift = (0.53 + 0.52 * sin(t * 8.6 - i * 0.29)) * flight;
        const spread = d * (2.68 + i * (0.13 + 0.93 * flight));
        const y = chest - 1.22 + i * (0.75 - 0.52 * flight - lift);
        const z = 0.35 + i * 0.43;
        box(i < 2 ? s.main : s.dark, spread, y, z, 1.49, 1.51, 3.69 - 0.31 * i);
        box(i < 2 ? s.belly : s.main, spread, y, z + 1.72, 1.41, 1.32, 1.88);
      }
    }
  }

  function axolotl() {
    const chest = -2.12 + breath + sleep * 0.31;
    const h = chest - 1.03 + sleep * 0.56 - greet * (0.34 + 0.28 * sin(t * 10));
    box(s.main, 0, chest, 0.52, 4.36, 2.93, 6.59);
    box(CREAM, 0, chest + 0.98, 0.51, 3.83, 1.34, 6.49);
    box(s.belly, 0, chest - 1.58, 1.87, 0.61, 1.59, 4.14);
    box(s.belly, 0, h, -2.87, 6.55, 3.92, 4.74);
    box(s.main, 0, h - 1.79, -2.63, 5.92, 0.91, 4.19);
    box(INK, 0, h + 0.92, -5.26, 1.56, 0.26, 0.15);
    for (let d = -1; d <= 1; d += 2) {
      eye(d * 2.12, h - 0.14, -5.28, 1.16);
      box(ROSE, d * 2.43, h + 0.88, -5.27, 1.05, 0.43, 0.14);
      box(INK, d * 0.86, h + 0.7, -5.26, 0.26, 0.31, 0.15);
      for (let leg = -1; leg <= 1; leg += 2) {
        const paddle = sin(t * 6 + d * leg) * flight;
        const z = 0.92 + 1.73 * leg + 0.54 * paddle;
        const y = -0.93 - flight * 0.5 + 0.32 * paddle;
        box(s.main, d * 2.12, y - 0.39, z, 1.21, 1.44, 1.16);
        box(s.belly, d * 2.72, y + 0.55, z - 0.32, 1.45, 0.76, 1.64);
      }
      // Three feathery gill branches hinge back, away from the player's face.
      for (let i = -1; i <= 1; i++) {
        const ripple = 0.23 * sin(5 * t - i + d) * (1 - sleep);
        const x = d * (3.51 + flight * (1.31 + ripple + 0.44 * greet));
        const y = h + i * 1.42 - 0.67 + ripple;
        box(s.dark, d * 3.41, y, -2.79, 0.93, 0.61, 1.13);
        box(s.crest, x, y + i * 0.44, -2.43, 1.12 + flight * 2.26, 0.9, 1.22);
        box(ROSE, x + d * 0.37 * flight, y + i * 0.67, -2.27, 1.39, 1.16, 1.61);
      }
    }
    let x = 0;
    for (let i = 0; i < 6; i++) {
      x += (0.61 - sleep * 0.51) * sin(t * 4.4 - i * 0.64);
      const y = chest - 0.63 - i * 0.11;
      const z = 3.72 + i * 1.08;
      box(s.crest, x, y, z, 0.77, 4.31 - i * 0.46, 1.51);
      box(s.main, x, y, z, 2.63 - i * 0.32, 2.56 - i * 0.34, 1.52);
    }
  }

  function bee() {
    const h = -3.49 + breath + sleep * 0.53 + 0.24 * flight * sin(t * 7.3);
    box(s.main, 0, h, -2.62, 5.85, 5.05, 3.63);
    box(s.belly, 0, h + 1.64, -3.77, 4.27, 1.51, 1.45);
    box(INK, 0, h + 1.24, -4.51, 0.92, 0.26, 0.17);
    for (let i = 0; i < 4; i++) {
      const size = 5.52 - 0.33 * i - 0.31 * i * i * 0.5;
      box(i % 2 === 0 ? 0x493040 : s.main, 0, h, -0.21 + 1.36 * i, size, size - 0.54, 1.42);
    }
    box(INK, 0, h, 4.93, 1.29, 1.32, 1.41);
    box(INK, 0, h, 5.83, 0.67, 0.69, 0.74);
    for (let d = -1; d <= 1; d += 2) {
      eye(d * 1.61, h - 0.18, -4.48, 1.48);
      box(INK, d * 0.53, h + 1.04, -4.51, 0.25, 0.26, 0.17);
      box(ROSE, d * 2.12, h + 1.07, -4.54, 1.1, 0.49, 0.19);
      box(INK, d * 1.45, h - 3.18, -3.39, 0.59, 1.76, 0.59);
      const antenna = (0.26 + 0.32 * greet) * sin(t * 9 + d);
      box(INK, d * 1.84, h - 3.99 + antenna, -3.54, 1.09, 1.31, 0.87);
      box(GOLD, d * 1.92, h - 4.62 + antenna, -3.59, 1.17, 0.81, 1.01);
      for (let i = 0; i < 3; i++) {
        const y = -0.88 - flight * (0.48 + 0.28 * sin(t * 10 - i + d));
        box(INK, d * 1.47, y, -2.09 + i * 1.88, 0.91, 1.76, 1.06);
      }
      const flap = flight * (0.57 + 0.43 * sin(t * 23));
      for (let i = 0; i < 4; i++) {
        const x = d * (1.13 + i * (0.37 + 0.95 * flight - 0.41 * flap));
        const y = h - 2.47 - i * (0.16 + 1.03 * flap);
        const z = 0.44 + i * (0.96 - 0.42 * flight);
        box(0x9bdbef, x, y, z, 1.54, 1.26, i === 3 ? 2.46 : 3.77);
        box(0xe4fcff, x, y - 0.42, z - 0.28, 1.41, 0.67, i === 3 ? 1.68 : 2.71);
      }
    }
  }
  function dragon() {
    const chest = -2.95 + breath + 0.52 * sleep;
    box(s.main, 0, chest, 0.65, 4.7, 4.1, 5.55);
    box(s.belly, 0, chest + 0.78, -0.1, 3.2, 2.85, 4.42);
    box(s.dark, 0, chest - 1.87, 1, 1.5, 0.76, 4);
    for (let i = 0; i < 3; i++) {
      box(s.crest, 0, chest - 2.51, i * 1.49, 0.85, 1.2 - 0.18 * i, 0.95);
    }
    face(chest - 2.32 + sleep * 1.54 - greet * 0.5 * sin(t * 9));
    for (let side = -1; side <= 1; side += 2) {
      for (let foot = -1; foot <= 1; foot += 2) {
        const swing = (1 - perch) * (0.55 + 0.22 * side * foot * sin(6 * t));
        box(s.dark, side * 1.6, -0.87 - swing, 1.52 * foot + swing, 1.28, 1.74, 1.44);
        box(IVORY, side * 1.6, -0.33 - swing, 1.52 * foot + swing - 0.72, 1.02, 0.62, 0.53);
      }
      wing(side, chest);
    }
    tail(chest);
  }

  function face(h: number) {
    box(s.main, 0, h, -2.72, 6, 4.65, 4.83);
    box(s.main, 0, h + 1.13, -5.57, 3.94, 1.59, 1.62);
    box(s.belly, 0, h + 2.11, -5.01, 3.7, 0.85, 2.58);
    box(s.crest, 0, h - 2.47, -1.32, 1.23, 0.95, 2.13);
    for (let side = -1; side <= 1; side += 2) {
      const x = 1.92 * side;
      box(s.dark, x, h - 2.45, -1.65, 1.34, 1.14, 1.75);
      box(IVORY, x, h - 3.23, -1.03, 0.97, 1.15, 1.52);
      box(IVORY, x + 0.19 * side, h - 3.98, -0.28, 0.61, 0.57, 1.12);
      box(s.dark, 3.12 * side, h - 0.64, -1.68, 1.12, 1.53, 2.44);
      box(s.crest, 3.55 * side, h - 1.22, -0.82, 0.59, 0.87, 2.04);
      box(s.dark, 0.96 * side, h + 0.85, -6.39, 0.53, 0.42, 0.16);
      box(s.belly, 2.47 * side, h + 1.03, -5.12, 0.88, 0.54, 0.17);
      box(EYE, x, h + (blink ? 0.16 : -0.46), -5.15, 1.39, blink ? 0.29 : 1.83, 0.21);
      if (!blink) {
        box(0xffffff, x + 0.22, h - 0.86, -5.27, 0.61, 0.64, 0.1);
        box(s.belly, x - 0.24, h + 0.05, -5.27, 0.44, 0.29, 0.1);
      }
    }
  }

  function wing(side: number, chest: number) {
    // The wing wrist trails the elbow; each membrane folds back alongside the spine.
    for (let i = 0; i < 5; i++) {
      const spread = (i + 0.5) * (1.33 - perch * 1.19);
      const lift = (1 - perch) * (0.55 + 0.52 * sin(t * 10.6 - i * 0.29));
      const x = side * (1.91 + spread);
      const y = chest - 0.54 - (i + 1) * lift + Math.max(0, i - 2) * 0.75;
      const z = 0.15 + i * (0.47 + perch * 0.55);
      const width = 1.48 - 0.74 * perch;
      const span = (i === 4 ? 1.65 : i % 2 === 0 ? 3.39 : 4.2) * (1 - 0.5 * perch);
      box(s.dark, x, y, z, width, 1.38, 1.1);
      box(s.crest, x, y + 0.24, z + 0.46 + span / 2, width - 0.03, 1.16, span);
    }
  }

  function tail(chest: number) {
    let sideways = 0,
      height = chest + 0.26;
    for (let i = 0; i < 6; i++) {
      const size = 2.42 - 0.29 * i;
      sideways += (0.48 - 0.36 * sleep) * sin(t * 4 - i * 0.58) + 0.29 * perch;
      height += 0.34 * cos(t * 2.8 - i * 0.6) + 0.47 * perch;
      const depth = 3.45 + 1.15 * i;
      box(i === 5 ? s.crest : s.main, sideways, height, depth, size, size, 1.53);
      if (i % 2 === 0) {
        box(s.dark, sideways, height - size / 2, depth, 0.56, 0.77, 0.81);
      }
    }
  }

  switch (kind) {
    case 'dragon':
      dragon();
      break;
    case 'fox':
    case 'cat':
      paws(kind === 'fox');
      break;
    case 'owl':
      owl();
      break;
    case 'axolotl':
      axolotl();
      break;
    case 'bee':
      bee();
      break;
  }
  if (greet > 0.12) {
    const rise = -11.2 - 2.3 * greet;
    const pixel = 1.04 * greet;
    for (let side = -1; side <= 1; side += 2) {
      box(0xff5d82, side * pixel, rise - pixel, -2, pixel, pixel, pixel);
    }
    box(0xff5d82, 0, rise, -2, pixel * 3, pixel, pixel);
    box(0xff5d82, 0, rise + pixel, -2, pixel, pixel, pixel);
  }
  return boxes;
}
