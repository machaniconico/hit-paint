import { beforeEach, describe, expect, it } from 'vitest';
import { deserializePaintBook } from '../../src/io/book';
import { deserializeProject } from '../../src/io/project';
import { useStore } from '../../src/state/store';

const st = () => useStore.getState();

beforeEach(() => {
  st().newDocument(8, 8, 'phase0');
});

function frameSnapshot() {
  return st().doc.layers.map((layer) => ({
    id: layer.id,
    pixels: layer.pixels?.slice(),
    mask: layer.mask?.slice(),
  }));
}

function checkSave() {
  expect(() => deserializePaintBook(st().saveBookJson())).not.toThrow();
}

describe('R1: anim frame layer ID integrity across undo/redo', () => {
  it.each([
    ['text', () => st().createTextLayerAt(0, 0, 'A')],
    ['shape', () => st().addShapeLayer()],
    ['vector', () => st().addVectorLayer()],
  ] as const)('preserves the other frame while replaying a %s insertion', (_kind, create) => {
    st().addPage({ width: 8, height: 8 });
    create();
    const inserted = st().doc.activeLayerId;
    expect(inserted).toBeTruthy();

    st().addAnimFrame();
    st().gotoAnimFrame(0);
    st().undo();
    expect(st().doc.layers.some((layer) => layer.id === inserted)).toBe(false);

    st().gotoAnimFrame(1);
    const editedBefore = frameSnapshot();
    checkSave();
    st().redo();
    expect(st().timeline.currentIndex).toBe(1);
    const editedAfter = frameSnapshot();
    const ids = editedAfter.map((layer) => layer.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(editedAfter).toEqual(editedBefore);
    checkSave();

    st().gotoAnimFrame(0);
    expect(st().doc.layers.filter((layer) => layer.id === inserted)).toHaveLength(1);
    checkSave();
  });
});

describe('R4: legacy shape-side repair', () => {
  it('retains cached pixels in both load paths and rejects a raw oversized v2 payload', () => {
    st().addShapeLayer({ shape: 'star', x: 0, y: 0, width: 5, height: 5, sides: 5 });
    const oldPixels = st().doc.layers.find((layer) => layer.shapeData)!.pixels!.slice();
    expect(oldPixels.some((value) => value !== 0)).toBe(true);

    type EncodedPage = { layers: { shapeData?: { sides: number } }[] };
    const raw: EncodedPage = JSON.parse(st().saveProjectJson());
    raw.layers.find((layer) => layer.shapeData)!.shapeData!.sides = 32768;
    const fixture = JSON.stringify(raw);

    const fromProject = deserializeProject(fixture);
    const fromBook = deserializePaintBook(fixture).pages[0];
    for (const page of [fromProject, fromBook]) {
      const shape = page.layers.find((layer) => layer.shapeData)!;
      expect(shape.shapeData!.sides).toBe(32767);
      expect(shape.pixels).toEqual(oldPixels);
    }

    function repairs() {
      return (st() as ReturnType<typeof st> & {
        loadRepairs?: readonly { originalSides: number }[];
      }).loadRepairs;
    }
    st().loadProjectJson(fixture);
    expect(repairs()).toEqual([expect.objectContaining({ originalSides: 32768 })]);
    st().loadBookJson(fixture);
    expect(repairs()).toEqual([expect.objectContaining({ originalSides: 32768 })]);
    checkSave();

    const rawV2: { pages: EncodedPage[] } = JSON.parse(st().saveBookJson());
    rawV2.pages[0].layers.find((layer) => layer.shapeData)!.shapeData!.sides = 32768;
    const { doc, project } = st();
    expect(() => st().loadBookJson(JSON.stringify(rawV2))).toThrow();
    expect(st().doc).toBe(doc);
    expect(st().project).toBe(project);
  });
});

describe('R5: resize history remaps the surviving frame layers', () => {
  it('retains the later layer, name, deletion and edited overlap and exterior pixels', () => {
    st().addAnimFrame();
    st().gotoAnimFrame(0);
    st().resizeCanvasTo(10, 10, 'top-left');

    st().gotoAnimFrame(1);
    st().addLayer();
    const added = st().doc.activeLayerId!;
    st().setLayerProps(added, { name: 'overlapLayer' });
    const removed = st().doc.layers.find((layer) => layer.id !== added)!.id;

    function getLayers() {
      return st().doc.layers.find((layer) => layer.id === added);
    }
    getLayers()!.pixels!.set([200, 100, 50, 255], (2 * 10 + 3) * 4);
    getLayers()!.pixels!.set([10, 20, 30, 255], (9 * 10 + 9) * 4);
    st().removeLayer(removed);

    st().gotoAnimFrame(0);
    st().undo();
    st().gotoAnimFrame(1);
    expect(st().doc.width).toBe(8);
    expect(st().doc.layers.some((layer) => layer.id === removed)).toBe(false);
    expect(getLayers()?.name).toBe('overlapLayer');
    expect(Array.from(getLayers()!.pixels!.slice((2 * 8 + 3) * 4, (2 * 8 + 4) * 4))).toEqual([200, 100, 50, 255]);

    st().gotoAnimFrame(0);
    st().redo();
    st().gotoAnimFrame(1);
    expect(st().doc.width).toBe(10);
    expect(st().doc.layers.some((layer) => layer.id === removed)).toBe(false);
    expect(getLayers()?.name).toBe('overlapLayer');
    expect(Array.from(getLayers()!.pixels!.slice((2 * 10 + 3) * 4, (2 * 10 + 4) * 4))).toEqual([200, 100, 50, 255]);
    expect(Array.from(getLayers()!.pixels!.slice((9 * 10 + 9) * 4, 10 * 10 * 4))).toEqual([10, 20, 30, 255]);
  });
});

it('R5 real brush and layer commands remain applied across the focused frame resize Undo and Redo', () => {
  st().newDocument(8, 8, 'undo real paint');
  st().setTool('brush');
  st().setBrush({ size: 3, tip: undefined });
  st().setPrimary({ r: 200, g: 60, b: 40, a: 255 });
  const paintId = st().doc.activeLayerId!;
  const deleteId = st().doc.layers.find((layer) => layer.id !== paintId)!.id;
  st().addLayerMask(paintId);
  st().addAnimFrame();

  st().gotoAnimFrame(0);
  st().resizeCanvasTo(10, 10, 'top-left');
  st().gotoAnimFrame(1);
  st().addLayer();
  const addedId = st().doc.activeLayerId!;
  const originalName = st().doc.layers.find((layer) => layer.id === addedId)!.name;

  st().selectLayer(paintId);
  const unpainted = st().doc.layers.find((layer) => layer.id === paintId)!.pixels!.slice();
  st().beginStroke({ x: 3, y: 3, pressure: 1, t: 0 });
  st().extendStroke({ x: 9, y: 9, pressure: 1, t: 8 });
  st().endStroke();
  const painted = st().doc.layers.find((layer) => layer.id === paintId)!.pixels!.slice();
  expect(painted).not.toEqual(unpainted);
  expect(painted.slice((8 * 10) * 4).some((value) => value !== 0)).toBe(true);

  st().setLayerProps(addedId, { name: 'renamed' });
  st().removeLayer(deleteId);
  const afterEdits = frameSnapshot();
  const overlap = (pixels: Uint8ClampedArray | undefined, channels: number) => {
    if (!pixels) return undefined;
    const output = new Uint8ClampedArray(8 * 8 * channels);
    for (let row = 0; row < 8; row++) {
      output.set(pixels.subarray(row * 10 * channels, (row * 10 + 8) * channels), row * 8 * channels);
    }
    return output;
  };

  st().gotoAnimFrame(0);
  st().undo();
  expect(st().doc.width).toBe(8);
  expect(st().doc.height).toBe(8);
  expect(st().timeline.currentIndex).toBe(0);

  st().gotoAnimFrame(1);
  expect(st().doc.width).toBe(8);
  expect(frameSnapshot()).toEqual(afterEdits.map((layer) => ({
    id: layer.id,
    pixels: overlap(layer.pixels, 4),
    mask: overlap(layer.mask, 1),
  })));
  expect(st().doc.layers.find((layer) => layer.id === addedId)?.name).toBe('renamed');
  expect(st().doc.layers.some((layer) => layer.id === deleteId)).toBe(false);

  st().gotoAnimFrame(0);
  st().redo();
  expect(st().doc.width).toBe(10);
  expect(st().doc.height).toBe(10);
  expect(st().timeline.currentIndex).toBe(0);
  st().gotoAnimFrame(1);
  expect(frameSnapshot()).toEqual(afterEdits);

  st().undo();
  expect(st().doc.layers.some((layer) => layer.id === deleteId)).toBe(true);
  st().undo();
  expect(st().doc.layers.find((layer) => layer.id === addedId)?.name).toBe(originalName);
  st().undo();
  expect(st().doc.layers.find((layer) => layer.id === paintId)?.pixels).toEqual(unpainted);
  st().undo();
  expect(st().doc.layers.some((layer) => layer.id === addedId)).toBe(false);
});

it('R2: undo/redo across anim frame removal preserves correct layer state', () => {
  const st = () => useStore.getState();
  st().newDocument(8, 8);
  st().addAnimFrame();
  st().gotoAnimFrame(0);
  st().createTextLayerAt(0, 0, 'A');
  const idA = st().doc.activeLayerId;
  st().undo();
  st().gotoAnimFrame(1);
  st().createTextLayerAt(0, 0, 'B');
  const idB = st().doc.activeLayerId;
  st().undo();
  st().removeAnimFrame(1);
  expect(st().canRedo).toBe(true);
  st().redo();
  expect(st().timeline.frames.length).toBe(1);
  expect(st().timeline.currentIndex).toBe(0);
  expect(st().doc.layers.some(l => l.id === idA)).toBe(true);
  expect(st().doc.layers.some(l => l.id === idB)).toBe(false);
  expect(st().canRedo).toBe(false);
});

it('invalidates the stroke and clears the overlay in a single resize publication, then ignores the retired gesture completion', () => {
  const st = () => useStore.getState();
  st().newDocument(10, 10);
  st().addAnimFrame();
  st().setTool('brush');
  st().setBrush({ size: 2, tip: undefined, pressureSize: false, pressureOpacity: false });
  st().setPrimary({ r: 255, g: 0, b: 0, a: 255 });
  st().beginStroke({ x: 2, y: 2, pressure: 1, t: 1 });
  expect(st().isStroking).toBe(true);

  let resizePublishCount = 0;
  const unsubscribeResize = useStore.subscribe(() => {
    resizePublishCount++;
  });
  try {
    st().resizeCanvasTo(8, 8, 'top-left');
  } finally {
    unsubscribeResize();
  }

  expect(resizePublishCount).toBe(1);
  expect(st().doc.width).toBe(8);
  expect(st().isStroking).toBe(false);

  const storeRef = st();
  const docRef = st().doc;
  const activeLayerId = st().doc.activeLayerId;
  const activeLayer = st().doc.layers.find(l => l.id === activeLayerId);
  const pixelsBefore = activeLayer!.pixels!.slice();
  const bookJsonBefore = st().saveBookJson();
  const canUndoBefore = st().canUndo;
  const canRedoBefore = st().canRedo;

  let endPublishCount = 0;
  const unsubscribeEnd = useStore.subscribe(() => {
    endPublishCount++;
  });
  let result;
  try {
    result = st().endStroke();
  } finally {
    unsubscribeEnd();
  }

  expect(result).toBe('ignored:staleGesture');
  expect(endPublishCount).toBe(0);
  expect(st()).toBe(storeRef);
  expect(st().doc).toBe(docRef);
  const activeLayerAfter = st().doc.layers.find(l => l.id === activeLayerId);
  expect(activeLayerAfter?.pixels).toEqual(pixelsBefore);
  expect(st().saveBookJson()).toEqual(bookJsonBefore);
  expect(st().canUndo).toBe(canUndoBefore);
  expect(st().canRedo).toBe(canRedoBefore);
});

it('T1: resize/paint/remove frame undo-redo history is scoped correctly across frames and preserves exact expanded pixel data', () => {
  st().newDocument(8, 8);
  st().addAnimFrame();
  st().resizeCanvasTo(10, 10, 'top-left');
  st().undo();
  expect(st().doc.width).toBe(8);

  st().gotoAnimFrame(0);
  const before = st().doc.layers.find(l => l.id === st().doc.activeLayerId)!.pixels!.slice();
  st().setTool('brush');
  st().setBrush({ size: 2, tip: undefined });
  st().setPrimary({ r: 255, g: 0, b: 0, a: 255 });
  st().beginStroke({ x: 2, y: 2, pressure: 1, t: 0 });
  st().endStroke();
  const painted8 = st().doc.layers.find(l => l.id === st().doc.activeLayerId)!.pixels!.slice();
  expect(painted8).not.toEqual(before);

  st().gotoAnimFrame(1);
  st().removeAnimFrame(1);
  st().redo();
  expect(st().doc.width).toBe(10);
  expect(st().doc.height).toBe(10);
  expect(st().timeline.frames.length).toBe(1);

  const cache10 = st().doc.layers.find(l => l.id === st().doc.activeLayerId)!.pixels!.slice();
  const expanded = cache10.slice();
  expanded.fill(0);
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const srcI = (y * 8 + x) * 4;
      const dstI = (y * 10 + x) * 4;
      expanded.set(painted8.subarray(srcI, srcI + 4), dstI);
    }
  }
  expect(cache10).toEqual(expanded);

  st().undo();
  expect(st().doc.width).toBe(8);
  const afterFirstUndo = st().doc.layers.find(l => l.id === st().doc.activeLayerId)!.pixels!.slice();
  expect(afterFirstUndo).toEqual(painted8);

  st().undo();
  const afterSecondUndo = st().doc.layers.find(l => l.id === st().doc.activeLayerId)!.pixels!.slice();
  expect(afterSecondUndo).toEqual(before);

  st().redo();
  const afterFirstRedo = st().doc.layers.find(l => l.id === st().doc.activeLayerId)!.pixels!.slice();
  expect(afterFirstRedo).toEqual(painted8);

  st().redo();
  expect(st().doc.width).toBe(10);
  const afterSecondRedo = st().doc.layers.find(l => l.id === st().doc.activeLayerId)!.pixels!.slice();
  expect(afterSecondRedo).toEqual(expanded);
});

