import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { activeLayer } from '../../src/core/document';
import { MAX_STROKE_COORD } from '../../src/domain/stroke-coord';
import { correctStrokeSamples } from '../../src/domain/stroke-post-correction';
import { StoreStrokeEngine } from '../../src/engine/store-stroke-engine';
import * as maskPaint from '../../src/tools/mask-paint';
import { useStore } from '../../src/state/store';
import { DEFAULT_BRUSH, IDENTITY_VIEWPORT, type PointerSample } from '../../src/types';
import { Canvas } from '../../src/ui/Canvas';
import {
  extractCoalescedEvents, extractPointerSample, extractPredictedPoints, type PointerLikeEvent,
} from '../../src/ui/pointer-sample';

const event: PointerLikeEvent = { clientX: 22, clientY: 16, timeStamp: 5 };
const point = { x: 4, y: 8 };

describe('pointer event extraction', () => {
  it('preserves pen pressure zero and keeps the fallback for other pointers', () => {
    expect(extractPointerSample({ ...event, pressure: 0, pointerType: 'pen' }, point))
      .toMatchObject({ ...point, pressure: 0, t: 5, pointerType: 'pen' });
    expect(extractPointerSample({ ...event, pressure: -1, pointerType: 'pen' }, point).pressure).toBe(0);
    expect(extractPointerSample({ ...event, pressure: 0, pointerType: 'mouse' }, point).pressure).toBe(0.5);
    expect(extractPointerSample({ ...event, pressure: 1.2, pointerType: 'touch' }, point).pressure).toBe(1);
    expect(extractPointerSample({ ...event, pointerType: 'custom' }, point).pointerType).toBe('custom');
  });

  it('prefers native angles and independently derives any missing angle', () => {
    const tilt = { ...event, tiltX: 45, tiltY: 45 };
    const native = extractPointerSample({ ...tilt, altitudeAngle: 3, azimuthAngle: 5 }, point);
    expect(native).toMatchObject({ tiltX: 45, tiltY: 45, altitude: Math.PI / 2, azimuth: 5 });
    expect(extractPointerSample({ ...tilt, altitudeAngle: -1 }, point))
      .toMatchObject({ altitude: 0, azimuth: Math.PI / 4 });
    expect(extractPointerSample({ ...tilt, azimuthAngle: 5 }, point))
      .toMatchObject({ altitude: expect.closeTo(Math.atan(1 / Math.sqrt(2)), 12), azimuth: 5 });
  });

  it.each([
    [0, 0, Math.PI / 2, 0],
    [45, undefined, Math.PI / 4, 0],
    [-45, -45, Math.atan(1 / Math.sqrt(2)), 5 * Math.PI / 4],
    [90, 0, 0, 0],
    [-90, 0, 0, Math.PI],
    [0, -90, 0, 3 * Math.PI / 2],
    [90, -90, 0, 0],
    [0, 100, 0, Math.PI / 2],
  ])('derives orientation for tilt (%s, %s)', (tiltX, tiltY, altitude, azimuth) => {
    const sample = extractPointerSample({ ...event, tiltX, tiltY }, point);
    expect(sample.altitude).toBeCloseTo(altitude, 12);
    expect(sample.azimuth).toBeCloseTo(azimuth, 12);
  });

  it('normalizes twist and discards non-finite input attributes', () => {
    expect(extractPointerSample({ ...event, twist: -30 }, point).twist).toBe(330);
    expect(extractPointerSample({ ...event, twist: 390 }, point).twist).toBe(30);
    expect(extractPointerSample({
      ...event, pointerType: '', pressure: Infinity, tiltX: NaN, tiltY: -Infinity,
      altitudeAngle: NaN, azimuthAngle: Infinity, twist: NaN, timeStamp: Infinity,
    }, point)).toStrictEqual({
      ...point, pressure: 0.5, tiltX: undefined, tiltY: undefined, altitude: undefined,
      azimuth: undefined, twist: undefined, pointerType: undefined, t: 0,
    });
  });

  it('uses coalesced events in order and falls back to the original event', () => {
    const events = [{ ...event, clientX: 18 }, event];
    expect(extractCoalescedEvents({ ...event, getCoalescedEvents: () => events })).toBe(events);
    const empty = { ...event, getCoalescedEvents: (): PointerLikeEvent[] => [] };
    expect(extractCoalescedEvents(empty)).toEqual([empty]);
    expect(extractCoalescedEvents(event)).toEqual([event]);
  });

  it('filters the original event when getCoalescedEvents throws', () => {
    const native = { ...event, getCoalescedEvents() { throw Error(); } };
    expect(extractCoalescedEvents(native)).toEqual([native]);
    expect(extractCoalescedEvents({ ...native, clientX: Infinity })).toEqual([]);
    expect(extractCoalescedEvents({ ...native, clientY: NaN })).toEqual([]);
  });

  it('drops coalesced events with non-finite client coordinates', () => {
    const infiniteX = { ...event, clientX: Infinity };
    const nanY = { ...event, clientY: NaN };
    const next = { ...event, clientX: 26 };
    expect(extractCoalescedEvents({ ...event, getCoalescedEvents: () => [infiniteX, event, nanY, next] }))
      .toEqual([event, next]);
    expect(extractCoalescedEvents({ ...event, getCoalescedEvents: () => [infiniteX, nanY] })).toEqual([]);
    expect(extractCoalescedEvents(infiniteX)).toEqual([]);
  });

  it('skips predictions that overflow during conversion or become non-finite after snapping', () => {
    const native = { ...event, getPredictedEvents: () => [
      { ...event, clientX: Number.MAX_VALUE }, { ...event, clientX: 10 }, event,
    ] };
    const rect = { left: 0, top: 0 };
    const viewport = { ...IDENTITY_VIEWPORT, zoom: 0.5 };
    expect(extractPredictedPoints(native, rect, viewport)).toEqual([{ x: 20, y: 32 }, { x: 44, y: 32 }]);
    const snap = vi.fn((_: typeof point, pt: typeof point) => pt.x === 20 ? { ...pt, y: NaN } : pt);
    expect(extractPredictedPoints(native, rect, viewport, snap, point)).toEqual([{ x: 44, y: 32 }]);
    expect(snap).toHaveBeenCalledTimes(2);
  });

  it('checks both coordinate limits after conversion and snapping, including the boundary', () => {
    const native = { ...event, getPredictedEvents: () => [
      { clientX: MAX_STROKE_COORD / 2 + 1, clientY: 0 }, { clientX: MAX_STROKE_COORD / 2, clientY: -MAX_STROKE_COORD / 2 }, event,
    ] };
    const viewport = { ...IDENTITY_VIEWPORT, zoom: 0.5 };
    const snap = vi.fn((_: typeof point, pt: typeof point) => pt.x === 44 ? { ...pt, y: -MAX_STROKE_COORD - 1 } : pt);
    expect(extractPredictedPoints(native, { left: 0, top: 0 }, viewport, snap, point))
      .toEqual([{ x: MAX_STROKE_COORD, y: -MAX_STROKE_COORD }]);
    expect(snap).toHaveBeenCalledTimes(2);
  });

  it('limits predictions before filtering, converts coordinates, and snaps with an anchor', () => {
    const rect = { left: 10, top: 4 };
    const viewport = { ...IDENTITY_VIEWPORT, panX: 2, zoom: 2 };
    const snapPoint = (anchor: typeof point, pt: typeof point) => ({ x: pt.x, y: anchor.y });
    const candidates = Array.from({ length: 12 }, (_, i) => ({ clientX: 22 + i * 2, clientY: 16 }));
    candidates[1].clientX = NaN;
    candidates[3].clientY = Infinity;
    const native = { ...event, getPredictedEvents: () => candidates };
    expect(extractPredictedPoints(native, rect, viewport, snapPoint, point))
      .toEqual([5, 7, 9, 10, 11, 12].map(x => ({ x, y: 8 })));
    expect(extractPredictedPoints(native, rect, viewport, snapPoint, null, 1)).toEqual([{ x: 5, y: 6 }]);
    expect(extractPredictedPoints(event, rect, viewport)).toEqual([]);
    expect(extractPredictedPoints({ ...event, getPredictedEvents() { throw Error(); } }, rect, viewport)).toEqual([]);
  });
});

