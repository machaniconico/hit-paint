/**
 * Wave 1: CLIP STUDIO PAINT-class Smart Fill Engine
 * - Reference-layer flood fill (参照レイヤー塗りつぶし)
 * - Gap Close (隙間閉じ: 0..20 px morphological barrier dilation)
 * - Area Scaling (領域拡縮: -10..+10 px anti-alias fringe removal)
 * - Close and Fill (囲って塗る: lasso-enclosed interior region fill)
 * - Fill Unfilled Areas (塗り残し部分に塗る: small transparent island fill)
 */
import type { RGBA } from '../types';

export interface SmartFillOptions {
  /** Color distance tolerance 0..255 (default 32). */
  readonly tolerance?: number;
  /** Close lineart gaps up to this radius in px (0..20, default 0). */
  readonly gapClosePx?: number;
  /** Expand (>0) or contract (<0) filled mask in px (-10..10, default 0). */
  readonly areaScalingPx?: number;
  /** Optional selection mask (length = w * h, > 0 selectable). */
  readonly selection?: Uint8ClampedArray | null;
  /** Alpha threshold for treating a reference pixel as a lineart barrier (default 40). */
  readonly barrierAlphaThreshold?: number;
}

/** 1D separable morphological dilation (square kernel of radius `r`) on a binary 0/1 mask. */
function dilateMask(src: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return src.slice();
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    let count = 0;
    for (let x = 0; x <= Math.min(w - 1, r); x += 1) count += src[row + x];
    for (let x = 0; x < w; x += 1) {
      if (count > 0) tmp[row + x] = 1;
      const outX = x - r;
      if (outX >= 0) count -= src[row + outX];
      const inX = x + r + 1;
      if (inX < w) count += src[row + inX];
    }
  }
  const dst = new Uint8Array(w * h);
  for (let x = 0; x < w; x += 1) {
    let count = 0;
    for (let y = 0; y <= Math.min(h - 1, r); y += 1) count += tmp[y * w + x];
    for (let y = 0; y < h; y += 1) {
      if (count > 0) dst[y * w + x] = 1;
      const outY = y - r;
      if (outY >= 0) count -= tmp[outY * w + x];
      const inY = y + r + 1;
      if (inY < h) count += tmp[inY * w + x];
    }
  }
  return dst;
}

/** 1D separable morphological erosion (square kernel of radius `r`) on a binary 0/1 mask. */
function erodeMask(src: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return src.slice();
  const inv = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i += 1) inv[i] = src[i] ? 0 : 1;
  const dilated = dilateMask(inv, w, h, r);
  for (let i = 0; i < dilated.length; i += 1) dilated[i] = dilated[i] ? 0 : 1;
  return dilated;
}

function buildBarrierMask(
  refPixels: Uint8ClampedArray,
  w: number,
  h: number,
  sx: number,
  sy: number,
  tolerance: number,
  barrierAlphaThreshold: number,
): Uint8Array {
  const sIdx = (sy * w + sx) * 4;
  const sr = refPixels[sIdx], sg = refPixels[sIdx + 1], sb = refPixels[sIdx + 2], sa = refPixels[sIdx + 3];
  const seedTransparent = sa < barrierAlphaThreshold;
  const barrier = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p += 1) {
    const i = p * 4;
    if (seedTransparent) {
      // Lineart mode: any opaque stroke pixel acts as a barrier
      if (refPixels[i + 3] >= barrierAlphaThreshold) barrier[p] = 1;
    } else {
      const dist = Math.max(
        Math.abs(refPixels[i] - sr),
        Math.abs(refPixels[i + 1] - sg),
        Math.abs(refPixels[i + 2] - sb),
        Math.abs(refPixels[i + 3] - sa),
      );
      if (dist > tolerance) barrier[p] = 1;
    }
  }
  return barrier;
}

/**
 * Flood fill using an optional reference layer buffer, gap closing, and area scaling.
 * Returns the number of pixels painted in `targetPixels`.
 */
