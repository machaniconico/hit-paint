import { expect, it, vi } from 'vitest';
import { createDocument } from '../src/core/document';
import { pixelDiffCommand } from '../src/core/history';
import { getActiveStroke, getActiveStrokeForPreview, useStore } from '../src/state/store';

function activePixels(): Uint8ClampedArray {
  const { doc } = useStore.getState();
  return doc.layers.find((layer) => layer.id === doc.activeLayerId)!.pixels!;
}

function stroke(x: number, y: number, endX: number): void {
  const store = useStore.getState();
  store.beginStroke({ x, y, pressure: 1, t: 0 });
  store.extendStroke({ x: endX, y, pressure: 1, t: 10 });
  store.endStroke();
}

it.each([6, 128])('restores exact pixels when undoing and redoing %i px brush and eraser strokes', (size) => {
  const store = useStore.getState();
  store.newDocument(40, 30, 'stroke history');
  store.setPrimary({ r: 31, g: 63, b: 191, a: 255 });
  store.setBrush({ size, opacity: 1, pressureSize: false, pressureOpacity: false });
  activePixels().set([91, 203, 41, 117], (28 * 40 + 39) * 4);
  const initial = activePixels().slice();

  store.setTool('brush');
  stroke(5, 7, 19);
  const painted = activePixels().slice();
  expect(painted).not.toEqual(initial);

  store.setTool('eraser');
  stroke(6, 7, 10);
  const erased = activePixels().slice();
  expect(erased).not.toEqual(painted);

  store.undo();
  expect(activePixels()).toEqual(painted);
  store.undo();
  expect(activePixels()).toEqual(initial);
  store.redo();
  expect(activePixels()).toEqual(painted);
  store.redo();
  expect(activePixels()).toEqual(erased);
});

it('retains an undo and redo step for a finished no-op stroke', () => {
  const store = useStore.getState();
  store.newDocument(20, 10, 'empty stroke history');
  store.setTool('eraser');
  store.setBrush({ size: 5 });
  stroke(3, 4, 7);
  expect(useStore.getState().canUndo).toBe(true);
  store.undo();
  expect(useStore.getState().canUndo).toBe(false);
  expect(useStore.getState().canRedo).toBe(true);
  store.redo();
  expect(useStore.getState().canUndo).toBe(true);
  expect(activePixels().every((value) => value === 0)).toBe(true);
});

it('restores sparse changes in a pixel view with an unaligned offset', () => {
  const before = new Uint8ClampedArray(9).subarray(1);
  before.set([11, 23, 47, 255, 29, 59, 119, 255]);
  const target = new Uint8ClampedArray(9).subarray(1);
  target.set(before);
  target[5] = 66;
  const after = target.slice();
  const command = pixelDiffCommand('unaligned', () => target, before, target);

  command.undo();
  expect(target).toEqual(before);
  command.redo();
  expect(target).toEqual(after);
});


it('commits scattered mirrored brush coverage exactly against the full loop', () => {
  const width = 40;
  const height = 30;
  const store = useStore.getState();
  store.newDocument(width, height, 'bounded brush commit');
  store.setTool('brush');
  store.setPrimary({ r: 43, g: 131, b: 209, a: 255 });
  store.setBrush({
    size: 6,
    opacity: 0.8,
    tip: { width: 3, height: 2, data: new Float32Array([0.15, 0, 1, 0.35, 0.6, 0.9]) },
    tipAngle: Math.PI / 6,
    tipScatter: 2,
    tipScatterDensity: 5,
  });
  store.setSymmetry({ mode: 'horizontal', centerX: 20, centerY: 15 });
  store.setSelection({
    width,
    height,
    mask: Uint8ClampedArray.from({ length: width * height }, (_, i) => (i * 17) % 256),
  });
  const original = activePixels().slice();

  store.beginStroke({ x: 3, y: 2, pressure: 0.6, t: 0 });
  store.extendStroke({ x: 13, y: 5, pressure: 0.9, t: 10 });
  const current = useStore.getState();
  const engine = getActiveStrokeForPreview()!.engine;
  const bounds = engine.getBounds()!;
  expect(bounds.w * bounds.h * 2).toBeLessThan(width * height);
  const expected = original.slice();
  engine.commit(expected, current.primary, current.doc.selection!.mask);
  expect(expected).not.toEqual(original);

  store.endStroke();
  expect(activePixels()).toEqual(expected);
  store.undo();
  expect(activePixels()).toEqual(original);
  store.redo();
  expect(activePixels()).toEqual(expected);
});


