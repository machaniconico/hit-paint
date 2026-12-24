import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { useStore, getActiveStroke, getActiveStrokeForPreview } from '../../src/state/store';
import { registerSnapshotTimer } from '../../src/state/snapshot-timer';

type StoreState = ReturnType<typeof useStore.getState>;
type Doc = StoreState['doc'];
type StrokePoint = { x: number; y: number; pressure: number; t: number };
type NotificationTuple = [number, number, number, number, boolean, boolean];

const get = useStore.getState;

function requiredActiveLayerId(doc: Doc): string {
  if (doc.activeLayerId === null) {
    throw new Error('expected doc.activeLayerId to be set, found null');
  }
  return doc.activeLayerId;
}

function activeLayer(doc: Doc) {
  const id = requiredActiveLayerId(doc);
  const layer = doc.layers.find((l) => l.id === id);
  if (!layer) throw new Error(`active layer ${id} not found among doc.layers`);
  return layer;
}

function pixelsOf(doc: Doc): Uint8ClampedArray {
  const pixels = activeLayer(doc).pixels;
  if (!pixels) throw new Error('expected active layer to carry a pixels buffer in this fixture');
  return pixels;
}

function pixelAt(doc: Doc, x: number, y: number): number[] {
  const pixels = pixelsOf(doc);
  const i = (doc.width * y + x) * 4;
  return Array.from(pixels.slice(i, i + 4));
}

function sha256(data: Uint8ClampedArray): string {
  return createHash('sha256').update(Buffer.from(data.buffer, data.byteOffset, data.byteLength)).digest('hex');
}

function point(x: number, y: number, t = 0): StrokePoint {
  return { x, y, pressure: 1, t };
}

function captureNotifications() {
  const events: NotificationTuple[] = [];
  const stop = useStore.subscribe((a: StoreState, b: StoreState) => {
    events.push([
      a.rev - b.rev,
      a.previewRev - b.previewRev,
      a.selectionRev - b.selectionRev,
      a.structureRev - b.structureRev,
      a.isStroking,
      a.canUndo,
    ]);
  });
  return { events, stop };
}

function resetBrushDocA(name: string) {
  get().newDocument(32, 32, name);
  get().setTool('brush');
  get().setMaskEditMode(false);
  get().setPrimary({ r: 231, g: 44, b: 18, a: 255 });
  get().setBrush({
    size: 4,
    hardness: 1,
    opacity: 1,
    flow: 1,
    tip: undefined,
    pressureSize: false,
    pressureOpacity: false,
  } as any);
}

function resetBrushDocB(name: string) {
  get().newDocument(32, 32, name);
  get().setTool('brush');
  get().setMaskEditMode(false);
  get().setPrimary({ r: 211, g: 40, b: 79, a: 255 });
  get().setBrush({
    size: 4,
    hardness: 1,
    opacity: 1,
    flow: 1,
    tip: undefined,
    pressureSize: false,
    pressureOpacity: false,
  } as any);
}

const RED_A = [231, 44, 18, 255];
const RED_B = [211, 40, 79, 255];
const CLEAR = [0, 0, 0, 0];

