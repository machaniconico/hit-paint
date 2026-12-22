import type { Layer, RGBA } from '../types';
import { clamp01 } from '../core/pixel-utils';
import {
  rasterizeDashedStroke,
  rasterizeFill,
  rasterizeStroke,
  type PathPoint,
  type VectorPath,
} from './path';

export type { PathPoint, VectorPath } from './path';

import type { VectorLayerData, VectorStroke, VectorSubpath } from '../types';

export type { VectorLayerData, VectorStroke, VectorSubpath } from '../types';

export type VectorRasterLayer = Layer & {
  kind: 'raster';
  vectorData?: VectorLayerData;
};

declare module '../types' {
  interface Layer {
    /** これを持つ raster レイヤーは vectorData から pixels を再生成できる再編集ベクターレイヤー。 */
    vectorData?: VectorLayerData;
  }
}

const DEFAULT_VECTOR_LAYER_DATA: VectorLayerData = {
  subpaths: [],
};

function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return v;
}

function wholePx(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.floor(v);
}

function cloneColor(color: RGBA): RGBA {
  return { ...color };
}

function clonePoint(point: PathPoint): PathPoint {
  return { ...point };
}

function clonePath(path: VectorPath): VectorPath {
  return {
    closed: path.closed,
    points: path.points.map(clonePoint),
  };
}

function cloneStroke(stroke: VectorStroke): VectorStroke {
  return {
    ...stroke,
    color: cloneColor(stroke.color),
    dash: stroke.dash ? [...stroke.dash] : undefined,
    dashArray: stroke.dashArray ? [...stroke.dashArray] : undefined,
  };
}

function cloneSubpath(subpath: VectorSubpath): VectorSubpath {
  return {
    path: clonePath(subpath.path),
    fill: subpath.fill ? cloneColor(subpath.fill) : subpath.fill,
    stroke: subpath.stroke ? cloneStroke(subpath.stroke) : subpath.stroke,
  };
}

function sourceOver(
  pixels: Uint8ClampedArray,
  i: number,
  color: RGBA,
  coverage: number,
): void {
  const srcA = clamp01((clampByte(color.a) / 255) * coverage);
  if (srcA <= 0) return;

  const dstA = pixels[i + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);

  const dstScale = dstA * (1 - srcA);
  pixels[i] = (clampByte(color.r) * srcA + pixels[i] * dstScale) / outA;
  pixels[i + 1] = (clampByte(color.g) * srcA + pixels[i + 1] * dstScale) / outA;
  pixels[i + 2] = (clampByte(color.b) * srcA + pixels[i + 2] * dstScale) / outA;
  pixels[i + 3] = outA * 255;
}

/**
 * パスの外接矩形(+pad)だけの被覆マスクを作って合成する。用紙全面のマスクを subpath ごとに
 * 確保すると、大きな原稿 × 多数のパスで秒単位の停止になる。整数の平行移動なので被覆は変わらない。
 */