it('includes writes outside the stamps when the live coverage has been exposed', () => {
  const width = 80;
  const height = 60;
  const store = useStore.getState();
  store.newDocument(width, height, 'external brush coverage');
  store.setTool('brush');
  store.setPrimary({ r: 240, g: 50, b: 10, a: 255 });
  store.setBrush({ size: 4, opacity: 1, flow: 1, tip: undefined });
  store.beginStroke({ x: 5, y: 5, pressure: 1, t: 0 });
  getActiveStroke()!.engine.coverage[width * height - 1] = 1;

  store.endStroke();
  expect(Array.from(activePixels().slice(-4))).toEqual([240, 50, 10, 255]);
  store.undo();
  expect(Array.from(activePixels().slice(-4))).toEqual([0, 0, 0, 0]);
  store.redo();
  expect(Array.from(activePixels().slice(-4))).toEqual([240, 50, 10, 255]);
});


it('reuses a short stroke snapshot without changing undo data and drops it after idle or on document change', () => {
  vi.useFakeTimers();
  const copy = vi.spyOn(Uint8ClampedArray.prototype, 'set');
  const store = useStore.getState();
  const begin = (x: number, y: number, t: number) => {
    copy.mockClear();
    store.beginStroke({ x, y, pressure: 1, t });
    return copy.mock.calls.some(([source]) => source === activePixels());
  };

  try {
    store.newDocument(80, 60, 'snapshot reuse');
    store.setTool('brush');
    store.setBrush({ size: 4, opacity: 1, tip: undefined, tipScatter: 0 });
    const original = activePixels().slice();
    expect(begin(5, 7, 0)).toBe(false);
    store.endStroke();
    const first = activePixels().slice();

    expect(begin(12, 13, 10)).toBe(true);
    store.endStroke();
    store.undo();
    expect(activePixels()).toEqual(first);
    store.undo();
    expect(activePixels()).toEqual(original);

    vi.advanceTimersByTime(1_000);
    expect(begin(5, 7, 1000)).toBe(false);
    store.endStroke();

    store.newDocument(80, 60, 'next document with the same dimensions');
    expect(begin(5, 7, 1010)).toBe(false);
    store.endStroke();

    useStore.setState({ doc: createDocument(80, 60) });
    expect(begin(5, 7, 1020)).toBe(false);
    store.endStroke();
  } finally {
    store.newDocument(80, 60, 'clear snapshot cache');
    copy.mockRestore();
    vi.useRealTimers();
  }
});

it.each(['publicly exposed', 'retained by a full undo command'] as const)(
  'keeps a snapshot %s independent of following strokes', (kind) => {
    const copy = vi.spyOn(Uint8ClampedArray.prototype, 'set');
    const store = useStore.getState();
    try {
      store.newDocument(80, 60, 'snapshot ownership');
      store.setTool('brush');
      const exposed = kind === 'publicly exposed';
      store.setBrush({ size: exposed ? 4 : 200, opacity: 1, tip: undefined, tipScatter: 0 });
      const original = activePixels().slice();
      store.beginStroke({ x: 5, y: 7, pressure: 1, t: 0 });
      const exposedBefore = exposed ? getActiveStroke()!.before : undefined;
      store.endStroke();

      store.setBrush({ size: 4 });
      copy.mockClear();
      store.beginStroke({ x: 11, y: 15, pressure: 1, t: 10 });
      expect(copy.mock.calls.some(([source]) => source === activePixels())).toBe(false);
      if (exposedBefore) expect(exposedBefore).toEqual(original);
      store.endStroke();
      store.undo();
      store.undo();
      expect(activePixels()).toEqual(original);
    } finally {
      store.newDocument(80, 60, 'clear snapshot cache');
      copy.mockRestore();
    }
  },
);
