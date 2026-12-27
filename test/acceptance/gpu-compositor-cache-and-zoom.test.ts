import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDocument, createLayerMask, createRasterLayer } from '../../src/core/document';
import { createGpuComposite, disposeGpuCompositor } from '../../src/platform/browser/gpu-compositor';
import { useStore } from '../../src/state/store';
import { Canvas } from '../../src/ui/Canvas';
import { MAX_ZOOM, MIN_ZOOM, resolveCameraPreviewViewport } from '../../src/ui/viewport-zoom';

function mockWebGL() {
  let canvas!: HTMLCanvasElement;
  let lost = false;
  let error = 'NO_ERROR';
  let bound: object;
  const allocated = new Map<object, [number, number]>();
  const texImage2D = vi.fn((_target, _level, _internal, width: number, height: number) => {
    allocated.set(bound, [width, height]);
  });
  const texSubImage2D = vi.fn((_target, _level, _x, _y, width: number, height: number, _format, _type, _pixels) => {
    expect(allocated.get(bound)).toEqual([width, height]);
  });
  const deleteTexture = vi.fn((texture: object) => allocated.delete(texture));
  const clear = vi.fn();
  const bindFramebuffer = vi.fn();
  const framebufferTexture2D = vi.fn();
  const clearColor = vi.fn();
  const createTexture = vi.fn(() => ({}));
  const gl = new Proxy({
    bindTexture: (_target: string, texture: object) => { bound = texture; },
    bindFramebuffer, framebufferTexture2D, clear, clearColor,
    createTexture, texImage2D, texSubImage2D, deleteTexture,
    isContextLost: () => lost,
    checkFramebufferStatus: () => 'FRAMEBUFFER_COMPLETE',
    getError: () => {
      const current = error;
      error = 'NO_ERROR';
      return current;
    },
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getAttribLocation: () => 0,
  }, {
    get(target, key: string) {
      if (key in target) return Reflect.get(target, key);
      if (/^[A-Z_0-9]+$/.test(key)) return key;
      if (key.startsWith('create') || key === 'getUniformLocation') return () => ({});
      return () => undefined;
    },
  });
  vi.stubGlobal('navigator', { userAgent: 'Chrome' });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    canvas = this;
    return gl as unknown as CanvasRenderingContext2D;
  });
  return {
    bindFramebuffer, framebufferTexture2D, clear, clearColor, texImage2D, texSubImage2D, createTexture, deleteTexture,
    lose() {
      lost = true;
      allocated.clear();
      const event = new Event('webglcontextlost', { cancelable: true });
      canvas.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    },
    restore() {
      lost = false;
      canvas.dispatchEvent(new Event('webglcontextrestored'));
    },
    failUpload() {
      texSubImage2D.mockImplementationOnce(() => { error = 'OUT_OF_MEMORY'; });
    },
  };
}

