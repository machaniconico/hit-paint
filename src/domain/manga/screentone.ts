/**
 * Phase 3 (M6, M7): Non-Destructive Halftone Screentone & Moiré Beat Detector.
 * DPI-linked, origin-fixed periodic halftone (dot / line / cross / noise),
 * seamless across tile boundaries, exact 1-bit print output, and moiré beat warning.
 */

export type ScreentoneShape = 'circle' | 'line' | 'cross' | 'noise';

export interface ScreentoneSpec {
  readonly dpi: number;
  readonly lpi: number; // e.g., 60 LPI at 600 DPI => 10 px cell period
  readonly angleDeg: number; // e.g., 45 deg
  readonly density: number; // 0..1 (0 = all white, 1 = all black)
  readonly shape: ScreentoneShape;
  readonly originX?: number;
  readonly originY?: number;
}

/** Deterministic spatial hash in [0, 1) for noise screentone. */
function hash2D(ix: number, iy: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

/**
 * Evaluate halftone spot function in [0, 1] at world pixel coordinate (x, y).
 * Because it depends ONLY on world (x, y) and origin, full-image and tiled
 * evaluation produce byte-identical output with zero seams!
 */
export function evaluateScreentonePixel(spec: ScreentoneSpec, x: number, y: number): 0 | 255 {
  const density = Math.max(0, Math.min(1, spec.density));
  if (density <= 0) return 255; // 0% ink -> pure white
  if (density >= 1) return 0;   // 100% ink -> pure black

  const periodPx = spec.dpi / Math.max(0.1, spec.lpi);
  const rad = (spec.angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const ox = (x + 0.5) - (spec.originX ?? 0);
  const oy = (y + 0.5) - (spec.originY ?? 0);

  // Rotate into screen lattice coordinates
  const rx = (ox * cos + oy * sin) / periodPx;
  const ry = (-ox * sin + oy * cos) / periodPx;

  // Local cell coordinates in [-0.5, 0.5)
  const u = rx - Math.floor(rx) - 0.5;
  const v = ry - Math.floor(ry) - 0.5;

  let threshold: number;
  switch (spec.shape) {
    case 'circle': {
      // Equal-area circular dot mapping: area fraction = pi * r^2 (for r <= 0.5),
      // and complementary corner circles for density > 0.5 so black area matches density within <= 2pt.
      if (density <= 0.5) {
        const r = Math.sqrt(density / Math.PI);
        return Math.hypot(u, v) <= r ? 0 : 255;
      }
      // Dual inverted white dots at cell corners for density > 0.5
      const rWhite = Math.sqrt((1 - density) / Math.PI);
      const cu = u >= 0 ? 0.5 - u : -0.5 - u;
      const cv = v >= 0 ? 0.5 - v : -0.5 - v;
      return Math.hypot(cu, cv) <= rWhite ? 255 : 0;
    }
    case 'line': {
      threshold = Math.abs(v) * 2; // uniform [0, 1] across stripe
      return threshold < density ? 0 : 255;
    }
    case 'cross': {
      // Union of horizontal & vertical bars calibrated to area fraction
      const bar = 1 - Math.sqrt(1 - density);
      return (Math.abs(u) * 2 < bar || Math.abs(v) * 2 < bar) ? 0 : 255;
    }
    case 'noise': {
      threshold = hash2D(Math.floor(x), Math.floor(y));
      return threshold < density ? 0 : 255;
    }
  }
}

/**
 * Render a rectangular region (x0, y0, w, h) of a screentone into a 1-bit grayscale buffer
 * (values strictly in {0, 255}) or RGBA buffer.
 */
export function renderScreentone1Bit(
  spec: ScreentoneSpec,
  x0: number,
  y0: number,
  w: number,
  h: number,
  mask?: Uint8ClampedArray,
  fullWidth?: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h);
  const mw = fullWidth ?? w;
  for (let row = 0; row < h; row += 1) {
    const wy = y0 + row;
    for (let col = 0; col < w; col += 1) {
      const wx = x0 + col;
      if (mask && mask[wy * mw + wx] < 128) {
        out[row * w + col] = 255; // masked out -> white
      } else {
        out[row * w + col] = evaluateScreentonePixel(spec, wx, wy);
      }
    }
  }
  return out;
}

export interface MoireAnalysis {
  readonly warning: boolean;
  readonly beatFrequencyLpi: number;
  readonly beatPeriodPx: number;
  readonly angleDeltaDeg: number;
}

/**
 * M7: Detect visible moiré beat frequency between two overlaid periodic screentones.
 * Two lattices with wavevectors k1, k2 produce a difference beat vector k_beat = k1 - k2.
 * When |k_beat| is non-zero and lower than half the carrier frequency (visible macro pattern),
 * emit a moiré warning with the exact beat frequency.
 */
export function detectScreentoneMoire(a: ScreentoneSpec, b: ScreentoneSpec): MoireAnalysis {
  const radA = (a.angleDeg * Math.PI) / 180;
  const radB = (b.angleDeg * Math.PI) / 180;

  // Fundamental wavevectors in cycles/inch (LPI)
  const kax = a.lpi * Math.cos(radA);
  const kay = a.lpi * Math.sin(radA);
  const kbx = b.lpi * Math.cos(radB);
  const kby = b.lpi * Math.sin(radB);

  // Check 4 rotational symmetries of square lattice (0, 90, 180, 270 deg) for minimum beat
  let minBeat = Infinity;
  for (let rot = 0; rot < 4; rot += 1) {
    const rb = radB + (rot * Math.PI) / 2;
    const rx = b.lpi * Math.cos(rb);
    const ry = b.lpi * Math.sin(rb);
    const beat = Math.hypot(kax - rx, kay - ry);
    if (beat < minBeat) minBeat = beat;
  }

  const rawDelta = Math.abs(((a.angleDeg - b.angleDeg) % 90 + 90) % 90);
  const angleDeltaDeg = Math.min(rawDelta, 90 - rawDelta);
  const carrier = Math.min(a.lpi, b.lpi);
  const beatPeriodPx = minBeat > 1e-6 ? a.dpi / minBeat : Infinity;

  // Visible moiré occurs when beat frequency is non-zero and < 0.35 * carrier LPI
  const warning = minBeat > 1e-4 && minBeat < carrier * 0.35;

  return {
    warning,
    beatFrequencyLpi: minBeat,
    beatPeriodPx,
    angleDeltaDeg,
  };
}
