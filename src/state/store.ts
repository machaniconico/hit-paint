import { createToolSlice } from './slices/tool-slice';
import { createSelectionSlice } from './slices/selection-slice';
import { createLayerSlice, editableRasterLayer } from './slices/layer-slice';
import { createAnimationSlice } from './slices/animation-slice';
import { createFilterSlice } from './slices/filter-slice';
import { createRasterSlice, floodFillRaster, paintLiquifyDab } from './slices/raster-slice';
import { createEditableLayerSlice } from './slices/editable-layer-slice';
import { createDocumentSlice } from './slices/document-slice';
import { createBookSlice } from './slices/book-slice';
import { createHistorySlice } from './slices/history-slice';
import type { AppState } from './app-state';
import { createGeometryHistory } from './geometry-history';
import { createOwnedFrameEdits } from './owned-frame-edits';
import { createMaskDab } from './mask-dab';
import { createPageLifecycle, inactiveTimelines, incrementWorkspaceRevision } from './page-lifecycle';
import {
  focusedFrameId, maskOwner, setActiveDocument,
  type FrameOwner, type GetAppState, type MaskSource, type MaskStroke, type MaskViews, type PageHistory,
  type SetAppState,
} from './state-publication';
export type { AppState } from './app-state';
export {
  pointsAlongPath, strokeToOutlinePath, outlineVectorData, transformVectorData,
  rotateVectorData, skewVectorData, mirrorVectorData, buildTextLayoutData,
} from './slices/editable-layer-slice';
import { pixelsEqual, withLayerPatch } from './layer-snapshots';
export { buildTweenInsertion, buildGifFrameInputs } from './slices/animation-slice';
export {
  resolveLutPreset, lutFromCubeText, lutToCubeText, applyLutToBuffer,
} from './slices/filter-slice';
export type {
  LayerEffectOptionMap, LayerEffectKind, LayerEffectOptions,
  FilterOptionMap, FilterName, FilterOptions,
} from './slices/filter-slice';
import { create } from 'zustand';
import type {
  BrushSettings, RGBA,
} from '../types';
import {
  createDocument, findLayer,
} from '../core/document';
import { History } from '../core/history';
import { blurDab, burnDab, dodgeDab, sharpenDab } from '../engine/effect-brush';
import type { SymmetryConfig } from '../engine/symmetry';
import type { DynamicsConfig } from '../engine/brush-dynamics';
import {
  StoreStrokeEngine as StoreStrokeEngineBase,
} from '../engine/store-stroke-engine';
export {
  resolveDabColor,
  modulateTipAlpha,
  accumulateCoverage,
} from '../engine/store-stroke-engine';
export type { DualBrushModulation } from '../engine/store-stroke-engine';

import { createStrokeLifecycle } from './stroke-lifecycle';
const readPreviewDocumentSize = () => useStore.getState().doc;

export class StoreStrokeEngine extends StoreStrokeEngineBase {
  constructor(
    width: number,
    height: number,
    brush: BrushSettings,
    erase: boolean,
    symmetry: SymmetryConfig,
    dynamics: DynamicsConfig,
    baseColor?: RGBA,
    bg?: RGBA,
  ) {
    super(width, height, brush, erase, symmetry, dynamics, baseColor, bg, readPreviewDocumentSize);
  }
}

export type { LiquifyMode } from './slices/tool-slice';

/** Map keyboard modifiers to a selection combine mode (shared by all selection tools). */
export { selectionCombineMode } from './slices/selection-slice';

// false records an invalidated gesture without keeping its history or buffers alive.
let activeMaskStroke: MaskStroke | false | null = null;
const maskViews: MaskViews = new WeakMap();
function createPageHistory(): PageHistory {
  const pageHistory = new History(60) as PageHistory;
  pageHistory.maskOwners = {};
  pageHistory.space = {};
  return pageHistory;
}
let maskSource: MaskSource | undefined;
let history = createPageHistory();

