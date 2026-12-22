// UI-03 ステージ上の入力(AC-05, AC-06)の受け入れテスト。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../src/App';
import { useStore } from '../../src/state/store';
import { screenToDoc } from '../../src/ui/screen-to-doc';
import type { ToolId } from '../../src/types';

/**
 * App がコミットした回数。App の直下の子である PageBar を Profiler で包むので、
 * Canvas や隔離した子だけの再レンダーは数えない。
 */
const probe = vi.hoisted(() => ({ commits: 0 }));
vi.mock('../../src/ui/PageBar', async (original) => {
  const actual = await original<typeof import('../../src/ui/PageBar')>();
  const React = await import('react');
  return {
    ...actual,
    PageBar: () => React.createElement(
      React.Profiler,
      { id: 'app', onRender: () => { probe.commits += 1; } },
      React.createElement(actual.PageBar),
    ),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type State = ReturnType<typeof useStore.getState>;

const cssFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  return entry.isDirectory() ? cssFiles(path) : path.endsWith('.css') ? [path] : [];
});
const CSS = cssFiles('src').map((path) => readFileSync(path, 'utf8')).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');

/** el に当たる CSS ルール(またはインライン / SVG 属性)が property を指定しているか。 */
function styledWith(el: Element, property: string): boolean {
  if (el.getAttribute(property) || (el as SVGElement).style.getPropertyValue(property)) return true;
  return [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].some(([, selectors, body]) =>
    new RegExp(`(^|;)\\s*${property}\\s*:`).test(body)
    && selectors.split(',').some((selector) => {
      try { return el.matches(selector.trim()); } catch { return false; }
    }));
}

let host: HTMLDivElement;
let root: Root;
let cleanups: (() => void)[];

const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const $$ = (selector: string) => Array.from(host.querySelectorAll<SVGElement>(selector));
const flush = (ms = 0) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const until = (check: () => void, timeout = 2000) => vi.waitFor(async () => { await flush(); check(); }, { timeout });
const layerCount = () => useStore.getState().doc.layers.length;

function override<K extends keyof State>(key: K, value: State[K]) {
  const previous = useStore.getState()[key];
  useStore.setState({ [key]: value } as Partial<State>);
  cleanups.push(() => useStore.setState({ [key]: previous } as Partial<State>));
}
function spyAction<K extends 'createTextLayerAt' | 'applyGradient' | 'selectEllipse'>(key: K) {
  const spy = vi.fn(useStore.getState()[key] as (...args: unknown[]) => unknown);
  override(key, spy as unknown as State[K]);
  return spy;
}

function sizeStage() {
  const stage = $('.stage')!;
  Object.defineProperties(stage, {
    clientWidth: { value: 800, configurable: true },
    clientHeight: { value: 600, configurable: true },
  });
}

async function mountApp() {
  act(() => root.render(createElement(App)));
  await until(() => {
    for (const selector of ['.menu-popover', '.layer-props', '.anim-panel', '.status-tool', 'button[data-tool]']) {
      expect($(selector)).not.toBeNull();
    }
  }, 10_000);
  await flush(30);
  sizeStage();
}

function pointer(type: string, x = 0, y = 0, target: Element = $('.paint-canvas')!) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
  act(() => { target.dispatchEvent(event); });
  return event;
}

beforeEach(() => {
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) => (target[key] ??= vi.fn()),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  vi.spyOn(window, 'prompt').mockReturnValue(null);
  const store = useStore.getState();
  store.newDocument(400, 200, 'stage');
  store.resetViewport();
  cleanups = [];
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  cleanups.reverse().forEach((done) => done());
  vi.restoreAllMocks();
});

