import type { PointerSample } from '../types';

/**
 * Headless live-sample stroke stabilizer.
 *
 * The stabilizer runs on a fixed 240 Hz grid.  For every grid tick it advances
 * a critically damped spring whose target is the point interpolated along the
 * incoming raw segment.  Because the tick index is derived from the absolute
 * stroke timestamp, splitting a linear raw segment into 60/120/240 Hz pieces
 * produces the same sequence of smoothed grid samples.
 *
 * Strength-to-response mapping (0 < strength <= 100):
 *
 *   omega = OMEGA_MAX * (OMEGA_MIN / OMEGA_MAX) ** (strength / 100)
 *
 * `omega` is the natural frequency per normalized 240 Hz tick.  Larger
 * strength means a smaller omega, i.e. more lag/attenuation.  The spring is
 * critically damped (damping ratio exactly 1), so a constant target step has
 * the analytic response:
 *
 *   x(n) = target + (x0 - target + (v0 + omega * (x0 - target)) * n)
 *          * exp(-omega * n)
 *
 * Strength 0 is a hard bypass: `onSample` receives every input object
 * unchanged and `finish()` is a no-op.
 *
 * Grid timestamps never move backwards.  A raw timestamp may be a floating
 * point hair before a grid tick; the emitted tick is clamped to that raw time.
 * `finish()` then continues the spring on later ticks (at most 120 samples,
 * including the exact final point) instead of jumping straight to the endpoint.
 */

const TICK_HZ = 240;
const TICK_MS = 1000 / TICK_HZ;

/** A gap larger than this is treated as a discontinuity instead of catch-up. */
const MAX_GAP_MS = 250;
/** At most 60 grid ticks of work are ever emitted for one input sample. */
const MAX_CATCHUP_TICKS = Math.round((MAX_GAP_MS * TICK_HZ) / 1000);
/** Total samples emitted by `finish()`, including the exact final point. */
const MAX_FINISH_SAMPLES = 120;
/** Consider the tail settled once both axes are this close to the endpoint. */
const FINISH_EPSILON = 1e-6;

/** Natural frequency at strength 100 (strongest smoothing). */
const OMEGA_MIN = 0.075;
/** Limiting natural frequency as strength approaches 0 (bypass is separate). */
const OMEGA_MAX = 0.75;

/** Guards floating-point timestamps that land a hair below an exact tick. */
const TICK_EPSILON = 1e-6;

function clampStrength(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 100) return 100;
  return value;
}

function omegaForStrength(strength: number): number {
  return OMEGA_MAX * Math.pow(OMEGA_MIN / OMEGA_MAX, strength / 100);
}

function tickAt(t: number, startT: number): number {
  return Math.floor(((t - startT) * TICK_HZ) / 1000 + TICK_EPSILON);
}

function isFiniteSample(sample: PointerSample): boolean {
  return Number.isFinite(sample.x)
    && Number.isFinite(sample.y)
    && Number.isFinite(sample.pressure)
    && Number.isFinite(sample.t);
}

export interface StrokeStabilizerOptions {
  /** 0 disables the stabilizer; 0 < strength <= 100 increases smoothing. */
  strength: number;
  /** Called synchronously for every emitted sample. */
  onSample: (sample: PointerSample) => void;
}

export interface StrokeStabilizer {
  /** Clamped strength used by this stabilizer (0 = bypass). */
  readonly strength: number;
  /**
   * Feed one raw pointer sample.  Non-finite samples and samples whose
   * timestamp is older than the last accepted one are ignored.  An equal
   * timestamp keeps the newest position/pressure for the next interpolation
   * or the finish tail (without an immediate tick); an identical duplicate is
   * dropped.  Samples after `finish()` are ignored.
   */
  addSample(sample: PointerSample): void;
  /**
   * Advance the enabled spring toward the latest endpoint on a bounded tail
   * (at most 120 emitted samples including the exact final point), then
   * permanently finish the stroke.  The final sample carries the actual raw
   * coordinates and pressure.  Idempotent; repeated calls emit nothing.
   */
  finish(): void;
}

