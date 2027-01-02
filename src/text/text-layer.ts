import type { NativeGlyphStyle } from './native-glyph';
import { layoutJapaneseCells } from '../domain/manga/japanese-cells';
import { copyTextData, readJapanese, validJapanesePatch } from '../domain/manga/japanese-options';
import type { RGBA, TextLayerData, TextPathInput } from '../types';
import { GLYPH_WIDTH, GLYPH_HEIGHT, drawTypesetGlyphBox, drawGlyphCell, measureText, renderText } from './index';
import { layoutText, type TextAlign } from './text-layout';
import { layoutVerticalText } from './text-vertical';
import { layoutTextOnPath } from './text-on-path';
import type { VectorPath, PathPoint } from '../vector/path';

/**
 * US-4604 配線: TextLayerData を整列/縦書き/パス追従に拡張。
 *
 * 設計判断:
 * - 拡張フィールド(align/maxWidth/vertical/pathPoints)が「全て未指定」の
 *   ときは renderText を直接呼び、収録済み文字の画素を維持する。
 *   1つでも拡張が有効なときだけ layoutText/layoutVerticalText/layoutTextOnPath による
 *   配置を経由し、共通の renderPositionedGlyphs でスタンプする。
 * - グリフ描画は index.ts の共有 blit 経路(drawGlyphCell)を通る。ASCII はビットマップ、
 *   未収録文字(日本語等)はネイティブフォントの alpha カバレッジを同一の合成計算へ通す。
 */

export type { TextLayerData, TextPathInput } from '../types';

const DEFAULT_TEXT_LAYER_DATA: TextLayerData = {
  text: '',
  x: 0,
  y: 0,
  color: { r: 0, g: 0, b: 0, a: 255 },
  scale: 1,
  letterSpacing: 1,
};

export function createTextLayerData(partial: Partial<TextLayerData> = {}): TextLayerData {
  // Drop an invalid descriptor without evaluating its getter or losing ordinary edits.
  const descriptors = Object.getOwnPropertyDescriptors(partial);
  if (!validJapanesePatch(partial)) delete descriptors.japaneseTypeset;
  const safe = Object.fromEntries(Object.entries(descriptors)
    .filter(([, d]) => d.enumerable && 'value' in d)
    .map(([key, d]) => [key, d.value]));
  const data = copyTextData(DEFAULT_TEXT_LAYER_DATA, safe);
  data.color = { ...(data.color ?? DEFAULT_TEXT_LAYER_DATA.color) };
  return data;
}

/** 拡張(整列/縦書き/パス追従)が1つでも有効か。false なら従来 renderText 経路。 */
function hasLayoutExtension(data: TextLayerData): boolean {
  return (
    data.vertical === true
    || data.pathPoints !== undefined
    || data.maxWidth !== undefined
    || (data.align !== undefined && data.align !== 'left')
  );
}

/** TextPathInput を VectorPath へ正規化(配列なら closed=false の VectorPath に包む)。 */
function toVectorPath(input: TextPathInput): VectorPath {
  if (Array.isArray(input)) return { points: input, closed: false };
  return input;
}

/**
 * 配置済みグリフ列({char,x,y})を pixels へスタンプする純粋ヘルパ。
 * - index.ts の共有 blit 経路(drawGlyphCell)で描く。ASCII は 5x7 ビットマップ、
 *   未収録文字はネイティブフォントの alpha を同一の合成計算に通す。
 * - 各グリフの描画原点 = (originX + round(g.x), originY + round(g.y))。
 *   x,y は layout 由来の相対座標、originX/originY はレイヤー配置オフセット。
 * - mask / 合成は renderText と同一(alpha 合成 + 任意の選択マスク)。
 */
export function renderPositionedGlyphs(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  glyphs: { char: string; x: number; y: number }[],
  opts: { x: number; y: number; color: RGBA; scale?: number; style?: NativeGlyphStyle; mask?: Uint8ClampedArray | null },
): void {
  const scale = normalizeScale(opts.scale);
  const srcA = clampByte(opts.color.a) / 255;
  if (srcA <= 0 || width <= 0 || height <= 0) return;

  const originX = Math.trunc(opts.x);
  const originY = Math.trunc(opts.y);
  const mask = opts.mask ?? null;

  for (const g of glyphs) {
    if (g.char === ' ' || g.char === '\n') continue;
    const gx = originX + Math.round(g.x);
    const gy = originY + Math.round(g.y);
    drawGlyphCell(pixels, width, height, gx, gy, g.char, opts.color, srcA, scale, mask, opts.style);
  }
}

