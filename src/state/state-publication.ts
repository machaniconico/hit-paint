import { syncProofPreview } from './slices/soft-proof-slice';
import type { StoreApi } from 'zustand';
import type { Timeline } from '../anim/timeline';
import { findLayer } from '../core/document';
import type { Command, History } from '../core/history';
import { markPixelsChanged } from '../core/pixel-revisions';
import type { Layer, LayerId, PaintBook, PaintDocument } from '../types';
import type { AppState } from './app-state';
import { setDirtyRectHint, type DirtyRect } from './dirty-rect-hint';
import { withLayerPatch } from './layer-snapshots';
import { selectionChanged, structureChanged } from './revision-counters';
import { withBookPage } from './slices/book-slice';
import { invalidateStrokeDestination } from './snapshot-timer';

// Shared owner identity survives canonical buffer copies, but never retains history.
interface MaskIdentity { key: string; deleted?: true }
export type MaskViews = WeakMap<Uint8ClampedArray, {
  mask: Layer['mask']; width: number; height: number; owner: MaskIdentity;
}>;
export type PageHistory = History & { maskOwners: Record<string, MaskIdentity>; space: object };
export type MaskSource = { doc: PaintDocument; project: PaintBook; state?: AppState };
type InactiveTimelines = ReadonlyMap<string, { timeline: Timeline }>;

export interface FrameOwner {
  pageId: string;
  frameId: string;
  pageHistory: PageHistory;
  space?: object;
  width: number;
  height: number;
}

export interface MaskStroke extends FrameOwner {
  pageSession: number;
  layerId: LayerId;
  mask: Layer['mask'];
  pending?: { mask: Uint8ClampedArray; commands: Command[] };
}

export type GetAppState = StoreApi<AppState>['getState'];
export interface StoreStage {
  pageHistory?: PageHistory;
  space?: object;
  commit?: () => void;
  mask?: MaskStroke | null;
  dirtyRect?: { layerId: LayerId; rect: DirtyRect };
}
export type SetAppState = (
  update: Parameters<StoreApi<AppState>['setState']>[0],
  replace?: boolean,
  stage?: StoreStage,
) => void;

interface PublicationSidecars {
  committedMaskState: (state: AppState) => AppState;
  inactiveTimelines: InactiveTimelines;
  maskViews: MaskViews;
  readonly history: PageHistory;
  readonly draftHistory: { flags(): ReturnType<typeof historyFlags>; reset(): void };
  activeMaskStroke: MaskStroke | false | null;
  maskSource: MaskSource | undefined;
  incrementWorkspaceRevision: () => void;
  clearParkedSnapshot: () => void;
  clearActiveStrokes: () => void;
}

export function focusedFrameId(timeline: Timeline): string | undefined {
  return timeline.frames[timeline.currentIndex]?.id;
}

export function historyFlags(pageHistory: History, timeline: Timeline) {
  const frameId = focusedFrameId(timeline);
  return { canUndo: frameId !== undefined && pageHistory.canUndo(frameId), canRedo: pageHistory.canRedo() };
}

export function sameDimensions(a: { width: number; height: number }, b: { width: number; height: number }): boolean {
  return a.width === b.width && a.height === b.height;
}

export function matchesFrame(doc: PaintDocument, timeline: Timeline, owner: FrameOwner, pageHistory: PageHistory): boolean {
  return doc.id === owner.pageId && pageHistory === owner.pageHistory
    && focusedFrameId(timeline) === owner.frameId
    && sameDimensions(doc, owner);
}

// Keep the legacy document field and the active book page in sync in one
// update, including changes made through the public Zustand setter.
const WORKSPACE_REVISION_KEYS = ['rev', 'previewRev', 'isStroking', 'timeline', 'penPath'] as const;

// Frame IDs survive page round trips; an inactive page keeps its focused frame.
export function maskOwner(
  inactiveTimelines: InactiveTimelines, state: AppState, doc: PaintDocument, layerId: LayerId,
): string {
  const timeline = doc === state.doc ? state.timeline : inactiveTimelines.get(doc.id)?.timeline;
  return JSON.stringify([state.project.id, doc.id, timeline && focusedFrameId(timeline), layerId]);
}

