import { composite } from './compositor';
import type { PaintDocument, PixelFrame } from '../types';

/** A store publication can vouch for which layer changed since the preceding revision. */
export type CompositeRevision = { rev: number; pageSession: number; dirtyLayerId: string | null };

interface BrowserCompositor {
  isAvailable(): boolean;
  composite(doc: PaintDocument, revision?: CompositeRevision): PixelFrame | null;
  createImageData(frame: PixelFrame): PixelFrame;
}

let browserCompositor: BrowserCompositor | undefined;

export function registerBrowserCompositor(compositor: BrowserCompositor): void {
  browserCompositor = compositor;
}

export function isWebGLAvailable(): boolean {
  return browserCompositor?.isAvailable() ?? false;
}

/** The browser returns native ImageData. The CPU route also works without a host. */
export function compositeAuto(doc: PaintDocument, revision?: CompositeRevision): PixelFrame {
  const gpuFrame = browserCompositor?.composite(doc, revision);
  if (gpuFrame) return gpuFrame;
  const frame = composite(doc);
  return browserCompositor?.createImageData(frame) ?? frame;
}
