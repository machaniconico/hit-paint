import { scheduleSnapshotRelease } from './snapshot-timer';
import { create, type StoreApi } from 'zustand';
import {
  createTimeline,
  insertFrame as insertTimelineFrame,
  removeFrame as removeTimelineFrame,
  type Frame,
  type Timeline,
} from '../anim/timeline';
import { tweenFrames, type EasingLike } from '../anim/tween';
import { encodeGif, type GifFrameInput } from '../io/gif';
import { type PlaybackMode } from '../anim/playback';
import { flattenRGBA } from '../io/png';
import { downloadBytes, downloadText } from '../io/files';
import { applyLut as applyLutToPixels, type Lut3D } from '../color/lut';
import { parseCubeLut, writeCubeLut } from '../io/cube';
import { LUT_PRESETS, type LutPresetName } from '../color/lut-presets';
import type {
  AdjustmentSpec, BrushSettings, Layer, LayerId, PaintBook, PaintDocument, PointerSample, RGBA, ToolId, Viewport,
} from '../types';
import type { TextLayerData } from '../text/text-layer';
import { DEFAULT_BRUSH, IDENTITY_VIEWPORT } from '../types';
import {
  createAdjustmentLayer, createDocument, createRasterLayer, createLayerMask, createGroupLayer, createTextLayer,
  createShapeLayer, createVectorLayer,
  findLayer, activeLayer, layerIndex, uid,
} from '../core/document';
import { addToGroup, removeFromGroup } from '../core/group-ops';
import { HISTORY_CONFLICT, SOURCE_DIMS_DECLINED, History, HistoryPublication, pixelDiffCommand, type Command, type HistoryDecline } from '../core/history';
import { BLACK, WHITE } from '../color/color';
import { floodFill, fillRegion } from '../tools/fill';
import { fillLinearGradient } from '../tools/gradient';
import { bloatDab, pinchDab, pushDab } from '../tools/liquify';
import { ellipseMask, rectMask } from '../tools/marquee';
import { selectionMaskFromColor } from '../tools/magic-wand';
import { paintMaskDab } from '../tools/mask-paint';
import {
  combineSelection,
  featherSelection,
  growSelection,
  invertSelection,
  selectAll,
  shrinkSelection,
  type SelectionCombineMode,
} from '../tools/selection';
import { moveLayerPixels } from '../tools/transform';
import { blurDab, burnDab, dodgeDab, sharpenDab } from '../engine/effect-brush';
import { flipHorizontal, flipVertical, rotate180, rotate90CCW, rotate90CW } from '../tools/layer-transform';
import type { ResizeCanvasOptions } from '../core/doc-ops';
import { applyResizeEntry, createResizeEntry } from '../core/resize-entry';
import { alignOffset, opaqueBounds, translatePixels, type AlignMode } from '../core/layer-bounds';
import type { Selection } from '../types';
import { blendBuffer } from '../core/compositor';
import { documentToSvg } from '../io/svg';
import { renderText } from '../text';
import { createTextLayerData, rasterizeTextLayer, updateTextLayerData } from '../text/text-layer';
import { createShapeData, fitsShapeVertexBudget, rasterizeShape, updateShapeData, type ShapeData } from '../vector/shape';
import {
  createVectorLayerData,
  rasterizeVectorLayer,
  updateVectorLayerData,
  type VectorLayerData,
  type VectorSubpath,
} from '../vector/vector-layer';
import { pointsAlong } from '../vector/path-measure';
import { strokeToOutline, type StrokeOutlineOptions as StrokeContourOptions } from '../vector/stroke-outline';
import {
  applyMatrixToPath,
  rotatePath,
  skewPath,
  mirrorPath,
  type Mat2x3,
} from '../vector/path-transform';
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
} from '../filters';
import { bloom, type BloomOptions } from '../filters/bloom';
import { adaptiveThreshold, type AdaptiveThresholdOptions } from '../filters/adaptive-threshold';
import { channelMixer, type ChannelMixerOptions } from '../filters/channel-mixer';
import { chromaticAberration, type ChromaticOptions } from '../filters/chromatic';
import { chromaKey, type ChromaKeyOptions } from '../filters/chromakey';
import { clarity, type ClarityOptions } from '../filters/clarity';
import { adjustColorBalance, gradientMap, type ColorBalanceOptions, type GradientMapOptions } from '../filters/color-balance';
import { emboss, sobelEdge } from '../filters/convolve';
import { applyCurves, type CurvesOptions } from '../filters/curves';
import { dehaze, type DehazeOptions } from '../filters/dehaze';
import { duotone, type DuotoneOptions } from '../filters/duotone';
import { gaussianBlur, type GaussianBlurOptions } from '../filters/gaussian';
import { halftone, type HalftoneOptions } from '../filters/halftone';
import { autoContrast, autoLevels, type AutoToneOptions } from '../filters/histogram';
import { lensDistort, type LensDistortOptions } from '../filters/lens';
import { motionBlur, type MotionBlurOptions, zoomBlur, type ZoomBlurOptions } from '../filters/motion-blur';
import { orderedDither, type OrderedDitherOptions } from '../filters/noise';
import { oilPaint, type OilPaintOptions } from '../filters/oil';
import { pixelate, type PixelateOptions } from '../filters/pixelate';
import { applyQuantize } from '../filters/quantize';
import { replaceColor } from '../filters/replace-color';
import { pencilSketch, type SketchOptions } from '../filters/sketch';
import { adjustGamma, equalizeHistogram } from '../filters/tone';
import { unsharpMask } from '../filters/unsharp';
import { vignette, type VignetteOptions } from '../filters/vignette';
import { autoWhiteBalance, type WhiteBalanceOptions } from '../filters/white-balance';
import { generateGradient, type GradientSpec } from '../engine/gradient';
import { mirrorPoints, mirrorPointsWithMeta, type SymmetryConfig } from '../engine/symmetry';
import { applyDynamics, type DynamicsConfig } from '../engine/brush-dynamics';
import { worleyField, worleyToGrayscale } from '../engine/cellular';
import { generateNoiseField, noiseToGrayscale } from '../engine/perlin';
import { cloneStampDab, type CloneStampOptions } from '../tools/clone-stamp';
import { createMeshGrid, meshWarp, type MeshGrid } from '../tools/mesh-warp';
import { perspectiveWarp, type Quad } from '../tools/perspective';
import {
  addSwatch,
  harmony,
  moveSwatch,
  removeSwatch,
  type HarmonyScheme,
} from '../color/palette';
import { flattenPath, rasterizeFill, rasterizeStroke, type PathPoint, type VectorPath } from '../vector/path';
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
} from '../core/layer-effects';
import { serializeProject, deserializeProject, type ShapeSideRepair } from '../io/project';
import { createPaintBook, deserializePaintBook, isValidPageSize, serializePaintBook } from '../io/book';
import { extractPalette, type Swatch } from '../color/swatches';
import { kaleidoscope, type KaleidoscopeOptions } from '../tools/kaleidoscope';
import { stampTip, pngRgbaToTipAlpha } from '../engine/tip-stamp';
import { tipStampAngle } from '../engine/stroke-stamp';
import { stampScatteredTip } from '../engine/tip-scatter';
import { samplePressureCurve } from '../domain/pressure-curve';
import {
  addPreset,
  createPresetLibrary,
  type BrushPreset,
  type BrushPresetLibrary,
} from '../engine/brush-presets';
import { applyColorDynamics, type ColorDynamicsConfig } from '../engine/brush-color-dynamics';
import { applyDualBrush } from '../engine/dual-brush';
import { buildupAlpha } from '../engine/airbrush';

type Maskless<T> = Omit<T, 'mask'>;
type DuotoneColor = DuotoneOptions['shadow'] | RGBA;
type StoreDuotoneOptions = Omit<DuotoneOptions, 'shadow' | 'highlight'> & {
  shadow: DuotoneColor;
  highlight: DuotoneColor;
};
export type LiquifyMode = 'push' | 'bloat' | 'pinch';

/** Map keyboard modifiers to a selection combine mode (shared by all selection tools). */
export function selectionCombineMode(e: { shiftKey: boolean; altKey: boolean }): SelectionCombineMode {
  if (e.shiftKey) return e.altKey ? 'intersect' : 'add';
  return e.altKey ? 'subtract' : 'replace';
}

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

export interface LayerEffectOptionMap {
  'drop-shadow': Partial<DropShadowOptions>;
  stroke: Partial<StrokeOutlineOptions>;
  glow: Partial<OuterGlowOptions>;
  'inner-shadow': Partial<InnerShadowOptions>;
  'bevel-emboss': Partial<BevelEmbossOptions>;
}

export type LayerEffectKind = keyof LayerEffectOptionMap;
export type LayerEffectOptions = LayerEffectOptionMap[LayerEffectKind];

/** Transient, non-reactive stroke state (kept out of the reactive store). */
interface StrokeContext {
  owner: FrameOwner;
  engine: StoreStrokeEngine;
  layerId: LayerId;
  before: Uint8ClampedArray; // snapshot for undo
  pixelsAtStart: Uint8ClampedArray;
  color: RGBA;
  /**
   * 外部(getActiveStroke 経由)へ可変な engine.coverage を露出したか。
   * true の場合、スタンプ外への直接書き込みがあり得るため endStroke は全域コミットする。
   */
  coverageExposed: boolean;
}
interface LiquifyStrokeContext {
  owner: FrameOwner;
  layerId: LayerId;
  before: Uint8ClampedArray;
  lastX: number;
  lastY: number;
}
let activeStroke: StrokeContext | null = null;
let activeLiquifyStroke: LiquifyStrokeContext | null = null;
// false records an invalidated gesture without keeping its history or buffers alive.
let activeMaskStroke: MaskStroke | false | null = null;
// Shared owner identity survives canonical buffer copies, but never retains history.
interface MaskIdentity { key: string; deleted?: true }
const maskViews = new WeakMap<Uint8ClampedArray, {
  mask: Layer['mask']; width: number; height: number; owner: MaskIdentity;
}>();
type PageHistory = History & { maskOwners: Record<string, MaskIdentity>; space: object };
function createPageHistory(): PageHistory {
  const pageHistory = new History(60) as PageHistory;
  pageHistory.maskOwners = {};
  pageHistory.space = {};
  return pageHistory;
}
let maskSource: { doc: PaintDocument; project: PaintBook; state?: AppState } | undefined;
let animFrameCounter = 0;
/** 可変なライブストローク状態を返す。呼び出し時点で現ストロークを露出済みとして扱う。 */
export const getActiveStroke = () => {
  if (activeStroke) activeStroke.coverageExposed = true;
  return activeStroke;
};
/** 描画プレビュー専用(読み取りのみ)。before は再利用専用で非公開のため含めない。 */
export const getActiveStrokeForPreview = (): { engine: StoreStrokeEngine; color: RGBA } | null => {
  if (!activeStroke) return null;
  return { engine: activeStroke.engine, color: activeStroke.color };
};

let history = createPageHistory();

/**
 * Undo-snapshot scratch parking. A finished normal brush/eraser stroke can hand its
 * full `before` snapshot back once the history command has copied out the bounded
 * diff, letting the next stroke refresh the same allocation with `.set` instead of
 * paying for a fresh `slice`. At most one unexposed buffer is kept, bounded in size,
 * and dropped after a short idle window or on page/workspace switch.
 */
const SNAPSHOT_PARK_LIMIT = 64 * 1024 * 1024;
const SNAPSHOT_IDLE_MS = 750;
let parkedSnapshot: Uint8ClampedArray | null = null;
let cancelSnapshotRelease: (() => void) | undefined;

function clearParkedSnapshot(): void {
  cancelSnapshotRelease?.();
  cancelSnapshotRelease = undefined;
  parkedSnapshot = null;
}

function parkSnapshot(buffer: Uint8ClampedArray): void {
  if (buffer.length > SNAPSHOT_PARK_LIMIT) return;
  clearParkedSnapshot();
  parkedSnapshot = buffer;
  cancelSnapshotRelease = scheduleSnapshotRelease(() => {
    cancelSnapshotRelease = undefined;
    parkedSnapshot = null;
  }, SNAPSHOT_IDLE_MS);
  if (!cancelSnapshotRelease) parkedSnapshot = null;
}

/** Take a full snapshot for beginStroke, refreshing a parked buffer when the size matches. */
function captureStrokeSnapshot(pixels: Uint8ClampedArray): Uint8ClampedArray {
  const parked = parkedSnapshot;
  clearParkedSnapshot();
  if (parked !== null && parked.length === pixels.length) {
    parked.set(pixels);
    return parked;
  }
  return pixels.slice();
}

function defaultSymmetry(width: number, height: number): SymmetryConfig {
  return {
    mode: 'none',
    centerX: width / 2,
    centerY: height / 2,
    slices: 6,
  };
}

function defaultDynamics(): DynamicsConfig {
  return {
    sizeJitter: 0,
    opacityJitter: 0,
    scatter: 0,
    seed: 0,
  };
}

function duotoneTuple(color: DuotoneColor): DuotoneOptions['shadow'] {
  if (Array.isArray(color)) return color as DuotoneOptions['shadow'];
  return [color.r, color.g, color.b, color.a];
}

function dabFalloff(d: number, hardness: number, pixel: boolean): number {
  if (d >= 1) return 0;
  if (pixel) return 1;
  const inner = hardness;
  if (d <= inner) return 1;
  const t = (d - inner) / (1 - inner);
  return 1 - (t * t * (3 - 2 * t));
}

// ---------------------------------------------------------------------------
// Wave42 ブラシダイナミクス配線 — 副作用無しの純粋ヘルパ群(US-4404)。
//
// store のストローク経路から呼ぶロジックの核を引数→戻り値の関数に切り出し、
// jsdom(canvas 不可)でも純粋配列・数値で検証できるようにする。いずれも
// 「設定が未指定(undefined/null) なら従来と完全一致」を保証する分岐を持つ。
// ---------------------------------------------------------------------------

/**
 * 1打点の打点色を決定する。colorDynamics が未指定/null なら base をそのまま返し
 * (バイト同一)、設定があれば applyColorDynamics 単体と完全一致する色を返す。
 *
 * seed/step は engine のストローク歩進(dabStep)に整合させて渡す。pressure/bg は
 * 前景背景ブレンド・筆圧連動に使う(applyColorDynamics の opts へ素通し)。
 */
export function resolveDabColor(
  base: RGBA,
  cfg: ColorDynamicsConfig | null | undefined,
  seed: number,
  step: number,
  opts?: { pressure?: number; bg?: RGBA },
): RGBA {
  if (!cfg) return { r: base.r, g: base.g, b: base.b, a: base.a };
  return applyColorDynamics(base, cfg, seed, step, opts);
}

/** resolveDabColor に渡す dualBrush 設定の最小形(BrushSettings.dualBrush 相当)。 */
export interface DualBrushModulation {
  secondary: Float32Array;
  secondaryWidth: number;
  secondaryHeight: number;
  mode: import('../engine/dual-brush').DualBlendMode;
  strength: number;
}

/**
 * tip ブラシのαバッファをデュアルブラシ二次テクスチャで変調する。設定が
 * 未指定/null なら入力 alpha をそのまま返し(参照同一=従来経路バイト不変)、
 * 設定があれば applyDualBrush 単体と完全一致した「新しい」Float32Array を返す。
 */
export function modulateTipAlpha(
  alpha: Float32Array,
  width: number,
  height: number,
  dual: DualBrushModulation | null | undefined,
): Float32Array {
  if (!dual) return alpha;
  return applyDualBrush(
    alpha,
    width,
    height,
    dual.secondary,
    dual.secondaryWidth,
    dual.secondaryHeight,
    dual.mode,
    dual.strength,
  );
}

/**
 * coverage バッファへ 1 打点の寄与 contribution(0..1)を蓄積した結果を返す。
 *
 * - airbrushFlow が未指定/<=0 のとき: 従来どおり max 合成(prev と contribution の
 *   大きい方)。既存ストロークとバイト同一。
 * - airbrushFlow>0 のとき: エアブラシ滞留として buildupAlpha で prev から
 *   ceiling へ向け指数飽和で積み上げる(dt=contribution を1ステップ滞留時間と見なす)。
 *   contribution が大きい打点ほど速く ceiling へ近づく。決定論。
 */
export function accumulateCoverage(
  prev: number,
  contribution: number,
  airbrushFlow: number | undefined,
  airbrushCeiling: number | undefined,
): number {
  if (!airbrushFlow || airbrushFlow <= 0) {
    return contribution > prev ? contribution : prev;
  }
  const ceiling = airbrushCeiling === undefined ? 1 : airbrushCeiling;
  // 既に天井以上なら不変。contribution を滞留時間 dt と見なし指数飽和で積む。
  return buildupAlpha(prev, airbrushFlow, contribution, ceiling);
}