it('T2: painting before duplicating, resizing, and deleting the duplicate frame keeps undo/redo order intact without resurrecting the removed frame', () => {
  st().newDocument(8, 8);
  const blank = st().doc.layers.find(l => l.id === st().doc.activeLayerId)!.pixels!.slice();
  st().setTool('brush');
  st().setBrush({ size: 2, tip: undefined });
  st().setPrimary({ r: 255, g: 0, b: 0, a: 255 });
  st().beginStroke({ x: 2, y: 2, pressure: 1, t: 0 });
  st().endStroke();
  const painted = st().doc.layers.find(l => l.id === st().doc.activeLayerId)!.pixels!.slice();


  st().addAnimFrame();
  st().resizeCanvasTo(10, 10, 'top-left');
  st().removeAnimFrame(1);
  expect(st().timeline.frames.length).toBe(1);

  st().undo();
  expect(st().doc.width).toBe(8);
  const afterFirstUndo = st().doc.layers.find(l => l.id === st().doc.activeLayerId)!.pixels!.slice();
  expect(afterFirstUndo).toEqual(painted);

  st().undo();
  const afterSecondUndo = st().doc.layers.find(l => l.id === st().doc.activeLayerId)!.pixels!.slice();
  expect(afterSecondUndo).toEqual(blank);

  st().redo();
  const afterFirstRedo = st().doc.layers.find(l => l.id === st().doc.activeLayerId)!.pixels!.slice();
  expect(afterFirstRedo).toEqual(painted);

  st().redo();
  expect(st().doc.width).toBe(10);
  expect(st().timeline.frames.length).toBe(1);
});

