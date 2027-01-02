import { describe, expect, it } from 'vitest';
import * as storeModule from '../../src/state/store';
import { useStore } from '../../src/state/store';

type AppStateSnapshot = ReturnType<typeof useStore.getState>;
type Delta = [number, number, number, number];
type NotificationEvent = { delta: Delta; stroking: boolean; canUndo: boolean };
type MaskPair = [number, number];

const st = () => useStore.getState();
const point = (x: number, y: number) => ({ x, y, pressure: 1, t: 0 });

const EXPECTED_EXPORTS = [
  'StoreStrokeEngine', 'accumulateCoverage', 'applyLutToBuffer', 'buildGifFrameInputs', 'buildTextLayoutData',
  'buildTweenInsertion', 'getActiveStroke', 'getActiveStrokeForPreview', 'lutFromCubeText', 'lutToCubeText',
  'mirrorVectorData', 'modulateTipAlpha', 'outlineVectorData', 'pointsAlongPath', 'resolveDabColor',
  'resolveLutPreset', 'rotateVectorData', 'selectionCombineMode', 'skewVectorData', 'strokeToOutlinePath',
  'transformVectorData', 'useStore',
];

const EXPECTED_STATE_KEYS = [
  'softProof', 'softProofPreview', 'setSoftProofSettings', 'setSoftProofFlags', 'toggleSoftProof',
  'setSoftProofCustomIcc', 'publishSoftProofPreview',
  'viewport', 'tool', 'brush', 'brushPresets', 'symmetry', 'dynamics', 'primary', 'secondary', 'liquifyMode',
  'swatches', 'setTool', 'setBrush', 'importSutBrush', 'applyBrushPreset',
  'specialRuler', 'perspSnapOn', 'setSpecialRulerSpec', 'setSpecialRulerEnabled', 'setPerspSnapOn',
  'setSymmetry', 'setDynamics',
  'setPrimary', 'setSecondary', 'setLiquifyMode', 'swapColors', 'addSwatchAction', 'removeSwatchAction',
  'moveSwatchAction', 'selectSwatch', 'generateHarmony', 'activeLayerSwatches', 'setViewport', 'resetViewport',
  'quickMaskMode', 'quickMaskBuffer', 'toggleQuickMaskMode',
  'selectionOptions', 'showSelectionOverlay', 'lastSelection', 'setSelectionOptions',
  'toggleSelectionOverlay', 'reselect', 'nudgeSelection', 'smoothSelectionBy',
  'borderSelectionBy', 'selectSimilar', 'expandColorSelection', 'selectFromLayerAlpha',
  'saveSelection', 'loadSelection', 'deleteSavedSelection', 'insertSelectionLayer',
  'createMaskFromSelection', 'strokeSelection',
  'setSelection', 'selectRect', 'selectEllipse', 'magicWandSelectAt', 'selectAllArea', 'invertSelectionArea',
  'clearSelection', 'growSelectionBy', 'shrinkSelectionBy', 'featherSelectionBy', 'fillSelectionWithPrimary',
  'copySelection', 'copyMergedSelection', 'cutSelection', 'pasteSelection',
  'duplicateSelectionToLayer', 'cutSelectionToLayer', 'deleteSelectionPixels',
  'timeline', 'onionSkinEnabled', 'playbackMode', 'captureCurrentFrame', 'addAnimFrame', 'gotoAnimFrame',
  'insertTweenFrames', 'exportGif', 'setPlaybackMode', 'setOnionSkin', 'maskEditMode', 'addAdjustmentLayer',
  'selectLayer', 'moveLayer', 'flipActiveLayer', 'rotateActiveLayer', 'alignActiveLayer', 'setMaskEditMode',
  'addGroup', 'moveLayerToGroupAction', 'removeLayerFromGroupAction', 'mergeDown', 'addLayerMask',
  'createTextLayerAt', 'placeTextAt', 'updateActiveTextLayer', 'setActiveTextLayout', 'addShapeLayer',
  'addVectorLayer', 'updateActiveShapeLayer', 'updateActiveVectorLayer', 'outlineActiveVectorLayer',
  'transformActiveVectorLayer', 'vectorPointsAlong', 'currentLut', 'applyLayerEffect', 'setLutPreset',
  'importCubeLut', 'applyLut', 'exportCubeLut', 'applyFilter', 'fillTolerance', 'cloneSourceX', 'cloneSourceY',
  'pickColorAt', 'setFillTolerance', 'setCloneSource', 'applyCloneStamp', 'moveActiveLayer', 'applyGradient',
  'addPenPoint', 'closePenPath', 'commitPenPath', 'cancelPenPath', 'applyPerspective', 'applyMeshWarp',
  'fillWithGradient', 'fillWithNoise', 'fillWithCellular', 'applyKaleidoscope', 'doc', 'newDocument',
  'saveProjectJson', 'exportSvg', 'cropToSelection', 'resizeCanvasTo', 'project', 'saveBookJson', 'addPage',
  'selectPage', 'movePage', 'canUndo', 'canRedo', 'historyNotice', 'undo', 'redo', 'commitEdit', 'bump',
  'pageSession', 'rev', 'previewRev', 'selectionRev', 'structureRev', 'isStroking', 'penPath', 'loadRepairs',
  'loadDocument', 'loadDocumentAsync', 'loadProjectJson', 'loadBookJson', 'loadBookJsonAsync', 'removePage',
  'removeAnimFrame', 'beginStroke', 'extendStroke', 'endStroke', 'paintActiveLayerMaskDab', 'liquifyDab',
  'floodFillAt', 'effectBrushDab', 'commitStoryBook', 'addLayer', 'removeLayer', 'setLayerProps', 'removeLayerMask',
];

