import { expect, it } from 'vitest';
import { useStore } from '../../src/state/store';

const st = () => useStore.getState();

function tap(n: number) {
  st().setTool('eraser');
  st().setMaskEditMode(true);
  st().setBrush({ size: 1, hardness: 1 });
  st().beginStroke({ x: n, y: n, pressure: 1, t: 0 });
  st().endStroke();
}

function markAt(x: number, y: number, frameIndex: number, ownerId: string | null = null) {
  const width = st().doc.width;
  const layers =
    frameIndex === st().timeline.currentIndex
      ? st().doc.layers
      : st().timeline.frames[frameIndex].layers;
  const id = ownerId ?? st().doc.activeLayerId;
  const layer = layers.find((l: { id: string }) => l.id === id);
  const mask = layer?.mask as Uint8ClampedArray | undefined;
  if (!mask) return undefined;
  return mask[y * width + x];
}

function countEvents(fn: () => unknown) {
  let events = 0;
  const off = useStore.subscribe(() => {
    events += 1;
  });
  let result: unknown;
  try {
    result = fn();
  } finally {
    off();
  }
  return { result, events };
}

it('F0 geometry undo/redo round trips while F1 local mark undo/redo is independent', () => {
  st().newDocument(8, 8);
  tap(2);
  st().addAnimFrame();
  st().gotoAnimFrame(0);
  st().resizeCanvasTo(10, 10, 'center');
  st().gotoAnimFrame(1);
  tap(5);

  expect(markAt(3, 3, 1)).toBe(0);
  expect(markAt(5, 5, 1)).toBe(0);

  st().gotoAnimFrame(0);
  expect(st().doc.width).toBe(10);

  const undoResult = st().undo();
  expect(undoResult).toBeUndefined();
  expect(st().doc.width).toBe(8);

  const redoResult = st().redo();
  expect(redoResult).toBeUndefined();
  expect(st().doc.width).toBe(10);
  expect(markAt(3, 3, 0)).toBe(0);

  st().gotoAnimFrame(1);
  expect(markAt(3, 3, 1)).toBe(0);
  expect(markAt(5, 5, 1)).toBe(0);

  const localUndo = st().undo();
  expect(localUndo).toBeUndefined();
  expect(markAt(5, 5, 1)).not.toBe(0);
  expect(markAt(3, 3, 1)).toBe(0);

  const localRedo = st().redo();
  expect(localRedo).toBeUndefined();
  expect(markAt(5, 5, 1)).toBe(0);

  st().gotoAnimFrame(0);
  expect(markAt(3, 3, 0)).toBe(0);
  expect(st().doc.width).toBe(10);
});

it('F1 local undo declines with sourceDims mismatch after a different-origin resize replaces history', () => {
  st().newDocument(8, 8);
  tap(2);
  st().addAnimFrame();
  st().gotoAnimFrame(0);
  st().resizeCanvasTo(10, 10, 'center');
  st().gotoAnimFrame(1);
  tap(5);

  st().gotoAnimFrame(0);
  st().undo();
  st().resizeCanvasTo(10, 10, 'top-left');
  st().gotoAnimFrame(1);

  expect(markAt(2, 2, 1)).toBe(0);
  expect(markAt(4, 4, 1)).toBe(0);

  const before = st();
  const { result, events } = countEvents(() => st().undo());

  expect(result).toBe('declined:sourceDims');
  expect(events).toBe(0);
  expect(st()).toBe(before);
  expect(markAt(2, 2, 1)).toBe(0);
  expect(markAt(4, 4, 1)).toBe(0);
});

it('F1 local redo declines after an intervening geometry branch invalidates the pending redo', () => {
  st().newDocument(8, 8);
  tap(2);
  st().addAnimFrame();
  st().gotoAnimFrame(0);
  st().resizeCanvasTo(10, 10, 'center');
  st().gotoAnimFrame(1);
  tap(5);

  const removed = st().undo();
  expect(removed).toBeUndefined();
  expect(markAt(5, 5, 1)).not.toBe(0);

  st().gotoAnimFrame(0);
  st().undo();
  st().resizeCanvasTo(10, 10, 'top-left');
  st().gotoAnimFrame(1);

  const before = st();
  const { result, events } = countEvents(() => st().redo());

  expect(result).toBe('declined:sourceDims');
  expect(events).toBe(0);
  expect(st()).toBe(before);
  expect(markAt(2, 2, 1)).toBe(0);
  expect(markAt(4, 4, 1)).not.toBe(0);
  expect(markAt(5, 5, 1)).not.toBe(0);
});

it('two fresh top-left resizes mint new geometry identity even with no translation, declining F0 local undo', () => {
  st().newDocument(8, 8);
  tap(2);
  st().addAnimFrame();

  st().resizeCanvasTo(11, 11, 'top-left');
  st().resizeCanvasTo(8, 8, 'top-left');

  st().gotoAnimFrame(0);

  expect(st().doc.width).toBe(8);
  expect(st().doc.height).toBe(8);
  expect(markAt(2, 2, 0)).toBe(0);

  const before = st();
  const { result, events } = countEvents(() => st().undo());

  expect(result).toBe('declined:sourceDims');
  expect(events).toBe(0);
  expect(st()).toBe(before);
  expect(markAt(2, 2, 0)).toBe(0);
});

it("after undoing a top-left geometry change, F0 local undo applies and leaves F1's cloned mark untouched", () => {
  st().newDocument(8, 8);
  tap(2);
  st().addAnimFrame();

  st().resizeCanvasTo(11, 11, 'top-left');

  const geometryUndo = st().undo();
  expect(geometryUndo).toBeUndefined();
  expect(st().doc.width).toBe(8);
  expect(markAt(2, 2, 1)).toBe(0);

  st().gotoAnimFrame(0);
  expect(markAt(2, 2, 0)).toBe(0);

  const localUndo = st().undo();
  expect(localUndo).toBeUndefined();
  expect(markAt(2, 2, 0)).not.toBe(0);

  st().gotoAnimFrame(1);
  expect(markAt(2, 2, 1)).toBe(0);
});
