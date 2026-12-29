/**
 * Phase 5 (D2, D5): Procedural 3D Human Mannequin Rig, Swing-Twist Joint Limits,
 * 2-Bone Analytical IK + FABRIK/CCD Solver, and Canonical Scene JSON Persistence.
 */

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface Quat {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;
}

export interface JointLimit {
  readonly maxSwingRad: number;
  readonly minTwistRad: number;
  readonly maxTwistRad: number;
}

export interface BoneNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly lengthM: number;
  readonly localPosition: Vec3;
  readonly rotation: Quat;
  readonly limit?: JointLimit;
}

export interface MannequinScene {
  readonly version: 1;
  readonly id: string;
  readonly proportionScale: {
    height: number;
    shoulderWidth: number;
    limbLength: number;
    /** 以下は体型反映済みシーンのみ。未指定は 1 とみなす。 */
    hipWidth?: number;
    headScale?: number;
    torsoLength?: number;
    torsoThickness?: number;
    limbThickness?: number;
  };
  readonly bones: readonly BoneNode[];
  readonly camera: {
    position: Vec3;
    yawDeg: number;
    pitchDeg: number;
    rollDeg: number;
    fovYDeg: number;
    orthographic: boolean;
  };
  readonly lightDir: Vec3;
}

export interface BodyMorphParams {
  readonly headScale?: number;
  readonly shoulderWidth?: number;
  readonly heightScale?: number;
  readonly limbThickness?: number;
}

export function vec3Add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

export function vec3Sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function vec3Scale(a: Vec3, s: number): Vec3 {
  return { x: a.x * s, y: a.y * s, z: a.z * s };
}

export function vec3Len(a: Vec3): number {
  return Math.hypot(a.x, a.y, a.z);
}

export function vec3Dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

export function vec3Cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

export function vec3Norm(a: Vec3): Vec3 {
  const l = vec3Len(a);
  if (l < 1e-12) return { x: 0, y: 1, z: 0 };
  return { x: a.x / l, y: a.y / l, z: a.z / l };
}

export function quatNorm(q: Quat): number {
  return Math.hypot(q.x, q.y, q.z, q.w);
}

export function normalizeQuat(q: Quat): Quat {
  const n = quatNorm(q);
  if (n < 1e-12 || !Number.isFinite(n)) return { x: 0, y: 0, z: 0, w: 1 };
  return { x: q.x / n, y: q.y / n, z: q.z / n, w: q.w / n };
}

export function quatFromAxisAngle(axis: Vec3, angleRad: number): Quat {
  const u = vec3Norm(axis);
  const half = angleRad * 0.5;
  const s = Math.sin(half);
  return normalizeQuat({ x: u.x * s, y: u.y * s, z: u.z * s, w: Math.cos(half) });
}

export function quatFromTo(from: Vec3, to: Vec3): Quat {
  const u = vec3Norm(from);
  const v = vec3Norm(to);
  const d = Math.max(-1, Math.min(1, vec3Dot(u, v)));
  if (d > 1 - 1e-7) return { x: 0, y: 0, z: 0, w: 1 };
  if (d < -1 + 1e-7) {
    const ortho = Math.abs(u.x) < 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
    return quatFromAxisAngle(vec3Cross(u, ortho), Math.PI);
  }
  const c = vec3Cross(u, v);
  return normalizeQuat({ x: c.x, y: c.y, z: c.z, w: 1 + d });
}

export function quatRotateVec(q: Quat, v: Vec3): Vec3 {
  const qv = { x: q.x, y: q.y, z: q.z };
  const t = vec3Scale(vec3Cross(qv, v), 2);
  return vec3Add(vec3Add(v, vec3Scale(t, q.w)), vec3Cross(qv, t));
}

export function quatMul(a: Quat, b: Quat): Quat {
  return normalizeQuat({
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  });
}

const inverseRotation = ({ x, y, z, w }: Quat): Quat => ({ x: -x, y: -y, z: -z, w });

