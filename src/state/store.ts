import { createSoftProofSlice } from './slices/soft-proof-slice';
import { createClipboardSlice } from './slices/clipboard-slice';
import { createToolSlice } from './slices/tool-slice';
import { createSelectionSlice, quickMask } from './slices/selection-slice';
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
import {
  createDocument, findLayer,
} from '../core/document';
import { History } from '../core/history';
import { blurDab, burnDab, dodgeDab, sharpenDab } from '../engine/effect-brush';
import {
  StoreStrokeEngine as StoreStrokeEngineBase, type StrokeEngineArgs,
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
  constructor(...args: StrokeEngineArgs) {
    args[8] ??= readPreviewDocumentSize;
    super(...args);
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
  ...createSoftProofSlice(set),
  ...createToolSlice(set, get),
  ...createSelectionSlice(set, get, frameOwner, prepareHistoryPublication, replaceOwnedLayer, layer => {
    const owner = frameOwner(get());
    if (owner) insertLayer(get, set, layer.name, layer, owner, {});
  }),
  ...createClipboardSlice(get, (label, layer, cut) => {
    const owner = frameOwner(get());
    if (owner) insertLayer(get, set, label, layer, owner, { cut });
  }),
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
    replayDraft: (state, redo) => quickMask.replay(state, set, redo),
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
  floodFillAt: (x, y) => get().quickMaskMode ? quickMask.fill(get(), set, x, y) : floodFillRaster(get(), x, y, (layer, pixels) => {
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

let lifecycle!: ReturnType<typeof createPageLifecycle>;

export const useStore = Object.assign(create<AppState>((baseSet, get, api) => {
  const set = setActiveDocument(baseSet, get, {
    committedMaskState,
    inactiveTimelines,
    maskViews,
    get history() { return history; },
    get activeMaskStroke() { return activeMaskStroke; },
    set activeMaskStroke(stroke) { activeMaskStroke = stroke; },
    get maskSource() { return maskSource; },
    set maskSource(source) { maskSource = source; },
    get draftHistory() { return quickMask; },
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
  lifecycle = pageLifecycle;
  return createAppState(set, getCommittedState, pageLifecycle, geometryHistory);
}), {
  loadBook: lifecycle.loadBook,
  captureWorkspaceSession: lifecycle.captureWorkspaceSession,
  restoreWorkspaceSession: lifecycle.restoreWorkspaceSession,
  withRollback,
  /** withRollback の開始時に呼ばれ、例外時(ロールバックの setState の後)に呼ぶ復元関数を返す hook を登録する。 */
  onRollback: (hook: () => () => void) => {
    rollbackHooks.add(hook);
    return () => { rollbackHooks.delete(hook); };
  },
});

const rollbackHooks = new Set<() => () => void>();
const copyHistory = (h: PageHistory) => Object.entries(h).map(([k, v]) => [k, Array.isArray(v) ? v.slice() : k === 'maskOwners' ? { ...v } : v]);

/**
 * fn が例外を投げたら、doc・ブック(ページ構成・表示中のページ)・pageSession・タイムライン・全ページの履歴の実体
 * (Undo/Redo の両スタック・clock 等。非表示ページの分も)・Undo/Redo の可否と、onRollback の登録先(タイムラプス等)を
 * 開始前へ戻して投げ直す。fn の中でページが切り替わっても整合的に戻す。
 * AppState のキーやモジュールの export を増やさないよう useStore.withRollback として公開する。
 */
function withRollback<T>(fn: () => T): T {
  const h = history;
  const { rev, structureRev, selectionRev, previewRev, ...previous } = useStore.getState();
  const { doc, project, timeline } = previous;
  const restoreDraft = previous.quickMaskMode ? quickMask.captureDraft() : undefined;
  const pages = [...inactiveTimelines];
  // past/future は push/splice で書き換わるので写す。PageHistory の maskOwners も同様。
  const saved = [h, ...pages.map(([, page]) => page.history)].map((p) => [p, Object.fromEntries(copyHistory(p)) as PageHistory] as const);
  // 画素・マスクは配列ごと書き換わるので中身を写す(同じ配列は 1 回だけ)。
  const px = new Map<Uint8ClampedArray, Uint8ClampedArray>();
  if (previous.quickMaskBuffer) px.set(previous.quickMaskBuffer, previous.quickMaskBuffer.slice());
  for (const l of [doc, ...project.pages, ...timeline.frames, ...pages.flatMap(([, p]) => p.timeline.frames)].flatMap((d) => d.layers)) {
    for (const a of [l.pixels, l.mask]) if (a && !px.has(a)) px.set(a, a.slice());
  }
  const restores = [...rollbackHooks].map((hook) => hook());
  // 履歴がフレームを忘れた分(リサイズの範囲外画素等)も戻せるよう記録する。入れ子では外側と共有する。
  const outer = History.journal;
  const journal = History.journal = outer ?? [];
  const mark = journal.length;
  try {
    return fn();
  } catch (error) {
    // 通知や restores 中に購読者が書き換えても残らないよう、通知の前後で戻す。
    const undo = () => {
      // 保存した配列を渡すと購読者の push が保存側に残るので、毎回写して渡す。
      for (const [p, copy] of saved) Object.assign(p, Object.fromEntries(copyHistory(copy)));
      restoreDraft?.();
      history = h;
      inactiveTimelines.clear();
      for (const [id, page] of pages) inactiveTimelines.set(id, page);
      for (const [a, copy] of px) a.set(copy);
      for (const f of journal.splice(mark).reverse()) f();
    };
    undo();
    // rev は戻さず進める。戻すと途中で使った値を後の編集が再利用し、rev で記録を間引くタイムラプス等が
    // 別内容を同じ版とみなす。structureRev は set が差分から進める(戻せない)。どちらも再描画の合図になる。
    // 購読者の例外で残りの復元を飛ばさず、元の例外を投げ直す。
    for (const f of [() => useStore.setState({
      ...previous, rev: useStore.getState().rev + 1,
    }), ...restores]) try { f(); } catch { /* 元の例外を優先 */ }
    undo();
    // 購読者が足したレイヤー等も、再通知せずストア状態ごと開始前へ戻す。
    Object.assign(useStore.getState(), previous);
    throw error;
  } finally {
    History.journal = outer;
  }
}