describe('AC-05 inline text input', () => {
  const form = () => $<HTMLFormElement>('.stage form.canvas-text-popover');
  const input = () => $<HTMLInputElement>('form.canvas-text-popover input[type="text"][aria-label="テキストを入力"]');
  const confirmButton = () => $<HTMLButtonElement>('button[aria-label="テキストを確定"]')!;
  const cancelButton = () => $<HTMLButtonElement>('form.canvas-text-popover button[aria-label="キャンセル"]')!;

  async function setup() {
    useStore.getState().setTool('text');
    const create = spyAction('createTextLayerAt');
    await mountApp();
    return create;
  }
  async function openAt(x = 120, y = 80) {
    pointer('pointerdown', x, y);
    pointer('pointerup', x, y);
    await until(() => expect(input()).not.toBeNull());
  }
  const type = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input()!, value);
    input()!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  /** 実ブラウザの暗黙送信を再現する(jsdom は keydown から送信しない)。IME 中は送信されない。 */
  function pressEnter(init: KeyboardEventInit & { keyCode?: number } = {}) {
    const target = input()!;
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
    if (init.keyCode) Object.defineProperty(event, 'keyCode', { value: init.keyCode });
    act(() => { target.dispatchEvent(event); });
    const composing = init.isComposing || init.keyCode === 229;
    const submit = target.form?.querySelector<HTMLButtonElement>('button[type="submit"], button:not([type])');
    if (!composing && !event.defaultPrevented && submit && target.isConnected) click(submit);
  }
  const pressEscape = () => act(() => {
    input()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });

  it('AC-05: opens an inline text input at the pointer position instead of window.prompt', async () => {
    await setup();
    const layers = layerCount();
    await openAt(120, 80);
    expect(window.prompt).not.toHaveBeenCalled();
    expect(form()).not.toBeNull();
    expect(host.querySelectorAll('form.canvas-text-popover')).toHaveLength(1);
    const style = form()!.getAttribute('style') ?? '';
    expect(style).toContain('120px');
    expect(style).toContain('80px');
    expect(document.activeElement).toBe(input());
    expect(confirmButton()).not.toBeNull();
    expect(cancelButton()).not.toBeNull();
    expect(layerCount()).toBe(layers);
  });

  it('AC-05: Enter creates the text layer at the document point captured on pointerdown', async () => {
    useStore.getState().setViewport({ panX: 10, panY: 20, zoom: 2 });
    const create = await setup();
    const layers = layerCount();
    await openAt(50, 60);
    act(() => useStore.getState().setViewport({ panX: 100, panY: 5, zoom: 4 }));
    type('こんにちは');
    pressEnter();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(20, 20, 'こんにちは');
    expect(layerCount()).toBe(layers + 1);
    expect(form()).toBeNull();

    // 確定ボタンでも同じ経路で作る。
    act(() => useStore.getState().setViewport({ panX: 0, panY: 0, zoom: 1 }));
    await openAt(30, 40);
    type('二つ目');
    click(confirmButton());
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith(30, 40, '二つ目');
    expect(form()).toBeNull();
  });

  it.each([
    ['Escape', 'abc', 'escape'],
    ['cancel button', 'abc', 'cancel'],
    ['Enter with empty value', '', 'enter'],
    ['Enter with blank value', '   ', 'enter'],
    ['confirm with blank value', ' 　 ', 'confirm'],
  ] as const)('AC-05: Escape, cancel and blank values close the input without creating a layer', async (_name, value, how) => {
    const create = await setup();
    const layers = layerCount();
    await openAt();
    type(value);
    if (how === 'escape') pressEscape();
    else if (how === 'cancel') click(cancelButton());
    else if (how === 'enter') pressEnter();
    else click(confirmButton());
    await flush(20);
    expect(form()).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(layerCount()).toBe(layers);
  });

  it('AC-05: Enter during IME composition does not commit', async () => {
    const create = await setup();
    const layers = layerCount();
    await openAt();
    type('にほん');
    pressEnter({ isComposing: true });
    pressEnter({ keyCode: 229 });
    expect(form()).not.toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(layerCount()).toBe(layers);

    pressEnter();
    expect(create).toHaveBeenCalledTimes(1);
    expect(layerCount()).toBe(layers + 1);
  });

  it('AC-05: a pointerdown outside commits a non-empty value once and opens no second input', async () => {
    const create = await setup();
    const layers = layerCount();
    await openAt(120, 80);
    type('外側で確定');

    // ポップオーバー内の操作では確定も破棄もしない。
    pointer('pointerdown', 121, 81, input()!);
    expect(form()).not.toBeNull();
    expect(create).not.toHaveBeenCalled();

    const event = pointer('pointerdown', 300, 150);
    // preventDefault されなければ、ブラウザはフォーカスを移して blur を起こす。
    if (!event.defaultPrevented) act(() => { input()?.blur(); });
    pointer('pointerup', 300, 150);
    await flush(30);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(120, 80, '外側で確定');
    expect(layerCount()).toBe(layers + 1);
    expect(host.querySelectorAll('form.canvas-text-popover')).toHaveLength(0);
  });

  it('AC-05: typing in the input does not trigger tool shortcuts', async () => {
    await setup();
    const press = (key: string, target: EventTarget) => act(() => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      target.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
    });
    // ShortcutService が有効であることを先に確かめる(無効なままの素通りを防ぐ)。
    await vi.waitFor(async () => {
      await flush();
      press('b', window);
      expect(useStore.getState().tool).toBe('brush');
    });
    act(() => useStore.getState().setTool('text'));
    await openAt();
    for (const key of ['b', 'e', 'v', 'B']) press(key, input()!);
    expect(useStore.getState().tool).toBe('text');
    expect(form()).not.toBeNull();
  });

  it('AC-05: closes without committing when the tool or the page changes', async () => {
    const create = await setup();
    const layers = layerCount();
    await openAt();
    type('ツール変更');
    act(() => useStore.getState().setTool('brush'));
    await flush(30);
    expect(form()).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(layerCount()).toBe(layers);

    act(() => useStore.getState().setTool('text'));
    await flush(30);
    expect(form()).toBeNull();
    await openAt();
    expect(input()!.value).toBe('');
    type('ページ切替');
    act(() => { useStore.getState().addPage(); });
    await flush(30);
    expect(form()).toBeNull();
    expect(create).not.toHaveBeenCalled();
    for (const page of useStore.getState().project.pages) expect(page.layers).toHaveLength(layers);
  });
});

