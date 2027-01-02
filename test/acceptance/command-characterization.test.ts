import { describe, expect, it, beforeEach } from 'vitest';
import { useStore } from '../../src/state/store';

// ---------------------------------------------------------------------------
// 1. Type-safe taxonomy of every callable member of getState().
//    Single source of truth: this object. Its key set is constrained by the
//    real AppState type, so a missing/renamed/added action fails to compile.
// ---------------------------------------------------------------------------

type AppState = ReturnType<typeof useStore.getState>;

type FunctionKeys<T> = {
  [K in keyof T]-?: T[K] extends (...args: any[]) => any ? K : never;
}[keyof T];

type Callable<T> = Pick<T, FunctionKeys<T>>;

type Classification = 'mutating-sync' | 'mutating-async' | 'read' | 'export';

const classification: Record<keyof Callable<AppState>, Classification> = {
  activeLayerSwatches: 'read',
  publishSoftProofPreview: 'mutating-sync',
  setSoftProofCustomIcc: 'mutating-sync',
  setSoftProofFlags: 'mutating-sync',
  setSoftProofSettings: 'mutating-sync',
  toggleSoftProof: 'mutating-sync',
  addAdjustmentLayer: 'mutating-sync',
  addAnimFrame: 'mutating-sync',
  addGroup: 'mutating-sync',
  addLayer: 'mutating-sync',
  addLayerMask: 'mutating-sync',
  addPage: 'mutating-sync',
  addPenPoint: 'mutating-sync',
  addShapeLayer: 'mutating-sync',
  addSwatchAction: 'mutating-sync',
  addVectorLayer: 'mutating-sync',
  alignActiveLayer: 'mutating-sync',
  applyBrushPreset: 'mutating-sync',
  applyCloneStamp: 'mutating-sync',
  applyFilter: 'mutating-sync',
  applyGradient: 'mutating-sync',
  applyKaleidoscope: 'mutating-sync',
  applyLayerEffect: 'mutating-sync',
  applyLut: 'mutating-sync',
  applyMeshWarp: 'mutating-sync',
  applyPerspective: 'mutating-sync',
  beginStroke: 'mutating-sync',
  bump: 'mutating-sync',
  cancelPenPath: 'mutating-sync',
  captureCurrentFrame: 'mutating-sync',
  clearSelection: 'mutating-sync',
  closePenPath: 'mutating-sync',
  commitEdit: 'mutating-sync',
  commitStoryBook: 'mutating-sync',
  commitPenPath: 'mutating-sync',
  createTextLayerAt: 'mutating-sync',
  cropToSelection: 'mutating-sync',
  effectBrushDab: 'mutating-sync',
  endStroke: 'mutating-sync',
  exportCubeLut: 'export',
  exportGif: 'export',
  exportSvg: 'read',
  extendStroke: 'mutating-sync',
  featherSelectionBy: 'mutating-sync',
  fillSelectionWithPrimary: 'mutating-sync',
  fillWithCellular: 'mutating-sync',
  fillWithGradient: 'mutating-sync',
  fillWithNoise: 'mutating-sync',
  flipActiveLayer: 'mutating-sync',
  floodFillAt: 'mutating-sync',
  generateHarmony: 'mutating-sync',
  gotoAnimFrame: 'mutating-sync',
  growSelectionBy: 'mutating-sync',
  importCubeLut: 'mutating-sync',
  importSutBrush: 'mutating-async',
  insertTweenFrames: 'mutating-sync',
  invertSelectionArea: 'mutating-sync',
  liquifyDab: 'mutating-sync',
  loadBookJson: 'mutating-sync',
  loadBookJsonAsync: 'mutating-async',
  loadDocument: 'mutating-sync',
  loadDocumentAsync: 'mutating-async',
  loadProjectJson: 'mutating-sync',
  magicWandSelectAt: 'mutating-sync',
  mergeDown: 'mutating-sync',
  moveActiveLayer: 'mutating-sync',
  moveLayer: 'mutating-sync',
  moveLayerToGroupAction: 'mutating-sync',
  movePage: 'mutating-sync',
  moveSwatchAction: 'mutating-sync',
  newDocument: 'mutating-sync',
  outlineActiveVectorLayer: 'mutating-sync',
  paintActiveLayerMaskDab: 'mutating-sync',
  pickColorAt: 'mutating-sync',
  placeTextAt: 'mutating-sync',
  redo: 'mutating-sync',
  removeAnimFrame: 'mutating-sync',
  removeLayer: 'mutating-sync',
  removeLayerFromGroupAction: 'mutating-sync',
  removeLayerMask: 'mutating-sync',
  removePage: 'mutating-sync',
  removeSwatchAction: 'mutating-sync',
  resetViewport: 'mutating-sync',
  resizeCanvasTo: 'mutating-sync',
  rotateActiveLayer: 'mutating-sync',
  saveBookJson: 'read',
  saveProjectJson: 'read',
  selectAllArea: 'mutating-sync',
  selectEllipse: 'mutating-sync',
  selectLayer: 'mutating-sync',
  selectPage: 'mutating-sync',
  selectRect: 'mutating-sync',
  selectSwatch: 'mutating-sync',
  setActiveTextLayout: 'mutating-sync',
  setBrush: 'mutating-sync',
  setCloneSource: 'mutating-sync',
  setDynamics: 'mutating-sync',
  setFillTolerance: 'mutating-sync',
  setLayerProps: 'mutating-sync',
  setLiquifyMode: 'mutating-sync',
  setLutPreset: 'mutating-sync',
  setMaskEditMode: 'mutating-sync',
  setOnionSkin: 'mutating-sync',
  setPlaybackMode: 'mutating-sync',
  setPrimary: 'mutating-sync',
  setSecondary: 'mutating-sync',
  setSelectionOptions: 'mutating-sync',
  toggleQuickMaskMode: 'mutating-async',
  toggleSelectionOverlay: 'mutating-sync',
  reselect: 'mutating-sync',
  nudgeSelection: 'mutating-sync',
  smoothSelectionBy: 'mutating-async',
  borderSelectionBy: 'mutating-async',
  selectSimilar: 'mutating-async',
  expandColorSelection: 'mutating-async',
  selectFromLayerAlpha: 'mutating-sync',
  saveSelection: 'mutating-sync',
  loadSelection: 'mutating-sync',
  deleteSavedSelection: 'mutating-sync',
  insertSelectionLayer: 'mutating-sync',
  createMaskFromSelection: 'mutating-sync',
  strokeSelection: 'mutating-async',
  copySelection: 'mutating-async',
  copyMergedSelection: 'mutating-async',
  cutSelection: 'mutating-async',
  pasteSelection: 'mutating-async',
  duplicateSelectionToLayer: 'mutating-async',
  cutSelectionToLayer: 'mutating-async',
  deleteSelectionPixels: 'mutating-async',
  setSelection: 'mutating-sync',
  setPerspSnapOn: 'mutating-sync',
  setSpecialRulerEnabled: 'mutating-sync',
  setSpecialRulerSpec: 'mutating-sync',
  setSymmetry: 'mutating-sync',
  setTool: 'mutating-sync',
  setViewport: 'mutating-sync',
  shrinkSelectionBy: 'mutating-sync',
  swapColors: 'mutating-sync',
  transformActiveVectorLayer: 'mutating-sync',
  undo: 'mutating-sync',
  updateActiveShapeLayer: 'mutating-sync',
  updateActiveTextLayer: 'mutating-sync',
  updateActiveVectorLayer: 'mutating-sync',
  vectorPointsAlong: 'read',
};

