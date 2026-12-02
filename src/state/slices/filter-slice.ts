import type { Layer, LayerId, PaintDocument, RGBA } from '../../types';
import { BLACK } from '../../color/color';
import { applyLut as applyLutToPixels, type Lut3D } from '../../color/lut';
import { parseCubeLut, writeCubeLut } from '../../io/cube';
import { LUT_PRESETS, type LutPresetName } from '../../color/lut-presets';
import { downloadText } from '../../io/files';
import {
  bevelEmboss,
  dropShadow,
  innerShadow,
  outerGlow,
  strokeOutline,
  type BevelEmbossOptions,
  type DropShadowOptions,
  type InnerShadowOptions,
  type OuterGlowOptions,
  type StrokeOutlineOptions,
} from '../../core/layer-effects';

export interface LayerEffectOptionMap {
  'drop-shadow': Partial<DropShadowOptions>;
  stroke: Partial<StrokeOutlineOptions>;
  glow: Partial<OuterGlowOptions>;
  'inner-shadow': Partial<InnerShadowOptions>;
  'bevel-emboss': Partial<BevelEmbossOptions>;
}

export type LayerEffectKind = keyof LayerEffectOptionMap;
export type LayerEffectOptions = LayerEffectOptionMap[LayerEffectKind];

// ---------------------------------------------------------------------------
// カラーグレーディング (3D LUT) の純粋ヘルパ (US-4304)。
//
// store アクションの「核」をブラウザ API (downloadBlob/pickFile) から切り離し、
// 副作用なしの純粋関数として公開する。jsdom では canvas API が使えないため、
// これらを直接テストして配線(委譲)の正しさを検証する。
// ---------------------------------------------------------------------------

/**
 * プリセット名から LUT を解決する純粋ヘルパ。
 * 未知の名前は null を返す(setLutPreset は null を無視する)。
 */
export function resolveLutPreset(name: string, size?: number): Lut3D | null {
  const factory = LUT_PRESETS[name as LutPresetName];
  if (!factory) return null;
  return factory(size);
}

/** .cube テキストを Lut3D へ変換する純粋ヘルパ(parseCubeLut への委譲)。 */
export function lutFromCubeText(text: string): Lut3D {
  return parseCubeLut(text);
}

/** Lut3D を .cube テキストへ変換する純粋ヘルパ(writeCubeLut への委譲)。 */
export function lutToCubeText(lut: Lut3D, title?: string): string {
  return writeCubeLut(lut, title);
}

/**
 * 画素バッファへ LUT を破壊的適用する純粋ヘルパ(color/lut.ts applyLut への委譲)。
 * store の applyLut アクションと完全に同じ画素変換を行うことを保証する。
 */
export function applyLutToBuffer(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  lut: Lut3D,
): void {
  applyLutToPixels(pixels, width, height, lut);
}

export interface FilterSlice {
  /** 現在のカラーグレーディング用 3D LUT(未選択なら null)。US-4304。 */
  currentLut: Lut3D | null;

  applyLayerEffect: <T extends LayerEffectKind>(kind: T, opts?: LayerEffectOptionMap[T]) => void;

  // color grading (3D LUT) — US-4304
  /** 組み込みプリセット名から currentLut を設定する。未知名は無視。 */
  setLutPreset: (name: string, size?: number) => void;
  /** .cube テキストを取り込んで currentLut を設定する(失敗時は例外)。 */
  importCubeLut: (text: string) => void;
  /** currentLut をアクティブ raster レイヤー画素へ破壊的適用し Undo 履歴へ積む。 */
  applyLut: () => void;
  /** currentLut を .cube テキスト化し downloadBlob でダウンロードする。 */
  exportCubeLut: (title?: string) => void;
}

type FilterState = FilterSlice & {
  doc: PaintDocument;
  primary: RGBA;
  commitEdit: (
    label: string,
    layerId: LayerId,
    before: Uint8ClampedArray,
  ) => void;
};
type FilterSet = (
  update:
    | Partial<FilterState>
    | ((state: FilterState) => Partial<FilterState>),
) => void;
type FilterGet = () => FilterState;

