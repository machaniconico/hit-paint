import { registerBrowserCompositor } from './core/gpu-compositor';
import { registerFileServices } from './io/files';
import { registerRasterImageCodecs } from './io/png';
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
  if (typeof document !== 'undefined' && !(typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent))) {
    void import('./platform/browser/gpu-compositor')
      .then(({ createGpuComposite, isBrowserWebGLAvailable }) => {
        registerBrowserCompositor({
          isAvailable: isBrowserWebGLAvailable,
          composite: createGpuComposite,
          createImageData: createCanvasImageData,
        });
      })
      .catch(() => {});
  }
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
  if (typeof Worker === 'function') {
    const start = ({ doc }: ReturnType<typeof useStore.getState>) => {
      const bytes = doc.width * doc.height * 4;
      if (bytes < 16 * 1024 * 1024 || bytes > 64 * 1024 * 1024) return;
      unsubscribe();
      let hidden = false;
      addEventListener('pagehide', () => { hidden = true; }, { once: true });
      const load = () => {
        if (hidden) return;
        void import('./platform/browser/stroke-destination')
          .then(({ connectStrokeDestination }) => {
            if (!hidden) connectStrokeDestination(() => useStore.getState().doc, registerStrokeDestination);
          })
          .catch(() => {});
      };
      if (typeof requestIdleCallback === 'function') requestIdleCallback(load);
      else setTimeout(load, 0);
    };
    const unsubscribe = useStore.subscribe(start);
    start(useStore.getState());
  }
}
