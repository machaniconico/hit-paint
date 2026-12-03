/**
 * Wave 2: Manga Effect Lines Generator (集中線 Focus Lines & 流線 Speed Lines).
 * Deterministic seeded PRNG, tapered strokes, and direct RGBA rasterization.
 */
import type { RGBA } from '../../types';

export interface FocusLinesSpec {
  readonly width: number;
  readonly height: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly innerRadiusPx: number;
  readonly lineCount: number;
  readonly maxThicknessPx: number;
  readonly jitter?: number; // 0..1
  readonly seed?: number;
  readonly color?: RGBA;
}

export interface SpeedLinesSpec {
  readonly width: number;
  readonly height: number;
  readonly angleDeg: number;
  readonly lineCount: number;
  readonly maxThicknessPx: number;
  readonly minLengthRatio?: number; // 0.1..1
  readonly seed?: number;
  readonly color?: RGBA;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function drawTaperedSegment(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  wStart: number,
  wEnd: number,
  color: RGBA,
): void {
  const maxHalf = Math.max(wStart, wEnd) * 0.5 + 1;
  const minX = Math.max(0, Math.floor(Math.min(x0, x1) - maxHalf));
  const maxX = Math.min(width - 1, Math.ceil(Math.max(x0, x1) + maxHalf));
  const minY = Math.max(0, Math.floor(Math.min(y0, y1) - maxHalf));
  const maxY = Math.min(height - 1, Math.ceil(Math.max(y0, y1) + maxHalf));

  const dx = x1 - x0;
  const dy = y1 - y0;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return;

  for (let py = minY; py <= maxY; py += 1) {
    for (let px = minX; px <= maxX; px += 1) {
      const cx = px + 0.5;
      const cy = py + 0.5;
      const t = Math.max(0, Math.min(1, ((cx - x0) * dx + (cy - y0) * dy) / lenSq));
      const dist = Math.hypot(cx - (x0 + dx * t), cy - (y0 + dy * t));
      const halfW = (wStart + (wEnd - wStart) * t) * 0.5;
      if (dist <= halfW) {
        const i = (py * width + px) * 4;
        pixels[i] = color.r;
        pixels[i + 1] = color.g;
        pixels[i + 2] = color.b;
        pixels[i + 3] = color.a;
      }
    }
  }
}

/**
 * Generate manga focus lines (集中線) radiating from `(centerX, centerY)`.
 * Tapered to a sharp point at `innerRadiusPx` and thick toward canvas edges.
 */
export function renderFocusLines(spec: FocusLinesSpec): Uint8ClampedArray {
  const { width, height, centerX, centerY, innerRadiusPx, lineCount, maxThicknessPx } = spec;
  const jitter = Math.max(0, Math.min(1, spec.jitter ?? 0.35));
  const color = spec.color ?? { r: 0, g: 0, b: 0, a: 255 };
  const rand = mulberry32(spec.seed ?? 42);
  const out = new Uint8ClampedArray(width * height * 4);
  const outerR = Math.hypot(width, height);
  const count = Math.max(4, Math.min(600, Math.round(lineCount)));

  for (let i = 0; i < count; i += 1) {
    const baseAngle = (i / count) * Math.PI * 2;
    const angle = baseAngle + (rand() - 0.5) * ((Math.PI * 2) / count) * jitter;
    const r0 = Math.max(4, innerRadiusPx * (1 + (rand() - 0.5) * 0.4 * jitter));
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const thickness = Math.max(1, maxThicknessPx * (0.4 + 0.6 * rand()));
    drawTaperedSegment(
      out,
      width,
      height,
      centerX + cos * r0,
      centerY + sin * r0,
      centerX + cos * outerR,
      centerY + sin * outerR,
      0.5,
      thickness,
      color,
    );
  }
  return out;
}

/**
 * Generate manga speed lines (流線) parallel to `angleDeg`.
 */
export function renderSpeedLines(spec: SpeedLinesSpec): Uint8ClampedArray {
  const { width, height, angleDeg, lineCount, maxThicknessPx } = spec;
  const color = spec.color ?? { r: 0, g: 0, b: 0, a: 255 };
  const rand = mulberry32(spec.seed ?? 108);
  const out = new Uint8ClampedArray(width * height * 4);

  const rad = (angleDeg * Math.PI) / 180;
  const dx = Math.cos(rad);
  const dy = Math.sin(rad);
  const nx = -dy;
  const ny = dx;

  const diag = Math.hypot(width, height);
  const cx = width * 0.5;
  const cy = height * 0.5;
  const count = Math.max(4, Math.min(500, Math.round(lineCount)));
  const minLenRatio = Math.max(0.1, Math.min(1, spec.minLengthRatio ?? 0.45));

  for (let i = 0; i < count; i += 1) {
    const offset = ((i + 0.5) / count - 0.5) * diag + (rand() - 0.5) * (diag / count) * 0.6;
    const len = diag * (minLenRatio + (1 - minLenRatio) * rand());
    const shift = (rand() - 0.5) * (diag - len);
    const mx = cx + nx * offset + dx * shift;
    const my = cy + ny * offset + dy * shift;
    const thickness = Math.max(1, maxThicknessPx * (0.35 + 0.65 * rand()));

    drawTaperedSegment(
      out,
      width,
      height,
      mx - dx * (len * 0.5),
      my - dy * (len * 0.5),
      mx + dx * (len * 0.5),
      my + dy * (len * 0.5),
      0.5,
      thickness,
      color,
    );
  }
  return out;
}