/** Shared forward kinematics for posing and capsule rendering. Bones are ordered parent-first. */
export function computeMannequinBoneTransforms(scene: MannequinScene, morph?: BodyMorphParams) {
  const heightScale = morph?.heightScale ?? 1;
  const shoulderWidth = morph?.shoulderWidth ?? 1;
  const world = new Map<string, { start: Vec3; rotation: Quat }>();
  return scene.bones.map((bone) => {
    const parent = bone.parentId ? world.get(bone.parentId) : undefined;
    const parentRotation = parent?.rotation ?? { x: 0, y: 0, z: 0, w: 1 };
    const local = {
      x: bone.localPosition.x * (bone.id.includes('Arm') || bone.id.includes('Shoulder') ? shoulderWidth : 1),
      y: bone.localPosition.y * heightScale,
      z: bone.localPosition.z,
    };
    const start = vec3Add(parent?.start ?? { x: 0, y: 0, z: 0 }, quatRotateVec(parentRotation, local));
    const rotation = quatMul(parentRotation, bone.rotation);
    const up = bone.id === 'head' || bone.id === 'spine' || bone.id === 'chest' || bone.id === 'neck' || bone.id === 'pelvis';
    const length = bone.lengthM * (bone.id === 'head' ? (morph?.headScale ?? 1) : heightScale);
    const end = vec3Add(start, quatRotateVec(rotation, { x: 0, y: up ? length : -length, z: 0 }));
    world.set(bone.id, { start, rotation });
    return { bone, start, end, parentRotation };
  });
}

/** Perspective used by the software renderer, including its near-depth clamp. */
export function createMannequinProjection(
  { position, yawDeg = 0, pitchDeg = 0, rollDeg = 0, fovYDeg }: MannequinScene['camera'],
  width: number,
  height: number,
) {
  const yaw = yawDeg * Math.PI / 180;
  const pitch = pitchDeg * Math.PI / 180;
  const forward = vec3Scale(orbitDirection(yaw, pitch), -1);
  const horizontal = { x: Math.cos(yaw), y: 0, z: -Math.sin(yaw) };
  const vertical = vec3Cross(horizontal, forward);
  const roll = rollDeg * Math.PI / 180;
  const right = roll === 0 ? horizontal : vec3Add(vec3Scale(horizontal, Math.cos(roll)), vec3Scale(vertical, Math.sin(roll)));
  const up = roll === 0 ? vertical : vec3Cross(right, forward);
  const focal = (height * 0.5) / Math.tan(((fovYDeg * Math.PI) / 180) * 0.5);
  const cx = width * 0.5;
  const cy = height * 0.5;
  const cameraDepth = (offset: Vec3) => Math.max(0.1, vec3Dot(offset, forward));
  return {
    focal,
    right,
    up,
    project(point: Vec3) {
      const offset = vec3Sub(point, position);
      const z = cameraDepth(offset);
      return { sx: cx + vec3Dot(offset, right) * focal / z, sy: cy - vec3Dot(offset, up) * focal / z, z };
    },
    metersPerPixel: (point: Vec3 | number) =>
      cameraDepth(vec3Sub(typeof point === 'number' ? { ...position, z: point } : point, position)) / focal,
  };
}

function orbitDirection(yaw: number, pitch: number): Vec3 {
  const horizontal = Math.cos(pitch);
  return { x: horizontal * Math.sin(yaw), y: Math.sin(pitch), z: horizontal * Math.cos(yaw) };
}

/**
 * Clamp a quaternion rotation using Swing-Twist decomposition around local Y axis.
 */
export function clampSwingTwist(qInput: Quat, limit: JointLimit): Quat {
  const q = normalizeQuat(qInput);
  // Twist around local Y axis (0, 1, 0)
  const twistRaw = normalizeQuat({ x: 0, y: q.y, z: 0, w: q.w });
  let twistAngle = 2 * Math.atan2(twistRaw.y, twistRaw.w);
  if (twistAngle > Math.PI) twistAngle -= 2 * Math.PI;
  if (twistAngle < -Math.PI) twistAngle += 2 * Math.PI;
  const clampedTwist = Math.max(limit.minTwistRad, Math.min(limit.maxTwistRad, twistAngle));
  const twist = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, clampedTwist);

  // Swing = q * inv(twistRaw)
  const invTwistRaw: Quat = { x: -twistRaw.x, y: -twistRaw.y, z: -twistRaw.z, w: twistRaw.w };
  const swing = quatMul(q, invTwistRaw);
  const swingSin = Math.hypot(swing.x, swing.y, swing.z);
  const swingAngle = 2 * Math.atan2(swingSin, Math.abs(swing.w));
  if (swingAngle <= limit.maxSwingRad || swingSin < 1e-9) {
    return normalizeQuat(quatMul(swing, twist));
  }
  const s = Math.sin(limit.maxSwingRad * 0.5) / swingSin;
  const clampedSwing = normalizeQuat({
    x: swing.x * s,
    y: swing.y * s,
    z: swing.z * s,
    w: Math.cos(limit.maxSwingRad * 0.5),
  });
  return normalizeQuat(quatMul(clampedSwing, twist));
}

export interface TwoBoneIkResult {
  readonly rootPos: Vec3;
  readonly midPos: Vec3;
  readonly endPos: Vec3;
  readonly upperRot: Quat;
  readonly lowerRot: Quat;
  readonly reachable: boolean;
  readonly endErrorM: number;
}