export class StoreStrokeEngine {
  readonly width: number;
  readonly height: number;
  readonly coverage: Float32Array;

  /**
   * これまでの全スタンプのクリップ済み走査範囲の和(両端含む整数画素)。
   * ライブプレビューの走査/ImageData アップロードをこの範囲に限定するための
   * 保守的なバウンディングボックス。スタンプが1つも無ければ空のまま。
   */
  private boundMinX = Infinity;
  private boundMinY = Infinity;
  private boundMaxX = -Infinity;
  private boundMaxY = -Infinity;

  /** tip スタンプから走査範囲を受け取る安定コールバック(スタンプごとに1回)。 */
  private readonly reportBounds = (
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
  ): void => {
    if (minX < this.boundMinX) this.boundMinX = minX;
    if (minY < this.boundMinY) this.boundMinY = minY;
    if (maxX > this.boundMaxX) this.boundMaxX = maxX;
    if (maxY > this.boundMaxY) this.boundMaxY = maxY;
  };

  private brush: BrushSettings;
  private erase: boolean;
  private symmetry: SymmetryConfig;
  private dynamics: DynamicsConfig;
  private last: PointerSample | null = null;
  private residual = 0;
  private dabStep = 0;
  /** ストローク進行方向(ラジアン)。先頭シード打点など方向未定義時は null(US-3904)。 */
  private lastDirAngle: number | null = null;
  /**
   * デュアルブラシ変調済み tip(US-4402/4404)。brush.dualBrush 設定があるときのみ
   * 構築し、以降のスタンプではこれを使う。未設定なら null=従来 tip をそのまま使う。
   */
  private dualTip: import('../engine/tip-stamp').TipAlpha | null = null;
  /**
   * カラーダイナミクス用の per-pixel RGB 蓄積バッファ(US-4401/4404)。
   * brush.colorDynamics 設定があるときのみ確保し、打点ごとのジッタ色を coverage 加重で
   * 累積する。commit はこれを色源にする。未設定なら null=単色コミット(バイト同一)。
   */
  private colorR: Float32Array | null = null;
  private colorG: Float32Array | null = null;
  private colorB: Float32Array | null = null;
  /** 各画素の色蓄積に使った coverage 加重の総和(commit 正規化の分母)。 */
  private colorW: Float32Array | null = null;
  /** カラーダイナミクスの前景背景ブレンド用背景色(設定時のみ)。 */
  private bgColor: RGBA | null = null;
  /** カラーダイナミクスのジッタ基準となる前景色(設定時のみ。既定は黒)。 */
  private commitColor: RGBA = BLACK;

  constructor(
    width: number,
    height: number,
    brush: BrushSettings,
    erase: boolean,
    symmetry: SymmetryConfig,
    dynamics: DynamicsConfig,
    baseColor?: RGBA,
    bg?: RGBA,
  ) {
    this.width = width;
    this.height = height;
    this.brush = brush;
    this.erase = erase;
    this.symmetry = symmetry;
    this.dynamics = dynamics;
    this.coverage = new Float32Array(width * height);

    // デュアルブラシ: tip がありかつ設定があれば α を変調した新 tip を1度だけ構築。
    const dual = brush.dualBrush;
    if (brush.tip && dual) {
      const modData = modulateTipAlpha(
        brush.tip.data,
        brush.tip.width,
        brush.tip.height,
        dual,
      );
      this.dualTip = { width: brush.tip.width, height: brush.tip.height, data: modData };
    }

    // カラーダイナミクス: 設定があれば RGB 蓄積バッファ・前景/背景色を用意。
    if (brush.colorDynamics) {
      this.colorR = new Float32Array(width * height);
      this.colorG = new Float32Array(width * height);
      this.colorB = new Float32Array(width * height);
      this.colorW = new Float32Array(width * height);
      this.commitColor = baseColor
        ? { r: baseColor.r, g: baseColor.g, b: baseColor.b, a: baseColor.a }
        : BLACK;
      this.bgColor = bg ? { r: bg.r, g: bg.g, b: bg.b, a: bg.a } : null;
    }
  }

  private stampCoverage(x: number, y: number, size: number, flow: number, dabColor?: RGBA): void {
    const radius = size / 2;
    if (radius <= 0 || flow <= 0) return;
    const pixel = this.brush.shape === 'pixel';
    const x0 = Math.max(0, Math.floor(x - radius));
    const x1 = Math.min(this.width - 1, Math.ceil(x + radius));
    const y0 = Math.max(0, Math.floor(y - radius));
    const y1 = Math.min(this.height - 1, Math.ceil(y + radius));
    // 完全にキャンバス外の打点は走査しない(範囲も汚さない)。
    if (x0 > x1 || y0 > y1) return;
    // 実際に走査するクリップ済み範囲をバウンズへ加算する。
    this.reportBounds(x0, y0, x1, y1);
    const hardness = this.brush.shape === 'round' ? 0.95 : this.brush.hardness;

    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) {
        const dx = (px + 0.5 - x) / radius;
        const dy = (py + 0.5 - y) / radius;
        const d = Math.sqrt(dx * dx + dy * dy);
        const a = dabFalloff(d, hardness, pixel) * flow;
        if (a <= 0) continue;
        const idx = py * this.width + px;
        // 既定(airbrushFlow 未指定)は max 合成で従来とバイト同一。
        // airbrushFlow>0 のときのみ滞留ビルドアップで積み上げる(US-4403/4404)。
        const next = accumulateCoverage(
          this.coverage[idx],
          a,
          this.brush.airbrushFlow,
          this.brush.airbrushCeiling,
        );
        if (next !== this.coverage[idx]) this.coverage[idx] = next;
        // カラーダイナミクス: 打点色を coverage 寄与 a で加重累積(設定時のみ)。
        if (dabColor && this.colorR && this.colorG && this.colorB && this.colorW) {
          this.colorR[idx] += dabColor.r * a;
          this.colorG[idx] += dabColor.g * a;
          this.colorB[idx] += dabColor.b * a;
          this.colorW[idx] += a;
        }
      }
    }
  }

  private stamp(x: number, y: number, pressure: number): void {
    const sizePressure = this.brush.pressureSize ? Math.max(0.05, pressure) : 1;
    const opacityPressure = this.brush.pressureOpacity ? Math.max(0.05, pressure) : 1;
    const dab = applyDynamics(
      {
        size: sizePressure * this.brush.size,
        opacity: this.brush.opacity,
        x,
        y,
      },
      this.dynamics,
      this.dabStep,
    );
    // この打点の決定論 step(増分前の値)。カラーダイナミクスの seed に使う。
    const colorStep = this.dabStep;
    this.dabStep += 1;

    const opacityScale = this.brush.opacity > 0 ? dab.opacity / this.brush.opacity : 1;
    const flow = this.brush.flow * opacityPressure * opacityScale;

    // カラーダイナミクス: 設定があるときのみ打点色を決定論ジッタ(未設定なら未使用)。
    // seed=0 固定 + step=colorStep で applyColorDynamics 単体と完全一致する。
    const dabColor = this.brush.colorDynamics
      ? resolveDabColor(this.commitColor, this.brush.colorDynamics, 0, colorStep, {
          pressure,
          bg: this.bgColor ?? undefined,
        })
      : undefined;

    // .sut 配布ブラシの任意形状 tip があれば、数式 dab の代わりに tip をスタンプする。
    // デュアルブラシ変調済み tip があればそれを優先する(US-4402/4404)。
    const tip = this.dualTip ?? this.brush.tip;
    if (tip) {
      // 筆圧カーブがあれば size/flow に倍率を掛ける(無ければ素通り)。
      const sizeCurve = this.brush.pressureSizeCurve;
      const flowCurve = this.brush.pressureFlowCurve;
      const sizeScale = sizeCurve ? samplePressureCurve(sizeCurve, pressure) : 1;
      const flowScale = flowCurve ? samplePressureCurve(flowCurve, pressure) : 1;
      const tipSize = dab.size * sizeScale;
      const tipFlow = flow * flowScale;
      // 回転 = 方向追従(lastDirAngle) + 基準角 + 角度ジッタ(US-3904 ライブ配線)。
      // 新フィールド未設定なら tipStampAngle は 0 を返し、従来(rotation:0)と同一。
      const rotation = tipStampAngle({
        segmentAngle: this.lastDirAngle ?? undefined,
        followStroke: this.brush.tipFollowStroke,
        baseAngle: this.brush.tipAngle,
        angleJitter: this.brush.tipAngleJitter,
        seed: 1,
        step: this.dabStep,
      });
      const scatter = this.brush.tipScatter ?? 0;
      const density = this.brush.tipScatterDensity ?? 1;
      // symmetry が有効な場合、各鏡映コピーへは回転角も鏡映変換して渡す(US-4004)。
      // mode='none' は単一点 {flip:false, rotate:0} なので実回転 = rotation のまま
      // 従来と完全一致する。
      const metaPoints = this.symmetry.mode === 'none'
        ? [{ x: dab.x, y: dab.y, flip: false, rotate: 0 }]
        : mirrorPointsWithMeta(dab.x, dab.y, this.symmetry);
      for (const point of metaPoints) {
        // 鏡映コピー(flip)は tip 空間でも横方向反転(flipX)し、回転済みスタンプ
        // 全体の「真の鏡像」を作る(US-4104)。
        //
        // 幾何(tip-stamp.ts の逆変換で実証): キャンバスの縦軸鏡映は
        //   mirror_x( stamp(rotation=φ) ) == stamp(rotation=-φ, flipX=true)
        // が厳密に成立する(角度を符号反転し、形状も横反転する)。両軸対称 tip では
        // flipX が恒等になるため Wave38 では「角度のみ鏡映」で足りていたが、キラル
        // (非対称)tip では形状反転が必須。
        //
        // mirrorPointsWithMeta の rotate は反転線の向きを表す(horizontal=π,
        // vertical=0)。これを flipX(=横反転)基準の角度へ写すと、flip コピーの
        // 実回転は (π - rotate) - θ になる:
        //   - horizontal(rotate=π): (π-π)-θ = -θ → 縦軸鏡映(flipX, 角度 -θ)。
        //   - vertical  (rotate=0): (π-0)-θ = π-θ → 横軸鏡映(flipX を 180° 回して
        //     縦反転に転化, 角度 π-θ)。
        // 非 flip コピー(both の 180° 回転 / radial / none)は従来どおり
        // rotate + θ・flipX 無しで完全一致(mode='none' はバイト不変)。
        const pointRotation = point.flip
          ? Math.PI - point.rotate - rotation
          : point.rotate + rotation;
        if (scatter > 0 && density > 1) {
          // 散布スタンプ(決定論: seed+dabStep で打点ごとに散布が変わる)。
          // 散布 seed はミラー点 index で変えない: 全鏡映コピーで同一の散布
          // パターンを使うことで対称性を保つ(意図的な設計判断, US-4004)。
          stampScatteredTip(this.coverage, this.width, this.height, tip, {
            x: point.x,
            y: point.y,
            size: tipSize,
            rotation: pointRotation,
            flipX: point.flip,
            flow: tipFlow,
            scatter,
            density,
            seed: 1,
            step: this.dabStep,
            onBounds: this.reportBounds,
          });
        } else {
          stampTip(this.coverage, this.width, this.height, tip, {
            x: point.x,
            y: point.y,
            size: tipSize,
            rotation: pointRotation,
            flipX: point.flip,
            flow: tipFlow,
            onBounds: this.reportBounds,
          });
        }
      }
      return;
    }

    // tip 無し経路: 従来どおり mirrorPoints のまま(バイト不変を厳守)。
    const points = this.symmetry.mode === 'none'
      ? [{ x: dab.x, y: dab.y }]
      : mirrorPoints(dab.x, dab.y, this.symmetry);
    for (const point of points) {
      this.stampCoverage(point.x, point.y, dab.size, flow, dabColor);
    }
  }

  addSample(s: PointerSample): void {
    if (!this.last) {
      this.stamp(s.x, s.y, s.pressure);
      this.last = s;
      return;
    }

    const prev = this.last;
    const dx = s.x - prev.x;
    const dy = s.y - prev.y;
    const dist = Math.sqrt(dx * dx + dy * dy);
    const avgPressure = (prev.pressure + s.pressure) / 2;
    const size = (this.brush.pressureSize ? Math.max(0.05, avgPressure) : 1) * this.brush.size;
    // tip + 筆圧サイズカーブがある場合のみ、stampStroke と同様に step へ筆圧倍率を
    // 反映する(US-3904)。tip 無し or カーブ無しのときは従来計算と完全一致を保つ。
    const sizeCurve = this.brush.tip ? this.brush.pressureSizeCurve : undefined;
    const stepSize = sizeCurve ? size * samplePressureCurve(sizeCurve, avgPressure) : size;
    const step = Math.max(0.5, this.brush.spacing * stepSize);
    // セグメントの進行方向を更新(方向追従回転に使う。dist=0 なら向き不定で据え置き)。
    if (dist > 0) {
      this.lastDirAngle = Math.atan2(dy, dx);
    }
    let traveled = -this.residual;
    while (traveled + step <= dist) {
      traveled += step;
      const t = traveled / dist;
      const px = prev.x + dx * t;
      const py = prev.y + dy * t;
      const pr = prev.pressure + (s.pressure - prev.pressure) * t;
      this.stamp(px, py, pr);
    }
    this.residual = dist - traveled;
    this.last = s;
  }

  /**
   * これまでのスタンプのクリップ済み走査範囲(両端含む)を返す。スタンプが
   * 1つも無い(no-op / 完全に範囲外のみ)なら null。ライブプレビューはこの
   * 範囲だけを走査・アップロードすればよい。
   */
  getBounds(): { x: number; y: number; w: number; h: number } | null {
    if (this.boundMaxX < this.boundMinX || this.boundMaxY < this.boundMinY) return null;
    return {
      x: this.boundMinX,
      y: this.boundMinY,
      w: this.boundMaxX - this.boundMinX + 1,
      h: this.boundMaxY - this.boundMinY + 1,
    };
  }

  isErase(): boolean {
    return this.erase;
  }

  commit(
    target: Uint8ClampedArray,
    color: RGBA,
    selection?: Uint8ClampedArray | null,
    stampBounds = false,
  ): void {
    const opacity = this.brush.opacity;
    // カラーダイナミクス有効時のみ per-pixel 蓄積色を使う。
    const useColorBuf = this.colorR !== null && this.colorW !== null;
    // ストア経由(stampBounds=true)かつ有限 opacity で、スタンプ範囲が層の小部分の
    // ときだけ行スパン走査に切り替える。それ以外(公開経路・大/全面範囲)は元の全走査。
    if (stampBounds && Number.isFinite(opacity)) {
      const bounds = this.getBounds();
      if (!bounds) return;
      if (bounds.w * bounds.h * 2 < this.coverage.length) {
        this.commitSpans(target, color, selection, bounds, opacity, useColorBuf);
        return;
      }
    }
    for (let i = 0; i < this.coverage.length; i += 1) {
      let cov = this.coverage[i] * opacity;
      if (cov <= 0) continue;
      if (selection) cov *= selection[i] / 255;
      if (cov <= 0) continue;
      const o = i * 4;
      if (this.erase) {
        target[o + 3] = target[o + 3] * (1 - cov);
        continue;
      }
      // 既定: 単色 color。カラーダイナミクス時: coverage 加重平均した蓄積色。
      let cr = color.r;
      let cg = color.g;
      let cb = color.b;
      if (useColorBuf) {
        const w = this.colorW![i];
        if (w > 0) {
          cr = this.colorR![i] / w;
          cg = this.colorG![i] / w;
          cb = this.colorB![i] / w;
        }
      }
      const sa = cov;
      const da = target[o + 3] / 255;
      const oa = sa + da * (1 - sa);
      if (oa <= 0) continue;
      target[o] = (cr * sa + target[o] * da * (1 - sa)) / oa;
      target[o + 1] = (cg * sa + target[o + 1] * da * (1 - sa)) / oa;
      target[o + 2] = (cb * sa + target[o + 2] * da * (1 - sa)) / oa;
      target[o + 3] = oa * 255;
    }
  }

  /** commit の行スパン版。画素ごとの演算は全走査ループと同一(出力バイト一致)。 */
  private commitSpans(
    target: Uint8ClampedArray,
    color: RGBA,
    selection: Uint8ClampedArray | null | undefined,
    bounds: { x: number; y: number; w: number; h: number },
    opacity: number,
    useColorBuf: boolean,
  ): void {
    const coverage = this.coverage;
    const erase = this.erase;
    const width = this.width;
    let rowStart = bounds.y * width + bounds.x;
    for (let row = 0; row < bounds.h; row += 1, rowStart += width) {
      const rowEnd = rowStart + bounds.w;
      for (let i = rowStart; i < rowEnd; i += 1) {
        let cov = coverage[i] * opacity;
        if (cov <= 0) continue;
        if (selection) cov *= selection[i] / 255;
        if (cov <= 0) continue;
        const o = i * 4;
        if (erase) {
          target[o + 3] = target[o + 3] * (1 - cov);
          continue;
        }
        let cr = color.r;
        let cg = color.g;
        let cb = color.b;
        if (useColorBuf) {
          const w = this.colorW![i];
          if (w > 0) {
            cr = this.colorR![i] / w;
            cg = this.colorG![i] / w;
            cb = this.colorB![i] / w;
          }
        }
        const sa = cov;
        const da = target[o + 3] / 255;
        const oa = sa + da * (1 - sa);
        if (oa <= 0) continue;
        target[o] = (cr * sa + target[o] * da * (1 - sa)) / oa;
        target[o + 1] = (cg * sa + target[o + 1] * da * (1 - sa)) / oa;
        target[o + 2] = (cb * sa + target[o + 2] * da * (1 - sa)) / oa;
        target[o + 3] = oa * 255;
      }
    }
  }
}

