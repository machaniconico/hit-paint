import { describe, expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import { useStore } from '../../src/state/store';
import { activeLayer } from '../../src/core/document';

describe('Phase 1 exit gate: beginStroke <= 0.5 ms on 4K 20-layer document', () => {
  it('completes beginStroke in <= 0.5 ms median on 4096x3072 with 20 layers', () => {
    const store = useStore.getState();
    store.newDocument(4096, 3072, '4K 20-layer benchmark');
    while (useStore.getState().doc.layers.length < 20) {
      store.addLayer();
    }
    expect(useStore.getState().doc.layers.length).toBe(20);
    store.setTool('brush');
    store.setBrush({ size: 12, opacity: 1, flow: 1, hardness: 0.8, spacing: 0.25 });

    // Warm up JIT
    store.beginStroke({ x: 100, y: 100, pressure: 0.8, t: 0 });
    store.endStroke();

    const samples: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      const t0 = performance.now();
      store.beginStroke({ x: 200 + i * 10, y: 200 + i * 5, pressure: 0.9, t: (i + 1) * 16 });
      const dt = performance.now() - t0;
      samples.push(dt);
      store.endStroke();
    }
    samples.sort((a, b) => a - b);
    const median = samples[Math.floor(samples.length / 2)];
    expect(median).toBeLessThanOrEqual(0.5);
  });

  it('preserves Brush -> Dodge -> endStroke -> Undo exact pixel semantics with lazy snapshot', () => {
    const store = useStore.getState();
    store.newDocument(64, 64, 'Brush+Dodge CoW');
    const layer = activeLayer(useStore.getState().doc)!;
    layer.pixels!.fill(120);
    const beforeAll = layer.pixels!.slice();

    store.setTool('brush');
    store.setBrush({ size: 6, opacity: 1, flow: 1, hardness: 1, spacing: 0.25 });
    store.setPrimary({ r: 240, g: 40, b: 20, a: 255 });

    store.beginStroke({ x: 10, y: 10, pressure: 1, t: 0 });
    store.effectBrushDab('dodge', 48, 48);
    store.extendStroke({ x: 14, y: 10, pressure: 1, t: 16 });
    store.endStroke();

    // Undo stroke, then undo dodge -> must restore exact original pixels
    store.undo();
    store.undo();
    const restored = activeLayer(useStore.getState().doc)!.pixels!;
    expect(restored).toEqual(beforeAll);
  });
});