it('rejects id collisions and undo/redo targets correct layer', () => {
  st().newDocument(8, 8);
  st().createTextLayerAt(0, 0, 'A');
  const inserted = st().doc.activeLayerId!;
  const other = st().doc.layers.find(l => l.id !== inserted)!.id;

  const ref = st();
  let notified = false;
  const unsub = useStore.subscribe(() => { notified = true; });

  try {
    st().setLayerProps(inserted, { id: 'different' });
    expect(st()).toBe(ref);
    expect(notified).toBe(false);

    st().setLayerProps(other, { id: inserted });
    expect(st()).toBe(ref);
    expect(notified).toBe(false);

    st().setLayerProps(inserted, { id: undefined });
    expect(st()).toBe(ref);
    expect(notified).toBe(false);
  } finally {
    unsub();
  }

  st().setLayerProps(inserted, { id: inserted, visible: false });
  expect(st().doc.layers.find(l => l.id === inserted)!.visible).toBe(false);

  st().undo();
  expect(st().doc.layers.find(l => l.id === inserted)).toBeUndefined();
  expect(st().doc.layers.find(l => l.id === other)).toBeDefined();

  st().redo();
  const redone = st().doc.layers.find(l => l.id === inserted)!;
  expect(redone).toBeDefined();
  expect(redone.visible).toBe(false);
});

it('undo preserves canvas resize and redo restores removed frame', async () => {
  st().newDocument(8, 8);
  const survivor = st().timeline.frames[0].id;
  st().addAnimFrame();
  const deleted = st().timeline.frames[1].id;
  st().resizeCanvasTo(10, 10);
  st().undo();
  expect(st().doc.width).toBe(8);
  expect(st().canRedo).toBe(true);
  st().removeAnimFrame(1);
  expect(st().canRedo).toBe(true);
  st().setTool('brush');
  st().setBrush({size: 2, tip: undefined, pressureSize: false, pressureOpacity: false});
  st().beginStroke({x: 2, y: 2, pressure: 1, t: 0});
  st().endStroke();
  const availableAfterBrush = st().canRedo;
  st().redo();
  expect(st().timeline.frames.map(f => f.id)).toEqual([survivor]);
  expect(st().timeline.frames.some(f => f.id === deleted)).toBe(false);
  const actual = {availableAfterBrush, width: st().doc.width};
  expect(actual).toEqual({availableAfterBrush: true, width: 10});
});

it('redo is declined when source frame dims mismatch after per-frame resize', async () => {
  st().newDocument(8, 8);
  st().addAnimFrame();
  st().gotoAnimFrame(0);
  st().setTool('brush');
  st().setBrush({size: 2, tip: undefined, pressureSize: false, pressureOpacity: false});
  st().beginStroke({x: 2, y: 2, pressure: 1, t: 0});
  st().endStroke();
  st().undo();
  expect(st().canRedo).toBe(true);
  st().gotoAnimFrame(1);
  st().resizeCanvasTo(10, 10);
  st().gotoAnimFrame(0);
  expect(st().doc.width).toBe(10);
  expect(st().canRedo).toBe(true);
  const before = st();
  const json = before.saveBookJson();
  let notifications = 0;
  const off = useStore.subscribe(() => notifications++);
  let result;
  try {
    result = st().redo();
  } finally {
    off();
  }
  expect(st()).toBe(before);
  expect(st().saveBookJson()).toBe(json);
  expect(notifications).toBe(0);
  expect(result).toBe('declined:sourceDims');
});

it('throwing subscriber does not block shape update commit or undo/redo', async () => {
  st().newDocument(8, 8);
  st().addShapeLayer({shape: 'star', sides: 5, width: 5, height: 5});
  const id = st().doc.activeLayerId;
  const sides = () => st().doc.layers.find(l => l.id === id)?.shapeData?.sides;
  const failing = useStore.subscribe(() => {
    throw Error('Injected observer exception');
  });
  try {
    expect(() => st().updateActiveShapeLayer({sides: 6})).toThrow(/Injected/);
  } finally {
    failing();
  }
  expect(sides()).toBe(6);
  st().undo();
  const afterUndo = sides();
  st().redo();
  expect(afterUndo).toBe(5);
});

