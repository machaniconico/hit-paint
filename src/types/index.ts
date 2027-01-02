/**
 * HIT Paint — shared type contracts.
 *
 * Every module (core, engine, tools, io, ui) imports from here. Keep this file
 * dependency-free so it can be the single source of truth for the data model.
 */

// ---------------------------------------------------------------------------
// Color
// ---------------------------------------------------------------------------

import type { RGBA } from './rgba';
export type { RGBA } from './rgba';

/** Hue 0-360, saturation/value 0-1. */
export interface HSV {
  h: number;
  s: number;
  v: number;
}

// ---------------------------------------------------------------------------
// Geometry / text / brush port types (canonical; domain modules re-export)
// ---------------------------------------------------------------------------

export interface PathPoint {
  x: number;
  y: number;
  outX?: number;
  outY?: number;
  inX?: number;
  inY?: number;
  /** Optional per-control-point pen pressure (0..1) for CSP-style pressure vector strokes. */
  pressure?: number;
  /** Optional per-control-point opacity multiplier (0..1). */
  opacity?: number;
}

export interface VectorPath {
  points: PathPoint[];
  closed: boolean;
}

export type TextAlign = 'left' | 'center' | 'right' | 'justify';

export type TextPathInput = VectorPath | PathPoint[];

export type BoutenStyle =
  | 'none' | 'sesame' | 'dot' | 'circle' | 'filled-circle' | 'triangle' | 'double-circle';

export interface JapaneseTypesetOptions {
  enabled?: boolean;
  ruby?: boolean;
  rubyScale?: number;
  rubyOffsetPx?: number;
  autoTatechuyoko?: boolean;
  kinsoku?: boolean;
  boutenStyle?: BoutenStyle;
  maxColumnHeightPx?: number;
}

export interface TextLayerData {
  japaneseTypeset?: JapaneseTypesetOptions;
  text: string;
  x: number;
  y: number;
  color: RGBA;
  /** Typography metadata for editable text exchanged with PSD. */
  fontFamily?: string;
  fontSize?: number;
  lineHeight?: number;
  bold?: boolean;
  italic?: boolean;
  scale?: number;
  letterSpacing?: number;
  align?: TextAlign;
  maxWidth?: number;
  vertical?: boolean;
  pathPoints?: TextPathInput;
}

export type ShapeKind = 'rect' | 'rounded-rect' | 'ellipse' | 'polygon' | 'star' | 'line';

export interface ShapeStyle {
  fill?: RGBA | null;
  stroke?: { color: RGBA; width: number } | null;
}

export interface ShapeData {
  shape: ShapeKind;
  x: number;
  y: number;
  width: number;
  height: number;
  cornerRadius?: number;
  sides?: number;
  innerRatio?: number;
  style: ShapeStyle;
}

export type VectorLineCap = 'butt' | 'round' | 'square';
export type VectorLineJoin = 'miter' | 'round' | 'bevel';
export type VectorBrushTip = 'round' | 'flat' | 'calligraphy' | 'chalk' | 'ink';

export interface VectorStroke {
  lineCap?: VectorLineCap;
  lineJoin?: VectorLineJoin;
  brushTip?: VectorBrushTip;
  color: RGBA;
  width: number;
  dash?: number[];
  dashArray?: number[];
  dashOffset?: number;
}

export interface VectorSubpath {
  path: VectorPath;
  fill?: RGBA | null;
  stroke?: VectorStroke | null;
}

export interface VectorLayerData {
  subpaths: VectorSubpath[];
}

export interface TipAlpha {
  width: number;
  height: number;
  data: Float32Array;
}

export interface PressureCurve {
  points: number[];
}

export interface ColorDynamicsConfig {
  hueJitter: number;
  satJitter: number;
  valueJitter: number;
  fgBgJitter: number;
}

export type DualBlendMode = 'multiply' | 'subtract' | 'min' | 'screen';

export interface NativeGlyphBitmap {
  /** 論理セル幅(呼び出し側が要求した targetWidth。スクラッチ解像度とは独立)。 */
  width: number;
  /** 論理セル高さ(呼び出し側が要求した targetHeight)。 */
  height: number;
  /**
   * 論理セル座標 (0 <= x < width, 0 <= y < height) のカバレッジ(0..255)を返す。
   * 通常サイズではスクラッチ=論理セルの等倍参照、上限超過時はスクラッチへの
   * 最近傍サンプリングになる。
   */
  sampleAlpha(x: number, y: number): number;
}

