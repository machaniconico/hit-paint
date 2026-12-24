import { describe, expect, it } from 'vitest';
import { useStore } from '../../src/state/store';

type S = ReturnType<typeof useStore.getState>;
type L = S['doc']['layers'][number];

const st = (): S => useStore.getState();
const KEYS = ['rev', 'previewRev', 'selectionRev', 'structureRev'] as const;
const delta = (a: S, b: S): number[] => KEYS.map((k) => a[k] - b[k]);
const RESIZE = [1, 0, 0, 1];

function reset(): void {
  st().newDocument(8, 8, 'geometry');
  st().setTool('brush');
  st().setMaskEditMode(false);
}

function activeLayer(): L {
  const doc = st().doc;
  const id = doc.activeLayerId;
  const layer = id == null ? undefined : doc.layers.find((l) => l.id === id);
  if (!layer) throw new Error('fixture: no active layer');
  return layer;
}

function px(layer: L | undefined): Uint8ClampedArray {
  if (!layer || !layer.pixels) throw new Error('fixture: no pixels');
  return layer.pixels;
}

function record(): { events: number[][]; off: () => void } {
  const events: number[][] = [];
  const off = useStore.subscribe((a, b) => {
    events.push(delta(a, b));
  });
  return { events, off };
}

function observe(run: () => unknown) {
  const prev = st();
  let events = 0;
  const off = useStore.subscribe(() => {
    events += 1;
  });
  try {
    const returned = run();
    return { events, returned, sameState: st() === prev, undo: st().canUndo, redo: st().canRedo };
  } finally {
    off();
  }
}

const size = (): number[] => [st().doc.width, st().doc.height];
const frameIds = (): string[] => st().timeline.frames.map((f) => f.id);

function firstArea(buffer: Uint8ClampedArray, width: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(8 * 8 * 4);
  for (let y = 0; y < 8; y++) out.set(buffer.subarray(y * width * 4, (y * width + 8) * 4), y * 8 * 4);
  return out;
}

