import type { Timeline } from '../anim/timeline';
import { createPaintBook, deserializePaintBook } from '../io/book';
import { deserializeProject, type ShapeSideRepair } from '../io/project';
import type { PaintBook, PaintDocument } from '../types';
import type { AppState } from './app-state';
import { timelineFromLayers } from './slices/animation-slice';
import { defaultSymmetry } from './slices/tool-slice';
import { committedMaskDocument, type GetAppState, type MaskViews, type PageHistory, type SetAppState } from './state-publication';

let loadRequest = 0;
let workspaceRevision = 0;
export const inactiveTimelines = new Map<string, {
  timeline: Timeline;
  onionSkinEnabled: boolean;
  history: PageHistory;
}>();

export function incrementWorkspaceRevision(): void {
  workspaceRevision += 1;
}

interface PageLifecycleDeps {
  maskViews: MaskViews;
  createPageHistory: () => PageHistory;
  readonly history: PageHistory;
  commitPageHistory: (pageHistory: PageHistory) => void;
}

type PageActions = Pick<AppState,
  'loadDocument' | 'loadDocumentAsync' | 'loadProjectJson' | 'loadBookJson' | 'loadBookJsonAsync' | 'removePage'
>;

export function createPageLifecycle(set: SetAppState, get: GetAppState, deps: PageLifecycleDeps) {
  function switchActivePage(
    state: AppState,
    doc: PaintDocument,
    project: PaintBook,
    preserveTimelines = false,
    loadRepairs?: ShapeSideRepair[],
  ): void {
    const pageState = preserveTimelines ? inactiveTimelines.get(doc.id) : undefined;
    const timeline = pageState?.timeline ?? timelineFromLayers(doc.layers);
    const pageHistory = pageState?.history ?? deps.createPageHistory();
    set({
      doc,
      project,
      pageSession: state.pageSession + 1,
      timeline,
      onionSkinEnabled: pageState?.onionSkinEnabled ?? false,
      symmetry: defaultSymmetry(doc.width, doc.height),
      rev: state.rev + 1,
      isStroking: false,
      historyNotice: null,
      cloneSourceX: null,
      cloneSourceY: null,
      maskEditMode: false,
      penPath: null,
      ...(loadRepairs && { loadRepairs }),
    }, undefined, {
      pageHistory,
      commit: () => {
        if (preserveTimelines) {
          if (project.pages.some((page) => page.id === state.doc.id)) {
            inactiveTimelines.set(state.doc.id, {
              timeline: state.timeline, onionSkinEnabled: state.onionSkinEnabled, history: deps.history,
            });
          }
          inactiveTimelines.delete(doc.id);
        } else {
          inactiveTimelines.clear();
        }
        deps.commitPageHistory(pageHistory);
      },
    });
  }

  async function applyLatestLoad<T>(pending: Promise<T | null>, apply: (value: T) => void): Promise<boolean> {
    const request = ++loadRequest;
    const revision = workspaceRevision;
    const isCurrent = () => request === loadRequest && revision === workspaceRevision;
    let result: T | null;
    try {
      result = await pending;
    } catch (error) {
      if (!isCurrent()) return false;
      throw error;
    }
    if (!isCurrent() || result === null) return false;
    apply(result);
    return true;
  }

  function loadBook(project: PaintBook, loadRepairs: ShapeSideRepair[] = []): void {
    const doc = project.pages.find((page) => page.id === project.activePageId);
    if (!doc) throw new Error('Missing active page');
    switchActivePage(get(), doc, project, false, loadRepairs);
  }

  const actions: PageActions = {
    loadDocument: (doc) => {
      const state = get();
      doc = committedMaskDocument(deps.maskViews, inactiveTimelines, doc);
      switchActivePage(state, doc, createPaintBook(doc), false, []);
    },
    loadDocumentAsync: (pending) => {
      const { loadBookJson, loadDocument } = get();
      return applyLatestLoad(pending, (value) => {
        if (typeof value === 'string') loadBookJson(value);
        else if ('pages' in value) loadBook(value);
        else loadDocument(value);
      });
    },
    loadProjectJson: (json) => {
      loadRequest += 1;
      const loadRepairs: ShapeSideRepair[] = [];
      const doc = deserializeProject(json, (repair) => loadRepairs.push(repair));
      switchActivePage(get(), doc, createPaintBook(doc), false, loadRepairs);
    },
    loadBookJson: (json) => {
      loadRequest += 1;
      const loadRepairs: ShapeSideRepair[] = [];
      loadBook(deserializePaintBook(json, (repair) => loadRepairs.push(repair)), loadRepairs);
    },
    loadBookJsonAsync: (pending) => applyLatestLoad(pending, get().loadBookJson),
    removePage: (pageId) => {
      const state = get();
      const { project } = state;
      if (project.pages.length <= 1) return false;
      const pageIndex = project.pages.findIndex((page) => page.id === pageId);
      if (pageIndex < 0) return false;
      const pages = project.pages.filter((page) => page.id !== pageId);
      if (pageId === project.activePageId) {
        const doc = pages[Math.min(pageIndex, pages.length - 1)];
        switchActivePage(state, doc, { ...project, pages, activePageId: doc.id }, true);
      } else {
        set({ project: { ...project, pages } }, undefined, { commit: () => { inactiveTimelines.delete(pageId); } });
      }
      return true;
    },
  };
  return { actions, switchActivePage };
}
