import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { compositeAuto } from '../src/core/gpu-compositor';
import { getActiveStroke, useStore } from '../src/state/store';
import { Canvas } from '../src/ui/Canvas';

vi.mock('../src/core/gpu-compositor', async () => {
  const { composite } = await import('../src/core/compositor');
  return { compositeAuto: vi.fn(composite) };
});

const compose = vi.mocked(compositeAuto);
const first = { x: 8, y: 8, pressure: 1, t: 0 };
const last = { x: 30, y: 8, pressure: 1, t: 10 };
let root: Root;
let container: HTMLDivElement;
let putImageData: ReturnType<typeof vi.fn>;
let drawImage: ReturnType<typeof vi.fn>;
let strokeRect: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  putImageData = vi.fn();
  drawImage = vi.fn();
  strokeRect = vi.fn();
  const context = {
    putImageData, drawImage, strokeRect, setLineDash: vi.fn(), fillRect: vi.fn(), save: vi.fn(),
    restore: vi.fn(), translate: vi.fn(), rotate: vi.fn(), scale: vi.fn(),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue(context as unknown as CanvasRenderingContext2D);

  const store = useStore.getState();
  store.newDocument(40, 20, 'stroke-composite');
  store.setMaskEditMode(false);
  store.setBrush({ size: 6, tip: undefined, tipScatter: 0 });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(createElement(Canvas)));
  compose.mockClear();
  putImageData.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useStore.getState().endStroke();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('updates the layer palette after a brush commit without scanning on live samples', async () => {
  const store = useStore.getState();
  const activeLayerSwatches = vi.fn(store.activeLayerSwatches);
  try {
    act(() => {
      useStore.setState({ activeLayerSwatches });
      store.setTool('brush');
      root.render(createElement(App));
    });
    await act(() => vi.dynamicImportSettled());
    activeLayerSwatches.mockClear();

    act(() => store.beginStroke(first));
    act(() => store.extendStroke(last));
    expect(activeLayerSwatches).not.toHaveBeenCalled();

    act(() => store.endStroke());
    expect(activeLayerSwatches).toHaveBeenCalled();
    const black = 'button[title="#000000 100%"]';
    expect(container.querySelector(black)).not.toBeNull();
    act(() => store.undo());
    expect(container.querySelector(black)).toBeNull();
    act(() => store.redo());
    expect(container.querySelector(black)).not.toBeNull();
  } finally {
    act(() => useStore.setState({ activeLayerSwatches: store.activeLayerSwatches }));
  }
});

it('keeps the layer palette through viewport and brush changes, then refreshes after pixel edits', async () => {
  const store = useStore.getState();
  const scan = vi.fn(store.activeLayerSwatches);
  try {
    act(() => {
      useStore.setState({ activeLayerSwatches: scan });
      root.render(createElement(App));
    });
    await act(() => vi.dynamicImportSettled());
    scan.mockClear();

    act(() => store.setViewport({ panX: 20, zoom: 1.5 }));
    act(() => store.setBrush({ size: 11 }));
    expect(scan).not.toHaveBeenCalled();

    const { doc } = useStore.getState();
    doc.layers.find((layer) => layer.id === doc.activeLayerId)!.pixels!.set([43, 68, 81, 255]);
    act(() => store.bump());
    expect(scan).toHaveBeenCalled();
    expect(container.querySelector('button[title="#2b4451 100%"]')).not.toBeNull();
  } finally {
    act(() => useStore.setState({ activeLayerSwatches: store.activeLayerSwatches }));
  }
});

