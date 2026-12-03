/**
 * Wave 4: Color History (カラーヒストリー) & Paint Mixing Palette (混色パレット / 中間色グリッド).
 */
import type { RGBA } from '../types';

export class ColorHistory {
  private readonly items: RGBA[] = [];
  private readonly maxItems: number;

  constructor(maxItems = 32) {
    this.maxItems = Math.max(1, maxItems);
  }

  get colors(): readonly RGBA[] {
    return this.items;
  }

  push(color: RGBA): void {
    const idx = this.items.findIndex(
      (c) => c.r === color.r && c.g === color.g && c.b === color.b && c.a === color.a,
    );
    if (idx >= 0) this.items.splice(idx, 1);
    this.items.unshift({ ...color });
    if (this.items.length > this.maxItems) this.items.length = this.maxItems;
  }

  clear(): void {
    this.items.length = 0;
  }
}

/**
 * Bilinear 4-corner intermediate color grid (CLIP STUDIO PAINT 中間色パレット).
 */
export function buildIntermediateColorGrid(
  topLeft: RGBA,
  topRight: RGBA,
  bottomLeft: RGBA,
  bottomRight: RGBA,
  cols = 5,
  rows = 5,
): RGBA[] {
  const out: RGBA[] = [];
  const cx = Math.max(2, cols);
  const cy = Math.max(2, rows);
  for (let r = 0; r < cy; r += 1) {
    const ty = r / (cy - 1);
    for (let c = 0; c < cx; c += 1) {
      const tx = c / (cx - 1);
      const mix = (k: keyof RGBA) => {
        const top = topLeft[k] + (topRight[k] - topLeft[k]) * tx;
        const bot = bottomLeft[k] + (bottomRight[k] - bottomLeft[k]) * tx;
        return Math.round(top + (bot - top) * ty);
      };
      out.push({ r: mix('r'), g: mix('g'), b: mix('b'), a: mix('a') });
    }
  }
  return out;
}

/**
 * Weighted pigment-like color mix between two RGBA colors (t in 0..1).
 */
export function mixPaintColors(a: RGBA, b: RGBA, t: number): RGBA {
  const u = Math.max(0, Math.min(1, t));
  return {
    r: Math.round(a.r + (b.r - a.r) * u),
    g: Math.round(a.g + (b.g - a.g) * u),
    b: Math.round(a.b + (b.b - a.b) * u),
    a: Math.round(a.a + (b.a - a.a) * u),
  };
}
