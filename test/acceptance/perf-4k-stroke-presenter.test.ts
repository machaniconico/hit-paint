import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeLayer, createDocument, createRasterLayer } from '../../src/core/document';
import { HISTORY_CONFLICT, History, pixelDiffCommand } from '../../src/core/history';
import { TiledCoverageBuffer } from '../../src/engine/tiled-coverage';
import * as compositor from '../../src/core/gpu-compositor';
import { createZeroReadbackPresenter } from '../../src/platform/browser/viewport-presenter';
import { getDirtyRectHint, type DirtyRect } from '../../src/state/dirty-rect-hint';
import { getActiveStroke, getActiveStrokeForPreview, useStore } from '../../src/state/store';
import { Canvas } from '../../src/ui/Canvas';
import * as overlays from '../../src/ui/canvas-overlays';

const { syncPresenterMount, unmountPresenter, watchPresenterContext } = overlays;

afterEach(() => { vi.restoreAllMocks(); });

const pixels = () => activeLayer(useStore.getState().doc)!.pixels!;
const equal = (expected: Uint8ClampedArray) => {
  const actual = pixels();
  expect(actual.length).toBe(expected.length);
  expect(actual.every((v, i) => v === expected[i])).toBe(true);
};
const sample = { x: 256, y: 256, pressure: 1, t: 0 };

function setup(size = 8) {
  const store = useStore.getState();
  store.newDocument(512, 512, '1 MiB');
  store.setTool('brush');
  store.setPrimary({ r: 255, g: 40, b: 20, a: 255 });
  store.setBrush({ size, pressureSize: false, hardness: 1, opacity: 1, flow: 1 });
  return store;
}

it.each(['brush', 'eraser'] as const)('renders a sparse diagonal %s with tiled coverage and reuses the overlay', async (tool) => {
  const putImageData = vi.fn();
  const drawImage = vi.fn();
  const context = {
    putImageData, drawImage, clearRect: vi.fn(), fillRect: vi.fn(), save: vi.fn(),
    restore: vi.fn(), translate: vi.fn(), rotate: vi.fn(), scale: vi.fn(),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    kind => kind === '2d' ? context as unknown as CanvasRenderingContext2D : null,
  );
  const materialize = vi.spyOn(TiledCoverageBuffer.prototype, 'materialize');
  const blocks = vi.spyOn(TiledCoverageBuffer.prototype, 'forEachCoverageBlock');
  const canvasWidth = vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set');
  const canvasHeight = vi.spyOn(HTMLCanvasElement.prototype, 'height', 'set');
  const store = setup(5);
  const width = 257;
  const height = 193;
  store.newDocument(width, height, 'Sparse edge tiles');
  store.resetViewport();
  store.setTool(tool);
  const root = createRoot(document.createElement('div'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () => {
      root.render(createElement(Canvas));
    });
    act(() => store.beginStroke({ x: 5, y: 3, pressure: 1, t: 0 }));
    const engine = getActiveStrokeForPreview()!.engine;
    const legacyGetter = vi.spyOn(engine, 'coverage', 'get');
    act(() => store.extendStroke({ x: 254, y: 189, pressure: 1, t: 20 }));
    expect(blocks).toHaveBeenCalled();
    expect(materialize).not.toHaveBeenCalled();
    expect(legacyGetter).not.toHaveBeenCalled();
    const [image, , , , , w, h] = putImageData.mock.lastCall!;
    const [overlay, sx, sy, sw, sh, left, top] = drawImage.mock.lastCall!;
    expect([sx, sy, sw, sh]).toEqual([0, 0, w, h]);
    expect(w * h).toBeGreaterThan(40_000);

    const expected = new Uint8ClampedArray(image.data.length);
    const coverage = engine.coverage;
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        const alpha = coverage[(top + row) * width + left + col];
        if (alpha <= 0) continue;
        expected.set(tool === 'eraser' ? [255, 255, 255, alpha * 128] : [255, 40, 20, alpha * 255],
          (row * image.width + col) * 4);
      }
    }
    expect(Buffer.from(image.data).equals(Buffer.from(expected))).toBe(true);
    expect(expected.some(byte => byte !== 0)).toBe(true);

    legacyGetter.mockClear();
    canvasWidth.mockClear();
    canvasHeight.mockClear();
    act(() => store.extendStroke({ x: 252, y: 184, pressure: 1, t: 22 }));
    expect(putImageData.mock.lastCall![0]).toBe(image);
    expect(drawImage.mock.lastCall![0]).toBe(overlay);
    expect(canvasWidth).not.toHaveBeenCalled();
    expect(canvasHeight).not.toHaveBeenCalled();
    expect(legacyGetter).not.toHaveBeenCalled();

    // A document with a different row stride must still use flat legacy indexing.
    const doc = useStore.getState().doc;
    const narrowWidth = 100;
    blocks.mockClear();
    act(() => useStore.setState({ doc: { ...doc, width: narrowWidth } }));
    expect(blocks).not.toHaveBeenCalled();
    expect(legacyGetter).toHaveBeenCalledOnce();
    expect(putImageData.mock.lastCall).toEqual([image, 0, 0, 0, 0, narrowWidth, height]);
    expected.fill(0);
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < narrowWidth; col++) {
        const alpha = coverage[row * narrowWidth + col];
        if (alpha <= 0) continue;
        expected.set(tool === 'eraser' ? [255, 255, 255, alpha * 128] : [255, 40, 20, alpha * 255],
          (row * image.width + col) * 4);
      }
    }
    expect(Buffer.from(image.data).equals(Buffer.from(expected))).toBe(true);
    act(() => useStore.setState({ doc }));
  } finally {
    act(() => root.unmount());
    store.endStroke();
    vi.unstubAllGlobals();
  }
});

