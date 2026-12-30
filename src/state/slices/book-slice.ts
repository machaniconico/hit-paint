import type { PaintBook, PaintDocument } from '../../types';
import { createDocument, registerBookDecoder, uid } from '../../core/document';
import { createPaintBook, deserializePaintBook, isValidPageSize, serializePaintBook } from '../../io/book';

registerBookDecoder(json => deserializePaintBook(json));

export interface BookSlice {
  project: PaintBook;
  saveBookJson: () => string;
  addPage: (options?: { width?: number; height?: number; name?: string }) => string;
  selectPage: (pageId: string) => boolean;
  movePage: (fromIndex: number, toIndex: number) => boolean;
}

type BookState = BookSlice & {
  doc: PaintDocument;
};
type BookSet = (
  update:
    | Partial<BookState>
    | ((state: BookState) => Partial<BookState>),
) => void;
interface BookSliceDeps<State extends BookState> {
  initialDocument: PaintDocument;
  switchActivePage: (
    state: State,
    doc: PaintDocument,
    project: PaintBook,
    preserveTimelines?: boolean,
  ) => void;
}

export const createBookSlice = <State extends BookState>(
  set: BookSet,
  get: () => State,
  deps: BookSliceDeps<State>,
): BookSlice => ({
  project: createPaintBook(deps.initialDocument),
  saveBookJson: () => serializePaintBook(get().project),
  addPage: (options) => {
    const state = get();
    const { project } = state;
    const {
      width = state.doc.width,
      height = state.doc.height,
      name = '無題',
    } = options ?? {};
    if (!isValidPageSize(width, height)) throw new Error('Invalid page dimensions');
    const doc = createDocument(width, height, name, state.doc.dpi);
    while (project.pages.some((page) => page.id === doc.id)) doc.id = uid('doc');
    const nextProject = { ...project, pages: [...project.pages, doc], activePageId: doc.id };
    deps.switchActivePage(state, doc, nextProject, true);
    return doc.id;
  },
  selectPage: (pageId) => {
    const state = get();
    const { project } = state;
    const doc = project.pages.find((page) => page.id === pageId);
    if (!doc) return false;
    if (pageId !== project.activePageId) {
      deps.switchActivePage(state, doc, { ...project, activePageId: pageId }, true);
    }
    return true;
  },
  movePage: (fromIndex, toIndex) => {
    const { project } = get();
    const isIndex = (index: number) => Number.isInteger(index) && index >= 0 && index < project.pages.length;
    if (!isIndex(fromIndex) || !isIndex(toIndex) || fromIndex === toIndex) return false;
    const pages = [...project.pages];
    const [page] = pages.splice(fromIndex, 1);
    pages.splice(toIndex, 0, page);
    set({ project: { ...project, pages } });
    return true;
  },
});

export function withBookPage(project: PaintBook, previous: PaintDocument, doc: PaintDocument): PaintBook {
  return { ...project, pages: project.pages.map((page) => page === previous ? doc : page) };
}
