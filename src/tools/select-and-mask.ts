import { featherSelection, growSelection, shrinkSelection } from './selection-core';
import { smoothSelection } from './selection-ops';

export interface RefineSelectionParams {
  edgeRadius: number;
  smooth: number;
  feather: number;
  contrast: number;
  shiftEdge: number;
  invert?: boolean;
}

// Separable running means with truncated windows at the document edges.
function guided(pixels: Uint8ClampedArray, mask: Uint8ClampedArray, w: number, h: number, r: number) {
  const line = new Float32Array(Math.max(w, h));
  function mean(data: Float32Array) {
    function pass(count: number, length: number, step: number, stride: number) {
      for (let j = 0; j < count; j++) {
        const base = j * step;
        for (let i = 0; i < length; i++) line[i] = data[base + i * stride];
        let sum = 0;
        for (let i = -r; i < length; i++) {
          if (i + r < length) sum += line[i + r];
          if (i < 0) continue;
          if (i > r) sum -= line[i - r - 1];
          data[base + i * stride] = sum / (Math.min(length, i + r + 1) - Math.max(0, i - r));
        }
      }
    }
    pass(h, w, w, 1);
    pass(w, h, 1, w);
    return data;
  }

  // Fit mask = a * luminance + b locally, then average overlapping fits.
  const luma = (i: number) => (pixels[i*4] * .2126 + pixels[i*4+1] * .7152 + pixels[i*4+2] * .0722)
    * pixels[i*4+3] / 255;
  const light = Float32Array.from(mask, (_, i) => luma(i));
  const a = mean(light.map((v, i) => v * mask[i]));
  const variance = mean(light.map(v => v * v));
  const b = mean(Float32Array.from(mask));
  mean(light);
  for (let i = 0; i < a.length; i++) {
    a[i] = (a[i] - light[i] * b[i]) / (variance[i] - light[i] ** 2 + 16);
    b[i] -= a[i] * light[i];
  }
  mean(a);
  mean(b);
  // Constant neighborhoods outside the boundary band are invariant.
  return mask.map((_, i) => a[i] * luma(i) + b[i]);
}

export function refineSelectionMask(sourcePixels: Uint8ClampedArray, mask: Uint8ClampedArray,
  width: number, height: number, params: RefineSelectionParams, scale = 1): Uint8ClampedArray {
  const size = Math.max(0, width) * Math.max(0, height);
  if (mask.length !== size) {
    const sized = new Uint8ClampedArray(size);
    sized.set(mask.subarray(0, size));
    mask = sized;
  }
  const radius = (v: number, max = 50) => Math.max(0, Math.min(max, Math.round(v)));
  // Compute the shift in document pixels before rounding preview filter radii.
  const edgePx = radius(params.edgeRadius), featherPx = radius(params.feather, 100);
  const shift = radius(Math.abs(params.shiftEdge), 100) * Math.max(edgePx, featherPx, 5) / 100 * scale;
  const scaled = (px: number) => px ? Math.max(1, Math.round(px * scale)) : 0;
  const edge = scaled(edgePx), smooth = scaled(radius(params.smooth)), feather = scaled(featherPx);
  const contrast = radius(params.contrast, 100);
  let result = mask;
  if (mask.some(v => v !== mask[0])) {
    if (edge && sourcePixels.length >= 4 * mask.length) result = guided(sourcePixels, mask, width, height, edge);
    if (smooth) result = smoothSelection({ width, height, mask: result }, smooth).mask;
    if (shift) {
      const adjust = params.shiftEdge > 0 ? growSelection : shrinkSelection;
      const sel = { width, height, mask: result };
      const outer = adjust(sel, Math.ceil(shift)).mask;
      const fraction = shift % 1;
      if (fraction) {
        const inner = shift < 1 ? result : adjust(sel, Math.floor(shift)).mask;
        result = inner.map((v, i) => v + fraction * (outer[i] - v));
      } else result = outer;
    }
    if (feather) result = featherSelection({ width, height, mask: result }, feather).mask;
  }
  if (contrast) {
    const gain = 100 / Math.max(1, 100 - contrast);
    result = result.map(v => contrast === 100 ? (v >= 128 ? 255 : 0) : (v - 127.5) * gain + 127.5);
  }
  if (params.invert) return result.map(v => 255 - v);
  return result === mask ? mask.slice() : result;
}