afterEach(() => {
  disposeGpuCompositor();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('WebGL2 compositor texture storage', () => {
  it('allocates FBO and scratch storage once per size and clears the backdrop every frame', () => {
    const gl = mockWebGL();
    const doc = createDocument(4, 3);
    const [base, clipped] = doc.layers;
    clipped.clipping = true;
    clipped.mask = createLayerMask(4, 3);
    expect(createGpuComposite(doc)).toMatchObject({ width: 4, height: 3 });
    expect(gl.texImage2D.mock.calls.map(([, , format, w, h]) => [format, w, h])).toEqual([
      ['RGBA', 4, 3], ['RGBA', 4, 3], ['RGBA', 4, 3], ['R8', 4, 3], ['RGBA', 4, 3],
    ]);

    gl.texImage2D.mockClear();
    gl.texSubImage2D.mockClear();
    gl.clear.mockClear();
    gl.bindFramebuffer.mockClear();
    gl.framebufferTexture2D.mockClear();
    expect(createGpuComposite(doc)).not.toBeNull();
    expect(gl.texImage2D).not.toHaveBeenCalled();
    expect(gl.clearColor).toHaveBeenLastCalledWith(0, 0, 0, 0);
    expect(gl.clear.mock.calls).toEqual([['COLOR_BUFFER_BIT']]);
    expect(gl.bindFramebuffer.mock.invocationCallOrder[0]).toBeLessThan(gl.clear.mock.invocationCallOrder[0]);
    expect(gl.framebufferTexture2D.mock.calls[0][3]).toBe(gl.createTexture.mock.results[0].value);
    expect(gl.texSubImage2D.mock.calls).toEqual([
      ['TEXTURE_2D', 0, 0, 0, 4, 3, 'RGBA', 'UNSIGNED_BYTE', base.pixels],
      ['TEXTURE_2D', 0, 0, 0, 4, 3, 'RGBA', 'UNSIGNED_BYTE', clipped.pixels],
      ['TEXTURE_2D', 0, 0, 0, 4, 3, 'RED', 'UNSIGNED_BYTE', clipped.mask],
      ['TEXTURE_2D', 0, 0, 0, 4, 3, 'RGBA', 'UNSIGNED_BYTE', base.pixels],
    ]);

    expect(createGpuComposite(createDocument(3, 4))).toMatchObject({ width: 3, height: 4 });
    expect(gl.texImage2D).toHaveBeenCalledTimes(5);
    expect(gl.texImage2D.mock.calls.every(([, , , w, h]) => w === 3 && h === 4)).toBe(true);
  });

  it('keeps a bounded working set and streams layers that exceed the cache', () => {
    const gl = mockWebGL();
    const doc = createDocument(2, 2);
    for (let i = 0; i < 24; i += 1) doc.layers.push(createRasterLayer(2, 2, String(i)));
    expect(createGpuComposite(doc, { rev: 1, pageSession: 1, dirtyLayerId: null })).not.toBeNull();
    expect(gl.createTexture).toHaveBeenCalledTimes(5 + 24);
    gl.texSubImage2D.mockClear();
    gl.texImage2D.mockClear();

    expect(createGpuComposite(doc, { rev: 2, pageSession: 1, dirtyLayerId: doc.activeLayerId })).not.toBeNull();
    expect(gl.texImage2D).not.toHaveBeenCalled();
    expect(gl.texSubImage2D.mock.calls.map((call) => call[8])).toEqual([
      doc.layers[1].pixels, doc.layers[24].pixels, doc.layers[25].pixels,
    ]);
  });

  it('reuses unchanged pixel references only across a verified edit of another layer', () => {
    const gl = mockWebGL();
    const doc = createDocument(4, 3);
    const [base, paint] = doc.layers;
    paint.clipping = true;
    const composite = (rev: number, dirtyLayerId: string | null = paint.id, pageSession = 1) =>
      createGpuComposite(doc, { rev, pageSession, dirtyLayerId });
    const uploads = () => gl.texSubImage2D.mock.calls.map((call) => call[8]);

    expect(composite(1, null)).not.toBeNull();
    expect(uploads()).toEqual([base.pixels, paint.pixels]);
    gl.texSubImage2D.mockClear();
    gl.texImage2D.mockClear();

    paint.pixels![0] = 27;
    expect(composite(2)).not.toBeNull();
    expect(gl.texImage2D).not.toHaveBeenCalled();
    expect(uploads()).toEqual([paint.pixels]);

    gl.texSubImage2D.mockClear();
    base.pixels = base.pixels!.slice();
    expect(composite(3)).not.toBeNull();
    expect(uploads()).toEqual([base.pixels, paint.pixels]);

    gl.texSubImage2D.mockClear();
    base.pixels[0] = 45;
    expect(composite(4, null)).not.toBeNull();
    expect(uploads()).toEqual([base.pixels, paint.pixels]);

    gl.texSubImage2D.mockClear();
    expect(composite(6)).not.toBeNull();
    expect(uploads()).toEqual([base.pixels, paint.pixels]);
    gl.texSubImage2D.mockClear();
    expect(composite(7, paint.id, 2)).not.toBeNull();
    expect(uploads()).toEqual([base.pixels, paint.pixels]);

    gl.failUpload();
    expect(composite(8, paint.id, 2)).toBeNull();
    gl.texSubImage2D.mockClear();
    expect(composite(9, paint.id, 2)).not.toBeNull();
    expect(uploads()).toEqual([base.pixels, paint.pixels]);

    gl.lose();
    expect(composite(10)).toBeNull();
    gl.texSubImage2D.mockClear();
    gl.restore();
    expect(composite(10)).not.toBeNull();
    expect(gl.texImage2D).toHaveBeenCalledTimes(7);
    expect(uploads()).toEqual([base.pixels, paint.pixels]);

    disposeGpuCompositor();
    expect(gl.deleteTexture.mock.calls.map(([texture]) => texture)).toEqual(expect.arrayContaining(
      gl.createTexture.mock.results.slice(-7).map(({ value }) => value),
    ));
    expect(gl.deleteTexture).toHaveBeenCalledTimes(7);
  });
});

describe('Canvas live pigment', () => {
  it.each([
    [true, [128, 0, 128, 255]],
    [undefined, [255, 0, 0, 255]],
  ] as const)('renders live RGB with watercolor set to %s', async (waterColor, expected) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const putImageData = vi.fn<(image: ImageData) => void>();
    const drawImage = vi.fn();
    const ctx = new Proxy({ putImageData, drawImage }, {
      get: (target, key) => Reflect.get(target, key) ?? (() => undefined),
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const store = useStore.getState();
    store.newDocument(16, 16, 'pigment-preview');
    store.setTool('brush');
    store.setPrimary({ r: 255, g: 0, b: 0, a: 255 });
    store.setBrush({
      waterColor, shape: 'pixel', size: 1, opacity: 1, flow: 1, pressureSize: false, pressureOpacity: false,
    });
    const doc = useStore.getState().doc;
    const pixels = doc.layers.find(({ id }) => id === doc.activeLayerId)!.pixels!;
    const pixelOffset = (5 * doc.width + 5) * 4;
    pixels.set([0, 0, 255, 255], pixelOffset);
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(Canvas));
        await vi.dynamicImportSettled();
      });
      putImageData.mockClear();
      act(() => store.beginStroke({ x: 5.5, y: 5.5, pressure: 1, t: 0 }));
      const [image] = putImageData.mock.lastCall!;
      const [, , , , , x, y] = drawImage.mock.lastCall!;
      const offset = ((5 - y) * image.width + (5 - x)) * 4;
      expect([...image.data.subarray(offset, offset + 4)]).toEqual(expected);
      expect([...pixels.subarray(pixelOffset, pixelOffset + 4)]).toEqual([0, 0, 255, 255]);
    } finally {
      act(() => root.unmount());
      store.endStroke();
      host.remove();
    }
  });
});