function resetMaskEraser(): void {
  st().newDocument(8, 8);
  st().setTool('eraser');
  st().setBrush({ size: 1, hardness: 1, pressureSize: false, pressureOpacity: false });
  st().setMaskEditMode(true);
}

const counters = (s: AppStateSnapshot): Delta => [s.rev, s.previewRev, s.selectionRev, s.structureRev];

function createRecorder() {
  let last = counters(st());
  const events: NotificationEvent[] = [];
  const listener = (state: AppStateSnapshot) => {
    const current = counters(state);
    events.push({
      delta: current.map((value, index) => value - last[index]) as Delta,
      stroking: state.isStroking,
      canUndo: state.canUndo,
    });
    last = current;
  };
  return { events, listener };
}

function activeMask(): Uint8ClampedArray | undefined {
  const doc = st().doc;
  return doc.layers.find((layer) => layer.id === doc.activeLayerId)?.mask as Uint8ClampedArray | undefined;
}

function readMaskPair(): MaskPair {
  const mask = activeMask();
  const width = st().doc.width;
  return [mask?.[1 * width + 1] ?? 255, mask?.[6 * width + 6] ?? 255];
}

function decodePair(encoded: string | undefined): MaskPair {
  if (encoded === undefined) return [255, 255];
  const decoded = atob(encoded);
  return [decoded.charCodeAt(9), decoded.charCodeAt(54)];
}

function projectMaskPair(layerId: string): MaskPair {
  const project: { doc?: { layers: Array<{ id: string; mask?: string }> }; layers?: Array<{ id: string; mask?: string }> } =
    JSON.parse(st().saveProjectJson());
  const projectDoc = (project.doc ?? project) as { layers: Array<{ id: string; mask?: string }> };
  const layer = projectDoc.layers.find((l) => l.id === layerId);
  if (!layer) throw new Error('expected project layer');
  return decodePair(layer.mask);
}

function bookMaskPair(layerId: string): MaskPair {
  const book: { pages: Array<{ id: string; layers: Array<{ id: string; mask?: string }> }> } =
    JSON.parse(st().saveBookJson());
  const page = book.pages.find((p) => p.id === st().doc.id);
  if (!page) throw new Error('expected book page');
  const layer = page.layers.find((l) => l.id === layerId);
  if (!layer) throw new Error('expected book layer');
  return decodePair(layer.mask);
}

