import { describe, it, expect, vi } from 'vitest';
import { createRasterLayer } from '../../src/core/document';
import { HISTORY_CONFLICT, History } from '../../src/core/history';
import { createOwnedFrameEdits } from '../../src/state/owned-frame-edits';
import * as storeModule from '../../src/state/store';

const { useStore } = storeModule;
const st = useStore.getState;
type State = ReturnType<typeof st>;

const expectedStoreExports = [
  "StoreStrokeEngine", "accumulateCoverage", "applyLutToBuffer", "buildGifFrameInputs", "buildTextLayoutData",
  "buildTweenInsertion", "getActiveStroke", "getActiveStrokeForPreview", "lutFromCubeText", "lutToCubeText",
  "mirrorVectorData", "modulateTipAlpha", "outlineVectorData", "pointsAlongPath", "resolveDabColor",
  "resolveLutPreset", "rotateVectorData", "selectionCombineMode", "skewVectorData", "strokeToOutlinePath",
  "transformVectorData", "useStore",
];

const expectedStateKeys = [
  "softProof", "softProofPreview", "setSoftProofSettings", "setSoftProofFlags", "toggleSoftProof",
  "setSoftProofCustomIcc", "publishSoftProofPreview",
  "viewport", "tool", "brush", "brushPresets", "symmetry", "dynamics", "primary", "secondary", "liquifyMode",
  "swatches", "setTool", "setBrush", "importSutBrush", "applyBrushPreset",
  "specialRuler", "perspSnapOn", "setSpecialRulerSpec", "setSpecialRulerEnabled", "setPerspSnapOn",
  "setSymmetry", "setDynamics",
  "setPrimary", "setSecondary", "setLiquifyMode", "swapColors", "addSwatchAction", "removeSwatchAction",
  "moveSwatchAction", "selectSwatch", "generateHarmony", "activeLayerSwatches", "setViewport", "resetViewport",
  "quickMaskMode", "quickMaskBuffer", "toggleQuickMaskMode",
  "selectionOptions", "showSelectionOverlay", "lastSelection", "setSelectionOptions",
  "toggleSelectionOverlay", "reselect", "nudgeSelection", "smoothSelectionBy",
  "borderSelectionBy", "selectSimilar", "expandColorSelection", "selectFromLayerAlpha",
  "saveSelection", "loadSelection", "deleteSavedSelection", "insertSelectionLayer",
  "createMaskFromSelection", "strokeSelection",
  "setSelection", "selectRect", "selectEllipse", "magicWandSelectAt", "selectAllArea", "invertSelectionArea",
  "clearSelection", "growSelectionBy", "shrinkSelectionBy", "featherSelectionBy", "fillSelectionWithPrimary",
  "copySelection", "copyMergedSelection", "cutSelection", "pasteSelection",
  "duplicateSelectionToLayer", "cutSelectionToLayer", "deleteSelectionPixels",
  "timeline", "onionSkinEnabled", "playbackMode", "captureCurrentFrame", "addAnimFrame", "gotoAnimFrame",
  "insertTweenFrames", "exportGif", "setPlaybackMode", "setOnionSkin", "maskEditMode", "addAdjustmentLayer",
  "selectLayer", "moveLayer", "flipActiveLayer", "rotateActiveLayer", "alignActiveLayer", "setMaskEditMode",
  "addGroup", "moveLayerToGroupAction", "removeLayerFromGroupAction", "mergeDown", "addLayerMask",
  "createTextLayerAt", "placeTextAt", "updateActiveTextLayer", "setActiveTextLayout", "addShapeLayer",
  "addVectorLayer", "updateActiveShapeLayer", "updateActiveVectorLayer", "outlineActiveVectorLayer",
  "transformActiveVectorLayer", "vectorPointsAlong", "currentLut", "applyLayerEffect", "setLutPreset",
  "importCubeLut", "applyLut", "exportCubeLut", "applyFilter", "fillTolerance", "cloneSourceX", "cloneSourceY",
  "pickColorAt", "setFillTolerance", "setCloneSource", "applyCloneStamp", "moveActiveLayer", "applyGradient",
  "addPenPoint", "closePenPath", "commitPenPath", "cancelPenPath", "applyPerspective", "applyMeshWarp",
  "fillWithGradient", "fillWithNoise", "fillWithCellular", "applyKaleidoscope", "doc", "newDocument",
  "saveProjectJson", "exportSvg", "cropToSelection", "resizeCanvasTo", "project", "saveBookJson", "addPage",
  "selectPage", "movePage", "canUndo", "canRedo", "historyNotice", "undo", "redo", "commitEdit", "bump",
  "pageSession", "rev", "previewRev", "selectionRev", "structureRev", "isStroking", "penPath", "loadRepairs",
  "loadDocument", "loadDocumentAsync", "loadProjectJson", "loadBookJson", "loadBookJsonAsync", "removePage",
  "removeAnimFrame", "beginStroke", "extendStroke", "endStroke", "paintActiveLayerMaskDab", "liquifyDab",
  "floodFillAt", "effectBrushDab", "commitStoryBook", "addLayer", "removeLayer", "setLayerProps", "removeLayerMask",
];

