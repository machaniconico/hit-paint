import type { RGBA } from '../types';

type Mask = Uint8ClampedArray | null | undefined;

export function clampByte(value: number): number {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return Math.round(value);
}

// Filters using this variant treat all non-finite samples as zero.
export function clampFiniteByte(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 255) return 255;
  return Math.round(value);
}

export function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export function clampRange(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 255) return 255;
  return value;
}

export function clampCoord(value: number, max: number): number {
  if (value <= 0) return 0;
  if (value >= max) return max;
  return value;
}

export function blendChannel(original: number, filtered: number, coverage: number): number {
  if (coverage <= 0) return original;
  if (coverage >= 1) return clampByte(filtered);
  return clampByte(original + (filtered - original) * coverage);
}

export function blendFiniteChannel(original: number, filtered: number, coverage: number): number {
  if (coverage <= 0) return original;
  if (coverage >= 1) return clampFiniteByte(filtered);
  return clampFiniteByte(original + (filtered - original) * coverage);
}

export function rgbaIndex(x: number, y: number, width: number): number {
  return (y * width + x) * 4;
}

export function pixelCount(pixels: Uint8ClampedArray, width: number, height: number): number {
  return Math.max(0, Math.min(width * height, Math.floor(pixels.length / 4)));
}

export function rgbIndex(x: number, y: number, width: number): number {
  return (y * width + x) * 3;
}

export function maskCoverage(mask: Mask, pixel: number): number {
  return mask ? (mask[pixel] ?? 0) / 255 : 1;
}

// Preserve NaN for callers whose mask has no entry for this pixel.
export function maskCoverageUnchecked(mask: Mask, pixel: number): number {
  return mask ? mask[pixel] / 255 : 1;
}

export function alphaMaskCoverage(mask: Mask, pixel: number): number {
  return mask ? (mask[pixel * 4 + 3] ?? 0) / 255 : 1;
}

// These filters also accept an RGBA mask and read coverage from its alpha channel.
export function maskOrAlphaCoverage(mask: Mask, pixel: number, pixelCount: number): number {
  if (!mask) return 1;
  if (mask.length === pixelCount * 4) return (mask[pixel * 4 + 3] ?? 0) / 255;
  return (mask[pixel] ?? 0) / 255;
}

export function luma(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

export function byteLuma(r: number, g: number, b: number): number {
  return clampByte(0.299 * r + 0.587 * g + 0.114 * b);
}

function bilinearChannel(
  source: Uint8ClampedArray,
  c00: number,
  c10: number,
  c01: number,
  c11: number,
  channel: number,
  tx: number,
  ty: number,
): number {
  const top = source[c00 + channel] + (source[c10 + channel] - source[c00 + channel]) * tx;
  const bottom = source[c01 + channel] + (source[c11 + channel] - source[c01 + channel]) * tx;
  return top + (bottom - top) * ty;
}

export function sampleBilinear(source: Uint8ClampedArray, width: number, height: number, x: number, y: number): RGBA {
  const sx = clampCoord(x, width - 1);
  const sy = clampCoord(y, height - 1);
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = sx - x0;
  const ty = sy - y0;
  const c00 = rgbaIndex(x0, y0, width);
  const c10 = rgbaIndex(x1, y0, width);
  const c01 = rgbaIndex(x0, y1, width);
  const c11 = rgbaIndex(x1, y1, width);

  return {
    r: bilinearChannel(source, c00, c10, c01, c11, 0, tx, ty),
    g: bilinearChannel(source, c00, c10, c01, c11, 1, tx, ty),
    b: bilinearChannel(source, c00, c10, c01, c11, 2, tx, ty),
    a: bilinearChannel(source, c00, c10, c01, c11, 3, tx, ty),
  };
}
