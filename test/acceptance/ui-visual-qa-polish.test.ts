import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import * as compositor from '../../src/core/gpu-compositor';
import * as canvasUi from '../../src/ui/Canvas';
import { StatusBar } from '../../src/ui/StatusBar';
import { useStore } from '../../src/state/store';
import MeshWarpOverlay from '../../src/ui/MeshWarpOverlay';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';
import { ExStudioToggle, StudioShell } from '../../src/ui/StudioShell';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const state = useStore.getState;
const button = (label: string) =>
  Array.from(document.querySelectorAll('button')).find((el) => el.textContent === label)!;
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const frames = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

function sizeStage(width: number, height: number) {
  const stage = host.querySelector('.stage')!;
  Object.defineProperty(stage, 'clientWidth', { configurable: true, value: width });
  Object.defineProperty(stage, 'clientHeight', { configurable: true, value: height });
}

beforeEach(() => {
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) => (target[key] ??= vi.fn()),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  localStorage.clear();
  state().newDocument(1000, 500, 'visual-qa');
  state().resetViewport();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('EX dock auto fit', () => {
  const toggle = () => host.querySelector<HTMLButtonElement>('.ex-toggle')!;
  function mountShell(width: number, height: number) {
    act(() => root.render(createElement(StudioShell, null,
      createElement('div', { className: 'stage' }),
      createElement(ExStudioToggle),
    )));
    sizeStage(width, height);
  }

  async function openDock(width: number, height: number) {
    // Apply the measured stage size once the lazy dock has appeared.
    mountShell(0, 0);
    await frames();
    click(toggle());
    await vi.waitFor(async () => {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      expect(host.querySelector('.ex-dock')).not.toBeNull();
    });
    sizeStage(width, height);
    await frames();
  }

  it('fits a clipped 1280×720 document on initial mount with the EX dock closed', async () => {
    state().newDocument(1280, 720, 'startup-fit');
    mountShell(688, 500);
    await frames();

    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    expect(host.querySelector('.ex-dock')).toBeNull();
    expect(state().viewport).toMatchObject({ zoom: 0.5, panX: 24, panY: 70 });
  });

  it('fits again when the lazy splitter narrows a stage that initially fits', async () => {
    state().newDocument(1280, 720, 'splitter-fit');
    mountShell(1344, 1000);
    await frames();
    expect(state().viewport.zoom).toBe(1);

    sizeStage(928, 1000);
    await frames();
    const { panX, zoom } = state().viewport;
    expect(panX + 1280 * zoom).toBeLessThanOrEqual(928);
  });

  it('preserves a manual zoom and pan when the stage later narrows', async () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame');
    state().newDocument(1280, 720, 'manual-viewport');
    mountShell(1344, 1000);
    await frames();
    const manual = { zoom: 0.9, panX: 80, panY: 50 };
    act(() => state().setViewport(manual));
    expect(cancelFrame).toHaveBeenCalledTimes(1);

    sizeStage(928, 1000);
    await frames();
    expect(state().viewport).toMatchObject(manual);
  });

  it.each(['manual viewport change', 'unmount'])('disconnects the stage observer and store subscription on %s', (stopOn) => {
    let resize: () => void;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback; }
      observe = observe;
      disconnect = disconnect;
    });
    const subscribe = useStore.subscribe;
    const unsubscribe = vi.fn();
    vi.spyOn(useStore, 'subscribe').mockImplementation((listener) => {
      const remove = subscribe(listener);
      return () => { remove(); unsubscribe(); };
    });

    state().newDocument(1280, 720, 'observed-fit');
    mountShell(1200, 1000);
    expect(observe).toHaveBeenCalledWith(host.querySelector('.stage'));
    act(() => resize());
    expect(disconnect).not.toHaveBeenCalled();
    sizeStage(928, 1000);
    act(() => resize());
    const { panX, zoom } = state().viewport;
    expect(panX + 1280 * zoom).toBeLessThanOrEqual(928);

    if (stopOn === 'manual viewport change') {
      act(() => state().setViewport({ zoom: 0.9, panX: 80 }));
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      sizeStage(700, 1000);
      act(() => resize());
      expect(state().viewport).toMatchObject({ zoom: 0.9, panX: 80 });
    } else {
      act(() => root.render(null));
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    }
  });

  it('centers a clipped document with a 24px margin', async () => {
    await openDock(548, 600);
    expect(state().viewport).toMatchObject({ zoom: 0.5, panX: 24, panY: 175 });
  });

  it('recenters a 1000×500 document panned 100px past the right edge of a 1100×600 stage', async () => {
    state().setViewport({ zoom: 1, panX: 200, panY: 50 });
    await openDock(1100, 600);
    expect(state().viewport).toMatchObject({ zoom: 1, panX: 50, panY: 50 });
  });

  it('recenters when rotation moves a corner past the left edge', async () => {
    const rotation = Math.PI / 2;
    state().setViewport({ zoom: 1, panX: 200, panY: 50, rotation });
    await openDock(600, 1100);
    expect(state().viewport).toMatchObject({ zoom: 1, panX: 550, panY: 50, rotation });
  });

  it('keeps the rotated viewport within half a pixel of the edge', async () => {
    const viewport = { zoom: 1, panX: 499.75, panY: 50, rotation: Math.PI / 2 };
    state().setViewport(viewport);
    await openDock(600, 1100);
    expect(state().viewport).toMatchObject(viewport);
  });

  it('stores the fit zoom below 5% on a small stage with a large document', async () => {
    useStore.setState({ doc: { ...state().doc, width: 8000, height: 8000 } });
    await openDock(500, 340);
    expect(state().viewport).toMatchObject({ zoom: (340 - 48) / 8000, panX: 104, panY: 24 });
  });

  it.each([
    ['the document already fits', 1200, 700, 1],
    ['the user is zoomed in', 548, 600, 1.2],
  ])('keeps the viewport when %s', async (_name, width, height, zoom) => {
    state().setViewport({ zoom, panX: 7, panY: 9 });
    await openDock(width, height);
    expect(state().viewport).toMatchObject({ zoom, panX: 7, panY: 9 });
  });
});

