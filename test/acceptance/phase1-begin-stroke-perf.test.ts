import { describe, expect, it, vi } from 'vitest';
import { useStore } from '../../src/state/store';
import { activeLayer } from '../../src/core/document';

describe('Phase 1 exit gate: beginStroke snapshot ownership (structural, not wall-clock)', () => {
  it('copies the active buffer exactly once at stroke begin, and never during extend', () => {
    const store = useStore.getState();
    // 256x256x4 = 262144 bytes, well below the 1 MiB SNAPSHOT_COW_THRESHOLD, so this
    // document takes the eager small-stroke-snapshot path (exactly one copy at begin).
    store.newDocument(256, 256, 'small doc below 1MiB CoW threshold');
    store.setTool('brush');
    store.setBrush({ size: 12, opacity: 1, flow: 1, hardness: 0.8, spacing: 0.25 });

    const layer = activeLayer(useStore.getState().doc)!;
    const pixels = layer.pixels!;
    expect(pixels.length).toBeLessThan(1024 * 1024);

    const sliceSpy = vi.spyOn(pixels, 'slice');

    store.beginStroke({ x: 100, y: 100, pressure: 0.8, t: 0 });
    expect(sliceSpy).toHaveBeenCalledTimes(1);
    sliceSpy.mockClear();

    for (let i = 0; i < 15; i += 1) {
      store.extendStroke({ x: 200 + i * 10, y: 200 + i * 5, pressure: 0.9, t: (i + 1) * 16 });
      expect(sliceSpy).not.toHaveBeenCalled();
    }

    store.endStroke();
    sliceSpy.mockRestore();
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
