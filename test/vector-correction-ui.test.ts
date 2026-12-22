import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../src/App';
import { useStore } from '../src/state/store';
import { ActiveLayerInspectors } from '../src/ui/palettes/ActiveLayerInspectors';
import { screenToDoc } from '../src/ui/screen-to-doc';
import { docToScreen } from '../src/ui/VectorCorrectionOverlay';
import type { PointerSample, VectorLayerData } from '../src/types';
import { adjustLocalLineWidth } from '../src/vector/local-width';
import { fitStrokeWithDensity, rasterizeVectorStrokeMask } from '../src/vector/pressure-vector';
import { splitVectorLine } from '../src/vector/vector-correction';
import { rasterizeVectorLayer } from '../src/vector/vector-layer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BLACK = { r: 0, g: 0, b: 0, a: 255 };
const IDENTITY = { panX: 0, panY: 0, zoom: 1, rotation: 0 };

const lineData = (): VectorLayerData => ({
  subpaths: [{
    path: { closed: false, points: [{ x: 20, y: 50 }, { x: 100, y: 50 }, { x: 180, y: 50 }] },
    stroke: { color: { ...BLACK }, width: 4 },
    fill: null,
  }],
});

let host: HTMLDivElement;
let stage: HTMLDivElement | null;
let root: Root;
let mounted: boolean;
let commits: number;
let unsubscribe: () => void;

const activeLayer = () => {
  const { doc } = useStore.getState();
  return doc.layers.find((layer) => layer.id === doc.activeLayerId)!;
};
const subpaths = () => activeLayer().vectorData!.subpaths;
const points = () => subpaths()[0].path.points;
const width = () => subpaths()[0].stroke!.width;
const overlay = () => document.querySelector<HTMLElement>('.stage .vector-correction-overlay');
const node = (id: string) => overlay()!.querySelector<SVGElement>(`[data-node="${id}"]`)!;
const modeButton = (label: string) => Array.from(
  host.querySelectorAll<HTMLButtonElement>('.vc-mode-grid button'),
).find((button) => button.textContent === label)!;
const choose = (label: string) => act(() => { modeButton(label).click(); });

interface PointerOptions {
  shiftKey?: boolean;
  button?: number;
  buttons?: number;
  pointerId?: number;
  pressure?: number;
  pointerType?: string;
}

function pointer(type: string, x: number, y: number, options: PointerOptions = {}, target: EventTarget = overlay()!) {
  const { button = 0, buttons = type === 'pointerup' ? 0 : 1, pointerId = 1, pressure = 0.5, pointerType = 'pen' } = options;
  const { shiftKey = false } = options;
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button, buttons, shiftKey });
  Object.defineProperties(event, {
    pointerId: { value: pointerId },
    pressure: { value: pressure },
    pointerType: { value: pointerType },
  });
  act(() => { target.dispatchEvent(event); });
  return event;
}

function click(x: number, y: number) {
  pointer('pointerdown', x, y);
  if (overlay()) pointer('pointerup', x, y);
}

function drag(path: ReadonlyArray<readonly [number, number]>, options: PointerOptions = {}) {
  pointer('pointerdown', path[0][0], path[0][1], options);
  for (const [x, y] of path.slice(1)) pointer('pointermove', x, y, options);
  const [x, y] = path[path.length - 1];
  pointer('pointerup', x, y, { ...options, buttons: 0, pressure: 0 });
}

function pressEscape(target: EventTarget = document.body) {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  act(() => { target.dispatchEvent(event); });
  return event;
}

function Harness() {
  const vectorData = useStore((s) => s.doc.layers.find((l) => l.id === s.doc.activeLayerId)?.vectorData);
  return createElement(ActiveLayerInspectors, { activeVectorData: vectorData });
}

function patchActiveLayer(patch: Record<string, unknown>) {
  act(() => {
    useStore.setState((s) => ({
      doc: { ...s.doc, layers: s.doc.layers.map((l) => (l.id === s.doc.activeLayerId ? { ...l, ...patch } : l)) },
    }));
  });
}

beforeEach(() => {
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) => (target[key] ??= vi.fn()),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const store = useStore.getState();
  store.newDocument(400, 200, 'vector-correction');
  store.setTool('brush');
  store.setViewport({ ...IDENTITY });
  store.addVectorLayer(lineData());
  commits = 0;
  unsubscribe = useStore.subscribe((s, previous) => {
    const before = previous.doc.layers.find((l) => l.id === previous.doc.activeLayerId)?.vectorData;
    const after = s.doc.layers.find((l) => l.id === s.doc.activeLayerId)?.vectorData;
    if (before && after && before !== after) commits += 1;
  });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  mounted = true;
  stage = null;
});

afterEach(() => {
  unsubscribe();
  if (mounted) act(() => root.unmount());
  host.remove();
  stage?.remove();
  document.querySelectorAll('[data-test-layer]').forEach((el) => el.remove());
  vi.restoreAllMocks();
  localStorage.clear();
});