it('redraws selections without recompositing paint or scanning swatches', async () => {
  const store = useStore.getState();
  const scan = vi.fn(store.activeLayerSwatches);
  // Keep the canvas on its rectangular selection fallback while the stage chunk loads.
  vi.doMock('../src/ui/canvas-overlays', () => { throw new Error('overlay chunk unavailable'); });
  try {
    await act(async () => {
      useStore.setState({ activeLayerSwatches: scan });
      root.render(createElement(App));
    });
    await act(() => vi.dynamicImportSettled());
    expect(container.querySelector('.stage canvas')).not.toBeNull();
    scan.mockClear();
    compose.mockClear();
    putImageData.mockClear();
    strokeRect.mockClear();

    act(() => store.selectRect({ x: 4, y: 3, w: 10, h: 8 }));
    expect(strokeRect).toHaveBeenCalledWith(4, 3, 10, 8);
    act(() => store.growSelectionBy(2));
    expect(strokeRect).toHaveBeenCalledWith(2, 1, 14, 12);
    act(() => store.clearSelection());
    expect(useStore.getState().doc.selection).toBeNull();
    expect(compose).not.toHaveBeenCalled();
    expect(putImageData).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();

    act(() => {
      store.selectAllArea();
      store.fillSelectionWithPrimary();
      store.clearSelection();
    });
    expect(compose).toHaveBeenCalledTimes(1);
    expect(putImageData).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalled();
    expect(useStore.getState().doc.layers.find((layer) => layer.id === store.doc.activeLayerId)?.pixels?.[3]).toBe(255);
  } finally {
    vi.doUnmock('../src/ui/canvas-overlays');
    act(() => useStore.setState({ activeLayerSwatches: store.activeLayerSwatches }));
  }
});

it('draws once per viewport or committed change and redraws at the actual new viewport size', () => {
  const store = useStore.getState();
  drawImage.mockClear();
  act(() => store.setViewport({ panX: 13 }));
  expect(drawImage).toHaveBeenCalledTimes(1);
  expect(compose).not.toHaveBeenCalled();

  drawImage.mockClear();
  act(() => store.bump());
  expect(compose).toHaveBeenCalledTimes(1);
  expect(drawImage).toHaveBeenCalledTimes(1);
  expect(putImageData.mock.invocationCallOrder[0]).toBeLessThan(drawImage.mock.invocationCallOrder[0]);

  const canvas = container.querySelector('canvas')!;
  Object.defineProperties(canvas.parentElement!, {
    clientWidth: { value: 320 },
    clientHeight: { value: 200 },
  });
  drawImage.mockClear();
  act(() => window.dispatchEvent(new Event('resize')));
  expect([canvas.width, canvas.height]).toEqual([320, 200]);
  expect(drawImage).toHaveBeenCalledTimes(1);
});

it('draws a local rectangle preview and clears it without committing on pointer cancellation', () => {
  const store = useStore.getState();
  act(() => {
    store.resetViewport();
    store.setTool('select-rect');
  });
  const canvas = container.querySelector('canvas')!;
  canvas.setPointerCapture = vi.fn();
  canvas.releasePointerCapture = vi.fn();
  const send = (type: string, x: number, y: number) => {
    act(() => canvas.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y })));
  };

  send('pointerdown', 6, 7);
  send('pointermove', 21, 15);
  expect(strokeRect).toHaveBeenCalledWith(6, 7, 15, 8);
  expect(compose).not.toHaveBeenCalled();
  expect(useStore.getState().doc.selection).toBeNull();

  strokeRect.mockClear();
  drawImage.mockClear();
  send('pointercancel', 21, 15);
  expect(drawImage).toHaveBeenCalledTimes(1);
  expect(strokeRect).not.toHaveBeenCalled();
  send('pointerup', 21, 15);
  expect(useStore.getState().doc.selection).toBeNull();
});

