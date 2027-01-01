import { expect, it, vi } from 'vitest';
import { renderText } from '../src/text';
import { createTextLayerData, rasterizeTextLayer } from '../src/text/text-layer';

it('uses local font glyphs for Japanese text and preserves the layer color and mask', () => {
  const fillText = vi.fn();
  const context = {
    fillText,
    clearRect: vi.fn(),
    setTransform: vi.fn(),
    resetTransform: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    measureText: () => ({
      width: 8, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2,
      actualBoundingBoxLeft: 0, actualBoundingBoxRight: 8,
      fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2,
    }),
    getImageData: (_x: number, _y: number, width: number, height: number) => {
      const image = new ImageData(width, height);
      image.data[(Math.floor(height / 2) * width + Math.floor(width / 2)) * 4 + 3] = 192;
      return image;
    },
  };
  vi.stubGlobal('navigator', { userAgent: 'Chrome' });
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const width = 40;
  const height = 30;
  const color = { r: 19, g: 37, b: 53, a: 255 };
  const options = { text: '漫画', x: 2, y: 2, scale: 2, color };
  const samples = (pixels: Uint8ClampedArray) => {
    const visible: number[][] = [];
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] > 0) visible.push(Array.from(pixels.subarray(i, i + 4)));
    }
    return visible;
  };

  try {
    const ascii = new Uint8ClampedArray(width * height * 4);
    renderText(ascii, width, height, { ...options, text: 'HIT' });
    expect(samples(ascii)).not.toHaveLength(0);
    expect(fillText).not.toHaveBeenCalled();

    const mask = new Uint8ClampedArray(width * height).fill(128);
    const layouts = [
      {},
      { align: 'center' as const, maxWidth: 30 },
      { vertical: true },
      { pathPoints: [{ x: 0, y: 2 }, { x: 40, y: 2 }] },
    ];
    for (const layout of layouts) {
      const layer = createTextLayerData({ ...options, ...layout });
      const visible = samples(rasterizeTextLayer(layer, width, height, mask));
      expect(visible).toEqual([[19, 37, 53, 96], [19, 37, 53, 96]]);
    }
    expect(samples(rasterizeTextLayer(createTextLayerData({ ...options, text: '　' }), width, height))).toHaveLength(0);
    const large = createTextLayerData({ ...options, text: '大', scale: 160, x: -380, y: -545 });
    expect(samples(rasterizeTextLayer(large, width, height))).not.toHaveLength(0);
    const extreme = createTextLayerData({ ...options, text: '大', scale: 2 ** 53, x: -(2 ** 53), y: 0 });
    expect(samples(rasterizeTextLayer(extreme, width, height))).toHaveLength(0);
    const offscreen = createTextLayerData({ ...options, text: '外', scale: 160, x: width });
    expect(samples(rasterizeTextLayer(offscreen, width, height))).toHaveLength(0);
    expect(fillText.mock.calls.some(([character]) => character === '外')).toBe(false);
    expect(fillText.mock.calls.some(([character]) => character === '漫')).toBe(true);
    expect(fillText.mock.calls.some(([character]) => character === '画')).toBe(true);
  } finally {
    getContext.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('allows emoji joiners and tags after a printable base while rejecting controls and spaces', async () => {
  // Use a fresh scratch canvas independent of earlier text rendering.
  vi.resetModules();
  const fillText = vi.fn();
  vi.stubGlobal('OffscreenCanvas', class {
    getContext() {
      return {
        clearRect: vi.fn(),
        fillText,
        getImageData: () => new ImageData(5, 7),
      };
    }
  });
  try {
    const { rasterizeNativeGlyph } = await import('../src/platform/browser/native-glyph');
    const englandFlag = '🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
    for (const char of ['👩🏽‍🚀', englandFlag]) {
      expect(rasterizeNativeGlyph(char, 5, 7)).not.toBeNull();
      expect(fillText).toHaveBeenCalledWith(char, 2.5, 3.5);
    }
    for (const char of ['\u200D', '\u{E0020}', ' ', 'A\n']) {
      expect(rasterizeNativeGlyph(char, 5, 7)).toBeNull();
    }
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
