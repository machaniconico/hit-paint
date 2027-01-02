import { installBrowserCapabilities } from '../src/browser-bootstrap';
import { registerFilePicker } from '../src/io/files';
import * as filePicker from '../src/platform/browser/file-picker';

// jsdom delegates structuredClone to Node. Use its pixel array realm for
// ImageData and document buffers too, as in a browser's single window.
if (typeof window !== 'undefined' && typeof structuredClone === 'function'
    && Object.getPrototypeOf(structuredClone({})) !== Object.prototype) {
  const pixels = structuredClone(new Uint8ClampedArray(0));
  globalThis.Uint8ClampedArray = pixels.constructor as Uint8ClampedArrayConstructor;
}

/**
 * Test environment polyfills. jsdom (as bundled with vitest) does not implement
 * the canvas `ImageData` class used by browser adapters. Existing canvas
 * mocks use this stand-in when Vitest runs with jsdom.
 */
class ImageDataPolyfill {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(a: number | Uint8ClampedArray, b: number, c?: number) {
    if (a instanceof Uint8ClampedArray) {
      this.data = a;
      this.width = b;
      this.height = c ?? a.length / 4 / b;
    } else {
      this.width = a;
      this.height = b;
      this.data = new Uint8ClampedArray(a * b * 4);
    }
  }
}

if (typeof (globalThis as any).ImageData === 'undefined') {
  (globalThis as any).ImageData = ImageDataPolyfill;
}

installBrowserCapabilities();
registerFilePicker(filePicker);