function reset(label = 'owned frame edits') {
  st().newDocument(8, 8, label);
}

function activeLayer(): State['doc']['layers'][number] {
  const { doc } = st();
  const layer = doc.layers.find((item) => item.id === doc.activeLayerId);
  if (!layer) throw new Error('Expected an active layer in the test document');
  return layer;
}

function replaceLayers(layers: State['doc']['layers']) {
  useStore.setState({ doc: { ...st().doc, layers } });
}

const revisionKeys = ['rev', 'previewRev', 'selectionRev', 'structureRev'] as const;
function observe(run: () => void | string) {
  const before = st();
  const events: number[][] = [];
  const stop = useStore.subscribe((next, current) => {
    events.push(revisionKeys.map((key) => next[key] - current[key]));
  });
  try {
    const returned = run() ?? null;
    return { returned, events, sameState: st() === before, undo: st().canUndo, redo: st().canRedo };
  } finally {
    stop();
  }
}

function countClampedSlices(run: () => void) {
  const proto = Uint8ClampedArray.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'slice');
  const slice = proto.slice;
  let count = 0;
  Object.defineProperty(proto, 'slice', {
    configurable: true,
    writable: true,
    value(this: Uint8ClampedArray, ...args: Parameters<Uint8ClampedArray['slice']>) {
      count += 1;
      return slice.apply(this, args);
    },
  });
  try {
    run();
    return count;
  } finally {
    if (descriptor) Object.defineProperty(proto, 'slice', descriptor);
    else Reflect.deleteProperty(proto, 'slice');
  }
}