export function floodFillAdvanced(
  targetPixels: Uint8ClampedArray,
  referencePixels: Uint8ClampedArray | null,
  width: number,
  height: number,
  sx: number,
  sy: number,
  color: RGBA,
  options: SmartFillOptions = {},
): number {
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  if (x0 < 0 || x0 >= width || y0 < 0 || y0 >= height) return 0;

  const selection = options.selection ?? null;
  if (selection && selection[y0 * width + x0] === 0) return 0;

  const tolerance = Math.max(0, Math.min(255, options.tolerance ?? 32));
  const gapClose = Math.max(0, Math.min(20, Math.round(options.gapClosePx ?? 0)));
  const areaScaling = Math.max(-10, Math.min(10, Math.round(options.areaScalingPx ?? 0)));
  const barrierAlpha = options.barrierAlphaThreshold ?? 40;

  const ref = referencePixels ?? targetPixels;
  const rawBarrier = buildBarrierMask(ref, width, height, x0, y0, tolerance, barrierAlpha);
  const closedBarrier = gapClose > 0 ? dilateMask(rawBarrier, width, height, gapClose) : rawBarrier;

  if (closedBarrier[y0 * width + x0] === 1) return 0;

  // BFS flood fill on non-barrier pixels
  let filled: Uint8Array = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;
  const start = y0 * width + x0;
  filled[start] = 1;
  queue[tail++] = start;

  while (head < tail) {
    const p = queue[head++];
    const x = p % width;
    const y = (p - x) / width;

    const tryPush = (np: number) => {
      if (filled[np] || closedBarrier[np]) return;
      if (selection && selection[np] === 0) return;
      filled[np] = 1;
      queue[tail++] = np;
    };

    if (x > 0) tryPush(p - 1);
    if (x + 1 < width) tryPush(p + 1);
    if (y > 0) tryPush(p - width);
    if (y + 1 < height) tryPush(p + width);
  }

  // If gapClose dilated the barrier inward, recover the region up to the original rawBarrier
  if (gapClose > 0) {
    const recovered = dilateMask(filled, width, height, gapClose);
    for (let i = 0; i < recovered.length; i += 1) {
      if (rawBarrier[i] || (selection && selection[i] === 0)) recovered[i] = 0;
    }
    filled = recovered;
  }

  // Apply Area Scaling (expand > 0 to eliminate anti-alias white halo, or contract < 0)
  if (areaScaling > 0) {
    filled = dilateMask(filled, width, height, areaScaling);
    if (selection) {
      for (let i = 0; i < filled.length; i += 1) if (selection[i] === 0) filled[i] = 0;
    }
  } else if (areaScaling < 0) {
    filled = erodeMask(filled, width, height, -areaScaling);
  }

  let count = 0;
  for (let p = 0; p < filled.length; p += 1) {
    if (!filled[p]) continue;
    const o = p * 4;
    targetPixels[o] = color.r;
    targetPixels[o + 1] = color.g;
    targetPixels[o + 2] = color.b;
    targetPixels[o + 3] = color.a;
    count += 1;
  }
  return count;
}

/** Point-in-polygon helper for Close & Fill lasso region. */
function rasterizeLassoPolygon(points: readonly { x: number; y: number }[], w: number, h: number): Uint8Array {
  const mask = new Uint8Array(w * h);
  if (points.length < 3) return mask;
  let minY = h, maxY = 0;
  for (const pt of points) {
    if (pt.y < minY) minY = Math.max(0, Math.floor(pt.y));
    if (pt.y > maxY) maxY = Math.min(h - 1, Math.ceil(pt.y));
  }
  for (let y = minY; y <= maxY; y += 1) {
    const py = y + 0.5;
    const xs: number[] = [];
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const a = points[j], b = points[i];
      if ((a.y <= py && b.y > py) || (b.y <= py && a.y > py)) {
        xs.push(a.x + ((py - a.y) / (b.y - a.y)) * (b.x - a.x));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = Math.max(0, Math.floor(xs[k]));
      const x1 = Math.min(w - 1, Math.floor(xs[k + 1]));
      for (let x = x0; x <= x1; x += 1) mask[y * w + x] = 1;
    }
  }
  return mask;
}

/**
 * Close and Fill (囲って塗る):
 * Fills all closed interior regions completely inside the lasso polygon (not touching
 * the lasso's exterior boundary through open gaps).
 */