describe('AC-06 drag rubber band', () => {
  type Matrix = [number, number, number, number, number, number];
  const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
  const multiply = (m: Matrix, n: Matrix): Matrix => [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];
  function parseTransform(text: string): Matrix {
    let matrix = IDENTITY;
    for (const [, name, args] of text.matchAll(/(\w+)\(([^)]*)\)/g)) {
      const a = args.split(/[\s,]+/).filter(Boolean).map(parseFloat);
      if (name === 'translate') matrix = multiply(matrix, [1, 0, 0, 1, a[0], a[1] ?? 0]);
      else if (name === 'scale') matrix = multiply(matrix, [a[0], 0, 0, a[1] ?? a[0], 0, 0]);
      else if (name === 'matrix') matrix = multiply(matrix, a as Matrix);
      else if (name === 'rotate') {
        const rad = (a[0] * Math.PI) / 180;
        const [cx, cy] = [a[1] ?? 0, a[2] ?? 0];
        matrix = multiply(matrix, [1, 0, 0, 1, cx, cy]);
        matrix = multiply(matrix, [Math.cos(rad), Math.sin(rad), -Math.sin(rad), Math.cos(rad), 0, 0]);
        matrix = multiply(matrix, [1, 0, 0, 1, -cx, -cy]);
      } else throw new Error(`unsupported transform ${name}`);
    }
    return matrix;
  }
  /** SVG の transform 属性を祖先までたどり、要素座標をステージ座標へ写す。 */
  function toScreen(el: Element, x: number, y: number) {
    const chain: Element[] = [];
    for (let n: Element | null = el; n && n.tagName.toLowerCase() !== 'svg'; n = n.parentElement) chain.unshift(n);
    const m = chain.reduce((acc, n) => multiply(acc, parseTransform(n.getAttribute('transform') ?? '')), IDENTITY);
    return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
  }
  const attr = (el: Element, name: string) => Number(el.getAttribute(name) ?? 0);

  const overlay = () => $<SVGSVGElement>('.stage svg.stage-drag-overlay');
  const lines = () => $$('svg.stage-drag-overlay line').map((el) => ({
    from: toScreen(el, attr(el, 'x1'), attr(el, 'y1')),
    to: toScreen(el, attr(el, 'x2'), attr(el, 'y2')),
  }));
  const ellipses = () => $$('svg.stage-drag-overlay ellipse').map((el) => {
    const [cx, cy, rx, ry] = ['cx', 'cy', 'rx', 'ry'].map((n) => attr(el, n));
    const centre = toScreen(el, cx, cy);
    const ax = toScreen(el, cx + rx, cy);
    const ay = toScreen(el, cx, cy + ry);
    let angle = Math.atan2(ax.y - centre.y, ax.x - centre.x);
    if (angle > Math.PI / 2) angle -= Math.PI;
    if (angle <= -Math.PI / 2) angle += Math.PI;
    return {
      cx: centre.x, cy: centre.y, angle,
      rx: Math.hypot(ax.x - centre.x, ax.y - centre.y),
      ry: Math.hypot(ay.x - centre.x, ay.y - centre.y),
    };
  });

  async function setup(tool: ToolId) {
    act(() => useStore.getState().setTool(tool));
    await mountApp();
  }
  async function dragTo(from: [number, number], to: [number, number]) {
    pointer('pointerdown', ...from);
    await flush(30);
    pointer('pointermove', ...to);
    await until(() => expect(overlay()).not.toBeNull());
    await flush(30);
  }

  it('AC-06: shows a gradient guide from the drag start to the current pointer', async () => {
    useStore.getState().setViewport({ panX: 10, panY: 20, zoom: 2 });
    await setup('gradient');
    expect(overlay()).toBeNull();
    await dragTo([10, 10], [60, 40]);
    pointer('pointermove', 110, 60);
    await flush(30);

    expect(overlay()!.getAttribute('aria-hidden')).toBe('true');
    const found = lines();
    expect(found.length).toBeGreaterThanOrEqual(2);
    for (const { from, to } of found) {
      expect(from.x).toBeCloseTo(10);
      expect(from.y).toBeCloseTo(10);
      expect(to.x).toBeCloseTo(110);
      expect(to.y).toBeCloseTo(60);
    }
    const handles = $$('svg.stage-drag-overlay circle').map((el) => toScreen(el, attr(el, 'cx'), attr(el, 'cy')));
    for (const [x, y] of [[10, 10], [110, 60]]) {
      expect(handles.some((p) => Math.hypot(p.x - x, p.y - y) < 0.5), `handle at ${x},${y}`).toBe(true);
    }
    expect(styledWith(overlay()!, 'pointer-events')).toBe(true);
  });

  it('AC-06: shows an ellipse guide matching the selection that pointerup creates', async () => {
    useStore.getState().setViewport({ panX: 10, panY: 20, zoom: 2 });
    await setup('select-ellipse');
    await dragTo([50, 80], [250, 200]);

    const found = ellipses();
    expect(found.length).toBeGreaterThanOrEqual(2);
    for (const e of found) {
      expect(e.cx).toBeCloseTo(150);
      expect(e.cy).toBeCloseTo(140);
      expect(e.rx).toBeCloseTo(100);
      expect(e.ry).toBeCloseTo(60);
    }
    expect($$('svg.stage-drag-overlay ellipse').some((el) => styledWith(el, 'stroke-dasharray'))).toBe(true);
    const guide = found[0];

    pointer('pointerup', 250, 200);
    const selection = useStore.getState().doc.selection!;
    expect(selection).toBeTruthy();
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    selection.mask.forEach((value, i) => {
      if (value === 0) return;
      const x = i % selection.width;
      const y = Math.floor(i / selection.width);
      [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x + 1), Math.max(y1, y + 1)];
    });
    const view = { panX: 10, panY: 20, zoom: 2 };
    expect(Math.abs(view.panX + ((x0 + x1) / 2) * view.zoom - guide.cx)).toBeLessThanOrEqual(view.zoom);
    expect(Math.abs(view.panY + ((y0 + y1) / 2) * view.zoom - guide.cy)).toBeLessThanOrEqual(view.zoom);
    expect(Math.abs(((x1 - x0) / 2) * view.zoom - guide.rx)).toBeLessThanOrEqual(view.zoom);
    expect(Math.abs(((y1 - y0) / 2) * view.zoom - guide.ry)).toBeLessThanOrEqual(view.zoom);
  });

  it('AC-06: keeps the ellipse guide aligned with the document in a rotated view', async () => {
    const view = { panX: 300, panY: 100, zoom: 2, rotation: Math.PI / 6 };
    useStore.getState().setViewport(view);
    await setup('select-ellipse');
    await dragTo([320, 200], [420, 300]);

    const p0 = screenToDoc(320, 200, view);
    const p1 = screenToDoc(420, 300, view);
    const found = ellipses();
    expect(found.length).toBeGreaterThanOrEqual(2);
    for (const e of found) {
      expect(e.cx).toBeCloseTo(370);
      expect(e.cy).toBeCloseTo(250);
      expect(e.rx).toBeCloseTo((Math.abs(p1.x - p0.x) * view.zoom) / 2);
      expect(e.ry).toBeCloseTo((Math.abs(p1.y - p0.y) * view.zoom) / 2);
      expect(e.angle).toBeCloseTo(Math.PI / 6);
    }
  });

  it('AC-06: does not commit App on pointermove during a guide drag', async () => {
    await mountApp();
    for (const tool of ['gradient', 'select-ellipse'] as const) {
      act(() => useStore.getState().setTool(tool));
      pointer('pointerdown', 10, 10);
      await flush(30);
      const before = probe.commits;
      for (const [x, y] of [[40, 30], [80, 60], [120, 90]]) {
        pointer('pointermove', x, y);
        await flush(30);
      }
      expect(overlay(), tool).not.toBeNull();
      // 3 回の移動でガイドは追従している。
      const reach = tool === 'gradient' ? lines().map((l) => l.to.x) : ellipses().map((e) => e.cx + e.rx);
      expect(reach.length).toBeGreaterThan(0);
      for (const x of reach) expect(x).toBeCloseTo(120);
      expect(probe.commits - before, tool).toBe(0);
      pointer('pointercancel', 120, 90);
    }
    // プローブが App のコミットを実際に拾うことの確認。
    const before = probe.commits;
    act(() => useStore.getState().setTool('brush'));
    expect(probe.commits).toBeGreaterThan(before);
  });

  it('AC-06: removes the guide on pointerup and applies the tool exactly once', async () => {
    const gradient = spyAction('applyGradient');
    const ellipse = spyAction('selectEllipse');
    await mountApp();
    for (const [tool, spy] of [['gradient', gradient], ['select-ellipse', ellipse]] as const) {
      act(() => useStore.getState().setTool(tool));
      await dragTo([10, 10], [110, 60]);
      pointer('pointerup', 110, 60);
      await flush(30);
      expect(overlay(), tool).toBeNull();
      expect(spy, tool).toHaveBeenCalledTimes(1);
      pointer('pointerup', 130, 70);
      expect(spy, tool).toHaveBeenCalledTimes(1);
    }
  });

  it('AC-06: pointercancel removes the guide and a later pointerup applies nothing', async () => {
    const gradient = spyAction('applyGradient');
    const ellipse = spyAction('selectEllipse');
    await mountApp();
    for (const [tool, spy] of [['gradient', gradient], ['select-ellipse', ellipse]] as const) {
      act(() => useStore.getState().setTool(tool));
      await dragTo([10, 10], [110, 60]);
      pointer('pointercancel', 110, 60);
      await flush(30);
      expect(overlay(), tool).toBeNull();
      pointer('pointerup', 110, 60);
      await flush(30);
      expect(spy, tool).not.toHaveBeenCalled();
      expect(useStore.getState().doc.selection ?? null).toBeNull();
    }
  });

  it('AC-06: renders no guide for brush strokes', async () => {
    await setup('brush');
    pointer('pointerdown', 10, 10);
    await flush(30);
    expect(useStore.getState().isStroking).toBe(true);
    pointer('pointermove', 80, 60);
    await flush(30);
    expect($('.stage-drag-overlay')).toBeNull();
    pointer('pointerup', 80, 60);
    expect(useStore.getState().isStroking).toBe(false);
  });
});