const color = { r: 255, g: 40, b: 0, a: 255 };
const brush = { ...DEFAULT_BRUSH, size: 8, spacing: 1, pressureSize: false, pressureOpacity: false };
const symmetry = { mode: 'none' as const, centerX: 0, centerY: 0, slices: 6 };
const dynamics = { sizeJitter: 0, opacityJitter: 0, scatter: 0, seed: 0 };

function startDocument() {
  const store = useStore.getState();
  store.newDocument(64, 48, 'pen input');
  store.setViewport(IDENTITY_VIEWPORT);
  store.setTool('brush');
  store.setBrush(brush);
  store.setPrimary(color);
  return store;
}

function layerPixels(): Uint8ClampedArray {
  return activeLayer(useStore.getState().doc)!.pixels!;
}

it('ignores invalid raw samples and extreme distances without interrupting the stroke', () => {
  const engine = new StoreStrokeEngine(64, 48, { ...brush, stabilizer: 0 }, false, symmetry, dynamics);
  const first = { x: 8, y: 16, pressure: 1, t: 0 };
  const last = { ...first, x: 40, t: 10 };
  engine.addSample(first);
  // Fail on the first unexpected dab instead of hanging in a synchronous loop.
  const invalid = vi.spyOn(engine as unknown as { emitDab(): void }, 'emitDab')
    .mockImplementation(() => { throw Error('Unexpected dab for invalid input'); });
  engine.addSample({ ...last, pressure: NaN });
  engine.addSample({ ...first, x: Infinity });
  engine.addSample({ ...first, y: NaN });
  engine.addSample({ ...first, x: Number.MAX_VALUE });
  engine.addSample({ ...first, x: Number.MAX_VALUE, y: Number.MAX_VALUE });
  invalid.mockRestore();
  engine.addSample(last);
  engine.finishStroke();
  const actual = new Uint8ClampedArray(64 * 48 * 4);
  engine.commit(actual, color);

  const reference = new StoreStrokeEngine(64, 48, brush, false, symmetry, dynamics);
  reference.addSample(first);
  reference.addSample(last);
  reference.finishStroke();
  const expected = new Uint8ClampedArray(actual.length);
  reference.commit(expected, color);
  expect(expected.some(Boolean)).toBe(true);
  expect(actual).toEqual(expected);
});

