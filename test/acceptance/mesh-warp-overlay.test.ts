import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeLayer } from '../../src/core/document';
import { useStore } from '../../src/state/store';
import { createMeshGrid, meshWarp } from '../../src/tools/mesh-warp';
import { perspectiveWarp } from '../../src/tools/perspective';
import { InspectorSections } from '../../src/ui/palettes/InspectorSections';
import { screenToDoc } from '../../src/ui/screen-to-doc';

const WIDTH = 40;
const HEIGHT = 32;
const ORIGIN = { x: 150, y: 70 };
const VIEWPORT = { panX: 180, panY: 20, rotation: Math.PI / 2, zoom: 2 };
const state = useStore.getState;
const pixels = () => activeLayer(state().doc)!.pixels!;
const overlay = () => document.querySelector<HTMLDialogElement>('dialog.mesh-warp');
const handle = (i: number) => overlay()!.querySelector<HTMLButtonElement>(`[data-mesh-handle="${i}"]`)!;
const button = (parent: ParentNode, text: string) =>
  Array.from(parent.querySelectorAll('button')).find(b => b.textContent === text)!;
const position = (node: HTMLElement) => [parseFloat(node.style.left), parseFloat(node.style.top)];

let host: HTMLDivElement;
let root: Root;
let canvas: HTMLCanvasElement;
let original: Uint8ClampedArray;
let rect: DOMRect;
const drawImage = vi.fn();
const putImageData = vi.fn<(image: ImageData, x: number, y: number) => void>();
const getImageData = vi.fn((_x: number, _y: number, w: number, h: number) => new ImageData(w, h));
const notify = vi.fn((event: Event) => event.preventDefault());

function key(target: EventTarget, value: string, options: KeyboardEventInit = {}) {
  act(() => target.dispatchEvent(new KeyboardEvent('keydown', {
    key: value, bubbles: true, cancelable: true, ...options,
  })));
}

function pointer(node: Element, type: string, x: number, y: number) {
  // Forward-project the test coordinates through the editor viewport (90° rotation).
  const event = new MouseEvent(type, {
    button: 0, bubbles: true, cancelable: true,
    clientX: ORIGIN.x + VIEWPORT.panX - y * VIEWPORT.zoom,
    clientY: ORIGIN.y + VIEWPORT.panY + x * VIEWPORT.zoom,
  });
  Object.defineProperty(event, 'pointerId', { value: 7 });
  act(() => node.dispatchEvent(event));
}

function drag(node: Element, x: number, y: number, toX: number, toY: number) {
  pointer(node, 'pointerdown', x, y);
  pointer(node, 'pointermove', toX, toY);
  pointer(node, 'pointerup', toX, toY);
}

async function previewImage(width = WIDTH) {
  await vi.waitFor(() => expect(putImageData.mock.lastCall?.[0].width).toBe(width));
  return putImageData.mock.lastCall![0];
}

async function open(title: string) {
  act(() => root.render(createElement(InspectorSections)));
  const trigger = button(host, title);
  await act(async () => {
    trigger.closest('details')!.open = true;
    trigger.click();
    await import('../../src/ui/MeshWarpOverlay');
  });
  await vi.waitFor(() => expect(overlay()?.getAttribute('aria-label')).toBe(title));
  const stage = overlay()!.querySelector<HTMLElement>('.transform-stage')!;
  vi.spyOn(stage, 'getBoundingClientRect').mockImplementation(() => rect);
  expect(stage.style.left).toBe(ORIGIN.x + 'px');
  expect(stage.style.top).toBe(ORIGIN.y + 'px');
}

