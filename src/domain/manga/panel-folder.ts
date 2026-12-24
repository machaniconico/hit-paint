/**
 * Phase 3 (M4, M5): Manga Panel Folder (コマ枠フォルダー).
 * Half-plane polygon splitting with gutter width & border width, hole preservation,
 * non-destructive child clipping via (outlineRev, dpi, 256tile) R8 mask cache.
 */

export interface Vec2 {
  readonly x: number;
  readonly y: number;
}

export interface PanelPolygon {
  readonly id: string;
  readonly outer: readonly Vec2[];
  readonly holes: readonly (readonly Vec2[])[];
  readonly borderWidth: number;
  readonly outlineRev: number;
}

export interface KnifeCutLine {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly gutterWidth: number;
}

export function polygonSignedArea(pts: readonly Vec2[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    a += p.x * q.y - q.x * p.y;
  }
  return a * 0.5;
}

export function polygonArea(poly: Pick<PanelPolygon, 'outer' | 'holes'>): number {
  let area = Math.abs(polygonSignedArea(poly.outer));
  for (const h of poly.holes) {
    area -= Math.abs(polygonSignedArea(h));
  }
  return Math.max(0, area);
}

/**
 * Clip a closed polygon ring against half-plane nx*x + ny*y + d >= 0 (Sutherland-Hodgman).
 */
export function clipRingHalfPlane(
  ring: readonly Vec2[],
  nx: number,
  ny: number,
  d: number,
): Vec2[] {
  if (ring.length < 3) return [];
  const out: Vec2[] = [];
  const evalPt = (p: Vec2) => nx * p.x + ny * p.y + d;

  let prev = ring[ring.length - 1];
  let prevDist = evalPt(prev);

  for (let i = 0; i < ring.length; i += 1) {
    const curr = ring[i];
    const currDist = evalPt(curr);
    const prevIn = prevDist >= -1e-9;
    const currIn = currDist >= -1e-9;

    if (currIn) {
      if (!prevIn) {
        const t = prevDist / (prevDist - currDist);
        out.push({ x: prev.x + (curr.x - prev.x) * t, y: prev.y + (curr.y - prev.y) * t });
      }
      out.push(curr);
    } else if (prevIn) {
      const t = prevDist / (prevDist - currDist);
      out.push({ x: prev.x + (curr.x - prev.x) * t, y: prev.y + (curr.y - prev.y) * t });
    }
    prev = curr;
    prevDist = currDist;
  }

  // Deduplicate near-identical adjacent vertices
  const cleaned: Vec2[] = [];
  for (const p of out) {
    const last = cleaned[cleaned.length - 1];
    if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 1e-7) {
      cleaned.push(p);
    }
  }
  if (cleaned.length > 1 && Math.hypot(cleaned[0].x - cleaned[cleaned.length - 1].x, cleaned[0].y - cleaned[cleaned.length - 1].y) <= 1e-7) {
    cleaned.pop();
  }
  return cleaned.length >= 3 ? cleaned : [];
}

/**
 * Check if a polygon ring has any non-adjacent self-intersecting edges.
 */
export function hasSelfIntersection(ring: readonly Vec2[]): boolean {
  const n = ring.length;
  if (n < 4) return false;
  const cross = (a: Vec2, b: Vec2, c: Vec2) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const segIntersect = (a: Vec2, b: Vec2, c: Vec2, d: Vec2) => {
    const d1 = cross(a, b, c);
    const d2 = cross(a, b, d);
    const d3 = cross(c, d, a);
    const d4 = cross(c, d, b);
    return ((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9))
      && ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9));
  };
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      if (segIntersect(a, b, ring[j], ring[(j + 1) % n])) return true;
    }
  }
  return false;
}

/**
 * Split a panel polygon along a knife cut with gutter width + border width.
 * Per M4: centerlines are separated by (gutterWidth + borderWidth), leaving a clear
 * gutter gap of `gutterWidth` between outer border edges.
 * Tangent or non-crossing cuts are no-ops returning `[panel]`.
 */
