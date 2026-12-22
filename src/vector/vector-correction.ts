/**
 * Complete CLIP STUDIO PAINT Vector Line Correction Suite (線修正系統完備).
 * Pure headless domain operations (zero DOM dependencies):
 * 1. Control Point Tool: move / add (with interpolated pressure) / delete / toggle smooth↔corner / split line
 * 2. Simplify Vector Line (ベクター線単純化: pressure-preserving Douglas-Peucker + short debris removal)
 * 3. Connect Vector Lines (ベクター線つなぎ: merges nearby open endpoints seamlessly)
 * 4. Apply Vector Taper (入り抜き後付け: arc-length pressure taper on entry/exit)
 * 5. Redraw Vector Line (ベクター線描き直し: replaces matching subpath segment with new stroke)
 * 6. Redraw Vector Line Width (ベクター線幅描き直し: paints new pressure onto existing control points)
 * 7. Restyle Vector Layer (線色・太さ・破線の一括非破壊変更)
 */
import type {
  PathPoint,
  PointerSample,
  RGBA,
  VectorLayerData,
  VectorStroke,
  VectorSubpath,
} from '../types';
import { flattenPath } from './path';

function distSq(ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  return dx * dx + dy * dy;
}

function projectOnSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): { t: number; x: number; y: number; dist: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq <= 1e-12 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const x = ax + dx * t;
  const y = ay + dy * t;
  return { t, x, y, dist: Math.hypot(px - x, py - y) };
}

const arcSteps = 32;

/** ベジェ区間は平坦化した弧長で測る。必要なら分割位置を求めるための累積弧長も記録する。 */
function segmentArcLength(a: PathPoint, b: PathPoint, lengths?: number[]): number {
  if (!isCubicSegment(a, b)) return Math.hypot(b.x - a.x, b.y - a.y);
  let len = 0;
  let prev: { x: number; y: number } = a;
  for (let k = 1; k <= arcSteps; k += 1) {
    const q = cubicAt(a, b, k / arcSteps);
    len += Math.hypot(q.x - prev.x, q.y - prev.y);
    lengths?.push(len);
    prev = q;
  }
  return len;
}

function pathArcLength(pts: readonly PathPoint[], closed: boolean): number {
  let len = 0;
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i += 1) {
    len += segmentArcLength(pts[i], pts[(i + 1) % pts.length]);
  }
  return len;
}

/** 1a. Move a specific control point (and its Bezier handles) by (dx, dy). */
export function moveControlPoint(
  data: VectorLayerData,
  subpathIndex: number,
  pointIndex: number,
  dx: number,
  dy: number,
): VectorLayerData {
  const sp = data.subpaths[subpathIndex];
  if (!sp || !sp.path.points[pointIndex]) return data;
  const subpaths = data.subpaths.map((item, si) => {
    if (si !== subpathIndex) return item;
    const points = item.path.points.map((pt, pi) => {
      if (pi !== pointIndex) return pt;
      return {
        ...pt,
        x: pt.x + dx,
        y: pt.y + dy,
        ...(pt.inX !== undefined ? { inX: pt.inX + dx } : {}),
        ...(pt.inY !== undefined ? { inY: pt.inY + dy } : {}),
        ...(pt.outX !== undefined ? { outX: pt.outX + dx } : {}),
        ...(pt.outY !== undefined ? { outY: pt.outY + dy } : {}),
      };
    });
    return { ...item, path: { ...item.path, points } };
  });
  return { subpaths };
}

type SegmentHit = { t: number; x: number; y: number; dist: number };

/** path.ts と同じ解釈: 区間 a→b は a の out と b の in が両方ある時だけ 3 次ベジェ、それ以外は直線。 */
function hasOutHandle(p: PathPoint): boolean {
  return p.outX !== undefined && p.outY !== undefined;
}

function hasInHandle(p: PathPoint): boolean {
  return p.inX !== undefined && p.inY !== undefined;
}

function isCubicSegment(a: PathPoint, b: PathPoint): boolean {
  return hasOutHandle(a) && hasInHandle(b);
}

/** 制御点の凸包を使い、ベジェ区間から候補の弦までの最大距離を上から抑える。 */
function curveChordError(p: PathPoint, q: PathPoint, a: PathPoint, b: PathPoint): number {
  if (!isCubicSegment(p, q)) return 0;
  return Math.max(
    projectOnSegment(p.outX!, p.outY!, a.x, a.y, b.x, b.y).dist,
    projectOnSegment(q.inX!, q.inY!, a.x, a.y, b.x, b.y).dist,
  );
}

function cubicAt(a: PathPoint, b: PathPoint, t: number): { x: number; y: number } {
  const mt = 1 - t;
  const c1x = a.outX as number;
  const c1y = a.outY as number;
  const c2x = b.inX as number;
  const c2y = b.inY as number;
  return {
    x: mt * mt * mt * a.x + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t * t * t * b.x,
    y: mt * mt * mt * a.y + 3 * mt * mt * t * c1y + 3 * mt * t * t * c2y + t * t * t * b.y,
  };
}

