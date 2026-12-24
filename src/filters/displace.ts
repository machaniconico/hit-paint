import {
  blendFiniteChannel as blendChannel,
  maskOrAlphaCoverage as maskCoverage,
  rgbaIndex,
  sampleBilinear,
} from './pixel-utils';

export interface DisplaceOptions {
  map: Uint8ClampedArray;
  scaleX: number;
  scaleY: number;
  mask?: Uint8ClampedArray | null;
}

function displacementFromChannel(map: Uint8ClampedArray, index: number, scale: number): number {
  if (scale === 0 || index >= map.length) return 0;

  const channel = map[index];
  if (channel === 128) return 0;
  return (channel / 255 - 0.5) * 2 * scale;
}

export function displace(px: Uint8ClampedArray, w: number, h: number, opts: DisplaceOptions): void {
  if (w <= 0 || h <= 0) return;

  const scaleX = Number.isFinite(opts.scaleX) ? opts.scaleX : 0;
  const scaleY = Number.isFinite(opts.scaleY) ? opts.scaleY : 0;
  if (scaleX === 0 && scaleY === 0) return;

  const pixelCount = w * h;
  const source = new Uint8ClampedArray(px);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const pixel = y * w + x;
      const coverage = maskCoverage(opts.mask, pixel, pixelCount);
      if (coverage <= 0) continue;

      const dst = rgbaIndex(x, y, w);
      const dx = displacementFromChannel(opts.map, dst, scaleX);
      const dy = displacementFromChannel(opts.map, dst + 1, scaleY);
      if (dx === 0 && dy === 0) continue;

      const sampled = sampleBilinear(source, w, h, x + dx, y + dy);
      px[dst] = blendChannel(source[dst], sampled.r, coverage);
      px[dst + 1] = blendChannel(source[dst + 1], sampled.g, coverage);
      px[dst + 2] = blendChannel(source[dst + 2], sampled.b, coverage);
      px[dst + 3] = blendChannel(source[dst + 3], sampled.a, coverage);
    }
  }
}
