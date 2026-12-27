import { vec3Add, type Vec3 } from './mannequin';

export type HandPoseId = 'open' | 'fist' | 'point' | 'hold' | 'peace';
export interface HandPosePreset {
  id: HandPoseId;
  label: string;
  curl: [number, number, number, number, number];
  spread: number;
}

export const HAND_POSE_PRESETS: readonly HandPosePreset[] = [
  { id: 'open', label: 'パー（開き手）', curl: [0, 0, 0, 0, 0], spread: 1 },
  { id: 'fist', label: 'グー（握り拳）', curl: [0.85, 1, 1, 1, 1], spread: 0 },
  { id: 'point', label: '指差し', curl: [0.55, 0, 1, 1, 1], spread: 0.2 },
  { id: 'hold', label: '持ち手', curl: [0.52, 0.56, 0.63, 0.69, 0.74], spread: 0.15 },
  { id: 'peace', label: 'ピース', curl: [0.78, 0, 0, 1, 1], spread: 0.85 },
];

const clampUnit = (value: number) => Number.isNaN(value) ? 0 : Math.max(0, Math.min(1, value));

export function interpolateHandPose(a: HandPosePreset, b: HandPosePreset, t: number): Pick<HandPosePreset, 'curl' | 'spread'> {
  const amount = clampUnit(t);
  const mix = (from: number, to: number) => from * (1 - amount) + to * amount;
  const curl: HandPosePreset['curl'] = [...a.curl];
  for (let finger = 0; finger < curl.length; finger++) curl[finger] = mix(a.curl[finger], b.curl[finger]);
  return { curl, spread: mix(a.spread, b.spread) };
}

// Lengths and roots in metres. The thumb chain includes its metacarpal.
const FINGERS = [
  { x: -0.033, y: 0.031, lengths: [0.034, 0.024, 0.019], rest: -0.55, fan: -0.48, bends: [0.74, 0.69, 0.77] },
  { x: -0.026, y: 0.082, lengths: [0.041, 0.025, 0.018], rest: -0.09, fan: -0.31, bends: [1.38, 1.68, 1.15] },
  { x: -0.008, y: 0.088, lengths: [0.046, 0.029, 0.020], rest: 0, fan: 0.08, bends: [1.44, 1.73, 1.22] },
  { x: 0.011, y: 0.083, lengths: [0.043, 0.027, 0.019], rest: 0.08, fan: 0.23, bends: [1.48, 1.74, 1.24] },
  { x: 0.030, y: 0.073, lengths: [0.033, 0.020, 0.016], rest: 0.18, fan: 0.40, bends: [1.47, 1.68, 1.24] },
] as const;

/** Local hand space has its origin at the wrist, +Y along the palm and +Z toward the curled fingers. */
export function computeHandJoints3D(
  curl: Readonly<HandPosePreset['curl']>,
  spread: number,
  side: 'left' | 'right',
): Array<{ finger: number; joints: Vec3[] }> {
  const mirror = side === 'left' ? -1 : 1;
  return FINGERS.map(({ x, y, lengths, rest, fan, bends }, finger) => {
    const flex = clampUnit(curl[finger]);
    const splay = rest + fan * clampUnit(spread) + (finger === 0 ? flex * 1.2 : 0);
    const joints: Vec3[] = [{ x: mirror * x, y, z: 0 }];
    let pitch = 0;
    lengths.forEach((length, segment) => {
      pitch += flex * bends[segment];
      const alongPalm = Math.cos(pitch) * length;
      joints.push(vec3Add(joints[segment], {
        x: mirror * Math.sin(splay) * alongPalm,
        y: Math.cos(splay) * alongPalm,
        z: Math.sin(pitch) * length,
      }));
    });
    return { finger, joints };
  });
}