// ---------------------------------------------------------------------------
// 2. Per-publication baseline harness.
// ---------------------------------------------------------------------------

type Counters = Pick<AppState, 'rev' | 'previewRev' | 'selectionRev' | 'structureRev'>;
type Delta = [number, number, number, number];

function countersOf(s: Counters): Delta {
  return [s.rev, s.previewRev, s.selectionRev, s.structureRev];
}

function diff(before: Delta, after: Delta): Delta {
  return [after[0] - before[0], after[1] - before[1], after[2] - before[2], after[3] - before[3]];
}

function recordEmissions(run: () => void): Delta[] {
  const deltas: Delta[] = [];
  const unsubscribe = useStore.subscribe((state, prevState) => {
    deltas.push(diff(countersOf(prevState), countersOf(state)));
  });
  try {
    run();
  } finally {
    unsubscribe();
  }
  return deltas;
}

async function recordEmissionsAsync(run: () => Promise<unknown>): Promise<Delta[]> {
  const deltas: Delta[] = [];
  const unsubscribe = useStore.subscribe((state, prevState) => {
    deltas.push(diff(countersOf(prevState), countersOf(state)));
  });
  try {
    await run();
  } finally {
    unsubscribe();
  }
  return deltas;
}

beforeEach(() => {
  useStore.getState().newDocument(8, 8);
});