it('rejects extreme coordinates before stabilization without generating extra dabs', () => {
  const engine = new StoreStrokeEngine(64, 48, { ...brush, stabilizer: 50 }, false, symmetry, dynamics);
  const positions: number[] = [];
  vi.spyOn(engine as unknown as { emitDab(x: number): void }, 'emitDab').mockImplementation(x => {
    // Bound the test even if a regression would emit millions of dabs.
    if (positions.length >= 5) throw Error('Too many stabilized dabs');
    positions.push(x);
  });
  [8, 1e8, 40].forEach((x, i) => engine.addSample({ x, y: 16, pressure: 1, t: i * 10 }));
  engine.finishStroke();
  expect(positions).toEqual([8, 16, 24, 32, 40]);
});

it.each([MAX_STROKE_COORD, MAX_STROKE_COORD + 1])(
  'paints subsequent samples at minimum step after starting at x=%i', startX => {
    const engine = new StoreStrokeEngine(64, 48, { ...brush, spacing: 0.05, stabilizer: 0 }, false, symmetry, dynamics);
    [startX, 8, 40].forEach((x, i) => engine.addSample({ x, y: 16, pressure: 1, t: i * 10 }));
    engine.finishStroke();
    const pixels = new Uint8ClampedArray(64 * 48 * 4);
    engine.commit(pixels, color);
    const alpha = (x: number) => pixels[(16 * 64 + x) * 4 + 3];
    // Only an accepted first point draws the incoming segment beyond x=40.
    expect(alpha(56) > 0).toBe(startX === MAX_STROKE_COORD);
    for (const x of [8, 24, 40]) expect(alpha(x)).toBeGreaterThan(0);
  },
);