function runNestedThrowScenario() {
  resetMaskEraser();
  const recorder = createRecorder();
  const fault = new Error('MD nested subscriber fault');
  let nestedCalls = 0;

  const unsubscribeLog = useStore.subscribe(recorder.listener);
  let caught: unknown;
  const batch: MaskPair[] = [];
  try {
    const unsubscribeNested = useStore.subscribe(() => {
      if (++nestedCalls === 1) {
        st().extendStroke(point(6, 6));
        throw fault;
      }
    });
    try {
      st().beginStroke(point(1, 1));
    } catch (error) {
      caught = error;
    } finally {
      unsubscribeNested();
    }

    st().endStroke();
    batch.push(readMaskPair());
    st().undo();
    batch.push(readMaskPair());
    st().undo();
    batch.push(readMaskPair());
    st().redo();
    batch.push(readMaskPair());
    st().redo();
    batch.push(readMaskPair());
  } finally {
    unsubscribeLog();
  }
  return { fault, caught, events: recorder.events, batch };
}

type AsyncLoad = (source: Promise<unknown>) => Promise<unknown>;

describe('mask dab extraction acceptance (R3)', () => {
  it('MD-1 store exports and state key order are unchanged', () => {
    expect(Object.keys(storeModule).sort()).toEqual([...EXPECTED_EXPORTS].sort());
    expect(Object.keys(storeModule)).toHaveLength(22);
    expect(Object.keys(useStore.getState())).toEqual(EXPECTED_STATE_KEYS);
  });

  it('MD-2 pre-publish failure is silent and keeps state; retry publishes the measured sequence', () => {
    resetMaskEraser();
    const before = useStore.getState();
    let injectedNotifications = 0;
    const unsubscribeProbe = useStore.subscribe(() => { injectedNotifications++; });
    const project = useStore.getState().project as unknown as { activePageId: unknown };
    const originalPageId = project.activePageId;
    try {
      project.activePageId = 'md-2-missing-page';
      expect(() => st().beginStroke(point(1, 1))).toThrow();
    } finally {
      project.activePageId = originalPageId;
      unsubscribeProbe();
    }
    expect(injectedNotifications).toBe(0);
    expect(useStore.getState()).toBe(before);
    expect(st().canUndo).toBe(false);
    expect(st().isStroking).toBe(false);

    const recorder = createRecorder();
    const unsubscribe = useStore.subscribe(recorder.listener);
    try {
      st().beginStroke(point(1, 1));
      expect(recorder.events).toEqual([
        { delta: [1, 1, 0, 1], stroking: true, canUndo: false },
      ]);
      st().endStroke();
      expect(recorder.events).toEqual([
        { delta: [1, 1, 0, 1], stroking: true, canUndo: false },
        { delta: [0, 0, 0, 0], stroking: false, canUndo: true },
      ]);
      st().undo();
      expect(recorder.events).toEqual([
        { delta: [1, 1, 0, 1], stroking: true, canUndo: false },
        { delta: [0, 0, 0, 0], stroking: false, canUndo: true },
        { delta: [1, 0, 0, 1], stroking: false, canUndo: false },
      ]);
    } finally {
      unsubscribe();
    }
  });

  it('MD-3 nested extend subscriber fault propagates the same Error and notifications match the measured events', () => {
    const { fault, caught, events } = runNestedThrowScenario();
    expect(caught).toBe(fault);
    expect(events).toEqual([
      { delta: [1, 1, 0, 1], stroking: true, canUndo: false },
      { delta: [1, 0, 0, 0], stroking: true, canUndo: false },
      { delta: [0, 0, 0, 0], stroking: false, canUndo: true },
      { delta: [1, 0, 0, 0], stroking: false, canUndo: true },
      { delta: [1, 0, 0, 1], stroking: false, canUndo: false },
      { delta: [1, 0, 0, 1], stroking: false, canUndo: true },
      { delta: [1, 0, 0, 0], stroking: false, canUndo: true },
    ]);
  });

  it('MD-4 nested extend keeps both samples in sample order across end/undo/undo/redo/redo', () => {
    const { fault, caught, batch } = runNestedThrowScenario();
    expect(caught).toBe(fault);
    expect(batch).toEqual([
      [0, 0],
      [0, 255],
      [255, 255],
      [0, 255],
      [0, 0],
    ]);
  });

  it('MD-5 direct mask dab commits once, is idempotent at the same position, and undoes', () => {
    resetMaskEraser();
    const recorder = createRecorder();
    const unsubscribe = useStore.subscribe(recorder.listener);
    try {
      st().paintActiveLayerMaskDab(1, 1);
      expect(recorder.events).toEqual([
        { delta: [1, 0, 0, 1], stroking: false, canUndo: true },
      ]);

      const afterFirst = useStore.getState();
      st().paintActiveLayerMaskDab(1, 1);
      expect(useStore.getState()).toBe(afterFirst);
      expect(recorder.events).toHaveLength(1);

      st().undo();
      expect(recorder.events).toEqual([
        { delta: [1, 0, 0, 1], stroking: false, canUndo: true },
        { delta: [1, 0, 0, 1], stroking: false, canUndo: false },
      ]);
    } finally {
      unsubscribe();
    }
  });

  it('MD-6 during a stroke the doc shows preview while both saves show committed; after begin returns saves catch up', () => {
    resetMaskEraser();
    const layerId = st().doc.activeLayerId;
    if (layerId === null) throw new Error('MD-6 fixture: expected an active layer id after newDocument(8, 8)');
    st().beginStroke(point(1, 1));
    st().endStroke();

    let calls = 0;
    let during: [MaskPair, MaskPair, MaskPair] | undefined;
    const unsubscribe = useStore.subscribe(() => {
      if (calls++ > 0) return;
      during = [readMaskPair(), projectMaskPair(layerId), bookMaskPair(layerId)];
    });
    try {
      st().beginStroke(point(6, 6));
    } finally {
      unsubscribe();
    }

    expect(calls).toBe(1);
    expect(during).toEqual([[0, 0], [0, 255], [0, 255]]);

    expect(st().isStroking).toBe(true);
    expect([readMaskPair(), projectMaskPair(layerId), bookMaskPair(layerId)]).toEqual([[0, 0], [0, 0], [0, 0]]);

    st().endStroke();
    expect(readMaskPair()).toEqual([0, 0]);
  });

  it('MD-7 after a nested resize, extend and end are ignored as stale without changing state', () => {
    resetMaskEraser();
    let calls = 0;
    const unsubscribe = useStore.subscribe(() => {
      calls++;
      if (calls === 1) st().extendStroke(point(6, 6));
      else if (calls === 2) st().resizeCanvasTo(10, 10, 'top-left');
    });
    try {
      st().beginStroke(point(1, 1));
      expect(calls).toBe(3);
      const afterBegin = useStore.getState();

      const extendResult = st().extendStroke(point(3, 3));
      expect(extendResult).toBe('ignored:staleGesture');
      expect(useStore.getState()).toBe(afterBegin);

      const endResult = st().endStroke();
      expect(endResult).toBe('ignored:staleGesture');
      expect(useStore.getState()).toBe(afterBegin);

      expect(calls).toBe(3);
    } finally {
      unsubscribe();
    }
    expect(st().doc.width).toBe(10);
  });

  it('MD-8 a mask dab advances the workspace revision so an earlier async load is rejected', async () => {
    // Control: with no stroke in between, the same kind of async load is accepted.
    resetMaskEraser();
    {
      const base = st().doc;
      let resolveLoad!: (value: unknown) => void;
      const pending = new Promise<unknown>((resolve) => { resolveLoad = resolve; });
      const load = st().loadDocumentAsync as unknown as AsyncLoad;
      const result = load(pending);
      const beforeResolve = useStore.getState();
      resolveLoad({ ...base, name: 'md-8-control-candidate' });
      await expect(result).resolves.toBe(true);
      expect(useStore.getState()).not.toBe(beforeResolve);
    }

    resetMaskEraser();
    const base = st().doc;
    let resolveLoad!: (value: unknown) => void;
    const pending = new Promise<unknown>((resolve) => { resolveLoad = resolve; });
    const load = st().loadDocumentAsync as unknown as AsyncLoad;
    const result = load(pending);

    st().beginStroke(point(1, 1));
    const afterBegin = useStore.getState();

    resolveLoad({ ...base, name: 'md-8-stale-candidate' });
    await expect(result).resolves.toBe(false);
    expect(useStore.getState()).toBe(afterBegin);
    expect(st().isStroking).toBe(true);
    expect(st().canUndo).toBe(true);

    st().endStroke();
  });
});
