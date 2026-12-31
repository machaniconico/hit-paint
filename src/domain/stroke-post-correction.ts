import type { PointerSample } from '../types';

export const MAX_POST_CORRECTION_SAMPLES = 65_536;

const penAxes = ['tiltX', 'tiltY', 'altitude', 'azimuth', 'twist'] as const;
const anglePeriods = { azimuth: 2 * Math.PI, twist: 360 };

export function normalizePostCorrection(strength?: number): number {
  return typeof strength === 'number' && Number.isFinite(strength)
    ? Math.round(Math.max(0, Math.min(100, strength)))
    : 0;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function roundCorner(a: number, b: number, c: number, trim: number, t: number): number {
  const enter = lerp(b, a, trim);
  if (t === 0) return enter;
  const exit = lerp(b, c, trim);
  if (t === 1) return exit;
  return lerp(lerp(enter, b, t), lerp(b, exit, t), t);
}

function normalizeAngle(angle: number, period: number): number {
  const remainder = angle % period;
  return remainder < 0 ? (remainder + period) % period : (remainder || 0);
}

function shortestAngleDelta(angle: number, reference: number, period: number): number {
  const delta = angle - reference;
  if (delta > period / 2) return delta - period;
  if (delta < -period / 2) return delta + period;
  return delta;
}

function roundAngle(a: number, b: number, c: number, trim: number, t: number, period: number): number {
  const middle = normalizeAngle(b, period);
  const start = middle + shortestAngleDelta(normalizeAngle(a, period), middle, period);
  const end = middle + shortestAngleDelta(normalizeAngle(c, period), middle, period);
  return normalizeAngle(roundCorner(start, middle, end, trim, t), period);
}

/** Round each eligible corner with a quadratic through its trimmed approach and departure. */
export function correctStrokeSamples(samples: readonly PointerSample[], strength: number): PointerSample[] | null {
  const trim = normalizePostCorrection(strength) / 200;
  if (trim === 0 || samples.length < 3 || samples.length > MAX_POST_CORRECTION_SAMPLES) return null;
  let lastTime = -Infinity;
  for (const { x, y, pressure, t } of samples) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(pressure) || !Number.isFinite(t)
      || t < lastTime) return null;
    lastTime = t;
  }

  let corrected: PointerSample[] | null = null;
  let previousRounded = false;
  for (let i = 1; i < samples.length - 1; i += 1) {
    const a = samples[i - 1];
    const b = samples[i];
    const c = samples[i + 1];
    const ax = b.x - a.x, ay = b.y - a.y;
    const bx = c.x - b.x, by = c.y - b.y;
    const al = Math.sqrt(ax * ax + ay * ay);
    const bl = Math.sqrt(bx * bx + by * by);
    const lengths = al * bl;
    if (!Number.isFinite(lengths)) return null;
    if (al < 0.01 || bl < 0.01 || Math.abs(ax * by - ay * bx) <= 1e-6 * lengths
      || ax * bx + ay * by <= -0.966 * lengths) {
      corrected?.push(b);
      previousRounded = false;
      continue;
    }

    corrected ??= samples.slice(0, i);
    const dx = bx - ax, dy = by - ay;
    const deviation = trim * Math.sqrt(dx * dx + dy * dy);
    const segments = Math.max(2, Math.min(16, 2 * Math.ceil(Math.sqrt(deviation) / 2)));
    // Consecutive rounded corners at full strength share the segment midpoint.
    for (let step = trim === 0.5 && previousRounded ? 1 : 0; step <= segments; step += 1) {
      const t = step / segments;
      const sample: PointerSample = {
        x: roundCorner(a.x, b.x, c.x, trim, t),
        y: roundCorner(a.y, b.y, c.y, trim, t),
        pressure: roundCorner(a.pressure, b.pressure, c.pressure, trim, t),
        t: roundCorner(a.t, b.t, c.t, trim, t),
      };
      if (b.pointerType !== undefined) sample.pointerType = b.pointerType;
      for (const axis of penAxes) {
        const start = a[axis], middle = b[axis], end = c[axis];
        if (Number.isFinite(start) && Number.isFinite(middle) && Number.isFinite(end)) {
          sample[axis] = axis === 'twist' || axis === 'azimuth'
            ? roundAngle(start!, middle!, end!, trim, t, anglePeriods[axis])
            : roundCorner(start!, middle!, end!, trim, t);
        }
      }
      corrected.push(sample);
    }
    previousRounded = true;
  }
  corrected?.push(samples[samples.length - 1]);
  return corrected;
}
