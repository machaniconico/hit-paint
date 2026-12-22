import type { Selection, RGBA } from '../types';
import { blendBuffer } from '../core/compositor';
import { growSelection, shrinkSelection } from './selection-core';

export type StrokeLocation = 'inside' | 'center' | 'outside';

/** Local median removes specks and fills holes without blurring soft edges.
 * Clip the neighborhood at the document edge so a full mask stays full.
 */
export function smoothSelection(sel: Selection, radius: number): Selection {
  const { width, height, mask: src } = sel;
  const r = Number.isFinite(radius) ? Math.floor(radius) : 0;
  const mask = src.slice();
  if (r < 1) return { width, height, mask };
  const counts = new Int32Array(256);
  for (let y = 0; y < height; y++) {
    counts.fill(0);
    const top = Math.max(0, y - r), bottom = Math.min(height, y + r + 1);
    let median = 0, below = 0, total = 0;
    const column = (x: number, delta: number) => {
      for (let row = top; row < bottom; row++) {
        const v = src[row * width + x];
        counts[v] += delta;
        if (v < median) below += delta;
      }
      total += (bottom - top) * delta;
    };
    for (let x = 0; x < Math.min(r, width); x++) column(x, 1);
    for (let x = 0; x < width; x++) {
      if (x + r < width) column(x + r, 1);
      if (x > r) column(x - r - 1, -1);
      const middle = Math.floor(total / 2);
      while (below > middle) below -= counts[--median];
      while (below + counts[median] <= middle) below += counts[median++];
      mask[y * width + x] = median;
    }
  }
  return { width, height, mask };
}

function band(sel: Selection, width: number, location: StrokeLocation): Selection {
  const n = Number.isFinite(width) ? Math.max(0, Math.round(width)) : 0;
  const inside = location === 'inside' ? n : location === 'outside' ? 0 : Math.ceil(n / 2);
  const outer = growSelection(sel, n - inside);
  const inner = shrinkSelection(sel, inside);
  for (let i = 0; i < outer.mask.length; i++) outer.mask[i] -= inner.mask[i];
  return outer;
}

export function borderSelection(sel: Selection, width: number): Selection {
  return band(sel, width, 'center');
}

export function strokeSelectionMask(
  pixels: Uint8ClampedArray, width: number, height: number, sel: Selection,
  strokeWidth: number, color: RGBA, location: StrokeLocation,
): void {
  if (width !== sel.width || height !== sel.height || strokeWidth <= 0) return;
  const { mask } = band(sel, strokeWidth, location);
  const row = new Uint8ClampedArray(width * 4);
  const { r, g, b, a } = color;
  for (let x = 0; x < width; x++) row.set([r, g, b, a], x * 4);
  for (let y = 0; y < height; y++) {
    const i = y * width;
    blendBuffer(pixels.subarray(i * 4, (i + width) * 4), row, 1, 'normal', mask.subarray(i, i + width));
  }
}

// Match any original seed color. Group seeds by tolerance-sized cells so a
// multicolored selection doesn't require a full palette scan per pixel.
function expand(pixels: Uint8ClampedArray, sel: Selection, tolerance: number, contiguous: boolean): Selection {
  const { width, height } = sel;
  const mask = sel.mask.slice();
  const t = Math.max(0, Math.min(255, Math.floor(tolerance) || 0));
  const cell = (v: number) => Math.floor(v / (t + 1));
  const key = (r: number, g: number, b: number, a: number) => ((r * 256 + g) * 256 + b) * 256 + a;
  const palette = new Map<number, number[]>();
  const seen = new Set<number>();
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const p = 4 * i;
    const r = pixels[p], g = pixels[p+1], b = pixels[p+2], a = pixels[p+3];
    const color = key(r, g, b, a);
    if (seen.has(color)) continue;
    seen.add(color);
    const k = key(cell(r), cell(g), cell(b), cell(a));
    const bucket = palette.get(k);
    if (bucket) bucket.push(p);
    else palette.set(k, [p]);
  }
  const matches = (p: number) => {
    const r = pixels[p], g = pixels[p+1], b = pixels[p+2], a = pixels[p+3];
    if (palette.has(key(cell(r), cell(g), cell(b), cell(a)))) return true;
    for (let i = cell(Math.max(0, r-t)); i <= cell(Math.min(255, r+t)); i++)
      for (let j = cell(Math.max(0, g-t)); j <= cell(Math.min(255, g+t)); j++)
        for (let k = cell(Math.max(0, b-t)); k <= cell(Math.min(255, b+t)); k++)
          for (let l = cell(Math.max(0, a-t)); l <= cell(Math.min(255, a+t)); l++) {
            const bucket = palette.get(key(i,j,k,l));
            if (bucket?.some(q => Math.abs(pixels[q]-r) <= t && Math.abs(pixels[q+1]-g) <= t &&
              Math.abs(pixels[q+2]-b) <= t && Math.abs(pixels[q+3]-a) <= t)) return true;
          }
    return false;
  };
  if (!contiguous) {
    for (let i = 0; palette.size && i < mask.length; i++) if (!mask[i] && matches(4*i)) mask[i] = 255;
  } else {
    const queue = new Uint32Array(mask.length);
    const visited = mask.slice();
    let end = 0;
    const visit = (i: number) => {
      if (visited[i]) return;
      visited[i] = 1;
      if (matches(4*i)) {
        mask[i] = 255;
        queue[end++] = i;
      }
    };
    for (let i = 0; i < mask.length; i++) if (mask[i]) queue[end++] = i;
    for (let j = 0; j < end; j++) {
      const i = queue[j];
      if (i % width) visit(i-1);
      if ((i+1) % width) visit(i+1);
      if (i >= width) visit(i-width);
      if (i+width < mask.length) visit(i+width);
    }
  }
  return { mask, width, height };
}

export const expandToSimilarColor = (pixels: Uint8ClampedArray, sel: Selection, tolerance: number) =>
  expand(pixels, sel, tolerance, false);
export const growContiguousColor = (pixels: Uint8ClampedArray, sel: Selection, tolerance: number) =>
  expand(pixels, sel, tolerance, true);