it('mid-stroke resize does not leave preview pixels stuck or stroking stuck', async () => {
  st().newDocument(8, 8);
  const id = st().doc.activeLayerId;
  if (!id) throw new Error('expected active layer id');
  const before = new Uint8ClampedArray(8 * 8 * 4);
  before.set([255, 0, 0, 255], (2 * 8 + 2) * 4);
  st().setLayerProps(id, {pixels: before});
  st().setTool('liquify');
  st().setLiquifyMode('bloat');
  st().setBrush({size: 8, opacity: 1, flow: 1, tip: undefined, pressureSize: false, pressureOpacity: false});
  const expected = new Uint8ClampedArray(10 * 10 * 4);
  for (let y = 0; y < 8; y++) expected.set(before.slice(y * 8 * 4, (y + 1) * 8 * 4), y * 10 * 4);
  let triggered = false;
  const unsubscribe = useStore.subscribe(next => {
    if (!triggered) {
      triggered = true;
      st().resizeCanvasTo(10, 10);
    }
  });
  try {
    st().beginStroke({x: 3, y: 3, pressure: 1, t: 0});
  } finally {
    unsubscribe();
  }
  expect(triggered).toBe(true);
  expect(st().doc.width).toBe(10);
  const after = st().doc.layers.find(l => l.id === id);
  if (!after) throw new Error('expected layer to exist');
  const endResult = st().endStroke();
  expect(endResult).toBe('ignored:staleGesture');
  const actual = {stuck: st().isStroking, previewPixelsInDocument: !after?.pixels?.every((value, i) => value === expected[i])};
  expect(actual).toEqual({stuck: false, previewPixelsInDocument: false});
});

it('endStroke after removeAnimFrame ignores stale gesture and does not re-notify', () => {
  st().newDocument(8, 8);
  st().setTool('brush');
  st().addAnimFrame();
  st().gotoAnimFrame(1);
  st().beginStroke({ x: 2, y: 2, pressure: 1, t: 0 });

  let notifications = 0;
  const unsub = useStore.subscribe(() => {
    notifications++;
  });

  try {
    st().removeAnimFrame(1);

    expect(st().timeline.frames.length).toBe(1);
    expect(st().isStroking).toBe(false);
    expect(notifications).toBe(1);

    const beforeEnd = st();
    const result = beforeEnd.endStroke();

    expect(result).toBe('ignored:staleGesture');
    expect(st()).toBe(beforeEnd);
    expect(notifications).toBe(1);
  } finally {
    unsub();
  }
});

it('reentrant addLayer during stroke leaves isStroking false and pixels consistent', () => {
  st().newDocument(8, 8);
  st().setTool('brush');
  st().setBrush({ size: 2, tip: undefined, pressureSize: false, pressureOpacity: false });

  const originalLayerId = st().doc.activeLayerId;
  if (!originalLayerId) throw new Error('original layer id missing');
  const originalLayer = st().doc.layers.find((l) => l.id === originalLayerId);
  if (!originalLayer) throw new Error('original layer not found');
  const originalPixels = originalLayer.pixels ? originalLayer.pixels.slice() : undefined;
  if (!originalPixels) throw new Error('original layer has no pixels');

  const unsubscribe = useStore.subscribe(() => {
    unsubscribe();
    st().selectLayer(originalLayerId);
    st().beginStroke({ x: 2, y: 2, pressure: 1, t: 0 });
    st().endStroke();
  });

  try {
    try {
      st().addLayer();
    } catch {
      // outer operation is allowed to throw
    }
  } finally {
    unsubscribe();
  }

  expect(st().isStroking).toBe(false);

  const finalLayer = st().doc.layers.find((l) => l.id === originalLayerId);
  const finalPixels = finalLayer?.pixels;

  const changed =
    !finalPixels ||
    finalPixels.length !== originalPixels.length ||
    finalPixels.some((v, i) => v !== originalPixels[i]);

  if (changed) {
    st().undo();
    const restoredLayer = st().doc.layers.find((l) => l.id === originalLayerId);
    const restoredPixels = restoredLayer?.pixels;
    expect([...(restoredPixels ?? [])]).toEqual([...originalPixels]);
  } else {
    expect([...(finalPixels ?? [])]).toEqual([...originalPixels]);
  }
});

it('declines focused undo on a structural resize when a later structural resize is still applied, even if current dimensions match', () => {
  st().newDocument(8, 8);
  st().addAnimFrame();
  st().addAnimFrame();

  st().gotoAnimFrame(0);
  st().resizeCanvasTo(10, 10, 'top-left');

  st().gotoAnimFrame(1);
  st().resizeCanvasTo(8, 8, 'center');

  st().gotoAnimFrame(2);
  st().resizeCanvasTo(10, 10, 'center');

  // ---- Focus 0: attempt focused undo of F0's resize while F1/F2 later structural resizes applied
  {
    st().gotoAnimFrame(0);
    const before = st();
    const beforeJson = before.saveBookJson();

    let notifications = 0;
    const unsub = useStore.subscribe(() => {
      notifications++;
    });

    let result: unknown;
    try {
      result = before.undo();
    } finally {
      unsub();
    }

    expect(result).toBe('declined:causalOrder');
    expect(st()).toBe(before);
    expect(st().saveBookJson()).toBe(beforeJson);
    expect(notifications).toBe(0);
  }

  // ---- Focus 1: attempt focused undo of F1's resize while F2's later structural resize applied
  {
    st().gotoAnimFrame(1);
    const before = st();
    const beforeJson = before.saveBookJson();

    let notifications = 0;
    const unsub = useStore.subscribe(() => {
      notifications++;
    });

    let result: unknown;
    try {
      result = before.undo();
    } finally {
      unsub();
    }

    expect(result).toBe('declined:causalOrder');
    expect(st()).toBe(before);
    expect(st().saveBookJson()).toBe(beforeJson);
    expect(notifications).toBe(0);
  }

  // ---- Now undo in correct causal order: focus 2, then 1, then 0
  st().gotoAnimFrame(2);
  st().undo();
  expect(st().doc.width).toBe(8);

  st().gotoAnimFrame(1);
  st().undo();
  expect(st().doc.width).toBe(10);

  st().gotoAnimFrame(0);
  st().undo();
  expect(st().doc.width).toBe(8);

  // ---- Global redo x3 restores forward causal order: widths 10, 8, 10
  st().redo();
  expect(st().doc.width).toBe(10);

  st().redo();
  expect(st().doc.width).toBe(8);

  st().redo();
  expect(st().doc.width).toBe(10);
});

it('resizing mid-stroke during eraser mask edit commits only the resize and leaves the stroke ignored', () => {
  st().newDocument(8, 8);
  st().setTool('eraser');
  st().setMaskEditMode(true);

  const notifications: Array<{ width: number; stroking: boolean }> = [];
  let resizedOnce = false;

  const unsubscribe = useStore.subscribe(() => {
    notifications.push({ width: st().doc.width, stroking: st().isStroking });
    if (!resizedOnce) {
      resizedOnce = true;
      st().resizeCanvasTo(10, 10);
    }
  });

  try {
    expect(() => st().beginStroke({ x: 2, y: 2, pressure: 1, t: 0 })).not.toThrow();

    expect(notifications).toEqual([
      { width: 8, stroking: true },
      { width: 10, stroking: false },
    ]);
    expect(st().doc.layers.find((l) => l.id === st().doc.activeLayerId)?.mask).toBeUndefined();
    expect(st().canUndo).toBe(true);

    const preEndState = st();
    const result = st().endStroke();

    expect(result).toBe('ignored:staleGesture');
    expect(st()).toBe(preEndState);
    expect(notifications.length).toBe(2);
  } finally {
    unsubscribe();
  }

  st().undo();

  expect(st().doc.width).toBe(8);
  expect(st().doc.layers.find((l) => l.id === st().doc.activeLayerId)?.mask).toBeUndefined();
  expect(st().canUndo).toBe(false);
});

