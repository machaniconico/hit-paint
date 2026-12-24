/**
 * HIT Paint — 選択ツール
 *
 * 選択範囲の生成・操作ユーティリティ。
 * Selection.mask は 0=未選択 / 255=完全選択 の 8-bit グレースケール（幅×高さ）。
 */

import type { Selection } from '../types';

// ---------------------------------------------------------------------------
// ヘルパー
// ---------------------------------------------------------------------------

function makeMask(width: number, height: number, fill = 0): Uint8ClampedArray {
  const mask = new Uint8ClampedArray(width * height);
  if (fill !== 0) mask.fill(fill);
  return mask;
}

export function cloneSelection(sel: Selection): Selection {
  return {
    mask: new Uint8ClampedArray(sel.mask),
    width: sel.width,
    height: sel.height,
  };
}

function normalizeRadius(radius: number): number {
  if (!Number.isFinite(radius) || radius <= 0) return 0;
  return Math.floor(radius);
}

// ---------------------------------------------------------------------------
// 全選択
// ---------------------------------------------------------------------------

/** キャンバス全体を選択する。 */
export function selectAll(width: number, height: number): Selection {
  return { mask: makeMask(width, height, 255), width, height };
}

// ---------------------------------------------------------------------------
// 矩形選択
// ---------------------------------------------------------------------------

/**
 * 矩形選択。(x0,y0)-(x1,y1) の内側を 255、外側を 0 にする。
 * 座標は正規化（順序不問）される。
 */
export function rectSelection(
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): Selection {
  const mask = makeMask(width, height);
  const left = Math.max(0, Math.min(x0, x1));
  const top = Math.max(0, Math.min(y0, y1));
  const right = Math.min(width, Math.max(x0, x1));
  const bottom = Math.min(height, Math.max(y0, y1));

  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      mask[y * width + x] = 255;
    }
  }
  return { mask, width, height };
}

// ---------------------------------------------------------------------------
// ラッソ（多角形）選択 — 偶奇ルール
// ---------------------------------------------------------------------------

/**
 * 多角形の頂点リストからラッソ選択を生成する。
 * 偶奇ルール（even-odd）でポリゴン内側のピクセルを 255 にする。
 *
 * アルゴリズム: 各ピクセルの中心 (px+0.5, py+0.5) から右方向へ
 * 水平レイを飛ばし、ポリゴン辺との交差回数が奇数なら内側と判定する。
 */
export function lassoSelection(
  width: number,
  height: number,
  points: { x: number; y: number }[],
): Selection {
  const mask = makeMask(width, height);
  if (points.length < 3) return { mask, width, height };

  if (!Number.isInteger(width) || !Number.isInteger(height) || !isSafeGeometry(points)) {
    return lassoSelectionLegacy(mask, width, height, points);
  }

  const n = points.length;
  const edges: ScanEdge[] = [];

  for (let i = 0; i < n; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    const ay = a.y;
    const by = b.y;
    const minY = ay < by ? ay : by;
    const maxY = ay < by ? by : ay;
    const first = Math.ceil(minY - 0.5);
    const last = Math.ceil(maxY - 0.5);
    if (last <= 0 || first >= height) continue;
    edges.push({ ax: a.x, ay, bx: b.x, by, first, last });
  }

  edges.sort((p, q) => p.first - q.first);

  const xs: number[] = [];
  const active: ScanEdge[] = [];
  let next = 0;
  let startRow = 0;
  if (edges.length > 0) {
    startRow = edges[0].first;
    if (startRow < 0) startRow = 0;
  } else {
    startRow = height;
  }

  for (let py = startRow; py < height; py++) {
    while (next < edges.length && edges[next].first <= py) {
      const edge = edges[next++];
      if (edge.last > py) active.push(edge);
    }

    const cy = py + 0.5;
    xs.length = 0;
    let write = 0;
    for (let read = 0; read < active.length; read++) {
      const edge = active[read];
      if (edge.last <= py) continue;
      active[write++] = edge;
      const t = (cy - edge.ay) / (edge.by - edge.ay);
      xs.push(edge.ax + t * (edge.bx - edge.ax));
    }
    active.length = write;

    if (xs.length === 0) {
      if (next >= edges.length) break;
      const nextStart = edges[next].first;
      if (nextStart > py) py = nextStart - 1;
      continue;
    }
    xs.sort((p, q) => p - q);

    const rowOffset = py * width;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const startX = Math.max(0, Math.ceil(xs[k]));
      const endX = Math.min(width, Math.ceil(xs[k + 1]));
      if (startX < endX) {
        mask.fill(255, rowOffset + startX, rowOffset + endX);
      }
    }
  }

  return { mask, width, height };
}