export function createStrokeStabilizer(options: StrokeStabilizerOptions): StrokeStabilizer {
  const { onSample } = options;
  if (typeof onSample !== 'function') {
    throw new TypeError('createStrokeStabilizer requires an onSample callback');
  }

  const strength = clampStrength(options.strength);
  const enabled = strength > 0;
  const omega = enabled ? omegaForStrength(strength) : 0;
  const decay = enabled ? Math.exp(-omega) : 1;

  let finished = false;
  let sampleCount = 0;
  let startT = 0;
  let lastTime = 0;
  let lastInput: PointerSample | null = null;
  let tick = 0;
  let x = 0;
  let y = 0;
  let vx = 0;
  let vy = 0;
  let lastEmittedTime = 0;
  /** True when the latest accepted raw point has not been emitted exactly yet. */
  let pending = false;

  const step = (targetX: number, targetY: number): void => {
    const ex = x - targetX;
    const ey = y - targetY;
    const bx = vx + omega * ex;
    const by = vy + omega * ey;
    x = targetX + (ex + bx) * decay;
    y = targetY + (ey + by) * decay;
    vx = (vx - omega * bx) * decay;
    vy = (vy - omega * by) * decay;
  };

  /** Step without crossing the endpoint on either axis when avoidable. */
  const stepTail = (targetX: number, targetY: number): void => {
    const beforeX = x;
    const beforeY = y;
    step(targetX, targetY);

    if (beforeX === targetX) {
      x = targetX;
      vx = 0;
    } else if ((beforeX - targetX) * (x - targetX) < 0) {
      x = targetX;
      vx = 0;
    }

    if (beforeY === targetY) {
      y = targetY;
      vy = 0;
    } else if ((beforeY - targetY) * (y - targetY) < 0) {
      y = targetY;
      vy = 0;
    }
  };

  const emit = (sample: PointerSample, outX: number, outY: number, pressure: number, time: number): void => {
    lastEmittedTime = time;
    const out: PointerSample = {
      ...sample,
      x: outX,
      y: outY,
      pressure,
      t: time,
    };
    onSample(out);
  };

  const addSample = (sample: PointerSample): void => {
    if (finished) return;

    if (!enabled) {
      onSample(sample);
      return;
    }

    if (!isFiniteSample(sample)) return;

    if (sampleCount === 0) {
      sampleCount = 1;
      startT = sample.t;
      lastTime = sample.t;
      lastInput = sample;
      tick = 0;
      x = sample.x;
      y = sample.y;
      vx = 0;
      vy = 0;
      lastEmittedTime = sample.t;
      pending = false;
      onSample(sample);
      return;
    }

    // Reversed timestamps cannot be interpolated without moving backwards.
    // Ignore them rather than producing a negative segment.
    if (sample.t < lastTime) return;

    if (sample.t === lastTime) {
      // Coalesced input can repeat the timestamp with a newer position or
      // pressure.  Keep the newest raw point for the next interpolation or
      // the finish tail, but do not emit an immediate tick.  A truly
      // identical duplicate is dropped entirely.
      const latest = lastInput!;
      if (
        sample.x === latest.x
        && sample.y === latest.y
        && sample.pressure === latest.pressure
      ) {
        return;
      }
      sampleCount += 1;
      lastInput = sample;
      pending = true;
      return;
    }

    sampleCount += 1;
    const previous = lastInput!;
    const dt = sample.t - lastTime;
    const targetTick = tickAt(sample.t, startT);
    const catchUp = targetTick - tick;

    // A long pause or an unexpectedly large catch-up burst is a
    // discontinuity: jump the spring to the new raw point and emit exactly
    // one sample.  This keeps work per input bounded even for multi-second
    // gaps.
    if (dt > MAX_GAP_MS || catchUp > MAX_CATCHUP_TICKS) {
      tick = Math.max(targetTick, tick + 1);
      x = sample.x;
      y = sample.y;
      vx = 0;
      vy = 0;
      lastInput = sample;
      lastTime = sample.t;
      lastEmittedTime = sample.t;
      pending = false;
      onSample(sample);
      return;
    }

    if (catchUp <= 0) {
      // The new raw point lands inside the tick that was already processed.
      // Keep it as the base for the next interpolation without emitting.
      lastInput = sample;
      lastTime = sample.t;
      pending = true;
      return;
    }

    for (let k = tick + 1; k <= targetTick; k += 1) {
      const scheduled = startT + k * TICK_MS;
      // A raw event accepted a floating-point hair before its grid tick must
      // not make the emitted timestamp run backwards.
      const tickTime = Math.max(lastEmittedTime, Math.min(scheduled, sample.t));
      const span = sample.t - previous.t;
      const u = span > 0 ? Math.min(1, Math.max(0, (tickTime - previous.t) / span)) : 1;
      const targetX = previous.x + (sample.x - previous.x) * u;
      const targetY = previous.y + (sample.y - previous.y) * u;
      const pressure = previous.pressure + (sample.pressure - previous.pressure) * u;

      step(targetX, targetY);
      emit(sample, x, y, pressure, tickTime);
    }

    tick = targetTick;
    lastInput = sample;
    lastTime = sample.t;
    pending = !(x === sample.x && y === sample.y && lastEmittedTime === sample.t);
  };

  const finish = (): void => {
    if (finished) return;
    finished = true;
    if (!enabled || sampleCount <= 1 || !lastInput || !pending) return;

    const target = lastInput;
    let time = Math.max(lastEmittedTime, target.t);
    // Reserve the last allowed emission for the exact raw endpoint.
    for (let i = 0; i < MAX_FINISH_SAMPLES - 1; i += 1) {
      stepTail(target.x, target.y);
      time += TICK_MS;
      emit(target, x, y, target.pressure, time);
      if (Math.abs(x - target.x) <= FINISH_EPSILON && Math.abs(y - target.y) <= FINISH_EPSILON) {
        break;
      }
    }

    // Always finish at the actual last coordinates and pressure.  The next
    // tick keeps the timestamp after the tail, so output stays monotonic.
    time = lastEmittedTime + TICK_MS;
    emit(target, target.x, target.y, target.pressure, time);
  };

  return {
    strength,
    addSample,
    finish,
  };
}
