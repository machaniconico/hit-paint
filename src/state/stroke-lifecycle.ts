import { quickMask } from './slices/selection-slice';
import type { LayerId, PointerSample, RGBA } from '../types';
import { activeLayer, findLayer } from '../core/document';
import { pixelDiffCommand } from '../core/history';
import { watchPixelWrites } from '../core/pixel-write-guard';
import type { StoreStrokeEngine as StoreStrokeEngineBase, StrokePreview } from '../engine/store-stroke-engine';
import type { AppState } from './app-state';
import { setDirtyRectHint, type DirtyRect } from './dirty-rect-hint';
import { pixelsEqual, withLayerPatch } from './layer-snapshots';
import type { createMaskDab } from './mask-dab';
import type { createOwnedFrameEdits } from './owned-frame-edits';
import { paintLiquifyDab } from './slices/raster-slice';
import { invalidateStrokeDestination, scheduleSnapshotRelease, tryCopyStrokeDestination } from './snapshot-timer';
import { matchesFrame, type FrameOwner, type GetAppState, type MaskStroke, type PageHistory, type SetAppState, type StoreStage } from './state-publication';

const SNAPSHOT_COW_THRESHOLD = 1024 * 1024;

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
    before: Uint8ClampedArray | null; // null borrows the live layer until commit
    pixelsAtStart: Uint8ClampedArray;
    color: RGBA;
    /**
     * 外部(getActiveStroke 経由)へ可変な engine.coverage を露出したか。
     * true の場合、スタンプ外への直接書き込みがあり得るため endStroke は全域コミットする。
     */
    coverageExposed: boolean;
  }
  interface LiquifyStrokeContext {
    owner: FrameOwner;
    layerId: LayerId;
    before: Uint8ClampedArray;
    lastX: number;
    lastY: number;
  }
  let activeStroke: StrokeContext | null = null;
  let activeLiquifyStroke: LiquifyStrokeContext | null = null;

  /** 可変なライブストローク状態を返す。呼び出し時点で現ストロークを露出済みとして扱う。 */
  const getActiveStroke = () => {
    if (activeStroke) {
      invalidateStrokeDestination?.();
      activeStroke.before ??= activeStroke.pixelsAtStart.slice();
      activeStroke.coverageExposed = true;
    }
    return activeStroke as (StrokeContext & { before: Uint8ClampedArray }) | null;
  };

  // A caller may already hold the published array and bulk-write it during
  // a stroke. Intercept only that instance, and detach before publication.
  // Direct index or subarray writers must call getActiveStroke first.
  let unguard: (() => void) | undefined;
  function guardWrites() {
    if (!activeStroke || activeStroke.before) return;
    const pixels = activeStroke.pixelsAtStart;
    unguard = watchPixelWrites(pixels, () => {
      if (activeStroke?.pixelsAtStart === pixels) getActiveStroke();
    }).detach;
  }

  function clearActiveStrokes() {
    unguard?.();
    unguard = undefined;
    activeStroke = activeLiquifyStroke = null;
  }

  /** 描画プレビュー専用(読み取りのみ)。before は再利用専用で非公開のため含めない。 */
  const getActiveStrokeForPreview = (): { layerId: LayerId; engine: StrokePreview; color: RGBA; coverageExposed: boolean } | null => {
    if (!activeStroke || (activeStroke.engine.preview.previewPatch && !activeStrokeMatches(getRawState()))) return null;
    return { layerId: activeStroke.layerId, engine: activeStroke.engine.preview, color: activeStroke.color, coverageExposed: activeStroke.coverageExposed };
  };

  /**
   * Undo-snapshot scratch parking. A finished normal brush/eraser stroke can hand its
   * full `before` snapshot back once the history command has copied out the bounded
   * diff, letting the next stroke refresh the same allocation with `.set` instead of
   * paying for a fresh `slice`. At most one unexposed buffer is kept, bounded in size,
   * and dropped after a short idle window or on page/workspace switch.
   */
  const SNAPSHOT_IDLE_MS = 750;
  let parkedSnapshot: Uint8ClampedArray | null = null;
  let cancelSnapshotRelease: (() => void) | undefined;

  function clearParkedSnapshot(): void {
    cancelSnapshotRelease?.();
    cancelSnapshotRelease = undefined;
    parkedSnapshot = null;
  }

  function parkSnapshot(buffer: Uint8ClampedArray): void {
    clearParkedSnapshot();
    parkedSnapshot = buffer;
    cancelSnapshotRelease = scheduleSnapshotRelease(() => {
      cancelSnapshotRelease = undefined;
      parkedSnapshot = null;
    }, SNAPSHOT_IDLE_MS);
    if (!cancelSnapshotRelease) parkedSnapshot = null;
  }

  /** Take a full snapshot for beginStroke, refreshing a parked buffer when the size matches. */
  function captureStrokeSnapshot(pixels: Uint8ClampedArray): Uint8ClampedArray {
    const parked = parkedSnapshot;
    clearParkedSnapshot();
    if (parked?.length === pixels.length) {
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
    clearActiveStrokes();
    try {
      set({ ...patch, isStroking: false, previewRev: closing ? state.previewRev : state.previewRev + 1 },
        undefined, stage);
    } catch (error) {
      if (getRawState() === state) {
        [activeStroke, activeLiquifyStroke] = strokes;
        guardWrites();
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
      owner: FrameOwner,
      layerId: LayerId,
      label: string,
      before: Uint8ClampedArray,
      after: Uint8ClampedArray,
      release: typeof parkSnapshot | undefined,
      borrowed: boolean,
      rect: DirtyRect,
      range?: { start: number; end: number },
      runs?: StoreStrokeEngineBase['changedRuns'],
    ) {
      const pixelLength = after.length;
      let replayPixels: Uint8ClampedArray | undefined;
      // Separate islands (e.g. mirrored dabs) must not retain the untouched
      // space between them. Replay all runs in one owned-layer publication.
      const commands = runs
        ? runs.map(run => pixelDiffCommand(label, () => replayPixels, before, after, undefined, run, true))
        : [pixelDiffCommand(label, () => replayPixels, before, after, release, range, borrowed)];
      if (runs) release?.(before);
      const replay = (apply: () => unknown) => replaceOwnedLayer(get, set, owner, layerId, (target) => {
        if (target.pixels?.length !== pixelLength) return undefined;
        replayPixels = tryCopyStrokeDestination(target.pixels) ?? target.pixels.slice();
        try {
          apply();
          return { ...target, pixels: replayPixels };
        } finally {
          replayPixels = undefined;
        }
      }, rect);
      return {
        label,
        ownerFrame: owner.frameId,
        undo: () => replay(() => commands.forEach(command => command.undo())),
        redo: () => replay(() => commands.forEach(command => command.redo())),
      };
    }
    const isBatch = (s: PointerSample | readonly PointerSample[]): s is readonly PointerSample[] => Array.isArray(s);
    const extendSample = (s: PointerSample): void | 'ignored:staleGesture' => {
      if (get().quickMaskMode && get().isStroking && !activeLiquifyStroke) return quickMask.paint(get(), set, s);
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
    };
    return {
      beginStroke: (s) => {
        const state = get();
        const { doc, brush, tool, primary, maskEditMode, symmetry, dynamics } = state;
        if (state.quickMaskMode && tool === 'liquify') return;
        if (state.quickMaskMode && (tool === 'brush' || tool === 'eraser')) {
          return quickMask.paint(state, set, s, true);
        }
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
        clearActiveStrokes();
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
        // The paint command can replace layer.pixels while the wet brush keeps its start source.
        const wetSource = layer.kind === 'raster' ? layer.pixels : undefined;
        const engine = new Engine(
          doc.width, doc.height, strokeBrush, erase, symmetry, dynamics, primary, get().secondary,
          undefined, wetSource,
        );
        engine.addSample(s);
        activeStroke = {
          owner,
          engine,
          layerId: layer.id,
          before: layer.pixels.length < SNAPSHOT_COW_THRESHOLD ? captureStrokeSnapshot(layer.pixels) : null,
          pixelsAtStart: layer.pixels,
          color: primary,
          coverageExposed: false,
        };
        guardWrites();
        set({ isStroking: true, previewRev: get().previewRev + 1 }, undefined, { mask: null });
      },
      extendStroke: (samples) => {
        if (!isBatch(samples)) return extendSample(samples);
        if (samples.length === 0) return;
        const state = get();
        if (state.quickMaskMode && state.isStroking && !activeLiquifyStroke) {
          return quickMask.paintBatch(state, set, samples);
        }
        if (!activeStrokeMatches(state)) return 'ignored:staleGesture';
        if (getActiveMaskStroke() !== null || activeLiquifyStroke) {
          for (const sample of samples) {
            if (extendSample(sample) === 'ignored:staleGesture') return 'ignored:staleGesture';
          }
          return;
        }
        if (!activeStroke) return;
        for (const sample of samples) activeStroke.engine.addSample(sample);
        set({ previewRev: get().previewRev + 1 });
      },
      endStroke: () => {
        const state = get();
        if (state.quickMaskMode && state.isStroking && !activeLiquifyStroke) return quickMask.finish(state, set);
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
          // A bounded commit is safe while the coverage buffer stays private.
          const { before, engine, coverageExposed } = st;
          const replacement = engine.preview.previewPatch && !coverageExposed;
          const source = replacement ? null : before && layer.pixels !== st.pixelsAtStart ? layer.pixels.slice() : before;
          const pixels = (!coverageExposed ? tryCopyStrokeDestination(layer.pixels) : undefined) ?? layer.pixels.slice();
          engine.finishStroke();
          const changed = engine.commit(pixels, st.color, doc.selection?.mask ?? null, !coverageExposed);
          if (changed === false) {
            setDirtyRectHint(null);
            return closeStroke();
          }
          const b = (!before || replacement) && engine.width === doc.width && engine.getBounds();
          const stride = doc.width * 4;
          const rect: DirtyRect = b ? { x: b.x, y: b.y, width: b.w, height: b.h }
            : { x: 0, y: 0, width: doc.width, height: doc.height };
          if (b && replacement) {
            const tiles: DirtyRect[] = [];
            engine.preview.forEachCoverageBlock?.((_, x, y, width, height) => {
              const left = Math.max(x, b.x);
              const top = Math.max(y, b.y);
              const w = Math.min(x + width, b.x + b.w) - left;
              const h = Math.min(y + height, b.y + b.h) - top;
              if (w > 0 && h > 0) tiles.push({ x: left, y: top, width: w, height: h });
            });
            if (tiles.length) rect.tiles = tiles;
          }
          const command = rasterStrokeCommand(
            owner, layerId, engine.isErase() ? '消しゴム' : 'ブラシ',
            source ?? layer.pixels, pixels, source && !coverageExposed ? parkSnapshot : undefined, !source,
            rect,
            b ? { start: Math.max(0, b.y) * stride, end: Math.min(doc.height, b.y + b.h) * stride } : undefined,
            replacement ? engine.changedRuns : undefined,
          );
          const publication = prepareHistoryPublication(set, pageHistory, {
            doc: withLayerPatch(doc, layer, { pixels }),
            isStroking: false,
            rev: rev + 1,
          }, { dirtyRect: { layerId, rect } });
          pageHistory.push(command, publication);
          return;
        }
        closeStroke(rev + 1);
      },
    };
  }

  return {
    getActiveStroke, getActiveStrokeForPreview, strokeBlocksEdits, setWithStrokeRecovery,
    getActiveLiquifyStroke: () => activeLiquifyStroke,
    createStrokeActions, clearParkedSnapshot,
    clearActiveStrokes,
  };
}
