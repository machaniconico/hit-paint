import { activeLayer, createLayerMask, findLayer } from '../core/document';
import { paintMaskDab } from '../tools/mask-paint';
import { pixelsEqual } from './layer-snapshots';
import type { createOwnedFrameEdits } from './owned-frame-edits';
import { incrementWorkspaceRevision } from './page-lifecycle';
import {
  historyFlags, matchesFrame,
  type FrameOwner, type GetAppState, type MaskStroke, type MaskViews, type PageHistory, type SetAppState,
} from './state-publication';

interface MaskDabSidecars {
  activeMaskStroke: MaskStroke | false | null;
  readonly history: PageHistory;
  getRawState: GetAppState;
  resetMaskSource: () => void;
}

export function createMaskDab(
  frameOwner: (state: ReturnType<GetAppState>) => FrameOwner | undefined,
  replaceOwnedLayer: ReturnType<typeof createOwnedFrameEdits>['replaceOwnedLayer'],
  maskViews: MaskViews,
  sidecars: MaskDabSidecars,
) {
  return function paintLayerMaskDab(get: GetAppState, set: SetAppState, x: number, y: number, begin?: boolean): void {
    const state = get();
    const { doc, brush, tool } = state;
    if (begin === undefined && sidecars.activeMaskStroke && sidecars.activeMaskStroke.pending
      && sidecars.activeMaskStroke.layerId === doc.activeLayerId && state.pageSession === sidecars.activeMaskStroke.pageSession
      && matchesFrame(doc, state.timeline, sidecars.activeMaskStroke, sidecars.history)) begin = false;
    const continuing = begin === false && sidecars.activeMaskStroke ? sidecars.activeMaskStroke : undefined;
    const owner = continuing || frameOwner(state);
    const layer = continuing ? findLayer(doc, continuing.layerId) : activeLayer(doc);
    if (!owner || !layer?.pixels || layer.kind !== 'raster' || layer.locked || !layer.visible) return;

    const stroke = continuing ?? { ...owner, pageSession: state.pageSession, layerId: layer.id, mask: layer.mask };
    const { pageHistory, layerId } = stroke;
    const beforeMask = stroke.pending?.mask ?? layer.mask;
    const nextMask = beforeMask ? beforeMask.slice() : createLayerMask(doc.width, doc.height, 255);
    paintMaskDab(nextMask, doc.width, doc.height, {
      x, y,
      radius: Math.max(0.5, brush.size / 2),
      hardness: brush.hardness,
      value: tool === 'eraser' ? 0 : 255,
    });

    const preview = begin ? { isStroking: true, previewRev: state.previewRev + 1 } : undefined;
    if (pixelsEqual(beforeMask, nextMask)) {
      if (preview) set(preview, undefined, { mask: stroke });
      return;
    }

    const apply = (mask: Uint8ClampedArray | undefined) => replaceOwnedLayer(
      get, set, owner, layerId, (target) => ({ ...target, mask: mask?.slice() }),
    );
    const command = {
      label: 'マスク描画',
      ownerFrame: owner.frameId,
      undo: () => apply(beforeMask),
      redo: () => apply(nextMask),
    };
    if (begin === undefined) {
      const publication = apply(nextMask);
      if (typeof publication === 'object') pageHistory.push(command, publication);
      return;
    }
    const mask = nextMask.slice();

    // Nested samples share one batch and enter history in sample order when its
    // outermost notification finishes. The setter installs preview and batch together.
    const commands = stroke.pending?.commands ?? [];
    try {
      set({ ...preview, rev: state.rev + 1 }, undefined, {
        mask: { ...stroke, pending: { mask, commands } },
        commit: () => { commands.push(command); },
      });
    } finally {
      const current = sidecars.activeMaskStroke;
      if (!stroke.pending && current && current.pending?.commands === commands) {
        for (const entry of commands) pageHistory.push(entry);
        const live = sidecars.getRawState();
        maskViews.delete(current.pending.mask);
        sidecars.activeMaskStroke = live.isStroking ? { ...current, mask: current.pending.mask, pending: undefined } : null;
        sidecars.resetMaskSource();
        incrementWorkspaceRevision();
        // The pixels have already notified. Publish the history flags on that state.
        Object.assign(live, historyFlags(pageHistory, live.timeline));
      }
    }
  }
}
