import type { RGBA } from '../types';
import {
  blendFiniteChannel as blendChannel,
  clampFiniteByte as clamp255,
  clampRange,
  maskCoverage,
} from './pixel-utils';

export interface ChromaKeyOptions {
  key: RGBA;
  tolerance: number;
  softness?: number;
  mask?: Uint8ClampedArray | null;
}

function colorDistance(r: number, g: number, b: number, key: RGBA): number {
  return Math.max(
    Math.abs(r - key.r),
    Math.abs(g - key.g),
    Math.abs(b - key.b),
  );
}

function keyedAlpha(originalAlpha: number, distance: number, tolerance: number, softness: number): number {
  if (distance <= tolerance) return 0;
  if (softness <= 0 || distance > tolerance + softness) return originalAlpha;
  return clamp255(originalAlpha * ((distance - tolerance) / softness));
}

export function chromaKey(
  px: Uint8ClampedArray,
  w: number,
  h: number,
  opts: ChromaKeyOptions,
): void {
  if (w <= 0 || h <= 0) return;

  const tolerance = clampRange(opts.tolerance);
  const softness = clampRange(opts.softness ?? 0);
  const pixelCount = Math.min(w * h, Math.floor(px.length / 4));

  for (let pixel = 0; pixel < pixelCount; pixel++) {
    const coverage = maskCoverage(opts.mask, pixel);
    if (coverage <= 0) continue;

    const index = pixel * 4;
    const originalAlpha = px[index + 3];
    const distance = colorDistance(px[index], px[index + 1], px[index + 2], opts.key);
    const filteredAlpha = keyedAlpha(originalAlpha, distance, tolerance, softness);

    px[index + 3] = blendChannel(originalAlpha, filteredAlpha, coverage);
  }
}