describe('owned frame edits extraction', () => {
  it('OFE-01: store export surface and state key order are stable', () => {
    reset();
    expect(Object.keys(st())).toEqual(expectedStateKeys);
    expect(Object.keys(storeModule).filter(k => k !== '__esModule').sort()).toEqual(expectedStoreExports);
  });

  it('OFE-02: add/remove layer undo/redo preserve ordering and active fallback', () => {
    reset();
    const initial = st().doc.layers.map(l => l.id);
    st().selectLayer(initial[0]);
    let addedId: string | null = null;
    const add = observe(() => {
      st().addLayer();
      addedId = activeLayer().id;
    });
    expect(add.events).toEqual([[1, 0, 0, 1]]);
    const idsAfterAdd = st().doc.layers.map(l => l.id);
    expect(idsAfterAdd[0]).toBe(initial[0]);
    expect(idsAfterAdd[1]).toBe(addedId);
    expect(idsAfterAdd[2]).toBe(initial[1]);

    const remove = observe(() => {
      st().removeLayer(addedId!);
    });
    expect(remove.events).toEqual([[1, 0, 0, 1]]);
    expect(st().doc.layers.map(l => l.id)).toEqual([initial[0], initial[1]]);
    expect(activeLayer().id).toBe(initial[1]);

    const undo = observe(() => {
      st().undo();
    });
    expect(undo.events).toEqual([[1, 0, 0, 1]]);
    expect(undo.undo).toBe(true);
    expect(st().doc.layers.map(l => l.id)).toEqual([initial[0], addedId, initial[1]]);
    expect(activeLayer().id).toBe(addedId);

    const redo = observe(() => {
      st().redo();
    });
    expect(redo.events).toEqual([[1, 0, 0, 1]]);
    expect(redo.redo).toBe(false);
    expect(st().doc.layers.map(l => l.id)).toEqual([initial[0], initial[1]]);
    expect(activeLayer().id).toBe(initial[1]);
    expect(st().historyNotice).toBeNull();
  });

  it('OFE-03: owned-frame layer add is scoped to its frame across undo/redo/gotoAnimFrame', () => {
    reset();
    st().addAnimFrame();
    st().gotoAnimFrame(0);
    const ownerFrame = st().timeline.frames[0].id;
    st().addLayer();
    const added = activeLayer();
    expect(added.id).not.toBeNull();

    const undo = observe(() => {
      st().undo();
    });
    expect(undo.undo).toBe(false);
    expect(undo.events).toEqual([[1, 0, 0, 1]]);

    st().gotoAnimFrame(1);
    const capturedDoc = st().doc;
    const capturedLayers = st().doc.layers;
    const capturedActiveId = activeLayer().id;
    const capturedTimeline = st().timeline;

    const redo = observe(() => {
      st().redo();
    });
    expect(redo.redo).toBe(false);
    expect(redo.events).toEqual([[1, 0, 0, 0]]);

    expect(st().timeline.frames[0].id).toBe(ownerFrame);
    expect(st().timeline.frames[0]).not.toBe(capturedTimeline.frames[0]);
    expect(st().timeline.frames[0].layers.some(l => l.id === added.id)).toBe(true);
    expect(st().doc.layers.some(l => l.id === added.id)).toBe(false);
    expect(st().timeline.frames[1]).toBe(capturedTimeline.frames[1]);
    expect(st().historyNotice).toEqual({ pageId: capturedDoc.id, frameId: ownerFrame });
    expect(st().timeline.frames[1].id).toBe(capturedTimeline.frames[1].id);
    expect(st().doc).toBe(capturedDoc);
    expect(st().doc.layers).toBe(capturedLayers);
    expect(activeLayer().id).toBe(capturedActiveId);
  });

  it('OFE-04: corrupted history for owned-frame edits is a safe no-op', () => {
    const editKinds: Array<'addUndo' | 'removeRedo' | 'renameUndo'> = [
      'addUndo',
      'removeRedo',
      'renameUndo',
    ];
    const corruptions: Array<'missing' | 'duplicate'> = ['missing', 'duplicate'];

    for (const kind of editKinds) {
      for (const corruption of corruptions) {
        reset();
        st().addLayer();
        const added = activeLayer();
        if (kind === 'removeRedo') {
          st().removeLayer(added.id!);
          st().undo();
        } else if (kind === 'renameUndo') {
          st().setLayerProps(added.id!, { name: 'renamed' });
        }

        if (corruption === 'missing') {
          replaceLayers(st().doc.layers.filter(x => x.id !== added.id));
        } else {
          replaceLayers([...st().doc.layers, { ...added }]);
        }

        const isUndo = kind === 'addUndo' || kind === 'renameUndo';
        const result = observe(() => {
          if (isUndo) st().undo();
          else st().redo();
        });
        expect(result.events).toEqual([]);
        expect(result.sameState).toBe(true);
        expect(result.returned).toBeNull();
        if (isUndo) expect(result.undo).toBe(true);
        else expect(result.redo).toBe(true);
      }
    }

    reset();
    st().addLayer();
    const first = st().timeline.frames[0];
    useStore.setState({ timeline: { ...st().timeline, frames: [first, { ...first }] } });
    const dup = observe(() => {
      st().undo();
    });
    expect(dup.events).toEqual([]);
    expect(dup.sameState).toBe(true);
    expect(dup.returned).toBeNull();
  });
});