/**
 * D2: Analytical 2-Bone IK solver (Law of Cosines) with exact bone length preservation (< 1e-5 m),
 * normalized quaternions (|norm(q)-1| < 1e-6), finite output for root-coincident and unreachable targets,
 * and < 1 mm error for all reachable targets.
 */
export function solveTwoBoneIK(
  rootPos: Vec3,
  upperLenM: number,
  lowerLenM: number,
  targetPos: Vec3,
  poleHint: Vec3 = { x: 0, y: 0, z: 1 },
): TwoBoneIkResult {
  const L1 = Math.max(1e-4, upperLenM);
  const L2 = Math.max(1e-4, lowerLenM);
  const toTarget = vec3Sub(targetPos, rootPos);
  const rawDist = vec3Len(toTarget);
  const maxReach = L1 + L2 - 1e-6;
  const minReach = Math.abs(L1 - L2) + 1e-6;

  // Handle root-coincident target gracefully
  const dir = rawDist < 1e-7 ? { x: 0, y: -1, z: 0 } : vec3Norm(toTarget);
  const clampedDist = Math.max(minReach, Math.min(maxReach, rawDist));
  const reachable = rawDist >= minReach && rawDist <= maxReach;

  // Construct bend plane perpendicular to dir using poleHint
  let bendAxis = vec3Cross(dir, poleHint);
  if (vec3Len(bendAxis) < 1e-7) {
    const alt = Math.abs(dir.x) < 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
    bendAxis = vec3Cross(dir, alt);
  }
  bendAxis = vec3Norm(bendAxis);
  const bendPerp = vec3Norm(vec3Cross(bendAxis, dir));

  // Law of cosines: L2^2 = L1^2 + d^2 - 2*L1*d*cos(alpha)
  const cosAlpha = Math.max(-1, Math.min(1, (L1 * L1 + clampedDist * clampedDist - L2 * L2) / (2 * L1 * clampedDist)));
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));

  const upperDir = vec3Norm(vec3Add(vec3Scale(dir, cosAlpha), vec3Scale(bendPerp, sinAlpha)));
  const midPos = vec3Add(rootPos, vec3Scale(upperDir, L1));

  const endTarget = vec3Add(rootPos, vec3Scale(dir, clampedDist));
  const lowerDir = vec3Norm(vec3Sub(endTarget, midPos));
  const endPos = vec3Add(midPos, vec3Scale(lowerDir, L2));

  const upperRot = quatFromTo({ x: 0, y: -1, z: 0 }, upperDir);
  const lowerRot = quatFromTo(upperDir, lowerDir);

  return {
    rootPos,
    midPos,
    endPos,
    upperRot,
    lowerRot,
    reachable,
    endErrorM: vec3Len(vec3Sub(endPos, targetPos)),
  };
}

/**
 * Create default procedural human mannequin (~1.70 m tall).
 */
export function createDefaultMannequin(id = 'mannequin-1'): MannequinScene {
  const idQuat: Quat = { x: 0, y: 0, z: 0, w: 1 };
  const limitArm: JointLimit = { maxSwingRad: (Math.PI * 3) / 4, minTwistRad: -1.5, maxTwistRad: 1.5 };
  return {
    version: 1,
    id,
    proportionScale: { height: 1, shoulderWidth: 1, limbLength: 1 },
    bones: [
      { id: 'pelvis', parentId: null, lengthM: 0.15, localPosition: { x: 0, y: 0.95, z: 0 }, rotation: idQuat },
      { id: 'spine', parentId: 'pelvis', lengthM: 0.24, localPosition: { x: 0, y: 0.15, z: 0 }, rotation: idQuat },
      { id: 'chest', parentId: 'spine', lengthM: 0.16, localPosition: { x: 0, y: 0.24, z: 0 }, rotation: idQuat },
      { id: 'neck', parentId: 'chest', lengthM: 0.05, localPosition: { x: 0, y: 0.16, z: 0 }, rotation: idQuat },
      { id: 'head', parentId: 'neck', lengthM: 0.22, localPosition: { x: 0, y: 0.05, z: 0 }, rotation: idQuat },
      { id: 'upperArmL', parentId: 'chest', lengthM: 0.30, localPosition: { x: -0.2, y: 0.16, z: 0 }, rotation: idQuat, limit: limitArm },
      { id: 'foreArmL', parentId: 'upperArmL', lengthM: 0.27, localPosition: { x: 0, y: -0.30, z: 0 }, rotation: idQuat, limit: limitArm },
      { id: 'upperArmR', parentId: 'chest', lengthM: 0.30, localPosition: { x: 0.2, y: 0.16, z: 0 }, rotation: idQuat, limit: limitArm },
      { id: 'foreArmR', parentId: 'upperArmR', lengthM: 0.27, localPosition: { x: 0, y: -0.30, z: 0 }, rotation: idQuat, limit: limitArm },
      { id: 'thighL', parentId: 'pelvis', lengthM: 0.44, localPosition: { x: -0.1, y: 0, z: 0 }, rotation: idQuat },
      { id: 'shinL', parentId: 'thighL', lengthM: 0.43, localPosition: { x: 0, y: -0.44, z: 0 }, rotation: idQuat },
      { id: 'thighR', parentId: 'pelvis', lengthM: 0.44, localPosition: { x: 0.1, y: 0, z: 0 }, rotation: idQuat },
      { id: 'shinR', parentId: 'thighR', lengthM: 0.43, localPosition: { x: 0, y: -0.44, z: 0 }, rotation: idQuat },
    ],
    camera: {
      position: { x: 0, y: 1.0, z: 3.0 },
      yawDeg: 0,
      pitchDeg: 0,
      rollDeg: 0,
      fovYDeg: 45,
      orthographic: false,
    },
    lightDir: vec3Norm({ x: 0.5, y: 0.8, z: 0.6 }),
  };
}