it('resizes canvas mid-stroke via subscriber, stays consistent through undo', () => {
  st().newDocument(8, 8);
  st().setTool('eraser');
  st().setMaskEditMode(true);
  st().setBrush({ size: 3, hardness: 1 });

  st().beginStroke({ x: 1, y: 1, pressure: 1, t: 0 });

  const firstMaskRaw = st().doc.layers.find((l) => l.id === st().doc.activeLayerId)?.mask;
  if (!firstMaskRaw) throw new Error('expected mask after first dab');
  const firstMask = firstMaskRaw.slice();

  let fired = false;
  const unsubscribe = useStore.subscribe(() => {
    if (fired) return;
    fired = true;
    unsubscribe();
    st().resizeCanvasTo(10, 10, 'top-left');
  });
  try {
    expect(() => st().extendStroke({ x: 6, y: 6, pressure: 1, t: 0 })).not.toThrow();
  } finally {
    unsubscribe();
  }

  expect(fired).toBe(true);
  expect(st().endStroke()).toBe('ignored:staleGesture');

  const resizedWidth = st().doc.width;
  expect(resizedWidth).toBe(10);
  const resizedMaskRaw = st().doc.layers.find((l) => l.id === st().doc.activeLayerId)?.mask;
  if (!resizedMaskRaw) throw new Error('expected mask after resize');
  for (let y = 0; y < 8; y++) {
    const originalRow = firstMask.slice(y * 8, y * 8 + 8);
    const resizedRow = resizedMaskRaw.slice(y * resizedWidth, y * resizedWidth + 8);
    expect(resizedRow).toEqual(originalRow);
  }

  st().undo();
  const afterResizeUndoMaskRaw = st().doc.layers.find((l) => l.id === st().doc.activeLayerId)?.mask;
  if (!afterResizeUndoMaskRaw) throw new Error('expected mask after undoing resize');
  expect(afterResizeUndoMaskRaw).toEqual(firstMask);

  st().undo();
  expect(st().doc.layers.find((l) => l.id === st().doc.activeLayerId)?.mask).toBeUndefined();
  expect(st().canUndo).toBe(false);
});

it('propagates a throwing mask subscriber while still committing the first dab', () => {
  st().newDocument(8, 8);
  st().setTool('eraser');
  st().setMaskEditMode(true);
  st().setBrush({ size: 3, hardness: 1 });

  const unsubscribe = useStore.subscribe(() => {
    throw new Error('mask observer fault');
  });
  try {
    expect(() => st().beginStroke({ x: 2, y: 2, pressure: 1, t: 0 })).toThrow('mask observer fault');
  } finally {
    unsubscribe();
  }

  const maskAfterDab = st().doc.layers.find((l) => l.id === st().doc.activeLayerId)?.mask;
  if (!maskAfterDab) throw new Error('expected mask after first dab');
  expect(maskAfterDab.some((value) => value < 255)).toBe(true);

  st().endStroke();
  expect(st().canUndo).toBe(true);

  st().undo();
  expect(st().doc.layers.find((l) => l.id === st().doc.activeLayerId)?.mask).toBeUndefined();
  expect(st().canUndo).toBe(false);
});

it('mask eraser dab nested notification promotes correctly', () => {
  st().newDocument(8, 8);
  st().setTool('eraser');
  st().setMaskEditMode(true);
  st().setBrush({ size: 1, hardness: 1, opacity: 1, flow: 1, tip: undefined, pressureSize: false, pressureOpacity: false });

  const activeLayer = () => st().doc.layers.find(l => l.id === st().doc.activeLayerId);
  const readMask = (x: number, y: number) => activeLayer()?.mask?.[y * st().doc.width + x] ?? 255;
  const point = (x: number, y: number) => ({ x, y, pressure: 1, t: 0 });

  let calls = 0;
  const unsubscribe = useStore.subscribe(() => {
    if (++calls === 1) st().extendStroke(point(6, 6));
  });

  try {
    st().beginStroke(point(1, 1));
  } finally {
    unsubscribe();
  }

  st().endStroke();
  expect(calls).toBe(2);
  expect([readMask(1, 1), readMask(6, 6)]).toEqual([0, 0]);

  st().undo();
  expect([readMask(1, 1), readMask(6, 6)]).toEqual([0, 255]);

  st().undo();
  expect([readMask(1, 1), readMask(6, 6)]).toEqual([255, 255]);

  expect(st().canUndo).toBe(false);
});

it('mask eraser stale gesture from nested resize is ignored on end', () => {
  st().newDocument(8, 8);
  st().setTool('eraser');
  st().setMaskEditMode(true);
  st().setBrush({ size: 1, hardness: 1, opacity: 1, flow: 1, tip: undefined, pressureSize: false, pressureOpacity: false });

  const activeLayer = () => st().doc.layers.find(l => l.id === st().doc.activeLayerId);
  const readMask = (x: number, y: number) => activeLayer()?.mask?.[y * st().doc.width + x] ?? 255;
  const point = (x: number, y: number) => ({ x, y, pressure: 1, t: 0 });

  let calls = 0;
  const unsubscribe = useStore.subscribe(() => {
    calls++;
    if (calls === 1) st().extendStroke(point(6, 6));
    else if (calls === 2) st().resizeCanvasTo(10, 10, 'top-left');
  });

  let end: unknown;
  try {
    st().beginStroke(point(1, 1));
    end = st().endStroke();
  } finally {
    unsubscribe();
  }

  expect(end).toBe('ignored:staleGesture');
  expect(calls).toBe(3);
  expect([readMask(1, 1), readMask(6, 6)]).toEqual([255, 255]);
  expect(st().doc.width).toBe(10);

  st().undo();
  expect(st().doc.width).toBe(8);
  expect([readMask(1, 1), readMask(6, 6)]).toEqual([255, 255]);
  expect(st().canUndo).toBe(false);
});

it('brush end-triggered flood fill publishes without throwing', () => {
  st().newDocument(8, 8);
  st().setTool('brush');
  st().setMaskEditMode(false);
  st().setBrush({ size: 1, hardness: 1, opacity: 1, flow: 1, tip: undefined, pressureSize: false, pressureOpacity: false });

  const activeLayer = () => st().doc.layers.find(l => l.id === st().doc.activeLayerId);
  const readAlpha = (x: number, y: number) => activeLayer()?.pixels?.[(y * st().doc.width + x) * 4 + 3] ?? 255;
  const point = (x: number, y: number) => ({ x, y, pressure: 1, t: 0 });

  st().beginStroke(point(1.5, 1.5));

  let called = false;
  const unsubscribe = useStore.subscribe(() => {
    if (called) return;
    called = true;
    st().floodFillAt(7, 7);
  });

  try {
    st().endStroke();
  } finally {
    unsubscribe();
  }

  expect(called).toBe(true);
  expect([readAlpha(1, 1), readAlpha(7, 7)]).toEqual([255, 255]);

  st().undo();
  expect([readAlpha(1, 1), readAlpha(7, 7)]).toEqual([255, 0]);

  st().undo();
  expect([readAlpha(1, 1), readAlpha(7, 7)]).toEqual([0, 0]);

  expect(st().canUndo).toBe(false);
});