describe('OFE-05 redo collision guards after external layer mutation', () => {
  it('OFE-05 declines redo when the restored slot now holds a divergent layer, but replays when it still matches', () => {
    reset();
    type Layer = State['doc']['layers'][number];
    for (const mode of ['same', 'different'] as const) {
      reset();
      st().addLayer();
      const candidate = activeLayer();
      const position = st().doc.layers.findIndex((l) => l.id === candidate.id);
      st().undo();
      const layers: Layer[] = st().doc.layers.slice();
      layers.splice(position, 0, mode === 'same' ? candidate : { ...candidate, opacity: 0.4 });
      replaceLayers(layers);
      const existing = st().doc.layers;
      const got = observe(() => st().redo());
      expect(st().doc.layers).toBe(existing);
      expect(got.events).toEqual(mode === 'same' ? [[1, 0, 0, 0]] : []);
      expect(got.redo).toBe(mode === 'different');
    }
  });

  it('OFE-05 declines redo when the collided slot leaves only the removed layer itself', () => {
    reset();
    st().addLayer();
    const removedId = activeLayer().id;
    st().removeLayer(removedId);
    st().undo();
    replaceLayers(st().doc.layers.filter((l) => l.id === removedId));
    const sole = observe(() => st().redo());
    expect(sole.sameState).toBe(true);
    expect(sole.redo).toBe(true);
    expect(sole.events).toEqual([]);
  });

  it('replays removal of a blank layer after a visibility change and restores the new visibility', () => {
    reset();
    st().addLayer();
    const removedId = activeLayer().id;
    st().removeLayer(removedId);
    st().undo();
    expect(activeLayer()).toMatchObject({ id: removedId, visible: true });

    st().setLayerProps(removedId, { visible: false });
    expect(st().canRedo).toBe(true);
    st().redo();
    expect(st().doc.layers.some(layer => layer.id === removedId)).toBe(false);

    st().undo();
    expect(activeLayer()).toMatchObject({ id: removedId, visible: false });
  });

  it('rejects removal redo after the restored blank layer gains paint', () => {
    reset();
    st().addLayer();
    const removedId = activeLayer().id;
    const push = vi.spyOn(History.prototype, 'push');
    try {
      st().removeLayer(removedId);
      const redo = vi.spyOn(push.mock.calls[0][0], 'redo');
      expect(st().doc.layers.some(layer => layer.id === removedId)).toBe(false);
      st().undo();
      const restored = activeLayer();
      expect(restored.id).toBe(removedId);
      expect(restored.pixels!.every(byte => byte === 0)).toBe(true);

      // Paint directly into the restored buffer so the removal stays in the redo stack.
      const paint = [255, 40, 20, 255];
      restored.pixels!.set(paint, restored.pixels!.length - paint.length);
      expect(observe(() => st().redo())).toMatchObject({ sameState: true, redo: true, events: [] });
      expect(redo).toHaveReturnedWith(HISTORY_CONFLICT);
      expect(activeLayer()).toBe(restored);
      expect(Array.from(restored.pixels!.slice(-paint.length))).toEqual(paint);
    } finally {
      push.mockRestore();
    }
  });
});

describe('OFE-06 same-dimensions different-space redo across animation frames', () => {
  it('OFE-06 declines a layer-add redo when the target frame was resized back to the source dimensions through a different path', () => {
    reset();
    st().addAnimFrame();
    st().gotoAnimFrame(0);
    st().addLayer();
    st().undo();
    st().gotoAnimFrame(1);
    st().resizeCanvasTo(10, 10, 'top-left');
    st().resizeCanvasTo(8, 8, 'top-left');
    expect(st().canRedo).toBe(true);
    const changed = observe(() => st().redo());
    expect(changed.returned).toBe('declined:sourceDims');
    expect(changed.sameState).toBe(true);
    expect(changed.events).toEqual([]);
  });

  it('OFE-06 replays a rename redo onto frame 0 even after an unrelated resize round trip on frame 1', () => {
    reset();
    st().addAnimFrame();
    st().gotoAnimFrame(0);
    const id = activeLayer().id;
    st().setLayerProps(id, { name: 'renamed in frame 0' });
    st().undo();
    st().gotoAnimFrame(1);
    st().resizeCanvasTo(10, 10, 'top-left');
    st().resizeCanvasTo(8, 8, 'top-left');
    expect(st().canRedo).toBe(true);
    const changed = observe(() => st().redo());
    expect(changed.returned).toBe(null);
    const frame0Layer = st().timeline.frames[0].layers.find((l) => l.id === id);
    expect(frame0Layer).toBeDefined();
    expect(frame0Layer?.name).toBe('renamed in frame 0');
  });
});