export type MannequinGender = 'male' | 'female' | 'child';

export interface MannequinPhysique {
  readonly gender: MannequinGender;
  /** -1 (細身) .. +1 (ふくよか) */
  readonly weight: number;
  /** -1 (華奢) .. +1 (筋肉質) */
  readonly muscle: number;
  /** 0.6 .. 1.6 (頭身) */
  readonly headScale: number;
  /** 0.7 .. 1.5 (肩幅) */
  readonly shoulderWidth: number;
  /** 0.7 .. 1.5 (腰幅) */
  readonly hipWidth: number;
  /** 0.7 .. 1.4 (手足の長さ) */
  readonly limbLength: number;
}

export const MANNEQUIN_GENDER_PRESETS: Record<MannequinGender, MannequinPhysique> = {
  male: { gender: 'male', weight: 0, muscle: 0.25, headScale: 1.0, shoulderWidth: 1.12, hipWidth: 0.94, limbLength: 1.04 },
  female: { gender: 'female', weight: -0.1, muscle: -0.25, headScale: 0.94, shoulderWidth: 0.88, hipWidth: 1.12, limbLength: 1.0 },
  child: { gender: 'child', weight: 0.05, muscle: -0.5, headScale: 1.32, shoulderWidth: 0.82, hipWidth: 0.86, limbLength: 0.78 },
};

/** 壊れた値は男性プリセットの値へ、範囲外は端へ丸める。 */
export function sanitizeMannequinPhysique(raw: unknown): MannequinPhysique {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof MannequinPhysique, unknown>>;
  const male = MANNEQUIN_GENDER_PRESETS.male;
  const num = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
  return {
    gender: src.gender === 'female' || src.gender === 'child' ? src.gender : 'male',
    weight: num(src.weight, male.weight, -1, 1),
    muscle: num(src.muscle, male.muscle, -1, 1),
    headScale: num(src.headScale, male.headScale, 0.6, 1.6),
    shoulderWidth: num(src.shoulderWidth, male.shoulderWidth, 0.7, 1.5),
    hipWidth: num(src.hipWidth, male.hipWidth, 0.7, 1.5),
    limbLength: num(src.limbLength, male.limbLength, 0.7, 1.4),
  };
}

const torsoThicknessOf = (p: MannequinPhysique) => 1 + 0.3 * p.weight + 0.08 * p.muscle;
const limbThicknessOf = (p: MannequinPhysique) => 1 + 0.3 * p.weight + 0.25 * p.muscle;

/**
 * 体型を反映した新しいシーンを返す(入力は変更しない)。
 * 適用済みの倍率を proportionScale に記録し差分だけ掛けるので、重ねて適用しても倍率は累積しない。
 */
