/**
 * 部分太く/細く(局所線幅調整)。線幅は変えず、影響範囲内の制御点の筆圧だけを動かす。
 * 筆圧は制御点間で線形補間されるので、範囲の中心と境界に制御点を足して変化を範囲の周辺に閉じ込める。
 * DOM 非依存。
 */
import type { PathPoint, VectorLayerData, VectorSubpath } from '../types';
import { adjustVectorPointWidth } from './pressure-vector';
import { addControlPoint } from './vector-correction';

/** 範囲外の隣の点がこの倍率より遠ければ、境界に固定点を足す。 */
const ANCHOR_REACH = 1.25;

const distance = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

/** 区間 a→b 上の位置(path.ts と同じく、out と in が両方ある区間だけ 3 次ベジェ)。 */
function pointOn(a: PathPoint, b: PathPoint, t: number): { x: number; y: number } {
  if (a.outX === undefined || a.outY === undefined || b.inX === undefined || b.inY === undefined) {
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  }
  const m = 1 - t;
  return {
    x: m * m * m * a.x + 3 * m * m * t * a.outX + 3 * m * t * t * b.inX + t * t * t * b.x,
    y: m * m * m * a.y + 3 * m * m * t * a.outY + 3 * m * t * t * b.inY + t * t * t * b.y,
  };
}

const insertAt = (sp: VectorSubpath, x: number, y: number, maxDist: number): VectorSubpath => (
  addControlPoint({ subpaths: [sp] }, x, y, maxDist).subpaths[0]
);

/** 線が範囲を通るのに中心付近に制御点が無ければ 1 点足す。 */
function insertCenter(sp: VectorSubpath, center: { x: number; y: number }, radius: number): VectorSubpath {
  const next = insertAt(sp, center.x, center.y, radius);
  if (next === sp) return sp;
  const before = sp.path.points;
  const added = next.path.points.find((p, i) => p.x !== before[i]?.x || p.y !== before[i]?.y);
  if (!added) return sp;
  const covered = before.some((p) => distance(p, center) < radius)
    && before.some((p) => distance(p, added) < radius / 4);
  return covered ? sp : next;
}

/** 範囲の内から遠い外へ出る区間は、境界に固定点を足す。 */
function anchorBoundary(sp: VectorSubpath, center: { x: number; y: number }, radius: number): VectorSubpath {
  const { points, closed } = sp.path;
  const targets: { x: number; y: number }[] = [];
  const count = closed ? points.length : points.length - 1;
  for (let i = 0; i < count; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const aInside = distance(a, center) < radius;
    if (aInside === (distance(b, center) < radius)) continue;
    if (distance(aInside ? b : a, center) <= radius * ANCHOR_REACH) continue;
    const fromInside = (t: number) => pointOn(a, b, aInside ? t : 1 - t);
    let inside = 0;
    let outside = 1;
    for (let k = 0; k < 40; k += 1) {
      const mid = (inside + outside) / 2;
      if (distance(fromInside(mid), center) < radius) inside = mid;
      else outside = mid;
    }
    targets.push(fromInside(outside));
  }
  return targets.reduce((current, t) => insertAt(current, t.x, t.y, 0.5), sp);
}

/**
 * (x, y) から radius 以内の線だけを太く/細くする。stepPx は 1 回の適用で中心の線幅が変わる目安(px)。
 * 変化が無ければ data をそのまま返し、制御点も増やさない。
 */
export function adjustLocalLineWidth(
  data: VectorLayerData,
  x: number,
  y: number,
  radius: number,
  mode: 'thicken' | 'narrow',
  stepPx: number,
): VectorLayerData {
  if (!(radius > 0) || !Number.isFinite(x + y + radius)) return data;
  const center = { x, y };
  let changed = false;
  const subpaths = data.subpaths.map((sp) => {
    if (!sp.stroke || !(sp.stroke.width > 0) || sp.path.points.length < 2) return sp;
    const prepared = { subpaths: [anchorBoundary(insertCenter(sp, center, radius), center, radius)] };
    const amount = Math.max(0.05, Math.min(0.5, stepPx / sp.stroke.width));
    const next = adjustVectorPointWidth(prepared, x, y, radius, mode, amount);
    if (next === prepared) return sp;
    changed = true;
    return next.subpaths[0];
  });
  return changed ? { subpaths } : data;
}
