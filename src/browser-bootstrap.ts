import { registerBrowserCompositor } from './core/gpu-compositor';
import { registerFileServices } from './io/files';
import { registerRasterImageCodecLoader } from './io/raster-image-codecs';
import { createCanvasImageData } from './platform/browser/image-data';
import { rasterizeNativeGlyph } from './platform/browser/native-glyph';
import * as fileServices from './platform/browser/services';
import { scheduleIdleRelease } from './platform/browser/timers';
import { registerSnapshotTimer, registerStrokeDestination } from './state/snapshot-timer';
import { useStore } from './state/store';
import { registerNativeGlyphRasterizer } from './text/native-glyph';

export function installBrowserCapabilities(): void {
  registerBrowserCompositor({
    isAvailable: () => false,
    composite: () => null,
    createImageData: createCanvasImageData,
  });
  let allowWorker = typeof Worker === 'function';
  if (allowWorker) addEventListener('pagehide', () => { allowWorker = false; }, { once: true });
  void import('./platform/browser/render-accelerators')
    .then(({ installRenderAccelerators }) => installRenderAccelerators(useStore, registerStrokeDestination, () => allowWorker))
    .catch(() => {});
  registerNativeGlyphRasterizer(rasterizeNativeGlyph);
  registerFileServices(fileServices);
  registerRasterImageCodecLoader(() => import('./platform/browser/canvas-io'));
  registerSnapshotTimer(scheduleIdleRelease);
}
