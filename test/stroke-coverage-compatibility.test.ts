import { expect, it } from 'vitest';
import { getActiveStroke, getActiveStrokeForPreview, useStore } from '../src/state/store';
import { StoreStrokeEngine } from '../src/engine/store-stroke-engine';
import type { BrushSettings } from '../src/types';
import { DEFAULT_BRUSH } from '../src/types';

it.each([true, false])('keeps legacy coverage writable and shared with preview and commit (initial stamp: %s)', (initialStamp) => {
  const store = useStore.getState();
  const width = 80;
  const height = 60;
  store.newDocument(width, height);
  store.setTool('brush');
  store.setPrimary({ r: 240, g: 50, b: 10, a: 255 });
  store.setBrush({
    size: 4, spacing: 0.5, opacity: 1, flow: 1, hardness: 1, shape: 'pixel',
    pressureSize: false, pressureOpacity: false, tip: undefined,
  });
  store.beginStroke({
    x: initialStamp ? 4.5 : -40, y: initialStamp ? 4.5 : -40, pressure: 1, t: 0,
  });

  const live = getActiveStroke()!;
  const coverage = live.engine.coverage;
  const preview = getActiveStrokeForPreview()!.engine.coverage;
  expect(coverage).toBeInstanceOf(Float32Array);
  expect(ArrayBuffer.isView(coverage)).toBe(true);
  expect(live.engine.coverage).toBe(coverage);
  expect(coverage[4 * width + 4]).toBe(initialStamp ? 1 : 0);

  const tail = coverage.length - 3;
  coverage.set([1], tail);
  coverage.fill(0.5, tail + 1, tail + 2);
  coverage.subarray(tail + 2)[0] = 0.25;
  expect(Array.from({ length: 3 }, (_, i) => preview[tail + i])).toEqual([1, 0.5, 0.25]);

  if (initialStamp) {
    store.extendStroke({ x: 16.5, y: 4.5, pressure: 1, t: 10 });
    expect(coverage[4 * width + 16]).toBe(1);
  } else {
    expect(live.engine.getBounds()).toBeNull();
  }
  store.endStroke();

  const rgba = () => {
    const { doc } = useStore.getState();
    return doc.layers.find((layer) => layer.id === doc.activeLayerId)!.pixels!;
  };
  const expected = [240, 50, 10, 255, 240, 50, 10, 128, 240, 50, 10, 64];
  expect(Array.from(rgba().slice(-12))).toEqual(expected);
  if (initialStamp) expect(rgba()[(4 * width + 16) * 4 + 3]).toBe(255);
  store.undo();
  expect(Array.from(rgba().slice(-12))).toEqual(new Array(12).fill(0));
  store.redo();
  expect(Array.from(rgba().slice(-12))).toEqual(expected);
});

it('promotes at 8,192 preview pixels and shares the typed plane with following dabs', () => {
  const store = useStore.getState();
  const width = 384;
  store.newDocument(width, width);
  store.setTool('brush');
  store.setBrush({
    size: 61, spacing: 1 / 61, opacity: 1, flow: 1, shape: 'pixel',
    pressureSize: false, pressureOpacity: false, tip: undefined,
  });
  store.beginStroke({ x: 100.5, y: 100.5, pressure: 1, t: 0 });

  const preview = getActiveStrokeForPreview()!.engine;
  store.extendStroke({ x: 100.5, y: 163.5, pressure: 1, t: 10 });
  expect(preview.getBounds()).toEqual({ x: 70, y: 70, w: 62, h: 125 });
  const sparse = preview.coverage;
  expect(ArrayBuffer.isView(sparse)).toBe(false);
  const first = 100 * width + 100;
  expect(sparse[first]).toBe(1);

  store.extendStroke({ x: 100.5, y: 164.5, pressure: 1, t: 20 });
  expect(preview.getBounds()).toEqual({ x: 70, y: 70, w: 62, h: 126 });
  const dense = preview.coverage;
  expect(dense).toBeInstanceOf(Float32Array);
  expect(dense[first]).toBe(1);
  expect(dense[164 * width + 100]).toBe(1);
  expect(dense[width - 1]).toBe(0);

  const next = 290 * width + 100;
  expect(dense[next]).toBe(0);
  store.extendStroke({ x: 100.5, y: 290.5, pressure: 1, t: 30 });
  expect(preview.coverage).toBe(dense);
  expect(sparse[next]).toBe(1);
  expect(getActiveStroke()!.engine.coverage).toBe(dense);
  store.endStroke();
});

it('delays preview densification to 32,768 pixels when the full plane exceeds 32 MiB', () => {
  const width = 4096;
  const height = 3072;
  const brush: BrushSettings = {
    ...DEFAULT_BRUSH,
    size: 128, spacing: 1, opacity: 1, flow: 1, hardness: 1, shape: 'pixel',
    pressureSize: false, pressureOpacity: false, tip: undefined,
  };
  const engine = new StoreStrokeEngine(
    width, height, brush, false,
    { mode: 'none', centerX: width / 2, centerY: height / 2 },
    { sizeJitter: 0, opacityJitter: 0, scatter: 0, seed: 0 },
  );
  engine.addSample({ x: 300.5, y: 300.5, pressure: 1, t: 0 });
  engine.addSample({ x: 340.5, y: 300.5, pressure: 1, t: 10 });

  const bounds = engine.getBounds()!;
  const scanArea = (bounds.w + 2) * (bounds.h + 2);
  expect(scanArea).toBeGreaterThanOrEqual(8_192);
  expect(scanArea).toBeLessThan(32_768);

  const coverage = engine.preview.coverage;
  expect(ArrayBuffer.isView(coverage)).toBe(false);
  expect(coverage[300 * width + 300]).toBe(1);
  expect(coverage[width - 1]).toBe(0);
  expect(coverage[height * width - 1]).toBe(0);
});

it('returns the existing typed plane when a small document reaches the dense threshold', () => {
  const store = useStore.getState();
  store.newDocument(8, 8);
  store.setTool('brush');
  store.setBrush({
    size: 32, opacity: 1, flow: 1, shape: 'pixel',
    pressureSize: false, pressureOpacity: false, tip: undefined,
  });
  store.beginStroke({ x: 4, y: 4, pressure: 1, t: 0 });

  const coverage = getActiveStrokeForPreview()!.engine.coverage;
  expect(coverage).toBeInstanceOf(Float32Array);
  expect(coverage[0]).toBe(1);
  expect(getActiveStroke()!.engine.coverage).toBe(coverage);
  store.endStroke();
});
