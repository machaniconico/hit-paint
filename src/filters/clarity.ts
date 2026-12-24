import { boxBlurRgb } from './box-blur-rgb';
import {
  blendFiniteChannel as blendChannel,
  maskCoverage,
  rgbIndex,
  rgbaIndex,
} from './pixel-utils';

export interface ClarityOptions {
  amount: number;
  radius: number;
  mask?: Uint8ClampedArray | null;
}

function clampRadius(radius: number, width: number, height: number): number {
  const maxRadius = Math.max(1, Math.floor(Math.min(width, height) / 2));
  return Math.max(1, Math.min(maxRadius, Math.round(radius)));
}

function midWeight(r: number, g: number, b: number): number {
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  const weight = 1 - Math.abs(luma - 128) / 128;
  if (weight <= 0) return 0;
  if (weight >= 1) return 1;
  return weight;
}

export function clarity(px: Uint8ClampedArray, w: number, h: number, opts: ClarityOptions): void {
  if (
    w <= 0 ||
    h <= 0 ||
    opts.amount === 0 ||
    opts.radius <= 0 ||
    !Number.isFinite(opts.amount) ||
    !Number.isFinite(opts.radius)
  ) {
    return;
  }

  const source = new Uint8ClampedArray(px);
  const radius = clampRadius(opts.radius, w, h);
  const blurred = boxBlurRgb(source, w, h, radius, 4);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const pixel = y * w + x;
      const coverage = maskCoverage(opts.mask, pixel);
      if (coverage <= 0) continue;

      const rgba = rgbaIndex(x, y, w);
      if (source[rgba + 3] === 0) continue;

      const rgb = rgbIndex(x, y, w);
      const weight = midWeight(source[rgba], source[rgba + 1], source[rgba + 2]);
      if (weight <= 0) continue;

      for (let channel = 0; channel < 3; channel++) {
        const original = source[rgba + channel];
        const detail = original - blurred[rgb + channel];
        const filtered = original + opts.amount * detail * weight;
        px[rgba + channel] = blendChannel(original, filtered, coverage);
      }
    }
  }
}