describe('canvas controls below 5% after mesh fit', () => {
  const zoom = (340 - 28 - 80) / 8000;

  beforeEach(() => {
    // Only viewport geometry matters here. Avoid allocating an 8000×8000 frame.
    vi.spyOn(compositor, 'compositeAuto').mockReturnValue(new ImageData(1, 1));
    useStore.setState({ doc: { ...state().doc, width: 8000, height: 8000, layers: [], activeLayerId: null } });
    state().setViewport({ zoom, panX: 134, panY: 28 });
    act(() => root.render(createElement(Fragment, null,
      createElement('div', { className: 'stage' }, createElement(canvasUi.Canvas)),
      createElement(StatusBar),
    )));
    sizeStage(500, 340);
  });

  it('does not enlarge the document on wheel zoom-out', () => {
    const canvas = host.querySelector('.paint-canvas')!;
    act(() => { canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 100 })); });
    expect(state().viewport.zoom).toBe(zoom);
  });

  it('preserves zoom on rotation and enlarges by one status bar step', () => {
    click(button('↻'));
    expect(state().viewport).toMatchObject({ rotation: Math.PI / 12, zoom });
    expect(host.querySelector('.status-zoom')?.textContent).toBe('3%');
    click(button('＋'));
    expect(state().viewport.zoom).toBe(zoom * 1.25);
  });
});

it('fits an 8000×8000 document on a 500×340 stage from 100% using 全体', () => {
  useStore.setState({ doc: { ...state().doc, width: 8000, height: 8000, layers: [], activeLayerId: null } });
  act(() => root.render(createElement(Fragment, null,
    createElement('div', { className: 'stage' }),
    createElement(StatusBar),
  )));
  sizeStage(500, 340);

  expect(state().viewport.zoom).toBe(1);
  click(button('全体'));
  expect(state().viewport).toMatchObject({ zoom: (340 - 32) / 8000, panX: 96, panY: 16 });
});

