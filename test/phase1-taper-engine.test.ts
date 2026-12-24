import { describe, expect, it } from 'vitest';
import { StoreStrokeEngine } from '../src/engine/store-stroke-engine';
import type { BrushSettings, PointerSample } from '../src/types';
import { DEFAULT_BRUSH } from '../src/types';

const W = 128;
const H = 64;
const SYM = { mode: 'none' as const, centerX: W / 2, centerY: H / 2, slices: 6 };
const DYN = { sizeJitter: 0, opacityJitter: 0, scatter: 0, seed: 0 };

function brushWith(taper?: BrushSettings['taper']): BrushSettings {
  return {
    ...DEFAULT_BRUSH,
    shape: 'pixel',
    size: 10,
    spacing: 0.5,
    opacity: 1,
    flow: 1,
    pressureSize: false,
    pressureOpacity: false,
    tip: undefined,
    taper,
  };
}

function line(x0: number, x1: number, y = 32): PointerSample[] {
  return [
    { x: x0, y, pressure: 1, t: 0 },
    { x: x1, y, pressure: 1, t: 100 },
  ];
}

function run(brush: BrushSettings, samples: PointerSample[], finish = true): StoreStrokeEngine {
  const engine = new StoreStrokeEngine(W, H, brush, false, SYM, DYN);
  for (const sample of samples) engine.addSample(sample);
  if (finish) engine.finishStroke();
  return engine;
}

function at(engine: StoreStrokeEngine, x: number, y: number): number {
  return engine.coverage[y * W + x];
}

