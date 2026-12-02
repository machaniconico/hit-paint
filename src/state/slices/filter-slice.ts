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
import {
  adjustBrightnessContrast,
  adjustHueSaturation,
  adjustLevels,
  grayscale,
  invertColors,
  posterize,
  type BrightnessContrastOptions,
  type HueSaturationOptions,
  type LevelsOptions,
  type PosterizeOptions,
  type SharpenOptions,
  sharpen,
  sepia,
  threshold,
  type ThresholdOptions,
} from '../../filters';
import { bloom, type BloomOptions } from '../../filters/bloom';
import { adaptiveThreshold, type AdaptiveThresholdOptions } from '../../filters/adaptive-threshold';
import { channelMixer, type ChannelMixerOptions } from '../../filters/channel-mixer';
import { chromaticAberration, type ChromaticOptions } from '../../filters/chromatic';
import { chromaKey, type ChromaKeyOptions } from '../../filters/chromakey';
import { clarity, type ClarityOptions } from '../../filters/clarity';
import { adjustColorBalance, gradientMap, type ColorBalanceOptions, type GradientMapOptions } from '../../filters/color-balance';
import { emboss, sobelEdge } from '../../filters/convolve';
import { applyCurves, type CurvesOptions } from '../../filters/curves';
import { dehaze, type DehazeOptions } from '../../filters/dehaze';
import { duotone, type DuotoneOptions } from '../../filters/duotone';
import { gaussianBlur, type GaussianBlurOptions } from '../../filters/gaussian';
import { halftone, type HalftoneOptions } from '../../filters/halftone';
import { autoContrast, autoLevels, type AutoToneOptions } from '../../filters/histogram';
import { lensDistort, type LensDistortOptions } from '../../filters/lens';
import { motionBlur, type MotionBlurOptions, zoomBlur, type ZoomBlurOptions } from '../../filters/motion-blur';
import { orderedDither, type OrderedDitherOptions } from '../../filters/noise';
import { oilPaint, type OilPaintOptions } from '../../filters/oil';
import { pixelate, type PixelateOptions } from '../../filters/pixelate';
import { applyQuantize } from '../../filters/quantize';
import { replaceColor } from '../../filters/replace-color';
import { pencilSketch, type SketchOptions } from '../../filters/sketch';
import { adjustGamma, equalizeHistogram } from '../../filters/tone';
import { unsharpMask } from '../../filters/unsharp';
import { vignette, type VignetteOptions } from '../../filters/vignette';
import { autoWhiteBalance, type WhiteBalanceOptions } from '../../filters/white-balance';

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

type Maskless<T> = Omit<T, 'mask'>;
type DuotoneColor = DuotoneOptions['shadow'] | RGBA;
type StoreDuotoneOptions = Omit<DuotoneOptions, 'shadow' | 'highlight'> & {
  shadow: DuotoneColor;
  highlight: DuotoneColor;
};

export interface FilterOptionMap {
  blur: Partial<Maskless<GaussianBlurOptions>>;
  gaussian: Partial<Maskless<GaussianBlurOptions>>;
  bloom: Partial<Maskless<BloomOptions>>;
  'brightness-contrast': Partial<BrightnessContrastOptions>;
  invert: Record<string, never>;
  grayscale: Record<string, never>;
  'hue-saturation': Partial<HueSaturationOptions>;
  levels: Partial<LevelsOptions>;
  sharpen: Partial<SharpenOptions>;
  unsharp: { amount: number; radius: number; threshold?: number };
  threshold: Partial<ThresholdOptions>;
  sketch: SketchOptions;
  'adaptive-threshold': AdaptiveThresholdOptions;
  posterize: Partial<PosterizeOptions>;
  sepia: Record<string, never>;
  'auto-levels': Partial<Maskless<AutoToneOptions>>;
  'auto-contrast': Partial<Maskless<AutoToneOptions>>;
  'white-balance': WhiteBalanceOptions;
  'sobel-edge': Record<string, never>;
  emboss: Record<string, never>;
  mosaic: Partial<Maskless<PixelateOptions>>;
  'ordered-dither': Partial<Maskless<OrderedDitherOptions>>;
  'color-balance': Partial<Maskless<ColorBalanceOptions>>;
  'gradient-map': Partial<Maskless<GradientMapOptions>>;
  curves: Partial<Maskless<CurvesOptions>>;
  quantize: { maxColors: number };
  equalize: Record<string, never>;
  gamma: { gamma: number };
  'motion-blur': MotionBlurOptions;
  'zoom-blur': Pick<ZoomBlurOptions, 'strength'>;
  'replace-color': { from: RGBA; to: RGBA; tolerance: number; fuzziness?: number };
  lens: LensDistortOptions;
  vignette: VignetteOptions;
  'channel-mixer': ChannelMixerOptions;
  clarity: ClarityOptions;
  halftone: HalftoneOptions;
  chromatic: ChromaticOptions;
  oil: OilPaintOptions;
  dehaze: DehazeOptions;
  duotone: StoreDuotoneOptions;
  chromakey: ChromaKeyOptions;
}