function mountInspector() {
  stage = document.body.appendChild(document.createElement('div'));
  stage.className = 'stage';
  stage.appendChild(document.createElement('canvas')).className = 'paint-canvas';
  act(() => root.render(createElement(Harness)));
}

describe('direct correction mode switcher', () => {
  beforeEach(mountInspector);

  it('defaults to off and mounts the overlay with SVG nodes only while a mode is selected', () => {
    expect(modeButton('描画(通常)').getAttribute('aria-pressed')).toBe('true');
    expect(overlay()).toBeNull();

    choose('制御点移動');
    expect(modeButton('制御点移動').getAttribute('aria-pressed')).toBe('true');
    expect(overlay()!.dataset.vcMode).toBe('control-move');
    expect(overlay()!.parentElement).toBe(stage);
    expect(overlay()!.querySelectorAll('.vc-node')).toHaveLength(3);
    expect(overlay()!.querySelector('.vc-line')!.getAttribute('d')).toContain('M 20.00 50.00');
    expect(overlay()!.querySelector('[role="status"]')!.textContent).toBe('線修正: 制御点移動（Escで終了）');

    choose('描画(通常)');
    expect(overlay()).toBeNull();
  });

  it('draws handle-less points as squares and smooth points as circles', () => {
    choose('角/スムーズ');
    expect(node('0-1').tagName.toLowerCase()).toBe('rect');
    click(100, 50);
    act(() => { overlay()!.dispatchEvent(new MouseEvent('pointerout', { bubbles: true })); });
    expect(node('0-1').tagName.toLowerCase()).toBe('circle');
  });

  it('renders nodes through pan, zoom and rotation', () => {
    act(() => useStore.getState().setViewport({ panX: 10, panY: 20, zoom: 2, rotation: Math.PI / 2 }));
    choose('制御点移動');
    const p = docToScreen(100, 50, useStore.getState().viewport);
    expect(Number(node('0-1').getAttribute('x')) + 3.5).toBeCloseTo(p.x);
    expect(Number(node('0-1').getAttribute('y')) + 3.5).toBeCloseTo(p.y);
  });

  it('exits from the pill button', () => {
    choose('線つまみ');
    act(() => { overlay()!.querySelector<HTMLButtonElement>('.vc-exit')!.click(); });
    expect(overlay()).toBeNull();
    expect(modeButton('描画(通常)').getAttribute('aria-pressed')).toBe('true');
  });

  it('shows the influence radius ring scaled by zoom', () => {
    act(() => useStore.getState().setViewport({ zoom: 2 }));
    choose('線つまみ');
    pointer('pointermove', 30, 40, { buttons: 0 });
    expect(overlay()!.querySelector('.vc-radius')!.getAttribute('r')).toBe('64');
  });

  it.each([
    ['locked', { locked: true }],
    ['hidden', { visible: false }],
    ['non-vector', { vectorData: undefined }],
  ])('returns to off when the active layer becomes %s', (_name, patch) => {
    choose('制御点移動');
    patchActiveLayer(patch);
    expect(overlay()).toBeNull();
  });

  it('returns to off when a parent group is hidden', () => {
    choose('制御点移動');
    const id = activeLayer().id;
    act(() => {
      useStore.setState((s) => ({
        doc: {
          ...s.doc,
          layers: [...s.doc.layers, { ...activeLayer(), id: 'folder', kind: 'group', visible: false, children: [id], vectorData: undefined, pixels: undefined }],
        },
      }));
    });
    expect(overlay()).toBeNull();
  });
});

describe('Escape', () => {
  beforeEach(mountInspector);

  it('returns to off and marks the event handled', () => {
    choose('制御点移動');
    const event = pressEscape();
    expect(event.defaultPrevented).toBe(true);
    expect(overlay()).toBeNull();
  });

  it.each([
    ['a modal dialog', '<div role="dialog" aria-modal="true"></div>'],
    ['the text popover', '<form class="canvas-text-popover"></form>'],
    ['an open menu', '<details class="menu-popover" open></details>'],
  ])('is left alone while %s is active', (_name, html) => {
    choose('制御点移動');
    const layer = document.body.appendChild(document.createElement('div'));
    layer.dataset.testLayer = '';
    layer.innerHTML = html;
    const event = pressEscape();
    expect(event.defaultPrevented).toBe(false);
    expect(overlay()).not.toBeNull();
  });

  it('is left alone when an earlier handler already consumed it', () => {
    choose('制御点移動');
    const input = host.appendChild(document.createElement('input'));
    input.addEventListener('keydown', (e) => e.preventDefault());
    pressEscape(input);
    expect(overlay()).not.toBeNull();
    input.remove();
  });
});