interface ScanEdge {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  first: number;
  last: number;
}

function isSafeGeometry(points: { x: number; y: number }[]): boolean {
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    if (
      !Number.isFinite(a.x) ||
      !Number.isFinite(a.y) ||
      !Number.isFinite(b.x) ||
      !Number.isFinite(b.y) ||
      !Number.isFinite(b.x - a.x) ||
      !Number.isFinite(b.y - a.y)
    ) {
      return false;
    }
  }
  return true;
}

function lassoSelectionLegacy(
  mask: Uint8ClampedArray,
  width: number,
  height: number,
  points: { x: number; y: number }[],
): Selection {
  const n = points.length;

  for (let py = 0; py < height; py++) {
    const cy = py + 0.5;

    const xs: number[] = [];
    for (let i = 0; i < n; i++) {
      const a = points[i];
      const b = points[(i + 1) % n];
      const ay = a.y;
      const by = b.y;
      if ((ay <= cy && by > cy) || (by <= cy && ay > cy)) {
        const t = (cy - ay) / (by - ay);
        xs.push(a.x + t * (b.x - a.x));
      }
    }
    xs.sort((p, q) => p - q);

    for (let k = 0; k + 1 < xs.length; k += 2) {
      const startX = Math.max(0, Math.ceil(xs[k]));
      const endX = Math.min(width, Math.ceil(xs[k + 1]));
      for (let px = startX; px < endX; px++) {
        mask[py * width + px] = 255;
      }
    }
  }
  return { mask, width, height };
}

// ---------------------------------------------------------------------------
// 選択反転
// ---------------------------------------------------------------------------

/** 選択範囲を反転する（255 → 0、0 → 255）。 */
export function invertSelection(sel: Selection): Selection {
  const mask = new Uint8ClampedArray(sel.mask.length);
  for (let i = 0; i < mask.length; i++) {
    mask[i] = 255 - sel.mask[i];
  }
  return { mask, width: sel.width, height: sel.height };
}

// ---------------------------------------------------------------------------
// 選択範囲の精製
// ---------------------------------------------------------------------------

// A disk is a stack of horizontal spans. Sliding extrema keep the cost
// linear in radius, even on large, empty areas of a soft mask.
function morphology(sel: Selection, radius: number, grow: boolean): Selection {
  const { width, height, mask: src } = sel;
  const r = normalizeRadius(radius);
  if (!r) return cloneSelection(sel);
  const mask = makeMask(width, height, grow ? 0 : 255);
  const queue = new Int32Array(width);
  const limit = Math.min(height - 1, r);
  for (let dy = -limit; dy <= limit; dy++) {
    const span = r === 1 ? 1 : Math.floor(Math.sqrt(r * r - dy * dy));
    for (let y = Math.max(0, -dy); y < Math.min(height, height - dy); y++) {
      const row = (y + dy) * width;
      let head = 0, tail = 0, right = 0;
      for (let x = 0; x < width; x++) {
        while (right < width && right <= x + span) {
          const v = src[row + right];
          while (head < tail && (grow ? src[row + queue[tail - 1]] <= v : src[row + queue[tail - 1]] >= v)) tail--;
          queue[tail++] = right++;
        }
        if (queue[head] < x - span) head++;
        const i = y * width + x;
        const v = src[row + queue[head]];
        mask[i] = grow ? Math.max(mask[i], v)
          : x < r || y < r || x + r >= width || y + r >= height ? 0 : Math.min(mask[i], v);
      }
    }
  }
  return { width, height, mask };
}