describe('mesh warp viewport fit', () => {
  function open(hudTop?: number, rect = new DOMRect(0, 0, 1100, 600)) {
    const canvas = host.appendChild(document.createElement('canvas'));
    canvas.className = 'paint-canvas';
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(rect);
    if (hudTop !== undefined) {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, hudTop, 300, 40));
    }
    const slot = host.appendChild(document.createElement('div'));
    const inner = createRoot(slot);
    act(() => inner.render(createElement(Fragment, null, createElement(MeshWarpOverlay, { mode: 'mesh', close: () => {} }))));
    return () => act(() => inner.unmount());
  }

  it('fits once when a corner is outside the stage', () => {
    state().setViewport({ panX: 300 });
    const close = open();
    const { zoom, panX } = state().viewport;
    expect(panX + 1000 * zoom).toBeLessThanOrEqual(1100);
    expect(panX).toBeGreaterThanOrEqual(28);
    close();
  });

  it('treats the area under the HUD as hidden', () => {
    const close = open(480);
    expect(state().viewport.zoom).toBeLessThan(1);
    close();
  });

  it.each(['initial fit', '全体表示'])('shows all 16 handles of an 8000×8000 document on a 500×340 stage after %s', (action) => {
    // This geometry fixture needs no large raster buffers or preview bitmap.
    useStore.setState({ doc: { ...state().doc, width: 8000, height: 8000, layers: [], activeLayerId: null } });
    const rect = new DOMRect(0, 0, 500, 340);
    const close = open(undefined, rect);
    try {
      const stage = document.querySelector('.mesh-warp .transform-stage')!;
      if (action === '全体表示') {
        vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(rect);
        act(() => state().setViewport({ zoom: 0.05 }));
        click(button(action));
      }
      const { zoom, panX, panY } = state().viewport;
      const handles = stage.querySelectorAll<HTMLElement>('[data-mesh-handle]');
      expect(handles).toHaveLength(16);
      for (const handle of handles) {
        const x = panX + parseFloat(handle.style.left) * zoom;
        const y = panY + parseFloat(handle.style.top) * zoom;
        expect(x).toBeGreaterThanOrEqual(28 - 1e-8);
        expect(x).toBeLessThanOrEqual(rect.width - 28 + 1e-8);
        expect(y).toBeGreaterThanOrEqual(28 - 1e-8);
        expect(y).toBeLessThanOrEqual(rect.height - 80 + 1e-8);
      }
      expect(zoom).toBeCloseTo((340 - 28 - 80) / 8000);
    } finally {
      close();
    }
  });

  it('keeps a viewport that already shows all corners', () => {
    state().setViewport({ panX: 10, panY: 10 });
    const close = open();
    expect(state().viewport).toMatchObject({ zoom: 1, panX: 10, panY: 10 });
    close();
  });
});

