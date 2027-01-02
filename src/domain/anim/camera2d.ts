/**
 * Phase 4 (A3): 2D Camera Folder with log(zoom), shortest-arc angle,
 * Float64 matrix transforms (< 1e-6 px corner error), and 4 interpolation curves.
 */

export type CameraEasing = 'hold' | 'linear' | 'cubic-bezier' | 'catmull-rom';

export interface CameraKeyframe {
  readonly frame: number;
  readonly x: number;
  readonly y: number;
  readonly zoom: number; // > 0
  readonly rotationDeg: number;
  readonly easing?: CameraEasing;
  /** Optional cubic-bezier control points [x1, y1, x2, y2] when easing === 'cubic-bezier'. */
  readonly bezier?: readonly [number, number, number, number];
}

export interface CameraPose {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
  readonly rotationDeg: number;
}

/** Float64 2D affine matrix [a, b, c, d, tx, ty] mapping canvas -> camera viewport. */
export type Float64Mat2D = readonly [number, number, number, number, number, number];

function shortestAngleDeltaDeg(fromDeg: number, toDeg: number): number {
  let diff = ((toDeg - fromDeg) % 360 + 540) % 360 - 180;
  if (diff === -180) diff = 180;
  return diff;
}

export type CameraChannel = keyof CameraPose;
type Bezier = NonNullable<CameraKeyframe['bezier']>;
export const DEFAULT_BEZIER: Bezier = [0.42, 0, 0.58, 1];
export const clampCamera = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export function validBezier(input: unknown): input is Bezier {
  return Array.isArray(input) && input.length === 4 && [0, 1, 2, 3].every(i => Number.isFinite(input[i]));
}

export function normalizeBezier(input: unknown): Bezier {
  if (!validBezier(input)) return DEFAULT_BEZIER;
  const x1 = clampCamera(input[0], 0, 1);
  const x2 = clampCamera(input[2], 0, 1);
  return x1 === input[0] && x2 === input[2] ? input : [x1, input[1], x2, input[3]];
}

const cubic = (u: number, a: number, b: number) =>
  3 * (1 - u) ** 2 * u * a + 3 * (1 - u) * u ** 2 * b + u ** 3;
const slope = (u: number, a: number, b: number) =>
  3 * ((1 - u) ** 2 * a + 2 * (1 - u) * u * (b - a) + u ** 2 * (1 - b));

function solve(t: number, a: number, b: number): number {
  if (t === 0 || t === 1) return t;
  // The only possible interior flat point. Avoid cancellation in X - t near it.
  if (a === 1 && b === 0) return 0.5 + Math.cbrt((t - 0.5) / 4);
  if (t > 0.5) return 1 - solve(1 - t, 1 - b, 1 - a);
  let lo = 0, hi = 1, u = t;
  for (let i = 0; i < 48 && hi - lo > 1e-12; i++) {
    const error = cubic(u, a, b) - t;
    if (error > 0) hi = u;
    else lo = u;
    const dx = slope(u, a, b);
    const next = u - error / dx;
    u = dx > 1e-10 && next > lo && next < hi ? next : (lo + hi) / 2;
  }
  return u;
}

function progressSlope(u: number, [a, c, b, d]: Bezier) {
  // Ratio of the first nonzero Taylor terms, including one-sided endpoint limits.
  const terms = (p: number, q: number) => [
    slope(u, p, q), 3 * ((1 - u) * (q - 2 * p) + u * (1 - 2 * q + p)), 1 - 3 * q + 3 * p,
  ];
  const x = terms(a, b), y = terms(c, d);
  for (let i = 0; i < 3; i++) {
    if (x[i] !== 0) return y[i] / x[i];
    if (y[i] !== 0) return NaN;
  }
  return NaN;
}

const identity: CameraPose = { x: 0, y: 0, zoom: 1, rotationDeg: 0 };
const finite = (n: number) => Number.isFinite(n) ? n : 0;
const pan = (n: number) => clampCamera(finite(n), -1e12, 1e12);
const logMin = Math.log(1e-8), logMax = Math.log(1e8);

export function prepareCameraTrack(input: readonly CameraKeyframe[]) {
  const unique = new Map<number, CameraKeyframe>();
  for (const k of input) {
    const frame = Math.round(k.frame);
    if (!Number.isFinite(k.frame) || k.frame < 0 || !Number.isSafeInteger(frame)) continue;
    const rotation = finite(k.rotationDeg);
    unique.set(frame, {
      frame, x: pan(k.x), y: pan(k.y),
      zoom: Number.isFinite(k.zoom) && k.zoom > 0 ? clampCamera(k.zoom, 1e-8, 1e8) : 1,
      rotationDeg: Math.abs(rotation) > 1e12 ? rotation % 360 : rotation,
      easing: k.easing === 'hold' || k.easing === 'catmull-rom' || k.easing === 'cubic-bezier' ? k.easing : 'linear',
      bezier: normalizeBezier(k.bezier),
    });
  }
  const keys = [...unique.values()].sort((a, b) => a.frame - b.frame);
  let angle = 0;
  const internal = keys.map((k, i) => {
    angle = i ? angle + shortestAngleDeltaDeg(keys[i - 1].rotationDeg, k.rotationDeg) : k.rotationDeg;
    return { ...k, zoom: Math.log(k.zoom), rotationDeg: angle };
  });
  return { keys, internal };
}
export type CameraTrack = ReturnType<typeof prepareCameraTrack>;