function editableRasterLayer(doc: PaintDocument): (Layer & { pixels: Uint8ClampedArray }) | undefined {
  const layer = activeLayer(doc);
  if (!layer?.pixels || layer.kind !== 'raster' || layer.locked) return;
  return layer as Layer & { pixels: Uint8ClampedArray };
}

function pixelsEqual(a: Uint8ClampedArray | undefined, b: Uint8ClampedArray | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function adjustmentLayerName(type: AdjustmentSpec['type']): string {
  switch (type) {
    case 'brightness-contrast': return '明るさ・コントラスト';
    case 'invert': return '階調反転';
    case 'grayscale': return 'グレースケール';
    case 'hue-saturation': return '色相・彩度';
    case 'levels': return 'レベル';
  }
}

function cloneTextLayerData(data: TextLayerData): TextLayerData {
  return {
    ...data,
    color: { ...data.color },
    // US-4604: pathPoints は VectorPath か PathPoint[] のいずれか。参照共有を避け deep clone。
    pathPoints: data.pathPoints === undefined ? undefined : clonePathInput(data.pathPoints),
  };
}

/** TextLayerData.pathPoints (VectorPath | PathPoint[]) を deep clone する。 */
function clonePathInput(input: NonNullable<TextLayerData['pathPoints']>): NonNullable<TextLayerData['pathPoints']> {
  if (Array.isArray(input)) return input.map((p) => ({ ...p }));
  return { points: input.points.map((p) => ({ ...p })), closed: input.closed };
}

/**
 * US-4604 純粋ヘルパ: 既存 TextLayerData にレイアウト系 patch(align/maxWidth/vertical/pathPoints)を
 * 適用した新しい TextLayerData を返す(副作用なし・決定論)。
 * - undefined の値は「クリア」として明示反映する(patch にキーが含まれていれば上書き)。
 * - 互いに排他なモードでも値はそのまま保持し、描画優先順位は rasterizeTextLayer 側に委ねる。
 */
export function buildTextLayoutData(
  base: TextLayerData,
  patch: Pick<TextLayerData, 'align' | 'maxWidth' | 'vertical' | 'pathPoints'>,
): TextLayerData {
  const next = cloneTextLayerData(base);
  if ('align' in patch) next.align = patch.align;
  if ('maxWidth' in patch) next.maxWidth = patch.maxWidth;
  if ('vertical' in patch) next.vertical = patch.vertical;
  if ('pathPoints' in patch) {
    next.pathPoints = patch.pathPoints === undefined ? undefined : clonePathInput(patch.pathPoints);
  }
  return next;
}

function cloneShapeData(data: ShapeData): ShapeData {
  return {
    ...data,
    style: {
      fill: data.style.fill ? { ...data.style.fill } : data.style.fill,
      stroke: data.style.stroke ? {
        color: { ...data.style.stroke.color },
        width: data.style.stroke.width,
      } : data.style.stroke,
    },
  };
}

function cloneVectorLayerData(data: VectorLayerData): VectorLayerData {
  return createVectorLayerData(data);
}

// ---------------------------------------------------------------------------
// Wave43 US-4504 — ベクター配線の純粋ヘルパ(副作用無し・決定論)
//
// 設計判断:
// - 等間隔配置/アウトライン化/パス変換の核ロジックを store のアクションから切り出し、
//   副作用(set/commitEdit)を持たない純粋関数として export する。jsdom では canvas API が
//   使えないため、これら純粋ヘルパだけを配列ロジックで検証できるようにする。
// - 各ヘルパは US-4501(path-measure)/US-4502(stroke-outline)/US-4503(path-transform)へ
//   薄く委譲し、戻り値が単体 export と完全一致することをテストで担保する。
// - Date.now()/Math.random() は一切使わない。
// ---------------------------------------------------------------------------

/** パスに沿って spacing 間隔の点列(各 angle 付き)を返す。US-4501 pointsAlong へ委譲。 */
export function pointsAlongPath(
  path: VectorPath,
  spacing: number,
  offset = 0,
): { x: number; y: number; angle: number }[] {
  return pointsAlong(path, spacing, offset);
}

/**
 * ベクターパスをアウトライン化し、塗り可能な閉 VectorPath を返す。
 * パスを flattenPath で折れ線化 → US-4502 strokeToOutline で外周リング点列を得て、
 * それを直線アンカーのみの closed=true な VectorPath に詰め直す(制御点なし)。
 * リングが 3 点未満(退化)なら null。
 */
export function strokeToOutlinePath(
  path: VectorPath,
  opts: StrokeContourOptions,
  steps?: number,
): VectorPath | null {
  const polyline = flattenPath(path, steps);
  const ring = strokeToOutline(polyline, opts);
  if (ring.length < 3) return null;
  const points: PathPoint[] = ring.map((p) => ({ x: p.x, y: p.y }));
  return { points, closed: true };
}

/**
 * 選択 subpath(既定は全 subpath)をアウトライン化した新しい VectorLayerData を返す。
 * 各 subpath の stroke.width をアウトライン太さに採用(無ければ既定 1)。
 * アウトラインは塗り(元 stroke 色 or 元 fill 色)付き subpath として追加する。
 * 元データは不変。退化 subpath はスキップ(元のまま保持)。
 */
export function outlineVectorData(
  data: VectorLayerData,
  opts?: { cap?: StrokeContourOptions['cap']; join?: StrokeContourOptions['join']; replace?: boolean },
): VectorLayerData {
  const cap = opts?.cap;
  const join = opts?.join;
  const replace = opts?.replace ?? false;
  const subpaths: VectorSubpath[] = [];
  for (const sub of data.subpaths) {
    const width = sub.stroke?.width ?? 1;
    const outline = strokeToOutlinePath(sub.path, { width, cap, join });
    if (!outline) {
      // 退化:元 subpath をそのまま残す。
      subpaths.push(sub);
      continue;
    }
    const fill = sub.stroke?.color ?? sub.fill ?? { r: 0, g: 0, b: 0, a: 255 };
    const outlineSub: VectorSubpath = { path: outline, fill, stroke: null };
    if (replace) {
      subpaths.push(outlineSub);
    } else {
      subpaths.push(sub, outlineSub);
    }
  }
  return updateVectorLayerData(data, { subpaths });
}

/** 全 subpath に行列を適用した新しい VectorLayerData を返す(不変)。US-4503 applyMatrixToPath へ委譲。 */
export function transformVectorData(data: VectorLayerData, mat: Mat2x3): VectorLayerData {
  const subpaths = data.subpaths.map((sub) => ({
    ...sub,
    path: applyMatrixToPath(sub.path, mat),
  }));
  return updateVectorLayerData(data, { subpaths });
}

/** 全 subpath を中心(既定=各パス重心)周りで回転した VectorLayerData。US-4503 rotatePath へ委譲。 */
export function rotateVectorData(data: VectorLayerData, angle: number, cx?: number, cy?: number): VectorLayerData {
  const subpaths = data.subpaths.map((sub) => ({
    ...sub,
    path: rotatePath(sub.path, angle, cx, cy),
  }));
  return updateVectorLayerData(data, { subpaths });
}

/** 全 subpath を中心周りでスキューした VectorLayerData。US-4503 skewPath へ委譲。 */
export function skewVectorData(data: VectorLayerData, kx: number, ky: number, cx?: number, cy?: number): VectorLayerData {
  const subpaths = data.subpaths.map((sub) => ({
    ...sub,
    path: skewPath(sub.path, kx, ky, cx, cy),
  }));
  return updateVectorLayerData(data, { subpaths });
}

/** 全 subpath を軸に対し鏡映した VectorLayerData。US-4503 mirrorPath へ委譲。 */
export function mirrorVectorData(
  data: VectorLayerData,
  axis: 'x' | 'y',
  pivot?: { x: number; y: number },
): VectorLayerData {
  const subpaths = data.subpaths.map((sub) => ({
    ...sub,
    path: mirrorPath(sub.path, axis, pivot),
  }));
  return updateVectorLayerData(data, { subpaths });
}

interface LayerEditDataSnapshot {
  /** Source geometry for callers that hold a pixel snapshot across updates. */
  sourceDims?: { width: number; height: number };
  shapeData?: ShapeData;
  vectorData?: VectorLayerData;
}

function cloneLayerSnapshot(layer: Layer): Layer {
  return {
    ...layer,
    pixels: layer.pixels?.slice(),
    mask: layer.mask?.slice(),
    textData: layer.textData ? cloneTextLayerData(layer.textData) : undefined,
    shapeData: layer.shapeData ? cloneShapeData(layer.shapeData) : undefined,
    vectorData: layer.vectorData ? cloneVectorLayerData(layer.vectorData) : undefined,
    children: layer.children ? [...layer.children] : undefined,
    adjustment: layer.adjustment ? { ...layer.adjustment, opts: layer.adjustment.opts ? { ...layer.adjustment.opts } : undefined } : undefined,
  };
}

function cloneLayerSnapshots(layers: Layer[]): Layer[] {
  return layers.map(cloneLayerSnapshot);
}

function timelineFromLayers(layers: Layer[], fps = 12): Timeline {
  const timeline = createTimeline(fps);
  return {
    ...timeline,
    frames: [{
      ...timeline.frames[0],
      layers: cloneLayerSnapshots(layers),
    }],
    currentIndex: 0,
  };
}

function clampTimelineIndex(timeline: Timeline, index: number): number {
  const max = Math.max(0, timeline.frames.length - 1);
  if (!Number.isFinite(index)) return 0;
  return Math.max(0, Math.min(Math.trunc(index), max));
}

function snapshotCurrentTimelineFrame(timeline: Timeline, doc: PaintDocument): Timeline {
  const safeTimeline = timeline.frames.length > 0 ? timeline : timelineFromLayers(doc.layers, timeline.fps);
  const currentIndex = clampTimelineIndex(safeTimeline, safeTimeline.currentIndex);
  return {
    ...safeTimeline,
    currentIndex,
    frames: safeTimeline.frames.map((frame, index) => (
      index === currentIndex ? { ...frame, layers: cloneLayerSnapshots(doc.layers) } : frame
    )),
  };
}

function nextAnimFrameId(): string {
  animFrameCounter += 1;
  return `anim_frame_${animFrameCounter}`;
}

function cloneFrame(frame: Frame): Frame {
  return {
    ...frame,
    id: nextAnimFrameId(),
    layers: cloneLayerSnapshots(frame.layers),
  };
}

/**
 * Wave40 US-4204 — 中割り(tween)挿入の純粋ヘルパ。
 *
 * timeline の index 番フレームと次フレーム(index+1)の間に、tweenFrames で
 * count 枚の中割りフレームを生成して insertFrame で差し込んだ **新しい Timeline** を返す。
 * 副作用なし(元 timeline は不変)・決定論的(id は 'tween_<insertBase>_<n>' で命名)。
 *
 * - index が最終フレーム以降 / フレームが1枚以下 / count<=0 の場合は補間できないので
 *   元 timeline をそのまま(コピーで)返す。
 * - 中割りは insertFrame を index+1 から順に差し込む(挿入順を保つため後ろから入れる)。
 */
export function buildTweenInsertion(
  timeline: Timeline,
  index: number,
  count: number,
  easing?: EasingLike,
): Timeline {
  const frames = timeline.frames;
  const n = Math.max(0, Math.trunc(count));
  if (n <= 0 || frames.length < 2) {
    return { ...timeline, frames: [...frames] };
  }
  const from = clampTimelineIndex(timeline, index);
  if (from >= frames.length - 1) {
    return { ...timeline, frames: [...frames] };
  }

  const tweens = tweenFrames(frames[from], frames[from + 1], n, easing);
  // 決定論的に再 id 化(複数回挿入しても衝突しないよう挿入位置を含める)。
  const ided = tweens.map((frame, i) => ({
    ...frame,
    id: `tween_${from}_${i + 1}`,
  }));

  let next = timeline;
  // 後ろから差し込むと前段の挿入で index がずれない。
  for (let i = ided.length - 1; i >= 0; i -= 1) {
    next = insertTimelineFrame(next, from + 1, ided[i]);
  }
  return next;
}

/**
 * Wave40 US-4204 — GIF フレーム配列組み立ての純粋ヘルパ。
 *
 * timeline.frames から encodeGif 用の { rgba, delayMs } 配列を作る。
 * RGBA 化は副作用を持つ flatten コールバックに委譲する(ImageData を使う本番経路は
 * jsdom で動かないため、テストではダミーの flatten を注入して検証できる)。
 * delayMs は各フレームの durationMs をそのまま採用する。
 */
export function buildGifFrameInputs(
  frames: Frame[],
  flatten: (frame: Frame) => Uint8ClampedArray,
): GifFrameInput[] {
  return frames.map((frame) => ({
    rgba: flatten(frame),
    delayMs: frame.durationMs,
  }));
}

function validActiveLayerId(layers: Layer[], preferred: LayerId | null): LayerId | null {
  if (preferred && layers.some((layer) => layer.id === preferred)) return preferred;
  return layers[layers.length - 1]?.id ?? null;
}

function textLayerDataEquals(a: TextLayerData, b: TextLayerData): boolean {
  return (
    a.text === b.text
    && a.x === b.x
    && a.y === b.y
    && a.scale === b.scale
    && a.letterSpacing === b.letterSpacing
    && a.color.r === b.color.r
    && a.color.g === b.color.g
    && a.color.b === b.color.b
    && a.color.a === b.color.a
    // US-4604 拡張フィールドの一致も判定(JSON 比較で pathPoints/align/maxWidth/vertical を含める)。
    && a.align === b.align
    && a.maxWidth === b.maxWidth
    && a.vertical === b.vertical
    && JSON.stringify(a.pathPoints ?? null) === JSON.stringify(b.pathPoints ?? null)
  );
}

function shapeOrVectorDataEquals(a: ShapeData | VectorLayerData, b: ShapeData | VectorLayerData): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

interface FrameOwner {
  pageId: string;
  frameId: string;
  pageHistory: PageHistory;
  space?: object;
  width: number;
  height: number;
}

interface MaskStroke extends FrameOwner {
  pageSession: number;
  layerId: LayerId;
  mask: Layer['mask'];
  pending?: { mask: Uint8ClampedArray; commands: Command[] };
}

type GetAppState = StoreApi<AppState>['getState'];
interface StoreStage {
  pageHistory?: PageHistory;
  space?: object;
  commit?: () => void;
  mask?: MaskStroke | null;
}
type SetAppState = (
  update: Parameters<StoreApi<AppState>['setState']>[0],
  replace?: boolean,
  stage?: StoreStage,
) => void;

function committedMaskState(state: AppState): AppState {
  if (!maskSource) return state;
  return maskSource.state ??= { ...state, doc: maskSource.doc, project: maskSource.project };
}

function focusedFrameId(timeline: Timeline): string | undefined {
  return timeline.frames[timeline.currentIndex]?.id;
}

function historyFlags(pageHistory: History, timeline: Timeline) {
  const frameId = focusedFrameId(timeline);
  return { canUndo: frameId !== undefined && pageHistory.canUndo(frameId), canRedo: pageHistory.canRedo() };
}

function frameOwner(state: AppState): FrameOwner | undefined {
  const { doc, timeline } = state;
  const frame = timeline.frames[timeline.currentIndex];
  if (!frame) return undefined;
  return {
    pageId: doc.id, frameId: frame.id, pageHistory: history, space: history.space,
    width: doc.width, height: doc.height,
  };
}

function sameDimensions(a: { width: number; height: number }, b: { width: number; height: number }): boolean {
  return a.width === b.width && a.height === b.height;
}

function matchesFrame(doc: PaintDocument, timeline: Timeline, owner: FrameOwner, pageHistory = history): boolean {
  return doc.id === owner.pageId && pageHistory === owner.pageHistory
    && focusedFrameId(timeline) === owner.frameId
    && sameDimensions(doc, owner);
}

function activeStrokeMatches(state: Pick<AppState, 'doc' | 'timeline'>): boolean {
  const owner = activeStroke?.owner ?? activeLiquifyStroke?.owner ?? activeMaskStroke;
  return !owner || matchesFrame(state.doc, state.timeline, owner);
}

function strokeBlocksEdits(state: AppState): boolean {
  return state.isStroking && activeStrokeMatches(state);
}

function setWithStrokeRecovery(set: SetAppState, patch: Partial<AppState>, stage?: StoreStage): void {
  const state = useStore.getState();
  const closing = patch.isStroking === false;
  if (!closing && (!state.isStroking || (
    !stage?.space && activeStrokeMatches(state)
    && activeStrokeMatches({ doc: patch.doc ?? state.doc, timeline: patch.timeline ?? state.timeline })
  ))) {
    set(patch, undefined, stage);
    return;
  }
  const strokes = [activeStroke, activeLiquifyStroke] as const;
  activeStroke = activeLiquifyStroke = null;
  try {
    set({ ...patch, isStroking: false, previewRev: closing ? state.previewRev : state.previewRev + 1 },
      undefined, stage);
  } catch (error) {
    if (useStore.getState() === state) {
      [activeStroke, activeLiquifyStroke] = strokes;
    }
    throw error;
  }
}

function paintLiquifyDab(
  get: GetAppState, set: SetAppState, x: number, y: number, dx = 0, dy = 0, begin = false,
): void {
  const { doc, brush, liquifyMode, previewRev, rev } = get();
  const layer = editableRasterLayer(doc);
  const preview = begin ? { isStroking: true, previewRev: previewRev + 1 } : undefined;
  if (!layer?.visible) {
    if (preview) set(preview, undefined, { mask: null });
    return;
  }

  const before = layer.pixels.slice();
  const radius = Math.max(0.5, brush.size / 2);
  const strength = Math.max(0, Math.min(1, brush.opacity * brush.flow));

  switch (liquifyMode) {
    case 'push':
      pushDab(layer.pixels, doc.width, doc.height, {
        x,
        y,
        radius,
        dx,
        dy,
        strength,
      });
      break;
    case 'bloat':
      bloatDab(layer.pixels, doc.width, doc.height, { x, y, radius, strength });
      break;
    case 'pinch':
      pinchDab(layer.pixels, doc.width, doc.height, { x, y, radius, strength });
      break;
  }

  if (doc.selection) {
    for (let pi = 0; pi < doc.selection.mask.length; pi += 1) {
      const coverage = doc.selection.mask[pi] / 255;
      if (coverage >= 1) continue;
      const start = pi * 4;
      for (let i = start; i < start + 4; i += 1) {
        layer.pixels[i] = before[i] + (layer.pixels[i] - before[i]) * coverage;
      }
    }
  }

  set({ ...preview, rev: rev + 1 }, undefined, begin ? { mask: null } : undefined);
}

// Keep missing (-1) and duplicated (-2) IDs distinct for replay preconditions.
function uniqueOwnerIndex(items: { id: string }[], id: string): number {
  const index = items.findIndex((item) => item.id === id);
  return items.some((item, i) => i > index && item.id === id) ? -2 : index;
}

function resolveOwnedFrame(state: AppState, owner: FrameOwner) {
  const { doc, timeline } = state;
  if (history !== owner.pageHistory || doc.id !== owner.pageId) return HISTORY_CONFLICT;
  const index = uniqueOwnerIndex(timeline.frames, owner.frameId);
  if (index < 0) return HISTORY_CONFLICT;
  if (!sameDimensions(doc, owner) || (owner.space && owner.space !== history.space)) return SOURCE_DIMS_DECLINED;
  const active = index === timeline.currentIndex;
  return { index, active, layers: active ? doc.layers : timeline.frames[index].layers };
}

interface FrameChange {
  layers: Layer[];
  activeLayerId?: LayerId | null;
  stage?: Pick<StoreStage, 'commit'>;
}

function prepareHistoryPublication(
  set: SetAppState,
  pageHistory: PageHistory,
  patch: Partial<AppState>,
  stage?: StoreStage,
): HistoryPublication {
  const state = useStore.getState();
  return new HistoryPublication(() => {
    setWithStrokeRecovery(set, patch, { ...stage, pageHistory });
  }, () => useStore.getState() !== state);
}

function prepareOwnedFrame(
  get: GetAppState,
  set: SetAppState,
  owner: FrameOwner,
  prepare: (layers: Layer[], doc: PaintDocument, active: boolean) => FrameChange | null | typeof HISTORY_CONFLICT,
): HistoryPublication | typeof HISTORY_CONFLICT | typeof SOURCE_DIMS_DECLINED {
  const state = get();
  const target = resolveOwnedFrame(state, owner);
  if (typeof target !== 'object') return target;
  const change = prepare(target.layers, state.doc, target.active);
  if (change === HISTORY_CONFLICT) return HISTORY_CONFLICT;
  const historyNotice = target.active ? null : { pageId: owner.pageId, frameId: owner.frameId };
  const patch: Partial<AppState> = { rev: state.rev + 1, historyNotice };
  if (change) {
    if (target.active) {
      const { layers, activeLayerId = state.doc.activeLayerId } = change;
      patch.doc = { ...state.doc, layers, activeLayerId };
    } else {
      const frames = [...state.timeline.frames];
      frames[target.index] = { ...frames[target.index], layers: change.layers };
      patch.timeline = { ...state.timeline, frames };
    }
  }
  return prepareHistoryPublication(set, owner.pageHistory, patch, change?.stage);
}

function metadataEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((value, index) => metadataEquals(value, b[index]));
  }
  const first = a as Record<string, unknown>;
  const second = b as Record<string, unknown>;
  const firstKeys = Object.keys(first).filter((key) => first[key] !== undefined);
  const secondKeys = Object.keys(second).filter((key) => second[key] !== undefined);
  return firstKeys.length === secondKeys.length && firstKeys.every((key) =>
    Object.prototype.hasOwnProperty.call(second, key) && metadataEquals(first[key], second[key]),
  );
}

