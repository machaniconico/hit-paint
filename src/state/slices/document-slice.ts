import type { PaintDocument } from '../../types';
import { createDocument } from '../../core/document';
import { documentToSvg } from '../../io/svg';
import { serializeProject } from '../../io/project';

export interface DocumentSlice {
  doc: PaintDocument;
  newDocument: (w?: number, h?: number, name?: string) => void;
  saveProjectJson: () => string;
  exportSvg: () => string;
}

type DocumentState = DocumentSlice & {
  loadDocument: (doc: PaintDocument) => void;
};
type DocumentGet = () => DocumentState;

interface DocumentSliceDeps {
  initialDocument: PaintDocument;
}

export const createDocumentSlice = (
  get: DocumentGet,
  deps: DocumentSliceDeps,
): DocumentSlice => ({
  doc: deps.initialDocument,
  newDocument: (w = 1280, h = 720, name = '無題') => {
    get().loadDocument(createDocument(w, h, name));
  },
  saveProjectJson: () => serializeProject(get().doc),
  exportSvg: () => documentToSvg(get().doc),
});
