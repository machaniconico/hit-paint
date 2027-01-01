// @vitest-environment jsdom
import { act, createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  beginSpecialRulerStroke as begin, createDefaultSpecialRuler as defaults,
  deserializeSpecialRuler as decode, isSpecialRulerSpec, serializeSpecialRuler as encode,
  snapSpecialRulerPoint as snap, type RulerPoint, type SpecialRulerSpec,
} from '../../src/domain/rulers/special-rulers';
import { dragSpecialRulerHandle as drag, extractSpecialRulerHandles as handles, hitTestCanvasHandles } from '../../src/domain/canvas-handles';
import { StoreStrokeEngine } from '../../src/engine/store-stroke-engine';
import { useStore } from '../../src/state/store';
import { IDENTITY_VIEWPORT } from '../../src/types';
import * as canvasUI from '../../src/ui/Canvas';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';

const p = (x: number, y: number) => ({ x, y });
const center = p(0, 0);
const parallel = { kind: 'parallel', origin: center, angleRad: 0 } as const;
const radial = { kind: 'radial', center } as const;
const circle = { kind: 'concentric', center, aspect: 1, angleRad: 0, guideRadiusPx: 9 } as const;
const focus = { kind: 'focus', center, innerRadiusPx: 10, outerRadiusPx: 30 } as const;
const curve = { kind: 'curve', points: [center, p(0, 40), p(40, 40), p(40, 0)] } as const;
const crossing = { kind: 'curve', points: [p(32, 12), p(16, 56), p(16, 4), p(32, 48)] } as const;
const predicted = p(23.7632, 30.854784), real = p(22.7648, 29.774208);
function near(actual: RulerPoint | null, expected: RulerPoint) {
  expect(Math.hypot(actual!.x - expected.x, actual!.y - expected.y)).toBeLessThan(.01);
}
function stroke(spec: SpecialRulerSpec, start: RulerPoint, first = start) {
  let current = begin(spec, start)!;
  near(current.point, first);
  return (x: number, y: number, expected: RulerPoint) => {
    current = snap(spec, current.lock, p(x, y));
    near(current.point, expected);
    return current.point!;
  };
}

