import { beforeEach, describe, expect, it } from 'vitest';
import { getActiveStrokeForPreview, useStore } from '../src/state/store';
import type { BrushSettings, PointerSample } from '../src/types';

const WIDTH = 128;
const HEIGHT = 96;

function activePixels(): Uint8ClampedArray {
  const { doc } = useStore.getState();
  return doc.layers.find((layer) => layer.id === doc.activeLayerId)!.pixels!;
}

function reset(): void {
  const store = useStore.getState();
  store.newDocument(WIDTH, HEIGHT, 'stroke stabilizer wiring');
  store.setTool('brush');
  store.setPrimary({ r: 37, g: 97, b: 211, a: 255 });
}

function brush(patch: Partial<BrushSettings> = {}): BrushSettings {
  return {
    ...useStore.getState().brush,
    shape: 'soft',
    size: 9,
    opacity: 1,
    flow: 1,
    hardness: 0.7,
    spacing: 0.1,
    pressureSize: false,
    pressureOpacity: false,
    tip: undefined,
    tipScatter: 0,
    ...patch,
  };
}

function runStroke(samples: PointerSample[]): Uint8ClampedArray {
  const store = useStore.getState();
  store.beginStroke(samples[0]);
  for (let i = 1; i < samples.length; i += 1) store.extendStroke(samples[i]);
  store.endStroke();
  return activePixels().slice();
}

function lineAt(hz: number, stabilizer: number | undefined): PointerSample[] {
  const duration = 1000;
  const steps = Math.round((hz * duration) / 1000);
  const samples: PointerSample[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = (i * duration) / steps;
    samples.push({
      x: 20 + t * 0.08,
      y: 24 + t * 0.04,
      pressure: 0.4 + 0.4 * (t / duration),
      t,
    });
  }
  return samples;
}

describe('store stroke stabilizer wiring', () => {
  beforeEach(reset);

  it('keeps legacy omitted/0 output byte-identical through the normal store entry', () => {
    const baseline = (() => {
      reset();
      useStore.getState().setBrush(brush({ stabilizer: undefined }));
      return runStroke(lineAt(120, undefined));
    })();

    expect(baseline.some((value) => value !== 0)).toBe(true);

    for (const stabilizer of [undefined, 0]) {
      reset();
      useStore.getState().setBrush(brush({ stabilizer }));
      expect(runStroke(lineAt(120, stabilizer))).toEqual(baseline);
    }
  });

  it('commits equivalent bitmaps for 60/120/240 Hz analytic input at nonzero strength', () => {
    const run = (hz: number) => {
      reset();
      useStore.getState().setBrush(brush({ stabilizer: 60 }));
      return runStroke(lineAt(hz, 60));
    };

    const at60 = run(60);
    const at120 = run(120);
    const at240 = run(240);

    expect(at60.some((value) => value !== 0)).toBe(true);
    expect(at120).toEqual(at60);
    expect(at240).toEqual(at60);
  });

  it('delays the live path and emits the remaining tail on finishStroke before commit', () => {
    useStore.getState().setBrush(brush({ stabilizer: 100, size: 5 }));

    const store = useStore.getState();
    store.beginStroke({ x: 10, y: 48, pressure: 1, t: 0 });
    store.extendStroke({ x: 118, y: 48, pressure: 1, t: 10 });

    const live = getActiveStrokeForPreview()!.engine;
    const liveBounds = live.getBounds();
    expect(liveBounds).not.toBeNull();
    expect(liveBounds!.x + liveBounds!.w).toBeLessThan(40);

    const painted = activePixels().slice();
    store.endStroke();
    const committed = activePixels();

    expect(committed).not.toEqual(painted);
    const endpoint = (48 * WIDTH + 118) * 4 + 3;
    expect(committed[endpoint]).toBeGreaterThan(0);
    expect(committed.slice().some((value) => value !== 0)).toBe(true);
  });

  it('keeps a coalesced same-time endpoint in the normal store', () => {
    useStore.getState().setBrush(brush({ stabilizer: 100, size: 5 }));

    const store = useStore.getState();
    store.beginStroke({ x: 5, y: 12, pressure: 1, t: 0 });
    store.extendStroke({ x: 15, y: 12, pressure: 1, t: 10 });
    store.extendStroke({ x: 40, y: 12, pressure: 1, t: 10 });
    store.endStroke();

    const committed = activePixels();
    const endpoint = (12 * WIDTH + 39) * 4 + 3;
    expect(committed[endpoint]).toBeGreaterThan(0);
  });

  it('writes alpha and restores it with simple undo/redo on a single normal stroke', () => {
    useStore.getState().setBrush(brush({ stabilizer: 60 }));
    const initial = activePixels().slice();
    expect(initial.every((value) => value === 0)).toBe(true);

    const painted = runStroke(lineAt(120, 60));
    expect(painted.some((value, index) => index % 4 === 3 && value > 0)).toBe(true);
    expect(painted).not.toEqual(initial);

    const store = useStore.getState();
    store.undo();
    expect(activePixels()).toEqual(initial);
    store.redo();
    expect(activePixels()).toEqual(painted);
  });
});
