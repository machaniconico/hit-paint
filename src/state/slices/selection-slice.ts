import type { LayerId, PaintDocument, RGBA, Selection } from '../../types';
import { activeLayer } from '../../core/document';
import { ellipseMask, rectMask } from '../../tools/marquee';
import { selectionMaskFromColor } from '../../tools/magic-wand';
import { fillRegion } from '../../tools/fill';
import {
  combineSelection,
  featherSelection,
  growSelection,
  invertSelection,
  selectAll,
  shrinkSelection,
  type SelectionCombineMode,
} from '../../tools/selection';

/** Map keyboard modifiers to a selection combine mode (shared by all selection tools). */
export function selectionCombineMode(e: { shiftKey: boolean; altKey: boolean }): SelectionCombineMode {
  if (e.shiftKey) return e.altKey ? 'intersect' : 'add';
  return e.altKey ? 'subtract' : 'replace';
}

export function selectionBounds(selection: Selection): { x: number; y: number; w: number; h: number } | null {
  let minX = selection.width;
  let minY = selection.height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < selection.height; y += 1) {
    for (let x = 0; x < selection.width; x += 1) {
      if (selection.mask[y * selection.width + x] === 0) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < 0 || maxY < 0) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

export interface SelectionSlice {
  // selection
  setSelection: (sel: Selection | null, mode?: SelectionCombineMode) => void;
  selectRect: (bounds: { x: number; y: number; w: number; h: number }, mode?: SelectionCombineMode) => void;
  selectEllipse: (bounds: { x: number; y: number; w: number; h: number }, mode?: SelectionCombineMode) => void;
  magicWandSelectAt: (
    x: number,
    y: number,
    tolerance: number,
    contiguous: boolean,
    mode?: SelectionCombineMode,
  ) => void;
  selectAllArea: () => void;
  invertSelectionArea: () => void;
  clearSelection: () => void;
  growSelectionBy: (px: number) => void;
  shrinkSelectionBy: (px: number) => void;
  featherSelectionBy: (px: number) => void;
  fillSelectionWithPrimary: () => void;
}

type SelectionState = SelectionSlice & {
  doc: PaintDocument;
  primary: RGBA;
  commitEdit: (label: string, layerId: LayerId, before: Uint8ClampedArray) => void;
};
type SelectionSet = (
  update:
    | Partial<SelectionState>
    | ((state: SelectionState) => Partial<SelectionState>),
) => void;
type SelectionGet = () => SelectionState;

export const createSelectionSlice = (set: SelectionSet, get: SelectionGet): SelectionSlice => ({
  setSelection: (sel, mode = 'replace') => {
    const { doc } = get();
    if (mode !== 'replace' && !sel) return;
    if (mode === 'replace') {
      set({ doc: { ...doc, selection: sel } });
      return;
    }
    if (!doc.selection) {
      if (mode !== 'add') return;
      set({ doc: { ...doc, selection: sel } });
      return;
    }
    const next = combineSelection(doc.selection, sel!, mode);
    set({ doc: { ...doc, selection: next } });
  },
  selectRect: (bounds, mode = 'replace') => {
    const { doc } = get();
    const mask = rectMask(doc.width, doc.height, {
      x: bounds.x,
      y: bounds.y,
      rw: bounds.w,
      rh: bounds.h,
    });
    get().setSelection({ mask, width: doc.width, height: doc.height }, mode);
  },
  selectEllipse: (bounds, mode = 'replace') => {
    const { doc } = get();
    const mask = ellipseMask(doc.width, doc.height, {
      cx: bounds.x + bounds.w / 2,
      cy: bounds.y + bounds.h / 2,
      rx: Math.abs(bounds.w) / 2,
      ry: Math.abs(bounds.h) / 2,
    });
    get().setSelection({ mask, width: doc.width, height: doc.height }, mode);
  },
  magicWandSelectAt: (x, y, tolerance, contiguous, mode = 'replace') => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels) return;

    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const mask = selectionMaskFromColor(layer.pixels, doc.width, doc.height, ix, iy, { tolerance, contiguous });
    get().setSelection({ mask, width: doc.width, height: doc.height }, mode);
  },
  selectAllArea: () => {
    const { doc } = get();
    get().setSelection(selectAll(doc.width, doc.height));
  },
  invertSelectionArea: () => {
    const { doc } = get();
    if (!doc.selection) { get().selectAllArea(); return; }
    get().setSelection(invertSelection(doc.selection));
  },
  clearSelection: () => get().setSelection(null),
  growSelectionBy: (px) => {
    const { doc } = get();
    if (!doc.selection) return;
    get().setSelection(growSelection(doc.selection, px));
  },
  shrinkSelectionBy: (px) => {
    const { doc } = get();
    if (!doc.selection) return;
    get().setSelection(shrinkSelection(doc.selection, px));
  },
  featherSelectionBy: (px) => {
    const { doc } = get();
    if (!doc.selection) return;
    get().setSelection(featherSelection(doc.selection, px));
  },
  fillSelectionWithPrimary: () => {
    const { doc, primary } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || layer.locked) return;
    const before = layer.pixels.slice();
    fillRegion(layer.pixels, doc.width, doc.height, primary, doc.selection?.mask ?? null);
    get().commitEdit('選択範囲を塗りつぶし', layer.id, before);
  },
});
