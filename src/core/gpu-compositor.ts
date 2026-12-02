import { composite } from './compositor';
import type { PaintDocument, PixelFrame } from '../types';

interface BrowserCompositor {
  isAvailable(): boolean;
  composite(doc: PaintDocument): PixelFrame | null;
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
export function compositeAuto(doc: PaintDocument): PixelFrame {
  const gpuFrame = browserCompositor?.composite(doc);
  if (gpuFrame) return gpuFrame;
  const frame = composite(doc);
  return browserCompositor?.createImageData(frame) ?? frame;
}
