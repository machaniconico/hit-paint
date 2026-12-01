import type { RGBA } from '../types';
import {
  blendChannel,
  clampRange,
  maskCoverageUnchecked as maskCoverage,
} from './pixel-utils';

type Mask = Uint8ClampedArray | null | undefined;

export interface ReplaceColorOptions {
  from: RGBA;
  to: RGBA;
  tolerance: number;
  fuzziness?: number;
}

function colorDistance(r: number, g: number, b: number, from: RGBA): number {
  return Math.max(
    Math.abs(r - from.r),
    Math.abs(g - from.g),
    Math.abs(b - from.b),
  );
}

function replacementCoverage(distance: number, tolerance: number, fuzziness: number): number {
  if (distance <= tolerance) return 1;
  if (fuzziness <= 0 || distance >= tolerance + fuzziness) return 0;
  return 1 - (distance - tolerance) / fuzziness;
}

export function replaceColor(
  px: Uint8ClampedArray,
  w: number,
  h: number,
  opts: ReplaceColorOptions,
  mask?: Mask,
): void {
  const tolerance = clampRange(opts.tolerance);
  const fuzziness = clampRange(opts.fuzziness ?? 0);
  const totalPixels = Math.max(0, w * h);

  for (let pixel = 0; pixel < totalPixels; pixel++) {
    const maskAmount = maskCoverage(mask, pixel);
    if (maskAmount <= 0) continue;

    const index = pixel * 4;
    const r = px[index];
    const g = px[index + 1];
    const b = px[index + 2];
    const distance = colorDistance(r, g, b, opts.from);
    const amount = replacementCoverage(distance, tolerance, fuzziness) * maskAmount;

    if (amount <= 0) continue;

    px[index] = blendChannel(r, opts.to.r, amount);
    px[index + 1] = blendChannel(g, opts.to.g, amount);
    px[index + 2] = blendChannel(b, opts.to.b, amount);
  }
}