// Raw replacement honors the captured geometry, but keeps intentional deletion
// and genuine current-owner masks. Explicit loads restore the snapshot itself.
export function committedMaskDocument(
  maskViews: MaskViews, inactiveTimelines: InactiveTimelines, doc: PaintDocument, state?: AppState, bookId?: string,
): PaintDocument {
  const source = state && state.project.id === bookId && state.project.pages.find((page) => page.id === doc.id);
  if (doc === source) return doc;
  let clean = doc;
  for (const layer of doc.layers) {
    const view = layer.mask && maskViews.get(layer.mask);
    if (view) {
      const { mask: original, owner } = view;
      const deleted = state && owner.deleted;
      const current = state && source && sameDimensions(source, view)
        && maskOwner(inactiveTimelines, state, source, layer.id) === owner.key && findLayer(source, layer.id);
      const mask = !deleted && sameDimensions(doc, view)
        ? current ? current.mask : original : undefined;
      clean = withLayerPatch(clean, layer, { mask });
    }
  }
  return clean;
}

export function setActiveDocument(
  baseSet: StoreApi<AppState>['setState'], getPublished: GetAppState, sidecars: PublicationSidecars,
): SetAppState {
  const { committedMaskState, inactiveTimelines, maskViews } = sidecars;
  function deriveRevisions(assigned: AppState): AppState {
    // A public updater can publish synchronously before returning its patch.
    const before = getPublished();
    assigned.selectionRev = before.selectionRev + (selectionChanged(before.doc.selection, assigned.doc.selection) ? 1 : 0);
    assigned.structureRev = before.structureRev + (structureChanged(before, assigned) ? 1 : 0);
    return assigned;
  }
  return (update, replace, stage) => baseSet((raw) => {
    const state = committedMaskState(raw);
    const patch = typeof update === 'function' ? update(state) : update;
    if (patch === state || patch === raw) {
      return raw === getPublished() ? raw : deriveRevisions({ ...raw });
    }

    const space = stage?.space;
    const stamped = stage?.mask;
    let mask = stamped === undefined ? sidecars.activeMaskStroke : stamped;
    let next = patch;
    let project = patch.project ?? state.project;
    let doc = patch.doc;
    // Store actions can also receive rendered previews, including retired references.
    // Normalize replacements before staging the next preview, leaving preview-only updates alone.
    if (doc) doc = committedMaskDocument(maskViews, inactiveTimelines, doc, state, project.id);
    if (patch.project) {
      for (const page of project.pages) {
        const clean = committedMaskDocument(maskViews, inactiveTimelines, page, state, project.id);
        if (clean !== page) project = withBookPage(project, page, clean);
      }
    }
    if (doc || patch.project || sidecars.maskSource || (mask && mask.pending)) {
      const activePage = project.pages.find((page) => page.id === project.activePageId);
      if (!activePage) throw new Error('Missing active page');
      doc ??= activePage;
      // Structural history snapshots may predate the current per-page preset.
      if ((patch.pageSession ?? state.pageSession) === state.pageSession && doc.id === state.doc.id
        && !patch.softProof && doc.softProofSettings !== state.doc.softProofSettings) {
        doc = { ...doc, softProofSettings: state.doc.softProofSettings };
      }
      if (doc !== activePage) {
        const { id } = doc;
        if (id !== activePage.id && project.pages.some((page) => page.id === id)) {
          throw new Error('Duplicate page ID');
        }
        project = { ...withBookPage(project, activePage, doc), activePageId: id };
      }
      next = { ...patch, doc, project };
    }
    doc ??= state.doc;

    if (next.lastSelection === undefined && (space || (next.pageSession ?? state.pageSession) !== state.pageSession)) {
      next = { ...next, lastSelection: null };
    }
    const stagedHistory = stage?.pageHistory;
    const pageHistory = stagedHistory ?? sidecars.history;
    const timeline = next.timeline ?? state.timeline;
    if (state.quickMaskMode && (space || (next.pageSession ?? state.pageSession) !== state.pageSession
      || focusedFrameId(timeline) !== focusedFrameId(state.timeline))) {
      next = { ...next, quickMaskMode: false, quickMaskBuffer: null, isStroking: false };
    }
    let source: MaskSource | undefined;
    if (mask) {
      const layer = findLayer(doc, mask.layerId);
      if (space || (next.pageSession ?? state.pageSession) !== mask.pageSession || project.id !== state.project.id
        || !matchesFrame(doc, timeline, mask, pageHistory) || !layer || layer.mask !== mask.mask) {
        mask = false;
        next = { ...next, isStroking: false, previewRev: state.previewRev + 1 };
      } else if (mask.pending) {
        const pendingMask = mask.pending.mask;
        source = { doc, project };
        if (mask === sidecars.activeMaskStroke && doc === state.doc && project === state.project) {
          next = { ...next, doc: raw.doc, project: raw.project };
        } else {
          const preview = withLayerPatch(doc, layer, { mask: pendingMask });
          next = { ...next, doc: preview, project: withBookPage(project, doc, preview) };
        }
      } else if (next.isStroking === false) {
        mask = null;
      }
    }
    if (next.quickMaskMode ?? state.quickMaskMode) {
      next = { ...next, ...sidecars.draftHistory.flags() };
    } else if (state.quickMaskMode || next.timeline !== undefined || stagedHistory) {
      next = { ...next, ...historyFlags(pageHistory, timeline) };
    }
    // Complete the Zustand merge before changing any sidecars. The underlying
    // setter receives a full replacement, then assigns it and notifies.
    // Derive from the actual public states, including any rendered mask preview.
    const assigned = deriveRevisions(replace ? { ...next } as AppState : { ...raw, ...next });
    // A reentrant identity update above restores the entire earlier snapshot,
    // including its proof session. Only actual patches derive a new preview.
    syncProofPreview(getPublished(), assigned);
    if (!stamped && (doc !== state.doc || project !== state.project
      || WORKSPACE_REVISION_KEYS.some((key) => next[key] !== undefined && next[key] !== state[key]))) {
      sidecars.incrementWorkspaceRevision();
    }

    const current = getPublished();
    if (invalidateStrokeDestination) {
      if (space || pageHistory !== sidecars.history || assigned.pageSession !== current.pageSession
        || assigned.project.id !== current.project.id || assigned.doc.id !== current.doc.id
        || !sameDimensions(assigned.doc, current.doc)
        || focusedFrameId(assigned.timeline) !== focusedFrameId(current.timeline)) {
        invalidateStrokeDestination();
      }
    }

    // Assignment is next. Install sidecars first so nested subscribers can use the same owner.
    if (doc.id !== state.doc.id || project.id !== state.project.id) sidecars.clearParkedSnapshot();
    if (space) pageHistory.space = space;
    stage?.commit?.();
    // Canonical masks are copy-on-write. Record each new preview once, without
    // retaining its owner/history or allocating another full mask per sample.
    if (stamped?.pending) {
      const owners = stamped.pageHistory.maskOwners;
      const key = maskOwner(inactiveTimelines, state, state.doc, stamped.layerId);
      const owner = owners[key] ??= { key };
      maskViews.set(stamped.pending.mask, { mask: stamped.mask, width: stamped.width, height: stamped.height, owner });
    }
    if (state.quickMaskMode && !assigned.quickMaskMode) sidecars.draftHistory.reset();
    if (stamped) sidecars.clearActiveStrokes();
    sidecars.activeMaskStroke = mask;
    sidecars.maskSource = source;
    // Bind the hint to the state that will be assigned before listeners run.
    if (stage?.dirtyRect) {
      const pixels = findLayer(assigned.doc, stage.dirtyRect.layerId)?.pixels;
      if (pixels) markPixelsChanged(pixels);
      setDirtyRectHint({ rev: assigned.rev, docId: assigned.doc.id, ...stage.dirtyRect });
    } else if (assigned.rev !== current.rev || assigned.pageSession !== current.pageSession
      || assigned.doc.id !== current.doc.id || assigned.doc.layers !== current.doc.layers
      || assigned.doc.activeLayerId !== current.doc.activeLayerId) {
      setDirtyRectHint(null);
    }
    return assigned;
  }, true);
}