describe('Large stroke history', () => {
  it('borrows at begin and copies only the destination and bounded diff on commit', () => {
    const store = setup();
    const original = pixels().slice();
    const slice = vi.spyOn(pixels(), 'slice');
    const set = vi.spyOn(Uint8ClampedArray.prototype, 'set');
    store.beginStroke(sample);
    expect(slice).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    set.mockRestore();
    store.endStroke();
    expect(slice.mock.calls.filter(args => !args.length)).toHaveLength(1);
    expect(slice.mock.calls.some(([a, b]) => a! > 0 && b! < original.length)).toBe(true);
    const painted = pixels().slice();
    expect(painted.some(Boolean)).toBe(true);
    store.undo();
    equal(original);
    store.redo();
    equal(painted);
  });

  it('owns both snapshots even if the original and published arrays are overwritten', () => {
    const store = setup(1024);
    const source = pixels();
    const original = source.slice();
    store.beginStroke(sample);
    store.endStroke();
    const painted = pixels().slice();
    expect(painted[0]).toBe(255);
    expect(painted[painted.length - 1]).toBe(255);
    source.fill(99);
    pixels().fill(77);
    store.undo();
    equal(original);
    store.redo();
    equal(painted);
  });

  it('undoes brush and dodge separately against the latest layer', () => {
    const store = setup();
    const original = pixels().fill(120).slice();
    store.beginStroke(sample);
    store.effectBrushDab('dodge', 48, 48);
    const dodged = pixels().slice();
    expect(dodged.some(v => v !== 120)).toBe(true);
    store.endStroke();
    store.undo();
    equal(dodged);
    store.undo();
    equal(original);
  });

  it('detaches the write guard when a borrowed stroke ends or gets replaced', () => {
    const store = setup();
    const source = pixels();
    store.beginStroke(sample);
    store.beginStroke(sample);
    source.fill(42, 0, 8);
    store.endStroke();
    expect(source.fill).toBe(Uint8ClampedArray.prototype.fill);
    expect(source.set).toBe(Uint8ClampedArray.prototype.set);
    store.undo();
    equal(new Uint8ClampedArray(source.length));
  });

  it('materializes on exposure and includes external changes beyond the stamps', () => {
    const store = setup();
    const original = pixels().slice();
    store.beginStroke(sample);
    const live = getActiveStroke()!;
    expect(live.before).not.toBe(pixels());
    pixels()[0] = 11;
    live.engine.coverage[512 * 512 - 1] = 1;
    store.endStroke();
    expect(pixels()[pixels().length - 1]).toBe(255);
    store.undo();
    equal(original);
  });

  it('restricts the diff to the requested byte interval, including the last word', () => {
    const before = new Uint8ClampedArray(64);
    const target = before.slice().fill(1);
    const cmd = pixelDiffCommand('range', () => target, before, target, undefined, { start: 16, end: 32 }, true);
    cmd.undo();
    expect(target).toEqual(new Uint8ClampedArray(64).fill(1).fill(0, 16, 32));
    cmd.redo();
    expect(target.every(v => v === 1)).toBe(true);
  });
});

