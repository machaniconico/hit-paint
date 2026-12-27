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
  /** Maximum Total Area Coverage 0..4 (default 3.0 = 300% ink limit). */
  readonly maxTac?: number;
}

export type CmykPrintProfileId =
  | 'JapanColor2001Coated'
  | 'JapanColor2002Newspaper'
  | 'SWOPv2'
  | 'FOGRA39';

export interface CmykPrintProfile {
  readonly id: CmykPrintProfileId;
  readonly label: string;
  readonly gcr: number;
  readonly maxTac: number;
}

export const CMYK_PRINT_PROFILES: Readonly<Record<CmykPrintProfileId, CmykPrintProfile>> = {
  JapanColor2001Coated: {
    id: 'JapanColor2001Coated',
    label: 'Japan Color 2001 Coated',
    gcr: 0.75,
    maxTac: 3.0,
  },
  JapanColor2002Newspaper: {
    id: 'JapanColor2002Newspaper',
    label: 'Japan Color 2002 Newspaper',
    gcr: 0.85,
    maxTac: 2.6,
  },
  SWOPv2: {
    id: 'SWOPv2',
    label: 'SWOP v2',
    gcr: 0.75,
    maxTac: 3.0,
  },
  FOGRA39: {
    id: 'FOGRA39',
    label: 'FOGRA39',
    gcr: 0.75,
    maxTac: 3.2,
  },
};

function normalizedGcr(opts: CmykProfileOptions): number {
  return Math.max(0, Math.min(1, opts.gcr ?? 0.75));
}

function normalizedMaxTac(opts: CmykProfileOptions): number {
  const maxTac = opts.maxTac ?? 3.0;
  return Number.isFinite(maxTac) ? Math.max(0, Math.min(4.0, maxTac)) : 3.0;
}

/** Pre-clamp CMYK separation used for both conversion and TAC diagnostics. */
function unclampedCmyk(r: number, g: number, b: number, gcr: number): CMYK {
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

  const k = minCmy * gcr;
  const denom = Math.max(1e-6, 1 - k);
  const c = Math.max(0, Math.min(1, (c0 - k) / denom));
  const m = Math.max(0, Math.min(1, (m0 - k) / denom));
  const y = Math.max(0, Math.min(1, (y0 - k) / denom));
  return { c, m, y, k };
}

/**
 * Convert sRGB (0..255) to press-safe CMYK (0..1) with GCR black generation and TAC clamping.
 */
export function rgbToCmyk(r: number, g: number, b: number, opts: CmykProfileOptions = {}): CMYK {
  const gcr = normalizedGcr(opts);
  const maxTac = normalizedMaxTac(opts);

  const raw = unclampedCmyk(r, g, b, gcr);
  let { c, m, y, k } = raw;

  // Enforce Total Area Coverage (TAC) limit for commercial offset printing
  const tac = c + m + y + k;
  if (tac > maxTac) {
    if (k >= maxTac) return { c: 0, m: 0, y: 0, k: maxTac };
    const scale = (maxTac - k) / (c + m + y);
    c *= scale;
    m *= scale;
    y *= scale;
  }

  return { c, m, y, k };
}

/**
 * Measure unclamped Total Area Coverage across an RGBA buffer before TAC limiting.
 */
export function analyzeCmykTac(
  rgba: Uint8ClampedArray,
  opts: CmykProfileOptions = {},
): { maxObservedTac: number; exceedingPixels: number; totalOpaquePixels: number } {
  const gcr = normalizedGcr(opts);
  const maxTac = normalizedMaxTac(opts);
  let maxObservedTac = 0;
  let exceedingPixels = 0;
  let totalOpaquePixels = 0;

  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3] / 255;
    if (rgba[i + 3] === 0) continue;
    totalOpaquePixels += 1;
    const r = rgba[i] * a + 255 * (1 - a);
    const g = rgba[i + 1] * a + 255 * (1 - a);
    const b = rgba[i + 2] * a + 255 * (1 - a);
    const raw = unclampedCmyk(r, g, b, gcr);
    const tac = raw.c + raw.m + raw.y + raw.k;
    if (tac > maxObservedTac) maxObservedTac = tac;
    if (tac > maxTac + 1e-9) exceedingPixels += 1;
  }

  return { maxObservedTac, exceedingPixels, totalOpaquePixels };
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
  const maxTacBytes = Math.floor(normalizedMaxTac(opts) * 255);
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

    // Independent rounding can push the sum above the ink limit.
    let excess = out[i] + out[i + 1] + out[i + 2] + out[i + 3] - maxTacBytes;
    while (excess > 0) {
      let largest = i;
      if (out[i + 1] > out[largest]) largest = i + 1;
      if (out[i + 2] > out[largest]) largest = i + 2;
      if (out[largest] === 0) largest = i + 3;
      out[largest] -= 1;
      excess -= 1;
    }
  }
  return out;
}
