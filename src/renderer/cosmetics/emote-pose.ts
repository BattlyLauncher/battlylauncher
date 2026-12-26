import type { SkinObject } from 'skinview3d';

const durations = {
  wave: 2600,
  clap: 3000,
  bow: 2600,
  cheer: 3200,
  shuffle: 4600,
  spin: 3200,
  robot: 4400,
  heart: 3300,
  jumpjack: 3600,
  salute: 2600,
};

export type EmoteId = keyof typeof durations;

export function isEmote(id: string | null): id is EmoteId {
  return id !== null && Object.hasOwn(durations, id);
}

const { sin, cos } = Math;
const tau = Math.PI * 2;

function smooth(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

function snap(beat: number): number {
  const n = Math.floor(beat);
  return ((n & 1) === 0 ? 1 : -1) * (2 * smooth((beat - n) / 0.26) - 1);
}

function bump(beat: number): number {
  return smooth(1 - 5.7 * Math.abs(beat - Math.round(beat)));
}

/** Sample the injector's EmotePose.java on the model's six joints, leaving the viewer yaw alone. */
export function applyEmotePose(
  skin: SkinObject,
  id: string | null,
  elapsedMs: number,
  durationMs?: number,
): void {
  const known = isEmote(id);
  const period =
    durationMs && durationMs > 0 && Number.isFinite(durationMs)
      ? durationMs
      : known
        ? durations[id]
        : 1;
  const t = known && Number.isFinite(elapsedMs) ? (Math.max(0, elapsedMs) % period) / 1000 : 0;
  const blend = smooth(t / 0.3) * smooth((period / 1000 - t) / 0.34);
  let shift = 0,
    lift = 0,
    hips = 0;
  let pitch = 0,
    yaw = 0,
    roll = 0,
    nod = 0,
    look = 0,
    tilt = 0;
  let rightArm = 0,
    rightSwing = 0,
    rightSpread = 0.08;
  let leftArm = 0,
    leftSwing = 0,
    leftSpread = -0.08;
  let rightLeg = 0,
    rightKick = 0,
    leftLeg = 0,
    leftKick = 0;

  switch (id) {
    case 'wave': {
      const sweep = sin((t - 0.32) * tau * 1.65);
      rightArm = -2.68 + 0.09 * cos(t * tau * 1.65);
      rightSpread = -0.48 + 0.36 * sweep;
      leftArm = 0.14;
      yaw = -0.13;
      roll = 0.06;
      tilt = 0.13 + 0.035 * sweep;
      look = 0.12;
      nod = 0.09 * sin(t * tau);
      break;
    }
    case 'clap': {
      const open = smooth((0.5 + 0.5 * cos((t - 0.34) * tau * 2.15) - 0.08) / 0.92);
      rightArm = leftArm = -1.36 + 0.2 * open;
      rightSwing = -0.43 + 0.85 * open;
      leftSwing = -rightSwing;
      pitch = 0.05 * (1 - open);
      nod = 0.05 + 0.13 * (1 - open);
      break;
    }
    case 'bow': {
      const bend = smooth((t - 0.18) / 0.7) * smooth((2.35 - t) / 0.77);
      pitch = 1.02 * bend;
      nod = pitch + 0.24 * bend;
      rightArm = -0.93 + 0.37 * bend;
      rightSwing = -1.12;
      rightSpread = 0;
      leftArm = 0.15 + 0.72 * bend;
      leftSpread = -0.18;
      break;
    }
    case 'cheer': {
      const pump = 0.5 - 0.5 * cos((t - 0.1) * tau * 1.3);
      const hop = pump * pump;
      lift = 2.45 * hop;
      rightArm = leftArm = -2.09 - 0.77 * pump;
      rightSpread = -0.58;
      leftSpread = 0.58;
      rightLeg = -0.18 * hop;
      leftLeg = 0.36 * hop;
      nod = -0.12 - 0.19 * pump;
      tilt = 0.09 * sin(t * tau * 0.65);
      break;
    }
    case 'shuffle': {
      const beat = t * tau * 1.13;
      const step = sin(beat),
        swing = cos(beat);
      shift = 1.65 * swing;
      lift = 0.86 * step * step;
      roll = -0.14 * swing;
      yaw = 0.29 * step;
      tilt = -0.11 * swing;
      look = -0.19 * step;
      nod = 0.09 + 0.08 * cos(beat * 2);
      rightArm = -0.49 + 0.62 * step;
      leftArm = -0.49 - 0.62 * step;
      rightSpread = 0.43 - 0.21 * swing;
      leftSpread = -0.43 - 0.21 * swing;
      rightLeg = -0.75 * step;
      leftLeg = 0.75 * step;
      rightKick = 0.11 + 0.2 * swing;
      leftKick = -0.11 + 0.2 * swing;
      break;
    }
    case 'spin': {
      const phase = smooth((t - 0.4) / 2.3);
      const open = sin(phase * Math.PI);
      // Return to zero at the end so blending back to idle never rewinds the turn.
      yaw = hips = tau * (phase > 0.5 ? phase - 1 : phase);
      look = 0.26 * open;
      nod = -0.14 * open;
      rightArm = leftArm = -1.35;
      rightSpread = leftSpread = 0;
      rightSwing = 1.46;
      leftSwing = -1.46;
      leftLeg = 0.6 * open;
      lift = 0.63 * open;
      break;
    }
    case 'robot': {
      const beat = t / 0.46;
      const side = snap(beat),
        arms = snap(beat - 0.22),
        feet = snap(beat - 0.42);
      shift = 1.2 * side;
      look = -0.55 * snap(beat + 0.2);
      yaw = 0.3 * side;
      roll = 0.08 * side;
      rightArm = -0.93 - 0.84 * arms;
      leftArm = -0.93 + 0.84 * arms;
      rightSpread = 0.27;
      leftSpread = -0.27;
      rightLeg = -0.43 * Math.max(0, feet);
      leftLeg = 0.43 * Math.min(0, feet);
      break;
    }
    case 'heart': {
      const beat = (t - 0.46) * 1.06;
      const pulse = bump(beat) + 0.58 * bump(beat - 0.25);
      const offer = smooth((t - 1.8) / 0.6);
      rightArm = leftArm = -1.12 - 0.19 * pulse - 0.38 * offer;
      rightSwing = -0.48 + 0.06 * offer;
      leftSwing = -rightSwing;
      rightSpread = leftSpread = 0;
      nod = 0.27 - 0.18 * offer - 0.1 * pulse;
      tilt = 0.16 * sin(t * 2);
      pitch = 0.06 * offer;
      break;
    }
    case 'jumpjack': {
      const jump = 0.5 - 0.5 * cos(((t - 0.18) * tau) / 0.81);
      lift = 2.12 * jump;
      rightSpread = 0.09 + 2.62 * jump;
      leftSpread = -rightSpread;
      rightKick = 0.54 * jump;
      leftKick = -rightKick;
      nod = 0.08 - 0.26 * jump;
      break;
    }
    case 'salute': {
      const hold = smooth((t - 0.13) / 0.28) * smooth((2.42 - t) / 0.3);
      rightArm = -1.15 - 1.31 * hold;
      rightSwing = -0.33 * hold;
      rightSpread = 0.28 * (1 - hold);
      leftSpread = -0.025;
      nod = -0.1 + 0.26 * smooth((t - 1.35) / 0.18) * smooth((1.91 - t) / 0.29);
      look = 0.13 * hold;
      break;
    }
  }

  // Minecraft faces -Z with +Y down. Rotating that basis by π around X negates
  // the Y/Z components of both positions and angles. Joints use the ZYX order.
  const cy = cos(yaw),
    sy = sin(yaw),
    cz = cos(roll),
    sz = sin(roll);
  const cx = cos(pitch),
    sx = sin(pitch);
  const downX = cz * sy * sx - sz * cx;
  const downY = sz * sy * sx + cz * cx;
  const downZ = cy * sx;
  const hipY = 12 - lift;
  const rest = 1 - blend;
  skin.head.rotation.set(nod * blend, -(hips + look) * blend, -tilt * blend, 'ZYX');
  skin.head.position.set(
    (shift - 12 * downX) * blend,
    (12 * downY - hipY) * blend,
    12 * downZ * blend,
  );
  skin.body.rotation.set(pitch * blend, -yaw * blend, -roll * blend, 'ZYX');
  // SkinObject centres its torso six pixels below the neck.
  skin.body.position.set(0, -6, 0).applyEuler(skin.body.rotation).add(skin.head.position);
  const x = shift - 10 * downX,
    y = 10 * downY - hipY;
  skin.rightArm.position.set(
    (x - 5 * cy * cz) * blend - 5 * rest,
    (y + 5 * cy * sz) * blend - 2 * rest,
    (10 * downZ - 5 * sy) * blend,
  );
  skin.leftArm.position.set(
    (x + 5 * cy * cz) * blend + 5 * rest,
    (y - 5 * cy * sz) * blend - 2 * rest,
    (10 * downZ + 5 * sy) * blend,
  );
  skin.rightArm.rotation.set(
    rightArm * blend,
    -(hips + rightSwing) * blend,
    -rightSpread * blend - 0.09 * rest,
    'ZYX',
  );
  skin.leftArm.rotation.set(
    leftArm * blend,
    -(hips + leftSwing) * blend,
    -leftSpread * blend + 0.09 * rest,
    'ZYX',
  );
  const dx = 1.9 * cos(hips),
    dz = 1.9 * sin(hips);
  skin.rightLeg.position.set(
    (shift - dx) * blend - 1.9 * rest,
    lift * blend - 12,
    -dz * blend - 0.1 * rest,
  );
  skin.leftLeg.position.set(
    (shift + dx) * blend + 1.9 * rest,
    lift * blend - 12,
    dz * blend - 0.1 * rest,
  );
  skin.rightLeg.rotation.set(
    rightLeg * blend + 0.065 * rest,
    -hips * blend,
    -rightKick * blend,
    'ZYX',
  );
  skin.leftLeg.rotation.set(
    leftLeg * blend - 0.065 * rest,
    -hips * blend,
    -leftKick * blend,
    'ZYX',
  );
}
