import type { Selection } from '../types';
export { selectionBounds } from './selection-bounds';

export interface SelectionTransformParams {
  cx: number; cy: number;
  scaleX: number; scaleY: number;
  rotationRad: number;
  tx: number; ty: number;
}

/** Pixel-index coordinates, as in affineTransformPixels. Outside the image coverage is zero. */
export function transformSelectionMask({ width, height, mask: src }: Selection,
  { cx, cy, scaleX, scaleY, rotationRad, tx, ty }: SelectionTransformParams): Selection {
  const mask = new Uint8ClampedArray(width * height);
  if (!scaleX || !scaleY) return { width, height, mask };
  const c = Math.cos(rotationRad), s = Math.sin(rotationRad);
  const at = (x: number, y: number) => x < 0 || y < 0 || x >= width || y >= height ? 0 : src[y * width + x];
  for (let y = 0; y < height; y++) {
    const dy = y - cy - ty;
    for (let x = 0; x < width; x++) {
      const dx = x - cx - tx;
      const u = cx + (dx * c + dy * s) / scaleX;
      const v = cy + (dy * c - dx * s) / scaleY;
      if (u <= -1 || v <= -1 || u >= width || v >= height) continue;
      const left = Math.floor(u), top = Math.floor(v), fx = u - left, fy = v - top;
      const a = at(left, top) * (1 - fx) + at(left + 1, top) * fx;
      const b = at(left, top + 1) * (1 - fx) + at(left + 1, top + 1) * fx;
      mask[y * width + x] = a + (b - a) * fy;
    }
  }
  return { width, height, mask };
}
