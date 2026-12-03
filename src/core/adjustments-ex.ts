/**
 * Gap 1: Extended Non-Destructive Adjustment Layers (Tone Curve & Gradient Map).
 * Registered lazily onto the core compositor so initial JS bundle stays under 125 KB gzip.
 */
import { blendChannel, clamp01, clampByte as clamp255, maskCoverageUnchecked as maskCoverage } from './pixel-utils';
import { registerExtendedAdjustmentFilter } from './compositor';
import type { AdjustmentSpec } from '../types';

type Mask = Uint8ClampedArray | null | undefined;

export function adjustToneCurve(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  points: ReadonlyArray<readonly [number, number]>,
  mask?: Mask,
): Uint8ClampedArray {
  const pts = (points.length > 1 ? points : [[0, 0], [255, 255]]).slice().sort((a, b) => a[0] - b[0]);
  const lut = new Uint8Array(256);
  for (let v = 0, s = 0; v < 256; v++) {
    while (s < pts.length - 2 && pts[s + 1][0] < v) s++;
    const [x0, y0] = pts[s];
    const [x1, y1] = pts[s + 1];
    const t = clamp01(x1 > x0 ? (v - x0) / (x1 - x0) : 0);
    lut[v] = clamp255(y0 + (y1 - y0) * t * t * (3 - 2 * t));
  }
  for (let p = 0; p < width * height; p++) {
    const cov = maskCoverage(mask, p);
    if (cov <= 0) continue;
    const i = p * 4;
    for (let c = 0; c < 3; c++) pixels[i + c] = blendChannel(pixels[i + c], lut[pixels[i + c]], cov);
  }
  return pixels;
}

export function adjustGradientMap(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  stops: ReadonlyArray<{ pos: number; r: number; g: number; b: number }>,
  mask?: Mask,
): Uint8ClampedArray {
  const st = (stops.length > 1 ? stops : [{ pos: 0, r: 0, g: 0, b: 0 }, { pos: 1, r: 255, g: 255, b: 255 }])
    .slice()
    .sort((a, b) => a.pos - b.pos);
  const lut = new Uint8Array(768);
  for (let v = 0, s = 0; v < 256; v++) {
    const t = v / 255;
    while (s < st.length - 2 && st[s + 1].pos < t) s++;
    const a = st[s];
    const b = st[s + 1];
    const u = clamp01(b.pos > a.pos ? (t - a.pos) / (b.pos - a.pos) : 0);
    lut[v * 3] = clamp255(a.r + (b.r - a.r) * u);
    lut[v * 3 + 1] = clamp255(a.g + (b.g - a.g) * u);
    lut[v * 3 + 2] = clamp255(a.b + (b.b - a.b) * u);
  }
  for (let p = 0; p < width * height; p++) {
    const cov = maskCoverage(mask, p);
    if (cov <= 0) continue;
    const i = p * 4;
    const o = clamp255(0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]) * 3;
    for (let c = 0; c < 3; c++) pixels[i + c] = blendChannel(pixels[i + c], lut[o + c], cov);
  }
  return pixels;
}

export function applyExtendedAdjustment(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  adjustment: AdjustmentSpec,
): void {
  if (adjustment.type === 'tone-curve') {
    adjustToneCurve(pixels, width, height, adjustment.curvePoints ?? []);
  } else if (adjustment.type === 'gradient-map') {
    adjustGradientMap(pixels, width, height, adjustment.gradientStops ?? []);
  }
}

registerExtendedAdjustmentFilter(applyExtendedAdjustment);
