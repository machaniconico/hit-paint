import type { PaintDocument } from '../../types';
import { createDocument } from '../../core/document';
import { documentToSvg } from '../../io/svg';
import { serializeProject } from '../../io/project';
import { isValidPageSize } from '../../io/book';
import type { ResizeCanvasOptions } from '../../core/doc-ops';
import { selectionBounds } from '../selectors/overlay';

export interface DocumentSlice {
  doc: PaintDocument;
  newDocument: (w?: number, h?: number, name?: string) => void;
  saveProjectJson: () => string;
  exportSvg: () => string;
  cropToSelection: () => void;
  resizeCanvasTo: (w: number, h: number, anchor?: ResizeCanvasOptions['anchor']) => void;
}

type DocumentState = DocumentSlice & {
  loadDocument: (doc: PaintDocument) => void;
};
type DocumentGet = () => DocumentState;

interface DocumentSliceDeps {
  initialDocument: PaintDocument;
  changeDocumentDimensions: (
    label: string,
    width: number,
    height: number,
    dx: number,
    dy: number,
  ) => void;
}

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 720;

export function isValidNewDocumentSize(width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT): boolean {
  return isValidPageSize(width, height);
}

export const createDocumentSlice = (
  get: DocumentGet,
  deps: DocumentSliceDeps,
): DocumentSlice => ({
  doc: deps.initialDocument,
  newDocument: (w = DEFAULT_WIDTH, h = DEFAULT_HEIGHT, name = '無題') => {
    get().loadDocument(createDocument(w, h, name));
  },
  saveProjectJson: () => serializeProject(get().doc),
  exportSvg: () => documentToSvg(get().doc),
  cropToSelection: () => {
    const { doc } = get();
    if (!doc.selection) return;

    const bounds = selectionBounds(doc.selection);
    if (!bounds || !isValidPageSize(bounds.w, bounds.h)) return;

    deps.changeDocumentDimensions('選択範囲でクロップ', bounds.w, bounds.h, -bounds.x, -bounds.y);
  },
  resizeCanvasTo: (w, h, anchor) => {
    const { doc } = get();
    const width = Math.trunc(w);
    const height = Math.trunc(h);
    if (!isValidPageSize(width, height) || (width === doc.width && height === doc.height)) return;

    const x = anchor === 'center' ? Math.floor((width - doc.width) / 2) : 0;
    const y = anchor === 'center' ? Math.floor((height - doc.height) / 2) : 0;
    deps.changeDocumentDimensions('キャンバスサイズ変更', width, height, x, y);
  },
});
