import type { ToolSlice } from './slices/tool-slice';
import type { SelectionSlice } from './slices/selection-slice';
import type { AnimationSlice } from './slices/animation-slice';
import type { LayerSlice } from './slices/layer-slice';
import type { FilterSlice } from './slices/filter-slice';
import type { RasterSlice } from './slices/raster-slice';
import type { EditableLayerSlice } from './slices/editable-layer-slice';
import type { DocumentSlice } from './slices/document-slice';
import type { BookSlice } from './slices/book-slice';
import type {
  Layer, LayerId, PaintDocument, PointerSample, RGBA,
} from '../types';
import type { TextLayerData } from '../text/text-layer';
import type { HistoryDecline } from '../core/history';
import type { ResizeCanvasOptions } from '../core/doc-ops';
import type { ShapeData } from '../vector/shape';
import type { VectorLayerData } from '../vector/vector-layer';
import type { VectorPath } from '../vector/path';
import type { ShapeSideRepair } from '../io/project';

export interface LayerEditDataSnapshot {
  /** Source geometry for callers that hold a pixel snapshot across updates. */
  sourceDims?: { width: number; height: number };
  shapeData?: ShapeData;
  vectorData?: VectorLayerData;
}

export interface AppState extends ToolSlice, SelectionSlice, AnimationSlice, LayerSlice, FilterSlice, RasterSlice, EditableLayerSlice, DocumentSlice, BookSlice {
  pageSession: number;
  /** bump to force canvas redraw after in-place pixel mutation */
  rev: number;
  /**
   * プレビュー専用の更新カウンタ。ライブストロークの coverage 更新のように
   * committed なレイヤー画素を変えない変更だけを通知する。Canvas はこれを購読して
   * オーバーレイだけを再描画し、committed な合成(compositeAuto)は再実行しない。
   */
  previewRev: number;
  selectionRev: number;
  structureRev: number;
  isStroking: boolean;
  canUndo: boolean;
  canRedo: boolean;
  penPath: VectorPath | null;

  // document lifecycle
  loadRepairs: readonly ShapeSideRepair[];
  loadDocument: (doc: PaintDocument) => void;
  loadDocumentAsync: (pending: Promise<PaintDocument | null>) => Promise<boolean>;
  loadProjectJson: (json: string) => void;
  loadBookJson: (json: string) => void;
  loadBookJsonAsync: (pending: Promise<string>) => Promise<boolean>;
  removePage: (pageId: string) => boolean;
  removeAnimFrame: (index: number) => void;

  // painting
  beginStroke: (s: PointerSample) => void;
  extendStroke: (s: PointerSample) => void | 'ignored:staleGesture';
  endStroke: () => void | 'ignored:staleGesture';
  paintActiveLayerMaskDab: (x: number, y: number) => void;
  liquifyDab: (x: number, y: number, dx?: number, dy?: number) => void;
  floodFillAt: (x: number, y: number) => void;
  effectBrushDab: (kind: 'blur' | 'sharpen' | 'dodge' | 'burn', x: number, y: number) => void;

  // layers
  addLayer: () => void;
  removeLayer: (id: LayerId) => void;
  setLayerProps: (id: LayerId, patch: Partial<Layer>) => void;
  cropToSelection: () => void;
  resizeCanvasTo: (w: number, h: number, anchor?: ResizeCanvasOptions['anchor']) => void;
  mergeDown: (id: LayerId) => void;
  addLayerMask: (id: LayerId) => void;
  removeLayerMask: (id: LayerId) => void;

  // history
  historyNotice: { pageId: string; frameId: string } | null;
  undo: () => void | HistoryDecline;
  redo: () => void | HistoryDecline;
  /** record an externally-applied edit (tools/io) for undo */
  commitEdit: (
    label: string,
    layerId: LayerId,
    before: Uint8ClampedArray,
    beforeTextData?: TextLayerData,
    beforeData?: LayerEditDataSnapshot,
  ) => void;
  bump: () => void;
}