it('adds, subtracts and intersects rectangle drags with modifier keys', () => {
  const store = useStore.getState();
  act(() => {
    store.resetViewport();
    store.setTool('select-rect');
  });
  const canvas = container.querySelector('canvas')!;
  canvas.setPointerCapture = vi.fn();
  canvas.releasePointerCapture = vi.fn();
  const drag = (x0: number, x1: number, keys: MouseEventInit = {}) => {
    for (const [type, x, y] of [['pointerdown', x0, 3], ['pointermove', x1, 13], ['pointerup', x1, 13]] as const) {
      act(() => canvas.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, ...keys })));
    }
  };
  const at = (x: number) => useStore.getState().doc.selection?.mask[8 * 40 + x] ?? 0;

  drag(2, 9);
  drag(14, 23, { shiftKey: true });
  expect([at(4), at(17), at(25)]).toEqual([255, 255, 0]);
  drag(3, 6, { altKey: true });
  expect([at(4), at(7), at(17)]).toEqual([0, 255, 255]);
  drag(15, 24, { shiftKey: true, altKey: true });
  expect([at(7), at(17), at(25)]).toEqual([0, 255, 0]);

  act(() => store.setViewport({ zoom: 1.5 }));
  drag(7, 25);
  expect([at(3), at(7), at(18)]).toEqual([0, 255, 0]);

  drag(21, -4);
  expect([at(13), at(14)]).toEqual([255, 0]);
});

it.each(['brush', 'eraser'] as const)('renders the live %s without recompositing committed layers', (tool) => {
  const store = useStore.getState();
  act(() => store.setTool(tool));
  act(() => store.beginStroke(first));
  expect(putImageData).toHaveBeenCalled();
  putImageData.mockClear();
  act(() => store.extendStroke(last));
  expect(getActiveStroke()?.engine.coverage[last.y * 40 + last.x]).toBeGreaterThan(0);
  expect(putImageData).toHaveBeenCalled();
  expect(compose).not.toHaveBeenCalled();

  act(() => store.endStroke());
  expect(compose).toHaveBeenCalledTimes(1);
  act(() => store.undo());
  act(() => store.redo());
  expect(compose).toHaveBeenCalledTimes(3);
});

it.each([
  { tool: 'eraser', label: 'mask eraser' },
  { tool: 'liquify', label: 'liquify' },
] as const)('continues recompositing committed pixels during $label edits', ({ tool }) => {
  const store = useStore.getState();
  act(() => {
    store.setTool(tool);
    store.setMaskEditMode(tool === 'eraser');
  });
  act(() => store.beginStroke(first));
  expect(compose).toHaveBeenCalledTimes(1);
  act(() => store.extendStroke(last));
  expect(compose).toHaveBeenCalledTimes(2);
  act(() => store.endStroke());
});

it.each([
  { tool: 'brush', scattered: false, label: 'round brush' },
  { tool: 'eraser', scattered: false, label: 'eraser' },
  { tool: 'brush', scattered: true, label: 'rotated and mirrored scattered tip' },
] as const)('uploads only the covered area and preserves the colors of a $label preview', ({ tool, scattered }) => {
  const store = useStore.getState();
  act(() => {
    store.setTool(tool);
    store.setPrimary({ r: 17, g: 33, b: 42, a: 255 });
    if (scattered) {
      store.setBrush({
        tip: { width: 3, height: 2, data: new Float32Array([0.1, 0, 1, 0.5, 0.9, 0.2]) },
        tipAngle: Math.PI / 4,
        tipScatter: 2.5,
        tipScatterDensity: 6,
      });
      store.setSymmetry({ mode: 'horizontal', centerX: 20, centerY: 10 });
    }
  });
  act(() => store.beginStroke({ ...first, x: 2, y: 1 }));
  putImageData.mockClear();
  drawImage.mockClear();
  act(() => store.extendStroke({ ...last, x: 16, y: 6 }));

  const image = putImageData.mock.lastCall?.[0] as ImageData;
  const [, , , width, height, left, top] = drawImage.mock.lastCall ?? [];
  const coverage = getActiveStroke()!.engine.coverage;
  expect(width * height).toBeLessThan(40 * 20);
  const expanded = new Uint8ClampedArray(40 * 20 * 4);
  for (let row = 0; row < height; row++) {
    const offset = row * image.width * 4;
    expanded.set(image.data.subarray(offset, offset + width * 4), ((top + row) * 40 + left) * 4);
  }
  const reference = new Uint8ClampedArray(expanded.length);
  for (let pixel = 0; pixel < coverage.length; pixel++) {
    if (coverage[pixel] <= 0) continue;
    reference.set(tool === 'eraser'
      ? [255, 255, 255, coverage[pixel] * 128]
      : [17, 33, 42, coverage[pixel] * 255], pixel * 4);
  }
  expect(Buffer.from(expanded).equals(Buffer.from(reference))).toBe(true);
  act(() => store.endStroke());
});

