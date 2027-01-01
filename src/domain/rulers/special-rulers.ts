import { isValidStrokeCoord, MAX_STROKE_COORD as cap } from '../stroke-coord';

export type RulerPoint = Readonly<{ x: number; y: number }>;
type P = RulerPoint;
export type SpecialRulerSpec = Readonly<
  | { kind: 'parallel'; origin: P; angleRad: number }
  | { kind: 'radial'; center: P }
  | { kind: 'concentric'; center: P; aspect: number; angleRad: number; guideRadiusPx: number }
  | { kind: 'focus'; center: P; innerRadiusPx: number; outerRadiusPx: number }
  | { kind: 'curve'; points: readonly [P, P, P, P] }
>;
export type SpecialRulerKind = SpecialRulerSpec['kind'];
export type SpecialRulerLock = Readonly<
  | { kind: 'parallel'; anchor: P }
  | { kind: 'radial'; ray: P | null }
  | { kind: 'concentric'; a: number }
  | { kind: 'focus'; ray: P }
  | { kind: 'curve'; t: number }
>;
export type SpecialRulerSnap = { point: P | null; lock: SpecialRulerLock };

const scale = (p: P, factor: number) => ({ x: p.x * factor, y: p.y * factor });
const sub = (p: P, q: P) => ({ x: p.x - q.x, y: p.y - q.y });
const add = (p: P, u: P, d = 1) => ({ x: p.x + d * u.x, y: p.y + d * u.y });
const dot = (p: P, q: P) => p.x * q.x + p.y * q.y;
const length = (p: P) => Math.hypot(p.x, p.y);
function axis(angle: number): P {
  const x = Math.cos(angle), y = Math.sin(angle);
  const quarter = Math.PI / 2;
  // Quarter turns are exact so that they add no cross term between the axes.
  return Math.round(angle / quarter) * quarter === angle && Math.abs(x * y) < 1e-9
    ? { x: Math.round(x) + 0, y: Math.round(y) + 0 } : { x, y };
}
function rotate(p: P, u: P) {
  return { x: p.x * u.x - p.y * u.y, y: p.y * u.x + p.x * u.y };
}
function ray(p: P) {
  const d = length(p);
  return d <= 0.25 ? null : { x: p.x / d, y: p.y / d };
}
// Scale first because the length of a subnormal vector rounds to a whole subnormal step.
function normalize(p: P): P {
  const m = Math.max(Math.abs(p.x), Math.abs(p.y));
  const q = { x: p.x / m, y: p.y / m };
  return scale(q, 1 / length(q));
}

export function createDefaultSpecialRuler(kind: SpecialRulerKind, width: number, height: number): SpecialRulerSpec {
  const center = { x: width / 2, y: height / 2 };
  const g = Math.min(cap, Math.max(1, Math.min(width, height) / 6));
  switch (kind) {
    case 'parallel': return { kind, origin: center, angleRad: 0 };
    case 'radial': return { kind, center };
    case 'concentric': return { kind, center, aspect: 1, angleRad: 0, guideRadiusPx: g };
    case 'focus': return { kind, center, innerRadiusPx: g / 2, outerRadiusPx: Math.min(cap, 2 * g) };
    case 'curve': return { kind, points: [
      add(center, { x: -g, y: 0 }), add(center, { x: 0, y: -g }),
      add(center, { x: 0, y: g }), add(center, { x: g, y: 0 }),
    ] };
  }
}

const valid = (p: unknown): p is P => isValidStrokeCoord((p as P)?.x, (p as P)?.y);
const rounding = 4 * Number.EPSILON;
// Pull a coordinate back to the cap only when its excess is within the rounding error of the offset.
function addWithinCap(p: P, offset: P, error: number): P {
  const coord = (n: number) => Math.abs(n) > cap && Math.abs(n) - cap <= error ? Math.sign(n) * cap : n;
  return { x: coord(p.x + offset.x), y: coord(p.y + offset.y) };
}
const isOnRay = (delta: P, u: P) => dot(delta, u) >= 0
  && Math.abs(delta.x * u.y - delta.y * u.x) <= rounding * length(delta);