function committedMaskState(state: AppState): AppState {
  if (!maskSource) return state;
  return maskSource.state ??= { ...state, doc: maskSource.doc, project: maskSource.project };
}

function frameOwner(state: AppState): FrameOwner | undefined {
  const { doc, timeline } = state;
  const frame = timeline.frames[timeline.currentIndex];
  if (!frame) return undefined;
  return {
    pageId: doc.id, frameId: frame.id, pageHistory: history, space: history.space,
    width: doc.width, height: doc.height,
  };
}

const strokeLifecycle = createStrokeLifecycle(() => useStore.getState(), () => history, () => activeMaskStroke);
export const { getActiveStroke, getActiveStrokeForPreview } = strokeLifecycle;
const { createStrokeActions, clearParkedSnapshot, clearActiveStrokes, getActiveLiquifyStroke, strokeBlocksEdits, setWithStrokeRecovery } = strokeLifecycle;
const { prepareHistoryPublication, insertLayer, replaceOwnedLayer, recordLayerEdit, createLayerActions } =
  createOwnedFrameEdits(() => useStore.getState(), () => history, frameOwner, setWithStrokeRecovery, maskViews);

const paintLayerMaskDab = createMaskDab(frameOwner, replaceOwnedLayer, maskViews, {
  get activeMaskStroke() { return activeMaskStroke; },
  set activeMaskStroke(stroke) { activeMaskStroke = stroke; },
  get history() { return history; },
  getRawState: () => useStore.getState(),
  resetMaskSource: () => { maskSource = undefined; },
});

const initialDocument = createDocument();

