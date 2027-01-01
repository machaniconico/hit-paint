import { isValidStrokeCoord } from '../domain/stroke-coord';
import type {
  BrushSettings, ColorDynamicsConfig, DualBlendMode, PointerSample, RGBA, TipAlpha,
} from '../types';
import type { SymmetryConfig } from './symmetry';
import { mirrorPoints, mirrorPointsWithMeta } from './symmetry';
import { applyDynamics, type DynamicsConfig } from './brush-dynamics';
import { samplePressureCurve } from '../domain/pressure-curve';
import { BLACK } from '../color/color';
import { clamp01 } from '../core/pixel-utils';
import { applyColorDynamics } from './brush-color-dynamics';
import { applyDualBrush } from './dual-brush';
import { buildupAlpha } from './airbrush';
import { stampScatteredTip } from './tip-scatter';
import { tipStampAngle } from './stroke-stamp';
import { normalizeMultiTip, normalizePaperTexture, normalizeRibbon, type Ribbon } from './normalize-brush-textures';
import { preparePaperTexture, type ContributionMapper } from './paper-texture';
import { prepareTips, selectTipIndex, type Multi } from './multi-tip';
import { RibbonStroke } from './ribbon-stroke';
import { normalizeWatercolor } from './watercolor';
import { mixPigmentRgb, pigmentWeight } from './pigment-mix';
import type { StrokePatch } from '../types/watercolor';
import { Contributions, WatercolorTiles, type Deposit } from './watercolor-tiles';
import { TiledCoverageBuffer } from './tiled-coverage';
import { createStrokeStabilizer, type StrokeStabilizer } from '../domain/stroke-stabilizer';
import { correctStrokeSamples, normalizePostCorrection, MAX_POST_CORRECTION_SAMPLES } from '../domain/stroke-post-correction';

export { correctStrokeSamples };

const WET_COVERAGE = { planes: 5, tiledColorPlanes: true } as const;
const POST_REPLAY_COVERAGE = { planes: 5, tiled: true } as const;
const NONE_SYMMETRY: SymmetryConfig = Object.freeze({ mode: 'none', centerX: 0, centerY: 0 });

function dabFalloff(d: number, hardness: number, pixel: boolean): number {
  if (d >= 1) return 0;
  if (pixel) return 1;
  const inner = hardness;
  if (d <= inner) return 1;
  const t = (d - inner) / (1 - inner);
  return 1 - (t * t * (3 - 2 * t));
}

const wetScale = (value = 100) => Number.isFinite(value) ? clamp01(value / 100) : 1;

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
  mode: DualBlendMode;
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

export type StrokePreview = Pick<StoreStrokeEngine, 'width' | 'height' | 'getBounds' | 'isErase' | 'commit'>
  & {
    coverage: ArrayLike<number>;
    previewPatch?: (target: Uint8ClampedArray, color: RGBA, selection?: Uint8ClampedArray | null) => StrokePatch;
    eachReplacement?: (target: Uint8ClampedArray, color: RGBA, selection: Uint8ClampedArray | undefined,
      emit: (patch: StrokePatch) => void) => void;
    gpuTiles?: WatercolorTiles['gpuTiles'];
    forEachCoverageBlock?: TiledCoverageBuffer['forEachCoverageBlock'];
    tintWetPreview?: (
      data: Uint8ClampedArray, stride: number, docWidth: number,
      rect: { x: number; y: number; w: number; h: number },
    ) => void;
  };

interface TaperBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

type DepositColor = Deposit;

interface WetPigment extends DepositColor {
  mass: number;
}

interface TaperDab {
  x: number;
  y: number;
  pressure: number;
  distance: number;
  direction: number | null;
  twist: number;
  /** Live stamp support (clipped inclusive). Null when the live dab had no scan. */
  bounds: TaperBounds | null;
  wetColors?: DepositColor[];
}

// Taper candidates are private and coverage only grows while stamping.
class TaperCoverageBuffer extends TiledCoverageBuffer {
  contributions?: Contributions;
  hasInk = false;

  constructor(width: number, height: number, private readonly opacity: number, planes: 5 | typeof WET_COVERAGE | typeof POST_REPLAY_COVERAGE) {
    super(width, height, planes);
  }

  override set(index: number, value: number, plane = 0): void {
    super.set(index, value, plane);
    if (!this.hasInk && plane === 0 && Math.fround(value) * this.opacity * 255 > 0.5) {
      this.hasInk = true;
    }
  }
}

type ReadPreviewSize = () => { width: number; height: number };

export type StrokeEngineArgs = [
  width: number,
  height: number,
  brush: BrushSettings,
  erase: boolean,
  symmetry: SymmetryConfig,
  dynamics: DynamicsConfig,
  baseColor?: RGBA,
  bg?: RGBA,
  readPreviewDocumentSize?: ReadPreviewSize,
  wetSource?: Uint8ClampedArray,
  prepared?: { paper?: ContributionMapper; multi?: Multi; ribbon?: Ribbon },
];

export class StoreStrokeEngine {
  readonly width: number;
  readonly height: number;
  private buf: TiledCoverageBuffer;
  readonly preview: StrokePreview;

  /** レガシーアクセス時のみ、以降も共有する可変な実配列を返す。 */
  get coverage(): Float32Array {
    if (this.ribbon) this.ribbon.expose();
    else this.buf.exposeExpected();
    this.legacyCoverageExposed = true;
    return this.buf.materialize();
  }

  /**
   * これまでの全スタンプのクリップ済み走査範囲の和(両端含む整数画素)。
   * ライブプレビューの走査/ImageData アップロードをこの範囲に限定するための
   * 保守的なバウンディングボックス。スタンプが1つも無ければ空のまま。
   */
  private boundMinX = Infinity;
  private boundMinY = Infinity;
  private boundMaxX = -Infinity;
  private boundMaxY = -Infinity;