/** 区間上の最近点。ベジェ区間は粗いサンプリング後に三分探索で詰める(弦への投影は使わない)。 */
function nearestOnSegment(px: number, py: number, a: PathPoint, b: PathPoint): SegmentHit {
  if (!isCubicSegment(a, b)) return projectOnSegment(px, py, a.x, a.y, b.x, b.y);
  const steps = 64;
  let bestT = 0;
  let bestD2 = Infinity;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const q = cubicAt(a, b, t);
    const d2 = distSq(q.x, q.y, px, py);
    if (d2 < bestD2) {
      bestD2 = d2;
      bestT = t;
    }
  }
  let lo = Math.max(0, bestT - 1 / steps);
  let hi = Math.min(1, bestT + 1 / steps);
  for (let iter = 0; iter < 60; iter += 1) {
    const m1 = lo + (hi - lo) / 3;
    const m2 = hi - (hi - lo) / 3;
    const q1 = cubicAt(a, b, m1);
    const q2 = cubicAt(a, b, m2);
    if (distSq(q1.x, q1.y, px, py) <= distSq(q2.x, q2.y, px, py)) hi = m2;
    else lo = m1;
  }
  const t = (lo + hi) / 2;
  const q = cubicAt(a, b, t);
  return { t, x: q.x, y: q.y, dist: Math.hypot(px - q.x, py - q.y) };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** 筆圧・不透明度を線形補間して付与する(両端とも未定義なら付けない)。 */
function withInterpolatedAttrs(base: PathPoint, a: PathPoint, b: PathPoint, t: number): PathPoint {
  const out: PathPoint = { ...base };
  if (a.pressure !== undefined || b.pressure !== undefined) {
    out.pressure = lerp(a.pressure ?? 1, b.pressure ?? 1, t);
  }
  if (a.opacity !== undefined || b.opacity !== undefined) {
    out.opacity = lerp(a.opacity ?? 1, b.opacity ?? 1, t);
  }
  return out;
}

/**
 * 区間 a→b のパラメータ t までの弧長比。描画側(flattenPressurePath)は flattenPath の平坦化折れ線の
 * 弧長比で筆圧・不透明度を補間するので、同じ折れ線で測って分割点の属性を描画と一致させる。
 */
function arcFraction(a: PathPoint, b: PathPoint, t: number): number {
  if (!isCubicSegment(a, b)) return t;
  const seg = flattenPath({ closed: false, points: [a, b] });
  const steps = seg.length - 1;
  const lens = [0];
  for (let k = 1; k <= steps; k += 1) {
    lens.push(lens[k - 1] + Math.hypot(seg[k].x - seg[k - 1].x, seg[k].y - seg[k - 1].y));
  }
  const total = lens[steps];
  if (!(total > 0) || !Number.isFinite(total)) return t;
  const u = t * steps;
  const k = Math.max(0, Math.min(steps - 1, Math.floor(u)));
  return (lens[k] + (lens[k + 1] - lens[k]) * (u - k)) / total;
}

/** 区間 a→b をパラメータ t で分割する。ベジェ区間は de Casteljau で形状を完全に保つ。 */
function splitSegment(
  a: PathPoint,
  b: PathPoint,
  t: number,
): { a: PathPoint; mid: PathPoint; b: PathPoint } {
  if (!isCubicSegment(a, b)) {
    const mid = withInterpolatedAttrs({ x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) }, a, b, t);
    return { a: { ...a }, mid, b: { ...b } };
  }
  const p1x = a.outX as number;
  const p1y = a.outY as number;
  const p2x = b.inX as number;
  const p2y = b.inY as number;
  const q0x = lerp(a.x, p1x, t);
  const q0y = lerp(a.y, p1y, t);
  const q1x = lerp(p1x, p2x, t);
  const q1y = lerp(p1y, p2y, t);
  const q2x = lerp(p2x, b.x, t);
  const q2y = lerp(p2y, b.y, t);
  const r0x = lerp(q0x, q1x, t);
  const r0y = lerp(q0y, q1y, t);
  const r1x = lerp(q1x, q2x, t);
  const r1y = lerp(q1y, q2y, t);
  const mid = withInterpolatedAttrs(
    { x: lerp(r0x, r1x, t), y: lerp(r0y, r1y, t), inX: r0x, inY: r0y, outX: r1x, outY: r1y },
    a,
    b,
    arcFraction(a, b, t),
  );
  return {
    a: { ...a, outX: q0x, outY: q0y },
    mid,
    b: { ...b, inX: q2x, inY: q2y },
  };
}

function withoutIn(p: PathPoint): PathPoint {
  const c: PathPoint = { ...p };
  delete c.inX;
  delete c.inY;
  return c;
}

function withoutOut(p: PathPoint): PathPoint {
  const c: PathPoint = { ...p };
  delete c.outX;
  delete c.outY;
  return c;
}

/** 点列を逆順にし、各点の in / out ハンドルを交換する(曲線形状を保ったまま向きだけ反転)。 */
function reversePoints(pts: readonly PathPoint[]): PathPoint[] {
  const out: PathPoint[] = [];
  for (let i = pts.length - 1; i >= 0; i -= 1) {
    const p = pts[i];
    const c: PathPoint = { x: p.x, y: p.y };
    if (p.pressure !== undefined) c.pressure = p.pressure;
    if (p.opacity !== undefined) c.opacity = p.opacity;
    if (p.outX !== undefined) c.inX = p.outX;
    if (p.outY !== undefined) c.inY = p.outY;
    if (p.inX !== undefined) c.outX = p.inX;
    if (p.inY !== undefined) c.outY = p.inY;
    out.push(c);
  }
  return out;
}

