/**
 * 「新規作成」ダイアログの DOM に依存しない部分: 用途別プリセット、単位換算、
 * 前回値の検証、ドキュメント / 作品の組み立て。ダイアログと同じ遅延チャンクに入る。
 */
import { hexToRgba } from '../color/color';
import { createDocument, createRasterLayer } from '../core/document';
import { createVectorLayer } from '../domain/layer-factories';
import { createPaintBook } from '../io/book';
import type { Layer, PaintBook, PaintDocument, RGBA } from '../types';
import { createVectorLayerData } from '../vector/vector-layer';

export type UsageId = 'illustration' | 'comic' | 'webtoon' | 'sns' | 'animation';
export type CanvasUnit = 'px' | 'mm' | 'cm' | 'in';
export type PaperMode = 'white' | 'black' | 'transparent' | 'custom';
export type InitialLayerKind = 'raster' | 'vector';

export const CANVAS_UNITS: readonly CanvasUnit[] = ['px', 'mm', 'cm', 'in'];
export const DPI_QUICK_VALUES = [72, 144, 300, 350, 600] as const;
export const MAX_CANVAS_PX = 8192;
/**
 * 全ページ・全ラスターレイヤーの RGBA 生バイト数の上限。保存は画素を Base64 にして 1 本の JSON
 * 文字列にするので、256 MB なら約 358M 文字で V8 の文字列長上限(約 512M)に収まり、確保でも落ちない。
 */
export const MAX_TOTAL_MEMORY_MB = 256;
export const MEMORY_LIMIT_MESSAGE =
  `合計メモリが上限（${MAX_TOTAL_MEMORY_MB} MB）を超えています。解像度・サイズ・ページ数を下げてください。`;
export const MAX_DPI = 2400;
export const MAX_PAGES = 32;
const MAX_NAME_LENGTH = 120;
/** 単位付きの入力値の上限。px への換算前の壊れた値を弾くためだけの緩い境界。 */
const MAX_SIZE_VALUE = 100_000;

export const USAGES: readonly { readonly id: UsageId; readonly label: string }[] = [
  { id: 'illustration', label: 'イラスト' },
  { id: 'comic', label: 'コミック' },
  { id: 'webtoon', label: 'Webtoon' },
  { id: 'sns', label: 'SNS' },
  { id: 'animation', label: 'アニメーション' },
];

/** プリセット選択時のファイル名(手で編集していない場合)。ファイル名に使えない記号を含めない。 */
export const USAGE_DOC_NAMES: Readonly<Record<UsageId, string>> = {
  illustration: 'イラスト',
  comic: 'コミック',
  webtoon: 'Webtoon',
  sns: 'SNS画像',
  animation: 'アニメーション',
};

// ---- 漫画原稿設定 ----

export type Binding = 'right' | 'left';
export type PageSide = 'left' | 'right';
export type ExpressionColor = 'mono' | 'gray' | 'color';
export type MangaLengthKey = 'trimWidth' | 'trimHeight' | 'bleed' | 'innerWidth' | 'innerHeight';

/** 長さはすべて mm。用紙サイズはドキュメントの幅・高さが持つ。 */
export interface MangaSettings extends Readonly<Record<MangaLengthKey, number>> {
  readonly binding: Binding;
  readonly startPage: PageSide;
  readonly expressionColor: ExpressionColor;
}

export const BINDING_OPTIONS: readonly (readonly [Binding, string])[] = [['right', '右綴じ'], ['left', '左綴じ']];
export const START_PAGE_OPTIONS: readonly (readonly [PageSide, string])[] = [['left', '左から'], ['right', '右から']];
export const EXPRESSION_OPTIONS: readonly (readonly [ExpressionColor, string])[] = [
  ['mono', 'モノクロ'], ['gray', 'グレー'], ['color', 'カラー'],
];
export const optionLabel = <T extends string>(options: readonly (readonly [T, string])[], value: T) =>
  options.find(([id]) => id === value)![1];
export const BLEED_QUICK_VALUES = [3, 5] as const;
export const MANGA_LENGTH_LIMITS: Readonly<Record<MangaLengthKey, readonly [number, number]>> = {
  trimWidth: [10, 1000], trimHeight: [10, 1000], bleed: [0, 30], innerWidth: [10, 1000], innerHeight: [10, 1000],
};

