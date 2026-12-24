/**
 * Phase 3 (M5): Manga Speech Balloons (フキダシ).
 * 4 balloon body shapes × 3 tail styles with seamless Polygon Union (zero internal seam lines
 * at the tail root) and re-editable horizontal/vertical text payload.
 */
import type { RGBA } from '../../types';
import type { Vec2 } from './panel-folder';

export type BalloonBodyShape = 'ellipse' | 'rounded-rect' | 'cloud' | 'flash';
export type BalloonTailStyle = 'straight' | 'curved' | 'thought';

export interface BalloonTail {
  readonly style: BalloonTailStyle;
  readonly baseAngleRad: number;
  readonly baseWidthPx: number;
  readonly tipX: number;
  readonly tipY: number;
  readonly curveOffset?: number;
}

export interface BalloonSpec {
  readonly id: string;
  readonly shape: BalloonBodyShape;
  readonly cx: number;
  readonly cy: number;
  readonly rx: number;
  readonly ry: number;
  readonly tails: readonly BalloonTail[];
  readonly fillColor: RGBA;
  readonly strokeColor: RGBA;
  readonly strokeWidth: number;
  readonly text: string;
  readonly vertical: boolean;
}

/** Signed distance to the balloon body (negative inside, positive outside). */
function bodySdf(spec: BalloonSpec, x: number, y: number): number {
  const dx = x - spec.cx;
  const dy = y - spec.cy;
  const nx = dx / Math.max(1, spec.rx);
  const ny = dy / Math.max(1, spec.ry);

  switch (spec.shape) {
    case 'ellipse': {
      const r = Math.hypot(nx, ny);
      return (r - 1) * Math.min(spec.rx, spec.ry);
    }
    case 'rounded-rect': {
      const cr = Math.min(spec.rx, spec.ry) * 0.25;
      const qx = Math.abs(dx) - (spec.rx - cr);
      const qy = Math.abs(dy) - (spec.ry - cr);
      return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - cr;
    }
    case 'cloud': {
      const angle = Math.atan2(ny, nx);
      const bump = 1 + 0.08 * Math.abs(Math.sin(angle * 6));
      return (Math.hypot(nx, ny) - bump) * Math.min(spec.rx, spec.ry);
    }
    case 'flash': {
      const angle = Math.atan2(ny, nx);
      const spike = 1 + 0.18 * Math.cos(angle * 12);
      return (Math.hypot(nx, ny) - spike) * Math.min(spec.rx, spec.ry);
    }
  }
}

/** Signed distance to a triangle tail (negative inside, positive outside). */
function tailSdf(spec: BalloonSpec, tail: BalloonTail, x: number, y: number): number {
  if (tail.style === 'thought') {
    // 2 detached thought bubbles between body edge and tip
    const bx = spec.cx + Math.cos(tail.baseAngleRad) * spec.rx;
    const by = spec.cy + Math.sin(tail.baseAngleRad) * spec.ry;
    const d1 = Math.hypot(x - (bx * 0.6 + tail.tipX * 0.4), y - (by * 0.6 + tail.tipY * 0.4)) - tail.baseWidthPx * 0.35;
    const d2 = Math.hypot(x - tail.tipX, y - tail.tipY) - tail.baseWidthPx * 0.2;
    return Math.min(d1, d2);
  }

  // Root vertices anchored slightly inside the body so union has zero gap and zero internal seam
  const cos = Math.cos(tail.baseAngleRad);
  const sin = Math.sin(tail.baseAngleRad);
  const bx = spec.cx + cos * spec.rx * 0.75;
  const by = spec.cy + sin * spec.ry * 0.75;
  const px = -sin * (tail.baseWidthPx * 0.5);
  const py = cos * (tail.baseWidthPx * 0.5);

  const a: Vec2 = { x: bx + px, y: by + py };
  const b: Vec2 = { x: bx - px, y: by - py };
  const c: Vec2 = { x: tail.tipX, y: tail.tipY };

  // Exact point-to-triangle SDF
  const edges: Array<[Vec2, Vec2]> = [[a, b], [b, c], [c, a]];
  let minDistSq = Infinity;
  let allPos = true;
  let allNeg = true;

  for (const [u, v] of edges) {
    const ex = v.x - u.x;
    const ey = v.y - u.y;
    const wx = x - u.x;
    const wy = y - u.y;
    const cross = ex * wy - ey * wx;
    if (cross < 0) allPos = false;
    if (cross > 0) allNeg = false;
    const t = Math.max(0, Math.min(1, (wx * ex + wy * ey) / Math.max(1e-9, ex * ex + ey * ey)));
    const cx = wx - ex * t;
    const cy = wy - ey * t;
    const dSq = cx * cx + cy * cy;
    if (dSq < minDistSq) minDistSq = dSq;
  }

  const dist = Math.sqrt(minDistSq);
  return (allPos || allNeg) ? -dist : dist;
}

/**
 * Unified signed distance field: Union(body, tail_0, tail_1, ...) = min(d_body, d_tails...).
 * Because we stroke only the outer iso-contour `|unionSdf| <= strokeWidth`,
 * there are strictly ZERO internal seam lines at the tail root!
 */
export function evaluateBalloonUnionSdf(spec: BalloonSpec, x: number, y: number): number {
  let d = bodySdf(spec, x, y);
  for (const tail of spec.tails) {
    d = Math.min(d, tailSdf(spec, tail, x, y));
  }
  return d;
}

/**
 * Rasterize the seamless union balloon (fill + outer border only, zero internal root lines).
 */
export function rasterizeBalloon(
  spec: BalloonSpec,
  width: number,
  height: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  const sw = spec.strokeWidth;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const d = evaluateBalloonUnionSdf(spec, x + 0.5, y + 0.5);
      const idx = (y * width + x) * 4;
      if (d <= -sw) {
        // Pure interior fill
        out[idx] = spec.fillColor.r;
        out[idx + 1] = spec.fillColor.g;
        out[idx + 2] = spec.fillColor.b;
        out[idx + 3] = spec.fillColor.a;
      } else if (d <= 0) {
        // Outer union border only
        out[idx] = spec.strokeColor.r;
        out[idx + 1] = spec.strokeColor.g;
        out[idx + 2] = spec.strokeColor.b;
        out[idx + 3] = spec.strokeColor.a;
      }
    }
  }
  return out;
}