/** 1b. 最寄りの区間(maxDistPx 以内)に制御点を追加。ベジェ区間は曲線上の最近点で de Casteljau 分割する。 */
export function addControlPoint(
  data: VectorLayerData,
  cx: number,
  cy: number,
  maxDistPx = 16,
): VectorLayerData {
  let bestSub = -1;
  let bestSeg = -1;
  let bestHit: SegmentHit | null = null;

  for (let si = 0; si < data.subpaths.length; si += 1) {
    const { points, closed } = data.subpaths[si].path;
    if (points.length < 2) continue;
    const segCount = closed ? points.length : points.length - 1;
    for (let i = 0; i < segCount; i += 1) {
      const hit = nearestOnSegment(cx, cy, points[i], points[(i + 1) % points.length]);
      if (hit.dist <= maxDistPx && (!bestHit || hit.dist < bestHit.dist)) {
        bestSub = si;
        bestSeg = i;
        bestHit = hit;
      }
    }
  }

  if (bestSub < 0 || !bestHit) return data;
  const hitT = bestHit.t;

  const subpaths = data.subpaths.map((sp, si) => {
    if (si !== bestSub) return sp;
    const pts = sp.path.points;
    const bi = (bestSeg + 1) % pts.length;
    const parts = splitSegment(pts[bestSeg], pts[bi], hitT);
    const nextPts = pts.slice();
    nextPts[bestSeg] = parts.a;
    nextPts[bi] = parts.b;
    nextPts.splice(bestSeg + 1, 0, parts.mid);
    return { ...sp, path: { ...sp.path, points: nextPts } };
  });

  return { subpaths };
}

/** 1c. Delete the nearest control point within `radiusPx` (removes degenerate subpath if < 2 points). */
export function deleteControlPoint(
  data: VectorLayerData,
  cx: number,
  cy: number,
  radiusPx = 12,
): VectorLayerData {
  let bestSub = -1;
  let bestPt = -1;
  let bestD2 = radiusPx * radiusPx;

  for (let si = 0; si < data.subpaths.length; si += 1) {
    const pts = data.subpaths[si].path.points;
    for (let pi = 0; pi < pts.length; pi += 1) {
      const d2 = distSq(pts[pi].x, pts[pi].y, cx, cy);
      if (d2 <= bestD2) {
        bestD2 = d2;
        bestSub = si;
        bestPt = pi;
      }
    }
  }

  if (bestSub < 0) return data;

  const subpaths: VectorSubpath[] = [];
  for (let si = 0; si < data.subpaths.length; si += 1) {
    const sp = data.subpaths[si];
    if (si !== bestSub) {
      subpaths.push(sp);
      continue;
    }
    const nextPts = sp.path.points.filter((_, pi) => pi !== bestPt);
    if (nextPts.length >= 2) {
      subpaths.push({ ...sp, path: { ...sp.path, points: nextPts } });
    }
  }
  return { subpaths };
}

/**
 * 1d. 最寄り制御点の角 <-> 滑らか(Catmull-Rom 由来の 3 次ベジェハンドル)を切り替える。
 * path.ts は「前点の out と次点の in が両方ある区間」だけを曲線化するため、滑らか化では
 * 隣接区間の対応するハンドル(前点の out / 次点の in)が無ければ同時に生成して両端を揃える。
 */
export function toggleCornerPoint(
  data: VectorLayerData,
  cx: number,
  cy: number,
  radiusPx = 12,
): VectorLayerData {
  let bestSub = -1;
  let bestPt = -1;
  let bestD2 = radiusPx * radiusPx;

  for (let si = 0; si < data.subpaths.length; si += 1) {
    const pts = data.subpaths[si].path.points;
    for (let pi = 0; pi < pts.length; pi += 1) {
      const d2 = distSq(pts[pi].x, pts[pi].y, cx, cy);
      if (d2 <= bestD2) {
        bestD2 = d2;
        bestSub = si;
        bestPt = pi;
      }
    }
  }
  if (bestSub < 0) return data;

  const subpaths = data.subpaths.map((sp, si) => {
    if (si !== bestSub) return sp;
    const pts = sp.path.points;
    const n = pts.length;
    const closed = sp.path.closed;
    const pt = pts[bestPt];
    const hasHandles = pt.inX !== undefined || pt.outX !== undefined;
    const nextPts = pts.slice();

    if (hasHandles) {
      const copy: PathPoint = { x: pt.x, y: pt.y };
      if (pt.pressure !== undefined) copy.pressure = pt.pressure;
      if (pt.opacity !== undefined) copy.opacity = pt.opacity;
      nextPts[bestPt] = copy;
      return { ...sp, path: { ...sp.path, points: nextPts } };
    }

    const prevIdx = bestPt > 0 ? bestPt - 1 : closed ? n - 1 : -1;
    const nextIdx = bestPt < n - 1 ? bestPt + 1 : closed ? 0 : -1;
    const prev = prevIdx >= 0 ? pts[prevIdx] : pt;
    const next = nextIdx >= 0 ? pts[nextIdx] : pt;
    const tx = (next.x - prev.x) * 0.2;
    const ty = (next.y - prev.y) * 0.2;
    nextPts[bestPt] = { ...pt, inX: pt.x - tx, inY: pt.y - ty, outX: pt.x + tx, outY: pt.y + ty };

    // 前区間: 前点の out ハンドル(弦の 1/3)を補う
    if (prevIdx >= 0 && prevIdx !== bestPt && !hasOutHandle(nextPts[prevIdx])) {
      const p = nextPts[prevIdx];
      nextPts[prevIdx] = { ...p, outX: p.x + (pt.x - p.x) / 3, outY: p.y + (pt.y - p.y) / 3 };
    }
    // 次区間: 次点の in ハンドル(弦の 1/3)を補う
    if (nextIdx >= 0 && nextIdx !== bestPt && !hasInHandle(nextPts[nextIdx])) {
      const p = nextPts[nextIdx];
      nextPts[nextIdx] = { ...p, inX: p.x + (pt.x - p.x) / 3, inY: p.y + (pt.y - p.y) / 3 };
    }
    return { ...sp, path: { ...sp.path, points: nextPts } };
  });

  return { subpaths };
}

