import {
  blendChannel,
  clampByte as clamp255,
  luma,
  maskCoverage,
} from './pixel-utils';

export type RGBA = [number, number, number, number];

export interface DuotoneOptions {
  shadow: RGBA;
  highlight: RGBA;
  mask?: Uint8ClampedArray | null;
}

export function duotone(px: Uint8ClampedArray, w: number, h: number, opts: DuotoneOptions): void {
  if (w <= 0 || h <= 0) return;

  const totalPixels = Math.min(w * h, Math.floor(px.length / 4));

  for (let pixel = 0; pixel < totalPixels; pixel++) {
    const coverage = maskCoverage(opts.mask, pixel);
    if (coverage <= 0) continue;

    const i = pixel * 4;
    const t = luma(px[i], px[i + 1], px[i + 2]) / 255;
    const newR = clamp255(opts.shadow[0] + t * (opts.highlight[0] - opts.shadow[0]));
    const newG = clamp255(opts.shadow[1] + t * (opts.highlight[1] - opts.shadow[1]));
    const newB = clamp255(opts.shadow[2] + t * (opts.highlight[2] - opts.shadow[2]));

    px[i] = blendChannel(px[i], newR, coverage);
    px[i + 1] = blendChannel(px[i + 1], newG, coverage);
    px[i + 2] = blendChannel(px[i + 2], newB, coverage);
  }
}