export function cameraIndex({ keys }: CameraTrack, frame: number) {
  let lo = 0, hi = keys.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (keys[mid].frame <= frame) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

type Velocity = Record<keyof CameraPose, number | null>;
/** At t=1 return the left limit (including hold). Rotation is local to the start key. */
export function evaluateCameraSegment({ keys, internal }: CameraTrack, i: number, t: number, withVelocity = false) {
  const left = keys[i], right = keys[i + 1];
  const span = right.frame - left.frame;
  const pose = { ...identity };
  const velocity: Velocity = { ...identity, zoom: 0 };
  const still = left.easing === 'hold' || (left.x === right.x && left.y === right.y &&
    left.zoom === right.zoom && left.rotationDeg === right.rotationDeg);
  let progress = t, rate = 1;
  if (!still && left.easing === 'cubic-bezier') {
    const b = normalizeBezier(left.bezier);
    const u = solve(t, b[0], b[2]);
    progress = cubic(u, b[1], b[3]);
    if (withVelocity) rate = progressSlope(u, b);
  }
  for (const ch of ['x', 'y', 'zoom', 'rotationDeg'] as const) {
    const a = internal[i][ch], b = internal[i + 1][ch];
    let q = a, speed = 0;
    if (!still && left.easing === 'catmull-rom') {
      const prev = internal[i - 1]?.[ch] ?? a, next = internal[i + 2]?.[ch] ?? b;
      const c1 = (b - prev) / 2;
      const c2 = (2 * prev - 5 * a + 4 * b - next) / 2;
      const c3 = (-prev + 3 * a - 3 * b + next) / 2;
      q += t * (c1 + t * (c2 + t * c3));
      if (withVelocity) speed = (c1 + t * (2 * c2 + 3 * t * c3)) / span;
    } else if (!still && a !== b) {
      q += (b - a) * progress;
      if (withVelocity) speed = (b - a) * rate / span;
    }
    // Preserve exact endpoints even if the polynomial loses low bits by cancellation.
    if (!still && t === 1) q = b;
    const zoom = ch === 'zoom', angle = ch === 'rotationDeg';
    const min = zoom ? logMin : angle ? -Infinity : -1e12;
    const max = zoom ? logMax : angle ? Infinity : 1e12;
    if (!Number.isFinite(q) || (angle && Math.abs(q) > Number.MAX_SAFE_INTEGER)) {
      q = a;
      speed = NaN;
    } else if (q < min || q > max) {
      q = clampCamera(q, min, max);
      speed = 0;
    } else if ((q === min || q === max) && speed !== 0 && t > 0 && t < 1) speed = NaN;
    pose[ch] = angle ? left.rotationDeg + (q - a)
      : q === a ? left[ch] : q === b ? right[ch] : zoom ? clampCamera(Math.exp(q), 1e-8, 1e8) : q;
    if (withVelocity) {
      if (zoom) speed *= pose.zoom;
      velocity[ch] = Number.isFinite(speed) ? speed : null;
    }
  }
  return { pose, velocity };
}

export function evaluatePreparedCamera(track: CameraTrack, frame: number): CameraPose {
  const i = cameraIndex(track, frame);
  const k = track.keys[Math.max(0, i)], next = track.keys[i + 1];
  if (!k) return { ...identity };
  if (i < 0 || !next || frame === k.frame) {
    const { x, y, zoom, rotationDeg } = k;
    return { x, y, zoom, rotationDeg };
  }
  return evaluateCameraSegment(track, i, (frame - k.frame) / (next.frame - k.frame)).pose;
}

export function evaluateCamera2D(keys: readonly CameraKeyframe[], frame: number): CameraPose {
  return evaluatePreparedCamera(prepareCameraTrack(keys), frame);
}

// Shared by the camera form and graph. Keep the renderer and sampler out of the dock's static imports.
type Keys = readonly CameraKeyframe[];
export type EditResult = {
  readonly keys: Keys;
  readonly selectedFrame: number | null;
  readonly status: 'applied' | 'unchanged' | 'occupied' | 'missing' | 'invalid' | 'empty-range';
};
export function normalizeChannelValue(channel: CameraChannel, value: number) {
  if (!Number.isFinite(value)) return null;
  if (channel === 'zoom') return clampCamera(value, 0.25, 4);
  if (channel === 'rotationDeg') return Math.abs(value) <= 180 ? value : ((value % 360 + 540) % 360) - 180;
  return clampCamera(value, -1e6, 1e6);
}

export function applyChannelValue(key: CameraKeyframe, channel: CameraChannel, value: number) {
  const n = normalizeChannelValue(channel, value);
  if (n === null) return null;
  if (key[channel] === n || (channel === 'rotationDeg' && (value - key[channel]) % 360 === 0)) return key;
  return { ...key, [channel]: n };
}

export function clampCameraFrame(frame: number, frameCount: number) {
  const count = Math.trunc(frameCount);
  return Number.isFinite(frame) && Number.isSafeInteger(count) && count > 0
    ? Math.round(clampCamera(frame, 0, count - 1)) : null;
}

type Patch = Partial<Omit<CameraKeyframe, 'frame'>>;
type Operation = 'move' | 'duplicate' | 'insert' | 'delete';
export function editCameraKeys(keys: Keys, op: Operation, from: number, to: number, count: number, patch: Patch = {}): EditResult {
  const unique = new Map(keys.map(k => [k.frame, k]));
  const source = op !== 'insert' && Number.isSafeInteger(from) && from >= 0 && from < Math.trunc(count)
    ? unique.get(from) : undefined;
  const reject = (status: EditResult['status']): EditResult => ({ keys, status, selectedFrame: source?.frame ?? null });
  if (clampCameraFrame(0, count) === null) return reject('empty-range');
  if (!source && op !== 'insert') return reject('missing');
  const frame = clampCameraFrame(to, count);
  if (frame === null) return reject('invalid');
  if (op !== 'delete' && (op !== 'move' || frame !== from) && unique.has(frame)) return reject('occupied');
  let next = source ?? { frame, x: 0, y: 0, zoom: 1, rotationDeg: 0, easing: 'linear' };
  for (const ch of ['x', 'y', 'zoom', 'rotationDeg'] as const) {
    if (!(ch in patch)) continue;
    const result = applyChannelValue(next, ch, patch[ch]!);
    if (!result) return reject('invalid');
    next = result;
  }
  if ('easing' in patch && patch.easing !== next.easing) {
    if (!patch.easing || !['linear','hold','cubic-bezier','catmull-rom'].includes(patch.easing)) return reject('invalid');
    next = { ...next, easing: patch.easing };
  }
  if ('bezier' in patch) {
    if (!validBezier(patch.bezier)) return reject('invalid');
    const bezier = normalizeBezier(patch.bezier);
    if (!validBezier(next.bezier) || !bezier.every((n, i) => n === next.bezier?.[i])) next = { ...next, bezier };
  }
  if (op === 'move' && next === source && frame === from) return reject('unchanged');
  if (op === 'move' || op === 'delete') unique.delete(from);
  if (op !== 'delete') unique.set(frame, { ...next, frame });
  return { keys: [...unique.values()].sort((a, b) => a.frame - b.frame),
    selectedFrame: op === 'delete' ? null : frame, status: 'applied' };
}

export function insertCameraKey(keys: Keys, at: number, count: number, pose?: CameraPose) {
  const { x, y, zoom, rotationDeg } = pose ?? evaluateCamera2D(keys, clampCameraFrame(at, count) ?? 0);
  return editCameraKeys(keys, 'insert', at, at, count, { x, y, zoom, rotationDeg });
}
export const deleteCameraKey = (keys: Keys, at: number, count: number) => editCameraKeys(keys, 'delete', at, at, count);
export const patchCameraKey = (keys: Keys, at: number, count: number, patch: Patch) =>
  editCameraKeys(keys, 'move', at, at, count, patch);

/**
 * Build Float64 2D camera matrix mapping canvas coordinates -> viewport coordinates,
 * and its exact inverse (< 1e-6 px corner roundtrip error).
 */
export function cameraPoseToMatrix(pose: CameraPose, viewWidth: number, viewHeight: number): Float64Mat2D {
  const rad = (-pose.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad) * pose.zoom;
  const sin = Math.sin(rad) * pose.zoom;
  const cx = viewWidth * 0.5;
  const cy = viewHeight * 0.5;
  // Translate(-pose.x, -pose.y) -> Rotate(-rot) * Scale(zoom) -> Translate(cx, cy)
  const tx = cx - (cos * pose.x - sin * pose.y);
  const ty = cy - (sin * pose.x + cos * pose.y);
  return [cos, sin, -sin, cos, tx, ty];
}

export function invertMat2D(m: Float64Mat2D): Float64Mat2D {
  const [a, b, c, d, tx, ty] = m;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-18) throw new Error('Singular camera matrix');
  const inv = 1 / det;
  return [
    d * inv,
    -b * inv,
    -c * inv,
    a * inv,
    (c * ty - d * tx) * inv,
    (b * tx - a * ty) * inv,
  ];
}

export function applyMat2D(m: Float64Mat2D, x: number, y: number): { x: number; y: number } {
  return {
    x: m[0] * x + m[2] * y + m[4],
    y: m[1] * x + m[3] * y + m[5],
  };
}