describe('OFE-07 reentrant subscriber commands undo in owner order', () => {
  it('OFE-07 a rename issued from inside the addLayer publish undoes before the add and strips the nested layer', () => {
    reset();
    const initialIds = st().doc.layers.map((l) => l.id);
    const reentry: Array<{
      delta: number;
      layerIds: string[];
      activeLayerId: string | null;
      name: string;
      notice: State['historyNotice'];
    }> = [];
    let child: string | undefined;
    const unsubscribe = useStore.subscribe((after, before) => {
      const id = after.doc.activeLayerId;
      if (id === null) throw new Error('Expected an active layer in every notification');
      reentry.push({
        delta: after.rev - before.rev,
        layerIds: after.doc.layers.map((l) => l.id),
        activeLayerId: id,
        name: after.doc.layers.find((l) => l.id === id)!.name,
        notice: after.historyNotice,
      });
      if (reentry.length === 1) {
        child = id;
        after.setLayerProps(id, { name: 'nested' });
      }
    });
    try {
      st().addLayer();
    } finally {
      unsubscribe();
    }
    if (child === undefined) throw new Error('Expected the nested layer to have been captured');
    const newId = child;
    const renamedName = activeLayer().name;
    expect(renamedName).toBe('nested');
    expect(reentry).toEqual([
      { delta: 1, layerIds: [...initialIds, newId], activeLayerId: newId, name: 'レイヤー 2', notice: null },
      { delta: 1, layerIds: [...initialIds, newId], activeLayerId: newId, name: 'nested', notice: null },
    ]);
    st().undo();
    const revertedName = activeLayer().name;
    expect(revertedName).not.toBe(renamedName);
    expect(revertedName).toBe('レイヤー 2');
    expect(st().doc.layers.map((l) => l.id)).toEqual([...initialIds, newId]);
    st().undo();
    expect(st().doc.layers.map((l) => l.id)).toEqual(initialIds);
    expect(st().doc.layers.some((l) => l.id === newId)).toBe(false);
  });

  it('OFE-07 switching frames from inside the addLayer publish leaves both frames independently undoable from the origin', () => {
    reset();
    st().addAnimFrame();
    st().gotoAnimFrame(0);
    const frame1KnownIds = st().doc.layers.map((l) => l.id);
    st().addLayer();
    const firstAddedId = activeLayer().id;
    const switchEvents: Array<{
      delta: number;
      focus: number;
      layerIds: string[];
      activeLayerId: string | null;
      notice: State['historyNotice'];
      undo: boolean;
    }> = [];
    let secondAddedId: string | undefined;
    const switchUnsubscribe = useStore.subscribe((after, before) => {
      const id = after.doc.activeLayerId;
      if (id === null) throw new Error('Expected an active layer in every notification');
      switchEvents.push({
        delta: after.rev - before.rev,
        focus: after.timeline.currentIndex,
        layerIds: after.doc.layers.map((l) => l.id),
        activeLayerId: id,
        notice: after.historyNotice,
        undo: after.canUndo,
      });
      if (switchEvents.length === 1) {
        secondAddedId = id;
        after.gotoAnimFrame(1);
      }
    });
    try {
      st().addLayer();
    } finally {
      switchUnsubscribe();
    }
    if (secondAddedId === undefined) throw new Error('Expected the second added layer to have been captured');
    expect(st().timeline.currentIndex).toBe(1);
    expect(st().canUndo).toBe(false);
    expect(switchEvents).toEqual([
      {
        delta: 1,
        focus: 0,
        layerIds: [...frame1KnownIds, firstAddedId, secondAddedId],
        activeLayerId: secondAddedId,
        notice: null,
        undo: true,
      },
      {
        delta: 1,
        focus: 1,
        layerIds: frame1KnownIds,
        activeLayerId: frame1KnownIds[frame1KnownIds.length - 1],
        notice: null,
        undo: false,
      },
    ]);
    st().gotoAnimFrame(0);
    expect(st().doc.layers.map((l) => l.id)).toEqual([...frame1KnownIds, firstAddedId, secondAddedId]);
    st().undo();
    expect(st().doc.layers.map((l) => l.id)).toEqual([...frame1KnownIds, firstAddedId]);
    st().undo();
    expect(st().doc.layers.map((l) => l.id)).toEqual(frame1KnownIds);
    expect([firstAddedId, secondAddedId].every((id) => !st().doc.layers.some((l) => l.id === id))).toBe(true);
  });
});

