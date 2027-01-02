// @vitest-environment node
import { expect, it } from 'vitest';
import { evaluateCamera2D, evaluateCameraSegment, prepareCameraTrack, type CameraKeyframe } from '../src/domain/anim/camera2d';
import {
  applyChannelValue, cameraCurvePoint, clampCameraFrame, deleteCameraKey, duplicateCameraKey, insertCameraKey,
  moveCameraKey, normalizeBezier, normalizeChannelValue, patchCameraKey, presets, sampleCameraCurve, setCameraBezier,
} from '../src/domain/anim/graph-editor';

const key = (frame: number, x = 0, options: Partial<CameraKeyframe> = {}): CameraKeyframe =>
  Object.freeze({ frame, x, y: 0, zoom: 1, rotationDeg: 0, ...options });

it('M41-01 normalizes camera channels, invalid data and rotation without mutating keys', () => {
  const k = key(0, 2, { rotationDeg: 350, bezier: presets.ease });
  expect(applyChannelValue(k, 'rotationDeg', -10)).toBe(k);
  expect(applyChannelValue(k, 'y', -1e9)).toEqual({ ...k, y: -1e6 });
  expect(normalizeChannelValue('x', 1e9)).toBe(1e6);
  expect([0.1, 5, NaN, Infinity].map(v => normalizeChannelValue('zoom', v))).toEqual([0.25, 4, null, null]);
  expect([-180, 180, 181].map(v => normalizeChannelValue('rotationDeg', v))).toEqual([-180, 180, -179]);
  const keys = Object.freeze([key(2, 0, { rotationDeg: 170 }), key(-0.1), key(Infinity), key(0.2), k]);
  expect(prepareCameraTrack(keys).keys.map(v => v.frame)).toEqual([0, 2]);
  expect(evaluateCamera2D(keys, NaN).x).toBe(2);
  expect(evaluateCamera2D(keys, 1).rotationDeg).toBe(440);
  expect(evaluateCamera2D(keys, Infinity).rotationDeg).toBe(170);
  expect(evaluateCamera2D([key(1, NaN, { zoom: -1 })], 2)).toEqual(evaluateCamera2D([], 2));
  const huge = key(1, 1e300, { zoom: 1e100, rotationDeg: 1e300 });
  expect(evaluateCamera2D([huge], -Infinity)).toMatchObject({ x: 1e12, zoom: 1e8, rotationDeg: 1e300 % 360 });
  expect(insertCameraKey([huge], 0, 2).keys[0]).toMatchObject({ x: 1e6, zoom: 4 });
  const saturated = prepareCameraTrack([key(0, 0, { easing: 'cubic-bezier', bezier: presets.overshoot }), huge]);
  expect(evaluateCameraSegment(saturated, 0, 0.6, true).velocity).toMatchObject({ x: 0, zoom: 0 });
});

it('M41-02 samples hold, linear, cubic and Catmull-Rom values and frame velocities deterministically', () => {
  const keys = [key(0, 0, { rotationDeg: 350 }), key(10, 20, { zoom: 4, rotationDeg: 10 }), key(20, 0, { rotationDeg: 20 })];
  const t = prepareCameraTrack(keys);
  expect(cameraCurvePoint(t, 'x', 'value', 5)).toBe(10);
  expect(cameraCurvePoint(t, 'x', 'velocity', 5)).toBe(2);
  expect(cameraCurvePoint(t, 'zoom', 'value', 5)).toBe(2);
  expect(cameraCurvePoint(t, 'zoom', 'velocity', 5)).toBeCloseTo(2 * Math.log(4) / 10, 10);
  expect(cameraCurvePoint(t, 'x', 'velocity', 10)).toBeNull();
  expect(cameraCurvePoint(t, 'x', 'velocity', 21)).toBe(0);
  expect([0, 10, 20].map(f => cameraCurvePoint(t, 'rotationDeg', 'value', f))).toEqual([350, 370, 380]);
  expect(sampleCameraCurve(t, 'x', 'velocity', [10, 10], 128)).toEqual([{ samples: [{ frame: 10, value: null }] }]);
  expect(sampleCameraCurve(t, 'x', 'value', [10, 4], 128)).toEqual([]);
  const sample = () => sampleCameraCurve(t, 'x', 'velocity', [-2, 21], 128);
  const first = sample();
  expect(first.flatMap(r => r.samples)).toHaveLength(128);
  expect(first[1].samples[first[1].samples.length - 1].value).toBe(2);
  expect(first[2].samples[0].value).toBe(-2);
  expect(sampleCameraCurve(prepareCameraTrack([...keys].reverse()), 'x', 'velocity', [-2, 21], 128)).toEqual(first);
  expect(sample()).toEqual(first);
  const hold = prepareCameraTrack([{ ...keys[0], easing: 'hold' }, keys[1]]);
  expect(sampleCameraCurve(hold, 'x', 'value', [0, 10], 128)[0].jumpAfter).toBe(true);
  expect(sampleCameraCurve(hold, 'x', 'value', [0, 10], 128).flatMap(r => r.samples)).toHaveLength(128);
  expect(cameraCurvePoint(hold, 'x', 'velocity', 10)).toBeNull();
  expect(cameraCurvePoint(hold, 'x', 'velocity', 9)).toBe(0);
  const cat = (x: number, y = 0) => prepareCameraTrack([key(0), key(10, 10, { easing: 'catmull-rom' }), key(20, x, { y }), key(30)]);
  expect(evaluateCameraSegment(cat(20), 1, 0.5, true)).toMatchObject({ pose: { x: 16.875 }, velocity: { x: 1.375 } });
  expect(cameraCurvePoint(cat(10), 'x', 'value', 15)).toBe(10);
  expect(cameraCurvePoint(cat(10, 1), 'x', 'value', 15)).toBeGreaterThan(10);
});