function mockWebGL() {
  const calls = {
    texImage2D: vi.fn(), texSubImage2D: vi.fn(), scissor: vi.fn(), drawArrays: vi.fn(),
    pixelStorei: vi.fn(), deleteTexture: vi.fn(), readPixels: vi.fn(),
  };
  const gl = new Proxy<Record<string, unknown>>({
    ...calls, getParameter: () => null, getError: () => 'NO_ERROR', isContextLost: () => false,
  }, {
    get: (obj, key: string) => obj[key] ?? (/^[A-Z_0-9]+$/.test(key) ? key : () => ({})),
  });
  return { gl, calls };
}

function scene() {
  const { gl, calls } = mockWebGL();
  const presenter = createZeroReadbackPresenter({
    getContext: () => gl, addEventListener() {}, removeEventListener() {},
  } as unknown as HTMLCanvasElement)!;
  const layers = Array.from({ length: 5 }, () => createRasterLayer(32, 16));
  const active = layers[2];
  const doc = { ...createDocument(32, 16), layers, activeLayerId: active.id };
  expect(presenter.setDocument(doc, active.id)).toBe(true);
  vi.clearAllMocks();
  const next = { ...doc, layers: layers.map(l => l === active ? { ...l, pixels: l.pixels!.slice() } : l) };
  return { presenter, doc, next, calls };
}

describe('Cached WebGL2 chain', () => {
  it('uploads one clamped subregion and redraws only active and upper passes', () => {
    const { presenter, next, calls } = scene();
    expect(presenter.setDocument(next, next.activeLayerId, { x: 3, y: 5, width: 7, height: 20 })).toBe(true);
    expect(calls.texImage2D).not.toHaveBeenCalled();
    expect(calls.texSubImage2D).toHaveBeenCalledTimes(1);
    expect(calls.texSubImage2D.mock.calls[0].slice(2, 6)).toEqual([3, 5, 7, 11]);
    expect(calls.texSubImage2D.mock.calls[0][8]).toBe(next.layers[2].pixels);
    expect(calls.scissor).toHaveBeenCalledWith(3, 5, 7, 11);
    expect(calls.drawArrays).toHaveBeenCalledTimes(3);
    expect(calls.pixelStorei.mock.calls.slice(-3)).toEqual([
      ['UNPACK_ROW_LENGTH', 0], ['UNPACK_SKIP_PIXELS', 0], ['UNPACK_SKIP_ROWS', 0],
    ]);
    presenter.dispose();
    expect(calls.deleteTexture).toHaveBeenCalledTimes(10);
  });

  it.each([1, 4])('rebuilds after an in-place edit to layer %i without a dirty rect', index => {
    const { presenter, doc, calls } = scene();
    const edited = doc.layers[index].pixels!.fill(255);
    expect(presenter.setDocument(doc, doc.activeLayerId)).toBe(true);
    expect(calls.texImage2D.mock.calls.some(args => args[8] === edited)).toBe(true);
    expect(calls.drawArrays).toHaveBeenCalledTimes(5);
    expect(calls.texSubImage2D.mock.calls[0].slice(2, 6)).toEqual([0, 0, 32, 16]);
    expect(calls.scissor).not.toHaveBeenCalled();
    presenter.dispose();
  });

  it.each([null, { x: 32, y: 0, width: 2, height: 2 }])('uploads the full active layer with dirty rect %j', rect => {
    const { presenter, next, calls } = scene();
    expect(presenter.setDocument(next, next.activeLayerId, rect)).toBe(true);
    expect(calls.texImage2D).not.toHaveBeenCalled();
    expect(calls.drawArrays).toHaveBeenCalledTimes(5);
    expect(calls.texSubImage2D).toHaveBeenCalledOnce();
    expect(calls.texSubImage2D.mock.calls[0].slice(2, 6)).toEqual([0, 0, 32, 16]);
    expect(calls.texSubImage2D.mock.calls[0][8]).toBe(next.layers[2].pixels);
    expect(calls.scissor).not.toHaveBeenCalled();
    presenter.dispose();
  });

  it('keeps masks and clipping sources resident during partial updates', () => {
    const { presenter, next, calls } = scene();
    next.layers = next.layers.map((layer, i) => ({
      ...layer, clipping: i === 3, mask: new Uint8ClampedArray(32 * 16).fill(127),
    }));
    expect(presenter.setDocument(next, next.activeLayerId)).toBe(true);
    vi.clearAllMocks();
    const layers = next.layers.map((l, i) => i === 2 ? { ...l, pixels: l.pixels!.slice() } : l);
    expect(presenter.setDocument({ ...next, layers }, next.activeLayerId, { x: 2, y: 3, width: 4, height: 5 })).toBe(true);
    expect(calls.texImage2D).not.toHaveBeenCalled();
    expect(calls.texSubImage2D).toHaveBeenCalledTimes(1);
    presenter.dispose();
  });

  it('releases the chain on subimage failure and rebuilds on retry', () => {
    const { presenter, next, calls } = scene();
    calls.texSubImage2D.mockImplementationOnce(() => { throw new Error('upload failed'); });
    expect(presenter.setDocument(next, next.activeLayerId, { x: 0, y: 0, width: 2, height: 2 })).toBe(false);
    expect(calls.deleteTexture).toHaveBeenCalledTimes(10);
    expect(presenter.setDocument(next, next.activeLayerId)).toBe(true);
    expect(calls.drawArrays).toHaveBeenCalledTimes(5);
    presenter.dispose();
  });

  it.each(['opacity', 'pixels'])('rebuilds for another layer’s %s change', key => {
    const { presenter, next, calls } = scene();
    if (key === 'opacity') next.layers[1] = { ...next.layers[1], opacity: 0.5 };
    else next.layers[4] = { ...next.layers[4], pixels: next.layers[4].pixels!.slice() };
    expect(presenter.setDocument(next, next.activeLayerId, { x: 0, y: 0, width: 2, height: 2 })).toBe(true);
    const uploads = calls.texImage2D.mock.calls.map(args => args[8]);
    expect(uploads).toEqual(key === 'pixels' ? [next.layers[4].pixels] : []);
    expect(calls.drawArrays).toHaveBeenCalledTimes(5);
    expect(calls.texSubImage2D.mock.calls[0].slice(2, 6)).toEqual([0, 0, 32, 16]);
    expect(calls.scissor).not.toHaveBeenCalled();
    presenter.dispose();
  });
});