describe('special ruler geometry', () => {
  it('locks parallel rails and radial half-rays independently', () => {
    const move = stroke(parallel, p(3, 8));
    expect(move(22, 11, p(22, 8)).y).toBe(8);
    move(-4, 2, p(-4, 8));
    stroke(parallel, p(2, 10))(7, 11, p(7, 10));
    const ray = stroke(radial, p(3, 4));
    const q = ray(10, 0, p(3.6, 4.8));
    expect(q.x * 4 - q.y * 3).toBeCloseTo(0);
    ray(-2, -5, center);
    const pending = begin(radial, center)!;
    near(snap(radial, pending.lock, p(2, 0)).point, p(2, 0));
    const edge = snap(radial, pending.lock, p(.25, 0));
    near(edge.point, center);
    expect(edge.lock).toEqual({ kind: 'radial', ray: null });
    const vertical = snap(radial, edge.lock, p(0, 2));
    near(snap(radial, vertical.lock, p(9, 3)).point, p(0, 3));
  });

  it('projects to the Euclidean nearest point on a rotated ellipse', () => {
    const move = stroke(circle, p(3, 4));
    move(0, 12, p(0, 5));
    move(0, 0, p(5, 0));
    const ellipse = { ...circle, center: p(50, 50), aspect: .5, angleRad: Math.PI / 2 };
    const q = stroke(ellipse, p(50, 70))(34, 65, p(42, 62));
    expect(((q.x - 50) / 10) ** 2 + ((q.y - 50) / 20) ** 2).toBeCloseTo(1, 8);
    stroke(ellipse, ellipse.center)(17, 28, ellipse.center);
    stroke({ ...circle, aspect: .1 }, p(100, 0))(0, 0, p(0, 10));
  });

  it('resolves the major-axis evolute and nearby samples at large radii', () => {
    const spec = { ...circle, aspect: .5 };
    const check = (a: number, sample: RulerPoint, expected: RulerPoint) => {
      const { lock } = begin(spec, p(a, 0))!;
      const q = snap(spec, lock, sample).point!;
      expect(Math.hypot(q.x - expected.x, q.y - expected.y)).toBeLessThan(.001);
    };
    check(10000, p(7499.99999, 0), p(9999.999987, .258199));
    check(100000, p(75000, 0), p(100000, 0));
    check(100000, p(-74999.9999, 0), p(-99999.999867, 2.581989));
    // A point along the inward normal at sin(theta) = 1e-5, x at the cusp.
    const sin = 1e-5, cos = Math.sqrt(1 - sin * sin);
    check(100000, p(75000, -150000 * sin * (1 / cos - 1)), p(100000 * cos, -.5));
  });

  it('keeps an ellipse sample on the coordinate cap when snapping to its locked radius', () => {
    const spec = { ...circle, aspect: .5 };
    const start = p(100000, 10000);
    const { lock } = begin(spec, start)!;
    const result = snap(spec, lock, start);
    expect(result.point?.x).toBe(100000);
    expect(result.point?.y).toBeCloseTo(10000, 9);
  });

  it('preserves tiny nonzero components when projecting onto circles and unrotated ellipses', () => {
    const spec = { ...circle, center: p(500, 500) };
    const start = p(520, 500);
    const sampleY = 499.9999999999999;
    expect(snap(spec, begin(spec, start)!.lock, p(500, sampleY)).point).toEqual(p(500, 480));

    for (const angleRad of [0, 2 * Math.PI]) {
      const ellipse = { ...spec, aspect: .5, angleRad };
      const result = snap(ellipse, begin(ellipse, start)!.lock, p(505, sampleY));
      near(result.point, p(506.666667, 490.571910));
    }
  });

  it('uses the positive local minor axis for a tie on a rotated ellipse', () => {
    const spec = { ...circle, aspect: .5, angleRad: Math.PI / 2 };
    const q = stroke(spec, p(0, 20))(0, -5, p(-9.42809, -6.66667));
    expect((q.x / 10) ** 2 + (q.y / 20) ** 2).toBeCloseTo(1, 8);
  });

  it('resolves a translated ellipse axis tie while keeping a nearby off-axis projection', () => {
    const spec = { ...circle, center: p(500, 500), aspect: .5, angleRad: Math.PI / 6 };
    const { lock } = begin(spec, p(517.3205080756887, 510))!;
    const x = 504.3301270189222;
    const tied = snap(spec, lock, p(x, 502.5)).point!;
    expect(tied.x).toBeCloseTo(501.059457, 6);
    expect(tied.y).toBeCloseTo(511.498299, 6);
    near(snap(spec, lock, p(x, 502.5 - 1e-10)).point, p(510.487548, 495.168368));
    near(snap(spec, lock, p(x + 6e-14, 502.5)).point, p(510.487548, 495.168368));
  });

  it('clamps the initial and subsequent focus points, including point segments', () => {
    const move = stroke(focus, p(0, 6), p(0, 10));
    move(4, 20, p(0, 20));
    move(-2, 40, p(0, 30));
    move(0, -5, p(0, 10));
    stroke(focus, center, p(10, 0))(18, 4, p(18, 0));
    stroke({ ...focus, innerRadiusPx: 0, outerRadiusPx: 0 }, p(5, 7), center)(8, 9, center);
  });

  it('accepts rounding overshoot at the coordinate cap and rejects points outside it', () => {
    const spec = { ...focus, center: p(1, 0), innerRadiusPx: 0, outerRadiusPx: 100000 };
    expect(begin(spec, p(100000, 1))?.point?.x).toBe(100000);
    for (const x of [100000, -100000]) {
      const start = p(x, 1);
      const result = snap(radial, begin(radial, start)!.lock, start);
      expect(result.point?.x).toBe(x);
      near(result.point, start);
    }
    expect(begin({ ...spec, center: p(1000, 0), innerRadiusPx: 100000 }, p(2000, 0))).toBeNull();
  });

  it('rejects a focus projection that exceeds the cap by half a millionth of a pixel', () => {
    const spec = { ...focus, center: p(99999, 0), innerRadiusPx: 1.0000005, outerRadiusPx: 2 };
    expect(begin(spec, p(100000, 0))).toBeNull();
  });

  it('rejects a focus projection that exceeds the cap by one billionth of a pixel', () => {
    const spec = { ...focus, center: p(99999, 0), innerRadiusPx: 1.000000001, outerRadiusPx: 2 };
    expect(begin(spec, p(100000, 0))).toBeNull();
  });

  it('includes endpoints, constants and local minima on the previous branch', () => {
    stroke(curve, p(20, 37), p(20, 30))(55, 0, p(40, 0));
    expect(begin(curve, p(20, 37))!.lock).toMatchObject({ t: expect.closeTo(.5, 8) });
    const a = p(2, 3);
    stroke({ ...curve, points: [a, a, a, a] }, center, a)(40, 20, a);
    const start = begin(crossing, p(23, 30))!;
    expect(start.lock).toMatchObject({ t: expect.closeTo(.25, 8) });
    const preview = snap(crossing, start.lock, predicted);
    expect(preview.lock).toMatchObject({ t: expect.closeTo(.78, 8) });
    const next = snap(crossing, start.lock, real);
    near(next.point, p(22.995106, 30.004890));
    if (next.lock.kind !== 'curve') throw Error();
    const t = next.lock.t;
    near(next.point, p(32 - 48 * t + 48 * t * t, 12 + 132 * t - 288 * t * t + 192 * t ** 3));
    expect(snap(crossing, next.lock, predicted).lock).toMatchObject({ t: expect.closeTo(.78, 8) });
  });

  it('prefers the smaller parameter for equally close crossing branches', () => {
    const start = begin(crossing, p(21, 30))!;
    expect(start.lock).toMatchObject({ t: expect.closeTo(.5, 8) });
    const next = snap(crossing, start.lock, p(22, 30));
    expect(next.lock).toMatchObject({ t: expect.closeTo(.275732, 5) });
    near(next.point, p(22.414214, 30.525492));
    near(begin(crossing, p(22, 30))!.point, next.point!);
  });

  it('keeps a symmetric cubic midpoint lock centered and resolves the next tie toward smaller t', () => {
    const spec = { ...curve, points: [p(30, -51), p(-10, 54), p(-10, -54), p(30, 51)] } as const;
    const { lock } = begin(spec, center)!;
    const next = snap(spec, lock, p(.1, 0));
    expect(next.lock).toMatchObject({ t: expect.closeTo(.4867089494, 10) });
    expect(lock).toMatchObject({ t: expect.closeTo(.5, 12) });
    expect(lock).toMatchObject({ t: expect.closeTo(.5, 15) });
  });

  it('keeps the closer crossing branch when the last parameter is slightly above the midpoint', () => {
    const start = begin(crossing, p(20, 29.999999996))!;
    const next = snap(crossing, start.lock, p(22, 30));
    expect(next.lock).toMatchObject({ t: expect.closeTo(.724268, 5) });
    near(next.point, p(22.414214, 29.474507));
  });

  it('resolves crossing branches whose distances from the last parameter differ by less than 1e-12', () => {
    const { lock } = begin(crossing, p(20, 30 - 4e-12))!;
    expect(lock).toMatchObject({ t: expect.closeTo(.5000000000003322, 14) });
    expect(snap(crossing, lock, p(22, 30)).lock).toMatchObject({ t: expect.closeTo(.724268, 5) });
  });

  it('keeps a start on a rotated ellipse at the coordinate cap', () => {
    const start = p(100000, -80000);
    const spec = { ...circle, aspect: .1, angleRad: 4 * Math.PI / 180 };
    expect(snap(spec, begin(spec, start)!.lock, start).point).toEqual(start);
  });

  it('rejects any representable focus excess over the cap and keeps exact points on the ray', () => {
    for (const [x, innerRadiusPx] of [[99999, 1 + 1e-10], [99999, 1 + 2e-11], [1, 99999 + 5e-11]]) {
      const spec = { ...focus, center: p(x, 0), innerRadiusPx, outerRadiusPx: 100000 };
      expect(begin(spec, p(x + 1, 0))).toBeNull();
    }
    const start = p(100000, 1);
    const spec = { ...focus, center: p(1, 0), innerRadiusPx: 0, outerRadiusPx: 100000 };
    const first = begin(spec, start)!;
    expect(first.point).toEqual(start);
    expect(snap(spec, first.lock, start).point).toEqual(start);
    expect(snap(radial, begin(radial, start)!.lock, start).point).toEqual(start);
  });

  it('keeps a tiny nonzero local component on ellipses rotated by quarter turns', () => {
    const c = p(500, 500);
    for (const turns of [1, -3, 5]) {
      const spec = { ...circle, center: c, aspect: .5, angleRad: turns * Math.PI / 2 };
      const { lock } = begin(spec, p(500, 520))!;
      const right = snap(spec, lock, p(500.0000000000001, 505)).point!;
      expect(right.x).toBeCloseTo(509.42809, 5);
      expect(right.y).toBeCloseTo(506.666667, 5);
      expect(snap(spec, lock, p(499.9999999999999, 505)).point!.x).toBeCloseTo(490.57191, 5);
    }
  });

  it('resolves crossing branches whose distances from the last parameter differ by about 6e-15', () => {
    const { lock } = begin(crossing, p(20, 30 - 4e-14))!;
    expect(lock).toMatchObject({ t: expect.closeTo(.5000000000000033, 15) });
    expect(snap(crossing, lock, p(22, 30)).lock).toMatchObject({ t: expect.closeTo(.724268, 5) });
    const middle = begin(crossing, p(20, 30))!.lock;
    expect(middle).toEqual({ kind: 'curve', t: .5 });
    expect(snap(crossing, middle, p(22, 30)).lock).toMatchObject({ t: expect.closeTo(.275732, 5) });
  });

  it('normalizes subnormal offsets when projecting onto a circle', () => {
    const { lock } = begin(circle, p(20, 0))!;
    const tiny = Number.MIN_VALUE;
    for (const [x, y] of [[1, 1], [-1, 1], [1, -1]]) {
      const q = snap(circle, lock, p(x * tiny, y * tiny)).point!;
      expect(q.x).toBeCloseTo(x * 14.142136, 5);
      expect(q.y).toBeCloseTo(y * 14.142136, 5);
    }
  });

  it('rejects non-string input that would coerce to valid serialized JSON', () => {
    const json = encode(focus)!;
    expect(decode(json)).toEqual(focus);
    expect(decode([json] as unknown as string)).toBeNull();
  });

  it('round trips only valid v1 specs and retains locks across invalid input', () => {
    for (const spec of [parallel, radial, circle, focus, curve]) {
      expect(decode(encode(spec)!)).toEqual(spec);
      const start = begin(spec, p(3, 4))!;
      near(snap(spec, start.lock, p(3, 4)).point, start.point!);
      for (const x of [NaN, Infinity, -100001]) {
        expect(begin(spec, p(x, 0))).toBeNull();
        const result = snap(spec, start.lock, p(x, 0));
        expect(result.point).toBeNull();
        expect(result.lock).toBe(start.lock);
      }
    }
    expect(snap(radial, { kind: 'radial', ray: center }, center).point).toBeNull();
    expect(snap(parallel, { kind: 'parallel', anchor: p(100000, 0) }, center).point).toEqual(center);
    expect(snap({ ...parallel, angleRad: Math.PI / 4 }, { kind: 'parallel', anchor: p(100000, 0) }, p(100000, 100000)).point).toBeNull();
    for (const bad of [{ ...circle, aspect: 0 }, { ...focus, innerRadiusPx: 31 }, { kind: 'unknown' }, { ...radial, center: p(0, 100001) }]) {
      expect(isSpecialRulerSpec(bad)).toBe(false);
      expect(decode(JSON.stringify({ version: 1, spec: bad }))).toBeNull();
    }
    expect(decode('{')).toBeNull();
    expect(decode(JSON.stringify({ version: 2, spec: curve }))).toBeNull();
  });

  it('uses zoom-scaled markers, offsets, clamping and independent controls', () => {
    const s = { ...radial, center: p(20, 20) };
    expect(hitTestCanvasHandles(handles(s), 26, 20, 14 / 2)).toEqual(handles(s)[0]);
    expect(hitTestCanvasHandles(handles(s), 28, 20, 14 / 2)).toBeNull();
    expect(drag(s, handles(s)[0], 36, 44)).toEqual({ ...s, center: p(36, 44) });
    expect(drag(parallel, handles(parallel)[1], 0, 10)).toMatchObject({ angleRad: Math.PI / 2 });
    expect(drag(parallel, handles(parallel)[1], 0, .25)).toBe(parallel);
    expect(drag(focus, handles(focus)[1], 50, 0)).toMatchObject({ innerRadiusPx: 30 });
    expect(drag(focus, handles(focus)[2], 0, 16)).toMatchObject({ outerRadiusPx: 10 });
    expect(drag(circle, handles(circle)[2], 100, -4.5)).toMatchObject({ aspect: .5 });
    expect(drag(curve, handles(curve)[2], 3, 9)).toEqual({ ...curve, points: [center, p(0, 40), p(3, 9), p(40, 0)] });
  });
});

