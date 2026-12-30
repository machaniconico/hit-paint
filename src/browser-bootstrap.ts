import { registerBrowserCompositor } from './core/gpu-compositor';
import { preloadFilePicker, registerFilePickerLoader, registerFileServices } from './io/files';
import { registerRasterImageCodecLoader } from './io/raster-image-codecs';
import { createCanvasImageData } from './platform/browser/image-data';
import { rasterizeNativeGlyph } from './platform/browser/native-glyph';
import { downloadBlob, downloadBytes, downloadText } from './platform/browser/services';
import { scheduleIdleRelease } from './platform/browser/timers';
import { registerSnapshotTimer, registerStrokeDestination } from './state/snapshot-timer';
import { useStore } from './state/store';
import { registerNativeGlyphRasterizer } from './text/native-glyph';

export function installBrowserCapabilities(): void {
  registerNativeGlyphRasterizer(rasterizeNativeGlyph);
  registerFileServices({ downloadBlob, downloadBytes, downloadText });
  registerFilePickerLoader(() => import('./platform/browser/file-picker'));
  preloadFilePicker();
  registerRasterImageCodecLoader(() => import('./platform/browser/canvas-io'));
  registerSnapshotTimer(scheduleIdleRelease);
  registerBrowserCompositor({
    isAvailable: () => false,
    composite: () => null,
    createImageData: createCanvasImageData,
  });
  let allowWorker = typeof Worker === 'function';
  if (allowWorker) addEventListener('pagehide', () => { allowWorker = false; }, { once: true });
  void import('./platform/browser/render-accelerators')
    .then(({ installRenderAccelerators }) => installRenderAccelerators(useStore, registerStrokeDestination, () => allowWorker))
    .catch((error: unknown) => console.error('render-accelerators', error));
}