  /** 現在ライブスタンプ中の打点の走査範囲(クリップ済み)を集める。 */
  private liveBoundsCapture: TaperBounds | null = null;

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
    const capture = this.liveBoundsCapture;
    if (capture) {
      if (minX < capture.minX) capture.minX = minX;
      if (minY < capture.minY) capture.minY = minY;
      if (maxX > capture.maxX) capture.maxX = maxX;
      if (maxY > capture.maxY) capture.maxY = maxY;
    }
  };

  private brush: BrushSettings;
  private erase: boolean;
  private readonly symmetry: SymmetryConfig;
  private readonly symmetric: boolean;
  private dynamics: DynamicsConfig;
  private last: PointerSample | null = null;
  private residual = 0;
  private dabStep = 0;
  /**
   * 可視ストロークテーパー(Phase 1 R2)。両長さは document px。
   * 0/未指定/不正値は「その端を絞らない」= 従来経路。
   */
  private readonly taperIn: number;
  private readonly taperOut: number;
  private readonly taperActive: boolean;
  /** ストローク開始からの累積経路長(px)。out テーパーの終端基準に使う。 */
  private strokeDistance = 0;
  /** out/taper 有効時のみ、finish で再生するための打点列。 */
  private taperDabs: TaperDab[] | null = null;
  private taperFinalized = false;
  /** 開始側テーパーをライブ形状へ反映済みか(初回タップ可視性のため遅延)。 */
  private liveInTaper = false;
  private pendingInTaper: TaperCoverageBuffer | null = null;
  /** 明示的なレガシー coverage 取り出しがあったか(独立書き込み保護用)。 */
  private legacyCoverageExposed = false;
  /** ストローク進行方向(ラジアン)。先頭シード打点など方向未定義時は null(US-3904)。 */
  private lastDirAngle: number | null = null;
  /**
   * デュアルブラシ変調済み tip(US-4402/4404)。brush.dualBrush 設定があるときのみ
   * 構築し、以降のスタンプではこれを使う。未設定なら null=従来 tip をそのまま使う。
   */
  private dualTip: TipAlpha | null = null;
  /**
   * カラーダイナミクス用の per-pixel RGB 蓄積は buf の平面 1..4 (R,G,B,W) へ置く。
   * brush.colorDynamics 設定時のみ有効化し、未設定なら単色コミット(バイト同一)。
   */
  /** カラーダイナミクスの前景背景ブレンド用背景色(設定時のみ)。 */
  private bgColor: RGBA | null = null;
  /** カラーダイナミクスのジッタ基準となる前景色(設定時のみ。既定は黒)。 */
  private commitColor?: RGBA;
  private readonly paper?: ContributionMapper;
  private readonly multi?: Multi;
  private readonly ribbon?: RibbonStroke;
  private readonly ribbonSettings?: Ribbon;
  private readonly wetTiles: boolean;
  private readonly tiles?: WatercolorTiles;
  private readonly subtractive: boolean;
  private readonly wetSource?: Uint8ClampedArray;
  private readonly wetPigments?: WetPigment[];
  private readonly wetColorOffset?: RGBA;
  /** ストローク補正(設定時のみ1エンジンにつき1つ構築)。無効時は null。 */
  private readonly stabilizer: StrokeStabilizer | null = null;
  private readonly postStrength: number;
  private finishingTail?: PointerSample[];
  private postSamples?: PointerSample[];
  private sparseReplay = false;

  constructor(...[
    width, height, brush, erase, symmetry, dynamics,
    baseColor, bg, readPreviewDocumentSize, wetSource, prepared,
  ]: StrokeEngineArgs) {
    this.width = width;
    this.height = height;
    const ribbon = this.ribbonSettings = prepared ? prepared.ribbon : normalizeRibbon(brush.ribbon) ?? undefined;
    this.paper = prepared ? prepared.paper : preparePaperTexture(normalizePaperTexture(brush.paperTexture));
    if (ribbon) {
      brush = { ...brush, size: Number.isFinite(brush.size) ? Math.max(1, Math.min(1000, brush.size)) : 1,
        opacity: Number.isFinite(brush.opacity) ? clamp01(brush.opacity) : 1,
        flow: Number.isFinite(brush.flow) ? clamp01(brush.flow) : 1 };
    } else if (prepared) this.multi = prepared.multi;
    else {
      const list = normalizeMultiTip(brush.multiTip);
      if (list) this.multi = prepareTips(list, brush.dualBrush);
    }
    this.brush = brush;
    this.erase = erase;
    const mode = symmetry.mode;
    this.symmetric = mode !== 'none';
    if (!this.symmetric) {
      this.symmetry = NONE_SYMMETRY;
    } else {
      const { centerX, centerY, slices } = symmetry;
      this.symmetry = mode === 'radial'
        ? { mode, centerX, centerY, slices: Number.isFinite(slices) ? Math.min(256, Math.max(2, Math.floor(slices!))) : 6 }
        : { mode, centerX, centerY };
    }
    this.dynamics = dynamics;
    this.postStrength = erase ? 0 : normalizePostCorrection(brush.postCorrection);
    if (this.postStrength > 0) this.postSamples = [];
    const taper = brush.taper;
    this.taperIn = taper && Number.isFinite(taper.inLength) && taper.inLength > 0
      ? taper.inLength
      : 0;
    this.taperOut = taper && Number.isFinite(taper.outLength) && taper.outLength > 0
      ? taper.outLength
      : 0;
    this.taperActive = this.taperIn > 0 || this.taperOut > 0;
    // 平面0=被覆, 1..4=R,G,B,coverage加重。短いストロークは 64px タイルのまま疎に保つ。
    const { waterColorMixMode, watercolorEdge } = normalizeWatercolor(ribbon ? {} : brush);
    this.subtractive = !erase && waterColorMixMode === 'subtractive';
    const edge = !erase && watercolorEdge && (watercolorEdge.darkness || watercolorEdge.opacityBoost)
      ? watercolorEdge : undefined;
    if (!ribbon && brush.waterColor === true && !erase && wetSource && baseColor && (!this.subtractive ||
      (wetSource.length === width * height * 4 && [baseColor.r, baseColor.g, baseColor.b].every(Number.isFinite)))) {
      this.wetSource = wetSource;
      this.wetPigments = [];
    }
    this.wetTiles = !!edge || this.subtractive;
    const replacement = !!(this.wetTiles || ribbon || this.multi || this.paper);
    this.buf = new TiledCoverageBuffer(width, height, replacement ? POST_REPLAY_COVERAGE : this.wetSource ? WET_COVERAGE : 5);
    const buf = this.buf;
    if (ribbon) {
      this.ribbon = new RibbonStroke(buf, brush, ribbon, this.symmetry, erase, this.paper, this.taperIn, this.taperOut,
        (x, y) => this.reportBounds(x, y, x, y), () => {
          this.boundMinX = this.boundMinY = Infinity;
          this.boundMaxX = this.boundMaxY = -Infinity;
        });
    }
    const sparseCoverage = new Proxy({ length: buf.length } as ArrayLike<number>, {
      get(target, key) {
        if (key === 'length') return target.length;
        if (typeof key !== 'string') return;
        const index = +key;
        if ((index | 0) === index && index >= 0 && index < target.length && String(index) === key) {
          return buf.get(index);
        }
      },
    });
    this.preview = {
      width,
      height,
      get coverage() {
        if (buf.isDense()) return buf.materialize();
        const bounds = this.getBounds();
        if (bounds && !replacement) {
          const doc = readPreviewDocumentSize?.();
          // 文書サイズ不一致は従来どおり全面密化してレガシー平坦参照を守る。
          const sameSize = (doc ? doc.width : width) === width
            && (doc ? doc.height : height) === height;
          const scanArea = sameSize ? (bounds.w + 2) * (bounds.h + 2) : buf.length;
          // Chromium で 128² の疎読み出しは約 1.8ms。短い打点は疎に保つ。
          // ただし全面 Float32 平面が 32 MiB を超える大判では、8192 では最初の
          // 128px 打点で 48 MiB を確保してしまうため、変換を 32768 まで遅らせる。
          // 両しきい値とも走査範囲 >= しきい値(両端含む)で発動する。
          const previewThreshold = sameSize
            && buf.length * Float32Array.BYTES_PER_ELEMENT > 32 * 1024 * 1024
            ? 32_768
            : 8_192;
          if (scanArea >= previewThreshold) return buf.materialize();
        }
        return sparseCoverage;
      },
      getBounds: this.getBounds.bind(this),
      forEachCoverageBlock: buf.forEachCoverageBlock.bind(buf),
      isErase: this.isErase.bind(this),
      commit: this.commit.bind(this),
    };

    // デュアルブラシ: tip がありかつ設定があれば α を変調した新 tip を1度だけ構築。
    const dual = brush.dualBrush;
    if (!ribbon && !this.multi && brush.tip && dual) {
      const modData = modulateTipAlpha(
        brush.tip.data,
        brush.tip.width,
        brush.tip.height,
        dual,
      );
      this.dualTip = { width: brush.tip.width, height: brush.tip.height, data: modData };
    }

    // カラーダイナミクス: 設定があれば色平面を使う(実体は書き込み時に遅延確保)。
    if (!ribbon && (brush.colorDynamics || this.wetSource)) {
      this.commitColor = baseColor ? { ...baseColor } : BLACK;
      this.bgColor = bg ? { ...bg } : null;
    }
    if (this.wetSource && (!brush.colorDynamics || ((this.multi || brush.tip) && !this.subtractive))) {
      // Accumulate differences from a fixed primary to preserve dry bytes on transparent paper.
      this.wetColorOffset = this.commitColor;
    }

    if (replacement) {
      const tiles = this.tiles = new WatercolorTiles(buf, brush.opacity, this.wetColorOffset ?? BLACK, edge, erase,
        () => this.ribbon?.expected ?? this.buf.getExposedExpected());
      this.preview.previewPatch = (target, color, selection) => tiles.replacement(target, color, selection,
        this.stampRect() ?? { x: 0, y: 0, width: 0, height: 0 });
      this.preview.eachReplacement = (target, color, selection, emit) => {
        const rect = this.stampRect();
        if (rect) tiles.evaluate(target, color, selection, emit, rect, rect);
      };
      if (this.wetTiles) this.preview.gpuTiles = (target, color, selection) => {
        const rect = this.stampRect();
        return rect ? tiles.gpuTiles(target, color, selection, rect) : [];
      };
    } else if (this.wetSource) {
      this.preview.tintWetPreview = (data, stride, docWidth, rect) => {
        const offset = this.wetColorOffset ?? BLACK;
        for (let y = 0; y < rect.h; y += 1) {
          let index = (rect.y + y) * docWidth + rect.x;
          let out = y * stride * 4;
          for (let x = 0; x < rect.w; x += 1, index += 1, out += 4) {
            if (data[out + 3] === 0) continue;
            const weight = buf.get(index, 4);
            if (weight <= 0) continue;
            data[out] = buf.get(index, 1) / weight + offset.r;
            data[out + 1] = buf.get(index, 2) / weight + offset.g;
            data[out + 2] = buf.get(index, 3) / weight + offset.b;
          }
        }
      };
    }

    // ストローク補正: 0/未指定は構築しない(従来経路をバイト同一で維持)。
    if ((brush.stabilizer ?? 0) > 0) {
      this.stabilizer = createStrokeStabilizer({
        strength: brush.stabilizer!,
        onSample: sample => {
          if (this.finishingTail) this.finishingTail.push(sample);
          else this.addRawSample(sample);
        },
      });
    }
  }

  private wetDabColor(
    step: number, replica: number, x: number, y: number, dynamicColor?: RGBA,
  ): DepositColor {
    // Taper candidates and release replay reuse pickup from the actual emitted dab.
    const dab = this.taperDabs?.[step];
    const cached = dab?.wetColors?.[replica];
    if (cached) return cached;

    const pigments = this.wetPigments!;
    const pigment = pigments[replica] ??= { r: 0, g: 0, b: 0, mass: 0 };
    const px = Math.floor(x);
    const py = Math.floor(y);
    const inside = px >= 0 && px < this.width && py >= 0 && py < this.height;
    if (this.subtractive) {
      const source = this.wetSource!;
      const stretch = Number.isFinite(this.brush.waterColorStretch) ? wetScale(this.brush.waterColorStretch) : 0;
      if (inside) {
        const i = (py * this.width + px) * 4;
        const p = source[i + 3] / 510;
        const q = pigment.mass * (1 - p) * stretch;
        pigment.mass = p + q;
        if (p > 0) {
          const ground = { r: source[i], g: source[i + 1], b: source[i + 2], a: 255 };
          const picked = q ? mixPigmentRgb(ground, { ...pigment, a: 255 }, p / pigment.mass) : ground;
          pigment.r = picked.r;
          pigment.g = picked.g;
          pigment.b = picked.b;
        }
      }
      const fg = dynamicColor ?? this.commitColor!;
      const bg = { r: pigment.r, g: pigment.g, b: pigment.b, a: 255 };
      const options = { amountOfPaint: wetScale(this.brush.waterColorAmount),
        densityOfPaint: wetScale(this.brush.waterColorDensity), colorStretch: stretch };
      const t = 1 - pigment.mass;
      const weight = pigment.mass ? pigmentWeight(t, options) : 1;
      const rgb = pigment.mass ? mixPigmentRgb(fg, bg, t, options) : fg;
      const offset = this.wetColorOffset ?? BLACK;
      const result = { r: rgb.r - offset.r, g: rgb.g - offset.g, b: rgb.b - offset.b, mix: { fg, bg, weight } };
      if (dab) (dab.wetColors ??= [])[replica] = result;
      return result;
    }
    if (inside) {
      const source = this.wetSource!;
      const index = (py * this.width + px) * 4;
      const pickup = source[index + 3] / 510 * wetScale(this.brush.waterColorAmount);
      if (pickup > 0 || Number.isFinite(this.brush.waterColorStretch)) {
        const retain = (1 - pickup) * wetScale(this.brush.waterColorStretch);
        const deposit = pickup * wetScale(this.brush.waterColorDensity);
        pigment.r = pigment.r * retain + source[index] * deposit;
        pigment.g = pigment.g * retain + source[index + 1] * deposit;
        pigment.b = pigment.b * retain + source[index + 2] * deposit;
        pigment.mass = pigment.mass * retain + deposit;
      }
    }
    const base = dynamicColor ?? this.commitColor ?? BLACK;
    const baseWeight = this.wetColorOffset ? -pigment.mass : 1 - pigment.mass;
    const result = {
      r: pigment.r + base.r * baseWeight,
      g: pigment.g + base.g * baseWeight,
      b: pigment.b + base.b * baseWeight,
    };
    if (dab) (dab.wetColors ??= [])[replica] = result;
    return result;
  }

  private accumulateDabColor(index: number, alpha: number, color: DepositColor): void {
    const buf = this.buf;
    if (color.mix && this.tiles && !this.sparseReplay && !this.taperFinalized) {
      const list = buf instanceof TaperCoverageBuffer ? (buf.contributions ??= new Contributions()) : this.tiles.contributions;
      if (!list.overflow && list.add(index, color, alpha, buf)) return;
    }
    buf.addColor(index, color.r * alpha, color.g * alpha, color.b * alpha, alpha);
  }

  private stampCoverage(x: number, y: number, size: number, flow: number, dabColor?: DepositColor): void {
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
    const { airbrushFlow, airbrushCeiling } = this.brush;
    const hardness = this.brush.shape === 'round' ? 0.95 : this.brush.hardness;

    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) {
        const dx = (px + 0.5 - x) / radius;
        const dy = (py + 0.5 - y) / radius;
        const d = Math.sqrt(dx * dx + dy * dy);
        const raw = dabFalloff(d, hardness, pixel) * flow;
        const a = this.paper ? this.paper(px, py, raw) : raw;
        if (a <= 0) continue;
        const idx = py * this.width + px;
        // 既定(airbrushFlow 未指定)は max 合成で従来とバイト同一。
        // airbrushFlow>0 のときのみ滞留ビルドアップで積み上げる(US-4403/4404)。
        const prev = this.buf.get(idx);
        const next = accumulateCoverage(prev, a, airbrushFlow, airbrushCeiling);
        if (next !== prev) this.buf.set(idx, next);
        // カラーダイナミクス: 打点色を coverage 寄与 a で加重累積(設定時のみ)。
        if (dabColor) this.accumulateDabColor(idx, a, dabColor);
      }
    }
  }

  private mapPressure(pressure: number): number {
    const curve = this.brush.pressureCurve;
    return curve ? samplePressureCurve(curve, pressure) : pressure;
  }

  private stamp(x: number, y: number, rawPressure: number, taperFactor = 1, twist = 0): void {
    const pressure = this.mapPressure(rawPressure);
    const pressureScale = Math.max(0.05, pressure);
    const sizePressure = this.brush.pressureSize ? pressureScale : 1;
    const opacityPressure = this.brush.pressureOpacity ? pressureScale : 1;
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
    const colorStep = this.dabStep++;

    const opacityScale = this.brush.opacity > 0 ? dab.opacity / this.brush.opacity : 1;
    const flow = this.brush.flow * opacityPressure * opacityScale;

    // カラーダイナミクス: 設定があるときのみ打点色を決定論ジッタ(未設定なら未使用)。
    // seed=0 固定 + step=colorStep で applyColorDynamics 単体と完全一致する。
    const dabColor = this.brush.colorDynamics
      ? applyColorDynamics(this.commitColor ?? BLACK, this.brush.colorDynamics, 0, colorStep, {
          pressure,
          bg: this.bgColor ?? undefined,
        })
      : undefined;

    // .sut 配布ブラシの任意形状 tip があれば、数式 dab の代わりに tip をスタンプする。
    // デュアルブラシ変調済み tip があればそれを優先する(US-4402/4404)。
    const tip = this.multi ? this.multi.tips[selectTipIndex(this.multi, colorStep, rawPressure)]
      : this.dualTip ?? this.brush.tip;
    if (tip) {
      // 筆圧カーブがあれば size/flow に倍率を掛ける(無ければ素通り)。
      const sizeCurve = this.brush.pressureSizeCurve;
      const flowCurve = this.brush.pressureFlowCurve;
      const sizeScale = sizeCurve ? samplePressureCurve(sizeCurve, pressure) : 1;
      const flowScale = flowCurve ? samplePressureCurve(flowCurve, pressure) : 1;
      const tipSize = dab.size * sizeScale * taperFactor;
      const tipFlow = flow * flowScale;
      // 回転 = 方向追従(lastDirAngle) + 基準角 + 角度ジッタ(US-3904 ライブ配線)。
      // 新フィールド未設定なら tipStampAngle は 0 を返し、従来(rotation:0)と同一。
      let rotation = tipStampAngle({
        segmentAngle: this.lastDirAngle ?? undefined,
        followStroke: this.brush.tipFollowStroke,
        baseAngle: this.brush.tipAngle,
        angleJitter: this.brush.tipAngleJitter,
        seed: 1,
        step: this.dabStep,
      });
      if (twist !== 0 && Number.isFinite(twist)) rotation += (twist * Math.PI) / 180;
      const rawScatter = this.brush.tipScatter;
      const scatter = typeof rawScatter === 'number' && Number.isFinite(rawScatter)
        ? Math.max(0, rawScatter)
        : 0;
      const rawDensity = this.brush.tipScatterDensity;
      const density = typeof rawDensity === 'number' && Number.isFinite(rawDensity)
        ? Math.max(1, Math.min(16, Math.round(rawDensity)))
        : 1;
      if (!this.symmetric) {
        const color = this.wetSource
          ? this.wetDabColor(colorStep, 0, dab.x, dab.y, this.subtractive ? dabColor : undefined)
          : dabColor;
        stampScatteredTip(this.buf, this.width, this.height, tip, {
          x: dab.x,
          y: dab.y,
          size: tipSize,
          rotation,
          flipX: false,
          flow: tipFlow,
          scatter,
          density,
          seed: 1,
          step: this.dabStep,
          mapContribution: this.paper,
          onBounds: this.reportBounds,
          onContribution: color ? (index, alpha) => this.accumulateDabColor(index, alpha, color) : undefined,
        });
        return;
      }
      // symmetry が有効な場合、各鏡映コピーへは回転角も鏡映変換して渡す(US-4004)。
      const metaPoints = mirrorPointsWithMeta(dab.x, dab.y, this.symmetry);
      for (let replica = 0; replica < metaPoints.length; replica += 1) {
        const point = metaPoints[replica];
        const color = this.wetSource ? this.wetDabColor(colorStep, replica, point.x, point.y, this.subtractive ? dabColor : undefined) : dabColor;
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
        // 非 flip コピー(both の 180° 回転 / radial)は rotate + θ・flipX 無し。
        const pointRotation = point.flip
          ? Math.PI - point.rotate - rotation
          : point.rotate + rotation;
        // ミラー点ごとに seed を変えず、同じ散布パターンを使う。
        stampScatteredTip(this.buf, this.width, this.height, tip, {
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
          mapContribution: this.paper,
          onBounds: this.reportBounds,
          onContribution: color ? (index, alpha) => this.accumulateDabColor(index, alpha, color) : undefined,
        });
      }
      return;
    }

    if (!this.symmetric) {
      const color = this.wetSource ? this.wetDabColor(colorStep, 0, dab.x, dab.y, dabColor) : dabColor;
      this.stampCoverage(dab.x, dab.y, dab.size * taperFactor, flow, color);
      return;
    }
    const points = mirrorPoints(dab.x, dab.y, this.symmetry);
    for (let replica = 0; replica < points.length; replica += 1) {
      const point = points[replica];
      const color = this.wetSource ? this.wetDabColor(colorStep, replica, point.x, point.y, dabColor) : dabColor;
      this.stampCoverage(point.x, point.y, dab.size * taperFactor, flow, color);
    }
  }

  // Keep the initial dab visible until entry taper can produce visible ink.
  // Exit taper uses the final path length, so it only affects release.
  /** ライブ本体へのスタンプだけを対象に、打点の実走査範囲を記録する。 */
  private stampLive(dab: TaperDab | null, stampLive: () => void): void {
    if (!dab || this.taperOut <= 0) {
      stampLive();
      return;
    }
    const saved = this.liveBoundsCapture;
    const capture: TaperBounds = {
      minX: Infinity,
      minY: Infinity,
      maxX: -Infinity,
      maxY: -Infinity,
    };
    this.liveBoundsCapture = capture;
    try {
      stampLive();
    } finally {
      this.liveBoundsCapture = saved;
    }
    dab.bounds = capture.maxX >= capture.minX && capture.maxY >= capture.minY
      ? capture
      : null;
  }

  private emitDab(
    x: number,
    y: number,
    pressure: number,
    distance: number,
    direction: number | null,
    twist: number,
  ): void {
    let dab: TaperDab | null = null;
    if (this.taperActive) {
      dab = { x, y, pressure, distance, direction, twist, bounds: null };
      (this.taperDabs ??= []).push(dab);
    }
    if (this.taperIn > 0) {
      const factor = this.taperFactorAt(distance, this.strokeDistance, false);
      if (this.liveInTaper) {
        this.stampLive(dab, () => this.stamp(x, y, pressure, factor, twist));
        return;
      }
      if (factor > 0) {
        // Build the start-taper candidate incrementally while keeping live ink visible.
        // This candidate is not the live stamp, so it does not record live bounds.
        const pending = (this.pendingInTaper ??= this.createTaperCandidate());
        const savedBuf = this.buf;
        const savedStep = this.dabStep;
        try {
          this.buf = pending;
          this.stamp(x, y, pressure, factor, twist);
        } finally {
          this.buf = savedBuf;
          this.dabStep = savedStep;
        }
      }
    }
    this.stampLive(dab, () => this.stamp(x, y, pressure, 1, twist));
  }

  private createTaperCandidate(): TaperCoverageBuffer {
    // Meaningful coverage changes at least one 8-bit alpha value on an empty layer.
    return new TaperCoverageBuffer(
      this.width, this.height, this.brush.opacity, POST_REPLAY_COVERAGE,
    );
  }

  addSample(s: PointerSample): void {
    if (!isValidStrokeCoord(s.x, s.y) || !Number.isFinite(s.pressure)) return;
    if (this.stabilizer) {
      this.stabilizer.addSample(s);
      return;
    }
    this.addRawSample(s);
  }

  /** 有効なストローク補正の遅延分をコミット前に吐き切る。無効時は no-op。 */
  finishStroke(): void {
    // A corrected replay will replace the spring tail. Collect its positions
    // without first sampling pigment along the uncorrected tail.
    if (this.stabilizer && this.postSamples) this.finishingTail = [];
    this.stabilizer?.finish();
    const tail = this.finishingTail;
    this.finishingTail = undefined;
    if (!this.finishPostCorrection(tail)) {
      if (tail) for (const sample of tail) this.addRawSample(sample);
      this.finalizeTaper();
    }
  }

  private finishPostCorrection(tail?: PointerSample[]): boolean {
    const liveSamples = this.postSamples;
    if (!liveSamples) return false;
    this.postSamples = undefined;

    const samples = tail?.length ? liveSamples.concat(tail) : liveSamples;
    const corrected = correctStrokeSamples(samples, this.postStrength);
    return !!corrected && this.tryApplyReplay(corrected);
  }

  private tryApplyReplay(samples: PointerSample[]): boolean {
    let replay: StoreStrokeEngine;
    try {
      replay = this.replaySamples(samples);
      const expected = this.ribbon?.expected ?? this.buf.getExposedExpected();
      const opacity = this.brush.opacity;
      if (expected) {
        if (!this.buf.tryApplyReplayedCoverage(expected, replay.buf, opacity)) return false;
      } else if (!replay.buf.hasVisibleCoverage(opacity) && this.buf.hasVisibleCoverage(opacity)) {
        return false;
      } else {
        this.buf.adoptPlane(replay.buf, 0);
      }
    } catch {
      return false;
    }

    for (let plane = 1; plane < 5; plane += 1) this.buf.adoptPlane(replay.buf, plane);
    if (this.tiles) {
      this.tiles.contributions = new Contributions();
      this.tiles.contributions.overflow = true;
    }
    this.boundMinX = replay.boundMinX;
    this.boundMinY = replay.boundMinY;
    this.boundMaxX = replay.boundMaxX;
    this.boundMaxY = replay.boundMaxY;
    this.taperFinalized = true;
    this.pendingInTaper = null;
    return true;
  }

  private replaySamples(samples: PointerSample[]): StoreStrokeEngine {
    const brush: BrushSettings = {
      ...this.brush,
      tip: this.dualTip ?? this.brush.tip,
      dualBrush: undefined,
      stabilizer: 0,
      postCorrection: 0,
    };
    const replay = new StoreStrokeEngine(
      this.width, this.height, brush, this.erase, this.symmetry, this.dynamics,
      this.commitColor, this.bgColor ?? undefined, undefined,
      this.wetSource,
      { paper: this.paper, multi: this.multi, ribbon: this.ribbonSettings },
    );
    replay.sparseReplay = true;
    if (!replay.tiles) replay.buf = new TiledCoverageBuffer(this.width, this.height, POST_REPLAY_COVERAGE);
    // Capture begins after stabilization, so replay receives those samples directly.
    for (const sample of samples) replay.addRawSample(sample);
    replay.finalizeTaper();
    return replay;
  }

  private recordPostSample(s: PointerSample): void {
    if (this.postSamples) {
      if (this.postSamples.length >= MAX_POST_CORRECTION_SAMPLES) this.postSamples = undefined;
      else this.postSamples.push({ ...s });
    }
  }

  private addRawSample(s: PointerSample): void {
    if (!isValidStrokeCoord(s.x, s.y) || !Number.isFinite(s.pressure)) return;
    if (this.ribbon) {
      const raw = clamp01(s.pressure);
      const mapped = this.mapPressure(raw);
      if (this.ribbon.add(s, Number.isFinite(mapped) ? clamp01(mapped) : raw)) this.recordPostSample(s);
      return;
    }
    if (!this.last) {
      this.recordPostSample(s);
      this.emitDab(s.x, s.y, s.pressure, 0, this.lastDirAngle, s.twist ?? 0);
      this.last = s;
      return;
    }

    const prev = this.last;
    const dx = s.x - prev.x;
    const dy = s.y - prev.y;
    // 通常の打点位置は従来の丸めを保ち、二乗がオーバーフローした場合のみ hypot を使う。
    const squared = dx * dx + dy * dy;
    const dist = Number.isFinite(squared) ? Math.sqrt(squared) : Math.hypot(dx, dy);
    if (!Number.isFinite(dist) || !Number.isFinite(this.strokeDistance + dist)) return;
    const avgPressure = this.mapPressure((prev.pressure + s.pressure) / 2);
    const size = (this.brush.pressureSize ? Math.max(0.05, avgPressure) : 1) * this.brush.size;
    // tip + 筆圧サイズカーブがある場合のみ、stampStroke と同様に step へ筆圧倍率を
    // 反映する(US-3904)。tip 無し or カーブ無しのときは従来計算と完全一致を保つ。
    const sizeCurve = this.multi || this.brush.tip ? this.brush.pressureSizeCurve : undefined;
    const stepSize = sizeCurve ? size * samplePressureCurve(sizeCurve, avgPressure) : size;
    const step = Math.max(0.5, this.brush.spacing * stepSize);
    if (!Number.isFinite(step) || dist / step > 1e6) return;
    this.recordPostSample(s);
    // セグメントの進行方向を更新(方向追従回転に使う。dist=0 なら向き不定で据え置き)。
    if (dist > 0) {
      this.lastDirAngle = Math.atan2(dy, dx);
      const segmentStartDistance = this.strokeDistance;
      const fromTwist = prev.twist && Number.isFinite(prev.twist) ? ((prev.twist % 360) + 360) % 360 : 0;
      const toTwist = s.twist && Number.isFinite(s.twist) ? ((s.twist % 360) + 360) % 360 : 0;
      // Use the signed shortest arc across the wrap at 360°.
      const twistDelta = fromTwist === toTwist ? 0 : ((toTwist - fromTwist + 540) % 360) - 180;
      let traveled = -Math.min(this.residual, step);
      while (traveled + step <= dist) {
        traveled += step;
        const t = clamp01(traveled / dist);
        const px = prev.x + dx * t;
        const py = prev.y + dy * t;
        const pr = prev.pressure + (s.pressure - prev.pressure) * t;
        let twist = fromTwist + twistDelta * t;
        if (twist < 0) twist += 360;
        else if (twist >= 360) twist -= 360;
        this.emitDab(px, py, pr, segmentStartDistance + traveled, this.lastDirAngle, twist);
      }
      this.strokeDistance = segmentStartDistance + dist;
      this.residual = dist - traveled;
    }
    this.last = s;

    if (this.pendingInTaper?.hasInk && this.replaceTaperCoverage(this.pendingInTaper)) {
      this.liveInTaper = true;
      this.pendingInTaper = null;
    }
  }

  // Evaluate the linear ramps at the dab's recorded position along the path.

  private taperFactorAt(distance: number, total: number, includeOut: boolean): number {
    let factor = 1;
    if (this.taperIn > 0) {
      factor *= clamp01(distance / this.taperIn);
    }
    if (includeOut && this.taperOut > 0) {
      factor *= clamp01((total - distance) / this.taperOut);
    }
    return factor;
  }

  // Replay from the original step and direction for deterministic jitter.
  private replayDabs(target: TiledCoverageBuffer, includeOut: boolean, indices?: readonly number[]): void {
    const dabs = this.taperDabs;
    if (!dabs) return;
    const savedBuf = this.buf;
    const savedStep = this.dabStep;
    const savedDir = this.lastDirAngle;
    try {
      this.buf = target;
      const count = indices?.length ?? dabs.length;
      for (let position = 0; position < count; position += 1) {
        const index = indices?.[position] ?? position;
        const dab = dabs[index];
        this.dabStep = index;
        this.lastDirAngle = dab.direction;
        const factor = includeOut || this.liveInTaper
          ? this.taperFactorAt(dab.distance, this.strokeDistance, includeOut)
          : 1;
        this.stamp(dab.x, dab.y, dab.pressure, factor, dab.twist);
      }
    } finally {
      this.buf = savedBuf;
      this.dabStep = savedStep;
      this.lastDirAngle = savedDir;
    }
  }

  /** バッファ内容を打点列から作り直し、レガシー配列の同一性と書き込みを保つ。 */
  private replaceTaperCoverage(rebuilt: TiledCoverageBuffer): boolean {
    const expected = this.buf.getExposedExpected();
    if (expected) {
      if (!this.buf.tryApplyReplayedCoverage(expected, rebuilt, this.brush.opacity)) return false;
    } else {
      this.buf.adoptPlane(rebuilt, 0);
    }
    for (let plane = 1; plane < 5; plane += 1) {
      this.buf.adoptPlane(rebuilt, plane);
    }

    if (this.tiles && rebuilt instanceof TaperCoverageBuffer && rebuilt.contributions) {
      this.tiles.contributions = rebuilt.contributions;
    }
    return true;
  }

  private taperInputsFinite(dabs: TaperDab[]): boolean {
    const brush = this.brush;
    if (
      !Number.isFinite(brush.size)
      || !Number.isFinite(brush.spacing)
      || !Number.isFinite(brush.opacity)
      || !Number.isFinite(brush.flow)
      || !Number.isFinite(this.strokeDistance)
    ) {
      return false;
    }
    for (const dab of dabs) {
      if (
        !Number.isFinite(dab.x)
        || !Number.isFinite(dab.y)
        || !Number.isFinite(dab.pressure)
        || !Number.isFinite(dab.distance)
        || (dab.direction !== null && !Number.isFinite(dab.direction))
      ) {
        return false;
      }
      const bounds = dab.bounds;
      if (
        bounds
        && (!Number.isFinite(bounds.minX) || !Number.isFinite(bounds.minY)
          || !Number.isFinite(bounds.maxX) || !Number.isFinite(bounds.maxY))
      ) {
        return false;
      }
    }
    return true;
  }

  /**
   * Exit-taper release can be rebuilt only inside the union of the live supports
   * of dabs whose exit factor narrows. Replay every live dab whose old support
   * intersects that rectangle, in original order, then replace just the rectangle
   * on each plane. Returns false when the whole replay is safer.
   */
  private finalizeTaperLocally(dabs: TaperDab[]): boolean {
    if (this.legacyCoverageExposed) return false;
    if (this.taperIn > 0 && !this.liveInTaper) return false;
    if (!this.taperInputsFinite(dabs)) return false;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let changed = 0;
    for (const dab of dabs) {
      // Entry taper is already live; only the exit ramp changes at release.
      const factor = this.taperOut > 0
        ? clamp01((this.strokeDistance - dab.distance) / this.taperOut)
        : 1;
      if (factor >= 1) continue;
      changed += 1;
      const bounds = dab.bounds;
      if (!bounds) continue;
      if (bounds.minX < minX) minX = bounds.minX;
      if (bounds.minY < minY) minY = bounds.minY;
      if (bounds.maxX > maxX) maxX = bounds.maxX;
      if (bounds.maxY > maxY) maxY = bounds.maxY;
    }
    // No narrowed dab with a live scan: release leaves the live coverage unchanged.
    if (changed === 0 || minX > maxX || minY > maxY) return true;

    const rectMinX = Math.max(0, minX);
    const rectMinY = Math.max(0, minY);
    const rectMaxX = Math.min(this.width - 1, maxX);
    const rectMaxY = Math.min(this.height - 1, maxY);
    if (rectMinX > rectMaxX || rectMinY > rectMaxY) return true;

    const strokeBounds = this.getBounds();
    if (strokeBounds) {
      const rectArea = (rectMaxX - rectMinX + 1) * (rectMaxY - rectMinY + 1);
      const strokeArea = strokeBounds.w * strokeBounds.h;
      // Symmetry/radial copies can spread a few narrowed dabs across the canvas.
      if (rectArea * 2 >= strokeArea) return false;
    }

    const included: number[] = [];
    for (let index = 0; index < dabs.length; index += 1) {
      const bounds = dabs[index].bounds;
      if (!bounds) continue;
      if (
        bounds.maxX < rectMinX
        || bounds.minX > rectMaxX
        || bounds.maxY < rectMinY
        || bounds.minY > rectMaxY
      ) {
        continue;
      }
      included.push(index);
    }
    // Not enough locality (short strokes, fully overlapping spans): whole replay.
    if (included.length === 0 || included.length * 2 >= dabs.length) return false;

    const rebuilt = this.createTaperCandidate();
    this.replayDabs(rebuilt, true, included);

    // The subset is local, so meaningful ink must be proven by this rebuild.
    if (!rebuilt.hasInk) return false;

    const planeCount = this.brush.colorDynamics || this.wetSource ? 5 : 1;
    for (let plane = 0; plane < planeCount; plane += 1) {
      const rowWidth = rectMaxX - rectMinX + 1;
      const rowSkip = this.width - rowWidth;
      let index = rectMinY * this.width + rectMinX;
      for (let py = rectMinY; py <= rectMaxY; py += 1, index += rowSkip) {
        for (let px = rectMinX; px <= rectMaxX; px += 1, index += 1) {
          this.buf.set(index, rebuilt.get(index, plane), plane);
        }
      }
    }
    return true;
  }

  private finalizeTaper(): void {
    if (!this.taperActive || this.taperFinalized) return;
    this.taperFinalized = true;
    if (this.ribbon) return this.ribbon.finish();
    this.pendingInTaper = null;
    if (this.taperOut <= 0 || !this.taperDabs || this.taperDabs.length <= 1) return;

    if (!this.wetTiles && this.finalizeTaperLocally(this.taperDabs)) return;
    if (this.wetTiles && this.tiles) {
      this.tiles.contributions.accumulate(this.buf);
      this.tiles.contributions.overflow = true;
    }

    const rebuilt = this.createTaperCandidate();
    this.replayDabs(rebuilt, true);
    // If the release taper removes all meaningful ink, retain the existing live stroke.
    if (rebuilt.hasInk) this.replaceTaperCoverage(rebuilt);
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

  get changedRuns() {
    return this.tiles?.changes;
  }

  private stampRect() {
    const b = this.getBounds();
    return b ? { x: b.x, y: b.y, width: b.w, height: b.h } : undefined;
  }

  commit(
    target: Uint8ClampedArray,
    color: RGBA,
    selection?: Uint8ClampedArray | null,
    stampBounds = false,
  ): void | boolean {
    if (this.tiles) {
      const rect = this.stampRect();
      if (stampBounds && !rect) return false;
      return this.tiles.evaluate(target, color, selection, undefined, stampBounds ? rect : undefined, rect);
    }
    const opacity = this.brush.opacity;
    const width = this.width;
    let bounds = { x: 0, y: 0, w: width, h: this.height };
    // 公開経路はスタンプ外への配列の書き込みもコミットする。
    if (stampBounds && Number.isFinite(opacity)) {
      const stamped = this.getBounds();
      if (!stamped) return;
      if (stamped.w * stamped.h * 2 < this.buf.length) bounds = stamped;
    }
    const buf = this.buf;
    const erase = this.erase;
    const useColorBuf = this.commitColor !== undefined;
    const offset = this.wetColorOffset ?? BLACK;
    let rowStart = bounds.y * width + bounds.x;
    for (let row = 0; row < bounds.h; row += 1, rowStart += width) {
      const rowEnd = rowStart + bounds.w;
      for (let i = rowStart; i < rowEnd; i += 1) {
        let cov = buf.get(i) * opacity;
        if (cov <= 0) continue;
        if (selection) cov *= selection[i] / 255;
        if (cov <= 0) continue;
        const o = i * 4;
        if (erase) {
          target[o + 3] = target[o + 3] * (1 - cov);
          continue;
        }
        // 既定: 単色 color。カラーダイナミクス時: coverage 加重平均した蓄積色。
        let cr = color.r;
        let cg = color.g;
        let cb = color.b;
        if (useColorBuf) {
          const w = buf.get(i, 4);
          if (w > 0) {
            cr = buf.get(i, 1) / w + offset.r;
            cg = buf.get(i, 2) / w + offset.g;
            cb = buf.get(i, 3) / w + offset.b;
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
