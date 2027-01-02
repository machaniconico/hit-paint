import { compositeNormalFullOpacity } from '../../core/compositor';
import { FramePrefetchScheduler, type FrameJob, type FrameJobRequest } from '../../domain/anim/frame-prefetch-cache';
import { useStore } from '../../state/store';
import type { PaintDocument } from '../../types';

function source(frame: number): PaintDocument {
  const { doc, timeline } = useStore.getState();
  return { ...doc, layers: timeline.frames[frame].layers };
}

function eligible(doc: PaintDocument) {
  return doc.layers.every(layer => layer.kind === 'raster' && (!layer.visible ||
    (layer.opacity === 1 && layer.blendMode === 'normal' && !layer.mask && !layer.clipping
      && layer.pixels?.length === doc.width * doc.height * 4)));
}

export function createPlaybackFrameJob(request: FrameJobRequest, doc: PaintDocument): FrameJob | undefined {
  if (request.width !== doc.width || request.height !== doc.height || !eligible(doc)) return;
  const { rgba } = request;
  let index = 0;
  let offset = 0;
  return {
    step({ canContinue }) {
      while (index < doc.layers.length) {
        if (!canContinue()) return 'yield';
        const layer = doc.layers[index];
        if (layer.visible) {
          const end = Math.min(offset + 4096, rgba.length);
          compositeNormalFullOpacity(rgba.subarray(offset, end), layer.pixels!.subarray(offset, end));
          offset = end;
          if (offset < rgba.length) continue;
        }
        index++;
        offset = 0;
      }
      return 'done';
    },
  };
}

// A disposed scheduler can still own the sole output reservation until settlement.
let lease: FramePrefetchScheduler | undefined;
let scheduled: { owner: FramePrefetchScheduler; timer: number } | undefined;

export function createPrefetch(factory: typeof createPlaybackFrameJob) {
  const scheduler = new FramePrefetchScheduler({
    nowMs: () => performance.now(),
    isEligible: frame => eligible(source(frame)),
    createJob: request => factory(request, source(request.frame)),
  });
  return {
    scheduler,
    cancelTimer() {
      if (scheduled?.owner !== scheduler) return;
      window.clearTimeout(scheduled.timer);
      scheduled = undefined;
    },
    schedule() {
      if (scheduled || !scheduler.canPump) return;
      const timer = window.setTimeout(() => {
        scheduled = undefined;
        if (lease && lease !== scheduler && lease.getStats().inFlight) return;
        lease = scheduler;
        scheduler.pump();
        if (!scheduler.getStats().inFlight) lease = undefined;
      }, 0);
      scheduled = { owner: scheduler, timer };
    },
  };
}