it('does not upload an overlay for a stroke wholly outside of the document', () => {
  const store = useStore.getState();
  act(() => store.setTool('brush'));
  act(() => store.beginStroke({ ...first, x: -50, y: -50 }));
  expect(compose).not.toHaveBeenCalled();
  expect(putImageData).not.toHaveBeenCalled();
  act(() => store.endStroke());
});

it('invalidates the in-flight stroke and clears the overlay in the resize publication, then ignores the retired gesture completion', () => {
  const store = useStore.getState();
  act(() => {
    store.setTool('brush');
    store.setPrimary({ r: 17, g: 33, b: 42, a: 255 });
  });

  act(() => store.beginStroke({ ...last, pressure: 0.5 }));

  const originalIndex = last.y * 40 + last.x;
  const coverage = getActiveStroke()!.engine.coverage[originalIndex];
  expect(coverage).toBeGreaterThan(0);
  expect(putImageData).toHaveBeenCalled();
  expect(compose).not.toHaveBeenCalled();

  compose.mockClear();
  drawImage.mockClear();
  putImageData.mockClear();
  strokeRect.mockClear();

  act(() => store.resizeCanvasTo(20, 40, 'top-left'));

  expect(drawImage).toHaveBeenCalledTimes(1);
  const [resizeSource, left, top] = drawImage.mock.calls[0];
  expect(resizeSource).toBeInstanceOf(HTMLCanvasElement);
  expect((resizeSource as HTMLCanvasElement).width).toBe(20);
  expect((resizeSource as HTMLCanvasElement).height).toBe(40);

  expect(putImageData).toHaveBeenCalledTimes(1);
  const image = putImageData.mock.calls[0][0] as ImageData;
  expect(image.width).toBe(20);
  expect(image.height).toBe(40);

  const x = 10;
  const y = 17;
  expect(x).toBeGreaterThanOrEqual(0);
  expect(y).toBeGreaterThanOrEqual(0);
  expect(x).toBeLessThan(image.width);
  expect(y).toBeLessThan(image.height);
  const offset = (y * image.width + x) * 4;
  const expected = new Uint8ClampedArray([255, 255, 255, 255]);
  expect(image.data.slice(offset, offset + 4)).toEqual(expected);

  expect(getActiveStroke()).toBeNull();

  const canvasEl = container.querySelector('canvas')!;
  compose.mockClear();
  drawImage.mockClear();
  putImageData.mockClear();
  strokeRect.mockClear();

  act(() => {
    canvasEl.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, clientX: last.x, clientY: last.y }),
    );
  });
  expect(getActiveStroke()).toBeNull();
  expect(drawImage).not.toHaveBeenCalled();
  expect(putImageData).not.toHaveBeenCalled();
  expect(compose).not.toHaveBeenCalled();

  compose.mockClear();
  drawImage.mockClear();
  putImageData.mockClear();

  act(() => store.setViewport({ panX: 11 }));

  expect(drawImage).toHaveBeenCalledTimes(1);
  const [panSource] = drawImage.mock.calls[0];
  expect(panSource).toBeInstanceOf(HTMLCanvasElement);
  expect(panSource).not.toBe(canvasEl);
  expect(putImageData).not.toHaveBeenCalled();
  expect(compose).not.toHaveBeenCalled();

  act(() => store.endStroke());
});
