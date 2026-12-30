import type { Selection } from '../../types';
import type { AppState } from '../app-state';
import type { FrameOwner, GetAppState, SetAppState } from '../state-publication';
import type { createOwnedFrameEdits } from '../owned-frame-edits';
import type { SelectionSlice } from '../selection-contract';
export type { SelectionSlice } from '../selection-contract';
import { SOURCE_DIMS_DECLINED } from '../../core/history';
import { compositeAuto } from '../../core/gpu-compositor';
import { editableRasterLayer } from './layer-slice';
import { pixelsEqual } from '../layer-snapshots';
import { activeLayer, findLayer, uid } from '../../core/document';
import { ellipseMask, rectMask } from '../../tools/marquee';
import { selectionMaskFromColor } from '../../tools/magic-wand';
import { fillRegion } from '../../tools/fill';
import {
  translateSelection,
  selectionFromLayerAlpha,
  cloneSelection,
  combineSelection,
  featherSelection,
  growSelection,
  invertSelection,
  isEmpty,
  selectAll,
  shrinkSelection,
  type SelectionCombineMode,
} from '../../tools/selection-core';

/** Map keyboard modifiers to a selection combine mode (shared by all selection tools). */
export function selectionCombineMode(e: { shiftKey: boolean; altKey: boolean }): SelectionCombineMode {
  if (e.shiftKey) return e.altKey ? 'intersect' : 'add';
  return e.altKey ? 'subtract' : 'replace';
}

export { selectionBounds } from '../selectors/overlay';

// Loaded before publishing quickMaskMode, so pointer samples stay synchronous.
export let quickMask: typeof import('../quick-mask');

// A second toggle cancels the pending request while the chunk loads.
let pendingMask: symbol | undefined;
const maskListeners = new Set<() => void>();

export function isQuickMaskPending() {
  return !!pendingMask;
}

export function subscribeQuickMaskPending(listener: () => void) {
  maskListeners.add(listener);
  return () => maskListeners.delete(listener);
}

function setPendingMask(request?: symbol) {
  pendingMask = request;
  for (const listener of maskListeners) listener();
}

type Edits = ReturnType<typeof createOwnedFrameEdits>;