const between = (n: number, min: number, max: number) => Number.isFinite(n) && n >= min && n <= max;
export function isSpecialRulerSpec(value: unknown): value is SpecialRulerSpec {
  const s = value as SpecialRulerSpec;
  switch (s?.kind) {
    case 'parallel': return valid(s.origin) && Number.isFinite(s.angleRad);
    case 'radial': return valid(s.center);
    case 'focus': return valid(s.center) && between(s.outerRadiusPx, 0, cap) && between(s.innerRadiusPx, 0, s.outerRadiusPx);
    case 'concentric': return valid(s.center) && between(s.aspect, .1, 1)
      && Number.isFinite(s.angleRad) && between(s.guideRadiusPx, 1, cap);
    case 'curve': return Array.isArray(s.points) && s.points.length === 4 && [...s.points].every(valid);
    default: return false;
  }
}
const unit = (p: P) => valid(p) && Math.abs(length(p) - 1) < 1e-10;
function validLock(l: SpecialRulerLock) {
  switch (l.kind) {
    case 'parallel': return valid(l.anchor);
    case 'radial': return l.ray === null || unit(l.ray);
    case 'concentric': return between(l.a, 0, 20 * Math.SQRT2 * cap);
    case 'focus': return unit(l.ray);
    case 'curve': return between(l.t, 0, 1);
  }
}

export function serializeSpecialRuler(spec: SpecialRulerSpec): string | null {
  try { return isSpecialRulerSpec(spec) ? JSON.stringify({ version: 1, spec }) : null; }
  catch { return null; }
}
export function deserializeSpecialRuler(json: string): SpecialRulerSpec | null {
  if (typeof json !== 'string') return null;
  try {
    const data = JSON.parse(json);
    return data?.version === 1 && isSpecialRulerSpec(data.spec) ? data.spec : null;
  } catch { return null; }
}

// Ascending power coefficients. Between consecutive critical points the polynomial
// is monotone. Include near-zero critical points for even multiplicity roots.
function evaluate(c: number[], t: number) {
  let v = 0;
  for (let i = c.length - 1; i >= 0; i--) v = v * t + c[i];
  return v;
}
// The cubic distance polynomial uses u = t - 0.5, so its domain is [-0.5, 0.5].
function roots(c: number[], speed: number): number[] {
  while (c.length && c[c.length - 1] === 0) c.pop();
  if (c.length < 2) return [];
  const cuts = [-0.5, ...roots(c.slice(1).map((v, i) => v * (i + 1)), speed), 0.5];
  const tolerance = Math.max(...c.map(Math.abs)) * 1e-14;
  const parameterTolerance = Math.min(1e-16, 1e-12 / Math.max(speed, 1));
  const result: number[] = [];
  for (let i = 1; i < cuts.length; i++) {
    let lo = cuts[i - 1], hi = cuts[i];
    const left = evaluate(c, lo);
    if (i > 1 && Math.abs(left) <= tolerance) result.push(lo);
    if (left * evaluate(c, hi) >= 0) continue;
    while (hi - lo > parameterTolerance) {
      // Split at the curve midpoint first: a root there is exact and mirrored roots stay mirrored.
      const mid = lo < 0 && hi > 0 ? 0 : (lo + hi) / 2;
      if (mid === lo || mid === hi) break;
      const value = evaluate(c, mid);
      if (value === 0) {
        lo = hi = mid;
        break;
      }
      if (value * left > 0) lo = mid;
      else hi = mid;
    }
    result.push((lo + hi) / 2);
  }
  return result;
}