it('discards pending dab: page switch mid-stroke commits, persists, and restores on undo', () => {
  const point = (x: number) => ({ x, y: x, pressure: 1, t: 0 });
  const edit = () => {
    st().setTool('eraser');
    st().setMaskEditMode(true);
    st().setBrush({ size: 1, hardness: 1, tip: undefined, pressureSize: false, pressureOpacity: false });
  };
  const dab = () => {
    st().beginStroke(point(1));
    st().endStroke();
  };
  const read = (id: string) => {
    const { doc } = st();
    const m = doc.layers.find((l) => l.id === id)?.mask;
    return [m?.[doc.width + 1] ?? 255, m?.[6 * doc.width + 6] ?? 255];
  };
  const observe = (action: () => void) => {
    let notifications = 0;
    const off = useStore.subscribe(() => {
      if (++notifications === 1) action();
    });
    let end;
    try {
      st().beginStroke(point(6));
      const move = st().extendStroke(point(6));
      expect(move).toBe('ignored:staleGesture');
      end = st().endStroke() ?? null;
    } finally {
      off();
    }
    return { notifications, end };
  };

  st().newDocument(8, 8);
  const pageA = st().doc.id;
  const pageB = st().addPage({ width: 8, height: 8, name: 'B' });
  expect(st().selectPage(pageA)).toBe(true);
  const aid = st().doc.activeLayerId;
  if (!aid) throw new Error('no active layer id');
  edit();
  dab();

  const p = observe(() => st().selectPage(pageB));
  expect(p.notifications).toBe(2);
  expect(p.end).toBe('ignored:staleGesture');

  const saveAway = JSON.parse(st().saveBookJson());
  const storedPage = saveAway.pages.find((q: { id: string }) => q.id === pageA);
  const persistedMask = storedPage.layers.find((l: { id: string }) => l.id === aid).mask;
  const persistedValues = persistedMask
    ? Array.from(Buffer.from(persistedMask, 'base64')).filter((_, i) => i === 9 || i === 54)
    : [255, 255];

  st().selectPage(pageA);
  const visible = read(aid);
  const undo: any[] = [];
  while (st().canUndo && undo.length < 3) {
    st().undo();
    undo.push(read(aid));
  }

  expect(visible).toEqual([0, 255]);
  expect(persistedValues).toEqual([0, 255]);
  expect(undo[0]).toEqual([255, 255]);
});

it('discards pending dab: layer removal mid-stroke commits, then undo restores layer and dab', () => {
  const point = (x: number) => ({ x, y: x, pressure: 1, t: 0 });
  const edit = () => {
    st().setTool('eraser');
    st().setMaskEditMode(true);
    st().setBrush({ size: 1, hardness: 1, tip: undefined, pressureSize: false, pressureOpacity: false });
  };
  const dab = () => {
    st().beginStroke(point(1));
    st().endStroke();
  };
  const read = (id: string) => {
    const { doc } = st();
    const m = doc.layers.find((l) => l.id === id)?.mask;
    return [m?.[doc.width + 1] ?? 255, m?.[6 * doc.width + 6] ?? 255];
  };
  const observe = (action: () => void) => {
    let notifications = 0;
    const off = useStore.subscribe(() => {
      if (++notifications === 1) action();
    });
    let end;
    try {
      st().beginStroke(point(6));
      const move = st().extendStroke(point(6));
      expect(move).toBe('ignored:staleGesture');
      end = st().endStroke() ?? null;
    } finally {
      off();
    }
    return { notifications, end };
  };

  st().newDocument(8, 8);
  st().addLayer();
  const id = st().doc.activeLayerId;
  if (!id) throw new Error('no active layer id');
  edit();
  dab();

  const l = observe(() => st().removeLayer(id));
  expect(l.notifications).toBe(2);
  expect(l.end).toBe('ignored:staleGesture');

  const removed = !st().doc.layers.some((layer) => layer.id === id);
  expect(removed).toBe(true);

  const restoration: any[] = [];
  while (st().canUndo && restoration.length < 3) {
    st().undo();
    restoration.push({ exists: st().doc.layers.some((layer) => layer.id === id), atDabs: read(id) });
  }

  expect(restoration[0].exists).toBe(true);
  expect(restoration[0].atDabs).toEqual([0, 255]);
  expect(restoration[1].atDabs).toEqual([255, 255]);
});

it("mid-stroke mask remains provisional in live doc while persisted saves reflect last committed stroke", () => {
  st().newDocument(8, 8);
  st().setTool("eraser");
  st().setMaskEditMode(true);
  st().setBrush({ size: 1, hardness: 1 });

  const id = st().doc.activeLayerId;

  st().beginStroke({ x: 1, y: 1, pressure: 1, t: 0 });
  st().endStroke();

  let callCount = 0;
  let visibleMaskDuringB: [number, number] | undefined;
  let projectMaskDuringB: [number, number] | undefined;
  let bookMaskDuringB: [number, number] | undefined;

  const unsubscribe = useStore.subscribe(() => {
    if (callCount > 0) return;
    callCount++;

    const visibleLayer = st().doc.layers.find((l: { id: string }) => l.id === id);
    const visibleMask = visibleLayer?.mask as Uint8ClampedArray | undefined;
    visibleMaskDuringB = [visibleMask?.[9] ?? 255, visibleMask?.[54] ?? 255];

    const project: { doc?: { layers: Array<{ id: string; mask: string }> }; layers?: Array<{ id: string; mask: string }> } =
      JSON.parse(st().saveProjectJson());
    const projectDoc = project.doc ?? project;
    const projectLayer = (projectDoc as { layers: Array<{ id: string; mask: string }> }).layers.find(
      (l: { id: string; mask: string }) => l.id === id
    );
    const projectDecoded = atob(projectLayer!.mask);
    projectMaskDuringB = [projectDecoded.charCodeAt(9), projectDecoded.charCodeAt(54)];

    const book: { pages: Array<{ id: string; layers: Array<{ id: string; mask: string }> }> } =
      JSON.parse(st().saveBookJson());
    const bookPage = book.pages.find((p: { id: string }) => p.id === st().doc.id);
    const bookLayer = bookPage!.layers.find((l: { id: string; mask: string }) => l.id === id);
    const bookDecoded = atob(bookLayer!.mask);
    bookMaskDuringB = [bookDecoded.charCodeAt(9), bookDecoded.charCodeAt(54)];
  });

  try {
    st().beginStroke({ x: 6, y: 6, pressure: 1, t: 0 });
  } finally {
    unsubscribe();
  }

  expect(callCount).toBe(1);
  expect(visibleMaskDuringB).toEqual([0, 0]);
  expect(projectMaskDuringB).toEqual([0, 255]);
  expect(bookMaskDuringB).toEqual([0, 255]);

  st().endStroke();

  const visibleLayerAfter = st().doc.layers.find((l: { id: string }) => l.id === id);
  const visibleAfterMask = visibleLayerAfter?.mask as Uint8ClampedArray | undefined;
  expect([visibleAfterMask?.[9] ?? 255, visibleAfterMask?.[54] ?? 255]).toEqual([0, 0]);

  st().undo();

  const visibleLayerUndo = st().doc.layers.find((l: { id: string }) => l.id === id);
  const visibleUndoMask = visibleLayerUndo?.mask as Uint8ClampedArray | undefined;
  expect([visibleUndoMask?.[9] ?? 255, visibleUndoMask?.[54] ?? 255]).toEqual([0, 255]);
});