describe('stroke lifecycle extraction acceptance (SG-1..SG-9)', () => {
  it('SG-1 page-scoped history: undo on a newly switched page only unwinds that page', () => {
    resetBrushDocB('SG-1 origin');
    const originPageId = get().project.activePageId;

    get().beginStroke(point(3, 3));
    get().endStroke();
    const originHash = sha256(pixelsOf(get().doc));

    const childPageId = get().addPage({ name: 'SG-1 child' });
    assert.notEqual(originPageId, childPageId);

    get().beginStroke(point(7, 7));
    get().extendStroke(point(10, 7, 1));
    assert.equal(get().endStroke(), undefined);
    assert.deepEqual(pixelAt(get().doc, 7, 7), RED_B);
    const strokeHash = sha256(pixelsOf(get().doc));

    assert.equal(get().undo(), undefined);
    assert.deepEqual(pixelAt(get().doc, 7, 7), CLEAR);
    const undoneHash = sha256(pixelsOf(get().doc));

    get().redo();
    assert.equal(sha256(pixelsOf(get().doc)), strokeHash);

    get().undo();
    assert.equal(get().selectPage(originPageId), true);
    assert.equal(sha256(pixelsOf(get().doc)), originHash, 'origin page must be untouched by child page history');

    assert.equal(
      originHash,
      'ad4da455ea44ba7921e580b7710bb8e98ebe3e0dfa7f898d1cc7d27d30deb046',
    );
    assert.equal(
      strokeHash,
      'dffc07ad6b913ce9aa5dfcfa4078008999fbc814924315f14c0cba447ab75e2e',
    );
    assert.equal(
      undoneHash,
      'ad7facb2586fc6e966c004d7d1d16b024f5805ff7cb47c7a85dabd8b48892ca7',
    );
  });

  it('SG-2 commit exception: pre-publish throw preserves identity and is silent; post-publish subscriber throw still commits', () => {
    resetBrushDocA('SG-2 pre-publish');
    get().beginStroke(point(3, 3));
    const startingState = get();
    const liveStroke = getActiveStroke();
    assert.ok(liveStroke !== null);
    assert.ok(getActiveStrokeForPreview() !== null);

    const pre = captureNotifications();
    try {
      const originalPageId = startingState.project.activePageId;
      startingState.project.activePageId = 'unresolved-private-lifecycle-fixture';
      try {
        assert.throws(() => get().endStroke(), { message: 'Missing active page' });
        assert.equal(get(), startingState, 'raw state identity must be unchanged on pre-publish fault');
        assert.equal(getActiveStroke(), liveStroke, 'active stroke reference must survive the fault');
        assert.equal(get().isStroking, true);
        assert.equal(get().canUndo, false);
        assert.deepEqual(pixelAt(get().doc, 3, 3), CLEAR);
        assert.deepEqual(pre.events, [], 'a pre-publish fault must emit no notifications');
      } finally {
        startingState.project.activePageId = originalPageId;
      }

      get().endStroke();
      assert.deepEqual(pixelAt(get().doc, 3, 3), RED_A);
      assert.equal(getActiveStroke(), null);
      get().undo();
      assert.deepEqual(pixelAt(get().doc, 3, 3), CLEAR);
      get().redo();
      assert.deepEqual(pixelAt(get().doc, 3, 3), RED_A);
    } finally {
      pre.stop();
    }
    assert.deepEqual(pre.events, [
      [1, 0, 0, 0, false, true],
      [1, 0, 0, 0, false, false],
      [1, 0, 0, 0, false, true],
    ]);

    resetBrushDocA('SG-2 post-publish');
    get().beginStroke(point(3, 3));
    const post = captureNotifications();
    const fault = new Error('brush observer fault');
    const unsubscribeFault = useStore.subscribe(() => {
      throw fault;
    });
    try {
      assert.throws(() => get().endStroke(), (err: unknown) => err === fault);
    } finally {
      unsubscribeFault();
    }
    try {
      assert.equal(get().isStroking, false, 'commit must have completed despite the subscriber fault');
      assert.equal(getActiveStroke(), null);
      assert.equal(get().canUndo, true);
      assert.deepEqual(pixelAt(get().doc, 3, 3), RED_A);

      const committedState = get();
      assert.equal(get().endStroke(), 'ignored:staleGesture', 'there is no active gesture left to end after the fault commit');
      assert.equal(get(), committedState, 'a stale end must not mutate state');
      assert.deepEqual(post.events, [
        [1, 0, 0, 0, false, true],
      ], 'a stale end must emit no additional notifications');

      get().undo();
      assert.deepEqual(pixelAt(get().doc, 3, 3), CLEAR);
    } finally {
      post.stop();
    }

    assert.deepEqual(post.events, [
      [1, 0, 0, 0, false, true],
      [1, 0, 0, 0, false, false],
    ]);
  });

  it('SG-3 mask sentinel: a nested resize stales the in-flight gesture by identity, and the next brush commits normally', () => {
    resetBrushDocB('SG-3 mask stale');
    get().setTool('eraser');
    get().setMaskEditMode(true);

    let notificationCount = 0;
    const stop = useStore.subscribe(() => {
      notificationCount += 1;
      if (notificationCount === 1) get().extendStroke(point(6, 6));
      else if (notificationCount === 2) get().resizeCanvasTo(34, 34, 'top-left' as any);
    });
    try {
      get().beginStroke(point(1, 1));
    } finally {
      stop();
    }
    const resizedState = get();

    assert.equal(get().extendStroke(point(8, 8)), 'ignored:staleGesture');
    assert.equal(get().endStroke(), 'ignored:staleGesture');
    assert.equal(get(), resizedState, 'a stale gesture must not mutate state');
    assert.equal(notificationCount, 3);
    assert.equal(resizedState.doc.width, 34);

    get().setMaskEditMode(false);
    get().setTool('brush');
    get().beginStroke(point(6, 6));
    assert.equal(get().endStroke(), undefined, 'the following brush stroke must commit normally');
    assert.deepEqual(pixelAt(get().doc, 6, 6), RED_B);
  });

  it('SG-4 liquify: pixels and undo availability stay in lockstep, and a no-op gesture leaves no history', () => {
    resetBrushDocB('SG-4 bounded liquify');
    const layerId = requiredActiveLayerId(get().doc);
    const seed = new Uint8ClampedArray(32 * 32 * 4);
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        seed.set([(x * 7) % 256, (y * 9) % 256, (x * y) % 256, 255], (y * 32 + x) * 4);
      }
    }
    get().setLayerProps(layerId, { pixels: seed } as any);
    get().setTool('liquify');
    get().setLiquifyMode('push' as any);
    get().setBrush({ size: 12 } as any);

    const before = sha256(pixelsOf(get().doc));
    get().beginStroke(point(9, 11));
    get().extendStroke(point(12, 11, 1));
    get().extendStroke(point(12, 14, 2));
    get().endStroke();
    const after = sha256(pixelsOf(get().doc));
    assert.notEqual(after, before);
    assert.equal(before, '06ab41b9a8cf4c20ca66ee99aa8c57f48eeaf091394a4811f18c82698d34b113');
    assert.equal(after, '5cdc82633e9a11a27837193a6891fa9113fa3656770cbe4603339ced6b68d28d');

    get().undo();
    assert.equal(sha256(pixelsOf(get().doc)), before);
    get().redo();
    assert.equal(sha256(pixelsOf(get().doc)), after);

    resetBrushDocB('SG-4 unchanged liquify');
    get().setTool('liquify');
    get().setLiquifyMode('push' as any);
    get().beginStroke(point(6, 6));
    get().extendStroke(point(8, 6, 1));
    get().endStroke();
    assert.equal(get().canUndo, false, 'an unchanged liquify gesture must not grow history');
  });

  it('SG-5 exposure: publicly exposed coverage lets a commit write outside the stamped region without parking a new timer', () => {
    const timers: Array<{ work: () => void; ms: number; id: number }> = [];
    const cancels: number[] = [];
    registerSnapshotTimer(((work: () => void, ms: number) => {
      const handle = { work, ms, id: timers.length };
      timers.push(handle);
      return () => {
        cancels.push(handle.id);
      };
    }) as any);
    try {
      resetBrushDocA('SG-5 exposure');
      get().beginStroke(point(3, 3));
      get().endStroke();
      assert.equal(timers.length, 1);

      get().beginStroke(point(9, 9, 1));
      get().endStroke();
      assert.equal(timers.length, 2);
      timers[1].work();

      get().beginStroke(point(20, 20, 2));
      const exposed = getActiveStroke();
      assert.ok(exposed !== null);
      (exposed as any).engine.coverage[32 * 32 - 1] = 1;
      get().endStroke();

      assert.deepEqual(pixelAt(get().doc, 31, 31), RED_A, 'write outside the stamped coverage must still land in the commit');
      get().undo();
      assert.deepEqual(pixelAt(get().doc, 31, 31), CLEAR);
      assert.equal(timers.length, 2, 'exposing coverage must not register a new park timer');
    } finally {
      registerSnapshotTimer(undefined as any);
    }
  });

  it('SG-6 snapshot timer: the first park is cancelled on the next begin, and an idle release leaves no further cancel', () => {
    const timers: Array<{ work: () => void; ms: number; id: number }> = [];
    const cancels: number[] = [];
    registerSnapshotTimer(((work: () => void, ms: number) => {
      const handle = { work, ms, id: timers.length };
      timers.push(handle);
      return () => {
        cancels.push(handle.id);
      };
    }) as any);
    try {
      resetBrushDocA('SG-6 timer');
      get().beginStroke(point(3, 3));
      get().endStroke();
      assert.equal(timers.length, 1);
      assert.equal(timers[0].ms, 750);
      assert.deepEqual(cancels, []);

      get().beginStroke(point(9, 9, 1));
      assert.deepEqual(cancels, [0], 'the pending park must be cancelled by the next begin');
      get().endStroke();
      assert.equal(timers.length, 2);
      assert.equal(timers[1].ms, 750);

      timers[1].work();
      get().beginStroke(point(20, 20, 2));
      get().endStroke();
      assert.deepEqual(cancels, [0], 'a timer that already fired its idle release must not be cancelled again');
    } finally {
      registerSnapshotTimer(undefined as any);
    }
  });

  it('SG-7 reentrancy: extend+end issued from within the begin notification still emits exactly three tuples', () => {
    resetBrushDocA('SG-7 reentrant');
    let depth = 0;
    const nested = captureNotifications();
    const unsubscribe = useStore.subscribe(() => {
      if (depth++ === 0) {
        get().extendStroke(point(8, 3, 3));
        get().endStroke();
      }
    });
    try {
      get().beginStroke(point(3, 3));
    } finally {
      unsubscribe();
    }
    assert.equal(depth, 3);
    assert.equal(get().isStroking, false);
    assert.equal(getActiveStrokeForPreview(), null);
    assert.deepEqual(pixelAt(get().doc, 3, 3), RED_A);
    assert.deepEqual(pixelAt(get().doc, 8, 3), RED_A);
    nested.stop();

    assert.deepEqual(nested.events, [
      [0, 1, 0, 0, true, false],
      [0, 1, 0, 0, true, false],
      [1, 0, 0, 0, false, true],
    ]);
  });

  it('SG-8 owner identity: an invalid begin clears the stale preview', () => {
    resetBrushDocB('SG-8 owner invalidation');
    get().beginStroke(point(3, 3));
    const activeState = get();
    const activeLayerIdValue = requiredActiveLayerId(activeState.doc);
    const doc: Doc = {
      ...activeState.doc,
      layers: activeState.doc.layers.map((l) =>
        l.id === activeLayerIdValue ? { ...l, locked: true } : l,
      ),
    } as Doc;
    const timeline = {
      ...activeState.timeline,
      frames: activeState.timeline.frames.map((f: any, i: number) =>
        i === activeState.timeline.currentIndex ? { ...f, id: 'invalidated-frame-for-fixture' } : f,
      ),
    };
    useStore.setState({ doc, timeline } as Partial<StoreState>);

    const invalidatedState = get();
    assert.ok(invalidatedState.isStroking && getActiveStrokeForPreview() !== null);
    assert.equal(get().extendStroke(point(8, 8)), undefined);
    assert.equal(get().endStroke(), 'ignored:staleGesture');
    assert.equal(get(), invalidatedState, 'an invalidated owner must not mutate state on end');

    const recovery = captureNotifications();
    try {
      get().beginStroke(point(4, 4));
    } finally {
      recovery.stop();
    }
    assert.deepEqual(recovery.events, [[0, 1, 0, 0, false, false]]);
    assert.equal(get().isStroking, false);
    assert.equal(getActiveStrokeForPreview(), null);
    assert.deepEqual(pixelAt(get().doc, 3, 3), CLEAR);
  });

  it('SG-9 replay invariance: retained pixel array references stay byte-identical across undo and redo', () => {
    resetBrushDocB('SG-9 replay invariance');
    const layerId = requiredActiveLayerId(get().doc);
    get().beginStroke(point(5, 5));
    get().extendStroke(point(9, 5, 1));
    get().endStroke();

    const paintedLayer = get().doc.layers.find((l) => l.id === layerId);
    assert.ok(paintedLayer && paintedLayer.pixels);
    const paintedPixels = paintedLayer!.pixels;
    const paintedSnapshot = Uint8ClampedArray.from(paintedPixels);

    get().undo();
    const undoneLayer = get().doc.layers.find((l) => l.id === layerId);
    assert.ok(undoneLayer && undoneLayer.pixels);
    assert.notEqual(undoneLayer!.pixels, paintedPixels, 'undo must not reuse the same array instance');
    assert.deepEqual(Array.from(paintedPixels), Array.from(paintedSnapshot), 'the retained post-stroke array must be byte-unchanged after undo');
    const undoneSnapshot = Uint8ClampedArray.from(undoneLayer!.pixels);

    get().redo();
    const redoneLayer = get().doc.layers.find((l) => l.id === layerId);
    assert.ok(redoneLayer && redoneLayer.pixels);
    assert.notEqual(redoneLayer!.pixels, undoneLayer!.pixels, 'redo must not reuse the undone array instance');
    assert.deepEqual(Array.from(undoneLayer!.pixels), Array.from(undoneSnapshot), 'the retained undone array must be byte-unchanged after redo');
    assert.deepEqual(Array.from(redoneLayer!.pixels), Array.from(paintedSnapshot), 'redo must reproduce the original painted bytes exactly');
  });
});
