import { boxBlurRgb } from './box-blur-rgb';
import {
  alphaMaskCoverage as maskCoverage,
  blendChannel,
  luma,
  rgbIndex,
  rgbaIndex,
} from './pixel-utils';

export interface BloomOptions {
  threshold: number;
  radius: number;
  intensity: number;
  mask?: Uint8ClampedArray | null;
}

export function bloom(px: Uint8ClampedArray, w: number, h: number, opts: BloomOptions): void {
  if (
    w <= 0 ||
    h <= 0 ||
    opts.intensity <= 0 ||
    opts.radius <= 0 ||
    opts.threshold >= 255 ||
    !Number.isFinite(opts.intensity) ||
    !Number.isFinite(opts.radius) ||
    !Number.isFinite(opts.threshold)
  ) {
    return;
  }

  const source = new Uint8ClampedArray(px);
  const threshold = Math.max(0, Math.min(255, opts.threshold));
  const radius = Math.max(1, Math.round(opts.radius));
  const glow = new Float64Array(w * h * 3);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const rgba = rgbaIndex(x, y, w);
      if (luma(source[rgba], source[rgba + 1], source[rgba + 2]) <= threshold) continue;

      const rgb = rgbIndex(x, y, w);
      glow[rgb] = source[rgba];
      glow[rgb + 1] = source[rgba + 1];
      glow[rgb + 2] = source[rgba + 2];
    }
  }

  const blurred = boxBlurRgb(glow, w, h, radius, 3);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const pixel = y * w + x;
      const coverage = maskCoverage(opts.mask, pixel);
      if (coverage <= 0) continue;

      const rgba = rgbaIndex(x, y, w);
      const rgb = rgbIndex(x, y, w);

      for (let channel = 0; channel < 3; channel++) {
        const original = source[rgba + channel];
        const filtered = original + blurred[rgb + channel] * opts.intensity;
        px[rgba + channel] = blendChannel(original, filtered, coverage);
      }
    }
  }
}