export function closeAndFill(
  targetPixels: Uint8ClampedArray,
  referencePixels: Uint8ClampedArray | null,
  width: number,
  height: number,
  lassoPoints: readonly { x: number; y: number }[],
  color: RGBA,
  options: SmartFillOptions = {},
): number {
  const lassoMask = rasterizeLassoPolygon(lassoPoints, width, height);
  const ref = referencePixels ?? targetPixels;
  const barrierAlpha = options.barrierAlphaThreshold ?? 40;
  const gapClose = Math.max(0, Math.min(20, Math.round(options.gapClosePx ?? 0)));

  const rawBarrier = new Uint8Array(width * height);
  for (let p = 0; p < width * height; p += 1) {
    if (ref[p * 4 + 3] >= barrierAlpha) rawBarrier[p] = 1;
  }
  const barrier = gapClose > 0 ? dilateMask(rawBarrier, width, height, gapClose) : rawBarrier;

  // Flood-fill from outside the lasso to mark every region reachable from the exterior
  const exterior = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0, tail = 0;
  for (let p = 0; p < width * height; p += 1) {
    if (lassoMask[p] === 0 && barrier[p] === 0) {
      exterior[p] = 1;
      queue[tail++] = p;
    }
  }
  while (head < tail) {
    const p = queue[head++];
    const x = p % width;
    const y = (p - x) / width;
    const push = (np: number) => {
      if (exterior[np] || barrier[np]) return;
      exterior[np] = 1;
      queue[tail++] = np;
    };
    if (x > 0) push(p - 1);
    if (x + 1 < width) push(p + 1);
    if (y > 0) push(p - width);
    if (y + 1 < height) push(p + width);
  }

  // Every pixel inside lassoMask that is NOT barrier and NOT reachable from exterior is a closed interior!
  let count = 0;
  for (let p = 0; p < width * height; p += 1) {
    if (lassoMask[p] === 1 && !exterior[p] && !rawBarrier[p]) {
      const o = p * 4;
      targetPixels[o] = color.r;
      targetPixels[o + 1] = color.g;
      targetPixels[o + 2] = color.b;
      targetPixels[o + 3] = color.a;
      count += 1;
    }
  }
  return count;
}

/**
 * Fill Unfilled Areas (塗り残し部分に塗る):
 * Detects small transparent islands (area <= maxIslandAreaPx) surrounded by painted/lineart pixels
 * and fills them with `color`.
 */
export function fillUnfilledAreas(
  targetPixels: Uint8ClampedArray,
  referencePixels: Uint8ClampedArray | null,
  width: number,
  height: number,
  color: RGBA,
  maxIslandAreaPx = 256,
  alphaThreshold = 40,
): number {
  const ref = referencePixels ?? targetPixels;
  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let painted = 0;

  for (let start = 0; start < width * height; start += 1) {
    if (visited[start]) continue;
    if (targetPixels[start * 4 + 3] >= alphaThreshold || ref[start * 4 + 3] >= alphaThreshold) {
      visited[start] = 1;
      continue;
    }

    let head = 0, tail = 0;
    visited[start] = 1;
    queue[tail++] = start;
    let touchesEdge = false;

    while (head < tail) {
      const p = queue[head++];
      const x = p % width;
      const y = (p - x) / width;
      if (x === 0 || x === width - 1 || y === 0 || y === height - 1) touchesEdge = true;

      const push = (np: number) => {
        if (visited[np]) return;
        if (targetPixels[np * 4 + 3] >= alphaThreshold || ref[np * 4 + 3] >= alphaThreshold) return;
        visited[np] = 1;
        queue[tail++] = np;
      };
      if (x > 0) push(p - 1);
      if (x + 1 < width) push(p + 1);
      if (y > 0) push(p - width);
      if (y + 1 < height) push(p + width);
    }

    if (!touchesEdge && tail <= maxIslandAreaPx) {
      for (let i = 0; i < tail; i += 1) {
        const o = queue[i] * 4;
        targetPixels[o] = color.r;
        targetPixels[o + 1] = color.g;
        targetPixels[o + 2] = color.b;
        targetPixels[o + 3] = color.a;
      }
      painted += tail;
    }
  }
  return painted;
}
