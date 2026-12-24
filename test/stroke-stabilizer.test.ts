import { describe, expect, it } from 'vitest';
import { createStrokeStabilizer } from '../src/domain/stroke-stabilizer';
import type { PointerSample } from '../src/types';

const TICK_MS = 1000 / 240;

function sample(partial: Partial<PointerSample> & Pick<PointerSample, 'x' | 'y' | 't'>): PointerSample {
  return { pressure: 1, ...partial };
}

function collect(strength: number) {
  const out: PointerSample[] = [];
  const stabilizer = createStrokeStabilizer({ strength, onSample: (value) => out.push(value) });
  return { out, stabilizer };
}

describe('stroke stabilizer', () => {
  it('bypasses completely at strength 0 with the original objects', () => {
    const { out, stabilizer } = collect(0);
    const first = sample({ x: 1, y: 2, pressure: 0.25, t: 10, pointerType: 'pen' });
    const second = sample({ x: 7, y: 9, pressure: 0.75, t: 20, pointerType: 'touch' });

    stabilizer.addSample(first);
    stabilizer.addSample(second);
    stabilizer.finish();
    stabilizer.finish();

    expect(out).toEqual([first, second]);
    expect(out[0]).toBe(first);
    expect(out[1]).toBe(second);
  });

  it('starts exactly at the first sample and preserves metadata while interpolating pressure', () => {
    const { out, stabilizer } = collect(50);
    const first: PointerSample = {
      x: 0, y: 0, pressure: 0, t: 0,
      altitude: 0.3, azimuth: 1.2, twist: 45, pointerType: 'pen',
    };
    const second: PointerSample = {
      x: 10, y: 20, pressure: 1, t: 2 * TICK_MS,
      altitude: 0.4, azimuth: 1.3, twist: 90, pointerType: 'pen',
    };

    stabilizer.addSample(first);
    stabilizer.addSample(second);

    expect(out[0]).toBe(first);
    expect(out).toHaveLength(3);
    expect(out[1].pressure).toBeCloseTo(0.5, 12);
    expect(out[2].pressure).toBeCloseTo(1, 12);
    expect(out[1]).toMatchObject({ altitude: 0.4, azimuth: 1.3, twist: 90, pointerType: 'pen' });
    expect(out[2]).toMatchObject({ altitude: 0.4, azimuth: 1.3, twist: 90, pointerType: 'pen' });
    expect(out.slice(1).every((value) => Number.isFinite(value.x) && Number.isFinite(value.y))).toBe(true);
  });

  it('matches the analytical critically damped step response on the 240 Hz grid', () => {
    const strength = 62;
    const omega = 0.75 * Math.pow(0.075 / 0.75, strength / 100);
    const { out, stabilizer } = collect(strength);
    stabilizer.addSample(sample({ x: 0, y: 0, t: 0 }));

    for (let n = 1; n <= 8; n += 1) {
      stabilizer.addSample(sample({ x: 1, y: 0, t: n * TICK_MS }));
    }

    expect(out).toHaveLength(9);
    for (let n = 1; n <= 8; n += 1) {
      const expected = 1 - (1 + omega * n) * Math.exp(-omega * n);
      expect(out[n].x).toBeCloseTo(expected, 12);
      expect(out[n].t).toBeCloseTo(n * TICK_MS, 12);
    }
  });

  it('attenuates more strongly as strength increases', () => {
    const responseAtFourTicks = (strength: number) => {
      const { out, stabilizer } = collect(strength);
      stabilizer.addSample(sample({ x: 0, y: 0, t: 0 }));
      for (let n = 1; n <= 6; n += 1) {
        stabilizer.addSample(sample({ x: 100, y: 0, t: n * TICK_MS }));
      }
      return out[4].x;
    };

    const light = responseAtFourTicks(20);
    const heavy = responseAtFourTicks(80);
    expect(light).toBeGreaterThan(heavy);
    expect(heavy).toBeGreaterThan(0);
  });

  it('produces equivalent smoothed samples for 60/120/240 Hz subdivisions of a line', () => {
    const run = (hz: number) => {
      const { out, stabilizer } = collect(55);
      const duration = 1000;
      const steps = Math.round((hz * duration) / 1000);
      for (let i = 0; i <= steps; i += 1) {
        const t = (i * duration) / steps;
        stabilizer.addSample(sample({
          x: t * 2,
          y: t / 2,
          pressure: 0.2 + 0.6 * (t / duration),
          t,
        }));
      }
      return out;
    };

    const at60 = run(60);
    const at120 = run(120);
    const at240 = run(240);

    expect(at60).toHaveLength(241);
    expect(at120).toHaveLength(at60.length);
    expect(at240).toHaveLength(at60.length);
    for (let i = 0; i < at60.length; i += 1) {
      expect(at120[i].x).toBeCloseTo(at60[i].x, 9);
      expect(at120[i].y).toBeCloseTo(at60[i].y, 9);
      expect(at120[i].pressure).toBeCloseTo(at60[i].pressure, 9);
      expect(at120[i].t).toBeCloseTo(at60[i].t, 9);
      expect(at240[i].x).toBeCloseTo(at60[i].x, 9);
      expect(at240[i].y).toBeCloseTo(at60[i].y, 9);
      expect(at240[i].pressure).toBeCloseTo(at60[i].pressure, 9);
      expect(at240[i].t).toBeCloseTo(at60[i].t, 9);
    }
  });

  it('retains the newest position for repeated timestamps while ignoring reversed and non-finite input', () => {
    const { out, stabilizer } = collect(50);
    stabilizer.addSample(sample({ x: 0, y: 0, t: 0 }));
    stabilizer.addSample(sample({ x: 10, y: 0, t: 10 }));
    const emitted = out.length;
    expect(emitted).toBe(3);

    // Coalesced input repeats t=10 with the newest position.  It must not emit
    // an immediate tick, but it replaces the pending raw endpoint.
    stabilizer.addSample(sample({ x: 999, y: 999, pressure: 0.2, t: 10 }));
    expect(out).toHaveLength(emitted);

    // A truly identical duplicate adds nothing.
    stabilizer.addSample(sample({ x: 999, y: 999, pressure: 0.2, t: 10 }));
    expect(out).toHaveLength(emitted);

    // Reversed and non-finite input are still rejected and do not replace it.
    stabilizer.addSample(sample({ x: -5, y: -5, t: 5 }));
    stabilizer.addSample(sample({ x: Number.NaN, y: 0, t: 20 }));
    stabilizer.addSample(sample({ x: 0, y: 0, pressure: Number.NaN, t: 20 }));
    stabilizer.addSample(sample({ x: 0, y: 0, t: Number.POSITIVE_INFINITY }));
    expect(out).toHaveLength(emitted);

    stabilizer.finish();
    const last = out[out.length - 1];
    expect(last.x).toBeCloseTo(999, 12);
    expect(last.y).toBeCloseTo(999, 12);
    expect(last.pressure).toBeCloseTo(0.2, 12);
    expect(last.t).toBeGreaterThanOrEqual(10);
    expect(out.every((value) => Number.isFinite(value.x) && Number.isFinite(value.y))).toBe(true);
  });

  it('keeps a coalesced same-time endpoint through finish', () => {
    const { out, stabilizer } = collect(100);
    stabilizer.addSample(sample({ x: 5, y: 12, pressure: 1, t: 0 }));
    stabilizer.addSample(sample({ x: 15, y: 12, pressure: 1, t: 10 }));
    const beforeCoalesced = out.length;

    stabilizer.addSample(sample({ x: 40, y: 12, pressure: 1, t: 10 }));
    expect(out).toHaveLength(beforeCoalesced);

    stabilizer.finish();
    const final = out[out.length - 1];
    expect(final.x).toBe(40);
    expect(final.y).toBe(12);
    expect(final.t).toBeGreaterThanOrEqual(10);
    for (let i = 1; i < out.length; i += 1) {
      expect(out[i].t).toBeGreaterThanOrEqual(out[i - 1].t);
    }
  });

  it('keeps a same-time first change after start through finish', () => {
    const { out, stabilizer } = collect(100);
    stabilizer.addSample(sample({ x: 5, y: 12, pressure: 1, t: 0 }));
    const beforeCoalesced = out.length;

    stabilizer.addSample(sample({ x: 40, y: 12, pressure: 1, t: 0 }));
    expect(out).toHaveLength(beforeCoalesced);

    stabilizer.finish();
    const final = out[out.length - 1];
    expect(final.x).toBe(40);
    expect(final.y).toBe(12);
    expect(out.length).toBeGreaterThan(beforeCoalesced);
  });

  it('treats gaps above 250 ms as a bounded discontinuity', () => {
    const { out, stabilizer } = collect(80);
    stabilizer.addSample(sample({ x: 0, y: 0, t: 0 }));

    const resumed = sample({ x: 100, y: 200, pressure: 0.4, t: 1000, twist: 12 });
    stabilizer.addSample(resumed);

    expect(out).toHaveLength(2);
    expect(out[1]).toBe(resumed);

    const beforeFinish = out.length;
    stabilizer.finish();
    expect(out).toHaveLength(beforeFinish);
  });

  it('bounds catch-up emissions per input and keeps working after a gap', () => {
    const { out, stabilizer } = collect(60);
    stabilizer.addSample(sample({ x: 0, y: 0, t: 0 }));
    stabilizer.addSample(sample({ x: 100, y: 0, t: 1000 }));
    const afterGap = out.length;

    for (let n = 1; n <= 20; n += 1) {
      const before = out.length;
      stabilizer.addSample(sample({ x: 100 + n, y: n, t: 1000 + n * 4 }));
      expect(out.length - before).toBeLessThanOrEqual(60);
    }
    expect(out.length).toBeGreaterThan(afterGap);
    expect(out.every((value) => Number.isFinite(value.x) && Number.isFinite(value.y))).toBe(true);
  });

  it('finishes at the actual last point and never emits a ghost on repeated finish', () => {
    const { out, stabilizer } = collect(80);
    const first = sample({ x: 0, y: 0, t: 0 });
    const last = sample({ x: 100, y: 50, pressure: 0.3, t: 10, pointerType: 'pen', twist: 33 });
    stabilizer.addSample(first);
    stabilizer.addSample(last);
    const beforeFinish = out.length;
    expect(beforeFinish).toBeGreaterThan(1);

    stabilizer.finish();
    expect(out.length).toBeGreaterThan(beforeFinish);
    expect(out.length).toBeLessThanOrEqual(beforeFinish + 120);
    const final = out[out.length - 1];
    expect(final.x).toBe(100);
    expect(final.y).toBe(50);
    expect(final.pressure).toBe(0.3);
    expect(final.pointerType).toBe('pen');
    expect(final.twist).toBe(33);
    for (let i = 1; i < out.length; i += 1) {
      expect(out[i].t).toBeGreaterThanOrEqual(out[i - 1].t);
    }

    const afterFinish = out.length;
    stabilizer.finish();
    expect(out).toHaveLength(afterFinish);

    stabilizer.addSample(sample({ x: 200, y: 200, t: 20 }));
    expect(out).toHaveLength(afterFinish);
  });

  it('keeps timestamps monotonic when a raw event lands just before a grid tick', () => {
    const { out, stabilizer } = collect(100);
    const start = sample({ x: 0, y: 0, pressure: 0.5, t: 0 });
    const nearTick = sample({ x: 40, y: 90, pressure: 0.5, t: 1000 / 240 - 1e-9 });
    stabilizer.addSample(start);
    stabilizer.addSample(nearTick);

    expect(out).toHaveLength(2);
    expect(out[1].t).toBeLessThanOrEqual(nearTick.t);

    stabilizer.finish();
    for (let i = 1; i < out.length; i += 1) {
      expect(out[i].t).toBeGreaterThanOrEqual(out[i - 1].t);
    }
    const final = out[out.length - 1];
    expect(final.x).toBe(40);
    expect(final.y).toBe(90);
    expect(final.pressure).toBe(0.5);
  });

  it('settles finish with a bounded smooth tail instead of a raw endpoint jump', () => {
    const { out, stabilizer } = collect(100);
    stabilizer.addSample(sample({ x: 0, y: 0, pressure: 0.5, t: 0 }));
    stabilizer.addSample(sample({ x: 40, y: 90, pressure: 0.5, t: 10 }));
    const beforeFinish = out.length;
    const lastBefore = out[out.length - 1];
    const preFinishGap = Math.hypot(40 - lastBefore.x, 90 - lastBefore.y);
    expect(preFinishGap).toBeGreaterThan(50);

    stabilizer.finish();
    const tail = out.slice(beforeFinish);
    expect(tail.length).toBeGreaterThan(1);
    expect(tail.length).toBeLessThanOrEqual(120);
    for (const value of tail) {
      expect(value.x).toBeGreaterThanOrEqual(0);
      expect(value.x).toBeLessThanOrEqual(40);
      expect(value.y).toBeGreaterThanOrEqual(0);
      expect(value.y).toBeLessThanOrEqual(90);
    }

    const final = tail[tail.length - 1];
    expect(final.x).toBe(40);
    expect(final.y).toBe(90);
    expect(final.pressure).toBe(0.5);
    const beforeFinal = tail[tail.length - 2];
    expect(Math.hypot(40 - beforeFinal.x, 90 - beforeFinal.y)).toBeLessThan(2);
    for (let i = 1; i < tail.length; i += 1) {
      expect(tail[i].t).toBeGreaterThanOrEqual(tail[i - 1].t);
    }

    const afterFinish = out.length;
    stabilizer.finish();
    expect(out).toHaveLength(afterFinish);
  });

  it('does not add output on finish for disabled or single-sample strokes', () => {
    const disabled = collect(0);
    const disabledSample = sample({ x: 3, y: 4, t: 0 });
    disabled.stabilizer.addSample(disabledSample);
    disabled.stabilizer.finish();
    expect(disabled.out).toEqual([disabledSample]);

    const single = collect(50);
    const only = sample({ x: 3, y: 4, t: 0 });
    single.stabilizer.addSample(only);
    single.stabilizer.finish();
    single.stabilizer.finish();
    expect(single.out).toEqual([only]);
  });
});
