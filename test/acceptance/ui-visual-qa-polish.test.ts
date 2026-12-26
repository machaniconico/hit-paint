import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as compositor from '../../src/core/gpu-compositor';
import { Canvas } from '../../src/ui/Canvas';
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
});

describe('EX dock auto fit', () => {
  const toggle = () => host.querySelector<HTMLButtonElement>('.ex-toggle')!;
  async function openDock(width: number, height: number) {
    act(() => root.render(createElement(StudioShell, null,
      createElement('div', { className: 'stage' }),
      createElement(ExStudioToggle),
    )));
    sizeStage(width, height);
    click(toggle());
    await vi.waitFor(async () => {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      expect(host.querySelector('.ex-dock')).not.toBeNull();
    });
    await frames();
  }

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
      createElement('div', { className: 'stage' }, createElement(Canvas)),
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

  beforeEach(() => act(() => root.render(createElement(ExStudioDock))));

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

  it('uses the short browser export label with the technical note in title', () => {
    click(tab('アニメ'));
    expect(button('ブラウザ動画書出').title).toBe('WebCodecs / 録画でブラウザから動画書出');
  });
});
