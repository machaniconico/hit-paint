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

function cubicBezierY(t: number, x1: number, y1: number, x2: number, y2: number): number {
  // Solve x(u) = t via Newton-Raphson then evaluate y(u)
  let u = t;
  for (let i = 0; i < 8; i += 1) {
    const mu = 1 - u;
    const x = 3 * mu * mu * u * x1 + 3 * mu * u * u * x2 + u * u * u;
    const dx = 3 * mu * mu * x1 + 6 * mu * u * (x2 - x1) + 3 * u * u * (1 - x2);
    if (Math.abs(dx) < 1e-9) break;
    u = Math.max(0, Math.min(1, u - (x - t) / dx));
  }
  const mu = 1 - u;
  return 3 * mu * mu * u * y1 + 3 * mu * u * u * y2 + u * u * u;
}

function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (
    (2 * p1)
    + (-p0 + p2) * t
    + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2
    + (-p0 + 3 * p1 - 3 * p2 + p3) * t3
  );
}

/**
 * Pure, deterministic camera pose evaluation at any frame (supports reverse seek identically).
 */
export function evaluateCamera2D(keyframes: readonly CameraKeyframe[], frame: number): CameraPose {
  if (keyframes.length === 0) {
    return { x: 0, y: 0, zoom: 1, rotationDeg: 0 };
  }
  const sorted = [...keyframes].sort((a, b) => a.frame - b.frame);
  if (frame <= sorted[0].frame) {
    const k = sorted[0];
    return { x: k.x, y: k.y, zoom: k.zoom, rotationDeg: k.rotationDeg };
  }
  const last = sorted[sorted.length - 1];
  if (frame >= last.frame) {
    return { x: last.x, y: last.y, zoom: last.zoom, rotationDeg: last.rotationDeg };
  }

  let idx = 0;
  for (let i = 0; i < sorted.length - 1; i += 1) {
    if (frame >= sorted[i].frame && frame < sorted[i + 1].frame) {
      idx = i;
      break;
    }
  }

  const k1 = sorted[idx];
  const k2 = sorted[idx + 1];
  const span = k2.frame - k1.frame;
  const rawT = span > 0 ? (frame - k1.frame) / span : 0;
  const easing = k1.easing ?? 'linear';

  if (easing === 'hold') {
    return { x: k1.x, y: k1.y, zoom: k1.zoom, rotationDeg: k1.rotationDeg };
  }

  // Stationary span: zero coordinate variance
  if (k1.x === k2.x && k1.y === k2.y && k1.zoom === k2.zoom && k1.rotationDeg === k2.rotationDeg) {
    return { x: k1.x, y: k1.y, zoom: k1.zoom, rotationDeg: k1.rotationDeg };
  }

  if (easing === 'catmull-rom') {
    const k0 = sorted[Math.max(0, idx - 1)];
    const k3 = sorted[Math.min(sorted.length - 1, idx + 2)];
    const x = catmullRom(k0.x, k1.x, k2.x, k3.x, rawT);
    const y = catmullRom(k0.y, k1.y, k2.y, k3.y, rawT);
    const logZ = catmullRom(Math.log(k0.zoom), Math.log(k1.zoom), Math.log(k2.zoom), Math.log(k3.zoom), rawT);
    const a1 = k1.rotationDeg;
    const a2 = a1 + shortestAngleDeltaDeg(a1, k2.rotationDeg);
    const a0 = a1 - shortestAngleDeltaDeg(k0.rotationDeg, a1);
    const a3 = a2 + shortestAngleDeltaDeg(k2.rotationDeg, k3.rotationDeg);
    const rot = catmullRom(a0, a1, a2, a3, rawT);
    return { x, y, zoom: Math.exp(logZ), rotationDeg: rot };
  }

  const t = easing === 'cubic-bezier'
    ? cubicBezierY(rawT, ...(k1.bezier ?? [0.42, 0, 0.58, 1]))
    : rawT;

  const x = k1.x + (k2.x - k1.x) * t;
  const y = k1.y + (k2.y - k1.y) * t;
  const zoom = Math.exp(Math.log(k1.zoom) + (Math.log(k2.zoom) - Math.log(k1.zoom)) * t);
  const rotationDeg = k1.rotationDeg + shortestAngleDeltaDeg(k1.rotationDeg, k2.rotationDeg) * t;

  return { x, y, zoom, rotationDeg };
}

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