function layerContentEquals(a: Layer, b: Layer): boolean {
  const { pixels: pixelsA, mask: maskA, ...metadataA } = a;
  const { pixels: pixelsB, mask: maskB, ...metadataB } = b;
  return pixelsEqual(pixelsA, pixelsB) && pixelsEqual(maskA, maskB) && metadataEquals(metadataA, metadataB);
}

function saveRemovedLayer(removed: Layer, save: (snapshot: Layer) => void): () => void {
  const snapshot = cloneLayerSnapshot(removed);
  return () => save(snapshot);
}

function publishLayerChange(
  owner: FrameOwner,
  label: string,
  apply: (undo: boolean) => ReturnType<typeof prepareOwnedFrame>,
): void {
  const publication = apply(false);
  if (typeof publication !== 'object') return;
  owner.pageHistory.push({ label, ownerFrame: owner.frameId, undo: () => apply(true), redo: () => apply(false) }, publication);
}

/** Initial application and history replay use the same ID-addressed patch. */
function insertLayer(get: GetAppState, set: SetAppState, label: string, layer: Layer, owner: FrameOwner): void {
  const { doc } = get();
  const previousActiveLayerId = doc.activeLayerId;
  const anchorIndex = previousActiveLayerId === null ? -1 : layerIndex(doc, previousActiveLayerId);
  const insertAt = anchorIndex >= 0 ? anchorIndex + 1 : doc.layers.length;
  let snapshot = cloneLayerSnapshot(layer);

  const apply = (undo: boolean) => prepareOwnedFrame(get, set, owner, (layers, currentDoc, active) => {
    const index = uniqueOwnerIndex(layers, snapshot.id);
    if (index === -2) return HISTORY_CONFLICT;
    if (index >= 0) {
      if (!undo) return layerContentEquals(layers[index], snapshot) ? null : HISTORY_CONFLICT;
      const next = layers.filter((_, itemIndex) => itemIndex !== index);
      const activeLayerId = active && currentDoc.activeLayerId === snapshot.id
        ? previousActiveLayerId === null ? null : validActiveLayerId(next, previousActiveLayerId)
        : undefined;
      return {
        layers: next,
        activeLayerId,
        stage: { commit: saveRemovedLayer(layers[index], (saved) => { snapshot = saved; }) },
      };
    }
    if (undo) return HISTORY_CONFLICT;
    const anchor = layers.findIndex((item) => item.id === previousActiveLayerId);
    const next = [...layers];
    next.splice(anchor >= 0 ? anchor + 1 : Math.min(insertAt, layers.length), 0, cloneLayerSnapshot(snapshot));
    return { layers: next, activeLayerId: snapshot.id };
  });

  publishLayerChange(owner, label, apply);
}

function replaceOwnedLayer(
  get: GetAppState,
  set: SetAppState,
  owner: FrameOwner,
  layerId: LayerId,
  prepare: (layer: Layer) => Layer | undefined,
): HistoryPublication | typeof HISTORY_CONFLICT | typeof SOURCE_DIMS_DECLINED {
  return prepareOwnedFrame(get, set, owner, (layers) => {
    const index = uniqueOwnerIndex(layers, layerId);
    if (index < 0) return HISTORY_CONFLICT;
    const layer = prepare(layers[index]);
    if (!layer) return HISTORY_CONFLICT;
    const next = [...layers];
    next[index] = layer;
    return { layers: next };
  });
}

function paintLayerMaskDab(get: GetAppState, set: SetAppState, x: number, y: number, begin?: boolean): void {
  const state = get();
  const { doc, brush, tool } = state;
  if (begin === undefined && activeMaskStroke && activeMaskStroke.pending
    && activeMaskStroke.layerId === doc.activeLayerId && state.pageSession === activeMaskStroke.pageSession
    && matchesFrame(doc, state.timeline, activeMaskStroke)) begin = false;
  const continuing = begin === false && activeMaskStroke ? activeMaskStroke : undefined;
  const owner = continuing || frameOwner(state);
  const layer = continuing ? findLayer(doc, continuing.layerId) : activeLayer(doc);
  if (!owner || !layer?.pixels || layer.kind !== 'raster' || layer.locked || !layer.visible) return;

  const stroke = continuing ?? { ...owner, pageSession: state.pageSession, layerId: layer.id, mask: layer.mask };
  const { pageHistory, layerId } = stroke;
  const beforeMask = stroke.pending?.mask ?? layer.mask;
  const nextMask = beforeMask ? beforeMask.slice() : createLayerMask(doc.width, doc.height, 255);
  paintMaskDab(nextMask, doc.width, doc.height, {
    x, y,
    radius: Math.max(0.5, brush.size / 2),
    hardness: brush.hardness,
    value: tool === 'eraser' ? 0 : 255,
  });

  const preview = begin ? { isStroking: true, previewRev: state.previewRev + 1 } : undefined;
  if (pixelsEqual(beforeMask, nextMask)) {
    if (preview) set(preview, undefined, { mask: stroke });
    return;
  }

  const apply = (mask: Uint8ClampedArray | undefined) => replaceOwnedLayer(
    get, set, owner, layerId, (target) => ({ ...target, mask: mask?.slice() }),
  );
  const command = {
    label: 'マスク描画',
    ownerFrame: owner.frameId,
    undo: () => apply(beforeMask),
    redo: () => apply(nextMask),
  };
  if (begin === undefined) {
    const publication = apply(nextMask);
    if (typeof publication === 'object') pageHistory.push(command, publication);
    return;
  }
  const mask = nextMask.slice();

  // Nested samples share one batch and enter history in sample order when its
  // outermost notification finishes. The setter installs preview and batch together.
  const commands = stroke.pending?.commands ?? [];
  try {
    set({ ...preview, rev: state.rev + 1 }, undefined, {
      mask: { ...stroke, pending: { mask, commands } },
      commit: () => { commands.push(command); },
    });
  } finally {
    const current = activeMaskStroke;
    if (!stroke.pending && current && current.pending?.commands === commands) {
      for (const entry of commands) pageHistory.push(entry);
      const live = useStore.getState();
      maskViews.delete(current.pending.mask);
      activeMaskStroke = live.isStroking ? { ...current, mask: current.pending.mask, pending: undefined } : null;
      maskSource = undefined;
      workspaceRevision += 1;
      // The pixels have already notified. Publish the history flags on that state.
      Object.assign(live, historyFlags(pageHistory, live.timeline));
    }
  }
}

// Build replay separately from publication so bounded diffs retain only their changed bytes.
function rasterStrokeCommand(
  get: GetAppState,
  set: SetAppState,
  owner: FrameOwner,
  layerId: LayerId,
  label: string,
  before: Uint8ClampedArray,
  after: Uint8ClampedArray,
  reuseBefore: boolean,
) {
  const pixelLength = after.length;
  let replayPixels: Uint8ClampedArray | undefined;
  const command = pixelDiffCommand(label, () => replayPixels, before, after, reuseBefore ? parkSnapshot : undefined);
  const replay = (apply: () => unknown) => replaceOwnedLayer(get, set, owner, layerId, (target) => {
    if (target.pixels?.length !== pixelLength) return undefined;
    replayPixels = target.pixels.slice();
    try {
      apply();
      return { ...target, pixels: replayPixels };
    } finally {
      replayPixels = undefined;
    }
  });
  return {
    label,
    ownerFrame: owner.frameId,
    undo: () => replay(command.undo),
    redo: () => replay(command.redo),
  };
}

function recordLayerEdit(
  get: GetAppState,
  set: SetAppState,
  label: string,
  layerId: LayerId,
  before: LayerEditDataSnapshot & { pixels?: Uint8ClampedArray; textData?: TextLayerData },
  changed?: Pick<Layer, 'pixels' | 'textData' | 'shapeData' | 'vectorData'>,
  finishStroke?: boolean,
): void {
  const state = get();
  const owner = frameOwner(state);
  const layer = changed ?? findLayer(state.doc, layerId);
  const source = before.sourceDims;
  if (
    !owner || !layer?.pixels || before.pixels?.length !== layer.pixels.length
    || (source && !sameDimensions(source, owner))
  ) return;

  const hasText = !!(before.textData && layer.textData);
  const hasShape = !!(before.shapeData && layer.shapeData);
  const hasVector = !!(before.vectorData && layer.vectorData);
  const snapshot = (pixels: Uint8ClampedArray, data: LayerEditDataSnapshot & { textData?: TextLayerData }) => ({
    pixels: pixels.slice(),
    textData: hasText && data.textData ? cloneTextLayerData(data.textData) : undefined,
    shapeData: hasShape && data.shapeData ? cloneShapeData(data.shapeData) : undefined,
    vectorData: hasVector && data.vectorData ? cloneVectorLayerData(data.vectorData) : undefined,
  });
  const old = snapshot(before.pixels, before);
  const updated = snapshot(layer.pixels, layer);
  const apply = (saved: typeof updated) => replaceOwnedLayer(get, set, owner, layerId, (target) => {
    if (target.pixels?.length !== saved.pixels.length) return undefined;
    const next = { ...target, pixels: saved.pixels.slice() };
    if (saved.textData) next.textData = cloneTextLayerData(saved.textData);
    if (saved.shapeData) next.shapeData = cloneShapeData(saved.shapeData);
    if (saved.vectorData) next.vectorData = cloneVectorLayerData(saved.vectorData);
    return next;
  });
  const publication = changed ? apply(updated) : prepareHistoryPublication(set, owner.pageHistory, {
    rev: state.rev + 1,
    ...(finishStroke && { isStroking: false }),
  });
  if (typeof publication !== 'object') return;
  owner.pageHistory.push({
    label,
    ownerFrame: owner.frameId,
    undo: () => apply(old),
    redo: () => apply(updated),
  }, publication);
}

