import { registerBrowserCompositor } from '../../core/gpu-compositor';
import { createGpuComposite, isBrowserWebGLAvailable } from './gpu-compositor';
import { createCanvasImageData } from './image-data';
import type { connectStrokeDestination } from './stroke-destination';

export function installRenderAccelerators(
  source: Parameters<typeof connectStrokeDestination>[0],
  registerStrokeDestination: Parameters<typeof connectStrokeDestination>[1],
  canUseWorker: () => boolean,
): void {
  registerBrowserCompositor({
    isAvailable: isBrowserWebGLAvailable,
    composite: createGpuComposite,
    createImageData: createCanvasImageData,
  });
  if (!canUseWorker()) return;

  const start = () => {
    const { doc } = source.getState();
    const bytes = doc.width * doc.height * 4;
    if (bytes < 16 * 1024 * 1024 || bytes > 64 * 1024 * 1024) return;
    unsubscribe();
    const load = () => {
      if (!canUseWorker()) return;
      void import('./stroke-destination')
        .then(({ connectStrokeDestination }) => {
          if (canUseWorker()) connectStrokeDestination(source, registerStrokeDestination);
        })
        .catch(() => {});
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(load);
    else setTimeout(load, 0);
  };
  const unsubscribe = source.subscribe(start);
  start();
}
