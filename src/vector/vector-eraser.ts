/**
 * Wave 1: CLIP STUDIO PAINT EX Vector Eraser
 * - 'intersection': Erase up to nearest intersection with any other vector segment (交点まで消去)
 * - 'touched': Erase only the segments touched by the eraser circle (触れた部分だけ消去)
 * - 'whole': Erase the entire touched vector subpath (線全体消去)
 */
import type { PathPoint, VectorLayerData, VectorSubpath } from '../types';

export type VectorEraserMode = 'intersection' | 'touched' | 'whole';

interface Seg {
  readonly subpathIdx: number;
  readonly segIdx: number;
  readonly ax: number;
  readonly ay: number;
  readonly bx: number;
  readonly by: number;
}

function distPointToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

/** Compute segment-segment intersection parameter `t` on segment A in [0, 1], or null. */
function segmentIntersectionT(
  a: Seg,
  b: Seg,
): { tA: number; x: number; y: number } | null {
  const rX = a.bx - a.ax, rY = a.by - a.ay;
  const sX = b.bx - b.ax, sY = b.by - b.ay;
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-9) return null;
  const qpX = b.ax - a.ax, qpY = b.ay - a.ay;
  const t = (qpX * sY - qpY * sX) / denom;
  const u = (qpX * rY - qpY * rX) / denom;
  if (t >= -1e-6 && t <= 1 + 1e-6 && u >= -1e-6 && u <= 1 + 1e-6) {
    const tc = Math.max(0, Math.min(1, t));
    return { tA: tc, x: a.ax + rX * tc, y: a.ay + rY * tc };
  }
  return null;
}

function extractSegments(subpaths: readonly VectorSubpath[]): Seg[] {
  const segs: Seg[] = [];
  for (let si = 0; si < subpaths.length; si += 1) {
    const pts = subpaths[si].path.points;
    const count = subpaths[si].path.closed ? pts.length : pts.length - 1;
    for (let i = 0; i < count; i += 1) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      segs.push({ subpathIdx: si, segIdx: i, ax: a.x, ay: a.y, bx: b.x, by: b.y });
    }
  }
  return segs;
}

/**
 * Apply vector eraser at `(ex, ey)` with radius `radius` and `mode`.
 * Returns a new immutable VectorLayerData.
 */
export function eraseVectorLayer(
  data: VectorLayerData,
  ex: number,
  ey: number,
  radius: number,
  mode: VectorEraserMode,
): VectorLayerData {
  const allSegs = extractSegments(data.subpaths);
  const touchedSubpaths = new Set<number>();
  const touchedSegKeys = new Set<string>();

  for (const s of allSegs) {
    if (distPointToSeg(ex, ey, s.ax, s.ay, s.bx, s.by) <= radius) {
      touchedSubpaths.add(s.subpathIdx);
      touchedSegKeys.add(`${s.subpathIdx}:${s.segIdx}`);
    }
  }

  if (touchedSubpaths.size === 0) return data;

  if (mode === 'whole') {
    return {
      subpaths: data.subpaths.filter((_, idx) => !touchedSubpaths.has(idx)),
    };
  }

  const nextSubpaths: VectorSubpath[] = [];

  for (let si = 0; si < data.subpaths.length; si += 1) {
    const sp = data.subpaths[si];
    if (!touchedSubpaths.has(si)) {
      nextSubpaths.push(sp);
      continue;
    }

    const pts = sp.path.points;
    if (pts.length < 2) continue;

    if (mode === 'touched') {
      // Split into contiguous chains of untouched segments
      let chain: PathPoint[] = [];
      const count = sp.path.closed ? pts.length : pts.length - 1;
      for (let i = 0; i < count; i += 1) {
        if (touchedSegKeys.has(`${si}:${i}`)) {
          if (chain.length >= 2) {
            nextSubpaths.push({ ...sp, path: { points: chain, closed: false } });
          }
          chain = [];
        } else {
          if (chain.length === 0) chain.push({ ...pts[i] });
          chain.push({ ...pts[(i + 1) % pts.length] });
        }
      }
      if (chain.length >= 2) {
        nextSubpaths.push({ ...sp, path: { points: chain, closed: false } });
      }
      continue;
    }

    // mode === 'intersection':
    // Collect all intersection points along this subpath with any OTHER segment (excluding adjacent self-segments)
    const count = sp.path.closed ? pts.length : pts.length - 1;
    // Map each point along subpath to cumulative parameter u in [0, count]
    const intersections: Array<{ u: number; x: number; y: number }> = [];
    const hitUs: number[] = [];

    for (let i = 0; i < count; i += 1) {
      const aSeg = allSegs.find((s) => s.subpathIdx === si && s.segIdx === i)!;
      if (touchedSegKeys.has(`${si}:${i}`)) {
        // Project eraser onto segment to get hit parameter
        const dx = aSeg.bx - aSeg.ax, dy = aSeg.by - aSeg.ay;
        const lenSq = dx * dx + dy * dy;
        const t = lenSq > 1e-12 ? Math.max(0, Math.min(1, ((ex - aSeg.ax) * dx + (ey - aSeg.ay) * dy) / lenSq)) : 0.5;
        hitUs.push(i + t);
      }
      for (const bSeg of allSegs) {
        if (bSeg.subpathIdx === si && Math.abs(bSeg.segIdx - i) <= 1) continue;
        const hit = segmentIntersectionT(aSeg, bSeg);
        if (hit) {
          intersections.push({ u: i + hit.tA, x: hit.x, y: hit.y });
        }
      }
    }

    if (hitUs.length === 0) {
      nextSubpaths.push(sp);
      continue;
    }

    intersections.sort((a, b) => a.u - b.u);
    const hitU = hitUs[0];

    // Find nearest intersection before hitU and after hitU
    let startCut: { u: number; x: number; y: number } | null = null;
    let endCut: { u: number; x: number; y: number } | null = null;
    for (const inter of intersections) {
      if (inter.u < hitU - 1e-4) startCut = inter;
      if (inter.u > hitU + 1e-4 && !endCut) endCut = inter;
    }

    // If no intersections at all on this subpath, whole stroke is erased
    if (!startCut && !endCut) continue;

    // Keep prefix [0 .. startCut] if startCut exists
    if (startCut) {
      const prefix: PathPoint[] = [];
      const wholeSegs = Math.floor(startCut.u);
      for (let i = 0; i <= wholeSegs && i < pts.length; i += 1) prefix.push({ ...pts[i] });
      const last = prefix[prefix.length - 1];
      if (!last || Math.hypot(last.x - startCut.x, last.y - startCut.y) > 1e-4) {
        prefix.push({ x: startCut.x, y: startCut.y });
      }
      if (prefix.length >= 2) {
        nextSubpaths.push({ ...sp, path: { points: prefix, closed: false } });
      }
    }

    // Keep suffix [endCut .. count] if endCut exists
    if (endCut) {
      const suffix: PathPoint[] = [{ x: endCut.x, y: endCut.y }];
      const nextIdx = Math.floor(endCut.u) + 1;
      for (let i = nextIdx; i < pts.length; i += 1) {
        const p = pts[i];
        const prev = suffix[suffix.length - 1];
        if (Math.hypot(prev.x - p.x, prev.y - p.y) > 1e-4) suffix.push({ ...p });
      }
      if (suffix.length >= 2) {
        nextSubpaths.push({ ...sp, path: { points: suffix, closed: false } });
      }
    }
  }

  return { subpaths: nextSubpaths };
}