const store = useStore.getState;
it('ignores invalid ruler specs without publishing a store update', () => {
  store().newDocument(100, 100);
  store().setSpecialRulerEnabled(true, curve);
  const reversedFocus = { ...focus, innerRadiusPx: 30, outerRadiusPx: 10 };
  const invalidSpecs = [
    reversedFocus,
    { ...parallel, angleRad: Infinity },
    { ...radial, center: p(100001, 0) },
    { ...circle, aspect: 0 },
    { ...circle, guideRadiusPx: 100001 },
    { ...focus, outerRadiusPx: 100001 },
    { ...curve, points: [center, p(0, 40), p(NaN, 40), p(40, 0)] },
    { ...curve, points: new Array(4) },
    { kind: 'unknown' },
  ].map(spec => spec as SpecialRulerSpec);
  for (const spec of invalidSpecs) {
    const before = store();
    before.setSpecialRulerSpec(spec);
    expect(store() === before).toBe(true);
  }

  store().setPerspSnapOn(true);
  const beforeEnable = store();
  for (const spec of invalidSpecs) {
    beforeEnable.setSpecialRulerEnabled(true, spec);
    expect(store() === beforeEnable).toBe(true);
  }
  store().setSymmetry({ mode: 'vertical' });
  const beforeEnableWithSymmetry = store();
  beforeEnableWithSymmetry.setSpecialRulerEnabled(true, reversedFocus);
  expect(store() === beforeEnableWithSymmetry).toBe(true);
});