it('ignores stale gesture started before a mid-stroke page swap and preserves nonowner layer edits, with owner mask bytes persisted correctly on save', () => {
  st().newDocument(8, 8);
  const pageA = st().doc.id;
  const pageB = st().addPage({ width: 8, height: 8, name: 'B' });

  st().selectPage(pageA);
  st().setTool('eraser');
  st().setMaskEditMode(true);
  st().setBrush({ size: 1, hardness: 1 });

  const owner = st().doc.activeLayerId;
  const nonowner = st().doc.layers.find(l => l.id !== owner)?.id;
  if (!owner || !nonowner) throw new Error('expected owner and nonowner layer ids');

  st().beginStroke({ x: 1, y: 1, pressure: 1, t: 0 });
  st().endStroke();

  let fired = false;
  const unsub = useStore.subscribe(() => {
    if (fired) return;
    fired = true;
    const captured = st().doc;
    st().selectPage(pageB);
    st().selectPage(pageA);
    useStore.setState({
      doc: {
        ...captured,
        layers: captured.layers.map(l =>
          l.id === nonowner ? { ...l, name: 'nonowner rename' } : l
        ),
      },
    });
  });

  try {
    st().beginStroke({ x: 6, y: 6, pressure: 1, t: 0 });
  } finally {
    unsub();
  }

  expect(st().endStroke()).toBe('ignored:staleGesture');

  const ownerLayer = st().doc.layers.find(l => l.id === owner);
  const ownerMask = ownerLayer?.mask as Uint8ClampedArray | undefined;
  const visAt = (idx: number) => (ownerMask ? ownerMask[idx] : 255);
  expect([visAt(9), visAt(54)]).toEqual([0, 255]);

  const nonownerLayer = st().doc.layers.find(l => l.id === nonowner);
  expect(nonownerLayer?.name).toBe('nonowner rename');

  const parsed = JSON.parse(st().saveProjectJson()) as {
    layers: Array<{ id: string; mask?: string }>;
  };
  const savedOwner = parsed.layers.find(l => l.id === owner);
  const maskStr = savedOwner?.mask ?? '';
  const decoded = atob(maskStr);
  const storedBytes = [decoded.charCodeAt(9), decoded.charCodeAt(54)];
  expect(storedBytes).toEqual([0, 255]);
});

it('ignores stale gesture started before a mid-stroke page swap and preserves owner layer edits via setLayerProps, with owner mask bytes persisted correctly on save', () => {
  st().newDocument(8, 8);
  const pageA = st().doc.id;
  const pageB = st().addPage({ width: 8, height: 8, name: 'B' });

  st().selectPage(pageA);
  st().setTool('eraser');
  st().setMaskEditMode(true);
  st().setBrush({ size: 1, hardness: 1 });

  const owner = st().doc.activeLayerId;
  if (!owner) throw new Error('expected owner layer id');

  st().beginStroke({ x: 1, y: 1, pressure: 1, t: 0 });
  st().endStroke();

  let fired = false;
  const unsub = useStore.subscribe(() => {
    if (fired) return;
    fired = true;
    const captured = st().doc.layers.find(l => l.id === owner);
    if (!captured) throw new Error('expected owner layer');
    st().selectPage(pageB);
    st().selectPage(pageA);
    st().setLayerProps(owner, { ...captured, name: 'owner rename' });
  });

  try {
    st().beginStroke({ x: 6, y: 6, pressure: 1, t: 0 });
  } finally {
    unsub();
  }

  expect(st().endStroke()).toBe('ignored:staleGesture');

  const ownerLayer = st().doc.layers.find(l => l.id === owner);
  const ownerMask = ownerLayer?.mask as Uint8ClampedArray | undefined;
  const visAt = (idx: number) => (ownerMask ? ownerMask[idx] : 255);
  expect([visAt(9), visAt(54)]).toEqual([0, 255]);

  expect(ownerLayer?.name).toBe('owner rename');

  const parsed = JSON.parse(st().saveProjectJson()) as {
    layers: Array<{ id: string; mask?: string }>;
  };
  const savedOwner = parsed.layers.find(l => l.id === owner);
  const maskStr = savedOwner?.mask ?? '';
  const decoded = atob(maskStr);
  const storedBytes = [decoded.charCodeAt(9), decoded.charCodeAt(54)];
  expect(storedBytes).toEqual([0, 255]);
});

it('handles stale gesture after mid-stroke document load, leaving loaded doc unmodified and history-free', () => {
  st().newDocument(8, 8);
  const owner = st().doc.activeLayerId;
  st().setTool('eraser');
  st().setMaskEditMode(true);
  st().setBrush({ size: 1, hardness: 1 });
  const point = (x: number) => ({ x, y: x, pressure: 1, t: 0 });
  const read = (layers: { id: string; mask?: Uint8ClampedArray }[]) => {
    const a = layers.find(l => l.id === owner)?.mask;
    return [a?.[9] ?? 255, a?.[54] ?? 255];
  };

  st().beginStroke(point(1));
  st().endStroke();
  const before = read(st().doc.layers);

  let count = 0;
  let captured: number[] | undefined;
  const off = useStore.subscribe(() => {
    if (++count !== 1) return;
    const doc = st().doc;
    captured = read(doc.layers);
    st().loadDocument({ ...doc, name: 'captured document loaded' });
  });

  let end: unknown;
  try {
    st().beginStroke(point(6));
    end = st().endStroke();
  } finally {
    off();
  }

  const saved: { layers: { id: string; mask?: string }[] } = JSON.parse(st().saveProjectJson());
  const savedMask = saved.layers.find(l => l.id === owner)?.mask;
  const bytes = savedMask ? Uint8Array.from(atob(savedMask), c => c.charCodeAt(0)) : null;

  const actual = {
    before,
    captured,
    live: read(st().doc.layers),
    timeline: read(st().timeline.frames[0].layers),
    saved: [bytes?.[9] ?? 255, bytes?.[54] ?? 255],
    end,
    count,
    name: st().doc.name,
    canUndo: st().canUndo,
  };

  expect(actual).toEqual({
    before: [0, 255],
    captured: [0, 0],
    live: [0, 255],
    timeline: [0, 255],
    saved: [0, 255],
    end: 'ignored:staleGesture',
    count: 2,
    name: 'captured document loaded',
    canUndo: false,
  });
});