describe('ExStudioDock polish', () => {
  const tab = (label: string) =>
    Array.from(host.querySelectorAll('[role="tab"]')).find((el) => el.textContent === label)!;
  const footer = () => host.querySelector('.ex-dock-body > [role="status"]');

  let registerBridge: MockInstance<typeof canvasUi.registerCanvasRulerBridge>;
  beforeEach(() => {
    registerBridge = vi.spyOn(canvasUi, 'registerCanvasRulerBridge');
    act(() => root.render(createElement(ExStudioDock)));
  });

  it('draws a hollow gutter handle over an active balloon and emphasizes it on hover and drag', async () => {
    const balloonLayerId = state().doc.activeLayerId!;
    click(tab('作品/コマ'));
    await act(async () => {
      button('コマ枠を自動生成').click();
      await vi.dynamicImportSettled();
    });
    expect(state().doc.layers.find(({ id }) => id === state().doc.activeLayerId)?.role).toBe('panel-folder');
    const bridge = registerBridge.mock.lastCall?.[0];
    if (!bridge) throw new Error('Canvas ruler bridge is missing');
    const ctx = {
      arc: vi.fn(), beginPath: vi.fn(), fill: vi.fn(() => ctx.fillStyle),
      fillStyle: '', strokeStyle: '', globalAlpha: 1, lineWidth: 1,
      save: vi.fn(), restore: vi.fn(),
      stroke: vi.fn(() => ({ color: ctx.strokeStyle, opacity: ctx.globalAlpha, width: ctx.lineWidth })),
    };
    const zoom = 2;
    const draw = () => {
      ctx.arc.mockClear();
      ctx.fill.mockClear();
      ctx.stroke.mockClear();
      bridge.drawOverlay!(ctx as unknown as CanvasRenderingContext2D, 1000, 500, zoom);
      return ctx.stroke.mock.results[0]?.value;
    };

    draw();
    expect(ctx.fill.mock.results[0]?.value).toBe('#38bdf8');
    const [x, y] = ctx.arc.mock.calls[0]!;
    const color = { r: 0, g: 0, b: 0, a: 255 };
    act(() => {
      state().setLayerProps(balloonLayerId, {
        role: 'balloon',
        balloonData: {
          id: 'gutter-over-text', shape: 'ellipse', cx: x, cy: y - 24, rx: 40, ry: 50,
          fontFamily: 'sans-serif', text: '縦書きセ', vertical: true, tails: [],
          fillColor: { ...color, r: 255, g: 255, b: 255 }, strokeColor: color, strokeWidth: 2,
        },
      });
      state().selectLayer(balloonLayerId);
    });

    const idle = { color: '#38bdf8', opacity: 0.45, width: 1 / zoom };
    const highlighted = { ...idle, opacity: 0.95, width: 1.5 / zoom };
    expect(draw()).toEqual(idle);
    expect(ctx.arc).toHaveBeenNthCalledWith(1, x, y, 6 / zoom, 0, Math.PI * 2);
    expect(ctx.fill).not.toHaveBeenCalled();

    expect(bridge.hoverHandle!({ x, y })).toBe(true);
    expect(draw()).toEqual(highlighted);
    expect(ctx.fill).not.toHaveBeenCalled();
    expect(bridge.hoverHandle!(null)).toBe(true);
    expect(draw()).toEqual(idle);

    expect(bridge.onHandle!('down', x, y)).toBe(true);
    expect(draw()).toEqual(highlighted);
    expect(ctx.fill).not.toHaveBeenCalled();
    act(() => { bridge.onHandle!('up', x, y); });
    expect(draw()).toEqual(idle);
  });

  it('keeps an interior balloon tail hollow and emphasizes it on hover and drag', async () => {
    const tip = { x: 100, y: 125 };
    const color = { r: 0, g: 0, b: 0, a: 255 };
    act(() => state().setLayerProps(state().doc.activeLayerId!, {
      balloonData: {
        id: 'interior-tail', shape: 'ellipse', cx: 100, cy: 100, rx: 40, ry: 50,
        fontFamily: 'sans-serif', text: '縦書きセ', vertical: true,
        fillColor: { ...color, r: 255, g: 255, b: 255 }, strokeColor: color, strokeWidth: 2,
        tails: [{ style: 'straight', baseAngleRad: Math.PI / 2, baseWidthPx: 12, tipX: tip.x, tipY: tip.y }],
      },
    }));
    await act(async () => vi.dynamicImportSettled());
    const bridge = registerBridge.mock.lastCall?.[0]!;
    const ctx = {
      arc: vi.fn(), beginPath: vi.fn(), fill: vi.fn(),
      globalAlpha: 1, save: vi.fn(), restore: vi.fn(),
      stroke: vi.fn(() => ctx.globalAlpha),
    };
    const draw = () => {
      bridge.drawOverlay!(ctx as unknown as CanvasRenderingContext2D, 1000, 500, 1);
      const { results } = ctx.stroke.mock;
      return results[results.length - 1]?.value ?? 0;
    };

    const idleOpacity = draw();
    expect(idleOpacity).toBe(0.45);
    expect(ctx.arc).toHaveBeenLastCalledWith(tip.x, tip.y, 6, 0, Math.PI * 2);
    expect(ctx.fill).not.toHaveBeenCalled();

    expect(bridge.hoverHandle!(tip)).toBe(true);
    expect(draw()).toBeGreaterThan(idleOpacity);
    expect(bridge.hoverHandle!(null)).toBe(true);
    expect(bridge.onHandle!('down', tip.x, tip.y)).toBe(true);
    expect(draw()).toBeGreaterThan(idleOpacity);
  });

  it('clears the previous tab message and hides the empty footer', () => {
    click(tab('3D/LT'));
    expect(footer()).toBeNull();
    click(button('男性'));
    expect(footer()?.textContent).toContain('3D素体を切替');
    click(tab('3D/LT'));
    expect(footer()).not.toBeNull();
    click(tab('ナビ'));
    expect(footer()).toBeNull();
  });

  it('places the LT outputs directly under the 3D view', () => {
    click(tab('3D/LT'));
    const line = button('LT線画出力');
    const follows = (before: Element, after: Element) =>
      Boolean(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(host.querySelector('.ex-physique-preview')!, line)).toBe(true);
    expect(follows(line, host.querySelector('.ex-physique')!)).toBe(true);
    expect(follows(line, host.querySelector('.ex-mannequin-controls')!)).toBe(true);
  });

  it('keeps the manga font title in sync with the selected font', () => {
    click(tab('作品/コマ'));
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="マンガ書体"]')!;
    expect(select.title).toBe('Hiragino Kaku Gothic ProN');

    act(() => {
      select.value = 'Hiragino Mincho ProN';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(select.title).toBe('Hiragino Mincho ProN');
    expect(select.title).toBe(select.value);
  });

  it('preserves sub-5% zoom in the 2D camera preview at 1×', () => {
    const base = { zoom: 0.0385, panX: 96, panY: 16 };
    act(() => state().setViewport(base));
    click(tab('アニメ'));
    click(button('キー追加/更新'));
    expect(host.querySelector('[aria-label="カメラ補間姿勢"]')?.textContent).toContain('1.00×');

    click(host.querySelector('input[aria-label="カメラプレビュー"]')!);
    expect(state().viewport).toMatchObject(base);
  });

  it('applies zoom-out keys below an already sub-5% viewport zoom', () => {
    const base = { zoom: 0.0385, panX: 96, panY: 16 };
    act(() => state().setViewport(base));
    click(tab('アニメ'));
    const zoomInput = host.querySelector<HTMLInputElement>('input[aria-label="ズーム"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(zoomInput, '0.25');
      zoomInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    click(button('キー追加/更新'));
    expect(host.querySelector('[aria-label="カメラ補間姿勢"]')?.textContent).toContain('0.25×');

    const preview = host.querySelector('input[aria-label="カメラプレビュー"]')!;
    click(preview);
    expect(state().viewport.zoom).toBeCloseTo(0.009625, 8);
    click(preview);
    expect(state().viewport).toMatchObject(base);
  });

  it.each([0, -1, NaN, Infinity])('uses a safe camera preview viewport when base zoom is %s', (zoom) => {
    const base = { zoom, panX: 96, panY: 16 };
    act(() => state().setViewport(base));
    click(tab('アニメ'));
    click(button('キー追加/更新'));
    click(host.querySelector('input[aria-label="カメラプレビュー"]')!);

    expect(state().viewport).toMatchObject({ ...base, zoom: 0.05 });
  });

  it('uses the short browser export label with the technical note in title', () => {
    click(tab('アニメ'));
    expect(button('ブラウザ動画書出').title).toBe('WebCodecs / 録画でブラウザから動画書出');
  });
});