/**
 * 1e. 線の切断。半径内の制御点があればそこで、無ければ最寄り区間上(ベジェは曲線上)の点で切る。
 * 開路は 2 本に分かれる。閉路は循環列として扱い、切断点から一周して切断点に戻る 1 本の開路になる
 * (末尾→先頭の閉じ辺も残る)。塗りだけ(線なし)の図形は切ると塗りが消えるので対象にしない。
 * 塗りと線を両方持つ閉路は、閉じた塗りだけの図形と、切った線だけの開路の 2 つに分ける。
 */
export function splitVectorLine(
  data: VectorLayerData,
  cx: number,
  cy: number,
  radiusPx = 14,
): VectorLayerData {
  const eps = 1e-6;
  let ptSub = -1;
  let ptIdx = -1;
  let ptD2 = radiusPx * radiusPx;

  const fillOnly = (sp: VectorSubpath) => !sp.stroke && sp.fill != null;

  for (let si = 0; si < data.subpaths.length; si += 1) {
    const { points: pts, closed } = data.subpaths[si].path;
    if (pts.length < 2 || fillOnly(data.subpaths[si])) continue;
    // 開路の端点では切れない(片側が 1 点になる)。閉路は全制御点が候補。
    const from = closed ? 0 : 1;
    const to = closed ? pts.length : pts.length - 1;
    for (let pi = from; pi < to; pi += 1) {
      const d2 = distSq(pts[pi].x, pts[pi].y, cx, cy);
      if (d2 <= ptD2) {
        ptD2 = d2;
        ptSub = si;
        ptIdx = pi;
      }
    }
  }

  let segSub = -1;
  let segIdx = -1;
  let segHit: SegmentHit | null = null;
  if (ptSub < 0) {
    for (let si = 0; si < data.subpaths.length; si += 1) {
      const { points: pts, closed } = data.subpaths[si].path;
      if (pts.length < 2 || fillOnly(data.subpaths[si])) continue;
      const segCount = closed ? pts.length : pts.length - 1;
      for (let i = 0; i < segCount; i += 1) {
        const hit = nearestOnSegment(cx, cy, pts[i], pts[(i + 1) % pts.length]);
        if (hit.t <= eps || hit.t >= 1 - eps) continue;
        if (hit.dist <= radiusPx && (!segHit || hit.dist < segHit.dist)) {
          segSub = si;
          segIdx = i;
          segHit = hit;
        }
      }
    }
  }
  const targetSub = ptSub >= 0 ? ptSub : segSub;
  if (targetSub < 0) return data;

  const subpaths: VectorSubpath[] = [];
  // 塗りと線を両方持つ閉路は、閉じた塗りだけの図形を残し、切った開路は線だけにする(開路にすると塗りが消える)。
  const pushOpenedLoop = (sp: VectorSubpath, loop: PathPoint[]): void => {
    const both = sp.fill != null && sp.stroke != null;
    if (both) subpaths.push({ ...sp, stroke: null });
    subpaths.push({ ...sp, ...(both ? { fill: null } : {}), path: { closed: false, points: loop } });
  };
  for (let si = 0; si < data.subpaths.length; si += 1) {
    const sp = data.subpaths[si];
    if (si !== targetSub) {
      subpaths.push(sp);
      continue;
    }
    const pts = sp.path.points;
    const n = pts.length;

    if (ptSub >= 0) {
      if (sp.path.closed) {
        // 制御点 k から一周して k に戻る開路
        const loop: PathPoint[] = [withoutIn(pts[ptIdx])];
        for (let s = 1; s < n; s += 1) loop.push({ ...pts[(ptIdx + s) % n] });
        loop.push(withoutOut(pts[ptIdx]));
        pushOpenedLoop(sp, loop);
      } else {
        const leftPts = pts.slice(0, ptIdx + 1).map((p) => ({ ...p }));
        const rightPts = pts.slice(ptIdx).map((p) => ({ ...p }));
        leftPts[leftPts.length - 1] = withoutOut(leftPts[leftPts.length - 1]);
        rightPts[0] = withoutIn(rightPts[0]);
        subpaths.push({ ...sp, path: { closed: false, points: leftPts } });
        subpaths.push({ ...sp, path: { closed: false, points: rightPts } });
      }
      continue;
    }

    // 区間 segIdx → segIdx+1 の途中で切断
    const bi = (segIdx + 1) % n;
    const parts = splitSegment(pts[segIdx], pts[bi], (segHit as SegmentHit).t);
    const midEnd = withoutOut(parts.mid);
    const midStart = withoutIn(parts.mid);
    if (sp.path.closed) {
      const loop: PathPoint[] = [midStart, parts.b];
      for (let s = 2; s < n; s += 1) loop.push({ ...pts[(segIdx + s) % n] });
      if (n >= 2 && bi !== segIdx) loop.push(parts.a);
      loop.push(midEnd);
      pushOpenedLoop(sp, loop);
    } else {
      const leftPts = [...pts.slice(0, segIdx).map((p) => ({ ...p })), parts.a, midEnd];
      const rightPts = [midStart, parts.b, ...pts.slice(segIdx + 2).map((p) => ({ ...p }))];
      subpaths.push({ ...sp, path: { closed: false, points: leftPts } });
      subpaths.push({ ...sp, path: { closed: false, points: rightPts } });
    }
  }
  return { subpaths };
}