describe('OFE-08 publication survives a throwing subscriber', () => {
  it('OFE-08 a subscriber throw on the initial addLayer publication propagates the exact error while keeping the layer, history, and undoability', () => {
    reset();
    const initialIds = st().doc.layers.map((l) => l.id);
    const thrown = new Error('add observer');
    let notifications = 0;
    const errorUnsubscribe = useStore.subscribe(() => {
      notifications += 1;
      throw thrown;
    });
    let caught: unknown;
    try {
      try {
        st().addLayer();
      } catch (e) {
        caught = e;
      }
    } finally {
      errorUnsubscribe();
    }
    expect(caught).toBe(thrown);
    expect(notifications).toBe(1);
    const newId = activeLayer().id;
    expect(st().doc.layers.map((l) => l.id)).toEqual([...initialIds, newId]);
    expect(st().canUndo).toBe(true);
    st().undo();
    expect(st().doc.layers.map((l) => l.id)).toEqual(initialIds);
    expect(st().canRedo).toBe(true);
    st().redo();
    expect(st().doc.layers.map((l) => l.id)).toEqual([...initialIds, newId]);
  });

  it('OFE-08 an undo subscriber throw propagates the exact error object while keeping the undo publication, and redo still works afterward', () => {
    reset();
    st().addLayer();
    const thrown = new Error('undo observer');
    const errorUnsubscribe = useStore.subscribe(() => {
      throw thrown;
    });
    let caught: unknown;
    try {
      st().undo();
    } catch (e) {
      caught = e;
    } finally {
      errorUnsubscribe();
    }
    expect(caught).toBe(thrown);
    expect(st().canRedo).toBe(true);
    expect(st().canUndo).toBe(false);
    st().redo();
    expect(st().canUndo).toBe(true);
  });
});