describe('direct manipulation', () => {
  beforeEach(mountInspector);

  it('control-move previews during the drag and commits once on pointerup', () => {
    choose('制御点移動');
    pointer('pointerdown', 101, 51);
    pointer('pointermove', 111, 61);
    pointer('pointermove', 121, 81);
    expect(commits).toBe(0);
    expect(points()[1]).toMatchObject({ x: 100, y: 50 });
    expect(node('0-1').getAttribute('cy')).toBe('80');
    expect(node('0-1').dataset.active).toBe('true');

    pointer('pointerup', 121, 81);
    expect(commits).toBe(1);
    expect(points()[1]).toMatchObject({ x: 120, y: 80 });
  });

  it('control-move ignores empty space and clicks without movement', () => {
    choose('制御点移動');
    drag([[60, 150], [90, 150]]);
    click(100, 50);
    expect(commits).toBe(0);
  });

  it('control-add inserts a point on the line', () => {
    choose('制御点追加');
    click(60, 52);
    expect(points()).toHaveLength(4);
    expect(commits).toBe(1);
  });

  it('control-delete removes the clicked point', () => {
    choose('制御点削除');
    click(100, 50);
    expect(points().map((p) => p.x)).toEqual([20, 180]);
    expect(commits).toBe(1);
  });

  it('control-corner toggles bezier handles', () => {
    choose('角/スムーズ');
    click(100, 50);
    expect(points()[1].outX).toBeDefined();
    expect(commits).toBe(1);
  });

  it('control-split splits the line', () => {
    choose('線分割');
    click(100, 50);
    expect(subpaths()).toHaveLength(2);
    expect(commits).toBe(1);
  });

  it('click operations away from the line do not commit', () => {
    for (const label of ['制御点追加', '制御点削除', '角/スムーズ', '線分割']) {
      choose(label);
      click(100, 150);
    }
    expect(commits).toBe(0);
  });

  it('converts pointer positions through the viewport', () => {
    act(() => useStore.getState().setViewport({ panX: 10, panY: 20, zoom: 2 }));
    choose('制御点移動');
    drag([[210, 120], [230, 160]]);
    expect(points()[1]).toMatchObject({ x: 110, y: 70 });
  });

  it('pinch pulls the curve and commits once', () => {
    choose('線つまみ');
    pointer('pointerdown', 100, 50);
    pointer('pointermove', 100, 60);
    pointer('pointermove', 100, 70);
    expect(commits).toBe(0);
    pointer('pointerup', 100, 70);
    expect(points()[1]).toMatchObject({ x: 100, y: 70 });
    expect(points()[0]).toMatchObject({ x: 20, y: 50 });
    expect(commits).toBe(1);
  });

  it('redraw-line replaces the traced segment and keeps the width for a mouse', () => {
    choose('線描き直し');
    drag([[20, 50], [60, 80], [100, 90], [180, 50]], { pointerType: 'mouse' });
    expect(points().map((p) => [p.x, p.y])).toEqual([[20, 50], [60, 80], [100, 90], [180, 50]]);
    expect(points().every((p) => p.pressure === 1)).toBe(true);
    expect(commits).toBe(1);
  });

  it('redraw-line shows a live guide and ignores a jittery click', () => {
    choose('線描き直し');
    drag([[100, 50], [101, 50]]);
    expect(commits).toBe(0);
    pointer('pointerdown', 20, 50);
    pointer('pointermove', 60, 80);
    expect(overlay()!.querySelector('.vc-guide')!.getAttribute('points')).toBe('20,50 60,80');
    pointer('pointercancel', 60, 80);
    expect(overlay()!.querySelector('.vc-guide')).toBeNull();
  });

  it('redraw-width paints the traced pressure and does not take the zero pressure of pointerup', () => {
    choose('線幅描き直し');
    drag([[20, 50], [100, 50], [180, 50]], { pressure: 0.3 });
    for (const p of points()) expect(p.pressure).toBeCloseTo(0.3);
    expect(commits).toBe(1);
  });

  it.each([
    ['部分太く', 1],
    ['部分細く', -1],
  ])('%s accumulates locally along the drag and commits once', (label, sign) => {
    patchActiveLayer({ vectorData: { subpaths: [{ ...subpaths()[0], stroke: { color: BLACK, width: 20 } }] } });
    commits = 0;
    choose(label);
    pointer('pointerdown', 20, 50);
    pointer('pointermove', 44, 50);
    expect(commits).toBe(0);
    expect(points()).toHaveLength(3);
    expect(overlay()!.querySelector('.vc-width')!.getAttribute('d')).toContain('Z');
    pointer('pointerup', 44, 50);
    expect(width()).toBe(20);
    // 1 回分(1.2px / 線幅 20)より多く積み重なる。
    const near = points().filter((p) => p.x > 25 && p.x < 40).map((p) => ((p.pressure ?? 1) - 1) * sign);
    expect(Math.max(...near)).toBeGreaterThan(1.2 / 20);
    for (const p of points().filter((q) => q.x >= 100)) expect(p.pressure ?? 1).toBe(1);
    expect(commits).toBe(1);
  });

  it('uses the influence radius slider', () => {
    choose('部分太く');
    click(100, 90);
    expect(commits).toBe(0);
    const slider = Array.from(host.querySelectorAll('label'))
      .find((label) => label.textContent!.startsWith('影響範囲'))!.querySelector('input')!;
    expect([slider.min, slider.max, slider.value]).toEqual(['12', '120', '32']);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, '60');
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    click(100, 90);
    expect(commits).toBe(1);
    expect(width()).toBe(4);
    expect(points().find((p) => p.x === 100)!.pressure).toBeGreaterThan(1);
    expect(points()[0].pressure ?? 1).toBe(1);
    expect(points()[points().length - 1].pressure ?? 1).toBe(1);
  });

  it.each([
    ['部分太く', 1],
    ['部分細く', -1],
  ])('blocker 1: %s changes only the middle of a long two-point line', (label, sign) => {
    const line = { closed: false, points: [{ x: 0, y: 50 }, { x: 200, y: 50 }] };
    const stroke = { color: BLACK, width: 10 };
    patchActiveLayer({ vectorData: { subpaths: [{ path: line, stroke, fill: null }] } });
    choose(label);
    click(100, 50);

    const after = subpaths()[0];
    const thickness = (path: typeof line, x: number) => {
      const mask = rasterizeVectorStrokeMask(path, after.stroke!, 200, 100);
      let count = 0;
      for (let y = 0; y < 100; y += 1) if (mask[y * 200 + x] > 0) count += 1;
      return count;
    };
    expect(after.stroke!.width).toBe(10);
    expect((thickness(after.path, 100) - thickness(line, 100)) * sign).toBeGreaterThan(0);
    for (const x of [5, 30, 60, 140, 170, 194]) expect(thickness(after.path, x), `x=${x}`).toBe(thickness(line, x));
    for (const end of [after.path.points[0], after.path.points[after.path.points.length - 1]]) {
      expect(end.pressure ?? 1).toBe(1);
    }
  });
});