export function createSelectionSlice(
  set: SetAppState, get: GetAppState, frameOwner: (state: AppState) => FrameOwner | undefined,
  publish: Edits['prepareHistoryPublication'], replace: Edits['replaceOwnedLayer'],
  insertSelectionLayer: SelectionSlice['insertSelectionLayer'],
): SelectionSlice {
  const source = ({ doc, selectionOptions }: AppState) =>
    selectionOptions.wandSampleAllLayers ? compositeAuto(doc).data : activeLayer(doc)?.pixels;

  const activeSelection = ({ doc, quickMaskBuffer }: AppState) => quickMaskBuffer
    ? { width: doc.width, height: doc.height, mask: quickMaskBuffer } : doc.selection;

  async function refine(run: (ops: typeof import('../../tools/selection-ops'), sel: Selection) => void) {
    const { doc, rev, quickMaskMode } = get();
    const ops = await import('../../tools/selection-ops');
    const state = get();
    const sel = activeSelection(state);
    if (state.doc === doc && state.rev === rev && state.quickMaskMode === quickMaskMode && sel) run(ops, sel);
  }

  const expand = (contiguous: boolean) => refine((ops, sel) => {
    const state = get();
    const pixels = source(state);
    const apply = contiguous ? ops.growContiguousColor : ops.expandToSimilarColor;
    if (pixels) state.setSelection(apply(pixels, sel, state.selectionOptions.wandTolerance));
  });

  function setSelection(sel: Selection | null, mode: SelectionCombineMode = 'replace', nudge = false) {
    const state = get();
    if (state.quickMaskBuffer) return quickMask.combine(state, set, sel, mode);
    const before = state.doc.selection;
    if (mode !== 'replace' && (!sel || (!before && mode !== 'add'))) return;
    const next = mode !== 'replace' && before && sel ? combineSelection(before, sel, mode) : sel;
    const after = next && !isEmpty(next) ? next : null;
    const owner = frameOwner(state);
    if (!owner || before?.mask === after?.mask) {
      set({ doc: { ...state.doc, selection: after } });
      return;
    }
    const previous = state.lastSelection;
    const apply = (selection: Selection | null, lastSelection: Selection | null) =>
      publish(set, owner.pageHistory, { doc: { ...get().doc, selection }, lastSelection, historyNotice: null });
    const replay = (selection: Selection | null, last: Selection | null) =>
      owner.space === owner.pageHistory.space ? apply(selection, last) : SOURCE_DIMS_DECLINED;
    const last = before ?? previous;
    owner.pageHistory.push({
      label: '選択範囲', mergeKey: nudge ? 'nudge' : undefined, ownerFrame: owner.frameId,
      undo: () => replay(before, previous), redo: () => replay(after, last),
    }, apply(after, last));
  }

  return {
    quickMaskMode: false,
    quickMaskBuffer: null,
    toggleQuickMaskMode: async () => {
      const { doc } = get();
      if (!quickMask) {
        if (pendingMask) return setPendingMask();
        const request = Symbol();
        setPendingMask(request);
        try {
          quickMask = await import('../quick-mask');
          if (pendingMask !== request) return;
        } finally {
          if (pendingMask === request) setPendingMask();
        }
      }
      if (doc === get().doc && !get().isStroking) quickMask.toggle(get(), set);
    },
    selectionOptions: {
      quickSize: 30, magneticWidth: 10, magneticContrast: 15, magneticInterval: 12,
      mode: 'replace', feather: 0, antiAlias: false, marqueeStyle: 'normal',
      fixedWidth: 100, fixedHeight: 100, ratioWidth: 1, ratioHeight: 1,
      wandTolerance: 32, wandContiguous: true, wandSampleAllLayers: false, wandSampleSize: 1,
    },
    showSelectionOverlay: true,
    lastSelection: null,
    setSelectionOptions: patch => set({ selectionOptions: { ...get().selectionOptions, ...patch } }),
    toggleSelectionOverlay: () => set({ showSelectionOverlay: !get().showSelectionOverlay }),
    reselect: () => {
      const { lastSelection, doc, setSelection } = get();
      if (lastSelection?.width === doc.width && lastSelection.height === doc.height) setSelection(lastSelection);
    },
    nudgeSelection: (dx, dy) => {
      const sel = activeSelection(get());
      if (sel && (dx || dy)) setSelection(translateSelection(sel, dx, dy), 'replace', true);
    },
    smoothSelectionBy: px => refine((ops, sel) => get().setSelection(ops.smoothSelection(sel, px))),
    borderSelectionBy: px => refine((ops, sel) => get().setSelection(ops.borderSelection(sel, px))),
    selectSimilar: () => expand(false),
    expandColorSelection: () => expand(true),
    selectFromLayerAlpha: (id, mode) => {
      const { doc } = get();
      const pixels = findLayer(doc, id)?.pixels;
      if (pixels) get().setSelection(selectionFromLayerAlpha(pixels, doc.width, doc.height), mode);
    },
    saveSelection: (name, id, mode = 'replace') => {
      const { doc, isStroking } = get();
      const { selection, savedSelections = [] } = doc;
      if (!selection || isStroking || !name.trim()) return;
      const previous = savedSelections.find(s => s.id === id);
      if (id && !previous) return;
      const next = { ...(previous ? combineSelection(previous, selection, mode) : cloneSelection(selection)),
        name: name.trim(), id: id || uid('selection') };
      set({ doc: { ...doc, savedSelections: previous
        ? savedSelections.map(s => s === previous ? next : s) : [...savedSelections, next] } });
    },
    loadSelection: (id, mode, invert) => {
      const { doc, isStroking } = get();
      const saved = doc.savedSelections?.find(s => s.id === id);
      if (!isStroking && saved && saved.width === doc.width && saved.height === doc.height) {
        setSelection(invert ? invertSelection(saved) : cloneSelection(saved), mode);
      }
    },
    deleteSavedSelection: id => {
      const { doc, isStroking } = get();
      if (!isStroking) set({ doc: { ...doc, savedSelections: doc.savedSelections?.filter(s => s.id !== id) } });
    },
    insertSelectionLayer,
    createMaskFromSelection: (reveal, sel = get().doc.selection ?? undefined) => {
      const state = get();
      const owner = frameOwner(state);
      const layer = activeLayer(state.doc);
      if (!owner || !layer || layer.locked || !sel || state.isStroking) return;
      const before = layer.mask?.slice();
      const after = reveal ? sel.mask.slice() : invertSelection(sel).mask;
      if (pixelsEqual(before, after)) return;
      const apply = (mask?: Uint8ClampedArray) =>
        replace(get, set, owner, layer.id, current => ({ ...current, mask: mask?.slice() }));
      const publication = apply(after);
      if (typeof publication === 'object') owner.pageHistory.push({
        label: '選択範囲からマスクを作成', ownerFrame: owner.frameId, undo: () => apply(before), redo: () => apply(after),
      }, publication);
    },
    strokeSelection: (width, color, location) => refine((ops, sel) => {
      const state = get();
      const layer = editableRasterLayer(state.doc);
      if (!layer || state.quickMaskMode || state.isStroking) return;
      const before = layer.pixels.slice();
      ops.strokeSelectionMask(layer.pixels, state.doc.width, state.doc.height, sel, width, color, location);
      if (!pixelsEqual(before, layer.pixels)) state.commitEdit('境界線を描く', layer.id, before);
    }),
    setSelection,
    selectRect: (bounds, mode = get().selectionOptions.mode) => {
      const { doc } = get();
      const mask = rectMask(doc.width, doc.height, {
        x: bounds.x,
        y: bounds.y,
        rw: bounds.w,
        rh: bounds.h,
      }, get().selectionOptions);
      get().setSelection({ mask, width: doc.width, height: doc.height }, mode);
    },
    selectEllipse: (bounds, mode = get().selectionOptions.mode) => {
      const { doc } = get();
      const mask = ellipseMask(doc.width, doc.height, {
        cx: bounds.x + bounds.w / 2,
        cy: bounds.y + bounds.h / 2,
        rx: Math.abs(bounds.w) / 2,
        ry: Math.abs(bounds.h) / 2,
      }, get().selectionOptions);
      get().setSelection({ mask, width: doc.width, height: doc.height }, mode);
    },
    magicWandSelectAt: (x, y, tolerance, contiguous, mode) => {
      const state = get();
      const { doc: { width, height }, selectionOptions: o } = state;
      const pixels = source(state);
      if (!pixels) return;
      const mask = selectionMaskFromColor(pixels, width, height, Math.floor(x), Math.floor(y), {
        tolerance: tolerance ?? o.wandTolerance, contiguous: contiguous ?? o.wandContiguous,
        sampleSize: o.wandSampleSize, antiAlias: o.antiAlias,
      });
      const sel = { mask, width, height };
      state.setSelection(o.feather ? featherSelection(sel, o.feather) : sel, mode ?? o.mode);
    },
    selectAllArea: () => {
      const { doc } = get();
      get().setSelection(selectAll(doc.width, doc.height));
    },
    invertSelectionArea: () => {
      const sel = activeSelection(get());
      if (!sel) { get().selectAllArea(); return; }
      get().setSelection(invertSelection(sel));
    },
    clearSelection: () => get().setSelection(null),
    growSelectionBy: (px) => {
      const sel = activeSelection(get());
      if (!sel) return;
      get().setSelection(growSelection(sel, px));
    },
    shrinkSelectionBy: (px) => {
      const sel = activeSelection(get());
      if (!sel) return;
      get().setSelection(shrinkSelection(sel, px));
    },
    featherSelectionBy: (px) => {
      const sel = activeSelection(get());
      if (!sel) return;
      get().setSelection(featherSelection(sel, px));
    },
    fillSelectionWithPrimary: () => {
      if (get().quickMaskMode) return quickMask.fill(get(), set);
      const { doc, primary } = get();
      const layer = activeLayer(doc);
      if (!layer?.pixels || layer.locked) return;
      const before = layer.pixels.slice();
      fillRegion(layer.pixels, doc.width, doc.height, primary, doc.selection?.mask ?? null);
      get().commitEdit('選択範囲を塗りつぶし', layer.id, before);
    },
  };
}