it('paints the full stroke after an extreme first sample', () => {
  const engine = new StoreStrokeEngine(64, 48, { ...brush, stabilizer: 0 }, false, symmetry, dynamics);
  [Number.MAX_VALUE, 8, 40].forEach((x, i) => engine.addSample({ x, y: 16, pressure: 1, t: i * 10 }));
  engine.finishStroke();
  const pixels = new Uint8ClampedArray(64 * 48 * 4);
  engine.commit(pixels, color);
  for (const x of [8, 16, 24, 32, 40]) {
    expect(pixels[(16 * 64 + x) * 4 + 3]).toBeGreaterThan(0);
  }
});

it('keeps dabs finite when pressure drops without movement and spacing shrinks', () => {
  const engine = new StoreStrokeEngine(64, 48, { ...brush, pressureSize: true, stabilizer: 0 }, false, symmetry, dynamics);
  const emit = vi.spyOn(engine as unknown as { emitDab(...args: (number | null)[]): void }, 'emitDab');
  const first = { x: 8, y: 16, pressure: 1, t: 0 };
  engine.addSample(first);
  engine.addSample({ ...first, x: 15, t: 10 });
  engine.addSample({ ...first, x: 15, pressure: 0, t: 20 });
  expect(emit).toHaveBeenCalledTimes(1);
  engine.addSample({ ...first, x: 31, t: 30 });
  engine.finishStroke();
  expect(emit.mock.calls.length).toBeGreaterThan(1);
  for (const [x, y, pressure, , , twist] of emit.mock.calls) {
    expect([x, y, pressure, twist].every(Number.isFinite)).toBe(true);
    expect(pressure).toBeGreaterThanOrEqual(0);
    expect(pressure).toBeLessThanOrEqual(1);
  }
});

it('emits strictly increasing dab positions after a stationary pressure drop', () => {
  const engine = new StoreStrokeEngine(64, 48, { ...brush, pressureSize: true, stabilizer: 0 }, false, symmetry, dynamics);
  const emit = vi.spyOn(engine as unknown as { emitDab(x: number): void }, 'emitDab');
  engine.addSample({ x: 8, y: 16, pressure: 1, t: 0 });
  engine.addSample({ x: 15, y: 16, pressure: 1, t: 10 });
  engine.addSample({ x: 15, y: 16, pressure: 0, t: 20 });
  engine.addSample({ x: 16, y: 16, pressure: 0, t: 30 });
  engine.finishStroke();
  expect(emit.mock.calls.map(([x]) => x)).toEqual([8, 15, 15.5, 16]);
});