describe('pointer lifecycle', () => {
  beforeEach(mountInspector);

  function startMove() {
    choose('制御点移動');
    const element = overlay()!;
    element.setPointerCapture = vi.fn();
    element.releasePointerCapture = vi.fn();
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    pointer('pointerdown', 100, 50);
    pointer('pointermove', 100, 90);
    expect(element.setPointerCapture).toHaveBeenCalledWith(1);
    const listeners = added.mock.calls.filter(([type]) =>
      ['pointermove', 'pointerup', 'pointercancel', 'pointerdown', 'lostpointercapture', 'blur'].includes(type));
    expect(listeners).toHaveLength(6);
    return { element, removed, listeners };
  }

  function expectCleanedUp({ element, removed, listeners }: ReturnType<typeof startMove>) {
    for (const [type, listener] of listeners) {
      expect(removed.mock.calls.some(([t, l]) => t === type && l === listener), type).toBe(true);
    }
    expect(element.releasePointerCapture).toHaveBeenCalledWith(1);
    pointer('pointerup', 100, 90, {}, window);
    expect(commits).toBe(0);
    expect(points()[1]).toMatchObject({ x: 100, y: 50 });
  }

  it.each(['pointercancel', 'lostpointercapture'])('%s aborts without committing', (type) => {
    const gesture = startMove();
    pointer(type, 100, 90);
    expectCleanedUp(gesture);
    expect(node('0-1').getAttribute('y')).toBe('46.5');
  });

  it('window blur aborts without committing', () => {
    const gesture = startMove();
    act(() => { window.dispatchEvent(new Event('blur')); });
    expectCleanedUp(gesture);
  });

  it('a move without buttons aborts without committing', () => {
    const gesture = startMove();
    pointer('pointermove', 100, 90, { buttons: 0 });
    expectCleanedUp(gesture);
  });

  it('unmount aborts without committing', () => {
    const gesture = startMove();
    act(() => root.unmount());
    mounted = false;
    expectCleanedUp(gesture);
  });

  it('Escape during a drag aborts without committing', () => {
    const gesture = startMove();
    pressEscape();
    expectCleanedUp(gesture);
  });

  it('data replaced during the drag is not overwritten', () => {
    startMove();
    act(() => useStore.getState().updateActiveVectorLayer({
      subpaths: [{ ...subpaths()[0], stroke: { color: BLACK, width: 9 } }],
    }));
    commits = 0;
    pointer('pointerup', 100, 90);
    expect(commits).toBe(0);
    expect(width()).toBe(9);
  });

  it('ignores other pointers', () => {
    choose('制御点移動');
    pointer('pointerdown', 100, 50);
    pointer('pointermove', 100, 120, { pointerId: 2 });
    pointer('pointerup', 100, 120, { pointerId: 2 });
    expect(commits).toBe(0);
    pointer('pointermove', 100, 60);
    pointer('pointerup', 100, 60);
    expect(points()[1]).toMatchObject({ y: 60 });
  });

  it.each(['<div role="dialog" aria-modal="true"></div>', ''])('ignores pointerdown behind a modal or inert stage', (html) => {
    choose('制御点削除');
    if (html) {
      const layer = document.body.appendChild(document.createElement('div'));
      layer.dataset.testLayer = '';
      layer.innerHTML = html;
    } else {
      stage!.setAttribute('inert', '');
    }
    click(100, 50);
    expect(commits).toBe(0);
  });

  it.each([1, 2])('button %i never corrects', (button) => {
    choose('制御点削除');
    pointer('pointerdown', 100, 50, { button, buttons: button === 1 ? 4 : 2 });
    pointer('pointerup', 100, 50, { button });
    expect(commits).toBe(0);
    expect(points()).toHaveLength(3);
  });

  it('forwards Shift+drag as a view pan only for tools where the Canvas pans with it', () => {
    choose('制御点削除');
    let forwarded = 0;
    stage!.querySelector('canvas')!.addEventListener('pointerdown', () => { forwarded += 1; });
    pointer('pointerdown', 100, 50, { shiftKey: true });
    expect([forwarded, commits]).toEqual([1, 0]);

    act(() => useStore.getState().setTool('select-rect'));
    pointer('pointerdown', 100, 50, { shiftKey: true });
    expect([forwarded, commits]).toEqual([1, 1]);
  });

  it('forwards middle button, wheel and the hand tool to the canvas', () => {
    choose('制御点削除');
    const canvas = stage!.querySelector('canvas')!;
    const downs: number[] = [];
    const wheels: number[] = [];
    canvas.addEventListener('pointerdown', (e) => downs.push((e as PointerEvent).button));
    canvas.addEventListener('wheel', (e) => wheels.push((e as WheelEvent).deltaY));

    pointer('pointerdown', 100, 50, { button: 1, buttons: 4 });
    act(() => { overlay()!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -100 })); });
    act(() => useStore.getState().setTool('pan'));
    pointer('pointerdown', 100, 50);

    expect(downs).toEqual([1, 0]);
    expect(wheels).toEqual([-100]);
    expect(commits).toBe(0);
  });
});

