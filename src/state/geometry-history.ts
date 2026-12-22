import { removeFrame as removeTimelineFrame } from '../anim/timeline';
import { HISTORY_CONFLICT, SOURCE_DIMS_DECLINED, HistoryPublication } from '../core/history';
import { applyResizeEntry, createResizeEntry } from '../core/resize-entry';
import type { LayerId } from '../types';
import type { AppState } from './app-state';
import { cloneLayerSnapshots, validActiveLayerId } from './layer-snapshots';
import type { createOwnedFrameEdits } from './owned-frame-edits';
import { clampTimelineIndex, snapshotCurrentTimelineFrame } from './slices/animation-slice';
import type { FrameOwner, GetAppState, PageHistory, SetAppState } from './state-publication';

export function createGeometryHistory(
  get: GetAppState,
  set: SetAppState,
  frameOwner: (state: AppState) => FrameOwner | undefined,
  strokeBlocksEdits: (state: AppState) => boolean,
  prepareHistoryPublication: ReturnType<typeof createOwnedFrameEdits>['prepareHistoryPublication'],
  getHistory: () => PageHistory,
  getActiveLiquifyStroke: () => { layerId: LayerId; before: Uint8ClampedArray } | null,
) {
  function changeDocumentDimensions(
    label: string,
    width: number,
    height: number,
    dx: number,
    dy: number,
  ): void {
    const state = get();
    const owner = frameOwner(state);
    if (!owner) return;
    const { pageId, frameId, pageHistory } = owner;
    let entry = createResizeEntry(state.doc, { width, height }, dx, dy);
    // Replay can branch from a different space with compatible dimensions.
    // Remember both ends of each edge so only its inverse restores that space.
    const spaces = new WeakMap<object, object>();

    const prepare = (undo: boolean) => {
      const state = get();
      const { doc, timeline } = state;
      if (doc.id !== pageId || getHistory() !== pageHistory) return HISTORY_CONFLICT;
      // Liquify samples write their in-progress preview into the layer cache.
      const liquify = strokeBlocksEdits(state) ? getActiveLiquifyStroke() : null;
      const source = liquify ? {
        ...doc,
        layers: doc.layers.map((layer) => layer.id === liquify.layerId ? { ...layer, pixels: liquify.before } : layer),
      } : doc;
      const result = applyResizeEntry(entry, source, timeline, clampTimelineIndex(timeline, timeline.currentIndex), undo);
      if (!result || result === SOURCE_DIMS_DECLINED) return result ?? HISTORY_CONFLICT;
      // The live document has independently mutable pixel/mask buffers.
      const changed = {
        doc: { ...result.doc, layers: cloneLayerSnapshots(result.doc.layers) },
        timeline: result.timeline,
        rev: state.rev + 1,
      };
      const sourceSpace = pageHistory.space;
      const existingTarget = spaces.get(sourceSpace);
      const targetSpace = existingTarget ?? {};
      const publication = prepareHistoryPublication(set, pageHistory, changed, {
        space: targetSpace,
        commit: () => { entry = result.entry; },
      });
      if (existingTarget) return publication;

      return new HistoryPublication(() => {
        // Register both directions before the store can publish the new space.
        // A failed write leaves neither direction available to a later retry.
        try {
          spaces.set(sourceSpace, targetSpace).set(targetSpace, sourceSpace);
          publication.publish();
        } finally {
          if (!publication.wasPublished()) {
            spaces.delete(sourceSpace);
            spaces.delete(targetSpace);
          }
        }
      }, publication.wasPublished);
    };

    const publication = prepare(false);
    if (typeof publication !== 'object') return;
    pageHistory.push({
      label,
      ownerFrame: frameId,
      pageWide: true,
      forgetFrame: (frameId) => {
        const restores = [entry.outsideFrom.frames, entry.outsideTo.frames].map((frames) => {
          const saved = frames.get(frameId);
          frames.delete(frameId);
          return () => { if (saved) frames.set(frameId, saved); };
        });
        return () => { for (const f of restores) f(); };
      },
      undo: () => prepare(true),
      redo: () => prepare(false),
    }, publication);
  }

  const removeAnimFrame = (index: number) => {
    const state = get();
    const { doc, timeline } = state;
    const removingCurrentFrame = index === timeline.currentIndex;
    if (
      (!removingCurrentFrame && strokeBlocksEdits(state)) || timeline.frames.length <= 1
      || !Number.isInteger(index) || index < 0 || index >= timeline.frames.length
    ) return;
    const removedFrameId = timeline.frames[index].id;
    const savedTimeline = removingCurrentFrame ? timeline : snapshotCurrentTimelineFrame(timeline, doc);
    const nextTimeline = removeTimelineFrame(savedTimeline, index);
    const activeFrame = nextTimeline.frames[nextTimeline.currentIndex];
    const layers = cloneLayerSnapshots(activeFrame.layers);
    const publication = prepareHistoryPublication(set, getHistory(), {
      doc: {
        ...doc,
        layers,
        activeLayerId: validActiveLayerId(layers, doc.activeLayerId),
      },
      timeline: nextTimeline,
      rev: state.rev + 1,
      historyNotice: state.historyNotice?.frameId === removedFrameId ? null : state.historyNotice,
    });
    getHistory().retireFrame(removedFrameId, publication, activeFrame.id);
  };

  return { changeDocumentDimensions, removeAnimFrame };
}