export type FilterName = keyof FilterOptionMap;
export type FilterOptions = FilterOptionMap[FilterName];

function duotoneTuple(color: DuotoneColor): DuotoneOptions['shadow'] {
  if (Array.isArray(color)) return color as DuotoneOptions['shadow'];
  return [color.r, color.g, color.b, color.a];
}

export interface FilterSlice {
  /** 現在のカラーグレーディング用 3D LUT(未選択なら null)。US-4304。 */
  currentLut: Lut3D | null;

  applyFilter: <T extends FilterName>(name: T, opts?: FilterOptionMap[T]) => void;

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
  secondary: RGBA;
  fillTolerance: number;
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
): FilterSlice => {
  const { editableRasterLayer, pixelsEqual } = deps;
  return {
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
  applyFilter: (name, opts) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    const selectionMask = doc.selection?.mask ?? null;

    switch (name) {
      case 'blur':
      case 'gaussian': {
        const filterOpts = opts as FilterOptionMap['gaussian'] | undefined;
        gaussianBlur(layer.pixels, doc.width, doc.height, {
          radius: 4,
          ...filterOpts,
          mask: selectionMask,
        });
        break;
      }
      case 'bloom': {
        const filterOpts = opts as FilterOptionMap['bloom'] | undefined;
        bloom(layer.pixels, doc.width, doc.height, {
          threshold: 200,
          radius: 6,
          intensity: 0.8,
          ...filterOpts,
          mask: selectionMask,
        });
        break;
      }
      case 'brightness-contrast': {
        const filterOpts = opts as Partial<BrightnessContrastOptions> | undefined;
        adjustBrightnessContrast(layer.pixels, doc.width, doc.height, {
          brightness: filterOpts?.brightness ?? 10,
          contrast: filterOpts?.contrast ?? 10,
        }, selectionMask);
        break;
      }
      case 'invert':
        invertColors(layer.pixels, doc.width, doc.height, selectionMask);
        break;
      case 'grayscale':
        grayscale(layer.pixels, doc.width, doc.height, selectionMask);
        break;
      case 'hue-saturation': {
        const filterOpts = opts as Partial<HueSaturationOptions> | undefined;
        adjustHueSaturation(layer.pixels, doc.width, doc.height, {
          hue: filterOpts?.hue ?? 0,
          saturation: filterOpts?.saturation ?? 20,
        }, selectionMask);
        break;
      }
      case 'levels': {
        const filterOpts = opts as Partial<LevelsOptions> | undefined;
        adjustLevels(layer.pixels, doc.width, doc.height, {
          inBlack: filterOpts?.inBlack ?? 16,
          inWhite: filterOpts?.inWhite ?? 239,
          gamma: filterOpts?.gamma ?? 1,
          outBlack: filterOpts?.outBlack ?? 0,
          outWhite: filterOpts?.outWhite ?? 255,
        }, selectionMask);
        break;
      }
      case 'sharpen': {
        const filterOpts = opts as Partial<SharpenOptions> | undefined;
        sharpen(layer.pixels, doc.width, doc.height, { amount: filterOpts?.amount ?? 0.75 }, selectionMask);
        break;
      }
      case 'unsharp': {
        const filterOpts = opts as FilterOptionMap['unsharp'] | undefined;
        unsharpMask(layer.pixels, doc.width, doc.height, {
          amount: filterOpts?.amount ?? 1,
          radius: filterOpts?.radius ?? 1,
          threshold: filterOpts?.threshold,
        }, selectionMask);
        break;
      }
      case 'threshold': {
        const filterOpts = opts as Partial<ThresholdOptions> | undefined;
        threshold(layer.pixels, doc.width, doc.height, { level: filterOpts?.level ?? 128 }, selectionMask);
        break;
      }
      case 'sketch': {
        const filterOpts = opts as FilterOptionMap['sketch'] | undefined;
        pencilSketch(layer.pixels, doc.width, doc.height, {
          blurRadius: filterOpts?.blurRadius ?? 6,
          strength: filterOpts?.strength,
          mask: selectionMask,
        });
        break;
      }
      case 'adaptive-threshold': {
        const filterOpts = opts as FilterOptionMap['adaptive-threshold'] | undefined;
        adaptiveThreshold(layer.pixels, doc.width, doc.height, {
          radius: filterOpts?.radius ?? 8,
          bias: filterOpts?.bias,
          mask: selectionMask,
        });
        break;
      }
      case 'posterize': {
        const filterOpts = opts as Partial<PosterizeOptions> | undefined;
        posterize(layer.pixels, doc.width, doc.height, { levels: filterOpts?.levels ?? 4 }, selectionMask);
        break;
      }
      case 'sepia':
        sepia(layer.pixels, doc.width, doc.height, selectionMask);
        break;
      case 'auto-levels': {
        const filterOpts = opts as FilterOptionMap['auto-levels'] | undefined;
        autoLevels(layer.pixels, doc.width, doc.height, {
          clipPercent: filterOpts?.clipPercent ?? 0,
          mask: selectionMask,
        });
        break;
      }
      case 'auto-contrast': {
        const filterOpts = opts as FilterOptionMap['auto-contrast'] | undefined;
        autoContrast(layer.pixels, doc.width, doc.height, {
          clipPercent: filterOpts?.clipPercent ?? 0,
          mask: selectionMask,
        });
        break;
      }
      case 'white-balance': {
        const filterOpts = opts as FilterOptionMap['white-balance'] | undefined;
        autoWhiteBalance(layer.pixels, doc.width, doc.height, {
          ...filterOpts,
          mask: filterOpts?.mask ?? selectionMask,
        });
        break;
      }
      case 'sobel-edge':
        sobelEdge(layer.pixels, doc.width, doc.height, { mask: selectionMask });
        break;
      case 'emboss':
        emboss(layer.pixels, doc.width, doc.height, { mask: selectionMask });
        break;
      case 'mosaic': {
        const filterOpts = opts as FilterOptionMap['mosaic'] | undefined;
        pixelate(layer.pixels, doc.width, doc.height, {
          blockSize: filterOpts?.blockSize ?? 4,
          mask: selectionMask,
        });
        break;
      }
      case 'ordered-dither': {
        const filterOpts = opts as FilterOptionMap['ordered-dither'] | undefined;
        orderedDither(layer.pixels, doc.width, doc.height, {
          levels: filterOpts?.levels ?? 4,
          mask: selectionMask,
        });
        break;
      }
      case 'quantize': {
        const filterOpts = opts as FilterOptionMap['quantize'] | undefined;
        applyQuantize(layer.pixels, doc.width, doc.height, filterOpts?.maxColors ?? 16, selectionMask);
        break;
      }
      case 'color-balance': {
        const filterOpts = opts as FilterOptionMap['color-balance'] | undefined;
        adjustColorBalance(layer.pixels, doc.width, doc.height, {
          shadows: filterOpts?.shadows,
          midtones: filterOpts?.midtones ?? [8, 0, -8],
          highlights: filterOpts?.highlights,
          mask: selectionMask,
        });
        break;
      }
      case 'gradient-map': {
        const filterOpts = opts as FilterOptionMap['gradient-map'] | undefined;
        gradientMap(layer.pixels, doc.width, doc.height, {
          stops: filterOpts?.stops ?? [
            { t: 0, color: { r: 24, g: 35, b: 80, a: 255 } },
            { t: 1, color: { r: 255, g: 236, b: 184, a: 255 } },
          ],
          mask: selectionMask,
        });
        break;
      }
      case 'curves': {
        const filterOpts = opts as FilterOptionMap['curves'] | undefined;
        applyCurves(layer.pixels, doc.width, doc.height, {
          rgb: filterOpts?.rgb ?? [
            { x: 0, y: 0 },
            { x: 128, y: 148 },
            { x: 255, y: 255 },
          ],
          r: filterOpts?.r,
          g: filterOpts?.g,
          b: filterOpts?.b,
          mask: selectionMask,
        });
        break;
      }
      case 'equalize':
        equalizeHistogram(layer.pixels, doc.width, doc.height, selectionMask);
        break;
      case 'gamma': {
        const filterOpts = opts as FilterOptionMap['gamma'] | undefined;
        adjustGamma(layer.pixels, doc.width, doc.height, {
          gamma: filterOpts?.gamma ?? 1.5,
        }, selectionMask);
        break;
      }
      case 'motion-blur': {
        const filterOpts = opts as FilterOptionMap['motion-blur'] | undefined;
        motionBlur(layer.pixels, doc.width, doc.height, {
          angle: filterOpts?.angle ?? 0,
          distance: filterOpts?.distance ?? 8,
        }, selectionMask);
        break;
      }
      case 'zoom-blur': {
        const filterOpts = opts as FilterOptionMap['zoom-blur'] | undefined;
        zoomBlur(layer.pixels, doc.width, doc.height, {
          cx: (doc.width - 1) / 2,
          cy: (doc.height - 1) / 2,
          strength: filterOpts?.strength ?? 0.35,
        }, selectionMask);
        break;
      }
      case 'replace-color': {
        const filterOpts = opts as FilterOptionMap['replace-color'] | undefined;
        replaceColor(layer.pixels, doc.width, doc.height, {
          from: filterOpts?.from ?? get().primary,
          to: filterOpts?.to ?? get().secondary,
          tolerance: filterOpts?.tolerance ?? get().fillTolerance,
          fuzziness: filterOpts?.fuzziness,
        }, selectionMask);
        break;
      }
      case 'lens': {
        const filterOpts = opts as FilterOptionMap['lens'] | undefined;
        const lensOpts = { amount: 0.3, ...filterOpts } as LensDistortOptions;
        lensDistort(layer.pixels, doc.width, doc.height, lensOpts, selectionMask ?? undefined);
        break;
      }
      case 'vignette': {
        const filterOpts = opts as FilterOptionMap['vignette'] | undefined;
        const vignetteOpts = { amount: 0.5, ...filterOpts } as VignetteOptions;
        vignette(layer.pixels, doc.width, doc.height, vignetteOpts, selectionMask ?? undefined);
        break;
      }
      case 'channel-mixer': {
        const filterOpts = opts as FilterOptionMap['channel-mixer'] | undefined;
        channelMixer(layer.pixels, doc.width, doc.height, {
          monochrome: false,
          red: { r: 1, g: 0, b: 0 },
          green: { r: 0, g: 1, b: 0 },
          blue: { r: 0, g: 0, b: 1 },
          ...filterOpts,
          mask: selectionMask,
        });
        break;
      }
      case 'clarity': {
        const filterOpts = opts as FilterOptionMap['clarity'] | undefined;
        clarity(layer.pixels, doc.width, doc.height, {
          amount: 0.5,
          radius: 3,
          ...filterOpts,
          mask: selectionMask,
        });
        break;
      }
      case 'halftone': {
        const filterOpts = opts as FilterOptionMap['halftone'] | undefined;
        halftone(layer.pixels, doc.width, doc.height, {
          cellSize: 6,
          ...filterOpts,
          mask: selectionMask,
        });
        break;
      }
      case 'duotone': {
        const filterOpts = opts as FilterOptionMap['duotone'] | undefined;
        duotone(layer.pixels, doc.width, doc.height, {
          shadow: duotoneTuple(filterOpts?.shadow ?? { r: 20, g: 20, b: 60, a: 255 }),
          highlight: duotoneTuple(filterOpts?.highlight ?? { r: 255, g: 240, b: 200, a: 255 }),
          mask: selectionMask,
        });
        break;
      }
      case 'chromakey': {
        const filterOpts = opts as FilterOptionMap['chromakey'] | undefined;
        chromaKey(layer.pixels, doc.width, doc.height, {
          key: filterOpts?.key ?? { r: 0, g: 255, b: 0, a: 255 },
          tolerance: filterOpts?.tolerance ?? 80,
          softness: filterOpts?.softness ?? 40,
          mask: selectionMask,
        });
        break;
      }
      case 'chromatic': {
        const filterOpts = opts as FilterOptionMap['chromatic'] | undefined;
        chromaticAberration(layer.pixels, doc.width, doc.height, {
          amount: 4,
          ...filterOpts,
          mask: selectionMask ?? undefined,
        });
        break;
      }
      case 'oil': {
        const filterOpts = opts as FilterOptionMap['oil'] | undefined;
        oilPaint(layer.pixels, doc.width, doc.height, {
          radius: 3,
          ...filterOpts,
          mask: selectionMask ?? undefined,
        });
        break;
      }
      case 'dehaze': {
        const filterOpts = opts as FilterOptionMap['dehaze'] | undefined;
        dehaze(layer.pixels, doc.width, doc.height, {
          strength: 0.6,
          ...filterOpts,
          mask: selectionMask,
        });
        break;
      }
    }

    if (!pixelsEqual(before, layer.pixels)) {
      get().commitEdit('フィルター', layer.id, before);
    }
  },
  };
};
