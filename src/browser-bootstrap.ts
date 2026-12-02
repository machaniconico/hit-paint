import { registerBrowserCompositor } from './core/gpu-compositor';
import { registerFileServices } from './io/files';
import { registerRasterImageCodecs } from './io/png';
import { createGpuComposite, isBrowserWebGLAvailable } from './platform/browser/gpu-compositor';
import { createCanvasImageData } from './platform/browser/image-data';
import { rasterizeNativeGlyph } from './platform/browser/native-glyph';
import * as fileServices from './platform/browser/services';
import { scheduleIdleRelease } from './platform/browser/timers';
import { registerSnapshotTimer } from './state/snapshot-timer';
import { registerNativeGlyphRasterizer } from './text/native-glyph';

export function installBrowserCapabilities(): void {
  registerBrowserCompositor({
    isAvailable: isBrowserWebGLAvailable,
    composite: createGpuComposite,
    createImageData: createCanvasImageData,
  });
  registerNativeGlyphRasterizer(rasterizeNativeGlyph);
  registerFileServices(fileServices);
  registerRasterImageCodecs({
    async encodePng(frame) {
      const { encodePng } = await import('./platform/browser/canvas-io');
      return encodePng(frame);
    },
    async decodeImage(buffer, mime) {
      const { decodeImage } = await import('./platform/browser/canvas-io');
      return decodeImage(buffer, mime);
    },
  });
  registerSnapshotTimer(scheduleIdleRelease);
}