// ---------------------------------------------------------------------------
// 3. Taxonomy completeness (type-level map vs. real runtime metadata).
// ---------------------------------------------------------------------------

describe('command taxonomy', () => {
  it('classification keys match exactly the real callable members of getState()', () => {
    const state = useStore.getState() as unknown as Record<string, unknown>;
    const declared = Object.keys(classification).sort();
    const actualFunctionKeys = Object.keys(state)
      .filter((key) => typeof state[key] === 'function')
      .sort();
    expect(declared).toEqual(actualFunctionKeys);
  });

  it('calling each read-classified action for real produces zero notifications', () => {
    const state = useStore.getState();
    const deltas = recordEmissions(() => {
      state.activeLayerSwatches();
      state.exportSvg();
      state.saveBookJson();
      state.saveProjectJson();
      state.vectorPointsAlong(2);
    });
    expect(deltas).toEqual([]);
  });

  it('read-classified members are exactly the measured, side-effect-free producers', () => {
    const readKeys = Object.keys(classification)
      .filter((key) => classification[key as keyof typeof classification] === 'read')
      .sort();
    expect(readKeys).toEqual(
      ['activeLayerSwatches', 'exportSvg', 'saveBookJson', 'saveProjectJson', 'vectorPointsAlong'].sort(),
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Measured route fixtures (rev, previewRev, selectionRev, structureRev).
// ---------------------------------------------------------------------------

describe('measured publication routes', () => {
  it('newDocument publishes [1,0,0,1]', () => {
    const deltas = recordEmissions(() => { useStore.getState().newDocument(8, 8); });
    expect(deltas).toEqual([[1, 0, 0, 1]]);
  });

  it('setLayerProps (current name and opacity) publishes [1,0,0,0]', () => {
    const layer = useStore.getState().doc.layers[0];
    const deltas = recordEmissions(() => {
      useStore.getState().setLayerProps(layer.id, { name: layer.name, opacity: layer.opacity });
    });
    expect(deltas).toEqual([[1, 0, 0, 0]]);
  });

  it('setLayerProps (visibility toggle) publishes [1,0,0,1]', () => {
    const layer = useStore.getState().doc.layers[0];
    const deltas = recordEmissions(() => {
      useStore.getState().setLayerProps(layer.id, { name: layer.name, visible: !layer.visible });
    });
    expect(deltas).toEqual([[1, 0, 0, 1]]);
  });

  it('setLayerProps on an unknown id still publishes [1,0,0,0] (legacy, pixel-invariant)', () => {
    const deltas = recordEmissions(() => {
      useStore.getState().setLayerProps('does-not-exist', { opacity: 0.2 });
    });
    expect(deltas).toEqual([[1, 0, 0, 0]]);
  });

  it('addLayer publishes [1,0,0,1]', () => {
    const deltas = recordEmissions(() => { useStore.getState().addLayer(); });
    expect(deltas).toEqual([[1, 0, 0, 1]]);
  });

  it('selectLayer(other) publishes [0,0,0,1]', () => {
    useStore.getState().addLayer();
    const { doc } = useStore.getState();
    const other = doc.layers.find((l) => l.id !== doc.activeLayerId)!;
    const deltas = recordEmissions(() => { useStore.getState().selectLayer(other.id); });
    expect(deltas).toEqual([[0, 0, 0, 1]]);
  });

  it('selectLayer(same) emits one all-zero notification [0,0,0,0]', () => {
    const activeId = useStore.getState().doc.activeLayerId!;
    const deltas = recordEmissions(() => { useStore.getState().selectLayer(activeId); });
    expect(deltas).toEqual([[0, 0, 0, 0]]);
  });

  it('selectRect publishes [0,0,1,0]', () => {
    const deltas = recordEmissions(() => { useStore.getState().selectRect({ x: 0, y: 0, w: 4, h: 4 }); });
    expect(deltas).toEqual([[0, 0, 1, 0]]);
  });

  it('clearSelection publishes [0,0,1,0]', () => {
    useStore.getState().selectRect({ x: 0, y: 0, w: 4, h: 4 });
    const deltas = recordEmissions(() => { useStore.getState().clearSelection(); });
    expect(deltas).toEqual([[0, 0, 1, 0]]);
  });

  it('setPrimary and setSecondary each publish [0,0,0,0]', () => {
    const deltas = recordEmissions(() => {
      useStore.getState().setPrimary({ r: 10, g: 20, b: 30, a: 255 });
      useStore.getState().setSecondary({ r: 40, g: 50, b: 60, a: 255 });
    });
    expect(deltas).toEqual([[0, 0, 0, 0], [0, 0, 0, 0]]);
  });

  it('beginStroke publishes [0,1,0,0]', () => {
    const deltas = recordEmissions(() => { useStore.getState().beginStroke({ x: 1, y: 1, pressure: 1, t: 1 }); });
    expect(deltas).toEqual([[0, 1, 0, 0]]);
  });

  it('extendStroke publishes [0,1,0,0]', () => {
    useStore.getState().beginStroke({ x: 1, y: 1, pressure: 1, t: 1 });
    const deltas = recordEmissions(() => { useStore.getState().extendStroke({ x: 2, y: 2, pressure: 1, t: 2 }); });
    expect(deltas).toEqual([[0, 1, 0, 0]]);
  });

  it('endStroke publishes [1,0,0,0]', () => {
    useStore.getState().beginStroke({ x: 1, y: 1, pressure: 1, t: 1 });
    useStore.getState().extendStroke({ x: 2, y: 2, pressure: 1, t: 2 });
    const deltas = recordEmissions(() => { useStore.getState().endStroke(); });
    expect(deltas).toEqual([[1, 0, 0, 0]]);
  });

  it('undo of a raster edit publishes [1,0,0,0]', () => {
    useStore.getState().beginStroke({ x: 1, y: 1, pressure: 1, t: 1 });
    useStore.getState().extendStroke({ x: 2, y: 2, pressure: 1, t: 2 });
    useStore.getState().endStroke();
    const deltas = recordEmissions(() => { useStore.getState().undo(); });
    expect(deltas).toEqual([[1, 0, 0, 0]]);
  });

  it('redo of that same raster edit publishes [1,0,0,0]', () => {
    useStore.getState().beginStroke({ x: 1, y: 1, pressure: 1, t: 1 });
    useStore.getState().extendStroke({ x: 2, y: 2, pressure: 1, t: 2 });
    useStore.getState().endStroke();
    useStore.getState().undo();
    const deltas = recordEmissions(() => { useStore.getState().redo(); });
    expect(deltas).toEqual([[1, 0, 0, 0]]);
  });

  it('undo of a layer rename publishes [1,0,0,1]', () => {
    const layer = useStore.getState().doc.layers[0];
    useStore.getState().setLayerProps(layer.id, { name: layer.name + '-renamed' });
    const deltas = recordEmissions(() => { useStore.getState().undo(); });
    expect(deltas).toEqual([[1, 0, 0, 1]]);
  });

  it('redo of that same layer rename publishes [1,0,0,1]', () => {
    const layer = useStore.getState().doc.layers[0];
    useStore.getState().setLayerProps(layer.id, { name: layer.name + '-renamed' });
    useStore.getState().undo();
    const deltas = recordEmissions(() => { useStore.getState().redo(); });
    expect(deltas).toEqual([[1, 0, 0, 1]]);
  });

  it('addPage publishes [1,0,0,1]', () => {
    const deltas = recordEmissions(() => { useStore.getState().addPage(); });
    expect(deltas).toEqual([[1, 0, 0, 1]]);
  });

  it('movePage publishes [0,0,0,1]', () => {
    useStore.getState().addPage();
    const deltas = recordEmissions(() => { useStore.getState().movePage(0, 1); });
    expect(deltas).toEqual([[0, 0, 0, 1]]);
  });

  it('loadDocumentAsync resolving fresh publishes [1,0,0,1]', async () => {
    const { doc } = useStore.getState();
    const pending = Promise.resolve({ ...doc, id: doc.id + '-loaded' });
    const deltas = await recordEmissionsAsync(() => useStore.getState().loadDocumentAsync(pending));
    expect(deltas).toEqual([[1, 0, 0, 1]]);
  });

  it('loadDocumentAsync resolving to null publishes nothing', async () => {
    const deltas = await recordEmissionsAsync(() => useStore.getState().loadDocumentAsync(Promise.resolve(null)));
    expect(deltas).toEqual([]);
  });

  it('a direct public setState lowering rev/previewRev publishes [-1,-1,0,0] (legacy)', () => {
    const { rev, previewRev } = useStore.getState();
    const deltas = recordEmissions(() => {
      useStore.setState({ rev: rev - 1, previewRev: previewRev - 1 });
    });
    expect(deltas).toEqual([[-1, -1, 0, 0]]);
  });

  it('selectionRev/structureRev cannot be forced backward by a raw setState patch', () => {
    const { selectionRev, structureRev } = useStore.getState();
    recordEmissions(() => {
      useStore.setState({ selectionRev: selectionRev - 5, structureRev: structureRev - 5 } as Partial<AppState>);
    });
    const after = useStore.getState();
    expect(after.selectionRev).toBe(selectionRev);
    expect(after.structureRev).toBe(structureRev);
  });

  it('a subscriber that throws after publication still leaves the already-published selection delta intact', () => {
    const deltas: Delta[] = [];
    const unsubscribeRecorder = useStore.subscribe((state, prevState) => {
      deltas.push(diff(countersOf(prevState), countersOf(state)));
    });
    const unsubscribeThrower = useStore.subscribe(() => { throw new Error('subscriber after publication'); });
    try {
      expect(() => useStore.getState().selectRect({ x: 0, y: 0, w: 2, h: 2 })).toThrow('subscriber after publication');
    } finally {
      unsubscribeThrower();
      unsubscribeRecorder();
    }
    expect(deltas).toEqual([[0, 0, 1, 0]]);
  });

  it('an activePageId with no matching page throws before any emission', () => {
    const before = useStore.getState();
    const deltas = recordEmissions(() => {
      expect(() => useStore.setState(
        { project: { ...before.project, activePageId: 'missing' } } as Partial<AppState>,
      )).toThrow('Missing active page');
    });
    expect(deltas).toEqual([]);
    expect(useStore.getState()).toBe(before);
  });

  it.each([
    ['drop-shadow', false],
    ['drop-shadow', true],
    ['stroke', false],
    ['stroke', true],
    ['glow', false],
    ['glow', true],
    ['inner-shadow', false],
    ['inner-shadow', true],
    ['bevel-emboss', false],
    ['bevel-emboss', true],
  ] as const)('applyLayerEffect(%s) with selection=%s publishes [[0,0,0,0],[1,0,0,0]]', (effect, withSelection) => {
    const state = useStore.getState();
    const layer = state.doc.layers.find((candidate) => candidate.id === state.doc.activeLayerId)!;
    for (let i = 0; i < 64; i += 1) {
      layer.pixels!.set([i * 29 % 256, i * 53 % 256, i * 7 % 256, i % 5 === 0 ? 0 : 130 + i % 125], i * 4);
    }
    if (withSelection) state.selectRect({ x: 1, y: 1, w: 4, h: 3 });
    const deltas = recordEmissions(() => { useStore.getState().applyLayerEffect(effect); });
    expect(deltas).toEqual([[0, 0, 0, 0], [1, 0, 0, 0]]);
  });
});