describe('OFE-09 copy counts for add, remove, commitEdit and flood fill', () => {
  it('OFE-09 addLayer and removeLayer preserve blank pixels through undo/redo without slicing them', () => {
    reset();
    const countAdd = countClampedSlices(() => st().addLayer());
    const addedId = activeLayer().id;
    const countUndoAdd = countClampedSlices(() => st().undo());
    const countRedoAdd = countClampedSlices(() => st().redo());
    const countRemove = countClampedSlices(() => st().removeLayer(addedId));
    const countUndoRemove = countClampedSlices(() => st().undo());
    const countRedoRemove = countClampedSlices(() => st().redo());
    expect([countAdd, countUndoAdd, countRedoAdd, countRemove, countUndoRemove, countRedoRemove])
      .toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('stores a compact 4K blank insert through undo and restores independent pixels on each redo', () => {
    const width = 3840;
    const height = 2160;
    st().newDocument(width, height, 'Blank 4K layer');
    try {
      expect(countClampedSlices(() => st().addLayer())).toBe(0);
      const added = activeLayer();
      const original = added.pixels!;
      expect(original.byteLength).toBe(width * height * 4);
      expect(countClampedSlices(() => st().undo())).toBe(0);
      expect(st().doc.layers.some(layer => layer.id === added.id)).toBe(false);
      original[0] = 255;
      original[original.length - 1] = 75;

      expect(countClampedSlices(() => st().redo())).toBe(0);
      const restored = activeLayer();
      expect(restored.id).toBe(added.id);
      expect(restored).not.toBe(added);
      expect(restored.pixels!.buffer).not.toBe(original.buffer);
      expect(restored.pixels!.byteLength).toBe(original.byteLength);
      expect(restored.pixels!.every(byte => byte === 0)).toBe(true);

      restored.pixels![restored.pixels!.length - 1] = 23;
      expect(countClampedSlices(() => st().undo())).toBe(1);
      restored.pixels!.fill(0);
      st().redo();
      expect(activeLayer().pixels!.buffer).not.toBe(restored.pixels!.buffer);
      expect(activeLayer().pixels![original.length - 1]).toBe(23);
    } finally {
      reset();
    }
  });

  it('declines a blank insert redo collision when the pixels differ in length or content', () => {
    reset();
    st().addLayer();
    const added = activeLayer();
    st().undo();
    const withoutAdded = st().doc.layers;
    for (const pixels of [undefined, new Uint8ClampedArray(0), added.pixels!.slice()]) {
      if (pixels?.length) pixels[pixels.length - 1] = 1;
      replaceLayers([...withoutAdded, { ...added, pixels }]);
      expect(observe(() => st().redo())).toMatchObject({ sameState: true, redo: true, events: [] });
    }
    replaceLayers([...withoutAdded, added]);
    expect(observe(() => st().redo())).toMatchObject({ redo: false, events: [[1, 0, 0, 0]] });
  });

  it.each([0, 67])('keeps a shared raster independent when its original first byte is %i', (firstByte) => {
    reset();
    let state = st();
    const { doc, timeline } = state;
    const history = Object.assign(new History(), { maskOwners: {}, space: {} });
    const owner = { pageId: doc.id, frameId: timeline.frames[0].id, pageHistory: history, width: doc.width, height: doc.height };
    const get = () => state;
    const { insertLayer } = createOwnedFrameEdits(get, () => history, () => owner, (_set, patch, stage) => {
      stage?.commit?.();
      state = { ...state, ...patch };
    }, new WeakMap());
    const source = createRasterLayer(doc.width, doc.height, 'Shared');
    source.pixels![0] = firstByte;
    insertLayer(get, () => {}, source.name, source, owner);
    const inserted = state.doc.layers.find(layer => layer.id === source.id)!;
    expect(inserted).not.toBe(source);
    expect(inserted.pixels!.buffer).not.toBe(source.pixels!.buffer);
    source.pixels![0] = 199;
    expect(inserted.pixels![0]).toBe(firstByte);
    history.undo();
    inserted.pixels![0] = 38;
    history.redo();
    expect(state.doc.layers.find(layer => layer.id === source.id)?.pixels?.[0]).toBe(firstByte);
  });

  it('OFE-09 commitEdit clones both the previous-pixels input and the committed buffer, so later external mutation cannot change undo/redo bytes', () => {
    reset();
    const layer = activeLayer();
    const pixels = layer.pixels;
    if (!pixels) throw new Error("Expected a raster layer");
    const previousPixels = pixels.slice();
    const originalFirstByte = previousPixels[0];
    pixels[0] = 99;
    const countRecord = countClampedSlices(() => st().commitEdit('raw external', layer.id, previousPixels));
    previousPixels[0] = 255;
    pixels[0] = 7;
    expect(countRecord).toBe(2);
    const countUndoRecord = countClampedSlices(() => st().undo());
    expect(countUndoRecord).toBe(1);
    expect(activeLayer().pixels?.[0]).toBe(originalFirstByte);
    const countRedoRecord = countClampedSlices(() => st().redo());
    expect(countRedoRecord).toBe(1);
    expect(activeLayer().pixels?.[0]).toBe(99);
  });

  it('OFE-09 a single floodFillAt call performs exactly four pixel-buffer copies and leaves the fill undoable', () => {
    reset();
    const floodCopies = countClampedSlices(() => st().floodFillAt(0, 0));
    expect(floodCopies).toBe(4);
    expect(st().canUndo).toBe(true);
  });
});