it('preserves pre-reload capture, stale gesture, reopened dimensions, and roundtrip mask integrity across resize and reshape', () => {
  type Doc = ReturnType<typeof st>['doc'];
  const point = (coordinate: number) => ({x: coordinate, y: coordinate, pressure: 1, t: 0});
  const maskOf = (layers: Doc['layers'], ownerId: string | null) =>
    layers.find((item) => item.id === ownerId)?.mask;
  const read = (mask: ReturnType<typeof maskOf>) => [mask?.length, mask?.[9], mask?.[54]];

  for (const [width, height] of [[10, 10], [4, 16]] as const) {
    st().newDocument(8, 8);
    const owner = st().doc.activeLayerId;
    st().setTool('eraser');
    st().setMaskEditMode(true);
    st().setBrush({size: 1, hardness: 1});
    st().beginStroke(point(1));
    st().endStroke();

    let captured: Doc | undefined;
    const unsubscribe = useStore.subscribe(() => {
      if (captured) return;
      captured = st().doc;
      st().resizeCanvasTo(width, height, 'top-left');
    });
    let end: unknown;
    try {
      st().beginStroke(point(6));
      end = st().endStroke();
    } finally {
      unsubscribe();
    }

    expect(read(maskOf(captured!.layers, owner))).toEqual([64, 0, 0]);
    expect(end).toBe('ignored:staleGesture');
    expect([st().doc.width, st().doc.height]).toEqual([width, height]);

    st().loadDocument(captured!);

    expect([st().doc.width, st().doc.height]).toEqual([8, 8]);
    expect(read(maskOf(st().doc.layers, owner))).toEqual([64, 0, 255]);
    expect(read(maskOf(st().timeline.frames[0].layers, owner))).toEqual([64, 0, 255]);

    st().loadBookJson(st().saveBookJson());

    expect([st().doc.width, st().doc.height]).toEqual([8, 8]);
    expect(read(maskOf(st().doc.layers, owner))).toEqual([64, 0, 255]);
  }
});

it('handles stale gesture across entry points and routes', () => {
  for (const entry of ['doc', 'project', 'props'] as const) {
    const cases = entry === 'props' ? ['frame'] : ['resize', 'reshape', 'frame', 'book', 'delete'];
    for (const route of cases) {
      st().newDocument(8, 8);
      const owner = st().doc.activeLayerId;
      if (!owner) throw new Error('missing owner');
      const layer = (doc?: ReturnType<typeof st>['doc']) => doc?.layers.find(l => l.id === owner);
      const read = (mask: Uint8ClampedArray | undefined) => mask && [mask.length, mask[9], mask[18], mask[54]];
      const p = (n: number) => ({ x: n, y: n, pressure: 1, t: 0 });
      const dab = (n: number) => { st().beginStroke(p(n)); st().endStroke(); };
      st().setTool('eraser'); st().setMaskEditMode(true); st().setBrush({ size: 1, hardness: 1 });
      dab(1);
      if (route === 'frame') { st().addAnimFrame(); dab(2); st().gotoAnimFrame(0); }
      let doc: ReturnType<typeof st>['doc'] | undefined;
      let project: ReturnType<typeof st>['project'] | undefined;
      const stop = useStore.subscribe(() => {
        if (doc) return;
        doc = st().doc; project = st().project;
        if (route === 'resize') st().resizeCanvasTo(10, 10, 'top-left');
        if (route === 'reshape') st().resizeCanvasTo(4, 16, 'top-left');
        if (route === 'frame') st().removeAnimFrame(0);
        if (route === 'book') st().newDocument(16, 16);
        if (route === 'delete') st().removeLayerMask(owner);
      });
      let end;
      try { st().beginStroke(p(6)); end = st().endStroke(); } finally { stop(); }
      expect(read(layer(doc)?.mask)).toEqual([64, 0, 255, 0]);
      expect(end).toBe('ignored:staleGesture');
      if (route === 'delete') st().newDocument(16, 16);
      if (entry === 'doc') useStore.setState({ doc: doc! });
      if (entry === 'project') useStore.setState({ project: project! });
      if (entry === 'props') {
        st().setLayerProps(owner, { name: 'live metadata', mask: layer(doc)?.mask });
        expect(layer(st().doc)?.name).toBe('live metadata');
      }
      const expected = route === 'delete' ? undefined : entry === 'props' ? [64, 0, 0, 255] : [64, 0, 255, 255];
      expect(read(layer(st().doc)?.mask)).toEqual(expected);
      const current = st().project.pages.find(p => p.id === st().project.activePageId);
      expect(read(layer(current)?.mask)).toEqual(expected);
      st().loadBookJson(st().saveBookJson());
      expect(read(layer(st().doc)?.mask)).toEqual(expected);
    }
  }
});

it('keeps a deleted mask absent after same-frame cloning and captured document replacement', () => {
  type Doc = ReturnType<typeof st>['doc'];
  const p = (n: number) => ({x:n,y:n,pressure:1,t:0});
  st().newDocument(8,8);
  const owner=st().doc.activeLayerId;
  if (!owner) throw new Error('missing active layer');
  const first=st().doc.id;
  const alternate=st().addPage({width:8,height:8,name:'Other'});
  st().selectPage(first);
  st().setTool('eraser');
  st().setMaskEditMode(true);
  st().setBrush({size:1,hardness:1});
  st().beginStroke(p(1));st().endStroke();
  let captured: Doc | undefined;
  const off=useStore.subscribe(()=>{
    if(captured)return;
    captured=st().doc;
    st().selectPage(alternate);
  });
  try {st().beginStroke(p(6));expect(st().endStroke()).toBe('ignored:staleGesture');}finally{off();}
  const mask=(doc?: Doc)=>doc?.layers.find(l=>l.id===owner)?.mask;
  expect(mask(captured)?.[54]).toBe(0);
  st().selectPage(first);
  const before=mask(st().doc);
  expect(before?.[9]).toBe(0);expect(before?.[54]).toBe(255);
  st().gotoAnimFrame(0);
  expect(mask(st().doc)).not.toBe(before);
  expect(mask(st().doc)).toEqual(before);
  st().removeLayerMask(owner);
  expect(mask(st().doc)).toBeUndefined();
  st().newDocument(16,16);
  useStore.setState({doc:captured!});
  expect(mask(st().doc)).toBeUndefined();
  st().loadBookJson(st().saveBookJson());
  expect(mask(st().doc)).toBeUndefined();
});