function changeDocumentDimensions(
  get: GetAppState,
  set: SetAppState,
  label: string,
  width: number,
  height: number,
  dx: number,
  dy: number,
): void {
  const state = get();
  const owner = frameOwner(state);
  if (!owner) return;
  const { pageId, frameId, pageHistory } = owner;
  let entry = createResizeEntry(state.doc, { width, height }, dx, dy);
  // Replay can branch from a different space with compatible dimensions.
  // Remember both ends of each edge so only its inverse restores that space.
  const spaces = new WeakMap<object, object>();

  const prepare = (undo: boolean) => {
    const state = get();
    const { doc, timeline } = state;
    if (doc.id !== pageId || history !== pageHistory) return HISTORY_CONFLICT;
    // Liquify samples write their in-progress preview into the layer cache.
    const liquify = strokeBlocksEdits(state) ? activeLiquifyStroke : null;
    const source = liquify ? {
      ...doc,
      layers: doc.layers.map((layer) => layer.id === liquify.layerId ? { ...layer, pixels: liquify.before } : layer),
    } : doc;
    const result = applyResizeEntry(entry, source, timeline, clampTimelineIndex(timeline, timeline.currentIndex), undo);
    if (!result || result === SOURCE_DIMS_DECLINED) return result ?? HISTORY_CONFLICT;
    // The live document has independently mutable pixel/mask buffers.
    const changed = {
      doc: { ...result.doc, layers: cloneLayerSnapshots(result.doc.layers) },
      timeline: result.timeline,
      rev: state.rev + 1,
    };
    const sourceSpace = pageHistory.space;
    const existingTarget = spaces.get(sourceSpace);
    const targetSpace = existingTarget ?? {};
    const publication = prepareHistoryPublication(set, pageHistory, changed, {
      space: targetSpace,
      commit: () => { entry = result.entry; },
    });
    if (existingTarget) return publication;

    return new HistoryPublication(() => {
      // Register both directions before the store can publish the new space.
      // A failed write leaves neither direction available to a later retry.
      try {
        spaces.set(sourceSpace, targetSpace).set(targetSpace, sourceSpace);
        publication.publish();
      } finally {
        if (!publication.wasPublished()) {
          spaces.delete(sourceSpace);
          spaces.delete(targetSpace);
        }
      }
    }, publication.wasPublished);
  };

  const publication = prepare(false);
  if (typeof publication !== 'object') return;
  pageHistory.push({
    label,
    ownerFrame: frameId,
    pageWide: true,
    forgetFrame: (frameId) => {
      entry.outsideFrom.frames.delete(frameId);
      entry.outsideTo.frames.delete(frameId);
    },
    undo: () => prepare(true),
    redo: () => prepare(false),
  }, publication);
}

function warpActiveRaster<T>(
  get: GetAppState,
  set: SetAppState,
  label: string,
  warp: (pixels: Uint8ClampedArray, width: number, height: number, target: T) => Uint8ClampedArray,
  target: T,
): void {
  const { doc } = get();
  const layer = editableRasterLayer(doc);
  if (!layer) return;

  const before = layer.pixels.slice();
  const pixels = warp(layer.pixels, doc.width, doc.height, target);
  if (pixels.length !== before.length) return;

  const layerId = layer.id;
  set({ doc: withLayerPatch(doc, layer, { pixels }) });

  if (!pixelsEqual(before, pixels)) {
    get().commitEdit(label, layerId, before);
  } else {
    set({ rev: get().rev + 1 });
  }
}