it('M41-03 clamps Bezier handles, keeps overshoot and resolves flat horizontal derivatives', () => {
  expect(normalizeBezier([-1, -0.3, 2, 1.4])).toEqual([0, -0.3, 1, 1.4]);
  for (const bad of [undefined, [], [0, NaN, 0, 1]]) expect(normalizeBezier(bad)).toEqual(presets.easeInOut);
  const curve = (bezier: CameraKeyframe['bezier']) =>
    prepareCameraTrack([key(0, 0, { easing: 'cubic-bezier', bezier }), key(10, 10)]);
  expect(cameraCurvePoint(curve(presets.linear), 'x', 'value', 4)).toBeCloseTo(4, 9);
  expect(cameraCurvePoint(curve(presets.overshoot), 'x', 'value', 6)).toBeGreaterThan(10);
  const flat = curve([1, 0, 0, 1]);
  expect([0, 5, 10].map(f => cameraCurvePoint(flat, 'x', 'value', f))).toEqual([0, 5, 10]);
  expect(cameraCurvePoint(flat, 'x', 'velocity', 5)).toBeNull();
  const runs = sampleCameraCurve(flat, 'x', 'velocity', [0, 10], 129);
  expect(runs).toHaveLength(2);
  for (const run of runs) expect(run.samples.some(s => Number.isFinite(s.value))).toBe(true);
  expect(evaluateCameraSegment(curve([0, 0, 0.3, 0.6]), 0, 0, true).velocity.x).toBe(2);
  expect(evaluateCameraSegment(curve([1, 1, 0, 0]), 0, 0.5, true).velocity.x).toBe(1);
  const extreme = curve([0, Number.MAX_VALUE, 1, Number.MAX_VALUE]);
  expect(evaluateCameraSegment(extreme, 0, 0.5, true)).toMatchObject({ pose: { x: 0 }, velocity: { x: null } });
  const dense = prepareCameraTrack(Array.from({ length: 300 }, (_, i) => key(i, i)));
  const samples = sampleCameraCurve(dense, 'x', 'value', [0, 299], 128).flatMap(r => r.samples);
  expect(samples).toHaveLength(598);
  expect(new Set(samples.map(s => s.frame)).size).toBe(300);
});

it('M41-04 edits camera keys atomically and rejects occupied or invalid destinations', () => {
  const original = Object.freeze([key(0), key(2, 20)]);
  expect(insertCameraKey(original, 1, 4).keys[1].x).toBe(10);
  const keys = setCameraBezier(original, 0, 4, presets.ease).keys;
  expect(moveCameraKey(keys, 0, 2, 4, { channel: 'x', value: 100 })).toEqual({ keys, status: 'occupied', selectedFrame: 0 });
  expect(moveCameraKey(keys, 0, 99, 4).keys.map(k => k.frame)).toEqual([2, 3]);
  expect(moveCameraKey(keys, 0, NaN, 4).status).toBe('invalid');
  expect(moveCameraKey(keys, 2, 0, 1).status).toBe('missing');
  expect(moveCameraKey(keys, 1, 0, 3).status).toBe('missing');
  expect(insertCameraKey(keys, 0, -1).status).toBe('empty-range');
  expect(clampCameraFrame(0, 1e30)).toBeNull();
  expect(duplicateCameraKey(keys, 0, 0, 4).status).toBe('occupied');
  const copy = duplicateCameraKey(keys, 0, 1, 4).keys;
  expect(copy[0]).toBe(keys[0]);
  expect(copy[1]).toEqual({ ...keys[0], frame: 1 });
  const held = patchCameraKey(keys, 0, 4, { easing: 'hold' });
  expect(patchCameraKey(held.keys, 0, 4, { easing: 'cubic-bezier' }).keys).toEqual(keys);
  expect(setCameraBezier(keys, 0, 4, [1, 1, 0, Infinity]).keys).toBe(keys);
  expect(deleteCameraKey(deleteCameraKey(keys, 0, 4).keys, 2, 4).keys).toEqual([]);
});
