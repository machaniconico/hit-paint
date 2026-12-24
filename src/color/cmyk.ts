/**
 * Pillar 3: CMYK Print Color Conversion, GCR/TAC Ink Limiting & Soft Proofing.
 * Pure TypeScript (zero ICC library dependencies), Japan Color 2001 Coated-inspired
 * GCR curve with configurable Total Area Coverage (TAC <= 300% / 320%).
 */
import type { RGBA } from '../types';

export interface CMYK {
  /** 0..1 */
  readonly c: number;
  readonly m: number;
  readonly y: number;
  readonly k: number;
}

export interface CmykProfileOptions {
  /** GCR strength 0..1 (default 0.75, Japan Color 2001 Coated-style black generation). */
  readonly gcr?: number;
  /** Maximum Total Area Coverage (default 3.0 = 300% ink limit). */
  readonly maxTac?: number;
}

/**
 * Convert sRGB (0..255) to press-safe CMYK (0..1) with GCR black generation and TAC clamping.
 */
export function rgbToCmyk(r: number, g: number, b: number, opts: CmykProfileOptions = {}): CMYK {
  const gcr = Math.max(0, Math.min(1, opts.gcr ?? 0.75));
  const maxTac = Math.max(1.5, Math.min(4.0, opts.maxTac ?? 3.0));

  const rn = Math.max(0, Math.min(1, r / 255));
  const gn = Math.max(0, Math.min(1, g / 255));
  const bn = Math.max(0, Math.min(1, b / 255));

  const c0 = 1 - rn;
  const m0 = 1 - gn;
  const y0 = 1 - bn;
  const minCmy = Math.min(c0, m0, y0);

  if (minCmy >= 1 - 1e-6) {
    return { c: 0, m: 0, y: 0, k: 1 };
  }

  let k = minCmy * gcr;
  const denom = Math.max(1e-6, 1 - k);
  let c = Math.max(0, Math.min(1, (c0 - k) / denom));
  let m = Math.max(0, Math.min(1, (m0 - k) / denom));
  let y = Math.max(0, Math.min(1, (y0 - k) / denom));

  // Enforce Total Area Coverage (TAC) limit for commercial offset printing
  const tac = c + m + y + k;
  if (tac > maxTac) {
    const excess = tac - maxTac;
    const cmySum = c + m + y;
    if (cmySum > 1e-6) {
      const scale = Math.max(0, (cmySum - excess) / cmySum);
      c *= scale;
      m *= scale;
      y *= scale;
    } else {
      k = Math.min(k, maxTac);
    }
  }

  return { c, m, y, k };
}

/**
 * Convert CMYK (0..1) back to soft-proofed sRGB (0..255) simulating coated paper ink gamut.
 */
export function cmykToSoftProofRgb(cmyk: CMYK): RGBA {
  // Coated paper gamut compression (subtractive ink absorption approximation)
  const r = (1 - Math.min(1, cmyk.c * 0.96 + cmyk.m * 0.04)) * (1 - cmyk.k);
  const g = (1 - Math.min(1, cmyk.m * 0.94 + cmyk.c * 0.04 + cmyk.y * 0.02)) * (1 - cmyk.k);
  const b = (1 - Math.min(1, cmyk.y * 0.92 + cmyk.m * 0.08)) * (1 - cmyk.k);
  return {
    r: Math.round(Math.max(0, Math.min(1, r)) * 255),
    g: Math.round(Math.max(0, Math.min(1, g)) * 255),
    b: Math.round(Math.max(0, Math.min(1, b)) * 255),
    a: 255,
  };
}

/**
 * Apply non-destructive CMYK soft proof across an RGBA buffer (for print preview).
 */
export function softProofRgbaBuffer(
  rgba: Uint8ClampedArray,
  opts: CmykProfileOptions = {},
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a === 0) continue;
    const proof = cmykToSoftProofRgb(rgbToCmyk(rgba[i], rgba[i + 1], rgba[i + 2], opts));
    out[i] = proof.r;
    out[i + 1] = proof.g;
    out[i + 2] = proof.b;
    out[i + 3] = a;
  }
  return out;
}

/**
 * Convert an RGBA pixel buffer (flattened over white) into 4-byte-per-pixel DeviceCMYK bytes (0..255).
 */
export function rgbaToDeviceCmykBytes(
  rgba: Uint8ClampedArray,
  opts: CmykProfileOptions = {},
): Uint8Array {
  const pixelCount = rgba.length / 4;
  const out = new Uint8Array(pixelCount * 4);
  for (let p = 0; p < pixelCount; p += 1) {
    const i = p * 4;
    const a = rgba[i + 3] / 255;
    const r = rgba[i] * a + 255 * (1 - a);
    const g = rgba[i + 1] * a + 255 * (1 - a);
    const b = rgba[i + 2] * a + 255 * (1 - a);
    const cmyk = rgbToCmyk(r, g, b, opts);
    out[i] = Math.round(cmyk.c * 255);
    out[i + 1] = Math.round(cmyk.m * 255);
    out[i + 2] = Math.round(cmyk.y * 255);
    out[i + 3] = Math.round(cmyk.k * 255);
  }
  return out;
}