/** The common fields of a binary download, including native Blob objects. */
export interface BlobPayload {
  readonly type: string;
  readonly size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface PickedFile {
  buffer: ArrayBuffer;
  name: string;
}

/** DOM-free RGBA frame returned by headless compositors. */
export interface PixelFrame {
  readonly data: Uint8ClampedArray<ArrayBuffer>;
  readonly width: number;
  readonly height: number;
  readonly colorSpace: 'srgb' | 'display-p3';
}

// ---------------------------------------------------------------------------
// Blend modes (names align with PSD / CLIP conventions)
// ---------------------------------------------------------------------------

/** Blend modes supported by the current CPU compositor and exposed by the UI. */
export type ActiveBlendMode =
  | 'normal'
  | 'multiply'
  | 'screen'
  | 'overlay'
  | 'darken'
  | 'lighten'
  | 'color-dodge'
  | 'color-burn'
  | 'hard-light'
  | 'soft-light'
  | 'difference'
  | 'exclusion'
  | 'add'
  | 'subtract';

/**
 * Full blueprint blend-mode vocabulary (28 per-layer modes plus the group-only
 * pass-through). Only ActiveBlendMode entries are rendered until Phase 2.
 */
export type BlendMode =
  | ActiveBlendMode
  | 'linear-burn'
  | 'darker-color'
  | 'glow-dodge'
  | 'add-glow'
  | 'lighter-color'
  | 'vivid-light'
  | 'linear-light'
  | 'pin-light'
  | 'hard-mix'
  | 'divide'
  | 'hue'
  | 'saturation'
  | 'color'
  | 'luminosity'
  | 'pass-through';

export const BLEND_MODES: BlendMode[] = [
  'normal', 'darken', 'multiply', 'color-burn', 'linear-burn', 'darker-color',
  'lighten', 'screen', 'color-dodge', 'glow-dodge', 'add', 'add-glow', 'lighter-color',
  'overlay', 'soft-light', 'hard-light', 'vivid-light', 'linear-light', 'pin-light', 'hard-mix',
  'difference', 'exclusion', 'subtract', 'divide',
  'hue', 'saturation', 'color', 'luminosity',
  'pass-through',
];

export type LayerRole =
  | 'standard'
  | 'panel-folder'
  | 'balloon'
  | 'screentone'
  | 'scene3d'
  | 'cel-folder'
  | 'camera-folder';

// ---------------------------------------------------------------------------
// Layers & Document
// ---------------------------------------------------------------------------

export type LayerId = string;

export type LayerKind = 'raster' | 'group' | 'adjustment';

/**
 * Non-destructive filter settings for an adjustment layer.
 * The filter is applied to the already-composited backdrop below the layer;
 * opts stores filter-specific numeric controls such as brightness/contrast,
 * hue/saturation, or levels input/output/gamma values.
 */
export interface GradientMapStop {
  pos: number;
  r: number;
  g: number;
  b: number;
}

export interface AdjustmentSpec {
  type:
    | 'brightness-contrast'
    | 'invert'
    | 'grayscale'
    | 'hue-saturation'
    | 'levels'
    | 'tone-curve'
    | 'gradient-map';
  opts?: Record<string, number>;
  /** Control points [in 0..255, out 0..255] for 'tone-curve'. */
  curvePoints?: Array<[number, number]>;
  /** Color stops for 'gradient-map'. */
  gradientStops?: GradientMapStop[];
}

export type BalloonBodyShape = 'ellipse' | 'rounded-rect' | 'cloud' | 'flash';
export type BalloonTailStyle = 'straight' | 'curved' | 'thought';

export interface BalloonTail {
  readonly style: BalloonTailStyle;
  readonly baseAngleRad: number;
  readonly baseWidthPx: number;
  readonly tipX: number;
  readonly tipY: number;
  readonly curveOffset?: number;
}

export interface BalloonSpec {
  readonly id: string;
  readonly shape: BalloonBodyShape;
  readonly cx: number;
  readonly cy: number;
  readonly rx: number;
  readonly ry: number;
  readonly tails: readonly BalloonTail[];
  readonly fillColor: RGBA;
  readonly strokeColor: RGBA;
  readonly strokeWidth: number;
  readonly text: string;
  readonly vertical: boolean;
}

/**
 * A raster layer holds a full-document-sized RGBA pixel buffer.
 * (We keep layers document-sized for simplicity of compositing; offset is
 * reserved for future tiled storage.)
 */
export interface Layer {
  id: LayerId;
  name: string;
  kind: LayerKind;
  visible: boolean;
  /** 0..1 */
  opacity: number;
  blendMode: BlendMode;
  locked: boolean;
  /** Clip to the layer directly below (CLIP/PSD "clipping mask"). */
  clipping: boolean;
  /** RGBA pixels, length = width*height*4. Undefined for groups and adjustment layers. */
  pixels?: Uint8ClampedArray;
  /** これを持つ raster レイヤーは textData から pixels を再生成できる再編集テキストレイヤー。 */
  textData?: TextLayerData;
  /** Smart Object / placed layer metadata preserved through PSD round-trips. */
  smartObjectData?: {
    readonly id: string;
    readonly type: 'unknown' | 'vector' | 'raster' | 'image stack';
    readonly width?: number;
    readonly height?: number;
    readonly transform?: readonly number[];
    readonly placedId?: string;
    readonly fileName?: string;
    readonly fileType?: string;
    readonly fileData?: Uint8Array;
  };
  /** Live Manga EX geometry and typeface for the balloon layer. */
  balloonData?: BalloonSpec & { readonly fontFamily: string };
  /** これを持つ raster レイヤーは vectorData から pixels を再生成できる再編集ベクターレイヤー。 */
  vectorData?: VectorLayerData;
  /** これを持つ raster レイヤーは shapeData から pixels を再生成できる再編集シェイプレイヤー。 */
  shapeData?: ShapeData;
  /** Non-destructive filter applied by kind==='adjustment'. */
  adjustment?: AdjustmentSpec;
  /** 8-bit visibility mask, length = width*height (0 = hide, 255 = show). */
  mask?: Uint8ClampedArray;
  /** Optional EX semantic role (maintains backward compatibility with 3 LayerKind values). */
  role?: LayerRole;
  /** Reference layer flag for cross-layer smart fill (CLIP STUDIO PAINT 参照レイヤー). */
  isReference?: boolean;
  /** Non-destructive expression color mode (カラー / グレー / モノクロ). */
  expressionColor?: 'color' | 'gray' | 'monochrome';
  /** Non-destructive border effect (境界効果・フチ取り). */
  borderEffect?: {
    enabled: boolean;
    width: number;
    color: RGBA;
  };
  /** child layer ids, for kind==='group' */
  children?: LayerId[];
  /** Optional 3D mannequin metadata preserved through CLIP round-trip. */
  mannequinData?: unknown;
}

export interface Selection {
  /** 8-bit coverage mask, length = width*height (0 = unselected, 255 = full). */
  mask: Uint8ClampedArray;
  width: number;
  height: number;
}

export type MarqueeStyle = 'normal' | 'fixed-ratio' | 'fixed-size';

export interface SelectionToolOptions {
  mode: 'replace' | 'add' | 'subtract' | 'intersect';
  feather: number;
  antiAlias: boolean;
  marqueeStyle: MarqueeStyle;
  fixedWidth: number;
  fixedHeight: number;
  ratioWidth: number;
  ratioHeight: number;
  wandTolerance: number;
  wandContiguous: boolean;
  wandSampleAllLayers: boolean;
  quickSize: number;
  magneticWidth: number;
  magneticContrast: number;
  magneticInterval: number;
  wandSampleSize: 1 | 3 | 5;
}

export interface SavedSelection extends Selection {
  id: string;
  name: string;
}

export type * from './soft-proof';

export interface PaintDocument {
  softProofSettings?: import('./soft-proof').SoftProofSettings;
  id: string;
  name: string;
  width: number;
  height: number;
  /** dots per inch, for print sizing & format round-trip */
  dpi: number;
  /** flat ordered list; render order is bottom (index 0) to top */
  layers: Layer[];
  activeLayerId: LayerId | null;
  selection: Selection | null;
  savedSelections?: SavedSelection[];
  /** Optional ICC/color profile name preserved through CLIP interop. */
  colorProfile?: string;
  /** Optional document-level 3D mannequin metadata preserved through CLIP interop. */
  mannequinData?: unknown;
}

export interface PaintBook {
  version: 2;
  id: string;
  name: string;
  pages: PaintDocument[];
  activePageId: string;
}

// ---------------------------------------------------------------------------
// Animation timeline
// ---------------------------------------------------------------------------

export interface Frame {
  id: string;
  layers: Layer[];
  durationMs: number;
}

export interface Timeline {
  frames: Frame[];
  currentIndex: number;
  fps: number;
}

// ---------------------------------------------------------------------------
// Brush engine
// ---------------------------------------------------------------------------

export type BrushShape = 'round' | 'soft' | 'pixel';

export interface RibbonTexture {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray; // row-major, straight RGBA
}

export interface RibbonBrushSettings {
  readonly texture: RibbonTexture;
  readonly colorMode?: 'rgba' | 'alpha';
  readonly repeatPx?: number; // document px per repeat
}

export type PaperTextureMode = 'multiply' | 'height-compare';

export interface PaperTextureSettings {
  readonly width: number;
  readonly height: number;
  readonly data: Float32Array; // row-major grain height in [0, 1]
  readonly mode: PaperTextureMode;
  readonly scale?: number; // document px per texel
  readonly strength?: number;
  readonly invert?: boolean;
}

export type MultiTipMode = 'random' | 'cycle' | 'pressure';

export interface MultiTipSettings {
  readonly tips: readonly TipAlpha[];
  readonly mode: MultiTipMode;
  readonly seed?: number; // random selection only
}

export interface BrushSettings {
  ribbon?: RibbonBrushSettings | null;
  paperTexture?: PaperTextureSettings | null;
  multiTip?: MultiTipSettings | null;
  shape: BrushShape;
  /** diameter in px at full pressure */
  size: number;
  /** 0..1 */
  opacity: number;
  /** 0..1, per-stamp flow */
  flow: number;
  /** 0..1, edge softness (0 = hard, 1 = very soft) */
  hardness: number;
  /** distance between stamps as a fraction of size, e.g. 0.1 */
  spacing: number;
  /** map pen pressure to size */
  pressureSize: boolean;
  /** map pen pressure to opacity */
  pressureOpacity: boolean;
  /**
   * .sut 配布ブラシ由来の任意形状 tip(US-3804)。truthy のとき数式 dab の代わりに
   * この tip 形状をスタンプする。undefined/null なら従来通り。
   */
  tip?: TipAlpha | null;
  /** 筆圧→サイズ倍率カーブ(.sut)。なければ素通り。 */
  pressureSizeCurve?: PressureCurve | null;
  /** 筆圧→flow 倍率カーブ(.sut)。なければ素通り。 */
  pressureFlowCurve?: PressureCurve | null;
  /** 筆圧応答カーブ(UI エディタ用)。未指定はリニア。 */
  pressureCurve?: PressureCurve | null;
  /** tip の基準回転(ラジアン)。 */
  tipAngle?: number;
  /** tip をストローク進行方向へ追従回転させる。 */
  tipFollowStroke?: boolean;
  /** tip 回転の角度ジッタ(ラジアン振幅)。 */
  tipAngleJitter?: number;
  /** tip 散布半径(px)。 */
  tipScatter?: number;
  /** 1打点あたりの散布スタンプ数。 */
  tipScatterDensity?: number;
  /**
   * カラーダイナミクス(US-4401/4404)。設定があるときのみ 1 打点ごとに前景色を
   * HSV 空間で決定論ジッタ + 前景/背景ブレンドする。undefined なら従来どおり
   * 単色コミット(バイト同一)。
   */
  colorDynamics?: ColorDynamicsConfig | null;
  /** Pick up pigment from the raster layer while making a stroke. */
  waterColor?: boolean;
  waterColorMixMode?: 'linear' | 'subtractive';
  watercolorEdge?: { rangePx: number; darkness: number; opacityBoost: number } | null;
  /** CSP SUT pigment pickup amount (0..100). Undefined keeps the legacy formula. */
  waterColorAmount?: number;
  /** CSP SUT pigment density / carry weight (0..100). Undefined keeps the legacy formula. */
  waterColorDensity?: number;
  /** CSP SUT pigment stretch / carry retention (0..100). Undefined keeps the legacy formula. */
  waterColorStretch?: number;
  /**
   * デュアルブラシ(US-4402/4404)。tip ブラシのαバッファを二次テクスチャで変調する。
   * undefined なら無変調(従来どおり)。secondary は行優先 0..1 の Float32Array。
   */
  dualBrush?: {
    secondary: Float32Array;
    secondaryWidth: number;
    secondaryHeight: number;
    mode: DualBlendMode;
    strength: number;
  } | null;
  /**
   * エアブラシ滞留ビルドアップ(US-4403/4404)。flow>0 のとき同一打点が重なるほど
   * 指定 ceiling へ向けて指数飽和で濃くなる。undefined なら従来どおり max 合成。
   */
  airbrushFlow?: number;
  /** エアブラシ蓄積の上限α(0..1)。airbrushFlow>0 のときのみ使用。 */
  airbrushCeiling?: number;
  /**
   * ストローク補正の強さ(0..100)。0/未指定は補正なしで従来経路とバイト同一。
   * 値が大きいほど軌跡が滑らかになり、追従に遅延が生じる。
   */
  stabilizer?: number;
  /** Round stroke corners with quadratic Bézier curves at commit (0–100). */
  postCorrection?: number;
  /**
   * ストロークの入り/抜きテーパー長(document px)。.sut 由来のステージング。
   * undefined なら従来どおりテーパー無し。各長さは 0 で「その側は無効」。
   */
  taper?: {
    /** 入りテーパー長(document px) */
    inLength: number;
    /** 抜きテーパー長(document px) */
    outLength: number;
  };
}

export const DEFAULT_BRUSH: BrushSettings = {
  shape: 'soft',
  size: 24,
  opacity: 1,
  flow: 1,
  hardness: 0.8,
  spacing: 0.08,
  pressureSize: true,
  pressureOpacity: true,
};

/**
 * Pointer device type.  The literal suggestions mirror the usual native
 * `PointerEvent.pointerType` values while remaining compatible with any
 * future/native string produced by the platform.
 */
export type PointerType = 'mouse' | 'pen' | 'touch' | (string & {});

/** A single sampled pointer event along a stroke. */
export interface PointerSample {
  /** document-space coordinates (px) */
  x: number;
  y: number;
  /** 0..1 */
  pressure: number;
  /** degrees, optional pen tilt */
  tiltX?: number;
  tiltY?: number;
  /** radians, pen altitude angle (0 = horizontal, PI/2 = perpendicular) */
  altitude?: number;
  /** radians, pen azimuth angle */
  azimuth?: number;
  /** degrees, pen twist */
  twist?: number;
  /** pointer device type; native `PointerEvent.pointerType` is compatible */
  pointerType?: PointerType;
  /** ms timestamp (monotonic) */
  t: number;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export type ToolId =
  | 'brush'
  | 'eraser'
  | 'fill'
  | 'gradient'
  | 'pen'
  | 'text'
  | 'shape'
  | 'eyedropper'
  | 'liquify'
  | 'select-rect'
  | 'select-ellipse'
  | 'select-lasso'
  | 'select-polygon' | 'select-magnetic' | 'quick-select' | 'select-row' | 'select-col'
  | 'magic-wand'
  | 'move'
  | 'transform'
  | 'pan';

// ---------------------------------------------------------------------------
// IO
// ---------------------------------------------------------------------------

export type ImportFidelity = 'exact' | 'preview-only' | 'partial';

export interface ImportResult {
  doc: PaintDocument;
  /** non-fatal warnings surfaced to the user (e.g. unsupported features) */
  warnings: string[];
  /** Fidelity of an imported container when the importer can classify it. */
  fidelity?: ImportFidelity;
}

export interface ExportOptions {
  /** flatten all layers into one before export */
  flatten?: boolean;
}

/** Canvas viewport transform (screen <-> document mapping). */
export interface Viewport {
  /** pan offset in screen px */
  panX: number;
  panY: number;
  /** zoom factor, 1 = 100% */
  zoom: number;
  /** rotation in radians */
  rotation: number;
}

export const IDENTITY_VIEWPORT: Viewport = { panX: 0, panY: 0, zoom: 1, rotation: 0 };
