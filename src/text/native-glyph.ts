import type { NativeGlyphBitmap } from '../types';

export type { NativeGlyphBitmap } from '../types';

export type NativeGlyphStyle = Readonly<{ fontFamily?: string; bold?: boolean; italic?: boolean }>;

type NativeGlyphRasterizer = (
  char: string,
  targetWidth: number,
  targetHeight: number,
  style?: NativeGlyphStyle,
) => NativeGlyphBitmap | null;

let rasterizer: NativeGlyphRasterizer | undefined;

export function registerNativeGlyphRasterizer(provider: NativeGlyphRasterizer): void {
  rasterizer = provider;
}

export function rasterizeNativeGlyph(
  char: string,
  targetWidth: number,
  targetHeight: number,
  style?: NativeGlyphStyle,
): NativeGlyphBitmap | null {
  if (style) {
    if (/^[\p{Cc}\p{Cf}\p{Z}]/u.test(char)) return null;
    return rasterizer?.(char, targetWidth, targetHeight, style) ?? null;
  }
  return rasterizer?.(char, targetWidth, targetHeight) ?? null;
}