function changeSubdivisions(n: number) {
  const select = overlay()!.querySelector('select')!;
  act(() => {
    select.value = String(n);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(overlay()!.querySelectorAll('[data-mesh-handle]')).toHaveLength((n + 1) ** 2);
  expect(overlay()!.querySelector('[aria-pressed="true"]')).toBeNull();
}

function expectUndo() {
  expect(state().canUndo).toBe(true);
  act(() => state().undo());
  expect(pixels()).toEqual(original);
  expect(state().canUndo).toBe(false);
  expect(state().canRedo).toBe(true);
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state().newDocument(WIDTH, HEIGHT, 'Mesh Warp acceptance');
  state().setViewport(VIEWPORT);
  const buffer = pixels();
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) buffer.set([x * 5, y * 7, x + y, 255], (y * WIDTH + x) * 4);
  }
  original = buffer.slice();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  canvas = document.body.appendChild(document.createElement('canvas'));
  canvas.className = 'paint-canvas';
  rect = new DOMRect(ORIGIN.x, ORIGIN.y, 800, 600);
  vi.spyOn(canvas, 'getBoundingClientRect').mockImplementation(() => rect);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ drawImage, putImageData, getImageData } as unknown as CanvasRenderingContext2D);
  vi.clearAllMocks();
  window.addEventListener('hit:toast', notify);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  canvas.remove();
  window.removeEventListener('hit:toast', notify);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('on-canvas raster transforms', () => {
  it.each([
    ['メッシュ変形', 0],
    ['パース変形', Math.PI / 5],
  ] as const)('fits the document and displaced handles in %s', async (title, rotation) => {
    rect = new DOMRect(ORIGIN.x, ORIGIN.y, 500, 340);
    await open(title);
    expect(state().viewport).toEqual(VIEWPORT);
    drag(handle(0), 0, 0, -24, 9);
    drag(handle(title === 'メッシュ変形' ? 15 : 3), WIDTH, HEIGHT, WIDTH - 8, HEIGHT - 5);
    act(() => state().setViewport({ rotation }));

    const fit = button(overlay()!, '全体表示');
    expect(fit.classList.contains('mini')).toBe(true);
    act(() => fit.click());
    const { zoom, panX, panY } = state().viewport;
    expect(state().viewport.rotation).toBe(rotation);
    expect(zoom).toBeGreaterThanOrEqual(0.1);
    expect(zoom).toBeLessThanOrEqual(16);
    const points = Array.from(overlay()!.querySelectorAll<HTMLElement>('[data-mesh-handle]'), position);
    points.push([0, 0], [0, HEIGHT], [WIDTH, 0], [WIDTH, HEIGHT]);
    const xs = points.map(([x, y]) => panX + zoom * (x * Math.cos(rotation) - y * Math.sin(rotation)));
    const ys = points.map(([x, y]) => panY + zoom * (x * Math.sin(rotation) + y * Math.cos(rotation)));
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(28 - 1e-8);
    expect(Math.max(...xs)).toBeLessThanOrEqual(rect.width - 28 + 1e-8);
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(28 - 1e-8);
    expect(Math.max(...ys)).toBeLessThanOrEqual(rect.height - 80 + 1e-8);
    expect((Math.min(...xs) + Math.max(...xs)) / 2).toBeCloseTo(rect.width / 2);
    expect((Math.min(...ys) + Math.max(...ys)) / 2).toBeCloseTo((rect.height + 28 - 80) / 2);
    expect(Math.max((Math.max(...xs) - Math.min(...xs)) / (rect.width - 56),
      (Math.max(...ys) - Math.min(...ys)) / (rect.height - 108))).toBeCloseTo(1);
  });

  it('centers asymmetrically dragged handles exactly and clears a tall HUD', async () => {
    rect = new DOMRect(ORIGIN.x, ORIGIN.y, 500, 332);
    await open('メッシュ変形');
    const hud = overlay()!.querySelector('footer')!;
    vi.spyOn(hud, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 119.5));
    drag(handle(0), 0, 0, -24, 9);
    drag(handle(15), WIDTH, HEIGHT, 48, 40);
    act(() => state().setViewport({ rotation: 0 }));
    act(() => button(overlay()!, '全体表示').click());

    const { zoom, panX, panY } = state().viewport;
    const points = Array.from(overlay()!.querySelectorAll<HTMLElement>('[data-mesh-handle]'), position);
    points.push([0, 0], [WIDTH, HEIGHT]);
    const xs = points.map(([x]) => panX + zoom * x);
    const ys = points.map(([, y]) => panY + zoom * y);
    expect(Math.min(...xs)).toBe(106);
    expect(rect.width - Math.max(...xs)).toBe(106);
    expect(Math.min(...ys)).toBeCloseTo(28, 10);
    expect(Math.max(...ys)).toBeCloseTo(rect.height - 144, 10);
  });

  it('zooms at the cursor without Ctrl and clamps the zoom in both directions', async () => {
    await open('メッシュ変形');
    const stage = overlay()!.querySelector('.transform-stage')!;
    const x = 130, y = 115;
    const anchor = screenToDoc(x, y, state().viewport);
    for (const [deltaY, zoom] of [[-100, VIEWPORT.zoom * Math.exp(0.15)], [-1e5, 32], [1e5, 0.05]]) {
      const event = new WheelEvent('wheel', {
        deltaY, clientX: rect.left + x, clientY: rect.top + y, bubbles: true, cancelable: true,
      });
      act(() => stage.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
      expect(state().viewport.zoom).toBeCloseTo(zoom);
      const point = screenToDoc(x, y, state().viewport);
      expect(point.x).toBeCloseTo(anchor.x);
      expect(point.y).toBeCloseTo(anchor.y);
    }
  });

  it.each([[32, -100], [32, 0], [2, 0], [40, -100], [0.025, 100]])(
    'keeps the viewport at zoom %s for wheel deltaY %s', async (zoom, deltaY) => {
      await open('メッシュ変形');
      act(() => state().setViewport({ zoom }));
      const before = state().viewport;
      const event = new WheelEvent('wheel', {
        deltaY, clientX: rect.left + 130, clientY: rect.top + 115, bubbles: true, cancelable: true,
      });
      act(() => overlay()!.querySelector('.transform-stage')!.dispatchEvent(event));
      expect(state().viewport).toBe(before);
      expect(event.defaultPrevented).toBe(deltaY !== 0);
    },
  );

  it('fits every handle of a 4000×4000 document on a 500×340 stage', async () => {
    state().newDocument(4000, 4000, 'Large Mesh Warp acceptance');
    state().setViewport(VIEWPORT);
    rect = new DOMRect(ORIGIN.x, ORIGIN.y, 500, 340);
    await open('メッシュ変形');
    act(() => button(overlay()!, '全体表示').click());

    const { zoom, panX, panY, rotation } = state().viewport;
    expect(zoom).toBeCloseTo((rect.height - 28 - 80) / 4000);
    const points = overlay()!.querySelectorAll<HTMLElement>('[data-mesh-handle]');
    expect(points).toHaveLength(16);
    for (const point of points) {
      const [x, y] = position(point);
      const screenX = panX + zoom * (x * Math.cos(rotation) - y * Math.sin(rotation));
      const screenY = panY + zoom * (x * Math.sin(rotation) + y * Math.cos(rotation));
      expect(screenX).toBeGreaterThanOrEqual(28 - 1e-8);
      expect(screenX).toBeLessThanOrEqual(rect.width - 28 + 1e-8);
      expect(screenY).toBeGreaterThanOrEqual(28 - 1e-8);
      expect(screenY).toBeLessThanOrEqual(rect.height - 80 + 1e-8);
    }
  });

  it('allows Space to activate focused HUD buttons without arming pan', async () => {
    await open('メッシュ変形');
    const stage = overlay()!.querySelector('.transform-stage')!;
    for (const label of ['全体表示', 'リセット', 'キャンセル', '適用']) {
      const control = button(overlay()!, label);
      act(() => control.focus());
      expect(document.activeElement).toBe(control);
      const event = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
      act(() => control.dispatchEvent(event));
      expect(event.defaultPrevented, label).toBe(false);
      drag(stage, 0, 0, 12, 8);
      expect(state().viewport).toEqual(VIEWPORT);
    }
  });

  it('pans with middle or Space+left without moving a handle and clears Space on keyup and blur', async () => {
    await open('メッシュ変形');
    const stage = overlay()!.querySelector('.transform-stage')!;
    const send = (target: Element, type: string, button: number, clientX: number, clientY: number, pointerId = 10) => {
      const event = Object.assign(new MouseEvent(type, { button, clientX, clientY, bubbles: true, cancelable: true }), { pointerId });
      act(() => target.dispatchEvent(event));
    };
    const pan = (button: number) => {
      send(handle(0), 'pointerdown', button, 210, 180);
      send(stage, 'pointermove', -1, 240, 156, 11);
      send(stage, 'pointermove', -1, 238, 163);
      send(stage, 'pointerup', button, 238, 163);
      send(stage, 'pointermove', -1, 280, 200);
    };
    const space = (target: EventTarget) => {
      const event = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
      act(() => target.dispatchEvent(event));
      return event.defaultPrevented;
    };

    pointer(handle(0), 'pointerdown', 0, 0);
    pan(1);
    expect(state().viewport).toEqual(VIEWPORT);
    pointer(handle(0), 'pointerup', 0, 0);
    pan(1);
    expect(state().viewport).toEqual({ ...VIEWPORT, panX: VIEWPORT.panX + 28, panY: VIEWPORT.panY - 17 });
    expect(space(overlay()!.querySelector('select')!)).toBe(false);
    expect(space(stage)).toBe(true);
    pan(0);
    const panned = { ...VIEWPORT, panX: VIEWPORT.panX + 56, panY: VIEWPORT.panY - 34 };
    expect(state().viewport).toEqual(panned);
    expect(position(handle(0))).toEqual([0, 0]);

    for (const event of [new KeyboardEvent('keyup', { key: ' ' }), new Event('blur')]) {
      expect(space(stage)).toBe(true);
      send(stage, 'pointerdown', 0, 210, 180);
      act(() => window.dispatchEvent(event));
      send(stage, 'pointermove', -1, 238, 163);
      send(stage, 'pointerup', 0, 238, 163);
      send(stage, 'pointerdown', 0, 210, 180);
      send(stage, 'pointermove', -1, 238, 163);
      send(stage, 'pointerup', 0, 238, 163);
      expect(state().viewport).toEqual(panned);
    }
  });

  it('opens mesh from the inspector, redraws during drag, resets subdivisions and cancels without editing', async () => {
    await open('メッシュ変形');
    expect(overlay()!.querySelectorAll('[data-mesh-handle]')).toHaveLength(16);
    expect(overlay()!.querySelector('select')!.selectedOptions[0].text).toBe('3×3');
    expect(handle(0).getAttribute('aria-label')).toBe('制御点 1');
    expect((await previewImage()).data).toEqual(original);

    changeSubdivisions(2);
    expect(position(handle(4))).toEqual([20, 16]);
    const gridBefore = overlay()!.querySelector('path')!.getAttribute('d');
    putImageData.mockClear();
    pointer(handle(4), 'pointerdown', 21, 15); // Grab off-center.
    pointer(handle(4), 'pointermove', 26, 12);
    const [x, y] = position(handle(4));
    expect(x).toBeCloseTo(25);
    expect(y).toBeCloseTo(13);
    expect(overlay()!.querySelector('path')!.getAttribute('d')).not.toBe(gridBefore);
    const expectedGrid = createMeshGrid(WIDTH, HEIGHT, 2, 2);
    expectedGrid.points[4] = { x, y };
    expect((await previewImage()).data).toEqual(meshWarp(original, WIDTH, HEIGHT, expectedGrid));
    expect(pixels()).toEqual(original);
    pointer(handle(4), 'pointerup', 26, 12);

    changeSubdivisions(4);
    expect(position(handle(12))).toEqual([20, 16]);
    act(() => handle(12).focus());
    expect(handle(12).getAttribute('aria-pressed')).toBe('true');
    key(handle(12), 'ArrowRight');
    key(handle(12), 'ArrowDown', { shiftKey: true });
    expect(position(handle(12))).toEqual([21, 26]);
    act(() => button(overlay()!, 'リセット').click());
    expect(position(handle(12))).toEqual([20, 16]);
    expect(overlay()!.querySelector('select')!.value).toBe('4');

    changeSubdivisions(3);
    drag(handle(0), 0, 0, -200, 200);
    expect(position(handle(0))).toEqual([-WIDTH, HEIGHT * 2]);
    key(handle(0), 'Escape', { isComposing: true });
    key(handle(0), 'Escape', { ctrlKey: true });
    key(handle(0), 'Enter', { metaKey: true });
    expect(overlay()).not.toBeNull();
    key(handle(0), 'Escape');
    expect(overlay()).toBeNull();
    expect(pixels()).toEqual(original);
    expect(state().canUndo).toBe(false);
  });

  it.each(['適用', 'Enter'])('commits mesh through %s and restores the original pixels in one Undo', async method => {
    await open('メッシュ変形');
    changeSubdivisions(2);
    drag(handle(4), 20, 16, 24, 14);
    key(handle(4), 'ArrowRight');
    const grid = createMeshGrid(WIDTH, HEIGHT, 2, 2);
    grid.points[4] = { x: 25, y: 14 };

    if (method === '適用') act(() => button(overlay()!, method).click());
    else key(handle(4), method);
    expect(overlay()).toBeNull();
    expect(pixels()).not.toEqual(original);
    expect(pixels()).toEqual(meshWarp(original, WIDTH, HEIGHT, grid));
    expectUndo();
  });

  it('previews and commits the four perspective corners in storage order with a single Undo', async () => {
    const apply = vi.fn(state().applyPerspective);
    const realApply = state().applyPerspective;
    useStore.setState({ applyPerspective: apply });
    try {
      await open('パース変形');
      expect(overlay()!.querySelector('select')).toBeNull();
      expect(Array.from(overlay()!.querySelectorAll('[data-mesh-handle]'), h => h.getAttribute('aria-label')))
        .toEqual(['左上', '右上', '左下', '右下']);
      await previewImage();
      putImageData.mockClear();
      drag(handle(3), WIDTH, HEIGHT, 33, 27);
      const quad = { x0: 0, y0: 0, x1: WIDTH, y1: 0, x2: 33, y2: 27, x3: 0, y3: HEIGHT };
      const expected = perspectiveWarp(original, WIDTH, HEIGHT, quad);
      expect((await previewImage()).data).toEqual(expected);

      key(handle(3), 'Enter');
      expect(apply).toHaveBeenCalledTimes(1);
      expect(apply).toHaveBeenCalledWith(quad);
      expect(overlay()).toBeNull();
      expect(pixels()).not.toEqual(original);
      expect(pixels()).toEqual(expected);
      expectUndo();
    } finally {
      act(() => useStore.setState({ applyPerspective: realApply }));
    }
  });

  it('keeps every pixel on the fixed left and top edges fully opaque', () => {
    const layer = pixels();
    for (let i = 0; i < layer.length; i += 4) layer.set([200, 100, 50, 255], i);
    const warped = perspectiveWarp(layer, WIDTH, HEIGHT, {
      x0: 0, y0: 0, x1: 40, y1: 0, x2: 50, y2: 42, x3: 0, y3: 32,
    });

    for (let y = 0; y < HEIGHT; y++) {
      expect(warped[y * WIDTH * 4 + 3], `left edge at y=${y}`).toBe(255);
    }
    for (let x = 0; x < WIDTH; x++) {
      expect(warped[x * 4 + 3], `top edge at x=${x}`).toBe(255);
    }
  });

  it.each([
    { transform: 'horizontal flip', quad: { x0: 40, y0: 0, x1: 0, y1: 0, x2: 0, y2: 32, x3: 40, y3: 32 } },
    { transform: 'vertical flip', quad: { x0: 0, y0: 32, x1: 40, y1: 32, x2: 40, y2: 0, x3: 0, y3: 0 } },
    { transform: '180-degree rotation', quad: { x0: 40, y0: 32, x1: 0, y1: 32, x2: 0, y2: 0, x3: 40, y3: 0 } },
  ])('keeps every pixel fully opaque after a perspective $transform', ({ quad }) => {
    const warped = perspectiveWarp(original, WIDTH, HEIGHT, quad);
    const opaque = warped.filter((value, i) => i % 4 === 3 && value === 255);
    expect(opaque).toHaveLength(WIDTH * HEIGHT);
  });

  it('covers exactly 20 × 16 pixels when the perspective quad shrinks by half', () => {
    const warped = perspectiveWarp(original, WIDTH, HEIGHT, {
      x0: 0, y0: 0, x1: 20, y1: 0, x2: 20, y2: 16, x3: 0, y3: 16,
    });
    const covered = warped.filter((value, i) => i % 4 === 3 && value > 0);
    expect(covered).toHaveLength(20 * 16);
    for (let y = 0; y < HEIGHT; y++) {
      expect(warped[(y * WIDTH + 20) * 4 + 3]).toBe(0);
    }
    for (let x = 0; x < WIDTH; x++) {
      expect(warped[(16 * WIDTH + x) * 4 + 3]).toBe(0);
    }
  });

  it('leaves pixels outside the perspective quad transparent', () => {
    const warped = perspectiveWarp(pixels(), WIDTH, HEIGHT, {
      x0: 2, y0: 2, x1: 38, y1: 2, x2: 38, y2: 30, x3: 2, y3: 30,
    });
    for (const [x, y] of [[1, 16], [39, 16], [20, 1], [20, 31]]) {
      expect(warped[(y * WIDTH + x) * 4 + 3]).toBe(0);
    }
  });

  it.each([
    { shape: 'collinear', x: 20, y: 16 },
    { shape: 'coincident', x: 0, y: 0 },
    { shape: 'self-intersecting', x: 20, y: -8 },
  ])('rejects a $shape perspective quad and allows a corrected commit', async ({ x, y }) => {
    const realApply = state().applyPerspective;
    const apply = vi.fn(realApply);
    useStore.setState({ applyPerspective: apply });
    try {
      await open('パース変形');
      const dialog = overlay()!;
      drag(handle(3), WIDTH, HEIGHT, x, y);
      const [actualX, actualY] = position(handle(3));
      expect(actualX).toBeCloseTo(x);
      expect(actualY).toBeCloseTo(y);

      act(() => button(dialog, '適用').click());
      expect(apply).not.toHaveBeenCalled();
      expect(overlay()).toBe(dialog);
      expect(pixels()).toEqual(original);
      expect(state().canUndo).toBe(false);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0][0]).toHaveProperty('detail.tone', 'warn');

      drag(handle(3), x, y, 33, 27);
      act(() => button(dialog, '適用').click());
      expect(apply).toHaveBeenCalledTimes(1);
      expect(overlay()).toBeNull();
      expectUndo();
    } finally {
      act(() => useStore.setState({ applyPerspective: realApply }));
    }
  });

  it('resamples a large source once and refreshes the small bitmap on each edit', async () => {
    state().newDocument(4096, 256, 'Large raster');
    state().setViewport(VIEWPORT);
    await open('メッシュ変形');
    expect((await previewImage(320)).height).toBe(20);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledWith(expect.any(HTMLCanvasElement), 0, 0, 320, 20);
    expect(getImageData).toHaveBeenCalledTimes(1);

    putImageData.mockClear();
    act(() => handle(0).focus());
    key(handle(0), 'ArrowDown', { shiftKey: true });
    expect((await previewImage(320)).height).toBe(20);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(getImageData).toHaveBeenCalledTimes(1);

    rect = new DOMRect(200, 90, 900, 700);
    act(() => window.dispatchEvent(new Event('resize')));
    const stage = overlay()!.querySelector<HTMLElement>('.transform-stage')!;
    expect([stage.style.left, stage.style.top, stage.style.width, stage.style.height])
      .toEqual(['200px', '90px', '900px', '700px']);
    act(() => button(overlay()!, 'キャンセル').click());
    expect(overlay()).toBeNull();
  });

  it.each(['locked', 'removed', 'switched', 'replaced'] as const)(
    'warns and declines commit when the preview target is %s',
    async change => {
      await open('メッシュ変形');
      drag(handle(0), 0, 0, 3, 4);
      const id = state().doc.activeLayerId!;
      act(() => {
        switch (change) {
          case 'locked': state().setLayerProps(id, { locked: true }); break;
          case 'removed': state().removeLayer(id); break;
          case 'switched': state().addLayer(); break;
          case 'replaced': state().setLayerProps(id, { pixels: pixels().slice() }); break;
        }
      });
      const doc = state().doc;
      const history = state().canUndo;
      act(() => button(overlay()!, '適用').click());
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0][0]).toHaveProperty('detail.tone', 'warn');
      expect(overlay()).toBeNull();
      expect(state().doc).toBe(doc);
      expect(state().canUndo).toBe(history);
      if (change === 'locked') {
        expect(button(host, 'メッシュ変形').disabled).toBe(true);
        expect(button(host, 'パース変形').disabled).toBe(true);
        expect(pixels()).toEqual(original);
      }
    },
  );
});