describe('stroke input batch', () => {
  it('publishes once and commits exactly the same pixels as individual extensions', () => {
    const samples = [8, 12, 23, 31].map((x, i) => ({ x, y: 12 + i, pressure: i / 3, t: i * 10 }));
    const [first, ...batch] = samples;
    const store = startDocument();
    store.beginStroke(first);
    const before = useStore.getState().previewRev;
    const revisions: number[] = [];
    const unsubscribe = useStore.subscribe(state => revisions.push(state.previewRev));
    try {
      expect(store.extendStrokeBatch([])).toBeUndefined();
      store.extendStrokeBatch(batch);
      expect(revisions).toEqual([before + 1]);
    } finally {
      unsubscribe();
    }
    store.endStroke();
    const actual = layerPixels();
    expect(actual.some(Boolean)).toBe(true);

    startDocument();
    store.beginStroke(first);
    for (const sample of batch) store.extendStroke(sample);
    store.endStroke();
    expect(actual).toEqual(layerPixels());
  });

  it('paints the first valid Quick Mask point after an invalid start', async () => {
    const store = startDocument();
    await store.toggleQuickMaskMode();
    try {
      store.beginStroke({ x: NaN, y: 16, pressure: 1, t: 0 });
      store.extendStrokeBatch([{ x: 8, y: 16, pressure: 1, t: 10 }]);
      store.endStroke();
      expect(useStore.getState().quickMaskBuffer![16 * 64 + 8]).toBeGreaterThan(0);
    } finally {
      startDocument();
    }
  });

  it.each([MAX_STROKE_COORD, MAX_STROKE_COORD + 1])(
    'paints subsequent Quick Mask samples after starting near the corner at x=%i', async startX => {
      const store = startDocument();
      await store.toggleQuickMaskMode();
      try {
        store.beginStroke({ x: startX, y: MAX_STROKE_COORD, pressure: 1, t: 0 });
        store.extendStrokeBatch([{ x: 8, y: 16, pressure: 1, t: 10 }, { x: 40, y: 16, pressure: 1, t: 20 }]);
        store.endStroke();
        const mask = useStore.getState().quickMaskBuffer!;
        // Only the incoming diagonal passes through (24, 32).
        expect(mask[32 * 64 + 24] > 0).toBe(startX === MAX_STROKE_COORD);
        for (const x of [8, 24, 40]) expect(mask[16 * 64 + x]).toBeGreaterThan(0);
      } finally {
        startDocument();
      }
    },
  );

  it('paints the full Quick Mask segment after an extreme first sample', async () => {
    const store = startDocument();
    await store.toggleQuickMaskMode();
    try {
      store.beginStroke({ x: Number.MAX_VALUE, y: 16, pressure: 1, t: 0 });
      store.extendStrokeBatch([{ x: 8, y: 16, pressure: 1, t: 10 }, { x: 40, y: 16, pressure: 1, t: 20 }]);
      store.endStroke();
      const mask = useStore.getState().quickMaskBuffer!;
      for (const x of [8, 24, 40]) expect(mask[16 * 64 + x]).toBeGreaterThan(0);
    } finally {
      startDocument();
    }
  });

  it('skips extreme Quick Mask distances and resumes from the last valid point', async () => {
    const store = startDocument();
    await store.toggleQuickMaskMode();
    const first = { x: 8, y: 16, pressure: 1, t: 0 };
    store.beginStroke(first);
    // Stop a runaway synchronous loop on its first unexpected dab.
    const dab = vi.spyOn(maskPaint, 'paintMaskDab').mockImplementation(() => {
      throw Error('Unexpected Quick Mask dab for extreme distance');
    });
    try {
      store.extendStrokeBatch([{ ...first, x: Number.MAX_VALUE, t: 10 }]);
      expect(dab).not.toHaveBeenCalled();
      dab.mockRestore();
      store.extendStrokeBatch([{ ...first, x: 32, t: 20 }]);
      expect(useStore.getState().quickMaskBuffer![16 * 64 + 20]).toBeGreaterThan(0);
    } finally {
      dab.mockRestore();
      store.endStroke();
      startDocument();
    }
  });

  it('publishes the full Quick Mask batch once and matches individual extensions', async () => {
    const first = { x: 8, y: 8, pressure: 1, t: 0 };
    const batch = [{ ...first, x: 40, t: 10 }, { ...first, x: 40, y: 40, t: 20 }];
    const store = startDocument();
    await store.toggleQuickMaskMode();
    store.beginStroke(first);
    const before = useStore.getState().previewRev;
    const publications: { revision: number; mask: Uint8ClampedArray }[] = [];
    const unsubscribe = useStore.subscribe(state => publications.push({
      revision: state.previewRev, mask: state.quickMaskBuffer!.slice(),
    }));
    try {
      store.extendStrokeBatch([]);
      store.extendStrokeBatch(batch);
    } finally {
      unsubscribe();
      store.endStroke();
    }

    startDocument();
    await store.toggleQuickMaskMode();
    try {
      store.beginStroke(first);
      const singleBefore = useStore.getState().previewRev;
      for (const sample of batch) store.extendStroke(sample);
      expect(useStore.getState().previewRev).toBe(singleBefore + batch.length);
      const mask = useStore.getState().quickMaskBuffer!;
      expect(mask[8 * 64 + 40]).toBeGreaterThan(0);
      expect(mask[40 * 64 + 40]).toBeGreaterThan(0);
      expect(publications).toEqual([{ revision: before + 1, mask }]);
    } finally {
      store.endStroke();
      startDocument();
    }
  });
});