describe('camera preview zoom', () => {
  const base = { zoom: 0.0385, panX: 96, panY: 16, rotation: 0 };
  const pose = { x: 0, y: 0, zoom: 1, rotationDeg: 0 };
  const doc = { width: 8000, height: 8000 };
  const stage = { width: 500, height: 340 };
  const unmeasured = { width: 0, height: 0 };

  it('zooms out below an already sub-5% baseline and keeps the camera centered', () => {
    const viewport = resolveCameraPreviewViewport(base, { ...pose, zoom: 0.25 }, doc, stage);
    expect(viewport.zoom).toBeCloseTo(0.009625, 10);
    expect(viewport.panX + doc.width / 2 * viewport.zoom).toBeCloseTo(stage.width / 2);
    expect(viewport.panY + doc.height / 2 * viewport.zoom).toBeCloseTo(stage.height / 2);
  });

  it.each([0, -1, NaN, Infinity, -Infinity])('uses base zoom for invalid pose zoom %s', (zoom) => {
    expect(resolveCameraPreviewViewport(base, { ...pose, zoom }, doc, unmeasured)).toEqual(base);
    expect(resolveCameraPreviewViewport({ ...base, zoom: 0.8 }, { ...pose, zoom }, doc, stage).zoom).toBe(0.8);
  });

  it('defaults invalid baseline pan and rotation to zero even without a measured stage', () => {
    const invalid = { ...base, panX: NaN, panY: NaN, rotation: NaN };
    expect(resolveCameraPreviewViewport(invalid, pose, doc, unmeasured)).toEqual({
      zoom: base.zoom, rotation: 0, panX: 0, panY: 0,
    });
  });

  it('preserves the normal zoom bounds and a safe fallback for an invalid baseline', () => {
    const normal = { ...base, zoom: 1 };
    expect(resolveCameraPreviewViewport(normal, { ...pose, zoom: 0.01 }, doc, stage).zoom).toBe(MIN_ZOOM);
    expect(resolveCameraPreviewViewport(normal, { ...pose, zoom: 100 }, doc, stage).zoom).toBe(MAX_ZOOM);
    expect(resolveCameraPreviewViewport({ ...base, zoom: NaN }, pose, doc, stage).zoom).toBe(MIN_ZOOM);
  });
});