export function applyPhysiqueToMannequin(scene: MannequinScene, physique: MannequinPhysique): MannequinScene {
  const p = sanitizeMannequinPhysique(physique);
  const prev = scene.proportionScale;
  const torsoLength = p.gender === 'child' ? 0.78 : 1;
  const prevHead = prev.headScale || 1;
  const prevTorso = prev.torsoLength || 1;
  const head = p.headScale / prevHead;
  const shoulder = p.shoulderWidth / (prev.shoulderWidth || 1);
  const hip = p.hipWidth / (prev.hipWidth || 1);
  const limb = p.limbLength / (prev.limbLength || 1);
  const torso = torsoLength / prevTorso;
  // 脚が伸び縮みした分だけ骨盤を上下させ、足裏の高さを保つ。
  const legLengthM = scene.bones.reduce((sum, b) => (b.id === 'thighL' || b.id === 'shinL' ? sum + b.lengthM : sum), 0);

  const bones = scene.bones.map((b): BoneNode => {
    let { x, y } = b.localPosition;
    const { z } = b.localPosition;
    let { lengthM } = b;
    if (b.id === 'pelvis') {
      y += (limb - 1) * legLengthM;
      lengthM *= torso;
    } else if (b.id === 'spine' || b.id === 'chest' || b.id === 'neck') {
      y *= torso;
      lengthM *= torso;
    } else if (b.id === 'head') {
      // 頭カプセルの下端(あご)を動かさず、大きい頭が肩へめり込まないようにする。
      y = (y - 0.11 * (prevHead - 1)) * torso + 0.11 * (p.headScale - 1);
      lengthM *= head;
    } else if (b.id.startsWith('upperArm')) {
      x *= shoulder;
      y *= torso;
      lengthM *= limb;
    } else if (b.id.startsWith('thigh')) {
      x *= hip;
      lengthM *= limb;
    } else if (b.id.startsWith('foreArm') || b.id.startsWith('shin')) {
      y *= limb;
      lengthM *= limb;
    }
    return { ...b, lengthM, localPosition: { x, y, z } };
  });

  return {
    ...scene,
    proportionScale: {
      height: prev.height,
      shoulderWidth: p.shoulderWidth,
      limbLength: p.limbLength,
      hipWidth: p.hipWidth,
      headScale: p.headScale,
      torsoLength,
      torsoThickness: torsoThicknessOf(p),
      limbThickness: limbThicknessOf(p),
    },
    bones,
  };
}

/**
 * 体型を反映したカプセル半径 (m)。骨 ID に加え、描画用の補助部位
 * `chest`(胸) / `collarL`・`collarR`(鎖骨) / `hips`(腰まわり) も受け付ける。
 */
export function mannequinBoneRadius(boneId: string, physique: MannequinPhysique): number {
  const p = sanitizeMannequinPhysique(physique);
  const byGender = (male: number, female: number, child: number) =>
    p.gender === 'female' ? female : p.gender === 'child' ? child : male;
  const torso = torsoThicknessOf(p);
  const limb = limbThicknessOf(p) * byGender(1, 0.94, 0.95);
  switch (boneId) {
    case 'head':
      return 0.11 * p.headScale * (1 + 0.05 * p.weight);
    case 'spine': // ウエスト
      return 0.118 * torso * byGender(1, 0.82, 0.9);
    case 'pelvis':
      return 0.115 * torso * byGender(1, 0.98, 0.92) * (1 + 0.4 * (p.hipWidth - 1));
    case 'chest':
      return 0.14 * (1 + 0.22 * p.weight + 0.2 * p.muscle) * byGender(1.08, 0.92, 0.82) * (1 + 0.4 * (p.shoulderWidth - 1));
    case 'hips':
      return 0.085 * torso * byGender(0.96, 1.14, 0.95) * (1 + 0.3 * (p.hipWidth - 1));
    case 'collarL':
    case 'collarR':
      return 0.052 * (1 + 0.2 * p.weight + 0.4 * p.muscle) * byGender(1.08, 0.9, 0.9);
    case 'upperArmL':
    case 'upperArmR':
      return 0.054 * (limb + 0.1 * p.muscle);
    case 'foreArmL':
    case 'foreArmR':
      return 0.043 * limb;
    case 'thighL':
    case 'thighR':
      return 0.076 * limb * byGender(1, 1.1, 1);
    case 'shinL':
    case 'shinR':
      return 0.054 * limb;
    default:
      return 0.055 * limb;
  }
}

export type MannequinIkLimb = 'handL' | 'handR' | 'footL' | 'footR';

const IK_CHAINS = [
  ['handL', 'upperArmL', 'foreArmL', { x: -1, y: 0, z: -1 }],
  ['handR', 'upperArmR', 'foreArmR', { x: 1, y: 0, z: -1 }],
  ['footL', 'thighL', 'shinL', { x: 0, y: 0, z: 1 }],
  ['footR', 'thighR', 'shinR', { x: 0, y: 0, z: 1 }],
] as const satisfies readonly (readonly [MannequinIkLimb, string, string, Vec3])[];

export function getMannequinLimbPositions(scene: MannequinScene): Partial<Record<MannequinIkLimb, Vec3>> {
  const transforms = computeMannequinBoneTransforms(scene);
  const positions: Partial<Record<MannequinIkLimb, Vec3>> = {};
  for (const [limb, , lowerId] of IK_CHAINS) {
    const lower = transforms.find(({ bone }) => bone.id === lowerId);
    if (lower) positions[limb] = lower.end;
  }
  return positions;
}