function compositeLocal(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  path: VectorPath,
  pad: number,
  color: RGBA,
  coverageOf: (local: VectorPath, w: number, h: number) => Uint8ClampedArray,
): void {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  // ベジェは制御点の凸包に収まる。比較は NaN を無視する。
  for (const p of path.points) {
    for (const x of [p.x, p.inX!, p.outX!]) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
    for (const y of [p.y, p.inY!, p.outY!]) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const left = Math.max(0, Math.floor(minX - pad));
  const top = Math.max(0, Math.floor(minY - pad));
  const w = Math.min(width, Math.ceil(maxX + pad)) - left;
  const h = Math.min(height, Math.ceil(maxY + pad)) - top;
  if (!(w > 0 && h > 0)) return;

  const shift = (v: number | undefined, by: number) => (v === undefined ? v : v - by);
  const coverage = coverageOf({
    closed: path.closed,
    points: path.points.map((p) => ({
      ...p,
      x: p.x - left,
      y: p.y - top,
      inX: shift(p.inX, left),
      inY: shift(p.inY, top),
      outX: shift(p.outX, left),
      outY: shift(p.outY, top),
    })),
  }, w, h);
  for (let i = 0; i < coverage.length; i++) {
    if (coverage[i]) sourceOver(pixels, ((top + ((i / w) | 0)) * width + left + (i % w)) * 4, color, coverage[i] / 255);
  }
}

function applyAlphaMask(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  mask: Uint8ClampedArray,
): void {
  const total = width * height;

  for (let p = 0; p < total; p++) {
    const coverage = (mask[p] ?? 0) / 255;
    const i = p * 4;
    pixels[i + 3] = pixels[i + 3] * coverage;
  }
}

function strokeDash(stroke: VectorStroke): number[] | undefined {
  return stroke.dashArray ?? stroke.dash;
}

/** 点ごとの筆圧/不透明度を持つストロークの被覆を返す実装(遅延チャンクが登録する)。 */
export type PressureStrokeMask = (path: VectorPath, stroke: VectorStroke, w: number, h: number) => Uint8ClampedArray;

export let pressureOutline: ((path: VectorPath, stroke: VectorStroke) => VectorPath[] | undefined) | undefined;
let pressureStrokeMask: PressureStrokeMask | undefined;

/**
 * 筆圧ストローク実装を登録する。実装本体(ベジェ・弧長補間・破線)は初期 JS 予算を守るため
 * 遅延チャンク vector/pressure-vector に置き、その読み込み時にここへ登録される。
 * ベクターレイヤーを編集する UI(ActiveLayerInspectors / ExStudioDock)はこのモジュールを読み込む。
 */
export function setPressureStrokeMask(fn: PressureStrokeMask | undefined, outline?: typeof pressureOutline): void {
  pressureOutline = outline;
  pressureStrokeMask = fn;
}

export function createVectorLayerData(partial: Partial<VectorLayerData> = {}): VectorLayerData {
  const subpaths = partial.subpaths ?? DEFAULT_VECTOR_LAYER_DATA.subpaths;

  return {
    subpaths: subpaths.map(cloneSubpath),
  };
}

export function updateVectorLayerData(data: VectorLayerData, patch: Partial<VectorLayerData>): VectorLayerData {
  const subpaths = patch.subpaths ?? data.subpaths;

  return {
    ...data,
    ...patch,
    subpaths: subpaths.map(cloneSubpath),
  };
}

export function addSubpath(data: VectorLayerData, subpath: VectorSubpath): VectorLayerData {
  return {
    ...data,
    subpaths: [...data.subpaths.map(cloneSubpath), cloneSubpath(subpath)],
  };
}

/**
 * ベクターレイヤーを RGBA へ再ラスタライズする(製品経路の入口)。
 * subpaths の順に各パスの fill → stroke を合成する。筆圧/不透明度付きのパスは登録済みの筆圧実装を使う。
 */
export function rasterizeVectorLayer(
  data: VectorLayerData,
  w: number,
  h: number,
  mask?: Uint8ClampedArray | null,
): Uint8ClampedArray {
  const width = wholePx(w);
  const height = wholePx(h);
  const pixels = new Uint8ClampedArray(width * height * 4);
  if (width <= 0 || height <= 0 || data.subpaths.length === 0) return pixels;

  for (const subpath of data.subpaths) {
    const path = subpath.path;
    if (path.points.length === 0) continue;

    if (subpath.fill && path.closed) {
      compositeLocal(pixels, width, height, path, 1, subpath.fill, rasterizeFill);
    }

    const { stroke } = subpath;
    // 全点 opacity 0 の線は筆圧実装の読込前後どちらでも描かない
    if (stroke && path.points.some((p) => p.opacity !== 0)) {
      const dash = strokeDash(stroke);
      // 筆圧/不透明度付きの点を含むパスは登録済み実装へ(同じ subpath 順・fill の後に合成)。
      const pressured = pressureStrokeMask && (stroke.brushTip || stroke.lineCap || stroke.lineJoin
        || path.points.some((p) => p.pressure !== undefined || p.opacity !== undefined))
        ? pressureStrokeMask
        : undefined;
      // 筆圧は半径の倍率(最大 16)。
      const scale = pressured ? path.points.reduce((max, p) => (p.pressure! > max ? Math.min(16, p.pressure!) : max), 1) : 1;
      const reach = stroke.lineJoin === 'miter' ? 5 : stroke.lineCap === 'square' || stroke.brushTip ? 2 : 1;
      compositeLocal(pixels, width, height, path, (stroke.width / 2) * scale * reach + 2, stroke.color, (local, lw, lh) => (
        pressured
          ? pressured(local, stroke, lw, lh)
          : dash !== undefined
          ? rasterizeDashedStroke(local, lw, lh, stroke.width, dash, stroke.dashOffset)
          : rasterizeStroke(local, lw, lh, stroke.width)
      ));
    }
  }

  if (mask) applyAlphaMask(pixels, width, height, mask);
  return pixels;
}
