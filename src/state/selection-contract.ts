import type { Layer, LayerId, RGBA, Selection, SelectionToolOptions } from '../types';
import type { StrokeLocation } from '../tools/selection-ops';
import type { SelectionCombineMode } from '../tools/selection-core';

export interface SelectionSlice {
  quickMaskMode: boolean;
  quickMaskBuffer: Uint8ClampedArray | null;
  toggleQuickMaskMode: () => Promise<void>;
  selectionOptions: SelectionToolOptions;
  showSelectionOverlay: boolean;
  lastSelection: Selection | null;
  setSelectionOptions: (options: Partial<SelectionToolOptions>) => void;
  toggleSelectionOverlay: () => void;
  reselect: () => void;
  nudgeSelection: (dx: number, dy: number) => void;
  smoothSelectionBy: (px: number) => Promise<void>;
  borderSelectionBy: (px: number) => Promise<void>;
  selectSimilar: () => Promise<void>;
  expandColorSelection: () => Promise<void>;
  selectFromLayerAlpha: (id: LayerId, mode?: SelectionCombineMode) => void;
  saveSelection: (name: string, channelId?: string, mode?: SelectionCombineMode) => void;
  loadSelection: (channelId: string, mode?: SelectionCombineMode, invert?: boolean) => void;
  deleteSavedSelection: (channelId: string) => void;
  insertSelectionLayer: (layer: Layer) => void;
  createMaskFromSelection: (reveal: boolean, selection?: Selection) => void;
  strokeSelection: (width: number, color: RGBA, location: StrokeLocation) => Promise<void>;
  setSelection: (sel: Selection | null, mode?: SelectionCombineMode) => void;
  selectRect: (bounds: { x: number; y: number; w: number; h: number }, mode?: SelectionCombineMode) => void;
  selectEllipse: (bounds: { x: number; y: number; w: number; h: number }, mode?: SelectionCombineMode) => void;
  magicWandSelectAt: (
    x: number,
    y: number,
    tolerance?: number,
    contiguous?: boolean,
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

export interface ClipboardSlice {
  copySelection: () => Promise<void>;
  copyMergedSelection: () => Promise<void>;
  cutSelection: () => Promise<void>;
  pasteSelection: () => Promise<void>;
  duplicateSelectionToLayer: () => Promise<void>;
  cutSelectionToLayer: () => Promise<void>;
  deleteSelectionPixels: () => Promise<void>;
}

export type Clip = { pixels: Uint8ClampedArray; width: number; height: number };
export type InsertSelection = (label: string, layer: Layer, cut?: {
  before: Uint8ClampedArray; after: Uint8ClampedArray;
}) => void;