const mangaSettings = (
  trimWidth: number, trimHeight: number, bleed: number, innerWidth: number, innerHeight: number,
  expressionColor: ExpressionColor = 'mono',
): MangaSettings => ({
  trimWidth, trimHeight, bleed, innerWidth, innerHeight, binding: 'right', startPage: 'left', expressionColor,
});

export const DEFAULT_MANGA_SETTINGS: MangaSettings = mangaSettings(182, 257, 3, 150, 220);

/** 入力欄の文字列を範囲内の mm にする。空欄や数値でない文字列は既定値。 */
export function clampMangaLength(key: MangaLengthKey, text: string): number {
  const value = text.trim() === '' ? NaN : Number(text);
  const [min, max] = MANGA_LENGTH_LIMITS[key];
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : DEFAULT_MANGA_SETTINGS[key];
}

export interface NewDocPreset {
  readonly id: string;
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly unit: CanvasUnit;
  readonly dpi: number;
  readonly multiPage?: boolean;
  readonly pageCount?: number;
  readonly manga?: MangaSettings;
}

const preset = (
  id: string, label: string, width: number, height: number, unit: CanvasUnit, dpi: number,
  pageCount?: number,
): NewDocPreset => ({
  id, label, width, height, unit, dpi, ...(pageCount !== undefined && { multiPage: true, pageCount }),
});

/** 漫画原稿のプリセット。width / height は用紙サイズ(mm)。 */
const manuscript = (
  id: string, label: string, width: number, height: number, dpi: number, manga: MangaSettings, pageCount?: number,
): NewDocPreset => ({ ...preset(id, label, width, height, 'mm', dpi, pageCount), manga });

export const NEW_DOC_PRESETS: Readonly<Record<UsageId, readonly NewDocPreset[]>> = {
  illustration: [
    preset('a4', 'A4', 210, 297, 'mm', 350),
    preset('b5', 'B5', 182, 257, 'mm', 350),
    preset('a5', 'A5', 148, 210, 'mm', 350),
    preset('postcard', 'ポストカード', 100, 148, 'mm', 350),
    preset('fhd', 'FHD', 1920, 1080, 'px', 72),
    preset('uhd', '4K', 3840, 2160, 'px', 72),
    preset('square-2k', '正方形 2K', 2048, 2048, 'px', 350),
  ],
  comic: [
    manuscript('manuscript-b4', '商業誌 B4', 257, 364, 350, mangaSettings(182, 257, 5, 150, 220)),
    manuscript('manuscript-a4', '商業誌 A4', 210, 297, 350, mangaSettings(148, 210, 5, 120, 180)),
    manuscript('doujin-b5', '同人誌 B5', 188, 263, 300, mangaSettings(182, 257, 3, 150, 220), 2),
    manuscript('doujin-a5', '同人誌 A5', 154, 216, 300, mangaSettings(148, 210, 3, 120, 180), 4),
    manuscript('doujin-b5-cover', '同人誌 B5 表紙(カラー)', 188, 263, 350, mangaSettings(182, 257, 3, 150, 220, 'color')),
  ],
  webtoon: [
    preset('webtoon', 'Webtoon 標準', 800, 2560, 'px', 72),
    preset('webtoon-tall', 'Webtoon 縦長', 800, 4000, 'px', 72),
    preset('webtoon-2x', '縦スクロール 2x', 1600, 5120, 'px', 72),
  ],
  sns: [
    preset('x', 'X / Twitter', 1600, 900, 'px', 72),
    preset('instagram-square', 'Instagram 正方形', 1080, 1080, 'px', 72),
    preset('instagram-portrait', 'Instagram 縦', 1080, 1350, 'px', 72),
    preset('youtube', 'YouTube サムネ', 1280, 720, 'px', 72),
    preset('icon', 'アイコン', 1000, 1000, 'px', 72),
  ],
  animation: [
    preset('anim-fhd', 'FHD 16:9', 1920, 1080, 'px', 144),
    preset('anim-hd', 'HD 16:9', 1280, 720, 'px', 144),
    preset('anim-uhd', '4K 16:9', 3840, 2160, 'px', 144),
  ],
};

// ---- 単位換算 ----

const PER_INCH: Readonly<Record<Exclude<CanvasUnit, 'px'>, number>> = { mm: 25.4, cm: 2.54, in: 1 };
const positive = (n: number) => Number.isFinite(n) && n > 0;