function ellipse(p: P, a: number, b: number): P {
  if (a === 0) return { x: 0, y: 0 };
  const x = Math.abs(p.x), y = Math.abs(p.y);
  const delta = (a - b) * (a + b);
  let q: P;
  if (y === 0) {
    const cos = a > b && x < delta / a ? Math.min(1, a * x / delta) : 1;
    q = { x: a * cos, y: b * Math.sqrt((1 - cos) * (1 + cos)) };
  } else if (x === 0) {
    q = { x: 0, y: b };
  } else {
    // For x,y > 0 the half-angle polynomial has one sign change and
    // opposite signs at 0 and 1. Its unique positive root is the minimum,
    // even when its distance rounds to the same value as an endpoint's.
    const poly = [-b * y, 2 * (a * x - delta), 0, 2 * (a * x + delta), b * y];
    let lo = 0, hi = 1;
    while ((hi - lo) * 2 * a > 1e-12) {
      const mid = (lo + hi) / 2;
      if (mid === lo || mid === hi) break;
      if (evaluate(poly, mid) < 0) lo = mid;
      else hi = mid;
    }
    const u = axis(2 * Math.atan((lo + hi) / 2));
    q = { x: a * u.x, y: b * u.y };
  }
  // Zero reflects with a positive sign.
  return { x: p.x < 0 ? -q.x : q.x, y: p.y < 0 ? -q.y : q.y };
}

function cubic([a, b, c, d]: readonly P[], p: P, last?: number): SpecialRulerSnap {
  const e = sub(b, a), f = sub(c, b), g = sub(d, c);
  const speed = 3 * Math.max(length(e), length(f), length(g));
  if (!speed) return { point: a, lock: { kind: 'curve', t: 0 } };
  // Expand B(0.5 + u) - p around the midpoint to preserve symmetry near u = 0.
  // Convolve with the derivative to obtain the stationary distance equation.
  const midpoint = add(scale(add(sub(a, p), sub(d, p)), 1 / 8), add(sub(b, p), sub(c, p)), 3 / 8);
  const coeff = [
    midpoint,
    scale(add(add(e, g), f, 2), 3 / 4),
    scale(sub(g, e), 3 / 2),
    sub(sub(g, f), sub(f, e)),
  ];
  const poly = Array(6).fill(0);
  for (let i = 0; i <= 3; i++) {
    for (let j = 1; j <= 3; j++) poly[i + j - 1] += j * dot(coeff[i], coeff[j]);
  }
  const us = [-0.5, ...roots(poly, speed), 0.5];
  // A minimum has decreasing distance on the left and increasing on the right.
  const candidates = us.filter((u, i) =>
    (!i || evaluate(poly, (us[i - 1] + u) / 2) <= 0) &&
    (u === 0.5 || evaluate(poly, (us[i + 1] + u) / 2) >= 0)
  ).map(u => {
    const t = 0.5 + u;
    const s = 1 - t;
    const point = add(add(scale(a, s ** 3), b, 3 * s * s * t), add(scale(c, 3 * s * t * t), d, t ** 3));
    return { t, point, distance: length(sub(point, p)) };
  });
  const limit = Math.min(...candidates.map(q => q.distance)) + (last === undefined ? 1e-6 : 1);
  const best = candidates.filter(q => q.distance <= limit).reduce((prev, q) => {
    if (last !== undefined) {
      const diff = Math.abs(q.t - last) - Math.abs(prev.t - last);
      // Allow only for the last bits of the roots when comparing parameter distances.
      if (Math.abs(diff) > 1e-15) return diff < 0 ? q : prev;
    }
    return q.t < prev.t ? q : prev;
  });
  // The curve stays in the hull of its valid control points, so any excess over the cap is rounding.
  const clamp = (n: number) => Math.min(cap, Math.max(-cap, n));
  return { point: { x: clamp(best.point.x), y: clamp(best.point.y) }, lock: { kind: 'curve', t: best.t } };
}

type Concentric = Extract<SpecialRulerSpec, { kind: 'concentric' }>;
function toLocal(s: Concentric, delta: P): P {
  const u = axis(s.angleRad);
  return s.aspect === 1 ? delta : rotate(delta, { x: u.x, y: -u.y });
}
function semiMajor(s: Concentric, delta: P) {
  const q = toLocal(s, delta);
  return Math.hypot(q.x, q.y / s.aspect);
}