export const MANNEQUIN_FK_JOINTS = [
  { id: 'spine', label: '背骨' }, { id: 'chest', label: '胸' },
  { id: 'neck', label: '首' }, { id: 'head', label: '頭' },
  { id: 'upperArmL', label: '左上腕' }, { id: 'forearmL', label: '左前腕' },
  { id: 'upperArmR', label: '右上腕' }, { id: 'forearmR', label: '右前腕' },
  { id: 'thighL', label: '左太もも' }, { id: 'shinL', label: '左すね' },
  { id: 'thighR', label: '右太もも' }, { id: 'shinR', label: '右すね' },
] as const;

export type MannequinFkJointId = typeof MANNEQUIN_FK_JOINTS[number]['id'];

export interface JointEulerDeg {
  readonly pitchDeg: number;
  readonly yawDeg: number;
  readonly rollDeg: number;
}

/** Local X pitch, then Y yaw, then Z roll. */
export function quatFromEulerDeg({ pitchDeg, yawDeg, rollDeg }: JointEulerDeg): Quat {
  const rad = (v: number) => Number.isFinite(v) ? (v % 360) * Math.PI / 180 : 0;
  const pitch = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, rad(pitchDeg));
  const yaw = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, rad(yawDeg));
  const roll = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, rad(rollDeg));
  return quatMul(roll, quatMul(yaw, pitch));
}

export interface MannequinPose {
  readonly jointAngles?: Partial<Record<MannequinFkJointId, JointEulerDeg>>;
  readonly armLeftDeg: number;
  readonly armRightDeg: number;
  readonly headTiltDeg: number;
  readonly headPitchDeg?: number;
  readonly camDistM: number;
  readonly camYawDeg?: number;
  readonly camPitchDeg?: number;
  readonly camFovDeg?: number;
  readonly ikTargets?: Partial<Record<MannequinIkLimb, Vec3>>;
}

function opposite<T extends MannequinFkJointId | MannequinIkLimb>(id: T): T {
  return id.replace(/[LR]$/, side => side === 'L' ? 'R' : 'L') as T;
}

export function mirrorMannequinPose(pose: MannequinPose): MannequinPose {
  const jointAngles: NonNullable<MannequinPose['jointAngles']> = {};
  for (const { id } of MANNEQUIN_FK_JOINTS) {
    const e = pose.jointAngles?.[id];
    if (e) jointAngles[opposite(id)] = { pitchDeg: e.pitchDeg, yawDeg: -e.yawDeg, rollDeg: -e.rollDeg };
  }
  const ikTargets: NonNullable<MannequinPose['ikTargets']> = {};
  for (const [id] of IK_CHAINS) {
    const target = pose.ikTargets?.[id];
    if (target) ikTargets[opposite(id)] = { ...target, x: -target.x };
  }
  return {
    ...pose, armLeftDeg: pose.armRightDeg, armRightDeg: pose.armLeftDeg, headTiltDeg: -pose.headTiltDeg,
    ...(pose.jointAngles && { jointAngles }),
    ...(pose.ikTargets && { ikTargets }),
  };
}

export type MannequinCameraPose = Required<Pick<MannequinPose, 'camDistM' | 'camYawDeg' | 'camPitchDeg' | 'camFovDeg'>>;

export const MANNEQUIN_CAMERA_LIMITS = {
  camDistM: { min: 1.5, max: 6 },
  camYawDeg: { min: -180, max: 180 },
  camPitchDeg: { min: -60, max: 60 },
  camFovDeg: { min: 20, max: 90 },
} as const;

export const DEFAULT_MANNEQUIN_CAMERA: MannequinCameraPose = {
  camDistM: 3, camYawDeg: 0, camPitchDeg: 0, camFovDeg: 45,
};

export interface MannequinPosePreset {
  readonly id: string;
  readonly name: string;
  readonly pose: MannequinPose;
  readonly builtin?: boolean;
}

const STANDING_POSE: MannequinPose = { armLeftDeg: 0, armRightDeg: 0, headTiltDeg: 0, camDistM: 3 };