export interface FilterSliceDeps {
  editableRasterLayer: (doc: PaintDocument) => (Layer & { pixels: Uint8ClampedArray }) | undefined;
  withLayerPatch: (doc: PaintDocument, layer: Layer | undefined, patch: Partial<Layer>) => PaintDocument;
  pixelsEqual: (a: Uint8ClampedArray | undefined, b: Uint8ClampedArray | undefined) => boolean;
}

export const createFilterSlice = (
  set: FilterSet,
  get: FilterGet,
  deps: FilterSliceDeps,
): FilterSlice => ({
  currentLut: null,

  applyLayerEffect: (kind, opts) => {
    const { doc, primary } = get();
    const layer = deps.editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    let next: Uint8ClampedArray;

    switch (kind) {
      case 'drop-shadow': {
        const effectOpts = opts as LayerEffectOptionMap['drop-shadow'] | undefined;
        next = dropShadow(layer.pixels, doc.width, doc.height, {
          dx: effectOpts?.dx ?? 4,
          dy: effectOpts?.dy ?? 4,
          blur: effectOpts?.blur ?? 4,
          color: effectOpts?.color ?? BLACK,
          opacity: effectOpts?.opacity ?? 0.5,
        });
        break;
      }
      case 'stroke': {
        const effectOpts = opts as LayerEffectOptionMap['stroke'] | undefined;
        next = strokeOutline(layer.pixels, doc.width, doc.height, {
          size: effectOpts?.size ?? 2,
          color: effectOpts?.color ?? primary,
          position: effectOpts?.position,
        });
        break;
      }
      case 'glow': {
        const effectOpts = opts as LayerEffectOptionMap['glow'] | undefined;
        next = outerGlow(layer.pixels, doc.width, doc.height, {
          blur: effectOpts?.blur ?? 6,
          color: effectOpts?.color ?? primary,
          opacity: effectOpts?.opacity ?? 0.6,
        });
        break;
      }
      case 'inner-shadow': {
        const effectOpts = opts as LayerEffectOptionMap['inner-shadow'] | undefined;
        next = innerShadow(layer.pixels, doc.width, doc.height, {
          dx: effectOpts?.dx ?? 4,
          dy: effectOpts?.dy ?? 4,
          blur: effectOpts?.blur ?? 4,
          color: effectOpts?.color ?? BLACK,
          opacity: effectOpts?.opacity ?? 0.5,
        });
        break;
      }
      case 'bevel-emboss': {
        const effectOpts = opts as LayerEffectOptionMap['bevel-emboss'] | undefined;
        next = bevelEmboss(layer.pixels, doc.width, doc.height, {
          depth: effectOpts?.depth ?? 1,
          blur: effectOpts?.blur ?? 3,
          angle: effectOpts?.angle ?? 135,
          opacity: effectOpts?.opacity ?? 0.7,
        });
        break;
      }
    }

    if (!deps.pixelsEqual(before, next)) {
      const layerId = layer.id;
      set({ doc: deps.withLayerPatch(doc, layer, { pixels: next }) });
      get().commitEdit('レイヤー効果', layerId, before);
    }
  },

  // --- color grading (3D LUT) — US-4304 -----------------------------------
  setLutPreset: (name, size) => {
    const lut = resolveLutPreset(name, size);
    if (!lut) return; // 未知のプリセット名は無視
    set({ currentLut: lut });
  },
  importCubeLut: (text) => {
    // parse 失敗は例外として呼び出し側(UI)へ伝播させる。
    const lut = lutFromCubeText(text);
    set({ currentLut: lut });
  },
  applyLut: () => {
    const { doc, currentLut } = get();
    if (!currentLut) return;
    const layer = deps.editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    applyLutToBuffer(layer.pixels, doc.width, doc.height, currentLut);

    if (!deps.pixelsEqual(before, layer.pixels)) {
      get().commitEdit('LUT適用', layer.id, before);
    }
  },
  exportCubeLut: (title) => {
    const { currentLut } = get();
    if (!currentLut) return;
    const text = lutToCubeText(currentLut, title);
    downloadText(text, 'text/plain', `${title ?? 'hit-paint'}.cube`);
  },
});