/**
 * Douglas-Peucker の非再帰版。インデックス区間を明示スタックで処理し、配列コピーは行わない。
 * 誤差は XY 距離(tol 基準)と、弧長で補間した筆圧・不透明度との差(attrTol 基準)の正規化最大値。
 * 閉路は index n を index 0 の再訪として扱い、0 から最も遠い点で 2 区間に分けて開始する。
 * 戻り値は保持するインデックス(昇順、閉路の再訪 n は含まない)。
 */
function simplifyIndicesDP(
  pts: readonly PathPoint[],
  closed: boolean,
  tol: number,
  attrTol: number,
): number[] {
  const n = pts.length;
  const last = closed ? n : n - 1;
  const at = (i: number): PathPoint => pts[i % n];
  const hasHandles = pts.some(hasOutHandle);
  const cum = new Float64Array(last + 1);
  for (let i = 1; i <= last; i += 1) {
    const a = at(i - 1);
    const b = at(i);
    cum[i] = cum[i - 1] + Math.hypot(b.x - a.x, b.y - a.y);
  }
  const keep = new Uint8Array(last + 1);
  keep[0] = 1;
  keep[last] = 1;

  const stack: number[] = [];
  if (closed) {
    let far = 0;
    let farD2 = 0;
    for (let i = 1; i < n; i += 1) {
      const d2 = distSq(pts[0].x, pts[0].y, pts[i].x, pts[i].y);
      if (d2 > farD2) {
        farD2 = d2;
        far = i;
      }
    }
    if (far > 0 || hasHandles) {
      far = Math.max(1, far);
      keep[far] = 1;
      stack.push(0, far, far, last);
    }
  } else {
    stack.push(0, last);
  }

  while (stack.length > 0) {
    const e = stack.pop() as number;
    const s = stack.pop() as number;
    if (e - s < 2) continue;
    const a = at(s);
    const b = at(e);
    const span = cum[e] - cum[s];
    const hasP = a.pressure !== undefined || b.pressure !== undefined;
    const hasO = a.opacity !== undefined || b.opacity !== undefined;
    const sdx = b.x - a.x;
    const sdy = b.y - a.y;
    const lenSq = sdx * sdx + sdy * sdy;
    let maxScore = -1;
    let idx = -1;
    for (let i = s + 1; i < e; i += 1) {
      const p = pts[i < n ? i : i - n];
      // 線分への距離(大量点で呼ばれるためオブジェクトを生成せずインライン計算)
      const ft = lenSq <= 1e-12 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * sdx + (p.y - a.y) * sdy) / lenSq));
      const ex = p.x - (a.x + sdx * ft);
      const ey = p.y - (a.y + sdy * ft);
      let score = Math.sqrt(ex * ex + ey * ey) / tol;
      const u = span > 1e-12 ? (cum[i] - cum[s]) / span : (i - s) / (e - s);
      if (hasP || p.pressure !== undefined) {
        const err = Math.abs((p.pressure ?? 1) - lerp(a.pressure ?? 1, b.pressure ?? 1, u));
        score = Math.max(score, err / attrTol);
      }
      if (hasO || p.opacity !== undefined) {
        const err = Math.abs((p.opacity ?? 1) - lerp(a.opacity ?? 1, b.opacity ?? 1, u));
        score = Math.max(score, err / attrTol);
      }
      if (score > maxScore) {
        maxScore = score;
        idx = i;
      }
    }
    if (maxScore <= 1 && hasHandles) {
      // 残る両端のハンドルで新しい曲線ができる場合も、弦からの膨らみを誤差に加える。
      const replacementError = curveChordError(a, b, a, b);
      let maxError = tol - replacementError;
      if (maxError < 0) {
        idx = (s + e) >>> 1;
        maxScore = Infinity;
      } else {
        for (let i = s; i < e; i += 1) {
          const p = at(i);
          const anchorError = replacementError > 0 ? projectOnSegment(p.x, p.y, a.x, a.y, b.x, b.y).dist : 0;
          const error = Math.max(anchorError, curveChordError(p, at(i + 1), a, b));
          if (error > maxError) {
            maxError = error;
            maxScore = Infinity;
            idx = Math.max(s + 1, i);
          }
        }
      }
    }
    if (maxScore > 1 && idx > 0) {
      keep[idx] = 1;
      stack.push(s, idx, idx, e);
    }
  }

  const out: number[] = [];
  for (let i = 0; i < n; i += 1) if (keep[i]) out.push(i);
  return out;
}

function polygonArea(pts: readonly PathPoint[], idx: readonly number[]): number {
  let area = 0;
  for (let k = 0; k < idx.length; k += 1) {
    const a = pts[idx[k]];
    const b = pts[idx[(k + 1) % idx.length]];
    area += a.x * b.y - b.x * a.y;
  }
  return area / 2;
}