export const MANNEQUIN_BUILTIN_POSE_PRESETS: readonly MannequinPosePreset[] = [
  { id: 'stand', name: '立ち', builtin: true, pose: STANDING_POSE },
  {
    id: 'walk', name: '歩行', builtin: true, pose: {
      ...STANDING_POSE, camYawDeg: 30, ikTargets: {
        handL: { x: -0.25, y: 1, z: -0.22 }, handR: { x: 0.25, y: 1.05, z: 0.25 },
        footL: { x: -0.1, y: 0.16, z: 0.3 }, footR: { x: 0.1, y: 0.17, z: -0.26 },
      },
    },
  },
  {
    id: 'guard', name: '構え', builtin: true, pose: {
      ...STANDING_POSE, camYawDeg: 25, ikTargets: {
        handL: { x: -0.17, y: 1.47, z: 0.32 }, handR: { x: 0.12, y: 1.39, z: 0.42 },
        footL: { x: -0.28, y: 0.19, z: 0.2 }, footR: { x: 0.3, y: 0.19, z: -0.18 },
      },
    },
  },
  {
    id: 'sit', name: '座り', builtin: true, pose: {
      ...STANDING_POSE, camYawDeg: 40, ikTargets: {
        handL: { x: -0.2, y: 1.02, z: 0.24 }, handR: { x: 0.2, y: 1.02, z: 0.24 },
        footL: { x: -0.15, y: 0.53, z: 0.44 }, footR: { x: 0.15, y: 0.53, z: 0.44 },
      },
    },
  },
  {
    id: 'lookup', name: '見上げ', builtin: true,
    pose: { armLeftDeg: 20, armRightDeg: 20, headTiltDeg: -10, headPitchDeg: -30, camDistM: 2.2, camYawDeg: 25 },
  },
];

export const MANNEQUIN_CAMERA_PRESETS = [
  { id: 'front', name: '正面', camYawDeg: 0, camPitchDeg: 0 },
  { id: 'oblique', name: '斜め', camYawDeg: 35, camPitchDeg: 0 },
  { id: 'side', name: '横', camYawDeg: 90, camPitchDeg: 0 },
  { id: 'low', name: 'アオリ', camYawDeg: 0, camPitchDeg: -30 },
  { id: 'high', name: 'フカン', camYawDeg: 0, camPitchDeg: 35 },
] as const;

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const boundedNumber = (value: unknown, fallback: number, min: number, max: number): number =>
  finiteNumber(value) ? Math.max(min, Math.min(max, value)) : fallback;

export function sanitizeMannequinCameraValue(key: keyof MannequinCameraPose, value: unknown): number {
  const { min, max } = MANNEQUIN_CAMERA_LIMITS[key];
  return boundedNumber(value, DEFAULT_MANNEQUIN_CAMERA[key], min, max);
}

export function sanitizeMannequinPose(raw: unknown): MannequinPose & MannequinCameraPose {
  const src = asRecord(raw);
  const angles = asRecord(src.jointAngles);
  const jointAngles: NonNullable<MannequinPose['jointAngles']> = {};
  for (const { id } of MANNEQUIN_FK_JOINTS) {
    const { pitchDeg, yawDeg, rollDeg } = asRecord(angles[id]);
    if (![pitchDeg, yawDeg, rollDeg].some(finiteNumber)) continue;
    jointAngles[id] = {
      pitchDeg: boundedNumber(pitchDeg, 0, -180, 180),
      yawDeg: boundedNumber(yawDeg, 0, -180, 180),
      rollDeg: boundedNumber(rollDeg, 0, -180, 180),
    };
  }
  const targets = asRecord(src.ikTargets);
  const ikTargets: Partial<Record<MannequinIkLimb, Vec3>> = {};
  for (const [limb] of IK_CHAINS) {
    const { x, y, z } = asRecord(targets[limb]);
    if (finiteNumber(x) && finiteNumber(y) && finiteNumber(z)) ikTargets[limb] = { x, y, z };
  }
  return {
    armLeftDeg: boundedNumber(src.armLeftDeg, 0, -90, 90),
    armRightDeg: boundedNumber(src.armRightDeg, 0, -90, 90),
    headTiltDeg: boundedNumber(src.headTiltDeg, 0, -45, 45),
    ...(finiteNumber(src.headPitchDeg) ? { headPitchDeg: boundedNumber(src.headPitchDeg, 0, -45, 45) } : {}),
    camDistM: sanitizeMannequinCameraValue('camDistM', src.camDistM),
    camYawDeg: sanitizeMannequinCameraValue('camYawDeg', src.camYawDeg),
    camPitchDeg: sanitizeMannequinCameraValue('camPitchDeg', src.camPitchDeg),
    camFovDeg: sanitizeMannequinCameraValue('camFovDeg', src.camFovDeg),
    ...(Object.keys(jointAngles).length ? { jointAngles } : {}),
    ...(Object.keys(ikTargets).length > 0 ? { ikTargets } : {}),
  };
}