describe('Canvas pixel history', () => {
  async function mount(width = 32, height = 16, count = 3) {
    const context = {
      putImageData: vi.fn(), drawImage: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
      save: vi.fn(), restore: vi.fn(), translate: vi.fn(), rotate: vi.fn(), scale: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      kind => kind === '2d' ? context as unknown as CanvasRenderingContext2D : null,
    );
    const canvas = document.createElement('canvas');
    const { gl, calls } = mockWebGL();
    vi.spyOn(canvas, 'getContext').mockReturnValue(gl as unknown as WebGL2RenderingContext);
    const presenter = createZeroReadbackPresenter(canvas)!;
    const setDocument = vi.spyOn(presenter, 'setDocument');
    vi.spyOn(overlays, 'createBrowserZeroReadbackPresenter').mockReturnValue(presenter);
    const store = setup();
    store.newDocument(32, 16);
    const root = createRoot(document.createElement('div'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const dispose = () => {
      act(() => root.unmount());
      store.newDocument(32, 16);
      vi.unstubAllGlobals();
    };
    try {
      act(() => root.render(createElement(Canvas)));
      await act(() => vi.dynamicImportSettled());
      const layers = Array.from({ length: count }, () => createRasterLayer(width, height));
      const doc = { ...useStore.getState().doc, width, height, layers, activeLayerId: layers[count - 1].id };
      act(() => store.loadDocument(doc));
    } catch (error) {
      dispose();
      throw error;
    }
    return { store, canvas, calls, setDocument, dispose };
  }

  it('reuses BelowCache for brush replay and fill apply/undo/redo at 4K with 20 layers', async () => {
    const width = 3840, height = 2160;
    const { store, calls, setDocument, dispose } = await mount(width, height, 20);
    const expectUpload = (action: () => void, rect: DirtyRect) => {
      vi.clearAllMocks();
      act(action);
      expect(setDocument).toHaveBeenCalledOnce();
      const { doc } = useStore.getState();
      expect(setDocument).toHaveBeenCalledWith(doc, doc.activeLayerId, rect);
      expect(calls.texImage2D).not.toHaveBeenCalled();
      expect(calls.texSubImage2D).toHaveBeenCalledOnce();
      expect(calls.texSubImage2D.mock.calls[0].slice(2, 6)).toEqual([rect.x, rect.y, rect.width, rect.height]);
      expect(calls.texSubImage2D.mock.calls[0][8]).toBe(pixels());
      expect(calls.drawArrays).toHaveBeenCalledOnce();
    };
    const offset = (sample.y * width + sample.x) * 4;
    try {
      act(() => store.beginStroke(sample));
      const { engine } = getActiveStrokeForPreview()!;
      act(() => store.endStroke());
      const { x, y, w, h } = engine.getBounds()!;
      expect(w * h).toBeLessThan(width * height);
      const strokeRect = { x, y, width: w, height: h };
      expectUpload(() => store.undo(), strokeRect);
      expect(pixels()[offset + 3]).toBe(0);
      expectUpload(() => store.redo(), strokeRect);
      expect(pixels()[offset]).toBe(255);

      act(() => store.setPrimary({ r: 12, g: 34, b: 56, a: 255 }));
      const fullRect = { x: 0, y: 0, width, height };
      expectUpload(() => store.floodFillAt(sample.x, sample.y), fullRect);
      expect(pixels()[offset]).toBe(12);
      expectUpload(() => store.undo(), fullRect);
      expect(pixels()[offset]).toBe(255);
      expectUpload(() => store.redo(), fullRect);
      expect(pixels()[offset]).toBe(12);
      expect(Object.keys(useStore.getState())).toHaveLength(177 + 7); // Includes the soft-proof slice.
    } finally {
      dispose();
    }
  }, 15_000);

  it('uploads a recorded in-place active edit and rebuilds for inactive edit apply/undo/redo', async () => {
    const { store, calls, setDocument, dispose } = await mount();
    const { doc } = useStore.getState();
    const recordEdit = (layer: typeof doc.layers[number]) => {
      const before = layer.pixels!.slice();
      layer.pixels!.set([255, 0, 0, 255]);
      store.commitEdit('Pixels', layer.id, before);
    };
    try {
      vi.clearAllMocks();
      act(() => recordEdit(activeLayer(doc)!));
      expect(setDocument).toHaveBeenLastCalledWith(doc, doc.activeLayerId, { x: 0, y: 0, width: 32, height: 16 });
      expect(calls.texImage2D).not.toHaveBeenCalled();
      expect(calls.texSubImage2D).toHaveBeenCalledOnce();

      for (const action of [() => recordEdit(doc.layers[0]), store.undo, store.redo]) {
        vi.clearAllMocks();
        act(() => { action(); });
        const { doc, rev } = useStore.getState();
        expect(getDirtyRectHint(rev, doc)).toBeNull();
        expect(setDocument.mock.calls).toEqual([[doc, doc.activeLayerId, null]]);
        expect(calls.texImage2D).toHaveBeenCalled();
        expect(calls.scissor).not.toHaveBeenCalled();
        for (const args of calls.texSubImage2D.mock.calls) {
          expect(args.slice(2, 6)).toEqual([0, 0, 32, 16]);
        }
      }
    } finally {
      dispose();
    }
  });

  it.each(['stroke', 'fill'])('publishes no dirty rect when %s replay encounters HISTORY_CONFLICT', async edit => {
    const { store, calls, setDocument, dispose } = await mount();
    const push = vi.spyOn(History.prototype, 'push');
    try {
      act(() => {
        if (edit === 'fill') store.floodFillAt(8, 8);
        else {
          store.beginStroke({ ...sample, x: 8, y: 8 });
          store.endStroke();
        }
      });
      const undo = vi.spyOn(push.mock.lastCall![0], 'undo');
      const { doc } = useStore.getState();
      // A duplicate owner ID makes replaceOwnedLayer reject the replay.
      act(() => useStore.setState({ doc: { ...doc, layers: [...doc.layers, activeLayer(doc)!] } }));
      const before = useStore.getState();
      vi.clearAllMocks();
      act(() => { store.undo(); });
      expect(undo).toHaveReturnedWith(HISTORY_CONFLICT);
      expect(useStore.getState()).toBe(before);
      expect(getDirtyRectHint(before.rev + 1, before.doc)).toBeNull();
      expect(setDocument).not.toHaveBeenCalled();

      act(store.bump);
      expect(setDocument.mock.calls).toEqual([[before.doc, before.doc.activeLayerId, null]]);
      expect(calls.texImage2D).toHaveBeenCalled();
      expect(calls.scissor).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it('does not expose a prepared fill if history never publishes it', async () => {
    const { store, setDocument, dispose } = await mount();
    const before = useStore.getState();
    vi.spyOn(History.prototype, 'push').mockImplementationOnce(() => { throw new Error('Push failed'); });
    try {
      setDocument.mockClear();
      expect(() => store.floodFillAt(8, 8)).toThrow('Push failed');
      expect(useStore.getState()).toBe(before);
      expect(getDirtyRectHint(before.rev + 1, before.doc)).toBeNull();
      expect(setDocument).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it('rebuilds when edits are batched, the GPU context is restored, or the page session changes', async () => {
    const { store, canvas, calls, setDocument, dispose } = await mount();
    try {
      for (const action of [
        () => {
          const inactive = useStore.getState().doc.layers[0];
          const before = inactive.pixels!.slice();
          inactive.pixels!.set([255, 0, 0, 255]);
          store.commitEdit('Inactive pixels', inactive.id, before);
          store.floodFillAt(8, 8);
        },
        () => {
          store.undo();
          canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
          canvas.dispatchEvent(new Event('webglcontextrestored'));
        },
        () => store.loadDocument(useStore.getState().doc),
      ]) {
        vi.clearAllMocks();
        act(action);
        const { doc } = useStore.getState();
        expect(setDocument.mock.lastCall?.[0]).toBe(doc);
        for (const [, , rect] of setDocument.mock.calls) expect(rect).toBeNull();
        expect(calls.texImage2D).toHaveBeenCalled();
        expect(calls.scissor).not.toHaveBeenCalled();
        for (const args of calls.texSubImage2D.mock.calls) {
          expect(args.slice(2, 6)).toEqual([0, 0, 32, 16]);
        }
      }
    } finally {
      dispose();
    }
  });
});

describe('WebGL2 canvas mount', () => {
  it('clears a shrinking eraser overlay, tints its active rectangle, and releases scratch canvases', async () => {
    const context = {
      putImageData: vi.fn(), drawImage: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
      save: vi.fn(), restore: vi.fn(), translate: vi.fn(), rotate: vi.fn(), scale: vi.fn(),
    };
    const gpu = document.createElement('canvas');
    const { gl } = mockWebGL();
    vi.spyOn(gpu, 'getContext').mockReturnValue(gl as unknown as WebGL2RenderingContext);
    const presenter = createZeroReadbackPresenter(gpu)!;
    vi.spyOn(overlays, 'createBrowserZeroReadbackPresenter').mockReturnValue(presenter);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, kind) {
      return kind === '2d' ? { ...context, canvas: this } as unknown as CanvasRenderingContext2D : null;
    });
    const store = setup(128);
    store.setTool('eraser');
    const root = createRoot(document.createElement('div'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let lastOverlay: HTMLCanvasElement | undefined;
    try {
      act(() => root.render(createElement(Canvas)));
      await act(() => vi.dynamicImportSettled());
      act(() => store.beginStroke(sample));
      const [pooled, , , oldWidth, oldHeight] = context.drawImage.mock.lastCall!;
      act(() => {
        store.endStroke();
        store.setBrush({ size: 8 });
      });

      context.clearRect.mockClear();
      context.fillRect.mockClear();
      act(() => store.beginStroke(sample));
      const [reused, , , width, height] = context.drawImage.mock.lastCall!;
      expect(reused).toBe(pooled);
      expect(width).toBeLessThan(oldWidth);
      expect(height).toBeLessThan(oldHeight);
      const cleared = context.clearRect.mock.calls.findIndex(args =>
        args[0] === 0 && args[1] === 0 && args[2] === oldWidth && args[3] === oldHeight);
      expect(cleared).toBeGreaterThanOrEqual(0);
      const uploads = context.putImageData.mock.invocationCallOrder;
      expect(context.clearRect.mock.invocationCallOrder[cleared]).toBeLessThan(uploads[uploads.length - 1]);
      expect(context.fillRect.mock.calls).toEqual([[0, 0, width, height]]);

      act(() => {
        store.endStroke();
        store.setBrush({ size: 1024 });
        store.beginStroke(sample);
      });
      const [largeOverlay] = context.drawImage.mock.lastCall!;
      const [largeImage] = context.putImageData.mock.lastCall!;
      expect(largeOverlay.width * largeOverlay.height).toBeGreaterThan(256 * 256);

      act(() => {
        store.endStroke();
        store.setBrush({ size: 8 });
        store.beginStroke(sample);
      });
      expect([largeOverlay.width, largeOverlay.height]).toEqual([0, 0]);
      [lastOverlay] = context.drawImage.mock.lastCall!;
      expect(lastOverlay).not.toBe(largeOverlay);
      expect(context.putImageData.mock.lastCall![0]).not.toBe(largeImage);
    } finally {
      act(() => root.unmount());
      store.endStroke();
      vi.unstubAllGlobals();
    }
    expect([lastOverlay?.width, lastOverlay?.height]).toEqual([0, 0]);
  });

  it('draws the loading fallback on the CPU and reuses one WebGL2 context across page sessions', async () => {
    const context = {
      putImageData: vi.fn(), drawImage: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
      save: vi.fn(), restore: vi.fn(), translate: vi.fn(), rotate: vi.fn(), scale: vi.fn(),
    };
    const { gl, calls } = mockWebGL();
    const request = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockImplementation((kind) => kind === '2d'
        ? context as unknown as CanvasRenderingContext2D : gl as unknown as WebGL2RenderingContext);
    const auto = vi.spyOn(compositor, 'compositeAuto');
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Test Browser');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const store = useStore.getState();
    store.newDocument(32, 16, 'Initial');
    const render = () => root.render(createElement(StrictMode, null,
      createElement(Canvas, { key: useStore.getState().pageSession })));
    const webglRequests = () => request.mock.calls.filter(([kind]) => kind === 'webgl2');
    try {
      act(render);
      expect(context.putImageData).toHaveBeenCalled();
      expect(webglRequests()).toHaveLength(0);
      await act(() => vi.dynamicImportSettled());
      const gpuCanvas = host.querySelector('.paint-gpu-canvas');
      expect(gpuCanvas).toBeInstanceOf(HTMLCanvasElement);
      expect(webglRequests()).toHaveLength(1);

      act(() => {
        store.newDocument(64, 32, 'Next page session');
        render();
      });
      await act(() => vi.dynamicImportSettled());
      expect(host.querySelector('.paint-gpu-canvas')).toBe(gpuCanvas);
      expect(webglRequests()).toHaveLength(1);
      expect(auto).not.toHaveBeenCalled();
      expect(calls.readPixels).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('prevents context loss while the cached presenter is unmounted and recovers on remount', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Test Browser');
    const { gl } = mockWebGL();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(gl as unknown as WebGL2RenderingContext);
    const presenter = overlays.createBrowserZeroReadbackPresenter()!;
    const doc = createDocument(32, 16);
    let remounted: typeof presenter | null = null;
    try {
      unmountPresenter(presenter);
      const lost = new Event('webglcontextlost', { cancelable: true });
      presenter.canvas.dispatchEvent(lost);
      expect(lost.defaultPrevented).toBe(true);

      remounted = overlays.createBrowserZeroReadbackPresenter();
      expect(remounted).toBe(presenter);
      expect(presenter.setDocument(doc, doc.activeLayerId)).toBe(false);
      presenter.canvas.dispatchEvent(new Event('webglcontextrestored'));
      expect(presenter.setDocument(doc, doc.activeLayerId)).toBe(true);
    } finally {
      unmountPresenter(remounted ?? presenter);
    }
  });

  it('observes both context events until unsubscribed', () => {
    const canvas = document.createElement('canvas');
    const onChange = vi.fn();
    const unsubscribe = watchPresenterContext(canvas, onChange);
    canvas.dispatchEvent(new Event('webglcontextlost'));
    expect(onChange).toHaveBeenCalledTimes(1);
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(onChange).toHaveBeenCalledTimes(2);

    unsubscribe();
    canvas.dispatchEvent(new Event('webglcontextlost'));
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('layers the GPU canvas beneath the overlay and follows the viewport across fallback and recovery', () => {
    const area = document.createElement('div');
    area.className = 'canvas-area';
    const overlay = document.createElement('canvas');
    overlay.className = 'paint-canvas';
    area.append(overlay);
    const canvas = document.createElement('canvas');
    const presenter = { canvas, dispose: vi.fn(), readbackCount: 0, setDocument: vi.fn(), updateActivePreview: vi.fn() };
    const doc = { width: 3840, height: 2160 };
    const view = { panX: 12.5, panY: -30, rotation: 0.25, zoom: 1 };

    syncPresenterMount(canvas, overlay, doc, view, false);
    expect(Array.from(area.children)).toEqual([overlay]);

    syncPresenterMount(canvas, overlay, doc, view, true);
    expect(Array.from(area.children)).toEqual([canvas, overlay]);
    expect(area.style.getPropertyValue('--paint-stage-bg')).toBe('#2b2b2b');
    expect(canvas.className).toBe('paint-gpu-canvas');
    expect(canvas.style.display).toBe('');
    expect(canvas.style.width).toBe('3840px');
    expect(canvas.style.height).toBe('2160px');
    expect(canvas.style.imageRendering).toBe('pixelated');
    expect(canvas.style.transform).toBe(
      'translate(12.5px, -30px) rotate(0.25rad) scale(1, 1) translate(0px, 2160px) scale(1, -1)',
    );

    syncPresenterMount(canvas, overlay, doc, view, false);
    expect(canvas.parentElement).toBe(area);
    expect(canvas.style.display).toBe('none');
    expect(area.style.getPropertyValue('--paint-stage-bg')).toBe('');

    syncPresenterMount(canvas, overlay, { width: 2048, height: 1024 }, { ...view, panX: 0, zoom: 0.5 }, true);
    expect(Array.from(area.children)).toEqual([canvas, overlay]);
    expect(canvas.style.display).toBe('');
    expect(canvas.style.width).toBe('2048px');
    expect(canvas.style.height).toBe('1024px');
    expect(canvas.style.imageRendering).toBe('auto');
    expect(canvas.style.transform).toBe(
      'translate(0px, -30px) rotate(0.25rad) scale(0.5, 0.5) translate(0px, 1024px) scale(1, -1)',
    );

    unmountPresenter(presenter);
    expect(Array.from(area.children)).toEqual([overlay]);
    expect(area.style.getPropertyValue('--paint-stage-bg')).toBe('');
    expect(presenter.dispose).toHaveBeenCalledOnce();
  });

  it('falls back and re-presents on context events without a document edit', async () => {
    const context = {
      putImageData: vi.fn(), drawImage: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
      save: vi.fn(), restore: vi.fn(), translate: vi.fn(), rotate: vi.fn(), scale: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockImplementation((kind) => kind === '2d' ? context as unknown as CanvasRenderingContext2D : null);
    const canvas = document.createElement('canvas');
    const { gl, calls } = mockWebGL();
    vi.spyOn(canvas, 'getContext').mockReturnValue(gl as unknown as WebGL2RenderingContext);
    const presenter = createZeroReadbackPresenter(canvas)!;
    const setDocument = vi.spyOn(presenter, 'setDocument');
    vi.spyOn(overlays, 'createBrowserZeroReadbackPresenter').mockReturnValue(presenter);
    const store = useStore.getState();
    store.newDocument(32, 16, 'Initial');
    const initial = useStore.getState().doc;
    const host = document.createElement('div');
    const root = createRoot(host);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    try {
      act(() => root.render(createElement(Canvas)));
      expect(context.drawImage).toHaveBeenCalled();
      context.drawImage.mockClear();
      await act(() => vi.dynamicImportSettled());
      expect(setDocument).toHaveBeenCalledWith(initial, initial.activeLayerId, null);
      const area = host.querySelector<HTMLElement>('.canvas-area')!;
      expect(area.firstElementChild).toBe(canvas);
      expect(context.clearRect).toHaveBeenCalled();
      expect(context.drawImage).not.toHaveBeenCalled();

      context.putImageData.mockClear();
      calls.drawArrays.mockClear();
      const lost = new Event('webglcontextlost', { cancelable: true });
      act(() => { canvas.dispatchEvent(lost); });
      expect(lost.defaultPrevented).toBe(true);
      expect(setDocument).toHaveBeenLastCalledWith(initial, initial.activeLayerId, null);
      expect(setDocument).toHaveLastReturnedWith(false);
      expect(canvas.style.display).toBe('none');
      expect(area.style.getPropertyValue('--paint-stage-bg')).toBe('');
      expect(calls.drawArrays).not.toHaveBeenCalled();
      expect(context.putImageData).toHaveBeenCalled();
      expect(context.drawImage).toHaveBeenCalledWith(expect.any(HTMLCanvasElement), 0, 0);
      expect(context.drawImage.mock.calls[0][0]).not.toBe(canvas);

      context.drawImage.mockClear();
      context.putImageData.mockClear();
      act(() => { canvas.dispatchEvent(new Event('webglcontextrestored')); });
      expect(setDocument).toHaveBeenLastCalledWith(initial, initial.activeLayerId, null);
      expect(setDocument).toHaveLastReturnedWith(true);
      expect(canvas.style.display).toBe('');
      expect(area.style.getPropertyValue('--paint-stage-bg')).toBe('#2b2b2b');
      expect(calls.drawArrays).toHaveBeenCalled();
      expect(context.putImageData).not.toHaveBeenCalled();
      expect(context.drawImage).not.toHaveBeenCalled();

      setDocument.mockReturnValueOnce(false);
      act(() => store.newDocument(32, 16, 'Fallback'));
      expect(canvas.style.display).toBe('none');
      expect(context.drawImage).toHaveBeenCalled();
      expect(context.drawImage.mock.calls[0][0]).not.toBe(canvas);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
    expect(canvas.parentElement).toBeNull();
  });
});