/** 塗りのある閉路: 非退化(面積 > 0)な 3 頂点以上になるまで、既存頂点の直線から最も遠い点を戻す。 */
function ensureNonDegenerate(pts: readonly PathPoint[], kept: number[]): number[] {
  const result = kept.slice();
  const used = new Uint8Array(pts.length);
  for (const i of result) used[i] = 1;
  while (result.length < 3 || Math.abs(polygonArea(pts, result)) <= 1e-9) {
    const a = pts[result[0]];
    const b = result.length > 1 ? pts[result[1]] : a;
    let best = -1;
    let bestD = 1e-9;
    for (let i = 0; i < pts.length; i += 1) {
      if (used[i]) continue;
      const d = result.length > 1
        ? projectOnSegment(pts[i].x, pts[i].y, a.x, a.y, b.x, b.y).dist
        : Math.hypot(pts[i].x - a.x, pts[i].y - a.y);
      if (d > bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best < 0) break;
    used[best] = 1;
    result.push(best);
    result.sort((x, y) => x - y);
  }
  return result;
}

/**
 * 2. ベクター線単純化。XY 誤差に加え筆圧・不透明度の補間誤差(attributeTolerance)も評価する。
 * 塗りのある閉路は非退化な 3 頂点以上を保持。removeShortPx 未満の短い線は削除。
 */
export function simplifyVectorLayer(
  data: VectorLayerData,
  tolerancePx = 2.0,
  removeShortPx = 0,
  attributeTolerance = 0.05,
): VectorLayerData {
  const attrTol = Math.max(1e-6, attributeTolerance);
  const subpaths: VectorSubpath[] = [];
  for (const sp of data.subpaths) {
    const { points, closed } = sp.path;
    if (removeShortPx > 0 && pathArcLength(points, closed) < removeShortPx) {
      continue;
    }
    let simplified: PathPoint[];
    if (points.length <= 2 || tolerancePx <= 0) {
      simplified = points.map((p) => ({ ...p }));
    } else {
      let kept = simplifyIndicesDP(points, closed, tolerancePx, attrTol);
      if (closed && sp.fill) kept = ensureNonDegenerate(points, kept);
      simplified = kept.map((i) => ({ ...points[i] }));
    }
    if (simplified.length >= 2) {
      subpaths.push({ ...sp, path: { ...sp.path, points: simplified } });
    }
  }
  return { subpaths };
}

function sameStrokeColor(a?: RGBA | null, b?: RGBA | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a;
}

/** 線幅・破線(パターンとオフセット)が一致するか。異なるパス同士は結合しない。 */
function sameStrokeGeometry(a?: VectorStroke | null, b?: VectorStroke | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (Math.abs(a.width - b.width) > 1e-9) return false;
  const da = a.dashArray ?? a.dash ?? [];
  const db = b.dashArray ?? b.dash ?? [];
  if (da.length !== db.length) return false;
  for (let i = 0; i < da.length; i += 1) if (Math.abs(da[i] - db[i]) > 1e-9) return false;
  return Math.abs((a.dashOffset ?? 0) - (b.dashOffset ?? 0)) <= 1e-9;
}

/**
 * 3. ベクター線つなぎ: 端点同士が maxGapPx 以内の開路を結合する。
 * 4 組の端点ペアの距離を比較して最短の組で結合し、反転時は in/out ハンドルを交換する。
 */
export function connectVectorLines(
  data: VectorLayerData,
  maxGapPx = 12,
  requireSameColor = true,
): VectorLayerData {
  const maxGapSq = maxGapPx * maxGapPx;
  const working: VectorSubpath[] = data.subpaths.map((sp) => ({
    ...sp,
    path: { closed: sp.path.closed, points: sp.path.points.map((p) => ({ ...p })) },
  }));

  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < working.length && !merged; i += 1) {
      const a = working[i];
      if (a.path.closed || a.path.points.length < 2) continue;
      for (let j = i + 1; j < working.length && !merged; j += 1) {
        const b = working[j];
        if (b.path.closed || b.path.points.length < 2) continue;
        if (requireSameColor && !sameStrokeColor(a.stroke?.color, b.stroke?.color)) continue;
        if (!sameStrokeGeometry(a.stroke, b.stroke)) continue;

        const ap = a.path.points;
        const bp = b.path.points;
        const aStart = ap[0];
        const aEnd = ap[ap.length - 1];
        const bStart = bp[0];
        const bEnd = bp[bp.length - 1];
        const pairs: Array<{ d2: number; join: () => PathPoint[] }> = [
          { d2: distSq(aEnd.x, aEnd.y, bStart.x, bStart.y), join: () => [...ap, ...bp] },
          { d2: distSq(aEnd.x, aEnd.y, bEnd.x, bEnd.y), join: () => [...ap, ...reversePoints(bp)] },
          { d2: distSq(aStart.x, aStart.y, bEnd.x, bEnd.y), join: () => [...bp, ...ap] },
          { d2: distSq(aStart.x, aStart.y, bStart.x, bStart.y), join: () => [...reversePoints(bp), ...ap] },
        ];
        let best: (typeof pairs)[number] | null = null;
        for (const pair of pairs) {
          if (pair.d2 <= maxGapSq && (!best || pair.d2 < best.d2)) best = pair;
        }

        if (best) {
          working[i] = { ...a, path: { closed: false, points: best.join() } };
          working.splice(j, 1);
          merged = true;
        }
      }
    }
  }

  return { subpaths: working };
}

