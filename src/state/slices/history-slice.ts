import type { Timeline } from '../../anim/timeline';
import type { Layer, LayerId } from '../../types';
import type { TextLayerData } from '../../text/text-layer';
import type { History, HistoryDecline } from '../../core/history';
import type { ShapeData } from '../../vector/shape';
import type { VectorLayerData } from '../../vector/vector-layer';

export interface HistoryEditSnapshot {
  /** Source geometry for callers that hold a pixel snapshot across updates. */
  sourceDims?: { width: number; height: number };
  shapeData?: ShapeData;
  vectorData?: VectorLayerData;
  /** Explicit undefined records a change to or from a layer without a balloon. */
  balloonData?: Layer['balloonData'];
  name?: Layer['name'];
  role?: Layer['role'];
}

export interface HistorySlice<Snapshot extends HistoryEditSnapshot = HistoryEditSnapshot> {
  canUndo: boolean;
  canRedo: boolean;
  historyNotice: { pageId: string; frameId: string } | null;
  undo: () => void | HistoryDecline;
  redo: () => void | HistoryDecline;
  /** record an externally-applied edit (tools/io) for undo */
  commitEdit: (
    label: string,
    layerId: LayerId,
    before: Uint8ClampedArray,
    beforeTextData?: TextLayerData,
    beforeData?: Snapshot,
  ) => void;
  bump: () => void;
}

type HistoryState = HistorySlice & {
  quickMaskMode: boolean;
  timeline: Timeline;
  rev: number;
};
type HistorySet = (
  update:
    | Partial<HistoryState>
    | ((state: HistoryState) => Partial<HistoryState>),
) => void;
export interface HistorySliceDeps<State extends HistoryState> {
  focusedFrameId: (timeline: Timeline) => string | undefined;
  strokeBlocksEdits: (state: State) => boolean;
  replayDraft: (state: State, redo: boolean) => void;
  getHistory: () => History;
  recordLayerEdit: (
    label: string,
    layerId: LayerId,
    before: HistoryEditSnapshot & { pixels?: Uint8ClampedArray; textData?: TextLayerData },
  ) => void;
}

export const createHistorySlice = <State extends HistoryState>(
  set: HistorySet,
  get: () => State,
  deps: HistorySliceDeps<State>,
): HistorySlice => ({
  canUndo: false,
  canRedo: false,
  historyNotice: null,

  undo: () => {
    const state = get();
    if (state.quickMaskMode) return deps.replayDraft(state, false);
    const frameId = deps.focusedFrameId(state.timeline);
    if (!deps.strokeBlocksEdits(state) && frameId !== undefined) {
      const result = deps.getHistory().undo(frameId);
      if (typeof result === 'string') return result;
    }
  },
  redo: () => {
    const state = get();
    if (state.quickMaskMode) return deps.replayDraft(state, true);
    if (!deps.strokeBlocksEdits(state)) {
      const result = deps.getHistory().redo();
      if (typeof result === 'string') return result;
    }
  },
  commitEdit: (label, layerId, before, beforeTextData, beforeData) => {
    deps.recordLayerEdit(label, layerId, { ...beforeData, pixels: before, textData: beforeTextData });
  },
  bump: () => set({ rev: get().rev + 1 }),
});