/** 丸め・上限なしの px 値。換算できない入力は NaN。 */
export function rawPixels(value: number, unit: CanvasUnit, dpi: number): number {
  if (!positive(value)) return NaN;
  if (unit === 'px') return value;
  return positive(dpi) ? (value * dpi) / PER_INCH[unit] : NaN;
}

/** 1..MAX_CANVAS_PX の整数 px。換算できない入力は 1。 */
export function toPixels(value: number, unit: CanvasUnit, dpi: number): number {
  const raw = rawPixels(value, unit, dpi);
  return Number.isNaN(raw) ? 1 : Math.min(MAX_CANVAS_PX, Math.max(1, Math.round(raw)));
}

/** px を指定単位へ。px は整数、他は小数 2 桁。換算できない入力は 0。 */
export function fromPixels(px: number, unit: CanvasUnit, dpi: number): number {
  if (!positive(px)) return 0;
  if (unit === 'px') return Math.round(px);
  return positive(dpi) ? Math.round((px / dpi) * PER_INCH[unit] * 100) / 100 : 0;
}

/**
 * 単位間の換算(丸めなし)。mm / cm / in 同士は dpi を経由せず、px へは toPixels を使う。
 * 換算できない入力は NaN。
 */
export function convertSize(value: number, from: CanvasUnit, to: CanvasUnit, dpi: number): number {
  if (!positive(value)) return NaN;
  if (from === to) return value;
  if (to === 'px') return positive(dpi) ? toPixels(value, from, dpi) : NaN;
  if (from === 'px') return positive(dpi) ? (value / dpi) * PER_INCH[to] : NaN;
  return (value / PER_INCH[from]) * PER_INCH[to];
}

export function estimateLayerMemoryMb(widthPx: number, heightPx: number): number {
  return (widthPx * heightPx * 4) / (1024 * 1024);
}

/** 1 ページが持つ画素バッファの数。ベクターの初期レイヤーも画素を持つ。 */
export function rasterLayerCount(paperMode: PaperMode, mangaGuides: boolean): number {
  return 1 + (paperMode === 'transparent' ? 0 : 1) + (mangaGuides ? 1 : 0);
}

export function estimateTotalMemoryMb(
  widthPx: number, heightPx: number, layerCount: number, pageCount: number,
): number {
  return estimateLayerMemoryMb(widthPx, heightPx) * layerCount * pageCount;
}

export function isOverMemoryLimit(
  widthPx: number, heightPx: number, layerCount: number, pageCount: number,
): boolean {
  return estimateTotalMemoryMb(widthPx, heightPx, layerCount, pageCount) > MAX_TOTAL_MEMORY_MB;
}

// ---- 前回値 ----

export const NEW_DOC_STORAGE_KEY = 'hitpaint.newDocLast.v1';

/** localStorage に残すダイアログの入力値。width / height は unit で表した値。 */
export interface NewDocForm {
  readonly usage: UsageId;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly unit: CanvasUnit;
  readonly dpi: number;
  readonly paperMode: PaperMode;
  readonly customPaperColor: string;
  readonly initialLayerKind: InitialLayerKind;
  readonly multiPage: boolean;
  readonly pageCount: number;
  readonly mangaGuides: boolean;
  readonly manga: MangaSettings;
}

export const DEFAULT_NEW_DOC_FORM: NewDocForm = {
  usage: 'illustration',
  name: '無題',
  width: 1920,
  height: 1080,
  unit: 'px',
  dpi: 72,
  paperMode: 'white',
  customPaperColor: '#f5f0e6',
  initialLayerKind: 'raster',
  multiPage: false,
  pageCount: 1,
  mangaGuides: false,
  manga: DEFAULT_MANGA_SETTINGS,
};

const oneOf = <T extends string>(value: unknown, list: readonly T[], fallback: T): T =>
  list.includes(value as T) ? (value as T) : fallback;