it('takes the shortest arcs for twist and azimuth when rounding a corner at full strength', () => {
  const radians = Math.PI / 180;
  const samples = [[8, 8, 359], [40, 8, 1], [40, 40, 1]].map(([x, y, twist], i) => ({
    x, y, pressure: 1, t: i * 10, twist, azimuth: twist * radians,
  }));
  const corrected = correctStrokeSamples(samples, 100)!;
  const rounded = corrected.slice(1, -1);
  expect(rounded.length).toBeGreaterThan(2);
  expect(rounded[0]).toMatchObject({ x: 24, y: 8, twist: 0, azimuth: expect.closeTo(0, 12) });
  for (const { twist, azimuth } of rounded) {
    expect(twist).toBeGreaterThanOrEqual(0);
    expect(twist).toBeLessThanOrEqual(1);
    expect(azimuth).toBeGreaterThanOrEqual(0);
    expect(azimuth).toBeLessThan(2 * Math.PI);
    expect(azimuth).toBeCloseTo(twist! * radians, 12);
  }
});

describe('tip twist', () => {
  const tip = { width: 3, height: 3, data: Float32Array.of(1, 1, 1, 0, 1, 0, 0, 0, 0) };

  function render(twists: readonly (number | undefined)[], spacing = 1, taper = false) {
    const engine = new StoreStrokeEngine(56, 32, {
      ...brush, tip, spacing, taper: taper ? { inLength: 4, outLength: 16 } : undefined,
    }, false, symmetry, dynamics);
    twists.forEach((twist, i) => {
      engine.addSample({ x: 8.5 + i * 32 / Math.max(1, twists.length - 1), y: 16.5, pressure: 1, t: i * 16, twist });
    });
    engine.finishStroke();
    const pixels = new Uint8ClampedArray(56 * 32 * 4);
    engine.commit(pixels, color);
    return pixels;
  }

  it('rotates an asymmetric tip while zero and absent twist are byte-identical', () => {
    const zero = render([0]);
    expect(zero.some(Boolean)).toBe(true);
    expect(render([undefined])).toEqual(zero);
    expect(render([90])).not.toEqual(zero);
  });

  it('takes the shortest arc and preserves twist when replaying tapered dabs', () => {
    const interpolated = render([350, 10], 1, true);
    expect(interpolated).toEqual(render([350, 355, 0, 5, 10], 1, true));
    expect(interpolated).not.toEqual(render([350, 265, 180, 95, 10], 1, true));
    const pixelsNearTaper = (pixels: Uint8ClampedArray) =>
      Array.from({ length: 32 }, (_, y) => pixels.slice((y * 56 + 29) * 4, (y * 56 + 36) * 4));
    expect(pixelsNearTaper(render([90, 90], 1, true))).not.toEqual(pixelsNearTaper(render([0, 0], 1, true)));
  });
});