describe('R3 geometry history acceptance', () => {
  it('GH-01 resize clones focused layers and its exact inverse restores local replay only in original space', () => {
    reset();
    px(activeLayer())[0] = 80;
    st().addAnimFrame();
    st().gotoAnimFrame(0);
    const originalId = st().doc.activeLayerId;
    expect(originalId).not.toBeNull();
    st().addLayer();
    const added = activeLayer().id;
    expect(added).not.toBe(originalId);
    px(activeLayer())[0] = 48;

    st().resizeCanvasTo(10, 10, 'top-left');
    const resized = activeLayer();
    const frame = st().timeline.frames[st().timeline.currentIndex];
    const stored = frame.layers.find((l) => l.id === resized.id);
    expect(px(resized)[0]).toBe(48);
    expect(px(stored)[0]).toBe(48);
    expect(px(resized)).not.toBe(px(stored));

    st().undo();
    expect(st().doc.width).toBe(8);
    expect(px(activeLayer())[0]).toBe(48);

    const localUndo = observe(() => st().undo());
    expect(localUndo).toEqual({ events: 1, returned: undefined, sameState: false, undo: false, redo: true });
    expect(st().doc.layers.some((l) => l.id === added)).toBe(false);
    expect(st().doc.activeLayerId).toBe(originalId);

    st().redo();
    expect(st().doc.width).toBe(8);
    expect(st().doc.activeLayerId).toBe(added);
    st().redo();
    expect(size()).toEqual([10, 10]);
    expect(st().timeline.frames.length).toBe(2);
  });

  it('GH-02 missing active page throws before publish; retry, undo, redo publish exactly three resize deltas', () => {
    reset();
    const before = st();
    const original = before.project.activePageId;
    const { events, off } = record();
    try {
      before.project.activePageId = 'missing-active-page-geometry-fixture';
      try {
        expect(() => st().resizeCanvasTo(10, 10, 'center')).toThrow('Missing active page');
        expect(st()).toBe(before);
        expect(size()).toEqual([8, 8]);
        expect(st().canUndo).toBe(false);
        expect(st().canRedo).toBe(false);
        expect(events).toEqual([]);
      } finally {
        before.project.activePageId = original;
      }
      st().resizeCanvasTo(10, 10, 'center');
      expect(size()).toEqual([10, 10]);
      expect(st().canUndo).toBe(true);
      st().undo();
      expect(size()).toEqual([8, 8]);
      expect(st().canUndo).toBe(false);
      st().redo();
      expect(size()).toEqual([10, 10]);
      expect(st().canRedo).toBe(false);
    } finally {
      off();
    }
    expect(events).toEqual([RESIZE, RESIZE, RESIZE]);
    st().undo();
    expect(size()).toEqual([8, 8]);
    expect(st().canUndo).toBe(false);
  });

  it('GH-03 subscriber exception after resize publication keeps committed geometry and history', () => {
    reset();
    const { events, off } = record();
    const threw = new Error('GH-03 post-resize notification');
    const offThrow = useStore.subscribe(() => {
      throw threw;
    });
    try {
      let caught: unknown;
      try {
        st().resizeCanvasTo(10, 10, 'center');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBe(threw);
      expect(events).toEqual([RESIZE]);
      expect(size()).toEqual([10, 10]);
      expect(st().canUndo).toBe(true);
      offThrow();
      st().undo();
      expect(size()).toEqual([8, 8]);
      st().redo();
      expect(size()).toEqual([10, 10]);
    } finally {
      offThrow();
      off();
    }
    expect(events).toEqual([RESIZE, RESIZE, RESIZE]);
  });

  it('GH-04 document-identity conflicts decline undo/redo silently; missing owner makes resize a no-op', () => {
    for (const method of ['undo', 'redo'] as const) {
      reset();
      st().resizeCanvasTo(10, 10, 'top-left');
      if (method === 'redo') st().undo();
      const saved = st().doc;
      useStore.setState({ doc: { ...saved, id: 'raw-replacement-id' } });
      try {
        const failure = observe(() => st()[method]());
        expect(failure.events).toBe(0);
        expect(failure.sameState).toBe(true);
        expect(failure.returned).toBeUndefined();
        expect(method === 'undo' ? failure.undo : failure.redo).toBe(true);
      } finally {
        useStore.setState({ doc: saved });
      }
      st()[method]();
      expect(st().doc.width).toBe(method === 'undo' ? 8 : 10);
    }

    reset();
    const prior = st();
    useStore.setState({ timeline: { ...prior.timeline, frames: [] } });
    try {
      const noOwner = observe(() => st().resizeCanvasTo(10, 10, 'top-left'));
      expect(noOwner).toEqual({ events: 0, returned: undefined, sameState: true, undo: false, redo: false });
      expect(size()).toEqual([8, 8]);
    } finally {
      useStore.setState({ timeline: prior.timeline });
    }
  });

  it('GH-05 resize during liquify excludes preview pixels and retires the gesture', () => {
    reset();
    const source = px(activeLayer());
    for (let i = 0; i < source.length; i++) source[i] = i % 4 === 3 ? 255 : (i * 71 + 11) % 256;
    const original = source.slice();
    st().setTool('liquify');
    st().setLiquifyMode('bloat');
    st().setBrush({ size: 10, opacity: 1, flow: 1, hardness: 1 });
    st().beginStroke({ x: 3.5, y: 3.5, pressure: 1, t: 0 });
    expect(st().isStroking).toBe(true);
    expect(px(activeLayer())).not.toEqual(original);

    const { events, off } = record();
    try {
      st().resizeCanvasTo(10, 10, 'top-left');
      expect(firstArea(px(activeLayer()), 10)).toEqual(original);
      expect(st().isStroking).toBe(false);
      const afterResize = st();
      expect(st().endStroke()).toBe('ignored:staleGesture');
      expect(st()).toBe(afterResize);
      expect(events.length).toBe(1);
      st().undo();
      expect(st().doc.width).toBe(8);
      expect(px(activeLayer())).toEqual(original);
      st().redo();
      expect(st().doc.width).toBe(10);
      expect(firstArea(px(activeLayer()), 10)).toEqual(original);
    } finally {
      off();
    }
    expect(events).toEqual([[1, 1, 0, 1], RESIZE, RESIZE]);
  });

  it('GH-06 frame removal validates indices and retires an in-flight gesture only for the focused frame', () => {
    reset();
    st().addAnimFrame();
    const { events, off } = record();
    try {
      const invalid = st();
      for (const i of [-1, 2, 1.5, NaN, Infinity]) st().removeAnimFrame(i);
      expect(st()).toBe(invalid);
      expect(events).toEqual([]);

      st().setTool('brush');
      events.length = 0;
      st().beginStroke({ x: 3, y: 3, pressure: 1, t: 0 });
      const during = st();
      expect(during.isStroking).toBe(true);
      events.length = 0;

      const current = during.timeline.currentIndex;
      st().removeAnimFrame(current === 0 ? 1 : 0);
      expect(st()).toBe(during);
      expect(events).toEqual([]);

      const retired = during.timeline.frames[current].id;
      st().removeAnimFrame(current);
      const published = st();
      expect(events).toEqual([[1, 1, 0, 1]]);
      expect(published.isStroking).toBe(false);
      expect(published.timeline.frames.length).toBe(1);
      expect(frameIds()).not.toContain(retired);

      expect(st().endStroke()).toBe('ignored:staleGesture');
      expect(st()).toBe(published);
      st().removeAnimFrame(0);
      expect(st()).toBe(published);
      expect(events).toEqual([[1, 1, 0, 1]]);
    } finally {
      off();
    }
  });

  it('GH-07 resize history transfers to the remaining frame without reviving the removed frame or its layer', () => {
    reset();
    px(activeLayer())[0] = 55;
    st().addAnimFrame();
    st().gotoAnimFrame(1);
    st().resizeCanvasTo(10, 10, 'top-left');
    expect(size()).toEqual([10, 10]);
    expect(st().canUndo).toBe(true);
    st().addLayer();
    const local = activeLayer().id;
    const removed = st().timeline.frames[1].id;

    const { events, off } = record();
    try {
      st().removeAnimFrame(1);
      expect(st().timeline.currentIndex).toBe(0);
      expect(frameIds()).not.toContain(removed);
      expect(st().canUndo).toBe(true);

      st().undo();
      expect(size()).toEqual([8, 8]);
      expect(px(activeLayer())[0]).toBe(55);
      expect(st().doc.layers.some((l) => l.id === local)).toBe(false);
      expect(frameIds()).not.toContain(removed);

      st().redo();
      expect(size()).toEqual([10, 10]);
      expect(st().timeline.frames.length).toBe(1);
      expect(st().doc.layers.some((l) => l.id === local)).toBe(false);
      expect(frameIds()).not.toContain(removed);
    } finally {
      off();
    }
    expect(events).toEqual([RESIZE, RESIZE, RESIZE]);
  });
});