export function splitPanelWithKnife(
  panel: PanelPolygon,
  cut: KnifeCutLine,
): PanelPolygon[] {
  const dx = cut.x2 - cut.x1;
  const dy = cut.y2 - cut.y1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return [panel];

  // Unit normal to the cut line
  const nx = -dy / len;
  const ny = dx / len;
  const c0 = -(nx * cut.x1 + ny * cut.y1);

  // Half-offset for each panel's centerline so clear gap between border edges is `gutterWidth`
  const halfSep = (cut.gutterWidth + panel.borderWidth) * 0.5;

  // Positive side: nx*x + ny*y + (c0 - halfSep) >= 0
  const posOuter = clipRingHalfPlane(panel.outer, nx, ny, c0 - halfSep);
  // Negative side: -nx*x - ny*y + (-c0 - halfSep) >= 0
  const negOuter = clipRingHalfPlane(panel.outer, -nx, -ny, -c0 - halfSep);

  // If the cut only touches or misses (one side has negligible area), it's a no-op
  const posArea = Math.abs(polygonSignedArea(posOuter));
  const negArea = Math.abs(polygonSignedArea(negOuter));
  if (posArea < 1e-3 || negArea < 1e-3) {
    return [panel];
  }

  const clipHoles = (sign: 1 | -1) => {
    const res: Vec2[][] = [];
    for (const h of panel.holes) {
      const clipped = clipRingHalfPlane(h, sign * nx, sign * ny, sign * c0 - halfSep);
      if (Math.abs(polygonSignedArea(clipped)) >= 1e-3) {
        res.push(clipped);
      }
    }
    return res;
  };

  return [
    {
      id: `${panel.id}-a`,
      outer: posOuter,
      holes: clipHoles(1),
      borderWidth: panel.borderWidth,
      outlineRev: panel.outlineRev + 1,
    },
    {
      id: `${panel.id}-b`,
      outer: negOuter,
      holes: clipHoles(-1),
      borderWidth: panel.borderWidth,
      outlineRev: panel.outlineRev + 1,
    },
  ];
}

/** Translate a panel non-destructively (child pixels remain untouched!). */
export function translatePanel(panel: PanelPolygon, dx: number, dy: number): PanelPolygon {
  const shift = (ring: readonly Vec2[]) => ring.map((p) => ({ x: p.x + dx, y: p.y + dy }));
  return {
    ...panel,
    outer: shift(panel.outer),
    holes: panel.holes.map(shift),
    outlineRev: panel.outlineRev + 1,
  };
}

/** Point-in-polygon (even-odd ray cast) respecting holes. */
export function pointInPanel(panel: PanelPolygon, x: number, y: number): boolean {
  const insideRing = (ring: readonly Vec2[]) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i].x, yi = ring[i].y;
      const xj = ring[j].x, yj = ring[j].y;
      const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  };
  if (!insideRing(panel.outer)) return false;
  for (const h of panel.holes) {
    if (insideRing(h)) return false;
  }
  return true;
}

/**
 * Rasterize a panel's R8 visibility mask (0 = outside, 255 = inside) with
 * (outlineRev, dpi, tile) cache key for GPU R8 mask compositing.
 */
export class PanelMaskCache {
  private readonly cache = new Map<string, Uint8ClampedArray>();

  getMask(panel: PanelPolygon, width: number, height: number, dpi: number): Uint8ClampedArray {
    const key = `${panel.id}:${panel.outlineRev}:${dpi}:${width}x${height}`;
    const hit = this.cache.get(key);
    if (hit) return hit;

    const mask = new Uint8ClampedArray(width * height);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (pointInPanel(panel, x + 0.5, y + 0.5)) {
          mask[y * width + x] = 255;
        }
      }
    }
    this.cache.set(key, mask);
    return mask;
  }
}

/**
 * Evaluate a cubic Bézier curve via de Casteljau subdivision into polyline points.
 */
export function sampleCubicBezier(
  p0: Vec2, p1: Vec2, p2: Vec2, p3: Vec2, steps = 16,
): Vec2[] {
  const pts: Vec2[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const u = 1 - t;
    const x = u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x;
    const y = u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y;
    pts.push({ x, y });
  }
  return pts;
}