describe('Canvas prediction overlay', () => {
  it.each(['pointerup', 'pointercancel', 'shift pan', 'middle-button pan'])('shows predictions and clears them on %s without committing them', async (endEvent) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const moveTo = vi.fn();
    const lineTo = vi.fn();
    const stroke = vi.fn();
    const fillRect = vi.fn();
    const ctx = new Proxy({ moveTo, lineTo, stroke, fillRect }, {
      get: (target, key) => Reflect.get(target, key) ?? (() => undefined),
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const addSample = vi.spyOn(StoreStrokeEngine.prototype, 'addSample');
    const store = startDocument();
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const metadata = {
      pointerType: 'pen', pressure: 0, tiltX: 20, tiltY: -30, altitudeAngle: 0.8, azimuthAngle: 5.5, twist: 90,
    };
    const pointerEvent = (type: string, x: number, y: number, extra = {}, init?: MouseEventInit) =>
      Object.assign(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, ...init }),
        metadata, { pointerId: 1 }, extra);

    try {
      await act(async () => root.render(createElement(Canvas)));
      await act(async () => vi.dynamicImportSettled());
      const canvas = host.querySelector('canvas')!;
      const before = layerPixels().slice();
      act(() => { canvas.dispatchEvent(pointerEvent('pointerdown', 6, 14)); });
      const coalesced = [11, 17].map(clientX => ({ ...metadata, clientX, clientY: 14, timeStamp: 10 }));
      const predicted = [{ clientX: 42, clientY: 30 }, { clientX: 51, clientY: 32 }];
      const getPredictedEvents = vi.fn(() => predicted);
      act(() => {
        canvas.dispatchEvent(pointerEvent('pointermove', 17, 14, {
          getCoalescedEvents: () => coalesced, getPredictedEvents,
        }));
      });
      expect(getPredictedEvents).toHaveBeenCalledTimes(1);
      expect(moveTo).toHaveBeenCalledWith(17, 14);
      expect(lineTo).toHaveBeenCalledWith(42, 30);
      expect(lineTo).toHaveBeenCalledWith(51, 32);
      expect(stroke).toHaveBeenCalled();
      const samples: PointerSample[] = addSample.mock.calls.map(([sample]) => sample);
      expect(samples.map(sample => sample.x)).toEqual([6, 11, 17]);
      for (const sample of samples) {
        expect(sample).toMatchObject({
          pointerType: 'pen', pressure: 0, tiltX: 20, tiltY: -30, altitude: 0.8, azimuth: 5.5, twist: 90,
        });
      }
      expect(layerPixels()).toEqual(before);

      lineTo.mockClear();
      if (endEvent === 'shift pan' || endEvent === 'middle-button pan') {
        fillRect.mockClear();
        act(() => {
          canvas.dispatchEvent(pointerEvent('pointerdown', 25, 20, { pointerId: 2, pointerType: 'mouse' }, {
            shiftKey: endEvent === 'shift pan', button: endEvent === 'middle-button pan' ? 1 : 0,
          }));
        });
        expect(fillRect).toHaveBeenCalledWith(0, 0, canvas.width, canvas.height);
        expect(useStore.getState().isStroking).toBe(true);
      } else {
        act(() => { canvas.dispatchEvent(pointerEvent(endEvent, 17, 14)); });
      }
      expect(lineTo).not.toHaveBeenCalledWith(42, 30);
      expect(lineTo).not.toHaveBeenCalledWith(51, 32);
      if (endEvent === 'pointerup') expect(useStore.getState().isStroking).toBe(false);
      else act(() => store.endStroke());
      const committed = layerPixels();
      expect(committed).not.toEqual(before);
      const engine = new StoreStrokeEngine(64, 48, brush, false, symmetry, dynamics);
      for (const sample of samples) engine.addSample(sample);
      engine.finishStroke();
      engine.commit(before, color);
      expect(committed).toEqual(before);
    } finally {
      act(() => root.unmount());
      if (useStore.getState().isStroking) store.endStroke();
      host.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});

it('only forwards finite Canvas samples and skips batches with no valid points', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const ctx = new Proxy({}, { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as CanvasRenderingContext2D);
  const store = startDocument();
  store.setViewport({ zoom: 0.5 });
  const extendStrokeBatch = vi.fn();
  useStore.setState({ extendStrokeBatch });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);

  try {
    await act(async () => root.render(createElement(Canvas)));
    await act(async () => vi.dynamicImportSettled());
    const canvas = host.querySelector('canvas')!;
    act(() => {
      canvas.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 4, clientY: 4 }));
    });
    expect(useStore.getState().isStroking).toBe(true);
    const move = (coalesced: PointerLikeEvent[]) => act(() => {
      canvas.dispatchEvent(Object.assign(new MouseEvent('pointermove', { bubbles: true, clientX: 7, clientY: 5 }), {
        getCoalescedEvents: () => coalesced,
      }));
    });
    const invalid = [
      { ...event, clientX: Infinity }, { ...event, clientY: NaN }, { ...event, clientX: Number.MAX_VALUE },
    ];
    move([
      invalid[0], { ...event, clientX: 6, clientY: 5 }, ...invalid.slice(1), { ...event, clientX: 7, clientY: 5 },
    ]);
    expect(extendStrokeBatch).toHaveBeenCalledTimes(1);
    expect(extendStrokeBatch).toHaveBeenCalledWith([
      expect.objectContaining({ x: 12, y: 10 }), expect.objectContaining({ x: 14, y: 10 }),
    ]);
    extendStrokeBatch.mockClear();
    move(invalid.slice(0, 2));
    move(invalid.slice(2));
    expect(extendStrokeBatch).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    store.endStroke();
    useStore.setState({ extendStrokeBatch: store.extendStrokeBatch });
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
