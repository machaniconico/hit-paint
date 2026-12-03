import type { LayerId, RGBA } from '../types';
import { activeLayer, findLayer } from '../core/document';
import { pixelDiffCommand } from '../core/history';
import type { StoreStrokeEngine as StoreStrokeEngineBase, StrokePreview } from '../engine/store-stroke-engine';
import type { AppState } from './app-state';
import { pixelsEqual, withLayerPatch } from './layer-snapshots';
import type { createMaskDab } from './mask-dab';
import type { createOwnedFrameEdits } from './owned-frame-edits';
import { paintLiquifyDab } from './slices/raster-slice';
import { scheduleSnapshotRelease, tryCopyStrokeDestination } from './snapshot-timer';
import { matchesFrame, type FrameOwner, type GetAppState, type MaskStroke, type PageHistory, type SetAppState, type StoreStage } from './state-publication';

export function createStrokeLifecycle(
  getRawState: GetAppState,
  getHistory: () => PageHistory,
  getActiveMaskStroke: () => MaskStroke | false | null,
) {
  /** Transient, non-reactive stroke state (kept out of the reactive store). */
  interface StrokeContext {
    owner: FrameOwner;
    engine: StoreStrokeEngineBase;
    layerId: LayerId;
    /** Lazy copy-on-write snapshot for undo; allocated only if exposed or mutated in place. */
    readonly before: Uint8ClampedArray;
    pixelsAtStart: Uint8ClampedArray;
    color: RGBA;
    /**
     * 外部(getActiveStroke 経由)へ可変な engine.coverage を露出したか。
     * true の場合、スタンプ外への直接書き込みがあり得るため endStroke は全域コミットする。
     */
    coverageExposed: boolean;
  }
  interface StrokeContextInternal extends Omit<StrokeContext, 'before'> {
    _beforeSnapshot: Uint8ClampedArray | null;
    readonly before: Uint8ClampedArray;
  }
  interface LiquifyStrokeContext {
    owner: FrameOwner;
    layerId: LayerId;
    before: Uint8ClampedArray;
    lastX: number;
    lastY: number;
  }
  let activeStroke: StrokeContextInternal | null = null;
  let activeLiquifyStroke: LiquifyStrokeContext | null = null;

  /** 可変なライブストローク状態を返す。呼び出し時点で現ストロークを露出済みとして扱う。 */
  const getActiveStroke = (): StrokeContext | null => {
    if (activeStroke) activeStroke.coverageExposed = true;
    return activeStroke;
  };
  /** 描画プレビュー専用(読み取りのみ)。before は再利用専用で非公開のため含めない。 */
  const getActiveStrokeForPreview = (): { engine: StrokePreview; color: RGBA } | null => {
    if (!activeStroke) return null;
    return { engine: activeStroke.engine.preview, color: activeStroke.color };
  };

  /**
   * Freeze the active stroke's `before` snapshot before an in-place pixel mutation
   * (e.g. effectBrushDab) modifies `layer.pixels` during an active stroke.
   */
  function freezeBeforeSnapshot(layerId: LayerId, snapshot: Uint8ClampedArray): void {
    if (activeStroke && activeStroke.layerId === layerId && activeStroke._beforeSnapshot === null) {
      activeStroke._beforeSnapshot = snapshot;
    }
  }

  /**
   * Undo-snapshot scratch parking for small canvases (< 1 MiB). Large canvases
   * (>= 1 MiB, e.g. 4K 48 MiB) use zero-copy CoW so beginStroke stays <= 0.5 ms.
   */
  const SNAPSHOT_COW_THRESHOLD = 1024 * 1024;
  const SNAPSHOT_PARK_LIMIT = 64 * 1024 * 1024;
  const SNAPSHOT_IDLE_MS = 750;
  let parkedSnapshot: Uint8ClampedArray | null = null;
  let cancelSnapshotRelease: (() => void) | undefined;

  function clearParkedSnapshot(): void {
    cancelSnapshotRelease?.();
    cancelSnapshotRelease = undefined;
    parkedSnapshot = null;
  }

  function parkSnapshot(buffer: Uint8ClampedArray): void {
    if (buffer.length > SNAPSHOT_PARK_LIMIT) return;
    clearParkedSnapshot();
    parkedSnapshot = buffer;
    cancelSnapshotRelease = scheduleSnapshotRelease(() => {
      cancelSnapshotRelease = undefined;
      parkedSnapshot = null;
    }, SNAPSHOT_IDLE_MS);
    if (!cancelSnapshotRelease) parkedSnapshot = null;
  }

  function captureSmallStrokeSnapshot(pixels: Uint8ClampedArray): Uint8ClampedArray {
    const parked = parkedSnapshot;
    clearParkedSnapshot();
    if (parked !== null && parked.length === pixels.length) {
      parked.set(pixels);
      return parked;
    }
    return pixels.slice();
  }

  function activeStrokeMatches(state: Pick<AppState, 'doc' | 'timeline'>): boolean {
    const owner = activeStroke?.owner ?? activeLiquifyStroke?.owner ?? getActiveMaskStroke();
    return !owner || matchesFrame(state.doc, state.timeline, owner, getHistory());
  }

  function strokeBlocksEdits(state: AppState): boolean {
    return state.isStroking && activeStrokeMatches(state);
  }

  function setWithStrokeRecovery(set: SetAppState, patch: Partial<AppState>, stage?: StoreStage): void {
    const state = getRawState();
    const closing = patch.isStroking === false;
    if (!closing && (!state.isStroking || (
      !stage?.space && activeStrokeMatches(state)
      && activeStrokeMatches({ doc: patch.doc ?? state.doc, timeline: patch.timeline ?? state.timeline })
    ))) {
      set(patch, undefined, stage);
      return;
    }
    const strokes = [activeStroke, activeLiquifyStroke] as const;
    activeStroke = activeLiquifyStroke = null;
    try {
      set({ ...patch, isStroking: false, previewRev: closing ? state.previewRev : state.previewRev + 1 },
        undefined, stage);
    } catch (error) {
      if (getRawState() === state) {
        [activeStroke, activeLiquifyStroke] = strokes;
      }
      throw error;
    }
  }

  function createStrokeActions(
    get: GetAppState,
    set: SetAppState,
    frameOwner: (state: AppState) => FrameOwner | undefined,
    Engine: typeof StoreStrokeEngineBase,
    paintLayerMaskDab: ReturnType<typeof createMaskDab>,
    prepareHistoryPublication: ReturnType<typeof createOwnedFrameEdits>['prepareHistoryPublication'],
    recordLayerEdit: ReturnType<typeof createOwnedFrameEdits>['recordLayerEdit'],
    replaceOwnedLayer: ReturnType<typeof createOwnedFrameEdits>['replaceOwnedLayer'],
  ): Pick<AppState, 'beginStroke' | 'extendStroke' | 'endStroke'> {
    // Build replay separately from publication so bounded diffs retain only their changed bytes.
    function rasterStrokeCommand(
      get: GetAppState,
      set: SetAppState,
      owner: FrameOwner,
      layerId: LayerId,
      label: string,
      before: Uint8ClampedArray,
      after: Uint8ClampedArray,
      reuseBefore: boolean,
    ) {
      const pixelLength = after.length;
      let replayPixels: Uint8ClampedArray | undefined;
      const command = pixelDiffCommand(label, () => replayPixels, before, after, reuseBefore ? parkSnapshot : undefined);
      const replay = (apply: () => unknown) => replaceOwnedLayer(get, set, owner, layerId, (target) => {
        if (target.pixels?.length !== pixelLength) return undefined;
        replayPixels = target.pixels.slice();
        try {
          apply();
          return { ...target, pixels: replayPixels };
        } finally {
          replayPixels = undefined;
        }
      });
      return {
        label,
        ownerFrame: owner.frameId,
        undo: () => replay(command.undo),
        redo: () => replay(command.redo),
      };
    }
    return {
      beginStroke: (s) => {
        const state = get();
        const { doc, brush, tool, primary, maskEditMode, symmetry, dynamics } = state;
        const owner = frameOwner(state);
        const layer = activeLayer(doc);
        if (!owner || !layer?.pixels || layer.locked || !layer.visible || (maskEditMode && layer.kind !== 'raster')) {
          if (state.isStroking && !activeStrokeMatches(state)) setWithStrokeRecovery(set, {});
          return;
        }

        // A new gesture on the current canvas can replace a stale preview.
        if (maskEditMode) {
          return paintLayerMaskDab(get, set, s.x, s.y, true);
        }
        activeStroke = activeLiquifyStroke = null;
        if (tool === 'liquify') {
          activeLiquifyStroke = {
            owner,
            layerId: layer.id,
            before: layer.pixels.slice(),
            lastX: s.x,
            lastY: s.y,
          };
          paintLiquifyDab(get, set, s.x, s.y, 0, 0, true);
          return;
        }
        const erase = tool === 'eraser';
        const strokeBrush = tool === 'brush' || !brush.postCorrection ? brush : { ...brush, postCorrection: 0 };
        const args = [doc.width, doc.height, strokeBrush, erase, symmetry, dynamics, primary, get().secondary] as const;
        // The paint command can replace layer.pixels while the wet brush keeps its start source.
        const engine = brush.waterColor === true && !erase && layer.kind === 'raster'
          ? new Engine(...args, undefined, layer.pixels)
          : new Engine(...args);
        engine.addSample(s);
        const pixelsAtStart = layer.pixels;
        const eagerBefore = pixelsAtStart.length < SNAPSHOT_COW_THRESHOLD
          ? captureSmallStrokeSnapshot(pixelsAtStart)
          : (clearParkedSnapshot(), null);
        const ctx: StrokeContextInternal = {
          owner,
          engine,
          layerId: layer.id,
          _beforeSnapshot: eagerBefore,
          get before(): Uint8ClampedArray {
            if (this._beforeSnapshot === null) {
              this._beforeSnapshot = this.pixelsAtStart.slice();
            }
            return this._beforeSnapshot;
          },
          pixelsAtStart,
          color: primary,
          coverageExposed: false,
        };
        activeStroke = ctx;
        set({ isStroking: true, previewRev: get().previewRev + 1 }, undefined, { mask: null });
      },
      extendStroke: (s) => {
        if (getActiveMaskStroke() === false) return 'ignored:staleGesture';
        if (!activeStrokeMatches(get())) return;
        if (getActiveMaskStroke()) {
          if (!get().isStroking) return 'ignored:staleGesture';
          return paintLayerMaskDab(get, set, s.x, s.y, false);
        }
        if (activeLiquifyStroke) {
          const dx = s.x - activeLiquifyStroke.lastX;
          const dy = s.y - activeLiquifyStroke.lastY;
          activeLiquifyStroke.lastX = s.x;
          activeLiquifyStroke.lastY = s.y;
          get().liquifyDab(s.x, s.y, dx, dy);
          return;
        }
        if (!activeStroke) return;
        activeStroke.engine.addSample(s);
        set({ previewRev: get().previewRev + 1 });
      },
      endStroke: () => {
        const state = get();
        if (getActiveMaskStroke() === false || !activeStrokeMatches(state)) return 'ignored:staleGesture';
        const { doc, rev } = state;
        const closeStroke = (nextRev = rev) => setWithStrokeRecovery(set, { isStroking: false, rev: nextRev });
        if (getActiveMaskStroke()) return state.isStroking ? closeStroke() : 'ignored:staleGesture';
        if (activeLiquifyStroke) {
          const st = activeLiquifyStroke;
          const layer = findLayer(doc, st.layerId);
          if (!layer?.pixels || pixelsEqual(st.before, layer.pixels)) return closeStroke();
          return recordLayerEdit(get, set, '液状化', st.layerId, { pixels: st.before, sourceDims: st.owner }, undefined, true);
        }
        const st = activeStroke;
        if (!st) return 'ignored:staleGesture';
        const { owner, layerId } = st;
        const { pageHistory } = owner;
        const layer = findLayer(doc, layerId);
        if (layer?.pixels) {
          // Zero-copy CoW: when layer.pixels was not mutated in place during the stroke,
          // st.pixelsAtStart is already the exact pre-stroke buffer (endStroke writes to a new buffer).
          const before = layer.pixels === st.pixelsAtStart
            ? (st._beforeSnapshot ?? st.pixelsAtStart)
            : layer.pixels.slice();
          const pixels = tryCopyStrokeDestination(layer.pixels) ?? layer.pixels.slice();
          st.engine.finishStroke();
          st.engine.commit(pixels, st.color, doc.selection?.mask ?? null, !st.coverageExposed);
          const canPark = !st.coverageExposed && st._beforeSnapshot !== null && st._beforeSnapshot.length < SNAPSHOT_COW_THRESHOLD;
          const command = rasterStrokeCommand(
            get, set, owner, layerId, st.engine.isErase() ? '消しゴム' : 'ブラシ',
            before, pixels, canPark,
          );
          const publication = prepareHistoryPublication(set, pageHistory, {
            doc: withLayerPatch(doc, layer, { pixels }),
            isStroking: false,
            rev: rev + 1,
          });
          pageHistory.push(command, publication);
          return;
        }
        closeStroke(rev + 1);
      },
    };
  }

  return {
    getActiveStroke, getActiveStrokeForPreview, strokeBlocksEdits, setWithStrokeRecovery,
    freezeBeforeSnapshot,
    getActiveLiquifyStroke: () => activeLiquifyStroke,
    createStrokeActions, clearParkedSnapshot,
    clearActiveStrokes: () => { activeStroke = activeLiquifyStroke = null; },
  };
}