describe('inside the real workspace', () => {
  it('keeps zoom and middle-button pan on the Canvas while correction consumes the primary button', async () => {
    act(() => root.render(createElement(App)));
    // act を区切りながら待つ(act の中で待ち続けると Suspense の再描画が反映されない)。
    for (let i = 0; i < 400 && !modeButton('制御点移動'); i += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    }
    choose('制御点移動');
    expect(overlay()).not.toBeNull();
    const canvas = host.querySelector<HTMLCanvasElement>('.paint-canvas')!;

    act(() => { overlay()!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -100 })); });
    expect(useStore.getState().viewport.zoom).toBeCloseTo(1.1);

    act(() => useStore.getState().setViewport({ ...IDENTITY }));
    pointer('pointerdown', 10, 10, { button: 1, buttons: 4 });
    pointer('pointermove', 40, 25, { button: -1, buttons: 4 }, canvas);
    pointer('pointerup', 40, 25, { button: 1 }, canvas);
    expect(useStore.getState().viewport).toMatchObject({ panX: 30, panY: 15 });

    act(() => useStore.getState().setViewport({ ...IDENTITY }));
    drag([[100, 50], [100, 70]]);
    expect(useStore.getState().isStroking).toBe(false);
    expect(points()[1]).toMatchObject({ y: 70 });
    expect(commits).toBe(1);
    // 初回は遅延チャンクの変換を待つ。
  }, 30_000);
});

const sample = (x: number, y: number, pressure = 0.5): PointerSample => ({ x, y, pressure, t: 0 });
/** 半径 200 の半円弧(なだらかな曲線)。 */
const arc = (): PointerSample[] => Array.from({ length: 315 }, (_, i) => (
  sample(200 + 200 * Math.cos(Math.PI + i * 0.01), 200 + 200 * Math.sin(Math.PI + i * 0.01))
));