function japaneseLayout(data: TextLayerData) {
  const options = readJapanese(data);
  if (!options || options.enabled === false) return;
  const scale = Math.min(128, normalizeScale(data.scale));
  const vertical = data.vertical === true;
  return layoutJapaneseCells(data.text, {
    ...options,
    direction: vertical ? 'vertical' : 'horizontal',
    cellWidthPx: GLYPH_WIDTH * scale,
    cellHeightPx: GLYPH_HEIGHT * scale,
    letterSpacingPx: data.letterSpacing,
    align: data.align,
    wrapLimitPx: vertical ? options.maxColumnHeightPx : data.maxWidth,
  });
}

export function rasterizeTextLayer(
  data: TextLayerData,
  width: number,
  height: number,
  mask?: Uint8ClampedArray | null,
): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4);

  const { fontFamily, bold, italic } = data;
  const style = fontFamily?.trim() || bold || italic ? { fontFamily, bold, italic } : undefined;
  const layout = japaneseLayout(data);
  if (layout) {
    const x = Math.trunc(data.x),
      y = Math.trunc(data.y);
    const alpha = clampByte(data.color.a);
    for (const item of layout.items) {
      drawTypesetGlyphBox(
        pixels,
        width,
        height,
        { ...item, x: item.x + x, y: item.y + y },
        item.kind === 'bouten' ? item : { kind: 'glyph', text: item.text, rotateDeg: item.rotateDeg },
        data.color,
        alpha,
        mask ?? null,
        style,
      );
    }
    return pixels;
  }

  // 拡張未指定の場合は共通の横書き描画を使う。
  if (!hasLayoutExtension(data)) {
    renderText(pixels, width, height, {
      text: data.text,
      x: data.x,
      y: data.y,
      color: data.color,
      scale: data.scale,
      letterSpacing: data.letterSpacing,
      mask,
      style,
    });
    return pixels;
  }

  const scale = data.scale;
  const letterSpacing = data.letterSpacing;

  // 配置の優先順位: 縦書き > パス追従 > 整列/折り返し。
  let glyphs: { char: string; x: number; y: number }[];
  if (data.vertical === true) {
    glyphs = layoutVerticalText(data.text, { scale, lineGap: undefined, columnGap: undefined }).glyphs;
  } else if (data.pathPoints !== undefined) {
    const path = toVectorPath(data.pathPoints);
    glyphs = layoutTextOnPath(data.text, path, { scale, letterSpacing }).map((g) => ({
      char: g.char,
      x: g.x,
      y: g.y,
    }));
  } else {
    glyphs = layoutText(data.text, {
      scale,
      letterSpacing,
      maxWidth: data.maxWidth,
      align: data.align,
    }).glyphs;
  }

  renderPositionedGlyphs(pixels, width, height, glyphs, {
    x: data.x,
    y: data.y,
    color: data.color,
    scale,
    mask,
    style,
  });
  return pixels;
}

export function updateTextLayerData(data: TextLayerData, patch: Partial<TextLayerData>): TextLayerData {
  return copyTextData(data, validJapanesePatch(patch) ? patch : {});
}

export function measureTextLayer(data: TextLayerData): { width: number; height: number } {
  const layout = japaneseLayout(data);
  if (layout) return { width: layout.width, height: layout.height };
  if (data.text.length === 0) return { width: 0, height: 0 };

  if (data.vertical === true) {
    const r = layoutVerticalText(data.text, { scale: data.scale });
    return { width: r.width, height: r.height };
  }
  if (data.maxWidth !== undefined || (data.align !== undefined && data.align !== 'left')) {
    const r = layoutText(data.text, {
      scale: data.scale,
      letterSpacing: data.letterSpacing,
      maxWidth: data.maxWidth,
      align: data.align,
    });
    return { width: r.width, height: r.height };
  }

  return measureText(data.text, {
    scale: data.scale,
    letterSpacing: data.letterSpacing,
  });
}

function normalizeScale(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 1;
  return Math.max(1, Math.trunc(value));
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, value));
}