it('publishes mutually exclusive modes atomically and clears the spec on page switch', () => {
  store().newDocument(100, 100);
  const states: unknown[] = [];
  const off = useStore.subscribe(s => states.push([s.specialRuler.enabled, s.perspSnapOn, s.symmetry.mode]));
  store().setSpecialRulerEnabled(true, curve);
  store().setPerspSnapOn(true);
  store().setSymmetry({ mode: 'vertical' });
  store().setSpecialRulerEnabled(true);
  store().setSpecialRulerEnabled(false);
  off();
  expect(states).toEqual([[true, false, 'none'], [false, true, 'none'], [false, false, 'vertical'], [true, false, 'none'], [false, false, 'none']]);
  expect(store().specialRuler.spec).toBe(curve);
  store().setPerspSnapOn(true);
  store().addPage();
  expect(store().specialRuler).toEqual({ enabled: false, spec: null });
  expect(store().perspSnapOn).toBe(true);
  store().setPerspSnapOn(false);
});

describe('Canvas and EX Dock', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let canvas: HTMLCanvasElement;
  const register = () => vi.spyOn(canvasUI, 'registerCanvasRulerBridge');
  let registrations: ReturnType<typeof register>;
  const bridge = () => registrations.mock.lastCall![0]!;
  const settle = () => act(async () => { await vi.dynamicImportSettled(); });
  const click = (name: string) => act(() => {
    Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === name)!.click();
  });
  const pointer = (type: string, x: number, y: number, extra: MouseEventInit & Record<string, unknown> = {}) => act(() => {
    const { button, ...properties } = extra;
    canvas.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button }),
      { pointerId: 1, pointerType: 'pen', pressure: .7, tiltX: 16 }, properties));
  });
  const release = vi.fn();
  const lineTo = vi.fn();
  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    const ctx = new Proxy({ lineTo, createImageData: (width: number, height: number) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) }, { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    registrations = register();
    store().newDocument(160, 120);
    store().setTool('brush');
    store().setViewport(IDENTITY_VIEWPORT);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    act(() => root.render(createElement(Fragment, null, createElement(canvasUI.Canvas), createElement(ExStudioDock))));
    await settle();
    canvas = host.querySelector('.paint-canvas')!;
    canvas.setPointerCapture = vi.fn();
    canvas.releasePointerCapture = release.mockClear();
    click('ツール');
    await settle();
  });
  afterEach(() => {
    act(() => root.unmount());
    if (store().isStroking) store().endStroke();
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('drops rejected focus starts and allows raw starts when disabled', () => {
    const samples = vi.spyOn(StoreStrokeEngine.prototype, 'addSample');
    act(() => store().setSpecialRulerEnabled(true, {
      ...focus, center: p(1000, 100), innerRadiusPx: 100000, outerRadiusPx: 100000,
    }));
    pointer('pointerdown', 1100, 100);
    expect(samples).not.toHaveBeenCalled();
    expect(store().isStroking).toBe(false);
    expect(release).toHaveBeenCalledWith(1);
    act(() => store().setSpecialRulerEnabled(false));
    pointer('pointerdown', 1100, 100);
    near(samples.mock.calls[0][0], p(1100, 100));
    pointer('pointerup', 1100, 100);
  });

  it('keeps a middle-button pan exclusive and releases it on pointercancel', () => {
    pointer('pointerdown', 20, 30, { button: 1 });
    pointer('pointerdown', 40, 50, { pointerId: 2 });
    pointer('pointercancel', 40, 50, { pointerId: 2 });
    expect(store().isStroking).toBe(false);
    pointer('pointermove', 25, 30);
    expect(store().viewport.panX).toBe(5);
    pointer('pointercancel', 25, 30);
    pointer('pointerdown', 40, 50, { pointerId: 2 });
    expect(store().isStroking).toBe(true);
    pointer('pointercancel', 40, 50, { pointerId: 2 });
    expect(store().isStroking).toBe(false);
  });

  it('finishes the active brush stroke and releases capture when Canvas unmounts', () => {
    const end = vi.spyOn(store(), 'endStroke');
    pointer('pointerdown', 30, 40);
    pointer('pointermove', 50, 40);
    expect(store().isStroking).toBe(true);
    act(() => root.render(null));
    expect(end).toHaveBeenCalledTimes(1);
    expect(store().isStroking).toBe(false);
    expect(release).toHaveBeenCalledWith(1);
  });

  it('places and snaps with Smart Fill still loading', async () => {
    act(() => root.render(createElement(canvasUI.Canvas)));
    let finishLoading!: () => void;
    const pending = new Promise<void>(resolve => { finishLoading = resolve; });
    const load = vi.fn(async (importOriginal: () => Promise<unknown>) => {
      await pending;
      return importOriginal();
    });
    vi.doMock('../../src/tools/smart-fill', load);
    try {
      act(() => root.render(createElement(Fragment, null, createElement(canvasUI.Canvas), createElement(ExStudioDock))));
      click('ツール');
      await act(async () => {
        await vi.waitFor(() => expect(load).toHaveBeenCalled());
        await import('../../src/domain/rulers/special-rulers');
      });
      const samples = vi.spyOn(StoreStrokeEngine.prototype, 'addSample');
      act(() => store().setSpecialRulerEnabled(true, parallel));
      click('配置');
      pointer('pointerdown', 20, 30);
      pointer('pointerup', 20, 30);
      expect(store().specialRuler.spec).toEqual({ ...parallel, origin: p(20, 30) });
      expect(samples).not.toHaveBeenCalled();
      pointer('pointerdown', 65, 80);
      pointer('pointermove', 85, 100);
      near(samples.mock.lastCall![0], p(85, 80));
      pointer('pointerup', 85, 100);
    } finally {
      finishLoading();
      await settle();
      vi.doUnmock('../../src/tools/smart-fill');
    }
  });

  it('preserves vector pixels and data when the vector eraser fails to load', async () => {
    act(() => root.render(createElement(canvasUI.Canvas)));
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    const fail = vi.fn(() => { throw new Error('Vector eraser unavailable'); });
    vi.doMock('../../src/vector/vector-eraser', fail);
    try {
      act(() => root.render(createElement(Fragment, null, createElement(canvasUI.Canvas), createElement(ExStudioDock))));
      await settle();
      expect(fail).toHaveBeenCalled();
      const rasterId = store().doc.activeLayerId!;
      const activeLayer = () => store().doc.layers.find(l => l.id === store().doc.activeLayerId)!;
      act(() => {
        store().addVectorLayer();
        activeLayer().pixels!.fill(255);
        store().setTool('eraser');
      });
      const { vectorData, pixels } = activeLayer();
      expect(vectorData).toBeDefined();
      const before = pixels!.slice();
      pointer('pointerdown', 20, 30);
      expect(store().isStroking).toBe(false);
      pointer('pointermove', 40, 30);
      pointer('pointerup', 40, 30);
      expect(activeLayer().vectorData).toBe(vectorData);
      expect(activeLayer().pixels).toEqual(before);

      act(() => store().selectLayer(rasterId));
      pointer('pointerdown', 20, 30);
      expect(store().isStroking).toBe(true);
      pointer('pointerup', 20, 30);
    } finally {
      vi.doUnmock('../../src/vector/vector-eraser');
    }
  });

  it('registers placement, handles, overlay and snapping even when Smart Fill fails', async () => {
    act(() => root.render(createElement(canvasUI.Canvas)));
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const fail = vi.fn(() => { throw new Error('Smart Fill unavailable'); });
    vi.doMock('../../src/tools/smart-fill', fail);
    try {
      act(() => root.render(createElement(Fragment, null, createElement(canvasUI.Canvas), createElement(ExStudioDock))));
      await settle();
      expect(fail).toHaveBeenCalled();
      expect(alert).toHaveBeenCalled();
      click('ツール');
      await settle();
      act(() => store().setSpecialRulerEnabled(true, parallel));
      click('配置');
      pointer('pointerdown', 20, 30);
      pointer('pointerup', 20, 30);
      expect(store().specialRuler.spec).toEqual({ ...parallel, origin: p(20, 30) });
      lineTo.mockClear();
      pointer('pointerdown', 20, 30);
      pointer('pointermove', 35, 45);
      pointer('pointerup', 35, 45);
      expect(store().specialRuler.spec).toEqual({ ...parallel, origin: p(35, 45) });
      expect(lineTo).toHaveBeenCalled();
      const samples = vi.spyOn(StoreStrokeEngine.prototype, 'addSample');
      pointer('pointerdown', 60, 90);
      pointer('pointermove', 80, 100);
      near(samples.mock.lastCall![0], p(80, 90));
      pointer('pointerup', 80, 100);
    } finally {
      vi.doUnmock('../../src/tools/smart-fill');
    }
  });

  it('places, drags with grab offset, cancels, resets and abandons stale edits without document changes', () => {
    const { rev } = store();
    lineTo.mockClear();
    const before = bridge();
    act(() => store().setViewport({ zoom: 2, panX: 10, panY: 20 }));
    const select = host.querySelector<HTMLSelectElement>('[aria-label="特殊定規の種類"]')!;
    act(() => { select.value = 'radial'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    click('配置');
    pointer('pointerdown', 50, 60);
    expect(store().isStroking).toBe(false);
    pointer('pointerup', 50, 60);
    expect(store().specialRuler.spec).toEqual({ ...radial, center: p(20, 20) });
    pointer('pointerdown', 62, 60);
    pointer('pointermove', 94, 108);
    pointer('pointerup', 94, 108);
    expect(store().specialRuler.spec).toEqual({ ...radial, center: p(36, 44) });
    pointer('pointerdown', 82, 108);
    pointer('pointermove', 110, 120);
    expect(store().specialRuler.spec).toEqual({ ...radial, center: p(50, 50) });
    pointer('pointercancel', 110, 120);
    expect(store().specialRuler.spec).toEqual({ ...radial, center: p(36, 44) });
    expect(release).toHaveBeenCalledTimes(3);
    pointer('pointerdown', 82, 108);
    pointer('pointermove', 110, 120);
    click('リセット');
    pointer('pointercancel', 110, 120);
    expect(store().specialRuler.spec).toEqual(defaults('radial', 160, 120));
    expect(bridge()).toBe(before);
    expect(store().rev).toBe(rev);
    expect(lineTo).toHaveBeenCalled();
    act(() => root.render(createElement(canvasUI.Canvas)));
    expect(store().specialRuler).toEqual({ enabled: false, spec: defaults('radial', 160, 120) });
  });

  it('preserves pressure, tilt and time in order, isolates predictions, and starts fresh after each terminal event', () => {
    const samples = vi.spyOn(StoreStrokeEngine.prototype, 'addSample');
    act(() => store().setSpecialRulerEnabled(true, curve));
    pointer('pointerdown', 20, 37);
    near(samples.mock.calls[0][0], p(20, 30));
    act(() => store().setSpecialRulerSpec(parallel));
    pointer('pointermove', 55, 0, { getCoalescedEvents: () => [20, 100001, 55].map((clientX, i) => ({
      clientX, clientY: i ? 0 : 34, timeStamp: 40 + i, tiltY: 20 + i, pressure: .5 + i / 10, pointerType: 'pen',
    })) });
    expect(samples.mock.calls).toHaveLength(3);
    near(samples.mock.calls[1][0], p(20, 30));
    near(samples.mock.calls[2][0], p(40, 0));
    expect(samples.mock.calls[1][0]).toMatchObject({ pressure: .5, tiltY: 20, t: 40 });
    expect(samples.mock.calls[2][0]).toMatchObject({ pressure: .7, tiltY: 22, t: 42 });
    pointer('pointerup', 55, 0);
    for (const end of ['pointercancel', 'lostpointercapture', 'pointerup']) {
      pointer('pointerdown', 30, 60);
      pointer('pointerup', 30, 60, { pointerId: 2 });
      pointer('pointermove', 70, 77);
      near(samples.mock.lastCall![0], p(70, 60));
      pointer(end, 70, 77);
      expect(store().isStroking).toBe(false);
    }
    act(() => store().setSpecialRulerSpec(crossing));
    const session = bridge().beginStroke!(p(23, 30), 'brush')!;
    near(session.forkPreview()(predicted), predicted);
    near(session.snap(real), p(22.995106, 30.004890));
    near(session.snap(predicted), predicted);
    act(() => store().setSpecialRulerSpec(radial));
    const ray = bridge().beginStroke!(center, 'brush')!;
    near(ray.forkPreview()(p(2, 0)), p(2, 0));
    near(ray.snap(p(.25, 0)), center);
    near(ray.snap(p(0, 2)), p(0, 2));
    near(ray.snap(p(9, 3)), p(0, 3));
  });

  it('forks the prediction after the real batch and discards it on store end and page change', async () => {
    click('作品/コマ');
    await settle();
    act(() => host.querySelector<HTMLInputElement>('[aria-label="直接ハンドル表示"]')!.click());
    await settle();
    act(() => store().setSpecialRulerEnabled(true, crossing));
    const samples = vi.spyOn(StoreStrokeEngine.prototype, 'addSample');
    pointer('pointerdown', 23, 30);
    lineTo.mockClear();
    pointer('pointermove', 23, 30, { getPredictedEvents: () => [{ clientX: predicted.x, clientY: predicted.y }] });
    expect(lineTo.mock.calls.some(([x, y]) => Math.hypot(x - predicted.x, y - predicted.y) < .01)).toBe(true);
    const sample = ({ x, y }: RulerPoint) => pointer('pointermove', x, y, {
      getCoalescedEvents: () => [{ clientX: x, clientY: y, timeStamp: 54 }],
    });
    sample(real);
    near(samples.mock.lastCall![0], p(22.995106, 30.004890));
    sample(predicted);
    near(samples.mock.lastCall![0], predicted);
    act(() => { store().endStroke(); });
    expect(release).toHaveBeenCalledTimes(1);
    pointer('pointerdown', 23, 30);
    act(() => { store().addPage(); });
    expect(release).toHaveBeenCalledTimes(2);
    expect(store().specialRuler.spec).toBeNull();
    pointer('pointerdown', 70, 60);
    pointer('pointermove', 99, 97);
    near(samples.mock.lastCall![0], p(99, 97));
    pointer('pointerup', 99, 97);
  });

  it('prioritizes special markers over gutters and preserves panel and balloon drag routing', async () => {
    act(() => store().newDocument(400, 400));
    click('作品/コマ');
    await settle();
    click('コマ枠を自動生成');
    await settle();
    await settle();
    const panel = () => store().doc.layers.find(l => l.role === 'panel-folder')!.vectorData!.subpaths[0];
    const bottom = panel().path.points[2].y;
    const y = Math.round(bottom + 8);
    act(() => store().setSpecialRulerEnabled(true, { ...radial, center: p(200, y) }));
    const move = () => {
      pointer('pointerdown', 200, y);
      pointer('pointermove', 200, y + 12);
      pointer('pointerup', 200, y + 12);
    };
    move();
    expect(store().specialRuler.spec).toMatchObject({ center: p(200, y + 12) });
    expect(panel().path.points[2].y).toBe(bottom);
    act(() => store().setSpecialRulerEnabled(false));
    move();
    expect(panel().path.points[2].y).toBeGreaterThan(bottom);
    click('フキダシを配置');
    await settle();
    const balloon = () => store().doc.layers.find(l => l.role === 'balloon')!.balloonData!;
    pointer('pointerdown', 200, 168);
    pointer('pointermove', 220, 168);
    pointer('pointerup', 220, 168);
    expect(balloon().cx).toBe(220);
  });

  it('keeps raw coordinates for fill, vector erasing and selection and snaps pixel erasing', () => {
    act(() => store().setSpecialRulerEnabled(true, curve));
    const b = bridge();
    b.onFillAt = vi.fn(() => true);
    b.onVectorEraser = vi.fn(() => true);
    const select = vi.spyOn(store(), 'selectRect');
    for (const tool of ['fill', 'eraser', 'select-rect'] as const) {
      act(() => store().setTool(tool));
      pointer('pointerdown', 20, 37);
      pointer('pointerup', 33, 52);
    }
    expect(b.onFillAt).toHaveBeenCalledWith(20, 37);
    expect(b.onVectorEraser).toHaveBeenCalledWith(20, 37);
    expect(select).toHaveBeenCalledWith({ x: 20, y: 37, w: 13, h: 15 }, expect.anything());
    b.onVectorEraser = () => false;
    const samples = vi.spyOn(StoreStrokeEngine.prototype, 'addSample');
    act(() => store().setTool('eraser'));
    pointer('pointerdown', 20, 37);
    near(samples.mock.calls[0][0], p(20, 30));
    pointer('pointerup', 20, 37);
  });

  it('ignores late special loading after switching modes and validates numeric edits', async () => {
    act(() => root.render(createElement(canvasUI.Canvas)));
    act(() => store().setSpecialRulerEnabled(true, circle));
    act(() => root.render(createElement(Fragment, null, createElement(canvasUI.Canvas), createElement(ExStudioDock))));
    act(() => store().setSymmetry({ mode: 'horizontal' }));
    await settle();
    expect(store().specialRuler).toEqual({ enabled: false, spec: circle });
    expect(bridge().beginStroke!(p(17, 28), 'brush')).toBeNull();
    const change = (name: string, value: string) => act(() => {
      const input = host.querySelector<HTMLInputElement>(`[aria-label="${name}"]`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    change('縦横比', '0');
    expect(store().specialRuler.spec).toBe(circle);
    change('縦横比', '.5');
    change('定規の角度 (°)', '-90');
    expect(store().specialRuler.spec).toMatchObject({ aspect: .5, angleRad: 1.5 * Math.PI });
  });

  it('snaps quick mask samples before painting and skips vector hit tests', async () => {
    act(() => {
      store().setSpecialRulerEnabled(true, curve);
      store().setTool('eraser');
    });
    await act(async () => { await store().toggleQuickMaskMode(); });
    const b = bridge();
    b.onVectorEraser = vi.fn(() => true);
    const down = vi.spyOn(store(), 'beginStroke');
    const move = vi.spyOn(store(), 'extendStroke');
    act(() => store().setBrush({ size: 5 }));
    pointer('pointerdown', 20, 37);
    pointer('pointermove', 55, 0);
    pointer('pointercancel', 55, 0);
    expect(b.onVectorEraser).not.toHaveBeenCalled();
    near(down.mock.calls[0][0], p(20, 30));
    const batch = move.mock.calls[0][0];
    near(Array.isArray(batch) ? batch[0] : batch, p(40, 0));
    expect(store().isStroking).toBe(false);
    await act(async () => { await store().toggleQuickMaskMode(); });
  });

  it('does not re-enable perspective on late camera sync and keeps the existing perspective adapter', async () => {
    click('3D/LT');
    await settle();
    click('パース定規へ同期');
    act(() => store().setSpecialRulerEnabled(true, parallel));
    await settle();
    expect(store().perspSnapOn).toBe(false);
    expect(store().specialRuler.enabled).toBe(true);
    click('パース定規へ同期');
    await settle();
    expect(store().perspSnapOn).toBe(true);
    const start = p(40, 40), move = p(80, 65);
    const expected = bridge().snapPoint!(start, move);
    near(bridge().beginStroke!(start, 'liquify')!.snap(move), expected);
    expect(expected).not.toEqual(move);
  });
});
