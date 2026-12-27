import { expect, it, vi } from 'vitest';
import { createDocument } from '../src/core/document';

it('reuses the WebGL renderer and falls back to CPU until a lost context restores', async () => {
  let lost = false;
  let canvas: HTMLCanvasElement | undefined;
  let gpuError = 'NO_ERROR';
  let failUpload = false;
  let failFragment = false;
  let failVertexBuffer = false;
  let vertexBufferReady = false;
  let readbackBuffer: ArrayBufferLike | undefined;
  let texturesBeforeFailure: number | undefined;
  const compileShader = vi.fn();
  const drawArrays = vi.fn(() => {
    if (!vertexBufferReady) gpuError = 'INVALID_OPERATION';
  });
  const deleteTexture = vi.fn();
  const deleteShader = vi.fn();
  const deleteProgram = vi.fn();
  const useProgram = vi.fn();
  const getShaderParameter = vi.fn(({ type }: { type: string }) => type !== 'FRAGMENT_SHADER' || !failFragment);
  const getProgramParameter = vi.fn(() => true);
  const fakeGl = new Proxy({
    isContextLost: () => lost,
    compileShader,
    drawArrays,
    deleteTexture,
    deleteShader,
    deleteProgram,
    useProgram,
    createShader: (type: string) => ({ type }),
    bufferData: () => {
      vertexBufferReady = !failVertexBuffer;
      if (failVertexBuffer) gpuError = 'OUT_OF_MEMORY';
    },
    createTexture: () => {
      if (texturesBeforeFailure === 0) return null;
      if (texturesBeforeFailure !== undefined) texturesBeforeFailure--;
      return {};
    },
    getShaderParameter,
    getProgramParameter,
    getAttribLocation: () => 0,
    checkFramebufferStatus: () => 'FRAMEBUFFER_COMPLETE',
    getError: () => {
      const error = gpuError;
      gpuError = 'NO_ERROR';
      return error;
    },
    getParameter: (name: string) => name === 'MAX_VIEWPORT_DIMS' ? [1024, 512] : 1024,
    texSubImage2D: () => {
      if (failUpload) {
        gpuError = 'OUT_OF_MEMORY';
        failUpload = false;
      }
    },
    readPixels: (...args: unknown[]) => {
      const pixels = args[args.length - 1] as Uint8Array;
      readbackBuffer = pixels.buffer;
      pixels.set([7, 9, 11, 255]);
    },
  }, {
    get(target, property) {
      if (typeof property !== 'string') return Reflect.get(target, property);
      if (property === 'canvas') return canvas;
      if (property in target) return Reflect.get(target, property);
      if (/^[A-Z_0-9]+$/.test(property)) return property;
      if (property.startsWith('create') || property === 'getUniformLocation') return () => ({});
      return () => undefined;
    },
  });

  vi.stubGlobal('navigator', { userAgent: 'Chrome' });
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');
  getContext.mockImplementation((function (this: HTMLCanvasElement, kind: string) {
    if (kind !== 'webgl2') return null;
    canvas = this;
    return fakeGl as unknown as WebGL2RenderingContext;
  }) as HTMLCanvasElement['getContext']);

  try {
    await vi.dynamicImportSettled();
    const { compositeAuto } = await import('../src/core/gpu-compositor');
    const first = createDocument(4, 4);
    const resized = createDocument(5, 3);
    const pixel = (image: ImageData) => Array.from(image.data.subarray(0, 4));

    const firstImage = compositeAuto(first);
    expect(pixel(firstImage)).toEqual([7, 9, 11, 255]);
    expect(firstImage.data.buffer).toBe(readbackBuffer);
    const resizedImage = compositeAuto(resized);
    expect(pixel(resizedImage)).toEqual([7, 9, 11, 255]);
    expect(resizedImage.data.buffer).toBe(readbackBuffer);
    expect(firstImage.data.buffer).not.toBe(resizedImage.data.buffer);
    expect(pixel(firstImage)).toEqual([7, 9, 11, 255]);
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(compileShader).toHaveBeenCalledTimes(2);
    expect(drawArrays).toHaveBeenCalledTimes(4);

    lost = true;
    const contextLost = new Event('webglcontextlost', { cancelable: true });
    canvas!.dispatchEvent(contextLost);
    expect(contextLost.defaultPrevented).toBe(true);
    expect(pixel(compositeAuto(first))).toEqual([255, 255, 255, 255]);
    expect(drawArrays).toHaveBeenCalledTimes(4);

    lost = false;
    canvas!.dispatchEvent(new Event('webglcontextrestored'));
    expect(pixel(compositeAuto(first))).toEqual([7, 9, 11, 255]);
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(compileShader).toHaveBeenCalledTimes(4);
    expect(drawArrays).toHaveBeenCalledTimes(6);

    expect(pixel(compositeAuto(createDocument(1025, 1)))).toEqual([255, 255, 255, 255]);
    expect(pixel(compositeAuto(createDocument(1, 513)))).toEqual([255, 255, 255, 255]);
    expect(drawArrays).toHaveBeenCalledTimes(6);

    failUpload = true;
    expect(pixel(compositeAuto(first))).toEqual([255, 255, 255, 255]);
    expect(pixel(compositeAuto(first))).toEqual([7, 9, 11, 255]);

    canvas!.dispatchEvent(new Event('webglcontextrestored'));
    texturesBeforeFailure = 1;
    expect(pixel(compositeAuto(first))).toEqual([255, 255, 255, 255]);
    expect(deleteTexture).toHaveBeenCalledTimes(1);
    texturesBeforeFailure = undefined;
    expect(pixel(compositeAuto(first))).toEqual([7, 9, 11, 255]);

    canvas!.dispatchEvent(new Event('webglcontextrestored'));
    failFragment = true;
    deleteShader.mockClear();
    expect(pixel(compositeAuto(first))).toEqual([255, 255, 255, 255]);
    expect(deleteShader.mock.calls.map(([shader]) => shader.type).sort()).toEqual(['FRAGMENT_SHADER', 'VERTEX_SHADER']);
    failFragment = false;
    expect(pixel(compositeAuto(first))).toEqual([7, 9, 11, 255]);

    canvas!.dispatchEvent(new Event('webglcontextrestored'));
    failVertexBuffer = true;
    useProgram.mockClear();
    deleteProgram.mockClear();
    expect(pixel(compositeAuto(first))).toEqual([255, 255, 255, 255]);
    expect(useProgram).not.toHaveBeenCalled();
    expect(deleteProgram).toHaveBeenCalledTimes(1);
    failVertexBuffer = false;
    expect(pixel(compositeAuto(first))).toEqual([7, 9, 11, 255]);
  } finally {
    getContext.mockRestore();
    vi.unstubAllGlobals();
  }
});
