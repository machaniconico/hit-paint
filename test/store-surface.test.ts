import { describe, expect, it } from 'vitest';

import * as storeModule from '../src/state/store';
const { useStore } = storeModule;

/**
 * Vite runtime inventory from Git baseline 8469c1afa72e6ed485a1fecf79fb033d71479406.
 * The Vite-generated __esModule marker is excluded. Additional own keys are allowed.
 */

type RuntimeKind = 'function' | 'object' | 'boolean' | 'number' | 'string';
type StoreState = ReturnType<typeof useStore.getInitialState>;

const baselineModuleExports = {
  StoreStrokeEngine: 'function',
  accumulateCoverage: 'function',
  applyLutToBuffer: 'function',
  buildGifFrameInputs: 'function',
  buildTextLayoutData: 'function',
  buildTweenInsertion: 'function',
  getActiveStroke: 'function',
  getActiveStrokeForPreview: 'function',
  lutFromCubeText: 'function',
  lutToCubeText: 'function',
  mirrorVectorData: 'function',
  modulateTipAlpha: 'function',
  outlineVectorData: 'function',
  pointsAlongPath: 'function',
  resolveDabColor: 'function',
  resolveLutPreset: 'function',
  rotateVectorData: 'function',
  selectionCombineMode: 'function',
  skewVectorData: 'function',
  strokeToOutlinePath: 'function',
  transformVectorData: 'function',
  useStore: 'function',
} as const satisfies Partial<Record<keyof typeof storeModule, RuntimeKind>>;

const baselineZustandMethods = {
  destroy: 'function',
  getInitialState: 'function',
  getState: 'function',
  setState: 'function',
  subscribe: 'function',
} as const satisfies Partial<Record<keyof typeof useStore, RuntimeKind>>;

const baselineState = {
  activeLayerSwatches: 'function',
  addAdjustmentLayer: 'function',
  addAnimFrame: 'function',
  addGroup: 'function',
  addLayer: 'function',
  addLayerMask: 'function',
  addPage: 'function',
  addPenPoint: 'function',
  addShapeLayer: 'function',
  addSwatchAction: 'function',
  addVectorLayer: 'function',
  alignActiveLayer: 'function',
  applyBrushPreset: 'function',
  applyCloneStamp: 'function',
  applyFilter: 'function',
  applyGradient: 'function',
  applyKaleidoscope: 'function',
  applyLayerEffect: 'function',
  applyLut: 'function',
  applyMeshWarp: 'function',
  applyPerspective: 'function',
  beginStroke: 'function',
  brush: 'object',
  brushPresets: 'object',
  bump: 'function',
  canRedo: 'boolean',
  canUndo: 'boolean',
  cancelPenPath: 'function',
  captureCurrentFrame: 'function',
  clearSelection: 'function',
  cloneSourceX: 'object',
  cloneSourceY: 'object',
  closePenPath: 'function',
  commitEdit: 'function',
  commitPenPath: 'function',
  createTextLayerAt: 'function',
  cropToSelection: 'function',
  currentLut: 'object',
  doc: 'object',
  dynamics: 'object',
  effectBrushDab: 'function',
  endStroke: 'function',
  exportCubeLut: 'function',
  exportGif: 'function',
  exportSvg: 'function',
  extendStroke: 'function',
  featherSelectionBy: 'function',
  fillSelectionWithPrimary: 'function',
  fillTolerance: 'number',
  fillWithCellular: 'function',
  fillWithGradient: 'function',
  fillWithNoise: 'function',
  flipActiveLayer: 'function',
  floodFillAt: 'function',
  generateHarmony: 'function',
  gotoAnimFrame: 'function',
  growSelectionBy: 'function',
  importCubeLut: 'function',
  importSutBrush: 'function',
  insertTweenFrames: 'function',
  invertSelectionArea: 'function',
  isStroking: 'boolean',
  liquifyDab: 'function',
  liquifyMode: 'string',
  loadBookJson: 'function',
  loadBookJsonAsync: 'function',
  loadDocument: 'function',
  loadDocumentAsync: 'function',
  loadProjectJson: 'function',
  magicWandSelectAt: 'function',
  maskEditMode: 'boolean',
  mergeDown: 'function',
  moveActiveLayer: 'function',
  moveLayer: 'function',
  moveLayerToGroupAction: 'function',
  movePage: 'function',
  moveSwatchAction: 'function',
  newDocument: 'function',
  onionSkinEnabled: 'boolean',
  outlineActiveVectorLayer: 'function',
  pageSession: 'number',
  paintActiveLayerMaskDab: 'function',
  penPath: 'object',
  pickColorAt: 'function',
  placeTextAt: 'function',
  playbackMode: 'string',
  previewRev: 'number',
  primary: 'object',
  project: 'object',
  redo: 'function',
  removeAnimFrame: 'function',
  removeLayer: 'function',
  removeLayerFromGroupAction: 'function',
  removeLayerMask: 'function',
  removePage: 'function',
  removeSwatchAction: 'function',
  resetViewport: 'function',
  resizeCanvasTo: 'function',
  rev: 'number',
  rotateActiveLayer: 'function',
  saveBookJson: 'function',
  saveProjectJson: 'function',
  secondary: 'object',
  selectAllArea: 'function',
  selectEllipse: 'function',
  selectLayer: 'function',
  selectPage: 'function',
  selectRect: 'function',
  selectSwatch: 'function',
  setActiveTextLayout: 'function',
  setBrush: 'function',
  setCloneSource: 'function',
  setDynamics: 'function',
  setFillTolerance: 'function',
  setLayerProps: 'function',
  setLiquifyMode: 'function',
  setLutPreset: 'function',
  setMaskEditMode: 'function',
  setOnionSkin: 'function',
  setPlaybackMode: 'function',
  setPrimary: 'function',
  setSecondary: 'function',
  setSelection: 'function',
  setSymmetry: 'function',
  setTool: 'function',
  setViewport: 'function',
  shrinkSelectionBy: 'function',
  swapColors: 'function',
  swatches: 'object',
  symmetry: 'object',
  timeline: 'object',
  tool: 'string',
  transformActiveVectorLayer: 'function',
  undo: 'function',
  updateActiveShapeLayer: 'function',
  updateActiveTextLayer: 'function',
  updateActiveVectorLayer: 'function',
  vectorPointsAlong: 'function',
  viewport: 'object',
} as const satisfies Partial<Record<keyof StoreState, RuntimeKind>>;

function expectFrozenSubset(
  label: string,
  surface: object,
  baseline: Record<string, RuntimeKind>,
): void {
  for (const [key, kind] of Object.entries(baseline)) {
    expect(Object.prototype.hasOwnProperty.call(surface, key), `${label} is missing "${key}"`).toBe(true);
    expect(typeof Reflect.get(surface, key), `${label}.${key}`).toBe(kind);
  }
}

describe('store surface baseline', () => {
  it('keeps the 22 frozen module exports and their runtime kinds', () => {
    expectFrozenSubset(
      'store module',
      storeModule,
      baselineModuleExports,
    );
  });

  it('keeps the 5 frozen Zustand hook methods and their runtime kinds', () => {
    expectFrozenSubset(
      'useStore',
      useStore,
      baselineZustandMethods,
    );
  });

  it('keeps the 139 frozen initial state keys and their runtime kinds', () => {
    expectFrozenSubset(
      'initial state',
      useStore.getInitialState(),
      baselineState,
    );
  });
});