describe('fitStrokeWithDensity', () => {
  const count = (tolerancePx: number, minSpacingPx: number) =>
    fitStrokeWithDensity(arc(), { tolerancePx, minSpacingPx }).points.length;

  it('produces strictly fewer points for a larger spacing or tolerance and keeps the endpoints', () => {
    expect(count(0.2, 20)).toBeLessThan(count(0.2, 0));
    expect(count(0.2, 60)).toBeLessThan(count(0.2, 20));
    expect(count(2, 0)).toBeLessThan(count(0.2, 0));
    expect(count(12, 0)).toBeLessThan(count(2, 0));
    const input = arc();
    const fitted = fitStrokeWithDensity(input, { tolerancePx: 12, minSpacingPx: 60 });
    expect(fitted.closed).toBe(false);
    expect(fitted.points[0]).toMatchObject({ x: input[0].x, y: input[0].y });
    const end = input[input.length - 1];
    expect(fitted.points[fitted.points.length - 1]).toMatchObject({ x: end.x, y: end.y });
  });

  it('keeps sharp corners that are closer than the minimum spacing', () => {
    const zigzag = [[0, 0], [10, 0], [10, 10], [20, 10], [20, 0], [30, 0]].map(([x, y]) => sample(x, y));
    const fitted = fitStrokeWithDensity(zigzag, { tolerancePx: 1, minSpacingPx: 60 });
    expect(fitted.points.map((p) => [p.x, p.y])).toEqual(zigzag.map((s) => [s.x, s.y]));
  });

  it('keeps a sharp corner that has a duplicated position with another pressure', () => {
    const stroke = [sample(0, 0), sample(10, 0, 0.2), sample(10, 0, 0.9), sample(10, 10)];
    const fitted = fitStrokeWithDensity(stroke, { minSpacingPx: 60 });
    expect(fitted.points.some((p) => p.x === 10 && p.y === 0)).toBe(true);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'falls back to the defaults for %s options',
    (bad) => {
      expect(fitStrokeWithDensity(arc(), { tolerancePx: bad, minSpacingPx: bad, attrTolerance: bad }))
        .toEqual(fitStrokeWithDensity(arc()));
    },
  );

  it('clamps out-of-range options, pressure, and drops non-finite coordinates', () => {
    expect(fitStrokeWithDensity(arc(), { tolerancePx: -5, minSpacingPx: -1 }))
      .toEqual(fitStrokeWithDensity(arc(), { tolerancePx: 0.2, minSpacingPx: 0 }));
    expect(fitStrokeWithDensity(arc(), { tolerancePx: 1e9, minSpacingPx: 1e9 }))
      .toEqual(fitStrokeWithDensity(arc(), { tolerancePx: 12, minSpacingPx: 60 }));
    const fitted = fitStrokeWithDensity([sample(0, 0, 0), sample(Number.NaN, 5), sample(10, 0, 7)]);
    expect(fitted.points).toEqual([{ x: 0, y: 0, pressure: 0.05 }, { x: 10, y: 0, pressure: 1 }]);
  });
});

describe('vector point density UI', () => {
  const KEY = 'hitpaint.vectorDensity.v1';
  const preset = (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('.vc-density button'))
    .find((button) => button.textContent === label)!;
  const sliderLabel = (name: string) => Array.from(host.querySelectorAll('.vc-density label'))
    .find((label) => label.textContent!.startsWith(name))!;
  const slider = (name: string) => sliderLabel(name).querySelector('input')!;
  const badge = () => host.querySelector('.vc-count')?.textContent ?? null;
  const wave: [number, number][] = Array.from({ length: 81 }, (_, i) => [20 + i * 4, 100 + 40 * Math.sin(i / 10)]);

  it('applies a preset to the sliders and persists it across a remount', () => {
    mountInspector();
    expect(preset('標準').getAttribute('aria-pressed')).toBe('true');
    act(() => preset('極少').click());
    expect(slider('最小間隔').value).toBe('28');
    expect(slider('筆圧追従').value).toBe('0.18');
    expect(sliderLabel('曲線単純化').querySelector('b')!.textContent).toBe('4.5px');
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ tolerancePx: 4.5, minSpacingPx: 28, attrTolerance: 0.18 });

    act(() => preset('多め').click());
    expect(slider('最小間隔').value).toBe('0');
    expect(sliderLabel('曲線単純化').querySelector('b')!.textContent).toBe('0.5px');
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ tolerancePx: 0.5, minSpacingPx: 0, attrTolerance: 0.04 });

    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(createElement(Harness)));
    expect(preset('多め').getAttribute('aria-pressed')).toBe('true');
  });

  it('persists a fine slider change', () => {
    mountInspector();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider('最小間隔'), '33');
      slider('最小間隔').dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(JSON.parse(localStorage.getItem(KEY)!).minSpacingPx).toBe(33);
    expect(preset('標準').getAttribute('aria-pressed')).toBe('false');
  });

  it.each([
    ['broken JSON', '{', ['6px', '1.25px', '0.08']],
    ['wrong types', '{"minSpacingPx":"9","tolerancePx":null,"attrTolerance":[1]}', ['6px', '1.25px', '0.08']],
    ['out of range', '{"minSpacingPx":999,"tolerancePx":-1,"attrTolerance":5}', ['60px', '0.2px', '0.3']],
  ])('sanitizes %s on load', (_name, stored, expected) => {
    localStorage.setItem(KEY, stored);
    mountInspector();
    expect(['最小間隔', '曲線単純化', '筆圧追従'].map((n) => sliderLabel(n).querySelector('b')!.textContent)).toEqual(expected);
  });

  it('draws a new subpath with the primary color and brush size, with fewer points for 極少', () => {
    mountInspector();
    act(() => {
      useStore.setState((s) => ({ primary: { r: 200, g: 10, b: 30, a: 255 }, brush: { ...s.brush, size: 7 } }));
    });
    choose('ベクター線を描く');
    expect(badge()).toBeNull();

    act(() => preset('多め').click());
    drag(wave);
    const many = subpaths()[1].path.points.length;
    expect(badge()).toBe(`直前の線: ${many} 点`);

    act(() => preset('極少').click());
    drag(wave);
    const few = subpaths()[2].path.points.length;
    expect(badge()).toBe(`直前の線: ${few} 点`);

    expect(few).toBeLessThan(many);
    expect(commits).toBe(2);
    expect(subpaths()).toHaveLength(3);
    expect(subpaths()[0]).toEqual(lineData().subpaths[0]);
    expect(subpaths()[2].stroke).toEqual({ color: { r: 200, g: 10, b: 30, a: 255 }, width: 7 });
    expect(subpaths()[2].fill).toBeNull();
    expect(subpaths()[2].path.points[0]).toMatchObject({ x: 20, y: 100 });
    expect(subpaths()[2].path.points[few - 1]).toMatchObject({ x: 340 });
  });

  it('previews while drawing and commits nothing for a click or a cancelled stroke', () => {
    mountInspector();
    choose('ベクター線を描く');
    click(100, 100);
    pointer('pointerdown', 20, 100);
    pointer('pointermove', 60, 120);
    expect(overlay()!.querySelector('.vc-guide')!.getAttribute('points')).toBe('20,100 60,120');
    pointer('pointercancel', 60, 120);
    expect(commits).toBe(0);
    expect(badge()).toBeNull();
  });

  it('keeps full width for a mouse stroke', () => {
    mountInspector();
    choose('ベクター線を描く');
    drag([[20, 100], [120, 100]], { pointerType: 'mouse' });
    expect(subpaths()[1].path.points.map((p) => p.pressure)).toEqual([1, 1]);
  });

  it('applies the density to redraw-line', () => {
    mountInspector();
    const trace: [number, number][] = Array.from({ length: 41 }, (_, i) => [20 + i * 4, 50 + 30 * Math.sin((i * Math.PI) / 40)]);
    choose('線描き直し');
    act(() => preset('極少').click());
    drag(trace);
    expect(points().length).toBeLessThan(10);
    expect(points()[0]).toMatchObject({ x: 20, y: 50 });
    expect(commits).toBe(1);
  });
});

