import type { ClipboardSlice, SelectionSlice } from './selection-contract';
import type { ToolSlice } from './slices/tool-slice';
import type { AnimationSlice } from './slices/animation-slice';
import type { LayerSlice } from './slices/layer-slice';
import type { FilterSlice } from './slices/filter-slice';
import type { RasterSlice } from './slices/raster-slice';
import type { EditableLayerSlice } from './slices/editable-layer-slice';
import type { DocumentSlice } from './slices/document-slice';
import type { BookSlice } from './slices/book-slice';
import type { HistoryEditSnapshot, HistorySlice } from './slices/history-slice';
import type {
  Layer, LayerId, PaintBook, PaintDocument, PointerSample, RGBA,
} from '../types';
import type { VectorPath } from '../vector/path';
import type { ShapeSideRepair } from '../io/project';

export type LayerEditDataSnapshot = HistoryEditSnapshot;

import type { SoftProofSettings, SoftProofFlags, SoftProofSummary, SoftProofTarget } from '../types';
import type { SoftProofIccProfile } from '../color/soft-proof-icc';

export interface SoftProofState extends SoftProofSettings, SoftProofFlags {
  readonly customIcc: SoftProofIccProfile | null
  readonly customIccName: string | null
  readonly revision: number
}
export interface SoftProofFrameKey {
  readonly pageSession: number
  readonly docId: string
  readonly frameId: string | undefined
  readonly rev: number
  readonly previewRev: number
  readonly proofRevision: number
}
export type SoftProofPreview =
  | { readonly kind: 'off' }
  | { readonly kind: 'pending' | 'unavailable'; readonly key: SoftProofFrameKey }
  | { readonly kind: 'ready'; readonly key: SoftProofFrameKey
      readonly target: SoftProofTarget; readonly summary: SoftProofSummary }

export interface SoftProofSlice {
  softProof: SoftProofState
  softProofPreview: SoftProofPreview
  setSoftProofSettings(patch: Partial<SoftProofSettings>): void
  setSoftProofFlags(patch: Partial<SoftProofFlags>): void
  toggleSoftProof(): void
  setSoftProofCustomIcc(profile: SoftProofIccProfile | null): void
  publishSoftProofPreview(preview: SoftProofPreview): void
}

export interface AppState extends SoftProofSlice, ToolSlice, SelectionSlice, ClipboardSlice, AnimationSlice, LayerSlice, FilterSlice, RasterSlice, EditableLayerSlice, DocumentSlice, BookSlice, HistorySlice<LayerEditDataSnapshot> {
  pageSession: number;
  /** bump to force canvas redraw after in-place pixel mutation */
  rev: number;
  /**
   * プレビュー専用の更新カウンタ。ライブストロークの coverage や quickMaskBuffer の更新のように
   * committed なレイヤー画素を変えない変更だけを通知する。Canvas はこれを購読して
   * オーバーレイだけを再描画し、committed な合成(compositeAuto)は再実行しない。
   */
  previewRev: number;
  selectionRev: number;
  structureRev: number;
  isStroking: boolean;
  penPath: VectorPath | null;

  // document lifecycle
  loadRepairs: readonly ShapeSideRepair[];
  loadDocument: (doc: PaintDocument) => void;
  loadDocumentAsync: (pending: Promise<PaintDocument | PaintBook | string | null>) => Promise<boolean>;
  loadProjectJson: (json: string) => void;
  loadBookJson: (json: string) => void;
  loadBookJsonAsync: (pending: Promise<string>, canApply?: () => boolean) => Promise<boolean>;
  removePage: (pageId: string) => boolean;
  removeAnimFrame: (index: number) => void;
  commitStoryBook: (previous: PaintBook, updated: PaintBook) => boolean;

  // painting
  beginStroke: (s: PointerSample) => void;
  extendStroke: (s: PointerSample | readonly PointerSample[]) => void | 'ignored:staleGesture';
  endStroke: () => void | 'ignored:staleGesture';
  paintActiveLayerMaskDab: (x: number, y: number) => void;
  liquifyDab: (x: number, y: number, dx?: number, dy?: number) => void;
  floodFillAt: (x: number, y: number) => void;
  effectBrushDab: (kind: 'blur' | 'sharpen' | 'dodge' | 'burn', x: number, y: number) => void;

  // layers
  addLayer: () => void;
  removeLayer: (id: LayerId) => void;
  setLayerProps: (id: LayerId, patch: Partial<Layer>) => void;
  removeLayerMask: (id: LayerId) => void;
}