/**
 * 4. 入り抜き後付け: 開路の弧長に沿って入り(inRatio)・抜き(outRatio)の筆圧テーパーを掛ける。
 * テーパー境界で区間を分割し、ベジェ形状と中央の筆圧を保つ。
 */
export function applyVectorTaper(
  data: VectorLayerData,
  inRatio = 0.18,
  outRatio = 0.18,
  // 従来の比率だけを指定する呼び出しでは 12% を保持。
  minPressure = arguments.length === 3 ? 0.12 : 0.15,
  subpathIndices?: readonly number[],
): VectorLayerData {
  const inR = Math.max(0, Math.min(0.5, inRatio));
  const outR = Math.max(0, Math.min(0.5, outRatio));
  const minP = Math.max(0, Math.min(1, minPressure));
  const selected = subpathIndices && new Set(subpathIndices);
  const subpaths = data.subpaths.map((sp, i) => {
    if (selected && !selected.has(i)) return sp;
    const pts = sp.path.points;
    if (sp.path.closed || pts.length < 2) return sp;
    const lengths = new Float64Array(pts.length);
    for (let i = 1; i < pts.length; i += 1) {
      lengths[i] = lengths[i - 1] + segmentArcLength(pts[i - 1], pts[i]);
    }
    const total = lengths[pts.length - 1];
    if (total <= 1e-6) return sp;

    const startLen = inR * total;
    const endLen = (1 - outR) * total;
    const bounds = new Set([startLen, endLen]);

    const dense: PathPoint[] = [{ ...pts[0] }];
    const distances: number[] = [0];
    for (let i = 1; i < pts.length; i += 1) {
      const segStart = lengths[i - 1];
      const segEnd = lengths[i];
      let previousT = 0;
      let b = { ...pts[i] };
      let samples: number[] | undefined;
      for (const bound of bounds) {
        if (!(bound > segStart + 1e-9 && bound < segEnd - 1e-9)) continue;
        const offset = bound - segStart;
        let t = offset / (segEnd - segStart);
        if (isCubicSegment(pts[i - 1], pts[i])) {
          if (!samples) {
            samples = [0];
            segmentArcLength(pts[i - 1], pts[i], samples);
          }
          const k = samples.findIndex((len) => len >= offset);
          t = (k - 1 + (offset - samples[k - 1]) / (samples[k] - samples[k - 1])) / arcSteps;
        }
        // t は元の区間を基準にし、2 つ目の境界は分割後の残りの区間に換算する。
        const parts = splitSegment(dense[dense.length - 1], b, (t - previousT) / (1 - previousT));
        dense[dense.length - 1] = parts.a;
        dense.push(parts.mid);
        distances.push(bound);
        b = parts.b;
        previousT = t;
      }
      dense.push(b);
      distances.push(segEnd);
    }

    const nextPts = dense.map((pt, i) => {
      const distance = distances[i];
      let scale = 1;
      if (distance < startLen) scale = lerp(minP, 1, distance / startLen);
      if (distance > endLen) scale = lerp(minP, 1, (total - distance) / (total - endLen));
      const baseP = pt.pressure ?? 1;
      return { ...pt, pressure: Math.max(0, Math.min(2.5, baseP * scale)) };
    });
    return { ...sp, path: { ...sp.path, points: nextPts } };
  });

  return { subpaths };
}

/** サンプル列が制御点インデックス列(折れ線)からどれだけ離れているか(距離の総和)。 */
function arcFitError(
  pts: readonly PathPoint[],
  arc: readonly number[],
  samples: readonly PointerSample[],
): number {
  let sum = 0;
  for (const s of samples) {
    let best = Infinity;
    if (arc.length === 1) {
      best = Math.hypot(s.x - pts[arc[0]].x, s.y - pts[arc[0]].y);
    }
    for (let k = 0; k + 1 < arc.length; k += 1) {
      const a = pts[arc[k]];
      const b = pts[arc[k + 1]];
      best = Math.min(best, projectOnSegment(s.x, s.y, a.x, a.y, b.x, b.y).dist);
    }
    sum += best;
  }
  return sum;
}

/** 循環列で from から to まで(両端含む)前進したインデックス列。 */
function cyclicRange(from: number, to: number, n: number): number[] {
  const out: number[] = [from];
  let i = from;
  while (i !== to) {
    i = (i + 1) % n;
    out.push(i);
  }
  return out;
}

/**
 * 5. ベクター線描き直し: 始点・終点に最も近い制御点の間を新しいストロークで置換する。
 * 閉路では A→B の前進弧と後退弧のうち、入力軌跡に近い側の弧だけを置換する。
 */