describe('Phase 1 R2 stroke taper', () => {
  it('keeps absent, zero, negative and non-finite taper byte-identical to the default path', () => {
    const golden = Array.from(run(brushWith(undefined), line(10, 90)).coverage);
    const variants: Array<BrushSettings['taper']> = [
      { inLength: 0, outLength: 0 },
      { inLength: -3, outLength: -9 },
      { inLength: Number.NaN, outLength: Number.POSITIVE_INFINITY },
      { inLength: Number.NEGATIVE_INFINITY, outLength: Number.NaN },
    ];

    for (const taper of variants) {
      const engine = run(brushWith(taper), line(10, 90));
      expect(Array.from(engine.coverage)).toEqual(golden);
      expect(engine.getBounds()).not.toBeNull();
    }
  });

  it('narrows both endpoints, keeps the middle full, and applies in/out independently', () => {
    const both = run(brushWith({ inLength: 20, outLength: 20 }), line(10, 90));
    expect(at(both, 10, 32)).toBe(0);
    expect(at(both, 50, 32)).toBe(1);
    expect(at(both, 90, 32)).toBe(0);

    const inOnly = run(brushWith({ inLength: 20, outLength: 0 }), line(10, 90));
    expect(at(inOnly, 10, 32)).toBe(0);
    expect(at(inOnly, 50, 32)).toBe(1);
    expect(at(inOnly, 90, 32)).toBe(1);

    const outOnly = run(brushWith({ inLength: 0, outLength: 20 }), line(10, 90));
    expect(at(outOnly, 10, 32)).toBe(1);
    expect(at(outOnly, 50, 32)).toBe(1);
    expect(at(outOnly, 90, 32)).toBe(0);
  });

  it('applies start-only taper live and keeps the same sparse shape through finish', () => {
    const engine = run(brushWith({ inLength: 20, outLength: 0 }), line(10, 90), false);
    expect(at(engine, 10, 32)).toBe(0);
    expect(at(engine, 50, 32)).toBe(1);
    expect(at(engine, 90, 32)).toBe(1);
    const live = engine.coverage.slice();
    engine.finishStroke();
    expect(Array.from(engine.coverage)).toEqual(Array.from(live));
  });

  it('keeps a tap visible even when an in-only stroke moves less than one spacing', () => {
    const engine = run(
      brushWith({ inLength: 20, outLength: 0 }),
      [
        { x: 32, y: 32, pressure: 1, t: 0 },
        { x: 32.5, y: 32, pressure: 1, t: 1 },
      ],
      false,
    );
    expect(at(engine, 32, 32)).toBe(1);
    engine.finishStroke();
    expect(at(engine, 32, 32)).toBe(1);
  });

  it('leaves a single quick tap visible before and after finish', () => {
    const tap: PointerSample[] = [{ x: 32, y: 32, pressure: 1, t: 0 }];
    const tapered = run(brushWith({ inLength: 20, outLength: 20 }), tap, false);
    expect(at(tapered, 32, 32)).toBe(1);

    tapered.finishStroke();
    expect(at(tapered, 32, 32)).toBe(1);

    const plain = run(brushWith(undefined), tap);
    expect(Array.from(tapered.coverage)).toEqual(Array.from(plain.coverage));
  });

  it('narrows the start of an incremental stroke live and waits for release to narrow the end', () => {
    const brush = { ...brushWith({ inLength: 18, outLength: 24 }), size: 20, spacing: 0.12 };
    const samples = Array.from({ length: 85 }, (_, i) => ({ x: 14 + i, y: 32, pressure: 1, t: i }));
    const render = (readCoverage: boolean) => {
      const engine = run(brush, samples.slice(0, 1), false);
      if (readCoverage) void engine.coverage;
      for (const sample of samples.slice(1)) engine.addSample(sample);
      const alphaAt = (x: number) => engine.preview.coverage[32 * W + x];
      expect(alphaAt(14)).toBe(0);
      expect(alphaAt(26)).toBe(1);
      expect(alphaAt(98)).toBe(1);
      engine.finishStroke();
      expect(alphaAt(98)).toBe(0);
      return engine.coverage;
    };

    expect(render(true)).toEqual(render(false));
  });

  it('is idempotent across repeated finishStroke calls', () => {
    const engine = run(brushWith({ inLength: 12, outLength: 18 }), line(10, 90), false);
    engine.finishStroke();
    const once = engine.coverage.slice();
    engine.finishStroke();
    engine.finishStroke();
    expect(Array.from(engine.coverage)).toEqual(Array.from(once));
  });

  it('preserves legacy same-array writes and the exposed Float32Array identity across finish', () => {
    const engine = run(brushWith({ inLength: 15, outLength: 15 }), line(10, 90), false);
    const coverage = engine.coverage;
    expect(coverage).toBeInstanceOf(Float32Array);
    expect(engine.coverage).toBe(coverage);

    const outside = coverage.length - 1;
    const narrowedStart = 32 * W + 10;
    coverage[outside] = 0.75;
    coverage[narrowedStart] = 0.625;

    engine.finishStroke();
    expect(engine.coverage).toBe(coverage);
    expect(coverage[outside]).toBe(0.75);
    expect(coverage[narrowedStart]).toBe(0.625);
    expect(coverage[32 * W + 50]).toBe(1);
  });

  it('keeps legacy writes through the live start-taper rebuild', () => {
    const engine = new StoreStrokeEngine(W, H, brushWith({ inLength: 20, outLength: 0 }), false, SYM, DYN);
    engine.addSample({ x: 10, y: 32, pressure: 1, t: 0 });
    const coverage = engine.coverage;
    const marker = coverage.length - 2;
    coverage[marker] = 0.5;

    engine.addSample({ x: 90, y: 32, pressure: 1, t: 100 });
    expect(engine.coverage).toBe(coverage);
    expect(coverage[marker]).toBe(0.5);
    expect(at(engine, 10, 32)).toBe(0);
    expect(at(engine, 50, 32)).toBe(1);
  });

  it('keeps an exact two-dab both-ended short tapered stroke visible before and after release', () => {
    const engine = run(brushWith({ inLength: 1, outLength: 1 }), line(30, 35), false);
    const visible = () => Array.from(engine.coverage).filter((v) => v > 0).length;
    expect(visible()).toBeGreaterThan(0);

    engine.finishStroke();
    expect(visible()).toBeGreaterThan(0);
    expect(Math.max(...Array.from(engine.coverage))).toBeGreaterThan(0.5);
  });

  it('keeps 1px jitter with long taper lengths visible live and after release', () => {
    const brush = { ...brushWith({ inLength: 18, outLength: 18 }), spacing: 0.08 };
    const engine = run(brush, line(30, 31), false);
    const visible = () => Array.from(engine.coverage).filter((v) => v > 0).length;
    expect(visible()).toBeGreaterThan(0);

    engine.finishStroke();
    expect(visible()).toBeGreaterThan(0);
    expect(Math.max(...Array.from(engine.coverage))).toBeGreaterThan(0.5);
  });

  it('leaves a meaningful dab when six dabs overlap inside both taper zones', () => {
    const brush = { ...brushWith({ inLength: 18, outLength: 18 }), spacing: 0.1 };
    const engine = run(brush, line(30, 35), false);
    const visible = () => Array.from(engine.coverage).filter((v) => v > 0).length;
    expect(visible()).toBeGreaterThan(0);

    engine.finishStroke();
    expect(visible()).toBeGreaterThan(0);
    expect(Math.max(...Array.from(engine.coverage))).toBeGreaterThan(0.5);
  });

  it.each([{ inLength: 40, outLength: 0 }, { inLength: 0, outLength: 40 }])(
    'keeps short tip strokes whose tapered coverage would round to zero ($inLength, $outLength)',
    (taper) => {
      const brush = {
        ...brushWith(taper),
        opacity: 0.003,
        tip: { width: 1, height: 1, data: Float32Array.of(1) },
      };
      const engine = run(brush, line(30, 35), false);
      const hasInk = () => {
        const pixels = new Uint8ClampedArray(W * H * 4);
        engine.commit(pixels, { r: 255, g: 255, b: 255, a: 255 });
        return pixels.some((value, index) => index % 4 === 3 && value > 0);
      };

      expect(hasInk()).toBe(true);
      engine.finishStroke();
      expect(hasInk()).toBe(true);
    },
  );

  it('leaves zero-flow and fully off-canvas tapered strokes empty', () => {
    const brush = brushWith({ inLength: 1, outLength: 1 });
    const offCanvas = run(brush, line(-30, -25));
    const zeroFlow = run({ ...brush, flow: 0 }, line(30, 35));
    for (const engine of [offCanvas, zeroFlow]) {
      expect(engine.getBounds()).toBeNull();
      expect(engine.coverage.every((value) => value === 0)).toBe(true);
    }
  });

  it('keeps a short opted-in 4K stroke under 2 MiB in five sparse planes across finish', () => {
    const width = 4096;
    const height = 3072;
    const engine = new StoreStrokeEngine(
      width,
      height,
      brushWith({ inLength: 20, outLength: 20 }),
      false,
      { mode: 'none', centerX: width / 2, centerY: height / 2, slices: 6 },
      DYN,
    );
    engine.addSample({ x: 2000, y: 1500, pressure: 1, t: 0 });
    engine.addSample({ x: 2200, y: 1500, pressure: 1, t: 100 });

    const buf = (engine as unknown as { buf: { retainedBytes(): number; isDense(p?: number): boolean } }).buf;
    engine.finishStroke();

    for (let plane = 0; plane < 5; plane += 1) {
      expect(buf.isDense(plane)).toBe(false);
    }
    expect(buf.retainedBytes()).toBeLessThan(2 * 1024 * 1024);
  });

  it('replays only local exit dabs and matches whole replay for tip, scatter and mirrored ink', () => {
    const width = 512;
    const height = 128;
    const tipData = Float32Array.of(
      0.2, 0.7, 1, 0.4,
      0.9, 1, 0.6, 0.1,
      0.3, 0.8, 0.5, 0.2,
    );
    const brush: BrushSettings = {
      ...brushWith({ inLength: 0, outLength: 60 }),
      shape: 'round',
      size: 12,
      spacing: 0.2,
      tip: { width: 4, height: 3, data: tipData },
      tipFollowStroke: true,
      tipAngle: 0.3,
      tipAngleJitter: 0.25,
      tipScatter: 3,
      tipScatterDensity: 3,
    };
    const samples = Array.from({ length: 24 }, (_, i) => ({
      x: 20 + i * 20,
      y: 64 + Math.sin(i / 2) * 8,
      pressure: 1,
      t: i,
    }));
    const make = (symmetric: boolean) => {
      const engine = new StoreStrokeEngine(
        width,
        height,
        brush,
        false,
        symmetric
          ? { mode: 'vertical', centerX: width / 2, centerY: height / 2, slices: 6 }
          : { mode: 'none', centerX: width / 2, centerY: height / 2, slices: 6 },
        DYN,
      );
      for (const sample of samples) engine.addSample(sample);
      return engine;
    };
    const local = make(true);
    const whole = make(true);
    (whole as unknown as { legacyCoverageExposed: boolean }).legacyCoverageExposed = true;

    const dabs = (local as unknown as { taperDabs: Array<unknown> }).taperDabs;
    let replayStamps = 0;
    const original = (local as unknown as { stamp: (...args: unknown[]) => void }).stamp.bind(local);
    (local as unknown as { stamp: (...args: unknown[]) => void }).stamp = (...args) => {
      replayStamps += 1;
      original(...args);
    };

    local.finishStroke();
    whole.finishStroke();

    expect(replayStamps).toBeGreaterThan(0);
    expect(replayStamps).toBeLessThan(dabs.length);
    expect(Array.from(local.coverage)).toEqual(Array.from(whole.coverage));

    const localPixels = new Uint8ClampedArray(width * height * 4);
    const wholePixels = new Uint8ClampedArray(width * height * 4);
    local.commit(localPixels, { r: 180, g: 40, b: 90, a: 255 });
    whole.commit(wholePixels, { r: 180, g: 40, b: 90, a: 255 });
    expect(Array.from(localPixels)).toEqual(Array.from(wholePixels));
  });

  it('matches whole replay for color dynamics and airbrush accumulation on the local exit path', () => {
    const width = 256;
    const height = 96;
    const brush: BrushSettings = {
      ...brushWith({ inLength: 24, outLength: 48 }),
      shape: 'round',
      size: 9,
      spacing: 0.18,
      airbrushFlow: 0.3,
      airbrushCeiling: 0.9,
      colorDynamics: { hueJitter: 0.5, satJitter: 0.3, valueJitter: 0.2, fgBgJitter: 0.4 },
    };
    const samples = Array.from({ length: 18 }, (_, i) => ({
      x: 20 + i * 12,
      y: 48 + (i % 3),
      pressure: 1,
      t: i,
    }));
    const make = () => {
      const engine = new StoreStrokeEngine(
        width,
        height,
        brush,
        false,
        { mode: 'none', centerX: width / 2, centerY: height / 2, slices: 6 },
        DYN,
        { r: 200, g: 30, b: 120, a: 255 },
      );
      for (const sample of samples) engine.addSample(sample);
      return engine;
    };
    const local = make();
    const whole = make();
    (whole as unknown as { legacyCoverageExposed: boolean }).legacyCoverageExposed = true;

    const dabs = (local as unknown as { taperDabs: Array<unknown> }).taperDabs;
    let replayStamps = 0;
    const original = (local as unknown as { stamp: (...args: unknown[]) => void }).stamp.bind(local);
    (local as unknown as { stamp: (...args: unknown[]) => void }).stamp = (...args) => {
      replayStamps += 1;
      original(...args);
    };

    local.finishStroke();
    whole.finishStroke();

    expect(replayStamps).toBeGreaterThan(0);
    expect(replayStamps).toBeLessThan(dabs.length);

    const localBuf = (local as unknown as { buf: { get(i: number, p?: number): number } }).buf;
    const wholeBuf = (whole as unknown as { buf: { get(i: number, p?: number): number } }).buf;
    for (let plane = 0; plane < 5; plane += 1) {
      for (let index = 0; index < width * height; index += 1) {
        if (localBuf.get(index, plane) !== wholeBuf.get(index, plane)) {
          throw new Error(`plane ${plane} differs at ${index}`);
        }
      }
    }

    const localPixels = new Uint8ClampedArray(width * height * 4);
    const wholePixels = new Uint8ClampedArray(width * height * 4);
    local.commit(localPixels, { r: 200, g: 30, b: 120, a: 255 });
    whole.commit(wholePixels, { r: 200, g: 30, b: 120, a: 255 });
    expect(Array.from(localPixels)).toEqual(Array.from(wholePixels));
  });
});