describe('docToScreen', () => {
  it.each([
    IDENTITY,
    { panX: 37, panY: -12, zoom: 2.5, rotation: 0 },
    { panX: -140, panY: 88, zoom: 0.05, rotation: Math.PI / 3 },
    { panX: 5, panY: 9, zoom: 32, rotation: -2.4 },
  ])('round-trips with screenToDoc (%o)', (viewport) => {
    for (const [x, y] of [[0, 0], [123.5, -45.25], [4000, 3000]]) {
      const screen = docToScreen(x, y, viewport);
      const back = screenToDoc(screen.x, screen.y, viewport);
      expect(back.x).toBeCloseTo(x, 6);
      expect(back.y).toBeCloseTo(y, 6);
    }
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('stays finite for zoom %s', (zoom) => {
    const p = docToScreen(10, 20, { panX: Number.NaN, panY: 0, zoom, rotation: Number.NaN });
    expect(p).toEqual({ x: 10, y: 20 });
  });
});

describe('blocker 1: local width on curves and clamps', () => {
  const stroke = { color: BLACK, width: 10 };

  it('keeps the data untouched away from any line and at the pressure limit', () => {
    const data: VectorLayerData = {
      subpaths: [{ path: { closed: false, points: [{ x: 0, y: 0, pressure: 3 }, { x: 8, y: 0, pressure: 3 }] }, stroke, fill: null }],
    };
    expect(adjustLocalLineWidth(data, 4, 100, 32, 'thicken', 1.2)).toBe(data);
    expect(adjustLocalLineWidth(data, 4, 0, 32, 'thicken', 1.2)).toBe(data);
  });

  it('confines the change on a bezier segment without bending it', () => {
    const data: VectorLayerData = {
      subpaths: [{
        path: { closed: false, points: [{ x: 0, y: 0, outX: 100, outY: 100 }, { x: 300, y: 0, inX: 200, inY: 100 }] },
        stroke,
        fill: null,
      }],
    };
    const out = adjustLocalLineWidth(data, 150, 75, 20, 'thicken', 1.2).subpaths[0].path.points;
    const raised = out.filter((p) => (p.pressure ?? 1) > 1);
    expect(raised.length).toBeGreaterThan(0);
    for (const p of raised) expect(Math.hypot(p.x - 150, p.y - 75)).toBeLessThan(20);
    expect(out.some((p) => Math.hypot(p.x - 150, p.y - 75) < 1)).toBe(true);
    expect(out[0].pressure ?? 1).toBe(1);
    expect(out[out.length - 1].pressure ?? 1).toBe(1);
  });

  it('splits by arc-length fraction so pressure outside the range is unchanged on a skewed bezier', () => {
    // ハンドルが始点側に寄った 3 次ベジェ: x(t)=300t^3 なので生の t と弧長比が大きくずれる。
    const data: VectorLayerData = {
      subpaths: [{
        path: {
          closed: false,
          points: [
            { x: 0, y: 50, outX: 0, outY: 50, pressure: 0.2 },
            { x: 300, y: 50, inX: 0, inY: 50, pressure: 1 },
          ],
        },
        stroke: { color: BLACK, width: 20 },
        fill: null,
      }],
    };
    const thickness = (d: VectorLayerData, x: number) => {
      const sp = d.subpaths[0];
      const mask = rasterizeVectorStrokeMask(sp.path, sp.stroke!, 320, 100);
      let count = 0;
      for (let y = 0; y < 100; y += 1) if (mask[y * 320 + x] > 0) count += 1;
      return count;
    };
    const out = adjustLocalLineWidth(data, 150, 50, 20, 'thicken', 1.2);
    expect(out).not.toBe(data);
    expect(thickness(data, 60)).toBe(8);
    expect(thickness(out, 60)).toBe(thickness(data, 60));
  });
});

describe('blocker 2: splitting a fill-only shape', () => {
  const square = { closed: true, points: [{ x: 10, y: 10 }, { x: 90, y: 10 }, { x: 90, y: 90 }, { x: 10, y: 90 }] };
  const filled = (data: VectorLayerData) => rasterizeVectorLayer(data, 100, 100).filter((v, i) => i % 4 === 3 && v > 0).length;

  it.each([[10, 10], [50, 10], [10, 50]])('is a no-op at %d,%d and keeps the fill', (x, y) => {
    const data: VectorLayerData = { subpaths: [{ path: square, stroke: null, fill: BLACK }] };
    const split = splitVectorLine(data, x, y, 14);
    expect(split).toBe(data);
    expect(filled(split)).toBeGreaterThan(6000);
  });

  it('still splits a stroked line lying on top of the fill', () => {
    const data: VectorLayerData = {
      subpaths: [
        { path: square, stroke: null, fill: BLACK },
        { path: { closed: false, points: [{ x: 10, y: 10 }, { x: 90, y: 10 }] }, stroke: { color: BLACK, width: 2 }, fill: null },
      ],
    };
    const split = splitVectorLine(data, 50, 10, 14);
    expect(split.subpaths).toHaveLength(3);
    expect(split.subpaths[0]).toBe(data.subpaths[0]);
  });

  it('keeps the fill of a closed shape that has both fill and stroke while splitting its stroke', () => {
    const data: VectorLayerData = { subpaths: [{ path: square, stroke: { color: BLACK, width: 2 }, fill: BLACK }] };
    const split = splitVectorLine(data, 50, 10, 14);
    expect(split).not.toBe(data);
    expect(rasterizeVectorLayer(split, 100, 100)[(50 * 100 + 50) * 4 + 3]).toBe(255);
    expect(split.subpaths.some((sp) => sp.stroke != null && !sp.path.closed)).toBe(true);
    expect(split.subpaths.every((sp) => !(sp.stroke != null && sp.path.closed))).toBe(true);
  });
});

describe('blocker 3: sharp corners survive the coarsest density', () => {
  const coarse = { tolerancePx: 4.5, minSpacingPx: 28, attrTolerance: 0.18 };
  const xy = (samples: PointerSample[]) => fitStrokeWithDensity(samples, coarse).points.map((p) => [p.x, p.y]);

  it('keeps a 4px right angle', () => {
    expect(xy([sample(0, 0, 1), sample(4, 0, 1), sample(4, 4, 1)])).toEqual([[0, 0], [4, 0], [4, 4]]);
  });

  it('keeps exactly one vertex at the corner of a densely sampled L', () => {
    const samples = [
      ...Array.from({ length: 41 }, (_, i) => sample(i, 0)),
      ...Array.from({ length: 40 }, (_, i) => sample(40, i + 1)),
    ];
    expect(xy(samples)).toEqual([[0, 0], [40, 0], [40, 40]]);
  });

  it('keeps two corners 2px apart when the adjacent segments are long enough', () => {
    const samples: PointerSample[] = [
      { x: 0, y: 0, pressure: 1, t: 0 },
      { x: 4, y: 0, pressure: 1, t: 1 },
      { x: 4, y: 2, pressure: 1, t: 2 },
      { x: 8, y: 2, pressure: 1, t: 3 },
    ];
    expect(xy(samples)).toEqual([[0, 0], [4, 0], [4, 2], [8, 2]]);
  });

  it('keeps both corners when a collinear midpoint sits between them', () => {
    const fitted = fitStrokeWithDensity(
      [sample(0, 0, 1), sample(4, 0, 1), sample(4, 1, 1), sample(4, 2, 1), sample(8, 2, 1)],
      { tolerancePx: 4.5, minSpacingPx: 28, attrTolerance: 0.14 },
    ).points.map((p) => [p.x, p.y]);
    expect(fitted).toContainEqual([4, 0]);
    expect(fitted).toContainEqual([4, 2]);
  });

  it('keeps both corners when a duplicated point sits at the first corner', () => {
    const fitted = fitStrokeWithDensity(
      [sample(0, 0, 1), sample(4, 0, 1), sample(4, 0, 1), sample(4, 2, 1), sample(8, 2, 1)],
      { tolerancePx: 4.5, minSpacingPx: 28, attrTolerance: 0.14 },
    ).points.map((p) => [p.x, p.y]);
    expect(fitted).toContainEqual([4, 0]);
    expect(fitted).toContainEqual([4, 2]);
  });

  it('does not treat a pixel staircase as corners', () => {
    const stairs = Array.from({ length: 81 }, (_, i) => sample(Math.ceil(i / 2), Math.floor(i / 2)));
    expect(xy(stairs).length).toBeLessThanOrEqual(3);
  });
});