const createAppState = (
  set: SetAppState, get: GetAppState, pageLifecycle: ReturnType<typeof createPageLifecycle>,
  { changeDocumentDimensions, removeAnimFrame }: ReturnType<typeof createGeometryHistory>,
): AppState => ({
  ...createToolSlice(set, get),
  ...createSelectionSlice(set, get),
  ...createAnimationSlice(set, get, {
    initialLayers: initialDocument.layers,
    strokeBlocksEdits: (state) => strokeBlocksEdits(state as AppState),
    recover: (patch) => setWithStrokeRecovery(set, patch),
  }),
  ...createLayerSlice(set, get),
  ...createEditableLayerSlice(get, {
    frameOwner,
    insertLayer: (label, layer, owner) => insertLayer(get, set, label, layer, owner),
    recordLayerEdit: (label, layerId, before, changed, finishStroke) =>
      recordLayerEdit(get, set, label, layerId, before, changed, finishStroke),
    pixelsEqual,
  }),
  ...createFilterSlice(set, get, { editableRasterLayer, withLayerPatch, pixelsEqual }),
  ...createRasterSlice(set, get, { pixelsEqual, withLayerPatch }),
  ...createDocumentSlice(get, {
    initialDocument,
    changeDocumentDimensions,
  }),
  ...createBookSlice(set, get, {
    initialDocument,
    switchActivePage: pageLifecycle.switchActivePage,
  }),
  ...createHistorySlice(set, get, {
    focusedFrameId,
    strokeBlocksEdits,
    getHistory: () => history,
    recordLayerEdit: (label, layerId, before) => recordLayerEdit(get, set, label, layerId, before),
  }),
  pageSession: 0,
  rev: 0,
  previewRev: 0,
  selectionRev: 0,
  structureRev: 0,
  isStroking: false,
  penPath: null,
  loadRepairs: [],

  ...pageLifecycle.actions,
  removeAnimFrame,
  ...createStrokeActions(get, set, frameOwner, StoreStrokeEngine, paintLayerMaskDab, prepareHistoryPublication, recordLayerEdit, replaceOwnedLayer),
  paintActiveLayerMaskDab: (x, y) => paintLayerMaskDab(get, set, x, y),
  liquifyDab: (x, y, dx, dy) => paintLiquifyDab(get, set, x, y, dx, dy),
  floodFillAt: (x, y) => floodFillRaster(get(), x, y, (layer, pixels) => {
    recordLayerEdit(get, set, '塗りつぶし', layer.id, layer, { pixels });
  }),
  effectBrushDab: (kind, x, y) => {
    const { doc, brush } = get();
    const layer = editableRasterLayer(doc);
    if (!layer?.visible) return;

    const before = layer.pixels.slice();
    const opts = {
      x,
      y,
      radius: Math.max(0.5, brush.size / 2),
      strength: Math.max(0, Math.min(1, brush.opacity * brush.flow)),
      hardness: brush.hardness,
    };

    switch (kind) {
      case 'blur':
        blurDab(layer.pixels, doc.width, doc.height, opts);
        break;
      case 'sharpen':
        sharpenDab(layer.pixels, doc.width, doc.height, opts);
        break;
      case 'dodge':
        dodgeDab(layer.pixels, doc.width, doc.height, opts);
        break;
      case 'burn':
        burnDab(layer.pixels, doc.width, doc.height, opts);
        break;
    }

    if (doc.selection) {
      for (let pi = 0; pi < doc.selection.mask.length; pi += 1) {
        const coverage = doc.selection.mask[pi] / 255;
        if (coverage >= 1) continue;
        const o = pi * 4;
        if (coverage <= 0) {
          layer.pixels[o] = before[o];
          layer.pixels[o + 1] = before[o + 1];
          layer.pixels[o + 2] = before[o + 2];
          layer.pixels[o + 3] = before[o + 3];
        } else {
          layer.pixels[o] = before[o] + (layer.pixels[o] - before[o]) * coverage;
          layer.pixels[o + 1] = before[o + 1] + (layer.pixels[o + 1] - before[o + 1]) * coverage;
          layer.pixels[o + 2] = before[o + 2] + (layer.pixels[o + 2] - before[o + 2]) * coverage;
          layer.pixels[o + 3] = before[o + 3] + (layer.pixels[o + 3] - before[o + 3]) * coverage;
        }
      }
    }

    if (!pixelsEqual(before, layer.pixels)) {
      get().commitEdit('効果ブラシ', layer.id, before);
    }
  },

  ...createLayerActions(get, set),
  removeLayerMask: (id) => {
    const state = get();
    const { doc } = state;
    const layer = findLayer(doc, id);
    const mask = layer?.mask;
    if (!mask) return;
    set({ doc: withLayerPatch(doc, layer, { mask: undefined }), rev: state.rev + 1 }, undefined, {
      commit: () => {
        const owners = history.maskOwners;
        const owner = owners[maskOwner(inactiveTimelines, state, doc, id)];
        if (owner) {
          owner.deleted = true;
          delete owners[owner.key];
        }
      },
    });
  },
});

export const useStore = create<AppState>((baseSet, get, api) => {
  const set = setActiveDocument(baseSet, get, {
    committedMaskState,
    inactiveTimelines,
    maskViews,
    get history() { return history; },
    get activeMaskStroke() { return activeMaskStroke; },
    set activeMaskStroke(stroke) { activeMaskStroke = stroke; },
    get maskSource() { return maskSource; },
    set maskSource(source) { maskSource = source; },
    incrementWorkspaceRevision,
    clearParkedSnapshot,
    clearActiveStrokes,
  });
  api.setState = set;
  const getCommittedState = () => committedMaskState(get());
  const pageLifecycle = createPageLifecycle(set, getCommittedState, {
    maskViews,
    createPageHistory,
    get history() { return history; },
    commitPageHistory: (pageHistory) => {
      history = pageHistory;
      clearParkedSnapshot();
      clearActiveStrokes();
    },
  });
  const geometryHistory = createGeometryHistory(
    getCommittedState, set, frameOwner, strokeBlocksEdits, prepareHistoryPublication,
    () => history, getActiveLiquifyStroke,
  );
  return createAppState(set, getCommittedState, pageLifecycle, geometryHistory);
});
