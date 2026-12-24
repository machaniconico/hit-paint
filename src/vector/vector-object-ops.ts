import type { PathPoint, VectorLayerData } from '../types';
import { distanceToSegmentSquared, flattenPath } from './path';
import { applyMatrixToPath, translationMat, type Mat2x3 } from './path-transform';
import { createVectorLayerData } from './vector-layer';

type Indices = readonly number[];

export function hitTestSubpath(data: VectorLayerData, x: number, y: number, radius: number): number | null {
  if (!(radius >= 0)) return null;
  let best = Infinity;
  let hit: number | null = null;
  data.subpaths.forEach(({ path, stroke }, si) => {
    const limit = (radius + (stroke?.width ?? 0) / 2) ** 2;
    const line = flattenPath(path);
    for (let i = 0; i < line.length; i++) {
      const d = distanceToSegmentSquared(x, y, line[i - 1] ?? line[i], line[i]);
      if (d <= limit && d <= best) {
        best = d;
        hit = si;
      }
    }
  });
  return hit;
}

export function computeSubpathsBounds(data: VectorLayerData, indices: Indices) {
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
  for (const i of indices) {
    const sp = data.subpaths[i];
    if (!sp) continue;
    for (const p of flattenPath(sp.path)) {
      x = Math.min(x, p.x);
      y = Math.min(y, p.y);
      right = Math.max(right, p.x);
      bottom = Math.max(bottom, p.y);
    }
  }
  return Number.isFinite(x + y + right + bottom)
    ? { x, y, width: right - x, height: bottom - y, cx: (x + right) / 2, cy: (y + bottom) / 2 }
    : null;
}

export function transformSubpaths(data: VectorLayerData, indices: Indices, mat: Mat2x3): VectorLayerData {
  const selected = new Set(indices);
  if (!indices.some(i => data.subpaths[i]) || !mat.every(Number.isFinite)) return data;
  return { subpaths: data.subpaths.map((sp, i) => selected.has(i)
    ? { ...sp, path: applyMatrixToPath(sp.path, mat) } : sp) };
}

export function translateSubpaths(data: VectorLayerData, indices: Indices, dx: number, dy: number) {
  return transformSubpaths(data, indices, translationMat(dx, dy));
}

export function duplicateSubpaths(data: VectorLayerData, indices: Indices, offsetX = 12, offsetY = 12) {
  const selected = new Set(indices);
  const copies = createVectorLayerData({ subpaths: data.subpaths.filter((_, i) => selected.has(i)) });
  const duplicatedIndices = copies.subpaths.map((_, i) => data.subpaths.length + i);
  const mat = translationMat(offsetX, offsetY);
  for (const sp of copies.subpaths) sp.path = applyMatrixToPath(sp.path, mat);
  return {
    data: copies.subpaths.length ? { subpaths: [...data.subpaths, ...copies.subpaths] } : data,
    duplicatedIndices,
  };
}

export function deleteSubpaths(data: VectorLayerData, indices: Indices): VectorLayerData {
  const selected = new Set(indices);
  const subpaths = data.subpaths.filter((_, i) => !selected.has(i));
  return subpaths.length === data.subpaths.length ? data : { subpaths };
}

/** ハンドルが無い、または in/out が一直線でない点は角として描く。 */
export function isCornerPoint(p: PathPoint): boolean {
  const hasIn = p.inX !== undefined && p.inY !== undefined;
  const hasOut = p.outX !== undefined && p.outY !== undefined;
  const ix = hasIn ? p.x - p.inX! : 0;
  const iy = hasIn ? p.y - p.inY! : 0;
  const ox = hasOut ? p.outX! - p.x : 0;
  const oy = hasOut ? p.outY! - p.y : 0;
  const inLen = Math.hypot(ix, iy);
  const outLen = Math.hypot(ox, oy);
  if (inLen < 1e-6 && outLen < 1e-6) return true;
  if (inLen < 1e-6 || outLen < 1e-6) return false;
  return (ix * ox + iy * oy) / (inLen * outLen) < 0.995;
}

export function moveBezierHandle(
  data: VectorLayerData, si: number, pi: number, handle: 'in' | 'out', x: number, y: number,
  opts: { breakSymmetry?: boolean; snapAngleDeg?: number } = {},
): VectorLayerData {
  const sp = data.subpaths[si];
  const p = sp?.path.points[pi];
  if (!p || !Number.isFinite(x + y)) return data;
  const length = Math.hypot(x - p.x, y - p.y);
  const step = (opts.snapAngleDeg ?? 0) * Math.PI / 180;
  if (step > 0 && Number.isFinite(step)) {
    const angle = Math.round(Math.atan2(y - p.y, x - p.x) / step) * step;
    x = p.x + length * Math.cos(angle);
    y = p.y + length * Math.sin(angle);
  }
  const points = sp.path.points.slice();
  const next = { ...p };
  points[pi] = next;
  function set(side: 'in' | 'out', hx: number, hy: number) {
    next[`${side}X`] = hx;
    next[`${side}Y`] = hy;
    // 曲線化に必要な隣の制御点がなければ、そのアンカー上に置く。
    const n = points.length;
    const j = pi + (side === 'out' ? 1 : -1);
    const index = sp.path.closed ? (j + n) % n : j;
    const q = points[index];
    const pair = side === 'out' ? 'in' : 'out';
    if (q && index !== pi && q[`${pair}X`] === undefined) {
      points[index] = { ...q, [`${pair}X`]: q.x, [`${pair}Y`]: q.y };
    }
  }
  set(handle, x, y);
  if (!opts.breakSymmetry && !isCornerPoint(p) && length > 0) {
    const other = handle === 'out' ? 'in' : 'out';
    const ox = p[`${other}X`], oy = p[`${other}Y`];
    const ratio = ox === undefined || oy === undefined ? 1 : Math.hypot(ox - p.x, oy - p.y) / length;
    set(other, p.x - ratio * (x - p.x), p.y - ratio * (y - p.y));
  }
  const subpaths = data.subpaths.slice();
  subpaths[si] = { ...sp, path: { ...sp.path, points } };
  return { subpaths };
}