export const growSelection = (sel: Selection, radius: number) => morphology(sel, radius, true);
export const shrinkSelection = (sel: Selection, radius: number) => morphology(sel, radius, false);

/** Three separable box passes, with zero coverage beyond the canvas. */
export function featherSelection(sel: Selection, radius: number): Selection {
  const r = normalizeRadius(radius);
  if (!r) return cloneSelection(sel);
  const { width, height } = sel;
  const data = Float32Array.from(sel.mask);
  const line = new Float32Array(Math.max(width, height));
  function blur(count: number, length: number, stride: number, step: number) {
    for (let j = 0; j < count; j++) {
      const base = j * step;
      let sum = 0;
      for (let i = 0; i < length; i++) {
        line[i] = data[base + i * stride];
        if (i < r) sum += line[i];
      }
      for (let i = 0; i < length; i++) {
        if (i + r < length) sum += line[i + r];
        if (i > r) sum -= line[i - r - 1];
        data[base + i * stride] = sum / (2 * r + 1);
      }
    }
  }
  for (let pass = 0; pass < 3; pass++) {
    blur(height, width, 1, width);
    blur(width, height, width, 1);
  }
  return { width, height, mask: new Uint8ClampedArray(data) };
}

// ---------------------------------------------------------------------------
// 選択範囲の合成
// ---------------------------------------------------------------------------

export type SelectionCombineMode = import('../types').SelectionToolOptions['mode'];

/** 2 つの選択範囲を指定モードで合成する。 */
export function combineSelection(
  a: Selection,
  b: Selection,
  mode: SelectionCombineMode,
): Selection {
  if (a.width !== b.width || a.height !== b.height) {
    return cloneSelection(a);
  }

  if (mode === 'replace') {
    return cloneSelection(b);
  }

  const mask = makeMask(a.width, a.height);
  for (let i = 0; i < mask.length; i++) {
    const av = a.mask[i];
    const bv = b.mask[i];
    switch (mode) {
      case 'add':
        mask[i] = Math.max(av, bv);
        break;
      case 'subtract':
        mask[i] = Math.min(av, 255 - bv);
        break;
      case 'intersect':
        mask[i] = Math.min(av, bv);
        break;
      default:
        mask[i] = av;
        break;
    }
  }

  return { mask, width: a.width, height: a.height };
}

// ---------------------------------------------------------------------------
// 空判定
// ---------------------------------------------------------------------------

/** 選択範囲が空（すべて 0）かどうかを返す。 */
export function isEmpty(sel: Selection): boolean {
  for (let i = 0; i < sel.mask.length; i++) {
    if (sel.mask[i] > 0) return false;
  }
  return true;
}

export function translateSelection(sel: Selection, dx: number, dy: number): Selection {
  const { width, height } = sel;
  const mask = new Uint8ClampedArray(width * height);
  dx = Math.round(dx);
  dy = Math.round(dy);
  if (Math.abs(dx) < width) {
    for (let y = Math.max(0, -dy); y < Math.min(height, height - dy); y++) {
      const left = y * width + Math.max(0, -dx);
      const right = (y + 1) * width + Math.min(0, -dx);
      mask.set(sel.mask.subarray(left, right), left + dy * width + dx);
    }
  }
  return { width, height, mask };
}

export function selectionFromLayerAlpha(pixels: Uint8ClampedArray, width: number, height: number): Selection {
  const mask = new Uint8ClampedArray(width * height);
  for (let i = 0; i < mask.length; i++) mask[i] = pixels[i * 4 + 3];
  return { width, height, mask };
}

