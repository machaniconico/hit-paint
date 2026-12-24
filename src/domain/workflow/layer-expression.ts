/**
 * Wave 4: Layer Property Effects & Selection Helpers
 * - Expression Color (表現色: color / gray / monochrome 1-bit threshold)
 * - Non-destructive Border Effect (境界効果 / フチ取り)
 * - Create Selection from Layer Alpha (レイヤーから選択範囲を作成)
 * - Quick Mask conversion (クイックマスク <-> 選択範囲)
 */
import type { RGBA } from '../../types';

export type ExpressionColorMode = 'color' | 'gray' | 'monochrome';

/**
 * Convert an RGBA pixel buffer to the specified expression color mode.
 * Returns a fresh Uint8ClampedArray (non-destructive).
 */
export function applyExpressionColor(
  pixels: Uint8ClampedArray,
  mode: ExpressionColorMode,
  monoThreshold = 128,
): Uint8ClampedArray {
  if (mode === 'color') return pixels.slice();
  const out = new Uint8ClampedArray(pixels.length);
  for (let i = 0; i < pixels.length; i += 4) {
    const a = pixels[i + 3];
    if (a === 0) continue;
    const lum = Math.round(0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]);
    const v = mode === 'gray' ? lum : (lum >= monoThreshold ? 255 : 0);
    out[i] = v;
    out[i + 1] = v;
    out[i + 2] = v;
    out[i + 3] = mode === 'monochrome' ? (a >= monoThreshold ? 255 : 0) : a;
  }
  return out;
}

/**
 * Non-destructive Border Effect (境界効果・フチ取り):
 * Adds an outer outline of `borderWidth` px around opaque pixels of `pixels`.
 */
export function applyBorderEffect(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  borderWidth: number,
  borderColor: RGBA,
  alphaThreshold = 32,
): Uint8ClampedArray {
  const r = Math.max(1, Math.min(32, Math.round(borderWidth)));
  const out = pixels.slice();
  const rSq = r * r;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      if (pixels[idx + 3] >= alphaThreshold) continue;

      let nearOpaque = false;
      for (let dy = -r; dy <= r && !nearOpaque; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -r; dx <= r; dx += 1) {
          if (dx * dx + dy * dy > rSq) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          if (pixels[(ny * width + nx) * 4 + 3] >= alphaThreshold) {
            nearOpaque = true;
            break;
          }
        }
      }

      if (nearOpaque) {
        out[idx] = borderColor.r;
        out[idx + 1] = borderColor.g;
        out[idx + 2] = borderColor.b;
        out[idx + 3] = borderColor.a;
      }
    }
  }
  return out;
}

/**
 * Create an 8-bit selection mask from a layer's non-transparent pixels (レイヤーから選択範囲).
 */
export function createSelectionFromLayerAlpha(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8ClampedArray {
  const mask = new Uint8ClampedArray(width * height);
  for (let p = 0; p < width * height; p += 1) {
    mask[p] = pixels[p * 4 + 3];
  }
  return mask;
}

/**
 * Quick Mask overlay conversion: selection mask <-> red translucent RGBA overlay.
 */
export function selectionToQuickMaskOverlay(
  mask: Uint8ClampedArray,
  overlayAlpha = 120,
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(mask.length * 4);
  for (let p = 0; p < mask.length; p += 1) {
    if (mask[p] > 0) {
      const o = p * 4;
      rgba[o] = 255;
      rgba[o + 1] = 40;
      rgba[o + 2] = 40;
      rgba[o + 3] = Math.round((mask[p] / 255) * overlayAlpha);
    }
  }
  return rgba;
}