const inRange = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const validSize = (value: unknown): value is number =>
  inRange(value, 0, MAX_SIZE_VALUE) && value > 0;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const asRecord = (value: unknown) =>
  (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;

function sanitizeMangaSettings(raw: unknown): MangaSettings {
  const source = asRecord(raw);
  const fallback = DEFAULT_MANGA_SETTINGS;
  const length = (key: MangaLengthKey): number => {
    const value = source[key];
    return inRange(value, ...MANGA_LENGTH_LIMITS[key]) ? value : fallback[key];
  };
  const ids = <T extends string>(options: readonly (readonly [T, string])[]) => options.map(([id]) => id);
  return {
    trimWidth: length('trimWidth'),
    trimHeight: length('trimHeight'),
    bleed: length('bleed'),
    innerWidth: length('innerWidth'),
    innerHeight: length('innerHeight'),
    binding: oneOf(source.binding, ids(BINDING_OPTIONS), fallback.binding),
    startPage: oneOf(source.startPage, ids(START_PAGE_OPTIONS), fallback.startPage),
    expressionColor: oneOf(source.expressionColor, ids(EXPRESSION_OPTIONS), fallback.expressionColor),
  };
}

/** 保存値(JSON 文字列でもオブジェクトでもよい)を項目ごとに検証し、壊れた項目は既定値にする。 */
export function sanitizeNewDocForm(raw: unknown): NewDocForm {
  const parsed = typeof raw === 'string' ? parseJson(raw) : raw;
  const source = asRecord(parsed);
  const fallback = DEFAULT_NEW_DOC_FORM;
  // 幅・高さ・単位は組で意味を持つので、1 つでも壊れていたら組ごと既定値にする。
  const sizeOk = validSize(source.width) && validSize(source.height) && CANVAS_UNITS.includes(source.unit as CanvasUnit);
  return {
    usage: oneOf(source.usage, USAGES.map((u) => u.id), fallback.usage),
    name: typeof source.name === 'string' ? source.name.slice(0, MAX_NAME_LENGTH) : fallback.name,
    width: sizeOk ? (source.width as number) : fallback.width,
    height: sizeOk ? (source.height as number) : fallback.height,
    unit: sizeOk ? (source.unit as CanvasUnit) : fallback.unit,
    dpi: inRange(source.dpi, 1, MAX_DPI) ? source.dpi : fallback.dpi,
    paperMode: oneOf(source.paperMode, ['white', 'black', 'transparent', 'custom'], fallback.paperMode),
    customPaperColor: typeof source.customPaperColor === 'string' && /^#[0-9a-f]{6}$/i.test(source.customPaperColor)
      ? source.customPaperColor
      : fallback.customPaperColor,
    initialLayerKind: oneOf(source.initialLayerKind, ['raster', 'vector'], fallback.initialLayerKind),
    multiPage: typeof source.multiPage === 'boolean' ? source.multiPage : fallback.multiPage,
    pageCount: inRange(source.pageCount, 1, MAX_PAGES) && Number.isInteger(source.pageCount)
      ? source.pageCount
      : fallback.pageCount,
    mangaGuides: typeof source.mangaGuides === 'boolean' ? source.mangaGuides : fallback.mangaGuides,
    manga: sanitizeMangaSettings(source.manga),
  };
}

// ---- トンボ・枠ガイド ----

export const MANGA_GUIDE_LAYER_NAME = 'トンボ・枠ガイド';
export const MANGA_GUIDE_COLOR = '#00a8e8';
/** ノド(綴じ側)の帯の太さ。用紙の長辺に対する比。プレビューとガイドレイヤーで共通。 */
export const SPINE_WIDTH_RATIO = 0.012;
const CROP_MARK_MM = 10;

export interface GuideRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 水平か垂直の線分。 */
export interface GuideLine {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

export interface MangaGuideGeometry {
  readonly bleed: GuideRect;
  readonly trim: GuideRect;
  readonly inner: GuideRect;
  readonly marks: readonly GuideLine[];
}

/**
 * 用紙(px)の中央に置く裁ち落とし枠・仕上がり枠・基本枠と四隅トンボ。
 * プレビューの SVG とガイドレイヤーの画素の両方がこれを使う。
 */
export function mangaGuideGeometry(
  widthPx: number, heightPx: number, dpi: number, manga: MangaSettings,
): MangaGuideGeometry {
  const px = (mm: number) => Math.round((mm * dpi) / PER_INCH.mm);
  const centred = (widthMm: number, heightMm: number): GuideRect => {
    const width = px(widthMm);
    const height = px(heightMm);
    return { x: Math.round((widthPx - width) / 2), y: Math.round((heightPx - height) / 2), width, height };
  };
  const bleed = centred(manga.trimWidth + manga.bleed * 2, manga.trimHeight + manga.bleed * 2);
  const trim = centred(manga.trimWidth, manga.trimHeight);
  const inner = centred(manga.innerWidth, manga.innerHeight);

  // 1 軸分のトンボ。裁ち落としの外に余白があればそこへ、無ければ(用紙 = 裁ち落とし寸法)
  // 仕上がり線の延長を裁ち落とし幅の中に引く。用紙に入らない側は引かない。
  const axis = (
    far: boolean, trimStart: number, trimSize: number, bleedStart: number, bleedSize: number, limit: number,
  ) => {
    const cross = far ? trimStart + trimSize : trimStart;
    const bleedCross = far ? bleedStart + bleedSize : bleedStart;
    const outside = far ? bleedCross < limit : bleedCross > 0;
    const from = outside ? bleedCross : cross;
    const to = Math.min(limit, Math.max(0, from + (far ? 1 : -1) * px(CROP_MARK_MM)));
    return { cross, bleedCross, outside, from, to, visible: from > 0 && from < limit };
  };
  const marks: GuideLine[] = [];
  for (const right of [false, true]) {
    for (const bottom of [false, true]) {
      const h = axis(right, trim.x, trim.width, bleed.x, bleed.width, widthPx);
      const v = axis(bottom, trim.y, trim.height, bleed.y, bleed.height, heightPx);
      if (h.visible) {
        for (const y of h.outside ? [v.cross, v.bleedCross] : [v.cross]) marks.push({ x1: h.from, y1: y, x2: h.to, y2: y });
      }
      if (v.visible) {
        for (const x of v.outside ? [h.cross, h.bleedCross] : [h.cross]) marks.push({ x1: x, y1: v.from, x2: x, y2: v.to });
      }
    }
  }
  return { bleed, trim, inner, marks };
}

const otherSide = (side: PageSide): PageSide => (side === 'left' ? 'right' : 'left');

/** pageIndex(0 始まり)のページが見開きの左右どちらか。開始ページから交互になる。 */
export function pageSide(startPage: PageSide, pageIndex: number): PageSide {
  return pageIndex % 2 === 0 ? startPage : otherSide(startPage);
}

/**
 * ノド(綴じ目)が来る用紙の辺。見開きの内側なので、左ページは右辺、右ページは左辺。
 * 左右は開始ページから交互に決まる。綴じ方向は見開き内の読み順を変えるだけで、この辺は変えない
 * (綴じ方向はガイドレイヤー名とプレビューの表示に残す)。
 */
export function spineSide(startPage: PageSide, pageIndex: number): PageSide {
  return otherSide(pageSide(startPage, pageIndex));
}

/** ロックしたラスターレイヤーに線を直接書く(Canvas2D を使わないので headless でも同じ結果)。 */
function createMangaGuideLayer(
  width: number, height: number, dpi: number, manga: MangaSettings, pageIndex: number,
): Layer {
  const binding = optionLabel(BINDING_OPTIONS, manga.binding);
  const layer = createRasterLayer(width, height, `${MANGA_GUIDE_LAYER_NAME}（${binding}）`);
  const pixels = layer.pixels!;
  const { r, g, b, a } = hexToRgba(MANGA_GUIDE_COLOR);
  const fill = (x: number, y: number, w: number, h: number) => {
    for (let row = Math.max(0, y); row < Math.min(height, y + h); row++) {
      for (let col = Math.max(0, x); col < Math.min(width, x + w); col++) {
        pixels.set([r, g, b, a], (row * width + col) * 4);
      }
    }
  };
  const box = (rect: GuideRect, t: number) => {
    fill(rect.x, rect.y, rect.width, t);
    fill(rect.x, rect.y + rect.height - t, rect.width, t);
    fill(rect.x, rect.y, t, rect.height);
    fill(rect.x + rect.width - t, rect.y, t, rect.height);
  };
  const line = Math.min(4, Math.max(1, Math.round(dpi / 150)));
  const geometry = mangaGuideGeometry(width, height, dpi, manga);
  box(geometry.bleed, line);
  box(geometry.trim, line);
  box(geometry.inner, line);
  for (const { x1, y1, x2, y2 } of geometry.marks) {
    // 太さは枠と同じく内側(用紙の中心寄り)へ取り、枠の線と一直線にする。
    if (y1 === y2) fill(Math.min(x1, x2), y1 <= height / 2 ? y1 : y1 - line, Math.abs(x2 - x1), line);
    else fill(x1 <= width / 2 ? x1 : x1 - line, Math.min(y1, y2), line, Math.abs(y2 - y1));
  }
  const spine = Math.max(1, Math.round(Math.max(width, height) * SPINE_WIDTH_RATIO));
  fill(spineSide(manga.startPage, pageIndex) === 'right' ? width - spine : 0, 0, spine, height);
  return { ...layer, locked: true, opacity: 0.75 };
}

// ---- 組み立て ----

export interface NewDocSpec {
  readonly name: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly dpi: number;
  readonly paperMode: PaperMode;
  readonly customPaperColor: string;
  readonly initialLayerKind: InitialLayerKind;
  readonly multiPage: boolean;
  readonly pageCount: number;
  /** 指定するとトンボ・枠ガイドのレイヤーを足す。 */
  readonly manga?: MangaSettings;
}

function paperFill(spec: NewDocSpec): RGBA | null {
  if (spec.paperMode === 'transparent') return null;
  if (spec.paperMode === 'white') return { r: 255, g: 255, b: 255, a: 255 };
  if (spec.paperMode === 'black') return { r: 0, g: 0, b: 0, a: 255 };
  return hexToRgba(spec.customPaperColor);
}

/** 表現色の設定値 → レイヤー属性の値。 */
const LAYER_EXPRESSION: Readonly<Record<ExpressionColor, NonNullable<Layer['expressionColor']>>> = {
  mono: 'monochrome', gray: 'gray', color: 'color',
};

/** 画素を確保する前に呼ぶ。上限超過は確保や保存で落ちるので作らせない。 */
function assertWithinMemory(spec: NewDocSpec, pageCount: number) {
  const width = toPixels(spec.widthPx, 'px', spec.dpi);
  const height = toPixels(spec.heightPx, 'px', spec.dpi);
  const layers = rasterLayerCount(spec.paperMode, Boolean(spec.manga));
  if (isOverMemoryLimit(width, height, layers, pageCount)) throw new Error(MEMORY_LIMIT_MESSAGE);
}

/** 1 ページ分。下から「用紙」(透過なら無し)、「レイヤー 1」、漫画原稿ならガイド。選択は「レイヤー 1」。 */
export function buildNewDocument(spec: NewDocSpec): PaintDocument {
  assertWithinMemory(spec, 1);
  return buildPage(spec, 0);
}

function buildPage(spec: NewDocSpec, pageIndex: number): PaintDocument {
  const width = toPixels(spec.widthPx, 'px', spec.dpi);
  const height = toPixels(spec.heightPx, 'px', spec.dpi);
  const dpi = positive(spec.dpi) ? spec.dpi : DEFAULT_NEW_DOC_FORM.dpi;
  const paper = paperFill(spec);
  const drawing = spec.initialLayerKind === 'vector'
    ? createVectorLayer(width, height, createVectorLayerData(), 'レイヤー 1')
    : createRasterLayer(width, height, 'レイヤー 1');
  if (spec.manga) drawing.expressionColor = LAYER_EXPRESSION[spec.manga.expressionColor];
  return {
    // createDocument の既定レイヤーは差し替えるので、1×1 で作って大きな画素の二重確保を避ける。
    ...createDocument(1, 1, spec.name.trim() || '無題', dpi),
    width,
    height,
    layers: [
      ...(paper ? [createRasterLayer(width, height, '用紙', paper)] : []),
      drawing,
      ...(spec.manga ? [createMangaGuideLayer(width, height, dpi, spec.manga, pageIndex)] : []),
    ],
    activeLayerId: drawing.id,
  };
}

/**
 * 全ページが同じ寸法・用紙・初期レイヤーの作品。先頭ページがアクティブ。
 * 漫画原稿の複数ページは「1P（左）」のようにページ番号と左右を名前にし、作品名は入力値を保つ。
 */
export function buildNewBook(spec: NewDocSpec): PaintBook {
  const count = spec.multiPage && positive(spec.pageCount)
    ? Math.min(MAX_PAGES, Math.max(1, Math.floor(spec.pageCount)))
    : 1;
  assertWithinMemory(spec, count);
  const pages = Array.from({ length: count }, (_, index) => {
    const page = buildPage(spec, index);
    if (!spec.manga || count === 1) return page;
    const side = pageSide(spec.manga.startPage, index) === 'left' ? '左' : '右';
    return { ...page, name: `${index + 1}P（${side}）` };
  });
  return { ...createPaintBook(pages[0]), name: spec.name.trim() || '無題', pages };
}
