import {
  blendFiniteChannel as blendChannel,
  maskOrAlphaCoverage as maskCoverage,
  rgbaIndex,
  sampleBilinear,
} from './pixel-utils';

export interface ChromaticOptions {
  amount: number;
  cx?: number;
  cy?: number;
  mask?: Uint8ClampedArray | null;
}

export function chromaticAberration(px: Uint8ClampedArray, w: number, h: number, opts: ChromaticOptions): void {
  if (w <= 0 || h <= 0 || opts.amount === 0 || !Number.isFinite(opts.amount)) return;

  const cx = opts.cx ?? w / 2;
  const cy = opts.cy ?? h / 2;
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return;

  const maxDist = Math.hypot(w / 2, h / 2);
  if (maxDist <= 0) return;

  const pixelCount = w * h;
  const source = new Uint8ClampedArray(px);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const pixel = y * w + x;
      const coverage = maskCoverage(opts.mask, pixel, pixelCount);
      if (coverage <= 0) continue;

      const dx = x - cx;
      const dy = y - cy;
      const distance = Math.hypot(dx, dy);
      const dst = rgbaIndex(x, y, w);

      if (distance === 0) {
        px[dst] = source[dst];
        px[dst + 1] = source[dst + 1];
        px[dst + 2] = source[dst + 2];
        px[dst + 3] = source[dst + 3];
        continue;
      }

      const offset = (distance / maxDist) * opts.amount;
      const ux = dx / distance;
      const uy = dy / distance;
      const red = sampleBilinear(source, w, h, x + ux * offset, y + uy * offset).r;
      const blue = sampleBilinear(source, w, h, x - ux * offset, y - uy * offset).b;

      px[dst] = blendChannel(source[dst], red, coverage);
      px[dst + 1] = source[dst + 1];
      px[dst + 2] = blendChannel(source[dst + 2], blue, coverage);
      px[dst + 3] = source[dst + 3];
    }
  }
}
