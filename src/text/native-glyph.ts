import type { NativeGlyphBitmap } from '../types';

export type { NativeGlyphBitmap } from '../types';

type NativeGlyphRasterizer = (
  char: string,
  targetWidth: number,
  targetHeight: number,
) => NativeGlyphBitmap | null;

let rasterizer: NativeGlyphRasterizer | undefined;

export function registerNativeGlyphRasterizer(provider: NativeGlyphRasterizer): void {
  rasterizer = provider;
}

export function rasterizeNativeGlyph(
  char: string,
  targetWidth: number,
  targetHeight: number,
): NativeGlyphBitmap | null {
  return rasterizer?.(char, targetWidth, targetHeight) ?? null;
}