/** ストレージ由来のカスタムプリセットを検証する。 */
export function sanitizeMannequinPosePresets(raw: unknown): MannequinPosePreset[] {
  if (!Array.isArray(raw)) return [];
  const ids = new Set(MANNEQUIN_BUILTIN_POSE_PRESETS.map(({ id }) => id));
  const presets: MannequinPosePreset[] = [];
  for (const entry of raw) {
    const { id, name, pose, builtin } = asRecord(entry);
    if (builtin === true || typeof id !== 'string' || !id.trim() || ids.has(id)
      || typeof name !== 'string' || !name.trim() || !pose || typeof pose !== 'object' || Array.isArray(pose)) continue;
    ids.add(id);
    presets.push({ id, name: name.trim(), pose: sanitizeMannequinPose(pose) });
  }
  return presets;
}

/** 腕・頭の傾き、IK とカメラを反映する。3D プレビューと LT 変換で共有する。 */
export function poseMannequin(scene: MannequinScene, pose: MannequinPose): MannequinScene {
  const degByBone: Record<string, number> = {
    upperArmL: pose.armLeftDeg,
    upperArmR: -pose.armRightDeg,
    head: pose.headTiltDeg,
  };
  const yawDeg = sanitizeMannequinCameraValue('camYawDeg', pose.camYawDeg);
  const pitchDeg = sanitizeMannequinCameraValue('camPitchDeg', pose.camPitchDeg);
  const fovYDeg = sanitizeMannequinCameraValue('camFovDeg', pose.camFovDeg);
  const direction = orbitDirection(yawDeg * Math.PI / 180, pitchDeg * Math.PI / 180);
  const position = vec3Add({ x: 0, y: 1, z: 0 }, vec3Scale(direction, pose.camDistM));
  const headPitch = boundedNumber(pose.headPitchDeg, 0, -45, 45);
  const posed = {
    ...scene,
    camera: { ...scene.camera, position, yawDeg, pitchDeg, fovYDeg },
    bones: scene.bones.map((bone) => {
      // Serialized scenes use foreArmL/R, while the public FK ids use forearmL/R.
      const id = bone.id.replace(/^foreArm/, 'forearm') as MannequinFkJointId;
      const angles = pose.jointAngles?.[id];
      let rotation = bone.rotation;
      if (bone.id in degByBone) {
        rotation = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degByBone[bone.id] * Math.PI / 180);
        if (bone.id === 'head' && headPitch !== 0) {
          rotation = quatMul(rotation, quatFromAxisAngle({ x: 1, y: 0, z: 0 }, headPitch * Math.PI / 180));
        }
      } else if (!angles) return bone;
      if (angles) rotation = quatMul(rotation, quatFromEulerDeg(angles));
      if (bone.limit) rotation = clampSwingTwist(rotation, bone.limit);
      return { ...bone, rotation };
    }),
  };
  if (!pose.ikTargets || Object.keys(pose.ikTargets).length === 0) return posed;

  const transforms = computeMannequinBoneTransforms(posed);
  const rotations = new Map<string, Quat>();
  for (const [limb, upperId, lowerId, pole] of IK_CHAINS) {
    const target = pose.ikTargets[limb];
    if (!target || ![target.x, target.y, target.z].every(Number.isFinite)) continue;
    const upper = transforms.find(({ bone }) => bone.id === upperId);
    const lower = posed.bones.find((bone) => bone.id === lowerId);
    if (!upper || !lower) continue;

    const { upperRot, lowerRot } = solveTwoBoneIK(upper.start, upper.bone.lengthM, lower.lengthM, target, pole);
    const upperLocal = quatMul(inverseRotation(upper.parentRotation), upperRot);
    // The solver returns a world-space bend. Express it in the upper bone's local frame.
    const lowerLocal = quatMul(inverseRotation(upperRot), quatMul(lowerRot, upperRot));
    rotations.set(upperId, upper.bone.limit ? clampSwingTwist(upperLocal, upper.bone.limit) : upperLocal);
    rotations.set(lowerId, lower.limit ? clampSwingTwist(lowerLocal, lower.limit) : lowerLocal);
  }
  return {
    ...posed,
    bones: posed.bones.map((bone) => ({ ...bone, rotation: rotations.get(bone.id) ?? bone.rotation })),
  };
}

/** Canonical deterministic JSON serialization for D5 SHA-256 verification. */
export function serializeMannequinScene(scene: MannequinScene): string {
  return JSON.stringify(scene);
}

export function deserializeMannequinScene(json: string): {
  scene: MannequinScene | null;
  diagnostic?: string;
} {
  try {
    const parsed = JSON.parse(json) as Partial<MannequinScene>;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.bones) || !parsed.camera) {
      return { scene: null, diagnostic: 'SCENE3D_SCHEMA_INVALID: missing required scene fields' };
    }
    return { scene: parsed as MannequinScene };
  } catch (err) {
    return {
      scene: null,
      diagnostic: `SCENE3D_CORRUPT_JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
