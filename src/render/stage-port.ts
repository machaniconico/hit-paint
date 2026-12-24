/**
 * DOM-free stage presentation contract shared by the application and browser
 * host adapters. A surface owns the destination; the port only moves frames.
 */
import type { PixelFrame } from '../types';

export interface PresentSurface {
  readonly width: number;
  readonly height: number;
  present(frame: PixelFrame): void;
}

export interface StageRenderPort {
  present(surface: PresentSurface, frame: PixelFrame): void;
}

/** CPU reference presenter: hands the frame to the surface unchanged. */
export const cpuStageRenderPort: StageRenderPort = {
  present(surface, frame) {
    surface.present(frame);
  },
};

export interface MemorySurface extends PresentSurface {
  readonly frame: PixelFrame | null;
}

/** Tiny in-memory surface used by headless presenters and adapters. */
export function createMemorySurface(width: number, height: number): MemorySurface {
  let frame: PixelFrame | null = null;
  return {
    width,
    height,
    get frame() {
      return frame;
    },
    present(next) {
      frame = next;
    },
  };
}
