import type { RGBA } from '../types';
import { glyph, hasGlyph } from './font5x7';
import { rasterizeNativeGlyph, type NativeGlyphBitmap } from './native-glyph';

export interface RenderTextOptions {
  text: string;
  x: number;
  y: number;
  color: RGBA;
  scale?: number;
  letterSpacing?: number;
  mask?: Uint8ClampedArray | null;
}

export interface MeasureTextOptions {
  scale?: number;
  letterSpacing?: number;
}

export interface TextMetrics {
  width: number;
  height: number;
}

const GLYPH_WIDTH = 5;
const GLYPH_HEIGHT = 7;
const DEFAULT_LETTER_SPACING = 1;
const LINE_GAP = 2;

export function renderText(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  opts: RenderTextOptions,
): void {
  const scale = normalizeInteger(opts.scale, 1);
  const letterSpacing = normalizeSpacing(opts.letterSpacing);
  const lineHeight = GLYPH_HEIGHT * scale + LINE_GAP;
  const srcA = clampByte(opts.color.a) / 255;
  if (srcA <= 0 || width <= 0 || height <= 0) return;

  let penX = Math.trunc(opts.x);
  let penY = Math.trunc(opts.y);
  const originX = penX;

  for (const ch of opts.text) {
    if (ch === '\n') {
      penX = originX;
      penY += lineHeight;
      continue;
    }

    drawGlyphCell(pixels, width, height, penX, penY, ch, opts.color, srcA, scale, opts.mask ?? null);
    penX += GLYPH_WIDTH * scale + letterSpacing;
  }
}

export function measureText(text: string, opts: MeasureTextOptions = {}): TextMetrics {
  const scale = normalizeInteger(opts.scale, 1);
  const letterSpacing = normalizeSpacing(opts.letterSpacing);
  const lines = text.split('\n');
  let maxColumns = 0;

  for (const line of lines) {
    const count = [...line].length;
    const lineWidth = count === 0 ? 0 : count * GLYPH_WIDTH * scale + (count - 1) * letterSpacing;
    if (lineWidth > maxColumns) maxColumns = lineWidth;
  }

  return {
    width: maxColumns,
    height: lines.length === 0 ? 0 : lines.length * GLYPH_HEIGHT * scale + (lines.length - 1) * LINE_GAP,
  };
}

/**
 * 1文字を描く共有 blit 経路(renderText と renderPositionedGlyphs の双方が通る)。
 * - font5x7 収録文字: ビットマップ drawGlyph へ(従来どおりのビット描画)。
 * - 未収録文字(日本語等): rasterizeNativeGlyph で 5x7 セル相当
 *   (GLYPH_WIDTH*scale x GLYPH_HEIGHT*scale) の alpha カバレッジを取得して描く。
 *   カバレッジは compositePixel の色/選択マスク合成計算に通すのみで、
 *   位置決め・送り幅はビットマップと完全に同一規約。
 * - Canvas 不可(headless 等)なら null が返り、何も描かない(従来の未収録挙動)。
 */
export function drawGlyphCell(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
  char: string,
  color: RGBA,
  srcA: number,
  scale: number,
  mask: Uint8ClampedArray | null,
): void {
  if (hasGlyph(char)) {
    drawGlyph(pixels, width, height, x, y, glyph(char), color, srcA, scale, mask);
    return;
  }
  const cellWidth = GLYPH_WIDTH * scale;
  const cellHeight = GLYPH_HEIGHT * scale;
  if (x >= width || y >= height || x + cellWidth <= 0 || y + cellHeight <= 0) return;

  const bitmap = rasterizeNativeGlyph(char, cellWidth, cellHeight);
  if (!bitmap) return;
  drawNativeGlyph(pixels, width, height, x, y, bitmap, color, srcA, mask);
}

function drawNativeGlyph(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
  bitmap: NativeGlyphBitmap,
  color: RGBA,
  srcA: number,
  mask: Uint8ClampedArray | null,
): void {
  // 論理セルは上限超過時に文書より大きくなり得るので、反復は可視範囲に限定する。
  const top = Math.max(0, y);
  const bottom = Math.min(height, y + bitmap.height);
  const left = Math.max(0, x);
  const right = Math.min(width, x + bitmap.width);

  for (let py = top; py < bottom; py++) {
    for (let px = left; px < right; px++) {
      const coverage = bitmap.sampleAlpha(px - x, py - y);
      if (coverage <= 0) continue;
      compositePixel(pixels, width, px, py, color, srcA, mask, coverage);
    }
  }
}

function drawGlyph(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
  rows: number[],
  color: RGBA,
  srcA: number,
  scale: number,
  mask: Uint8ClampedArray | null,
): void {
  for (let gy = 0; gy < GLYPH_HEIGHT; gy++) {
    const row = rows[gy] ?? 0;
    if (row === 0) continue;
    const blockY = y + gy * scale;
    const top = Math.max(0, blockY);
    const bottom = Math.min(height, blockY + scale);
    if (top >= bottom) continue;

    for (let gx = 0; gx < GLYPH_WIDTH; gx++) {
      if (((row >> (GLYPH_WIDTH - 1 - gx)) & 1) === 0) continue;
      const blockX = x + gx * scale;
      const left = Math.max(0, blockX);
      const right = Math.min(width, blockX + scale);
      if (left >= right) continue;

      for (let py = top; py < bottom; py++) {
        for (let px = left; px < right; px++) {
          compositePixel(pixels, width, px, py, color, srcA, mask, 255);
        }
      }
    }
  }
}

/**
 * 1px を合成する。coverage はグリフのカバレッジ(ビットマップは 255 = 従来どおり、
 * ネイティブグリフは alpha 0..255)。色/マスクの合成計算は coverage=255 で
 * 従来実装と IEEE754 上も完全同一(srcA * 1 は正確)。
 */
function compositePixel(
  pixels: Uint8ClampedArray,
  width: number,
  x: number,
  y: number,
  color: RGBA,
  srcA: number,
  mask: Uint8ClampedArray | null,
  coverage: number,
): void {
  const p = y * width + x;
  let effectiveA = srcA * (coverage / 255);
  if (mask) effectiveA *= (mask[p] ?? 0) / 255;
  if (effectiveA <= 0) return;

  const i = p * 4;
  const dstA = pixels[i + 3] / 255;
  const outA = effectiveA + dstA * (1 - effectiveA);
  if (outA <= 0) return;

  const srcR = clampByte(color.r);
  const srcG = clampByte(color.g);
  const srcB = clampByte(color.b);
  pixels[i] = (srcR * effectiveA + pixels[i] * dstA * (1 - effectiveA)) / outA;
  pixels[i + 1] = (srcG * effectiveA + pixels[i + 1] * dstA * (1 - effectiveA)) / outA;
  pixels[i + 2] = (srcB * effectiveA + pixels[i + 2] * dstA * (1 - effectiveA)) / outA;
  pixels[i + 3] = outA * 255;
}

function normalizeInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.trunc(value));
}

function normalizeSpacing(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_LETTER_SPACING;
  return Math.trunc(value);
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, value));
}