export function redrawVectorSegment(
  data: VectorLayerData,
  samples: readonly PointerSample[],
  matchRadiusPx = 24,
  /** 差し込む制御点(密度調整後)。置換区間の判定は常に samples を使う。 */
  points?: readonly PathPoint[],
): VectorLayerData {
  if (samples.length < 2) return data;
  const first = samples[0];
  const last = samples[samples.length - 1];
  const r2 = matchRadiusPx * matchRadiusPx;

  let targetSub = -1;
  let idxA = -1;
  let idxB = -1;
  let bestScore = Infinity;

  for (let si = 0; si < data.subpaths.length; si += 1) {
    const pts = data.subpaths[si].path.points;
    if (pts.length < 2) continue;
    let bestA = -1, bestDA = r2;
    let bestB = -1, bestDB = r2;
    for (let pi = 0; pi < pts.length; pi += 1) {
      const da = distSq(pts[pi].x, pts[pi].y, first.x, first.y);
      if (da <= bestDA) { bestDA = da; bestA = pi; }
      const db = distSq(pts[pi].x, pts[pi].y, last.x, last.y);
      if (db <= bestDB) { bestDB = db; bestB = pi; }
    }
    if (bestA >= 0 && bestB >= 0 && bestDA + bestDB < bestScore) {
      bestScore = bestDA + bestDB;
      targetSub = si;
      idxA = bestA;
      idxB = bestB;
    }
  }

  if (targetSub < 0) return data;

  const replacement: PathPoint[] = points?.map((p) => ({ ...p })) ?? samples.map((s) => ({
    x: s.x,
    y: s.y,
    pressure: Math.max(0.05, Math.min(1, s.pressure)),
  }));

  const subpaths = data.subpaths.map((sp, si) => {
    if (si !== targetSub) return sp;
    const pts = sp.path.points;
    if (sp.path.closed) {
      const n = pts.length;
      const forwardArc = cyclicRange(idxA, idxB, n);
      const backwardArc = cyclicRange(idxB, idxA, n);
      const useForward =
        arcFitError(pts, forwardArc, samples) <= arcFitError(pts, backwardArc, samples);
      if (useForward) {
        // A→B(前進)を置換: 残りは B+1 … A-1
        const rest = idxA === idxB ? cyclicRange((idxA + 1) % n, (idxA + n - 1) % n, n) : backwardArc.slice(1, -1);
        const keep = n === 1 ? [] : rest;
        return {
          ...sp,
          path: { ...sp.path, points: [...replacement, ...keep.map((i) => ({ ...pts[i] }))] },
        };
      }
      // B→A(後退側の弧)を置換: 残りは A+1 … B-1、軌跡は B 側から A 側へ逆順に入れる
      const keep = forwardArc.slice(1, -1);
      return {
        ...sp,
        path: {
          ...sp.path,
          points: [...keep.map((i) => ({ ...pts[i] })), ...[...replacement].reverse()],
        },
      };
    }
    const forward = idxA <= idxB;
    const startIdx = forward ? idxA : idxB;
    const endIdx = forward ? idxB : idxA;
    const orderedReplacement = forward ? replacement : [...replacement].reverse();
    const nextPts = [
      ...pts.slice(0, startIdx),
      ...orderedReplacement,
      ...pts.slice(endIdx + 1),
    ];
    return { ...sp, path: { ...sp.path, points: nextPts } };
  });

  return { subpaths };
}

/** 6. Redraw Vector Line Width (ベクター線幅描き直し): paints new pen pressure onto existing control points along traced stroke. */
export function redrawVectorLineWidth(
  data: VectorLayerData,
  samples: readonly PointerSample[],
  radiusPx = 16,
): VectorLayerData {
  if (samples.length === 0 || radiusPx <= 0) return data;
  const r2 = radiusPx * radiusPx;
  let changed = false;

  const subpaths = data.subpaths.map((sp) => {
    let spChanged = false;
    const points = sp.path.points.map((pt) => {
      let nearestD2 = r2;
      let nearestP: number | null = null;
      for (const s of samples) {
        const d2 = distSq(pt.x, pt.y, s.x, s.y);
        if (d2 <= nearestD2) {
          nearestD2 = d2;
          nearestP = Math.max(0.05, Math.min(2.5, s.pressure));
        }
      }
      if (nearestP === null) return pt;
      const w = 1 - Math.sqrt(nearestD2) / radiusPx;
      const cur = pt.pressure ?? 1;
      const next = cur + (nearestP - cur) * Math.max(0.25, w);
      if (Math.abs(next - cur) < 1e-5) return pt;
      spChanged = true;
      changed = true;
      return { ...pt, pressure: next };
    });
    return spChanged ? { ...sp, path: { ...sp.path, points } } : sp;
  });

  return changed ? { subpaths } : data;
}

/**
 * 7. 線色・太さ・破線の一括非破壊変更。stroke を持つパスだけが対象で、
 * 塗りだけの図形に既定幅の輪郭を新設しない。
 */
export function restyleVectorLayer(
  data: VectorLayerData,
  patch: {
    color?: RGBA; width?: number; dashArray?: number[] | null;
    lineCap?: VectorStroke['lineCap'] | null;
    lineJoin?: VectorStroke['lineJoin'] | null;
    brushTip?: VectorStroke['brushTip'] | null;
    subpathIndices?: readonly number[];
  },
  subpathIndices = patch.subpathIndices,
): VectorLayerData {
  const selected = subpathIndices && new Set(subpathIndices);
  const subpaths = data.subpaths.map((sp, i) => {
    if ((selected && !selected.has(i)) || !sp.stroke) return sp;
    const nextStroke: VectorStroke = {
      ...sp.stroke,
      ...(patch.color ? { color: { ...patch.color } } : {}),
      ...(patch.width !== undefined ? { width: Math.max(0.5, patch.width) } : {}),
      ...(patch.dashArray !== undefined
        ? { dashArray: patch.dashArray ? [...patch.dashArray] : undefined, dash: undefined }
        : {}),
    };
    for (const key of ['lineCap', 'lineJoin', 'brushTip'] as const) {
      if (patch[key] === null) delete nextStroke[key];
      else if (patch[key] !== undefined) Object.assign(nextStroke, { [key]: patch[key] });
    }
    return { ...sp, stroke: nextStroke };
  });
  return { subpaths };
}