function selectionBounds(selection: Selection): { x: number; y: number; w: number; h: number } | null {
  let minX = selection.width;
  let minY = selection.height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < selection.height; y += 1) {
    for (let x = 0; x < selection.width; x += 1) {
      if (selection.mask[y * selection.width + x] === 0) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < 0 || maxY < 0) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function fitRotatedPixels(
  rotated: { pixels: Uint8ClampedArray; width: number; height: number },
  width: number,
  height: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  const offsetX = Math.floor((width - rotated.width) / 2);
  const offsetY = Math.floor((height - rotated.height) / 2);

  for (let y = 0; y < rotated.height; y += 1) {
    const dstY = y + offsetY;
    if (dstY < 0 || dstY >= height) continue;

    for (let x = 0; x < rotated.width; x += 1) {
      const dstX = x + offsetX;
      if (dstX < 0 || dstX >= width) continue;

      const source = (y * rotated.width + x) * 4;
      const target = (dstY * width + dstX) * 4;
      out[target] = rotated.pixels[source];
      out[target + 1] = rotated.pixels[source + 1];
      out[target + 2] = rotated.pixels[source + 2];
      out[target + 3] = rotated.pixels[source + 3];
    }
  }

  return out;
}

function compositeMaskWithColor(
  target: Uint8ClampedArray,
  color: RGBA,
  mask: Uint8ClampedArray,
  selection?: Uint8ClampedArray | null,
): void {
  const sourceAlpha = color.a / 255;
  if (sourceAlpha <= 0) return;

  for (let i = 0; i < mask.length; i += 1) {
    let alpha = (mask[i] / 255) * sourceAlpha;
    if (selection) alpha *= selection[i] / 255;
    if (alpha <= 0) continue;

    const offset = i * 4;
    const destAlpha = target[offset + 3] / 255;
    const outAlpha = alpha + destAlpha * (1 - alpha);
    if (outAlpha <= 0) continue;

    target[offset] = (color.r * alpha + target[offset] * destAlpha * (1 - alpha)) / outAlpha;
    target[offset + 1] = (color.g * alpha + target[offset + 1] * destAlpha * (1 - alpha)) / outAlpha;
    target[offset + 2] = (color.b * alpha + target[offset + 2] * destAlpha * (1 - alpha)) / outAlpha;
    target[offset + 3] = outAlpha * 255;
  }
}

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

export interface AppState {
  doc: PaintDocument;
  project: PaintBook;
  pageSession: number;
  timeline: Timeline;
  onionSkinEnabled: boolean;
  viewport: Viewport;
  tool: ToolId;
  brush: BrushSettings;
  brushPresets: BrushPresetLibrary;
  symmetry: SymmetryConfig;
  dynamics: DynamicsConfig;
  primary: RGBA;
  secondary: RGBA;
  liquifyMode: LiquifyMode;
  swatches: RGBA[];
  /** 0..255 color match tolerance for the fill tool */
  fillTolerance: number;
  cloneSourceX: number | null;
  cloneSourceY: number | null;
  /** bump to force canvas redraw after in-place pixel mutation */
  rev: number;
  /**
   * プレビュー専用の更新カウンタ。ライブストロークの coverage 更新のように
   * committed なレイヤー画素を変えない変更だけを通知する。Canvas はこれを購読して
   * オーバーレイだけを再描画し、committed な合成(compositeAuto)は再実行しない。
   */
  previewRev: number;
  isStroking: boolean;
  canUndo: boolean;
  canRedo: boolean;
  maskEditMode: boolean;
  penPath: VectorPath | null;
  /** アニメ再生モード(once/loop/pingpong)。US-4204。 */
  playbackMode: PlaybackMode;
  /** 現在のカラーグレーディング用 3D LUT(未選択なら null)。US-4304。 */
  currentLut: Lut3D | null;

  // document lifecycle
  loadRepairs: readonly ShapeSideRepair[];
  newDocument: (w?: number, h?: number, name?: string) => void;
  loadDocument: (doc: PaintDocument) => void;
  loadDocumentAsync: (pending: Promise<PaintDocument | null>) => Promise<boolean>;
  saveProjectJson: () => string;
  loadProjectJson: (json: string) => void;
  saveBookJson: () => string;
  loadBookJson: (json: string) => void;
  loadBookJsonAsync: (pending: Promise<string>) => Promise<boolean>;
  addPage: (options?: { width?: number; height?: number; name?: string }) => string;
  selectPage: (pageId: string) => boolean;
  movePage: (fromIndex: number, toIndex: number) => boolean;
  removePage: (pageId: string) => boolean;
  exportSvg: () => string;
  captureCurrentFrame: () => void;
  addAnimFrame: () => void;
  gotoAnimFrame: (index: number) => void;
  removeAnimFrame: (index: number) => void;
  /** index 番フレームと次フレームの間に count 枚の中割りを挿入する(US-4204)。 */
  insertTweenFrames: (index: number, count: number, easing?: EasingLike) => void;
  /** 全フレームを RGBA 化しアニメ GIF を生成・ダウンロードする(US-4204, ブラウザ専用)。 */
  exportGif: () => void;
  /** アニメ再生モードを設定する(US-4204)。 */
  setPlaybackMode: (mode: PlaybackMode) => void;
  setOnionSkin: (on: boolean) => void;

  // tool & brush & color
  setTool: (t: ToolId) => void;
  setBrush: (patch: Partial<BrushSettings>) => void;
  importSutBrush: (
    bytes: Uint8Array,
    opts?: {
      decodeTip?: (
        png: Uint8Array,
      ) => Promise<{ data: Uint8ClampedArray; width: number; height: number } | null>;
    },
  ) => Promise<void>;
  applyBrushPreset: (id: string) => void;
  setSymmetry: (patch: Partial<SymmetryConfig>) => void;
  setDynamics: (patch: Partial<DynamicsConfig>) => void;
  setPrimary: (c: RGBA) => void;
  setSecondary: (c: RGBA) => void;
  setLiquifyMode: (mode: LiquifyMode) => void;
  swapColors: () => void;
  addSwatchAction: () => void;
  removeSwatchAction: (index: number) => void;
  moveSwatchAction: (from: number, to: number) => void;
  selectSwatch: (index: number) => void;
  generateHarmony: (scheme: HarmonyScheme) => void;
  activeLayerSwatches: (count?: number) => Swatch[];

  // viewport
  setViewport: (patch: Partial<Viewport>) => void;
  resetViewport: () => void;

  // painting
  beginStroke: (s: PointerSample) => void;
  extendStroke: (s: PointerSample) => void | 'ignored:staleGesture';
  endStroke: () => void | 'ignored:staleGesture';
  paintActiveLayerMaskDab: (x: number, y: number) => void;
  liquifyDab: (x: number, y: number, dx?: number, dy?: number) => void;
  pickColorAt: (x: number, y: number) => void;
  setFillTolerance: (n: number) => void;
  floodFillAt: (x: number, y: number) => void;
  applyGradient: (x0: number, y0: number, x1: number, y1: number) => void;
  addPenPoint: (x: number, y: number) => void;
  closePenPath: () => void;
  commitPenPath: (mode: 'fill' | 'stroke', width?: number) => void;
  cancelPenPath: () => void;
  effectBrushDab: (kind: 'blur' | 'sharpen' | 'dodge' | 'burn', x: number, y: number) => void;
  setCloneSource: (x: number, y: number) => void;
  applyCloneStamp: (dstX: number, dstY: number, radius?: number) => void;
  moveActiveLayer: (dx: number, dy: number) => void;
  placeTextAt: (x: number, y: number, text: string) => void;
  createTextLayerAt: (x: number, y: number, text: string) => void;
  updateActiveTextLayer: (patch: Partial<TextLayerData>) => void;
  /** US-4604: アクティブテキストの整列/最大幅/縦書き/パス追従を設定し commitEdit する。 */
  setActiveTextLayout: (
    patch: Pick<TextLayerData, 'align' | 'maxWidth' | 'vertical' | 'pathPoints'>,
  ) => void;
  addShapeLayer: (data?: Partial<ShapeData>) => void;
  addVectorLayer: (data?: Partial<VectorLayerData>) => void;
  updateActiveShapeLayer: (patch: Partial<ShapeData>) => void;
  updateActiveVectorLayer: (patch: Partial<VectorLayerData>) => void;
  /** アクティブベクターレイヤーの全 subpath をアウトライン化(塗り化)して commitEdit する。 */
  outlineActiveVectorLayer: (opts?: { cap?: StrokeContourOptions['cap']; join?: StrokeContourOptions['join']; replace?: boolean }) => void;
  /** アクティブベクターレイヤーへ回転/スキュー/鏡映を適用し commitEdit する。 */
  transformActiveVectorLayer: (op:
    | { kind: 'rotate'; angle: number; cx?: number; cy?: number }
    | { kind: 'skew'; kx: number; ky: number; cx?: number; cy?: number }
    | { kind: 'mirror'; axis: 'x' | 'y'; pivot?: { x: number; y: number } }
  ) => void;
  /** アクティブベクターレイヤーの最初の stroke subpath に沿った等間隔点列(angle 付き)を返す(副作用なし)。 */
  vectorPointsAlong: (spacing: number, offset?: number) => { x: number; y: number; angle: number }[];

  // selection
  setSelection: (sel: Selection | null, mode?: SelectionCombineMode) => void;
  selectRect: (bounds: { x: number; y: number; w: number; h: number }, mode?: SelectionCombineMode) => void;
  selectEllipse: (bounds: { x: number; y: number; w: number; h: number }, mode?: SelectionCombineMode) => void;
  magicWandSelectAt: (
    x: number,
    y: number,
    tolerance: number,
    contiguous: boolean,
    mode?: SelectionCombineMode,
  ) => void;
  selectAllArea: () => void;
  invertSelectionArea: () => void;
  clearSelection: () => void;
  fillSelectionWithPrimary: () => void;
  growSelectionBy: (px: number) => void;
  shrinkSelectionBy: (px: number) => void;
  featherSelectionBy: (px: number) => void;

  // layers
  addLayer: () => void;
  addAdjustmentLayer: (type: AdjustmentSpec['type'], opts?: Record<string, number>) => void;
  removeLayer: (id: LayerId) => void;
  selectLayer: (id: LayerId) => void;
  setLayerProps: (id: LayerId, patch: Partial<Layer>) => void;
  moveLayer: (id: LayerId, dir: -1 | 1) => void;
  flipActiveLayer: (axis: 'h' | 'v') => void;
  rotateActiveLayer: (dir: 'cw' | 'ccw' | '180') => void;
  cropToSelection: () => void;
  resizeCanvasTo: (w: number, h: number, anchor?: ResizeCanvasOptions['anchor']) => void;
  alignActiveLayer: (mode: AlignMode) => void;
  applyPerspective: (dst: Quad) => void;
  applyMeshWarp: (grid: MeshGrid) => void;
  mergeDown: (id: LayerId) => void;
  addLayerMask: (id: LayerId) => void;
  removeLayerMask: (id: LayerId) => void;
  setMaskEditMode: (on: boolean) => void;
  addGroup: () => void;
  moveLayerToGroupAction: (layerId: LayerId, groupId: LayerId) => void;
  removeLayerFromGroupAction: (layerId: LayerId, groupId: LayerId) => void;

  // filters
  applyFilter: <T extends FilterName>(name: T, opts?: FilterOptionMap[T]) => void;
  fillWithGradient: (spec?: Partial<GradientSpec>) => void;
  fillWithNoise: (opts?: { scale?: number; seed?: number }) => void;
  fillWithCellular: (opts?: { cellSize?: number; seed?: number }) => void;
  applyKaleidoscope: (opts?: Partial<KaleidoscopeOptions>) => void;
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

  // history
  historyNotice: { pageId: string; frameId: string } | null;
  undo: () => void | HistoryDecline;
  redo: () => void | HistoryDecline;
  /** record an externally-applied edit (tools/io) for undo */
  commitEdit: (
    label: string,
    layerId: LayerId,
    before: Uint8ClampedArray,
    beforeTextData?: TextLayerData,
    beforeData?: LayerEditDataSnapshot,
  ) => void;
  bump: () => void;
}

const initialDocument = createDocument();
let loadRequest = 0;
let workspaceRevision = 0;
const inactiveTimelines = new Map<string, {
  timeline: Timeline;
  onionSkinEnabled: boolean;
  history: PageHistory;
}>();

function switchActivePage(
  set: SetAppState,
  state: AppState,
  doc: PaintDocument,
  project: PaintBook,
  preserveTimelines = false,
  loadRepairs?: ShapeSideRepair[],
): void {
  const pageState = preserveTimelines ? inactiveTimelines.get(doc.id) : undefined;
  const timeline = pageState?.timeline ?? timelineFromLayers(doc.layers);
  const pageHistory = pageState?.history ?? createPageHistory();
  set({
    doc,
    project,
    pageSession: state.pageSession + 1,
    timeline,
    onionSkinEnabled: pageState?.onionSkinEnabled ?? false,
    symmetry: defaultSymmetry(doc.width, doc.height),
    rev: state.rev + 1,
    isStroking: false,
    historyNotice: null,
    cloneSourceX: null,
    cloneSourceY: null,
    maskEditMode: false,
    penPath: null,
    ...(loadRepairs && { loadRepairs }),
  }, undefined, {
    pageHistory,
    commit: () => {
      if (preserveTimelines) {
        if (project.pages.some((page) => page.id === state.doc.id)) {
          inactiveTimelines.set(state.doc.id, {
            timeline: state.timeline, onionSkinEnabled: state.onionSkinEnabled, history,
          });
        }
        inactiveTimelines.delete(doc.id);
      } else {
        inactiveTimelines.clear();
      }
      history = pageHistory;
      clearParkedSnapshot();
      activeStroke = activeLiquifyStroke = null;
    },
  });
}

async function applyLatestLoad<T>(pending: Promise<T | null>, apply: (value: T) => void): Promise<boolean> {
  const request = ++loadRequest;
  const revision = workspaceRevision;
  const isCurrent = () => request === loadRequest && revision === workspaceRevision;
  let result: T | null;
  try {
    result = await pending;
  } catch (error) {
    if (!isCurrent()) return false;
    throw error;
  }
  if (!isCurrent() || result === null) return false;
  apply(result);
  return true;
}

// Keep the legacy document field and the active book page in sync in one
// update, including changes made through the public Zustand setter.
const WORKSPACE_REVISION_KEYS = ['rev', 'previewRev', 'isStroking', 'timeline', 'penPath'] as const;

function withLayerPatch(doc: PaintDocument, layer: Layer | undefined, patch: Partial<Layer>): PaintDocument {
  return { ...doc, layers: doc.layers.map((item) => item === layer ? { ...item, ...patch } : item) };
}

function withBookPage(project: PaintBook, previous: PaintDocument, doc: PaintDocument): PaintBook {
  return { ...project, pages: project.pages.map((page) => page === previous ? doc : page) };
}

// Frame IDs survive page round trips; an inactive page keeps its focused frame.
function maskOwner(state: AppState, doc: PaintDocument, layerId: LayerId): string {
  const timeline = doc === state.doc ? state.timeline : inactiveTimelines.get(doc.id)?.timeline;
  return JSON.stringify([state.project.id, doc.id, timeline && focusedFrameId(timeline), layerId]);
}

// Raw replacement honors the captured geometry, but keeps intentional deletion
// and genuine current-owner masks. Explicit loads restore the snapshot itself.
function committedMaskDocument(doc: PaintDocument, state?: AppState, bookId?: string): PaintDocument {
  const source = state && state.project.id === bookId && state.project.pages.find((page) => page.id === doc.id);
  if (doc === source) return doc;
  let clean = doc;
  for (const layer of doc.layers) {
    const view = layer.mask && maskViews.get(layer.mask);
    if (view) {
      const { mask: original, owner } = view;
      const deleted = state && owner.deleted;
      const current = state && source && sameDimensions(source, view)
        && maskOwner(state, source, layer.id) === owner.key && findLayer(source, layer.id);
      const mask = !deleted && sameDimensions(doc, view)
        ? current ? current.mask : original : undefined;
      clean = withLayerPatch(clean, layer, { mask });
    }
  }
  return clean;
}

function setActiveDocument(baseSet: StoreApi<AppState>['setState']): SetAppState {
  return (update, replace, stage) => baseSet((raw) => {
    const state = committedMaskState(raw);
    const patch = typeof update === 'function' ? update(state) : update;
    if (patch === state || patch === raw) return raw;

    const space = stage?.space;
    const stamped = stage?.mask;
    let mask = stamped === undefined ? activeMaskStroke : stamped;
    let next = patch;
    let project = patch.project ?? state.project;
    let doc = patch.doc;
    // Store actions can also receive rendered previews, including retired references.
    // Normalize replacements before staging the next preview, leaving preview-only updates alone.
    if (doc) doc = committedMaskDocument(doc, state, project.id);
    if (patch.project) {
      for (const page of project.pages) {
        const clean = committedMaskDocument(page, state, project.id);
        if (clean !== page) project = withBookPage(project, page, clean);
      }
    }
    if (doc || patch.project || maskSource || (mask && mask.pending)) {
      const activePage = project.pages.find((page) => page.id === project.activePageId);
      if (!activePage) throw new Error('Missing active page');
      doc ??= activePage;
      if (doc !== activePage) {
        const { id } = doc;
        if (id !== activePage.id && project.pages.some((page) => page.id === id)) {
          throw new Error('Duplicate page ID');
        }
        project = { ...withBookPage(project, activePage, doc), activePageId: id };
      }
      next = { ...patch, doc, project };
    }
    doc ??= state.doc;

    const stagedHistory = stage?.pageHistory;
    const pageHistory = stagedHistory ?? history;
    const timeline = next.timeline ?? state.timeline;
    let source: typeof maskSource;
    if (mask) {
      const layer = findLayer(doc, mask.layerId);
      if (space || (next.pageSession ?? state.pageSession) !== mask.pageSession || project.id !== state.project.id
        || !matchesFrame(doc, timeline, mask, pageHistory) || !layer || layer.mask !== mask.mask) {
        mask = false;
        next = { ...next, isStroking: false, previewRev: state.previewRev + 1 };
      } else if (mask.pending) {
        const pendingMask = mask.pending.mask;
        source = { doc, project };
        if (mask === activeMaskStroke && doc === state.doc && project === state.project) {
          next = { ...next, doc: raw.doc, project: raw.project };
        } else {
          const preview = withLayerPatch(doc, layer, { mask: pendingMask });
          next = { ...next, doc: preview, project: withBookPage(project, doc, preview) };
        }
      } else if (next.isStroking === false) {
        mask = null;
      }
    }
    if (next.timeline !== undefined || stagedHistory) next = { ...next, ...historyFlags(pageHistory, timeline) };
    // Complete the Zustand merge before changing any sidecars. The underlying
    // setter receives a full replacement, then assigns it and notifies.
    const assigned = replace ? next : Object.assign({}, raw, next);
    if (!stamped && (doc !== state.doc || project !== state.project
      || WORKSPACE_REVISION_KEYS.some((key) => next[key] !== undefined && next[key] !== state[key]))) {
      workspaceRevision += 1;
    }

    // Assignment is next. Install sidecars first so nested subscribers can use the same owner.
    if (doc.id !== state.doc.id || project.id !== state.project.id) clearParkedSnapshot();
    if (space) pageHistory.space = space;
    stage?.commit?.();
    // Canonical masks are copy-on-write. Record each new preview once, without
    // retaining its owner/history or allocating another full mask per sample.
    if (stamped?.pending) {
      const owners = stamped.pageHistory.maskOwners;
      const key = maskOwner(state, state.doc, stamped.layerId);
      const owner = owners[key] ??= { key };
      maskViews.set(stamped.pending.mask, { mask: stamped.mask, width: stamped.width, height: stamped.height, owner });
    }
    if (stamped) activeStroke = activeLiquifyStroke = null;
    activeMaskStroke = mask;
    maskSource = source;
    return assigned;
  }, true);
}

const createAppState = (set: SetAppState, get: GetAppState): AppState => ({
  doc: initialDocument,
  project: createPaintBook(initialDocument),
  pageSession: 0,
  timeline: timelineFromLayers(initialDocument.layers),
  onionSkinEnabled: false,
  viewport: { ...IDENTITY_VIEWPORT },
  tool: 'brush',
  brush: { ...DEFAULT_BRUSH },
  brushPresets: createPresetLibrary(),
  symmetry: defaultSymmetry(1280, 720),
  dynamics: defaultDynamics(),
  primary: { ...BLACK },
  secondary: { ...WHITE },
  liquifyMode: 'push',
  swatches: [],
  fillTolerance: 32,
  cloneSourceX: null,
  cloneSourceY: null,
  rev: 0,
  previewRev: 0,
  isStroking: false,
  canUndo: false,
  canRedo: false,
  historyNotice: null,
  maskEditMode: false,
  penPath: null,
  playbackMode: 'loop',
  currentLut: null,
  loadRepairs: [],

  newDocument: (w = 1280, h = 720, name = '無題') => {
    get().loadDocument(createDocument(w, h, name));
  },
  loadDocument: (doc) => {
    const state = get();
    doc = committedMaskDocument(doc);
    switchActivePage(set, state, doc, createPaintBook(doc), false, []);
  },
  loadDocumentAsync: (pending) => applyLatestLoad(pending, get().loadDocument),
  saveProjectJson: () => serializeProject(get().doc),
  loadProjectJson: (json) => {
    loadRequest += 1;
    const loadRepairs: ShapeSideRepair[] = [];
    const doc = deserializeProject(json, (repair) => loadRepairs.push(repair));
    switchActivePage(set, get(), doc, createPaintBook(doc), false, loadRepairs);
  },
  saveBookJson: () => serializePaintBook(get().project),
  loadBookJson: (json) => {
    loadRequest += 1;
    const loadRepairs: ShapeSideRepair[] = [];
    const project = deserializePaintBook(json, (repair) => loadRepairs.push(repair));
    const doc = project.pages.find((page) => page.id === project.activePageId);
    if (!doc) throw new Error('Missing active page');
    switchActivePage(set, get(), doc, project, false, loadRepairs);
  },
  loadBookJsonAsync: (pending) => applyLatestLoad(pending, get().loadBookJson),
  addPage: (options) => {
    const state = get();
    const { project } = state;
    const {
      width = state.doc.width,
      height = state.doc.height,
      name = '無題',
    } = options ?? {};
    if (!isValidPageSize(width, height)) throw new Error('Invalid page dimensions');
    const doc = createDocument(width, height, name, state.doc.dpi);
    while (project.pages.some((page) => page.id === doc.id)) doc.id = uid('doc');
    const nextProject = { ...project, pages: [...project.pages, doc], activePageId: doc.id };
    switchActivePage(set, state, doc, nextProject, true);
    return doc.id;
  },
  selectPage: (pageId) => {
    const state = get();
    const { project } = state;
    const doc = project.pages.find((page) => page.id === pageId);
    if (!doc) return false;
    if (pageId !== project.activePageId) {
      switchActivePage(set, state, doc, { ...project, activePageId: pageId }, true);
    }
    return true;
  },
  movePage: (fromIndex, toIndex) => {
    const { project } = get();
    const isIndex = (index: number) => Number.isInteger(index) && index >= 0 && index < project.pages.length;
    if (!isIndex(fromIndex) || !isIndex(toIndex) || fromIndex === toIndex) return false;
    const pages = [...project.pages];
    const [page] = pages.splice(fromIndex, 1);
    pages.splice(toIndex, 0, page);
    set({ project: { ...project, pages } });
    return true;
  },
  removePage: (pageId) => {
    const state = get();
    const { project } = state;
    if (project.pages.length <= 1) return false;
    const pageIndex = project.pages.findIndex((page) => page.id === pageId);
    if (pageIndex < 0) return false;
    const pages = project.pages.filter((page) => page.id !== pageId);
    if (pageId === project.activePageId) {
      const doc = pages[Math.min(pageIndex, pages.length - 1)];
      switchActivePage(set, state, doc, { ...project, pages, activePageId: doc.id }, true);
    } else {
      set({ project: { ...project, pages } }, undefined, { commit: () => { inactiveTimelines.delete(pageId); } });
    }
    return true;
  },
  exportSvg: () => documentToSvg(get().doc),
  captureCurrentFrame: () => {
    const { doc, timeline } = get();
    set({ timeline: snapshotCurrentTimelineFrame(timeline, doc) });
  },
  addAnimFrame: () => {
    const state = get();
    if (strokeBlocksEdits(state)) return;
    const { doc, timeline } = state;
    const savedTimeline = snapshotCurrentTimelineFrame(timeline, doc);
    const sourceFrame = savedTimeline.frames[savedTimeline.currentIndex];
    const nextFrame = cloneFrame(sourceFrame);
    const frames = [...savedTimeline.frames, nextFrame];
    setWithStrokeRecovery(set, {
      timeline: {
        ...savedTimeline,
        frames,
        currentIndex: frames.length - 1,
      },
    });
  },
  gotoAnimFrame: (index) => {
    const state = get();
    if (strokeBlocksEdits(state)) return;
    const { doc, timeline } = state;
    const savedTimeline = snapshotCurrentTimelineFrame(timeline, doc);
    const currentIndex = clampTimelineIndex(savedTimeline, index);
    const layers = cloneLayerSnapshots(savedTimeline.frames[currentIndex].layers);
    setWithStrokeRecovery(set, {
      doc: {
        ...doc,
        layers,
        activeLayerId: validActiveLayerId(layers, doc.activeLayerId),
      },
      timeline: {
        ...savedTimeline,
        currentIndex,
      },
      rev: get().rev + 1,
    });
  },
  removeAnimFrame: (index) => {
    const state = get();
    const { doc, timeline } = state;
    const removingCurrentFrame = index === timeline.currentIndex;
    if (
      (!removingCurrentFrame && strokeBlocksEdits(state)) || timeline.frames.length <= 1
      || !Number.isInteger(index) || index < 0 || index >= timeline.frames.length
    ) return;
    const removedFrameId = timeline.frames[index].id;
    const savedTimeline = removingCurrentFrame ? timeline : snapshotCurrentTimelineFrame(timeline, doc);
    const nextTimeline = removeTimelineFrame(savedTimeline, index);
    const activeFrame = nextTimeline.frames[nextTimeline.currentIndex];
    const layers = cloneLayerSnapshots(activeFrame.layers);
    const publication = prepareHistoryPublication(set, history, {
      doc: {
        ...doc,
        layers,
        activeLayerId: validActiveLayerId(layers, doc.activeLayerId),
      },
      timeline: nextTimeline,
      rev: state.rev + 1,
      historyNotice: state.historyNotice?.frameId === removedFrameId ? null : state.historyNotice,
    });
    history.retireFrame(removedFrameId, publication, activeFrame.id);
  },
  insertTweenFrames: (index, count, easing) => {
    const state = get();
    if (strokeBlocksEdits(state)) return;
    const { doc, timeline } = state;
    const savedTimeline = snapshotCurrentTimelineFrame(timeline, doc);
    const previousFrames = new Set(savedTimeline.frames);
    const inserted = buildTweenInsertion(savedTimeline, index, count, easing);
    const frames = inserted.frames.map((frame) => previousFrames.has(frame) ? frame : { ...frame, id: nextAnimFrameId() });
    setWithStrokeRecovery(set, { timeline: { ...inserted, frames } });
  },
  exportGif: () => {
    const { doc, timeline } = get();
    const savedTimeline = snapshotCurrentTimelineFrame(timeline, doc);
    const { width, height } = doc;
    // 各フレームの layers を doc の寸法で合成して RGBA 化する(flattenRGBA は
    // ImageData を使うブラウザ専用経路なのでテストでは呼ばれない)。
    const flatten = (frame: Frame): Uint8ClampedArray =>
      flattenRGBA({ ...doc, layers: frame.layers }).data;
    const frames = buildGifFrameInputs(savedTimeline.frames, flatten);
    const bytes = encodeGif({ width, height, frames, loop: 0 });
    downloadBytes(bytes, 'image/gif', `${doc.name}.gif`);
  },
  setPlaybackMode: (mode) => set({ playbackMode: mode }),
  setOnionSkin: (on) => set({ onionSkinEnabled: on }),

  setTool: (t) => set({ tool: t }),
  setBrush: (patch) => set({ brush: { ...get().brush, ...patch } }),
  importSutBrush: async (bytes, opts) => {
    const { parseSutBrush, sutToBrushSettings } = await import('../io/sut');
    const sut = await parseSutBrush(bytes);
    const settings = sutToBrushSettings(sut);

    // 任意形状 tip(PNG)を取り出してデコード。失敗しても throw せず tip 無しで続行。
    if (opts?.decodeTip) {
      try {
        const { extractPngFromBlob } = await import('../io/sut-tip');
        const png = extractPngFromBlob(bytes);
        if (png) {
          const decoded = await opts.decodeTip(png);
          if (decoded && decoded.width > 0 && decoded.height > 0) {
            settings.tip = pngRgbaToTipAlpha(decoded.data, decoded.width, decoded.height);
          }
        }
      } catch {
        // tip デコード失敗は無視(従来通りの数式 dab で動く)。
      }
    }

    // 筆圧カーブを抽出。選択ロジック(厳密 Effector 抽出 + 従来署名走査への
    // フォールバック、偽陽性/恒等カーブのガード)は selectBrushPressureCurves に
    // 集約されている(US-4003/US-4004)。
    // normalize:true で、厳密 Effector 経路は (x,y) ペアを等間隔再サンプルした
    // 正規化カーブを返す(US-4101/US-4104)。x が非一様なカーブで形状を歪めない。
    // フォールバック経路(findPressureCurves)は normalize に依らず挙動不変なので、
    // Effector を持たない従来 .sut(=実サンプルの大半)ではバイト同一を維持する。
    try {
      const { selectBrushPressureCurves } = await import('../io/sut-pressure');
      const curves = selectBrushPressureCurves(bytes, { normalize: true });
      if (curves.length >= 2) {
        settings.pressureSizeCurve = curves[0];
        settings.pressureFlowCurve = curves[1];
      } else if (curves.length === 1) {
        settings.pressureSizeCurve = curves[0];
      }
    } catch {
      // カーブ抽出失敗は無視。
    }

    set((state) => ({
      brush: { ...state.brush, ...settings },
      brushPresets: addPreset(state.brushPresets, {
        name: sut.name || 'Imported SUT Brush',
        settings,
      }),
    }));
  },
  applyBrushPreset: (id) => {
    const preset: BrushPreset | undefined = get().brushPresets.presets.find((item) => item.id === id);
    if (!preset) return;
    set({ brush: { ...get().brush, ...preset.settings } });
  },
  setSymmetry: (patch) => set({ symmetry: { ...get().symmetry, ...patch } }),
  setDynamics: (patch) => set({ dynamics: { ...get().dynamics, ...patch } }),
  setPrimary: (c) => set({ primary: c }),
  setSecondary: (c) => set({ secondary: c }),
  setLiquifyMode: (mode) => set({ liquifyMode: mode }),
  swapColors: () => set({ primary: get().secondary, secondary: get().primary }),
  addSwatchAction: () => set({ swatches: addSwatch(get().swatches, get().primary) }),
  removeSwatchAction: (index) => set({ swatches: removeSwatch(get().swatches, index) }),
  moveSwatchAction: (from, to) => set({ swatches: moveSwatch(get().swatches, from, to) }),
  selectSwatch: (index) => {
    const color = get().swatches[index];
    if (color) set({ primary: { ...color } });
  },
  generateHarmony: (scheme) => {
    const colors = harmony(get().primary, scheme);
    set({ swatches: colors.reduce((list, color) => addSwatch(list, color), get().swatches) });
  },
  activeLayerSwatches: (count) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || layer.kind !== 'raster') return [];
    return extractPalette(layer.pixels, doc.width, doc.height, count ?? 8);
  },

  setViewport: (patch) => set({ viewport: { ...get().viewport, ...patch } }),
  resetViewport: () => set({ viewport: { ...IDENTITY_VIEWPORT } }),

  beginStroke: (s) => {
    const state = get();
    const { doc, brush, tool, primary, maskEditMode, symmetry, dynamics } = state;
    const owner = frameOwner(state);
    const layer = activeLayer(doc);
    if (!owner || !layer?.pixels || layer.locked || !layer.visible || (maskEditMode && layer.kind !== 'raster')) {
      if (state.isStroking && !activeStrokeMatches(state)) setWithStrokeRecovery(set, {});
      return;
    }

    // A new gesture on the current canvas can replace a stale preview.
    if (maskEditMode) {
      return paintLayerMaskDab(get, set, s.x, s.y, true);
    }
    activeStroke = activeLiquifyStroke = null;
    if (tool === 'liquify') {
      activeLiquifyStroke = {
        owner,
        layerId: layer.id,
        before: layer.pixels.slice(),
        lastX: s.x,
        lastY: s.y,
      };
      paintLiquifyDab(get, set, s.x, s.y, 0, 0, true);
      return;
    }
    const erase = tool === 'eraser';
    const engine = new StoreStrokeEngine(
      doc.width,
      doc.height,
      brush,
      erase,
      symmetry,
      dynamics,
      primary,
      get().secondary,
    );
    engine.addSample(s);
    activeStroke = {
      owner,
      engine,
      layerId: layer.id,
      before: captureStrokeSnapshot(layer.pixels),
      pixelsAtStart: layer.pixels,
      color: primary,
      coverageExposed: false,
    };
    set({ isStroking: true, previewRev: get().previewRev + 1 }, undefined, { mask: null });
  },
  extendStroke: (s) => {
    if (activeMaskStroke === false) return 'ignored:staleGesture';
    if (!activeStrokeMatches(get())) return;
    if (activeMaskStroke) {
      if (!get().isStroking) return 'ignored:staleGesture';
      return paintLayerMaskDab(get, set, s.x, s.y, false);
    }
    if (activeLiquifyStroke) {
      const dx = s.x - activeLiquifyStroke.lastX;
      const dy = s.y - activeLiquifyStroke.lastY;
      activeLiquifyStroke.lastX = s.x;
      activeLiquifyStroke.lastY = s.y;
      get().liquifyDab(s.x, s.y, dx, dy);
      return;
    }
    if (!activeStroke) return;
    activeStroke.engine.addSample(s);
    set({ previewRev: get().previewRev + 1 });
  },
  endStroke: () => {
    const state = get();
    if (activeMaskStroke === false || !activeStrokeMatches(state)) return 'ignored:staleGesture';
    const { doc, rev } = state;
    const closeStroke = (nextRev = rev) => setWithStrokeRecovery(set, { isStroking: false, rev: nextRev });
    if (activeMaskStroke) return state.isStroking ? closeStroke() : 'ignored:staleGesture';
    if (activeLiquifyStroke) {
      const st = activeLiquifyStroke;
      const layer = findLayer(doc, st.layerId);
      if (!layer?.pixels || pixelsEqual(st.before, layer.pixels)) return closeStroke();
      return recordLayerEdit(get, set, '液状化', st.layerId, { pixels: st.before, sourceDims: st.owner }, undefined, true);
    }
    const st = activeStroke;
    if (!st) return 'ignored:staleGesture';
    const { owner, layerId } = st;
    const { pageHistory } = owner;
    const layer = findLayer(doc, layerId);
    if (layer?.pixels) {
      // A bounded commit is safe while the coverage buffer stays private.
      const before = layer.pixels === st.pixelsAtStart ? st.before : layer.pixels.slice();
      const pixels = layer.pixels.slice();
      st.engine.commit(pixels, st.color, doc.selection?.mask ?? null, !st.coverageExposed);
      const command = rasterStrokeCommand(
        get, set, owner, layerId, st.engine.isErase() ? '消しゴム' : 'ブラシ',
        before, pixels, !st.coverageExposed,
      );
      const publication = prepareHistoryPublication(set, pageHistory, {
        doc: withLayerPatch(doc, layer, { pixels }),
        isStroking: false,
        rev: rev + 1,
      });
      pageHistory.push(command, publication);
      return;
    }
    closeStroke(rev + 1);
  },
  paintActiveLayerMaskDab: (x, y) => paintLayerMaskDab(get, set, x, y),
  liquifyDab: (x, y, dx, dy) => paintLiquifyDab(get, set, x, y, dx, dy),
  pickColorAt: (x, y) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels) return;
    const ix = Math.floor(x), iy = Math.floor(y);
    if (ix < 0 || iy < 0 || ix >= doc.width || iy >= doc.height) return;
    const o = (iy * doc.width + ix) * 4;
    const p = layer.pixels;
    set({ primary: { r: p[o], g: p[o + 1], b: p[o + 2], a: 255 } });
  },
  setFillTolerance: (n) => set({ fillTolerance: Math.max(0, Math.min(255, n)) }),
  floodFillAt: (x, y) => {
    const { doc, primary, fillTolerance } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || layer.locked) return;
    const ix = Math.floor(x), iy = Math.floor(y);
    if (ix < 0 || iy < 0 || ix >= doc.width || iy >= doc.height) return;
    const pixels = layer.pixels.slice();
    if (floodFill(pixels, doc.width, doc.height, ix, iy, primary, fillTolerance, doc.selection?.mask ?? null)) {
      recordLayerEdit(get, set, '塗りつぶし', layer.id, layer, { pixels });
    }
  },
  applyGradient: (x0, y0, x1, y1) => {
    const { doc, primary, secondary } = get();
    const layer = editableRasterLayer(doc);
    if (!layer?.visible) return;

    const before = layer.pixels.slice();
    const endColor = secondary.a > 0 ? secondary : { ...primary, a: 0 };
    fillLinearGradient(layer.pixels, doc.width, doc.height, {
      x0,
      y0,
      x1,
      y1,
      stops: [
        { t: 0, color: primary },
        { t: 1, color: endColor },
      ],
      mask: doc.selection?.mask ?? null,
    });

    if (!pixelsEqual(before, layer.pixels)) {
      get().commitEdit('グラデーション', layer.id, before);
    }
  },
  addPenPoint: (x, y) => {
    const point = { x, y };
    const path = get().penPath;
    set({
      penPath: path
        ? { ...path, points: [...path.points, point] }
        : { closed: false, points: [point] },
    });
  },
  closePenPath: () => {
    const path = get().penPath;
    if (!path) return;
    set({ penPath: { ...path, closed: true } });
  },
  commitPenPath: (mode, width = 2) => {
    const { doc, penPath, primary } = get();
    if (!penPath) return;

    const layer = editableRasterLayer(doc);
    if (!layer?.visible) {
      set({ penPath: null });
      return;
    }

    const mask = mode === 'fill'
      ? rasterizeFill(penPath, doc.width, doc.height)
      : rasterizeStroke(penPath, doc.width, doc.height, width);
    const before = layer.pixels.slice();
    compositeMaskWithColor(layer.pixels, primary, mask, doc.selection?.mask ?? null);
    set({ penPath: null });

    if (!pixelsEqual(before, layer.pixels)) {
      get().commitEdit(mode === 'fill' ? 'ペン塗り' : 'ペン線', layer.id, before);
    } else {
      set({ rev: get().rev + 1 });
    }
  },
  cancelPenPath: () => set({ penPath: null }),
  effectBrushDab: (kind, x, y) => {
    const { doc, brush } = get();
    const layer = editableRasterLayer(doc);
    if (!layer?.visible) return;

    const before = layer.pixels.slice();
    const opts = {
      x,
      y,
      radius: Math.max(0.5, brush.size / 2),
      strength: Math.max(0, Math.min(1, brush.opacity * brush.flow)),
      hardness: brush.hardness,
    };

    switch (kind) {
      case 'blur':
        blurDab(layer.pixels, doc.width, doc.height, opts);
        break;
      case 'sharpen':
        sharpenDab(layer.pixels, doc.width, doc.height, opts);
        break;
      case 'dodge':
        dodgeDab(layer.pixels, doc.width, doc.height, opts);
        break;
      case 'burn':
        burnDab(layer.pixels, doc.width, doc.height, opts);
        break;
    }

    if (doc.selection) {
      for (let pi = 0; pi < doc.selection.mask.length; pi += 1) {
        const coverage = doc.selection.mask[pi] / 255;
        if (coverage >= 1) continue;
        const o = pi * 4;
        if (coverage <= 0) {
          layer.pixels[o] = before[o];
          layer.pixels[o + 1] = before[o + 1];
          layer.pixels[o + 2] = before[o + 2];
          layer.pixels[o + 3] = before[o + 3];
        } else {
          layer.pixels[o] = before[o] + (layer.pixels[o] - before[o]) * coverage;
          layer.pixels[o + 1] = before[o + 1] + (layer.pixels[o + 1] - before[o + 1]) * coverage;
          layer.pixels[o + 2] = before[o + 2] + (layer.pixels[o + 2] - before[o + 2]) * coverage;
          layer.pixels[o + 3] = before[o + 3] + (layer.pixels[o + 3] - before[o + 3]) * coverage;
        }
      }
    }

    if (!pixelsEqual(before, layer.pixels)) {
      get().commitEdit('効果ブラシ', layer.id, before);
    }
  },
  setCloneSource: (x, y) => {
    set({ cloneSourceX: x, cloneSourceY: y });
  },
  applyCloneStamp: (dstX, dstY, radius) => {
    const { doc, cloneSourceX, cloneSourceY } = get();
    if (cloneSourceX === null || cloneSourceY === null) return;

    const layer = editableRasterLayer(doc);
    if (!layer?.visible) return;

    const before = layer.pixels.slice();
    const opts: CloneStampOptions = {
      srcX: cloneSourceX,
      srcY: cloneSourceY,
      dstX,
      dstY,
      radius: radius ?? 20,
    };
    cloneStampDab(layer.pixels, doc.width, doc.height, opts);

    if (!pixelsEqual(before, layer.pixels)) {
      get().commitEdit('クローン', layer.id, before);
    }
  },
  moveActiveLayer: (dx, dy) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || layer.locked) return;
    const before = layer.pixels.slice();
    const moved = moveLayerPixels(layer.pixels, doc.width, doc.height, Math.round(dx), Math.round(dy));
    layer.pixels.set(moved);
    get().commitEdit('レイヤー移動', layer.id, before);
  },
  placeTextAt: (x, y, text) => {
    const { doc, primary } = get();
    const layer = editableRasterLayer(doc);
    if (!layer?.visible) return;
    if (text.length === 0) return;

    const before = layer.pixels.slice();
    renderText(layer.pixels, doc.width, doc.height, {
      text,
      x,
      y,
      color: primary,
      scale: 2,
      mask: doc.selection?.mask ?? null,
    });

    if (!pixelsEqual(before, layer.pixels)) {
      get().commitEdit('テキスト', layer.id, before);
    }
  },
  createTextLayerAt: (x, y, text) => {
    const state = get();
    const { doc, primary } = state;
    const owner = frameOwner(state);
    if (!owner || text.length === 0) return;
    const data = createTextLayerData({ text, x, y, color: { ...primary }, scale: 2 });
    const layer = createTextLayer(doc.width, doc.height, data, 'テキスト');
    insertLayer(get, set, 'テキストレイヤー作成', layer, owner);
  },
  updateActiveTextLayer: (patch) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || !layer.textData) return;

    const textData = updateTextLayerData(layer.textData, patch);
    const pixels = rasterizeTextLayer(textData, doc.width, doc.height);
    if (textLayerDataEquals(layer.textData, textData) && pixelsEqual(layer.pixels, pixels)) return;

    recordLayerEdit(get, set, 'テキスト編集', layer.id, layer, { textData, pixels });
  },
  setActiveTextLayout: (patch) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || !layer.textData) return;

    // 純粋部分(TextLayerData 構築)を buildTextLayoutData に分離。
    const textData = buildTextLayoutData(layer.textData, patch);
    const pixels = rasterizeTextLayer(textData, doc.width, doc.height);
    if (textLayerDataEquals(layer.textData, textData) && pixelsEqual(layer.pixels, pixels)) return;

    recordLayerEdit(get, set, 'テキストレイアウト', layer.id, layer, { textData, pixels });
  },
  addShapeLayer: (data) => {
    const state = get();
    const { doc } = state;
    const owner = frameOwner(state);
    if (!owner) return;
    const shapeData = createShapeData(data);
    if (!fitsShapeVertexBudget(shapeData, doc.height)) return;
    const layer = createShapeLayer(doc.width, doc.height, shapeData, 'シェイプ');
    insertLayer(get, set, 'シェイプレイヤー作成', layer, owner);
  },
  addVectorLayer: (data) => {
    const state = get();
    const { doc } = state;
    const owner = frameOwner(state);
    if (!owner) return;
    const vectorData = createVectorLayerData(data);
    const layer = createVectorLayer(doc.width, doc.height, vectorData, 'ベクター');
    insertLayer(get, set, 'ベクターレイヤー作成', layer, owner);
  },
  updateActiveShapeLayer: (patch) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || !layer.shapeData) return;

    const shapeData = updateShapeData(layer.shapeData, patch);
    if (!fitsShapeVertexBudget(shapeData, doc.height)) return;
    const pixels = rasterizeShape(shapeData, doc.width, doc.height);
    if (shapeOrVectorDataEquals(layer.shapeData, shapeData) && pixelsEqual(layer.pixels, pixels)) return;

    recordLayerEdit(get, set, 'シェイプ編集', layer.id, layer, { shapeData, pixels });
  },
  updateActiveVectorLayer: (patch) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || !layer.vectorData) return;

    const vectorData = updateVectorLayerData(layer.vectorData, patch);
    const pixels = rasterizeVectorLayer(vectorData, doc.width, doc.height);
    if (shapeOrVectorDataEquals(layer.vectorData, vectorData) && pixelsEqual(layer.pixels, pixels)) return;

    recordLayerEdit(get, set, 'ベクター編集', layer.id, layer, { vectorData, pixels });
  },
  outlineActiveVectorLayer: (opts) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || !layer.vectorData) return;

    const vectorData = outlineVectorData(layer.vectorData, opts);
    const pixels = rasterizeVectorLayer(vectorData, doc.width, doc.height);
    if (shapeOrVectorDataEquals(layer.vectorData, vectorData) && pixelsEqual(layer.pixels, pixels)) return;

    recordLayerEdit(get, set, 'アウトライン化', layer.id, layer, { vectorData, pixels });
  },
  transformActiveVectorLayer: (op) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || !layer.vectorData) return;

    let vectorData: VectorLayerData;
    let label: string;
    if (op.kind === 'rotate') {
      vectorData = rotateVectorData(layer.vectorData, op.angle, op.cx, op.cy);
      label = 'ベクター回転';
    } else if (op.kind === 'skew') {
      vectorData = skewVectorData(layer.vectorData, op.kx, op.ky, op.cx, op.cy);
      label = 'ベクタースキュー';
    } else {
      vectorData = mirrorVectorData(layer.vectorData, op.axis, op.pivot);
      label = 'ベクター鏡映';
    }
    const pixels = rasterizeVectorLayer(vectorData, doc.width, doc.height);
    if (shapeOrVectorDataEquals(layer.vectorData, vectorData) && pixelsEqual(layer.pixels, pixels)) return;

    recordLayerEdit(get, set, label, layer.id, layer, { vectorData, pixels });
  },
  vectorPointsAlong: (spacing, offset) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.vectorData) return [];
    const sub = layer.vectorData.subpaths.find((s) => s.stroke) ?? layer.vectorData.subpaths[0];
    if (!sub) return [];
    return pointsAlongPath(sub.path, spacing, offset);
  },

  setSelection: (sel, mode = 'replace') => {
    const { doc } = get();
    if (mode !== 'replace' && !sel) return;
    if (mode === 'replace') {
      set({ doc: { ...doc, selection: sel } });
      return;
    }
    if (!doc.selection) {
      if (mode !== 'add') return;
      set({ doc: { ...doc, selection: sel } });
      return;
    }
    const next = combineSelection(doc.selection, sel!, mode);
    set({ doc: { ...doc, selection: next } });
  },
  selectRect: (bounds, mode = 'replace') => {
    const { doc } = get();
    const mask = rectMask(doc.width, doc.height, {
      x: bounds.x,
      y: bounds.y,
      rw: bounds.w,
      rh: bounds.h,
    });
    get().setSelection({ mask, width: doc.width, height: doc.height }, mode);
  },
  selectEllipse: (bounds, mode = 'replace') => {
    const { doc } = get();
    const mask = ellipseMask(doc.width, doc.height, {
      cx: bounds.x + bounds.w / 2,
      cy: bounds.y + bounds.h / 2,
      rx: Math.abs(bounds.w) / 2,
      ry: Math.abs(bounds.h) / 2,
    });
    get().setSelection({ mask, width: doc.width, height: doc.height }, mode);
  },
  magicWandSelectAt: (x, y, tolerance, contiguous, mode = 'replace') => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels) return;

    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const mask = selectionMaskFromColor(layer.pixels, doc.width, doc.height, ix, iy, { tolerance, contiguous });
    get().setSelection({ mask, width: doc.width, height: doc.height }, mode);
  },
  selectAllArea: () => {
    const { doc } = get();
    get().setSelection(selectAll(doc.width, doc.height));
  },
  invertSelectionArea: () => {
    const { doc } = get();
    if (!doc.selection) { get().selectAllArea(); return; }
    get().setSelection(invertSelection(doc.selection));
  },
  clearSelection: () => get().setSelection(null),
  fillSelectionWithPrimary: () => {
    const { doc, primary } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || layer.locked) return;
    const before = layer.pixels.slice();
    fillRegion(layer.pixels, doc.width, doc.height, primary, doc.selection?.mask ?? null);
    get().commitEdit('選択範囲を塗りつぶし', layer.id, before);
  },
  growSelectionBy: (px) => {
    const { doc } = get();
    if (!doc.selection) return;
    get().setSelection(growSelection(doc.selection, px));
  },
  shrinkSelectionBy: (px) => {
    const { doc } = get();
    if (!doc.selection) return;
    get().setSelection(shrinkSelection(doc.selection, px));
  },
  featherSelectionBy: (px) => {
    const { doc } = get();
    if (!doc.selection) return;
    get().setSelection(featherSelection(doc.selection, px));
  },

  addLayer: () => {
    const state = get();
    const { doc } = state;
    const owner = frameOwner(state);
    if (!owner) return;
    const layer = createRasterLayer(doc.width, doc.height, 'レイヤー ' + doc.layers.length);
    insertLayer(get, set, 'レイヤー作成', layer, owner);
  },
  addAdjustmentLayer: (type, opts) => {
    const { doc } = get();
    const layer = createAdjustmentLayer(type, opts, adjustmentLayerName(type));
    const idx = doc.activeLayerId ? layerIndex(doc, doc.activeLayerId) + 1 : doc.layers.length;
    const layers = [...doc.layers];
    layers.splice(idx, 0, layer);
    set({ doc: { ...doc, layers, activeLayerId: layer.id }, rev: get().rev + 1 });
  },
  removeLayer: (id) => {
    const state = get();
    const { doc } = state;
    const owner = frameOwner(state);
    const index = layerIndex(doc, id);
    if (!owner || index < 0 || doc.layers.length <= 1) return;
    let snapshot = doc.layers[index];
    const beforeId = doc.layers[index - 1]?.id;
    const afterId = doc.layers[index + 1]?.id;
    const wasActive = doc.activeLayerId === id;
    const fallbackId = (doc.layers[doc.layers.length - 1].id === id
      ? doc.layers[doc.layers.length - 2] : doc.layers[doc.layers.length - 1]).id;

    const apply = (undo: boolean) => prepareOwnedFrame(get, set, owner, (layers, currentDoc, active) => {
      const currentIndex = uniqueOwnerIndex(layers, id);
      if (currentIndex === -2) return HISTORY_CONFLICT;
      if (undo) {
        if (currentIndex >= 0) return layerContentEquals(layers[currentIndex], snapshot) ? null : HISTORY_CONFLICT;
        const anchor = layers.findIndex((layer) => layer.id === beforeId);
        const successor = layers.findIndex((layer) => layer.id === afterId);
        const restored = [...layers];
        const insertAt = anchor >= 0 ? anchor + 1 : successor >= 0 ? successor : Math.min(index, layers.length);
        restored.splice(insertAt, 0, cloneLayerSnapshot(snapshot));
        const activeLayerId = active && wasActive && currentDoc.activeLayerId === fallbackId ? id : undefined;
        return { layers: restored, activeLayerId };
      }
      if (currentIndex < 0 || layers.length <= 1) return HISTORY_CONFLICT;
      const remaining = layers.filter((_, i) => i !== currentIndex);
      const activeLayerId = active && currentDoc.activeLayerId === id ? remaining[remaining.length - 1].id : undefined;
      return {
        layers: remaining,
        activeLayerId,
        stage: { commit: saveRemovedLayer(layers[currentIndex], (saved) => { snapshot = saved; }) },
      };
    });

    publishLayerChange(owner, 'レイヤー削除', apply);
  },
  selectLayer: (id) => set({ doc: { ...get().doc, activeLayerId: id } }),
  setLayerProps: (id, patch) => {
    // History addresses a layer by its ID for the life of its frame.
    if ('id' in patch && patch.id !== id) return;
    const state = get();
    const { doc } = state;
    const layer = findLayer(doc, id);
    // Tagged masks in a live property patch are previews, never mask writes.
    if (patch.mask && maskViews.has(patch.mask)) patch = { ...patch, mask: layer?.mask };
    const owner = frameOwner(state);
    const name = patch.name;
    if (!owner || !layer || name === undefined || name === layer.name) {
      set({ doc: withLayerPatch(doc, layer, patch), rev: state.rev + 1 });
      return;
    }

    // Renaming tracks metadata independently of the coordinate space.
    owner.space = undefined;
    const previousName = layer.name;
    const publication = replaceOwnedLayer(get, set, owner, id, (target) => ({ ...target, ...patch }));
    if (typeof publication !== 'object') return;
    const apply = (expected: string, nextName: string) => replaceOwnedLayer(
      get, set, owner, id,
      (target) => target.name === expected ? { ...target, name: nextName } : undefined,
    );
    owner.pageHistory.push({
      label: 'レイヤー名変更',
      ownerFrame: owner.frameId,
      undo: () => apply(name, previousName),
      redo: () => apply(previousName, name),
    }, publication);
  },
  moveLayer: (id, dir) => {
    const { doc } = get();
    const i = layerIndex(doc, id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= doc.layers.length) return;
    const layers = [...doc.layers];
    [layers[i], layers[j]] = [layers[j], layers[i]];
    set({ doc: { ...doc, layers }, rev: get().rev + 1 });
  },
  flipActiveLayer: (axis) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    const next = axis === 'h'
      ? flipHorizontal(layer.pixels, doc.width, doc.height)
      : flipVertical(layer.pixels, doc.width, doc.height);
    layer.pixels.set(next);
    get().commitEdit(axis === 'h' ? '左右反転' : '上下反転', layer.id, before);
  },
  rotateActiveLayer: (dir) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    const next = dir === '180'
      ? rotate180(layer.pixels, doc.width, doc.height).pixels
      : fitRotatedPixels(
        dir === 'cw'
          ? rotate90CW(layer.pixels, doc.width, doc.height)
          : rotate90CCW(layer.pixels, doc.width, doc.height),
        doc.width,
        doc.height,
      );
    layer.pixels.set(next);
    get().commitEdit(dir === 'cw' ? '時計回りに回転' : dir === 'ccw' ? '反時計回りに回転' : '180度回転', layer.id, before);
  },
  cropToSelection: () => {
    const { doc } = get();
    if (!doc.selection) return;

    const bounds = selectionBounds(doc.selection);
    if (!bounds || !isValidPageSize(bounds.w, bounds.h)) return;

    changeDocumentDimensions(get, set, '選択範囲でクロップ', bounds.w, bounds.h, -bounds.x, -bounds.y);
  },
  resizeCanvasTo: (w, h, anchor) => {
    const { doc } = get();
    const width = Math.trunc(w);
    const height = Math.trunc(h);
    if (!isValidPageSize(width, height) || (width === doc.width && height === doc.height)) return;

    const x = anchor === 'center' ? Math.floor((width - doc.width) / 2) : 0;
    const y = anchor === 'center' ? Math.floor((height - doc.height) / 2) : 0;
    changeDocumentDimensions(get, set, 'キャンバスサイズ変更', width, height, x, y);
  },
  alignActiveLayer: (mode) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const bounds = opaqueBounds(layer.pixels, doc.width, doc.height);
    if (!bounds) return;

    const offset = alignOffset(bounds, { w: doc.width, h: doc.height }, mode);
    if (offset.dx === 0 && offset.dy === 0) return;

    const before = layer.pixels.slice();
    layer.pixels.set(translatePixels(layer.pixels, doc.width, doc.height, offset.dx, offset.dy));
    get().commitEdit('レイヤー整列', layer.id, before);
  },
  applyPerspective: (dst) => warpActiveRaster(get, set, 'パース変形', perspectiveWarp, dst),
  applyMeshWarp: (grid) => warpActiveRaster(get, set, 'メッシュワープ', meshWarp, grid),
  mergeDown: (id) => {
    const { doc } = get();
    const i = layerIndex(doc, id);
    if (i <= 0) return;
    const top = doc.layers[i];
    const bottom = doc.layers[i - 1];
    if (!top.pixels || !bottom.pixels) return;
    blendBuffer(bottom.pixels, top.pixels, top.opacity, top.blendMode, top.mask);
    const layers = doc.layers.filter((l) => l.id !== id);
    set({ doc: { ...doc, layers, activeLayerId: bottom.id }, rev: get().rev + 1 });
  },
  addLayerMask: (id) => {
    const { doc } = get();
    const layer = findLayer(doc, id);
    if (!layer) return;
    const mask = createLayerMask(doc.width, doc.height, 255);
    if (pixelsEqual(layer.mask, mask)) return;
    set({ doc: withLayerPatch(doc, layer, { mask }), rev: get().rev + 1 });
  },
  removeLayerMask: (id) => {
    const state = get();
    const { doc } = state;
    const layer = findLayer(doc, id);
    const mask = layer?.mask;
    if (!mask) return;
    set({ doc: withLayerPatch(doc, layer, { mask: undefined }), rev: state.rev + 1 }, undefined, {
      commit: () => {
        const owners = history.maskOwners;
        const owner = owners[maskOwner(state, doc, id)];
        if (owner) {
          owner.deleted = true;
          delete owners[owner.key];
        }
      },
    });
  },
  setMaskEditMode: (on) => set({ maskEditMode: on }),
  addGroup: () => {
    const { doc } = get();
    const activeId = doc.activeLayerId;
    const group = createGroupLayer(`グループ ${doc.layers.filter((l) => l.kind === 'group').length + 1}`, activeId ? [activeId] : []);
    const insertAt = activeId ? layerIndex(doc, activeId) + 1 : doc.layers.length;
    const layers = [...doc.layers];
    layers.splice(insertAt, 0, group);
    set({ doc: { ...doc, layers, activeLayerId: group.id }, rev: get().rev + 1 });
  },
  moveLayerToGroupAction: (layerId, groupId) => {
    const { doc } = get();
    const groups = new Map(doc.layers
      .filter((layer) => layer.kind === 'group')
      .map((layer) => [layer.id, layer.children ?? []]));
    const descendants = new Set([layerId]);
    for (const id of descendants) {
      if (id === groupId) return;
      for (const childId of groups.get(id) ?? []) descendants.add(childId);
    }
    set({ doc: addToGroup(doc, layerId, groupId), rev: get().rev + 1 });
  },
  removeLayerFromGroupAction: (layerId, groupId) => {
    const { doc } = get();
    set({ doc: removeFromGroup(doc, layerId, groupId), rev: get().rev + 1 });
  },
  applyLayerEffect: (kind, opts) => {
    const { doc, primary } = get();
    const layer = editableRasterLayer(doc);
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

    if (!pixelsEqual(before, next)) {
      const layerId = layer.id;
      set({ doc: withLayerPatch(doc, layer, { pixels: next }) });
      get().commitEdit('レイヤー効果', layerId, before);
    }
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
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    applyLutToBuffer(layer.pixels, doc.width, doc.height, currentLut);

    if (!pixelsEqual(before, layer.pixels)) {
      get().commitEdit('LUT適用', layer.id, before);
    }
  },
  exportCubeLut: (title) => {
    const { currentLut } = get();
    if (!currentLut) return;
    const text = lutToCubeText(currentLut, title);
    downloadText(text, 'text/plain', `${title ?? 'hit-paint'}.cube`);
  },

  fillWithGradient: (spec) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    const defaultSpec: GradientSpec = {
      kind: 'linear',
      x0: 0,
      y0: 0,
      x1: doc.width,
      y1: 0,
      stops: [
        { offset: 0, color: { r: 0, g: 0, b: 0, a: 255 } },
        { offset: 1, color: { r: 255, g: 255, b: 255, a: 255 } },
      ],
    };
    const mergedSpec: GradientSpec = {
      ...defaultSpec,
      ...spec,
      stops: spec?.stops ?? defaultSpec.stops,
    };

    layer.pixels.set(generateGradient(doc.width, doc.height, mergedSpec));

    if (!pixelsEqual(before, layer.pixels)) {
      get().commitEdit('グラデーション', layer.id, before);
    }
  },
  fillWithNoise: (opts) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    const next = noiseToGrayscale(generateNoiseField({
      width: doc.width,
      height: doc.height,
      scale: opts?.scale ?? 24,
      seed: opts?.seed ?? 1,
    }), doc.width, doc.height);
    layer.pixels.set(next);

    if (!pixelsEqual(before, layer.pixels)) {
      get().commitEdit('ノイズ生成', layer.id, before);
    }
  },
  fillWithCellular: (opts) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    const next = worleyToGrayscale(worleyField({
      width: doc.width,
      height: doc.height,
      cellSize: opts?.cellSize ?? 32,
      seed: opts?.seed ?? 1,
    }), doc.width, doc.height);
    layer.pixels.set(next);

    if (!pixelsEqual(before, layer.pixels)) {
      get().commitEdit('セルラーノイズ生成', layer.id, before);
    }
  },
  applyKaleidoscope: (opts) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    const next = kaleidoscope(layer.pixels, doc.width, doc.height, { segments: 6, ...opts });
    layer.pixels.set(next);
    get().commitEdit('万華鏡', layer.id, before);
  },

  undo: () => {
    const state = get();
    const frameId = focusedFrameId(state.timeline);
    if (!strokeBlocksEdits(state) && frameId !== undefined) {
      const result = history.undo(frameId);
      if (typeof result === 'string') return result;
    }
  },
  redo: () => {
    if (!strokeBlocksEdits(get())) {
      const result = history.redo();
      if (typeof result === 'string') return result;
    }
  },
  commitEdit: (label, layerId, before, beforeTextData, beforeData) => {
    recordLayerEdit(get, set, label, layerId, { ...beforeData, pixels: before, textData: beforeTextData });
  },
  bump: () => set({ rev: get().rev + 1 }),
});

export const useStore = create<AppState>((baseSet, get, api) => {
  const set = setActiveDocument(baseSet);
  api.setState = set;
  return createAppState(set, () => committedMaskState(get()));
});
