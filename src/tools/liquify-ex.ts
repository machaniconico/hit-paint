/**
 * Gap 1: Extended EX Liquify Engine (Twirl CW/CCW, Reconstruct, Unified Stroke).
 * Headless-safe and lazy-loaded (0 bytes in initial JS bundle).
 */
import { bloatDab, pinchDab, pushDab } from './liquify';

export type LiquifyMode = 'push' | 'bloat' | 'pinch' | 'twirl-cw' | 'twirl-ccw' | 'reconstruct';

export interface LiquifyDabRequest {
  readonly mode: LiquifyMode;
  readonly x: number;
  readonly y: number;
  readonly dx?: number;
  readonly dy?: number;
  readonly radius: number;
  readonly strength: number;
  readonly originalSnapshot?: Uint8ClampedArray;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function sampleBilinear(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  x: number,
  y: number,
  out: Uint8ClampedArray,
  outIdx: number,
): void {
  const sx = clamp(x, 0, w - 1);
  const sy = clamp(y, 0, h - 1);
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const tx = sx - x0;
  const ty = sy - y0;
  const i00 = (y0 * w + x0) * 4;
  const i10 = (y0 * w + x1) * 4;
  const i01 = (y1 * w + x0) * 4;
  const i11 = (y1 * w + x1) * 4;
  for (let c = 0; c < 4; c++) {
    const top = src[i00 + c] * (1 - tx) + src[i10 + c] * tx;
    const bot = src[i01 + c] * (1 - tx) + src[i11 + c] * tx;
    out[outIdx + c] = Math.round(top * (1 - ty) + bot * ty);
  }
}

/** Rotate pixels smoothly around (x, y) within radius. */
export function twirlDab(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  opts: { x: number; y: number; radius: number; strength: number; clockwise: boolean },
): void {
  const str = clamp(opts.strength, 0, 1);
  if (opts.radius <= 0 || str <= 0) return;
  const left = Math.max(0, Math.floor(opts.x - opts.radius));
  const right = Math.min(width - 1, Math.ceil(opts.x + opts.radius));
  const top = Math.max(0, Math.floor(opts.y - opts.radius));
  const bottom = Math.min(height - 1, Math.ceil(opts.y + opts.radius));
  if (left > right || top > bottom) return;

  const src = pixels.slice();
  const sign = opts.clockwise ? -1 : 1;
  const maxAngle = Math.PI * 0.5 * str;

  for (let py = top; py <= bottom; py++) {
    for (let px = left; px <= right; px++) {
      const vx = px - opts.x;
      const vy = py - opts.y;
      const dist = Math.hypot(vx, vy);
      if (dist >= opts.radius) continue;
      const falloff = 1 - dist / opts.radius;
      const angle = sign * maxAngle * falloff * falloff;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const sx = opts.x + vx * cos - vy * sin;
      const sy = opts.y + vx * sin + vy * cos;
      sampleBilinear(src, width, height, sx, sy, pixels, (py * width + px) * 4);
    }
  }
}

/** Smoothly restore warped pixels back toward the pre-liquify snapshot. */
export function reconstructDab(
  pixels: Uint8ClampedArray,
  original: Uint8ClampedArray,
  width: number,
  height: number,
  opts: { x: number; y: number; radius: number; strength: number },
): void {
  const str = clamp(opts.strength, 0, 1);
  if (opts.radius <= 0 || str <= 0 || original.length !== pixels.length) return;
  const left = Math.max(0, Math.floor(opts.x - opts.radius));
  const right = Math.min(width - 1, Math.ceil(opts.x + opts.radius));
  const top = Math.max(0, Math.floor(opts.y - opts.radius));
  const bottom = Math.min(height - 1, Math.ceil(opts.y + opts.radius));
  for (let py = top; py <= bottom; py++) {
    for (let px = left; px <= right; px++) {
      const dist = Math.hypot(px - opts.x, py - opts.y);
      if (dist >= opts.radius) continue;
      const t = (1 - dist / opts.radius) * str;
      const idx = (py * width + px) * 4;
      for (let c = 0; c < 4; c++) {
        pixels[idx + c] = Math.round(pixels[idx + c] + (original[idx + c] - pixels[idx + c]) * t);
      }
    }
  }
}

/** Unified dispatcher for all 6 EX Liquify modes. */
export function applyLiquifyDab(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  req: LiquifyDabRequest,
): void {
  switch (req.mode) {
    case 'push':
      pushDab(pixels, width, height, {
        x: req.x,
        y: req.y,
        dx: req.dx ?? 0,
        dy: req.dy ?? 0,
        radius: req.radius,
        strength: req.strength,
      });
      break;
    case 'bloat':
      bloatDab(pixels, width, height, { x: req.x, y: req.y, radius: req.radius, strength: req.strength });
      break;
    case 'pinch':
      pinchDab(pixels, width, height, { x: req.x, y: req.y, radius: req.radius, strength: req.strength });
      break;
    case 'twirl-cw':
      twirlDab(pixels, width, height, { x: req.x, y: req.y, radius: req.radius, strength: req.strength, clockwise: true });
      break;
    case 'twirl-ccw':
      twirlDab(pixels, width, height, { x: req.x, y: req.y, radius: req.radius, strength: req.strength, clockwise: false });
      break;
    case 'reconstruct':
      if (req.originalSnapshot) {
        reconstructDab(pixels, req.originalSnapshot, width, height, {
          x: req.x,
          y: req.y,
          radius: req.radius,
          strength: req.strength,
        });
      }
      break;
  }
}