export function beginSpecialRulerStroke(s: SpecialRulerSpec, start: P): SpecialRulerSnap | null {
  if (!isSpecialRulerSpec(s) || !valid(start)) return null;
  const kind = s.kind;
  switch (kind) {
    case 'parallel': return { point: start, lock: { kind, anchor: start } };
    case 'radial': {
      const u = ray(sub(start, s.center));
      return { point: u ? start : s.center, lock: { kind, ray: u } };
    }
    case 'concentric': {
      return { point: start, lock: { kind, a: semiMajor(s, sub(start, s.center)) } };
    }
    case 'focus': {
      const result = snapSpecialRulerPoint(s, { kind, ray: ray(sub(start, s.center)) ?? axis(0) }, start);
      return result.point ? result : null;
    }
    case 'curve': return cubic(s.points, start);
  }
}

export function snapSpecialRulerPoint(s: SpecialRulerSpec, lock: SpecialRulerLock, p: P): SpecialRulerSnap {
  const reject = { point: null, lock };
  if (!isSpecialRulerSpec(s) || lock?.kind !== s.kind || !validLock(lock) || !valid(p)) return reject;
  let point: P;
  if (s.kind === 'parallel' && lock.kind === s.kind) {
    const u = axis(s.angleRad);
    const delta = sub(p, lock.anchor);
    point = addWithinCap(lock.anchor, scale(u, dot(delta, u)), rounding * length(delta));
  } else if (s.kind === 'radial' && lock.kind === s.kind) {
    const delta = sub(p, s.center);
    const u = lock.ray ?? ray(delta);
    if (!lock.ray && u) return { point: p, lock: { kind: s.kind, ray: u } };
    if (!u) point = s.center;
    else if (isOnRay(delta, u)) point = p;
    else point = addWithinCap(s.center, scale(u, Math.max(0, dot(delta, u))), rounding * length(delta));
  } else if (s.kind === 'focus' && lock.kind === s.kind) {
    const u = lock.ray;
    const delta = sub(p, s.center);
    const distance = length(delta);
    if (isOnRay(delta, u) && between(distance, s.innerRadiusPx, s.outerRadiusPx)) point = p;
    else {
      const along = dot(delta, u);
      const d = Math.min(s.outerRadiusPx, Math.max(s.innerRadiusPx, along));
      // A radius along a coordinate axis is exact, so its excess is never rounding.
      const isExact = d !== along && (u.x === 0 || u.y === 0);
      const error = isExact ? 0 : rounding * (d === along ? distance : d);
      point = addWithinCap(s.center, scale(u, d), error);
    }
  } else if (s.kind === 'concentric' && lock.kind === s.kind) {
    const delta = sub(p, s.center);
    const a = lock.a;
    const u = axis(s.angleRad);
    // A sample already on the locked ellipse is its own projection.
    if (Math.abs(semiMajor(s, delta) - a) <= rounding * a) point = p;
    else if (s.aspect === 1) {
      const direction = delta.x === 0 && delta.y === 0 ? u : normalize(delta);
      point = addWithinCap(s.center, scale(direction, a), rounding * a);
    } else {
      const q = toLocal(s, delta);
      // Only an inexact rotation can leave a residue on a local axis. Scale by the offset, not
      // by world coordinates, so that neighboring samples far from the origin stay distinct.
      const tolerance = u.x === 0 || u.y === 0 ? 0 : 4 * rounding * length(delta);
      const local = {
        x: Math.abs(q.x) <= tolerance ? 0 : q.x,
        y: Math.abs(q.y) <= tolerance ? 0 : q.y,
      };
      point = addWithinCap(s.center, rotate(ellipse(local, a, a * s.aspect), u), rounding * a);
    }
  } else if (s.kind === 'curve' && lock.kind === s.kind) {
    const result = cubic(s.points, p, lock.t);
    return valid(result.point) ? result : reject;
  } else return reject;
  return valid(point) ? { point, lock } : reject;
}
