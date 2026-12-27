import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../src/App';
import { useStore } from '../src/state/store';
import {
  DEFAULT_DOCK_ORDER,
  DOCK_ORDER_STORAGE_KEY,
  FLOATING_PALETTE_IDS,
  FLOATING_STORAGE_KEY,
  sanitizeDockOrder,
  sanitizeFloatingPalettes,
  type FloatingPaletteId,
} from '../src/ui/floating-palettes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const initialState = useStore.getState();
const TITLES: Record<FloatingPaletteId, string> = {
  toolbar: 'ツール', brushes: 'ブラシ種類', color: 'カラー', swatches: 'スウォッチ',
  'brush-settings': 'ブラシ', layers: 'レイヤー',
};

let host: HTMLDivElement;
let root: Root;

const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const floating = (id: FloatingPaletteId) => $(`.floating-palette[data-palette-id="${id}"]`);
const detachButton = (id: FloatingPaletteId) => $<HTMLButtonElement>(`button[aria-label="${TITLES[id]}を切り離す"]`);
const dockButton = (id: FloatingPaletteId) => $<HTMLButtonElement>(`button[aria-label="${TITLES[id]}をドックに戻す"]`);
const dockedHeader = (id: FloatingPaletteId) => detachButton(id)!.closest<HTMLElement>('.palette-header')!;
const floatingHeader = (id: FloatingPaletteId) => floating(id)!.querySelector<HTMLElement>('.floating-palette-header')!;
const stored = () => JSON.parse(localStorage.getItem(FLOATING_STORAGE_KEY) ?? '{}') as Record<string, { x: number; y: number; z: number; width: number; height?: number }>;
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const position = (id: FloatingPaletteId) => [floating(id)!.style.left, floating(id)!.style.top];

function pointer(target: EventTarget, type: string, x: number, y: number, buttons = type === 'pointerup' ? 0 : 1, pointerId = 7) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  act(() => { target.dispatchEvent(event); });
}

/** 掴む → 経由点を移動 → 最後の位置で離す。 */
function drag(handle: Element, from: [number, number], ...path: [number, number][]) {
  pointer(handle, 'pointerdown', ...from);
  for (const point of path) pointer(window, 'pointermove', ...point);
  pointer(window, 'pointerup', ...path[path.length - 1]);
}

async function mount() {
  act(() => root.render(createElement(App)));
  await vi.waitFor(async () => {
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    for (const selector of ['.menu-popover', '.toolbar .tool', '.layer-props', '.leftpanel [role="tablist"]',
      '.ws-splitter[data-panel="right"]']) {
      expect($(selector)).not.toBeNull();
    }
    for (const id of FLOATING_PALETTE_IDS) expect(detachButton(id) ?? dockButton(id)).not.toBeNull();
  }, { timeout: 10_000 });
}

const leftTitles = () => Array.from(host.querySelectorAll('.leftpanel > section.panel h3'), (h3) => h3.textContent);

beforeEach(() => {
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) => (target[key] ??= vi.fn()),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  useStore.getState().newDocument(400, 200, 'floating');
  localStorage.clear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useStore.setState(initialState, true);
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('sanitizeFloatingPalettes', () => {
  const ok = { x: 100, y: 100, width: 200, z: 1 };

  it('keeps only known ids with finite numbers', () => {
    expect(sanitizeFloatingPalettes({
      color: ok,
      unknown: ok,
      brushes: { ...ok, x: Number.NaN },
      swatches: { ...ok, width: Number.POSITIVE_INFINITY },
      layers: { ...ok, y: '100' },
      toolbar: { x: 1, y: 1, width: 100 },
      'brush-settings': 5,
    })).toEqual({ color: ok });
    for (const raw of [null, undefined, 3, 'x', [ok], { color: null }]) expect(sanitizeFloatingPalettes(raw)).toEqual({});
  });

  it('normalizes the stored stacking order', () => {
    const z = (value: number) => sanitizeFloatingPalettes({ color: { ...ok, z: value } }).color!.z;
    expect([z(2.7), z(-5), z(1e12)]).toEqual([2, 0, 1_000_000]);
  });

  it('clamps width but leaves the stored position for render-time viewport clamping', () => {
    const out = sanitizeFloatingPalettes({
      color: { x: -50, y: 0, width: 10, z: 1 },
      layers: { x: 99_999, y: 99_999, width: 9_999, z: 2 },
    });
    expect(out.color).toEqual({ x: 0, y: 40, width: 160, z: 1 });
    expect(out.layers).toEqual({ x: 99_999, y: 99_999, width: 560, z: 2 });
    expect(sanitizeFloatingPalettes({ toolbar: { ...ok, width: 10 } }).toolbar!.width).toBe(64);
  });

  it('keeps a valid height, clamping it to the limits', () => {
    const height = (value: unknown) => sanitizeFloatingPalettes({ color: { ...ok, height: value } }).color!.height;
    expect([height(300), height(300.6), height(5), height(-10), height(9_999)]).toEqual([300, 301, 120, 120, 900]);
  });

  it('drops a corrupt height without dropping the palette', () => {
    for (const height of [Number.NaN, 'abc', '300', Number.POSITIVE_INFINITY, null, {}, undefined]) {
      expect(sanitizeFloatingPalettes({ color: { ...ok, height } }), String(height)).toStrictEqual({ color: ok });
    }
  });
});

describe('floating palettes', () => {
  it('stays fully docked by default', async () => {
    await mount();
    expect(host.querySelectorAll('.floating-palette')).toHaveLength(0);
    for (const id of FLOATING_PALETTE_IDS) expect(detachButton(id)).not.toBeNull();
    expect(leftTitles().slice(0, 4)).toEqual(['ブラシ種類', 'カラー', 'スウォッチ', 'ブラシ']);
  });

  it('detaches by button, vacates the dock slot and returns by button', async () => {
    await mount();

    click(detachButton('brushes')!);
    expect(floating('brushes')!.getAttribute('role')).toBe('region');
    expect(floating('brushes')!.getAttribute('aria-label')).toBe('ブラシ種類');
    expect(floating('brushes')!.querySelector('[role="tablist"]')).not.toBeNull();
    expect(floating('brushes')!.closest('.studio-shell')).not.toBeNull();
    expect(leftTitles().slice(0, 3)).toEqual(['カラー', 'スウォッチ', 'ブラシ']);
    expect(document.activeElement).toBe(dockButton('brushes'));

    click(detachButton('layers')!);
    await vi.waitFor(() => expect(floating('layers')?.querySelector('.layer-props')).toBeTruthy());
    expect($('.rightpanel > .layers-dock')).toBeNull();
    expect($('.rightpanel > .inspector-scroll')).not.toBeNull();

    click(detachButton('toolbar')!);
    expect(floating('toolbar')!.querySelector('aside.toolbar .tool')).not.toBeNull();
    expect($('.body > .toolbar')).toBeNull();
    expect($('.ws-splitter[data-panel="toolbar"]')).toBeNull();
    expect($('.app')!.hasAttribute('data-toolbar-floating')).toBe(true);
    expect(Object.keys(stored()).sort()).toEqual(['brushes', 'layers', 'toolbar']);

    click(dockButton('brushes')!);
    expect(floating('brushes')).toBeNull();
    expect(leftTitles()[0]).toBe('ブラシ種類');
    expect(document.activeElement).toBe(detachButton('brushes'));
    click(dockButton('toolbar')!);
    await vi.waitFor(async () => {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      expect($('.ws-splitter[data-panel="toolbar"]')!.previousElementSibling).toBe($('.body > .toolbar'));
    });
    click(dockButton('layers')!);
    expect($('.rightpanel > .layers-dock')).not.toBeNull();
    expect(stored()).toEqual({});
  });

  it('detaches only after the header is dragged past 24px, and keeps following the pointer', async () => {
    await mount();

    drag(dockedHeader('color'), [300, 200], [315, 215]);
    expect(floating('color')).toBeNull();
    // ヘッダ内のボタンから始めたドラッグは無視する。
    drag(detachButton('color')!, [300, 200], [500, 300]);
    expect(floating('color')).toBeNull();

    pointer(dockedHeader('color'), 'pointerdown', 300, 200);
    pointer(window, 'pointermove', 340, 200);
    expect(position('color')).toEqual(['300px', '186px']);
    pointer(window, 'pointermove', 500, 300);
    expect(position('color')).toEqual(['460px', '286px']);
    pointer(window, 'pointerup', 500, 300);
    expect(stored().color).toMatchObject({ x: 460, y: 286, width: 248 });
    pointer(window, 'pointermove', 700, 500);
    expect(position('color')).toEqual(['460px', '286px']);
  });

  it('clamps a floating drag to the viewport and ends it on cancel or a lost release', async () => {
    await mount();
    click(detachButton('swatches')!);
    const [left, top] = position('swatches').map((v) => parseFloat(v));

    pointer(floatingHeader('swatches'), 'pointerdown', left + 10, top + 10);
    pointer(window, 'pointermove', 5000, 5000);
    // 右端は枠の幅(248px)ごと画面内に残る。
    expect(position('swatches')).toEqual([`${window.innerWidth - 248 - 8}px`, `${window.innerHeight - 80}px`]);
    pointer(window, 'pointermove', -500, -500);
    pointer(window, 'pointercancel', -500, -500);
    expect(floating('swatches')).not.toBeNull();
    expect(floating('swatches')!.hasAttribute('data-dock-snap')).toBe(false);
    expect(position('swatches')).toEqual(['0px', '40px']);

    pointer(floatingHeader('swatches'), 'pointerdown', 10, 50);
    pointer(window, 'pointermove', 400, 300);
    pointer(window, 'pointermove', 900, 600, 0);
    pointer(window, 'pointermove', 600, 500);
    expect(stored().swatches).toMatchObject({ x: 390, y: 290 });
  });

  it('brings the pressed palette to the front', async () => {
    await mount();
    click(detachButton('color')!);
    click(detachButton('swatches')!);
    const z = (id: FloatingPaletteId) => Number(floating(id)!.style.zIndex);
    expect(z('swatches')).toBeGreaterThan(z('color'));
    pointer(floating('color')!.querySelector('.floating-palette-body')!, 'pointerdown', 0, 0);
    expect(z('color')).toBeGreaterThan(z('swatches'));
  });

  it('does not snap straight back while pulling a palette out of the edge dock', async () => {
    await mount();
    drag(dockedHeader('toolbar'), [10, 100], [40, 110]);
    expect(floating('toolbar')).not.toBeNull();
    expect(floating('toolbar')!.style.width).toBe('100px');
  });

  it.each([
    ['right-handed', false, 30, window.innerWidth - 20],
    ['left-handed', true, window.innerWidth - 30, 20],
  ])('snaps back at the home dock edge only (%s)', async (_name, leftHanded, toolsEdge, layersEdge) => {
    await mount();
    if (leftHanded) click($('.handed-toggle')!);

    for (const [id, home, away] of [['toolbar', toolsEdge, layersEdge], ['color', toolsEdge, layersEdge],
      ['layers', layersEdge, toolsEdge]] as const) {
      click(detachButton(id)!);
      await vi.waitFor(() => expect(floating(id)).not.toBeNull());

      drag(floatingHeader(id), [500, 300], [away, 300]);
      expect(floating(id), `${id} stays away from the other edge`).not.toBeNull();

      pointer(floatingHeader(id), 'pointerdown', 500, 300);
      pointer(window, 'pointermove', home, 300);
      expect(floating(id)!.getAttribute('data-dock-snap'), id).not.toBeNull();
      pointer(window, 'pointermove', 500, 300);
      expect(floating(id)!.hasAttribute('data-dock-snap')).toBe(false);
      pointer(window, 'pointermove', home, 300);
      pointer(window, 'pointerup', home, 300);
      expect(floating(id), id).toBeNull();
      expect(stored()[id]).toBeUndefined();
    }
  });

  it('keeps a palette floating when its title bar is only clicked', async () => {
    localStorage.setItem(FLOATING_STORAGE_KEY, JSON.stringify({ color: { x: 0, y: 100, width: 248, z: 1 } }));
    await mount();
    pointer(floatingHeader('color'), 'pointerdown', 10, 110);
    pointer(window, 'pointerup', 10, 110);
    expect(floating('color')).not.toBeNull();
    drag(floatingHeader('color'), [10, 110], [12, 111]);
    expect(position('color')).toEqual(['0px', '100px']);
  });

  it('redocks everything from the window menu', async () => {
    await mount();
    const redock = () => Array.from(host.querySelectorAll('.menu-list button'))
      .find((b) => b.textContent === 'パレットをすべてドックに戻す');
    expect(redock()).toBeUndefined();
    for (const id of FLOATING_PALETTE_IDS) click(detachButton(id)!);
    await vi.waitFor(() => expect(host.querySelectorAll('.floating-palette')).toHaveLength(6));
    click(redock()!);
    expect(host.querySelectorAll('.floating-palette')).toHaveLength(0);
    expect(stored()).toEqual({});
    for (const id of FLOATING_PALETTE_IDS) expect(detachButton(id)).not.toBeNull();
  });

  it('restores saved palettes and drops invalid entries', async () => {
    localStorage.setItem(FLOATING_STORAGE_KEY, '{"color":{"x":200,"y":120,"width":300,"z":3},"layers":{"x":1e999,"y":1,"width":200,"z":1},"nope":{}}');
    await mount();
    expect(position('color')).toEqual(['200px', '120px']);
    expect(floating('color')!.style.width).toBe('300px');
    expect(host.querySelectorAll('.floating-palette')).toHaveLength(1);
    expect($('.rightpanel > .layers-dock')).not.toBeNull();
  });

  it('starts docked when the stored value is not JSON', async () => {
    localStorage.setItem(FLOATING_STORAGE_KEY, '{oops');
    await mount();
    expect(host.querySelectorAll('.floating-palette')).toHaveLength(0);
  });
});

describe('menu keyboard shortcuts', () => {
  function press(key: string, init: KeyboardEventInit & { keyCode?: number } = {}, target: EventTarget = document.body) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    if (init.keyCode !== undefined) Object.defineProperty(event, 'keyCode', { value: init.keyCode });
    act(() => { target.dispatchEvent(event); });
    return event;
  }
  const layerCount = () => useStore.getState().doc.layers.length;

  it('undoes and redoes with Ctrl/Cmd', async () => {
    await mount();
    const before = layerCount();
    act(() => useStore.getState().addLayer());
    expect(press('z', { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(layerCount()).toBe(before);
    press('y', { ctrlKey: true });
    expect(layerCount()).toBe(before + 1);
    press('z', { metaKey: true });
    press('Z', { metaKey: true, shiftKey: true });
    expect(layerCount()).toBe(before + 1);
  });

  it('selects, deselects, zooms and opens a file', async () => {
    await mount();
    press('a', { ctrlKey: true });
    expect(useStore.getState().doc.selection).toBeTruthy();
    press('d', { ctrlKey: true });
    expect(useStore.getState().doc.selection).toBeNull();

    const zoom = () => useStore.getState().viewport.zoom;
    Object.defineProperties($('.stage')!, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
    act(() => useStore.setState({ viewport: { ...useStore.getState().viewport, zoom: 1 } }));
    press('=', { ctrlKey: true });
    expect(zoom()).toBeCloseTo(1.25);
    press('-', { ctrlKey: true });
    expect(zoom()).toBeCloseTo(1);
    press('+', { ctrlKey: true, shiftKey: true });
    press('0', { ctrlKey: true });
    expect(zoom()).toBe(1);

    const picker = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    expect(press('o', { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(picker).toHaveBeenCalledTimes(1);
  });

  it('swaps and resets colours with X and D', async () => {
    await mount();
    const colors = () => [useStore.getState().primary.r, useStore.getState().secondary.r];
    act(() => useStore.getState().setPrimary({ r: 200, g: 0, b: 0, a: 255 }));
    press('x');
    expect(colors()).toEqual([255, 200]);
    press('d');
    expect(colors()).toEqual([0, 255]);
  });

  it('leaves typing, IME composition and handled or Alt-modified keys alone', async () => {
    await mount();
    const before = layerCount();
    act(() => useStore.getState().addLayer());
    const primary = useStore.getState().primary;
    const field = (tag: string) => host.appendChild(document.createElement(tag));
    const editable = field('div');
    editable.setAttribute('contenteditable', 'true');
    for (const target of [field('input'), field('textarea'), field('select'), editable]) {
      expect(press('z', { ctrlKey: true }, target).defaultPrevented).toBe(false);
      press('x', {}, target);
    }
    press('z', { ctrlKey: true, isComposing: true });
    press('z', { ctrlKey: true, keyCode: 229 });
    press('z', { ctrlKey: true, altKey: true });
    press('x', { ctrlKey: true });
    const handled = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
    handled.preventDefault();
    act(() => { document.body.dispatchEvent(handled); });
    expect(layerCount()).toBe(before + 1);
    expect(useStore.getState().primary).toEqual(primary);
  });

  it('shows no shortcut badge for 新規', async () => {
    await mount();
    const badges = Array.from(host.querySelectorAll('.menu-kbd'), (kbd) => kbd.textContent);
    expect(badges).not.toContain('Ctrl+N');
    expect(badges).toEqual(['Ctrl+O', 'Ctrl+S', 'Ctrl+Z', 'Ctrl+Y', 'X',
      'Ctrl+X', 'Ctrl+C', 'Ctrl+Shift+C', 'Ctrl+V', 'Delete', 'D', 'Ctrl+J', 'Ctrl+Shift+J',
      'Ctrl+A', 'Ctrl+Shift+I', 'Ctrl+D', 'Ctrl+Shift+D', 'Shift+F6', 'Ctrl+Alt+R', 'Ctrl+H', 'Ctrl++', 'Ctrl+-', 'Ctrl+0']);
  });
});

describe('floating palette regressions', () => {
  const LEFT_IDS = ['brushes', 'color', 'swatches', 'brush-settings'] as const;
  const stage = () => $('.stage')!;
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  function resize(width: number) {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    act(() => { window.dispatchEvent(new Event('resize')); });
  }
  /** ドック中のヘッダから引き出し、ボタンを押したままの状態で返る。 */
  async function pullOutToolbar() {
    await mount();
    pointer(dockedHeader('toolbar'), 'pointerdown', 20, 100);
    pointer(window, 'pointermove', 300, 200);
    expect(floating('toolbar')).not.toBeNull();
    return position('toolbar');
  }

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: viewport.width });
    vi.unstubAllGlobals();
  });

  it.each([
    ['lostpointercapture on the frame', () => pointer(floating('toolbar')!, 'lostpointercapture', 300, 200, 0)],
    ['window blur', () => act(() => { window.dispatchEvent(new Event('blur')); })],
    ['a new press of the same pointer', () => pointer(stage(), 'pointerdown', 500, 300)],
  ])('ends a drag whose pointerup was missed: %s', async (_, interrupt) => {
    const before = await pullOutToolbar();
    interrupt();
    pointer(stage(), 'pointermove', 600, 400);
    expect(position('toolbar')).toEqual(before);
    pointer(stage(), 'pointerup', 600, 400);
    expect(position('toolbar')).toEqual(before);
    expect(`${stored().toolbar.x}px`).toBe(before[0]);
  });

  it('keeps dragging through capture hand-offs that are not from the frame', async () => {
    const before = await pullOutToolbar();
    pointer(document, 'lostpointercapture', 300, 200);
    pointer(floatingHeader('toolbar'), 'lostpointercapture', 300, 200);
    pointer(window, 'pointermove', 400, 300);
    expect(position('toolbar')).not.toEqual(before);
    pointer(window, 'pointerup', 400, 300);
  });

  it.each([
    ['before detaching', 25],
    ['while floating', 300],
  ])('removes every window listener when the app unmounts mid drag (%s)', async (_, x) => {
    await mount();
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    pointer(dockedHeader('toolbar'), 'pointerdown', 20, 100);
    pointer(window, 'pointermove', x, 100);
    const drag = added.mock.calls.filter(([type]) => /^(pointer|lostpointer|blur)/.test(type));
    expect(drag.map(([type]) => type)).toEqual(expect.arrayContaining(['pointermove', 'lostpointercapture', 'blur']));
    act(() => root.unmount());
    for (const [type, listener] of drag) {
      expect(removed.mock.calls.some((call) => call[0] === type && call[1] === listener), type).toBe(true);
    }
  });

  /** jsdom に無いポインタ捕捉を Element.prototype に差し込み、終わったら元へ戻す。 */
  async function withPointerCapture(capture: Partial<Pick<Element, 'setPointerCapture' | 'releasePointerCapture' | 'hasPointerCapture'>>, body: () => Promise<void>) {
    const names = Object.keys(capture) as (keyof typeof capture)[];
    const had = names.map((name) => [name, Object.getOwnPropertyDescriptor(Element.prototype, name)] as const);
    for (const name of names) Object.defineProperty(Element.prototype, name, { configurable: true, value: capture[name] });
    try {
      await body();
    } finally {
      for (const [name, descriptor] of had) {
        if (descriptor) Object.defineProperty(Element.prototype, name, descriptor);
        else delete (Element.prototype as unknown as Record<string, unknown>)[name];
      }
    }
  }

  it('releases the floating frame capture when the window loses focus mid drag', async () => {
    const captured = new Map<Element, Set<number>>();
    await withPointerCapture({
      setPointerCapture(this: Element, id: number) { captured.set(this, (captured.get(this) ?? new Set()).add(id)); },
      releasePointerCapture(this: Element, id: number) { captured.get(this)?.delete(id); },
      hasPointerCapture(this: Element, id: number) { return captured.get(this)?.has(id) ?? false; },
    }, async () => {
      await pullOutToolbar();
      const frame = floating('toolbar')!;
      expect(frame.hasPointerCapture(7)).toBe(true);
      act(() => { window.dispatchEvent(new Event('blur')); });
      expect(frame.hasPointerCapture(7)).toBe(false);
    });
  });

  it('applies a new gradient drag after a blur ends one whose capture failed', async () => {
    const original = useStore.getState().applyGradient;
    const apply = vi.fn();
    try {
      await withPointerCapture({
        setPointerCapture() { throw new Error('InvalidStateError'); },
      }, async () => {
        await mount();
        act(() => { useStore.setState({ applyGradient: apply }); useStore.getState().setTool('gradient'); });
        pointer(stage(), 'pointerdown', 100, 100);
        pointer(stage(), 'pointermove', 150, 100);
        act(() => { window.dispatchEvent(new Event('blur')); });
        pointer(stage(), 'pointerdown', 100, 100, 1, 8);
        pointer(stage(), 'pointerup', 200, 100, 0, 8);
      });
    } finally {
      useStore.setState({ applyGradient: original });
    }
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('keeps the whole title bar on screen at 320px and restores the desktop position when widened', async () => {
    localStorage.setItem(FLOATING_STORAGE_KEY, JSON.stringify({ layers: { x: 600, y: 100, width: 276, z: 1 } }));
    resize(320);
    await mount();
    await vi.waitFor(() => expect(floating('layers')).not.toBeNull());
    // CSS の max-width: calc(100vw - 16px) で縮んだ幅を含めて右端が画面内。
    const right = () => parseFloat(floating('layers')!.style.left) + Math.min(276, window.innerWidth - 16);
    expect(right()).toBeLessThanOrEqual(320);
    expect(stored().layers.x).toBe(600);
    resize(1024);
    expect(floating('layers')!.style.left).toBe('600px');
    resize(320);
    expect(right()).toBeLessThanOrEqual(320);
    expect(stored().layers.x).toBe(600);

    // 右端の吸着域より手前で離す。
    drag(floatingHeader('layers'), [40, 110], [250, 150]);
    expect(right()).toBeLessThanOrEqual(320);
    expect(stored().layers.x).toBeLessThanOrEqual(320 - 276);
  });

  it('drops the empty left column only when nothing is left to show in it', async () => {
    await mount();
    const panel = () => $('.leftpanel')!;
    const splitter = () => $('.ws-splitter[data-panel="left"]');
    const expectColumn = async (shown: boolean, note: string) => {
      expect(panel().hidden, note).toBe(!shown);
      await vi.waitFor(async () => {
        await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
        expect(splitter() !== null, note).toBe(shown);
      });
    };
    for (const id of LEFT_IDS.slice(0, 3)) click(detachButton(id)!);
    await expectColumn(true, 'one palette still docked');
    click(detachButton('brush-settings')!);
    await expectColumn(false, 'all four floating');
    for (const tool of ['pen', 'text', 'shape'] as const) {
      act(() => useStore.getState().setTool(tool));
      await expectColumn(true, tool);
    }
    act(() => useStore.getState().setTool('brush'));
    await expectColumn(false, 'brush');
    act(() => useStore.getState().addVectorLayer());
    await expectColumn(true, 'vector layer');
    act(() => useStore.getState().addLayer());
    await expectColumn(false, 'raster layer');
    click(dockButton('color')!);
    await expectColumn(true, 'redocked');
    expect(document.activeElement).toBe(detachButton('color'));
  });

  it('still opens the overlay drawer when all four left palettes float', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 1100px)', addEventListener() {}, removeEventListener() {},
    }));
    localStorage.setItem(FLOATING_STORAGE_KEY, JSON.stringify(Object.fromEntries(
      LEFT_IDS.map((id, i) => [id, { x: 300, y: 100 + i * 40, width: 248, z: i + 1 }]),
    )));
    // mount() は .leftpanel 内のタブを待つため、全て浮動のここでは使えない。
    act(() => root.render(createElement(App)));
    await vi.waitFor(async () => {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      expect(dockButton('brushes')).not.toBeNull();
      expect($('.tool-props-toggle')).not.toBeNull();
    }, { timeout: 4_000 });
    click($('.tool-props-toggle')!);
    expect($('.leftpanel')!.hidden).toBe(false);
    expect($('.leftpanel-close')).not.toBeNull();
  });
});

describe('floating palette resize', () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const handle = (id: FloatingPaletteId, axis: 'e' | 's' | 'se') => floating(id)!.querySelector<HTMLElement>(`.floating-resize-${axis}`)!;
  const size = (id: FloatingPaletteId) => [floating(id)!.style.width, floating(id)!.style.height];
  const setViewport = (width: number, height: number) => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  };
  const seed = (id: FloatingPaletteId, entry: Record<string, number> = {}) =>
    localStorage.setItem(FLOATING_STORAGE_KEY, JSON.stringify({ [id]: { x: 300, y: 100, width: 248, z: 1, ...entry } }));
  async function open(id: FloatingPaletteId, entry?: Record<string, number>) {
    seed(id, entry);
    await mount();
    await vi.waitFor(() => expect(floating(id)).not.toBeNull());
  }
  function key(target: Element, name: string, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
    act(() => { target.dispatchEvent(event); });
    return event;
  }
  /** jsdom はレイアウトしないので、枠の実寸を差し込む。 */
  const measure = (id: FloatingPaletteId, width: number, height: number) =>
    vi.spyOn(floating(id)!, 'getBoundingClientRect').mockReturnValue({ width, height } as DOMRect);

  beforeEach(() => setViewport(1400, 1000));
  afterEach(() => setViewport(viewport.width, viewport.height));

  it('adds an accessible corner separator and two mouse-only edges to every floating palette', async () => {
    await mount();
    for (const id of FLOATING_PALETTE_IDS) click(detachButton(id)!);
    await vi.waitFor(() => expect(host.querySelectorAll('.floating-palette')).toHaveLength(6));
    for (const id of FLOATING_PALETTE_IDS) {
      expect(floating(id)!.querySelectorAll('.floating-resize-handle'), id).toHaveLength(3);
      const corner = handle(id, 'se');
      expect([corner.getAttribute('role'), corner.getAttribute('tabindex'), corner.getAttribute('aria-label')])
        .toEqual(['separator', '0', `${TITLES[id]}のサイズを変更`]);
      expect(corner.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true');
      expect(handle(id, 'e').getAttribute('aria-hidden')).toBe('true');
      expect(handle(id, 's').getAttribute('aria-hidden')).toBe('true');
    }
    // ドック中には出さない。
    click(dockButton('color')!);
    expect(host.querySelectorAll('.floating-resize-handle')).toHaveLength(15);
  });

  it('resizes the width from the right edge without fixing the height', async () => {
    await open('color');
    pointer(handle('color', 'e'), 'pointerdown', 548, 200);
    pointer(window, 'pointermove', 600, 450);
    expect(size('color')).toEqual(['300px', '']);
    expect(floating('color')!.getAttribute('data-resizing')).toBe('e');
    // 保存は離した時だけ。
    expect(stored().color.width).toBe(248);
    pointer(window, 'pointerup', 600, 450);
    expect(floating('color')!.hasAttribute('data-resizing')).toBe(false);
    expect(stored().color).toStrictEqual({ x: 300, y: 100, width: 300, z: 2 });
    pointer(window, 'pointermove', 900, 450);
    expect(size('color')).toEqual(['300px', '']);
  });

  it('resizes the height from the bottom edge and the two together from the corner', async () => {
    await open('color');
    drag(handle('color', 's'), [400, 340], [700, 400]);
    // 実寸が取れない jsdom では 240 が起点。
    expect(size('color')).toEqual(['248px', '300px']);
    expect(stored().color).toMatchObject({ width: 248, height: 300 });
    expect(floating('color')!.hasAttribute('data-sized')).toBe(true);

    drag(handle('color', 'se'), [548, 400], [600, 450]);
    expect(size('color')).toEqual(['300px', '350px']);
    expect(stored().color).toMatchObject({ width: 300, height: 350 });

    // 右端は保存した高さを保つ。
    drag(handle('color', 'e'), [600, 300], [620, 300]);
    expect(stored().color).toMatchObject({ width: 320, height: 350 });
  });

  it('keeps the height when the palette is moved afterwards', async () => {
    await open('color', { height: 400 });
    drag(floatingHeader('color'), [310, 110], [410, 160]);
    expect(stored().color).toMatchObject({ x: 400, y: 150, height: 400 });
  });

  it.each([
    ['toolbar', '64px'],
    ['color', '160px'],
  ] as const)('clamps %s to its minimum and the shared maximum', async (id, min) => {
    await open(id);
    drag(handle(id, 'se'), [548, 400], [-2000, -2000]);
    expect(size(id)).toEqual([min, '120px']);
    drag(handle(id, 'se'), [548, 400], [9000, 9000]);
    // y = 100 なので下端は 1000 - 100 - 8。
    expect(size(id)).toEqual(['560px', '892px']);
  });

  it('cannot be resized past the right or bottom of the viewport', async () => {
    await open('color', { x: 1100, y: 600 });
    drag(handle('color', 'se'), [1348, 800], [3000, 3000]);
    expect(size('color')).toEqual(['292px', '392px']);
    expect(stored().color).toMatchObject({ x: 1100, y: 600, width: 1400 - 1100 - 8, height: 1000 - 600 - 8 });
  });

  it('shows a saved height no taller than the viewport allows, without overwriting it', async () => {
    await open('layers', { height: 800 });
    expect(floating('layers')!.style.height).toBe('800px');
    setViewport(1400, 500);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(floating('layers')!.style.height).toBe(floating('layers')!.style.maxHeight);
    expect(parseFloat(floating('layers')!.style.height)).toBe(500 - 100 - 8);
    expect(stored().layers.height).toBe(800);
  });

  it('leaves the size alone for a press, a jitter or a drag that returns to the start', async () => {
    await open('color');
    for (const axis of ['e', 's', 'se'] as const) {
      drag(handle('color', axis), [548, 400], [550, 401]);
      expect(size('color'), axis).toEqual(['248px', '']);
    }
    drag(handle('color', 'se'), [548, 400], [600, 460], [548, 400]);
    expect(size('color')).toEqual(['248px', '']);
    expect(floating('color')!.hasAttribute('data-sized')).toBe(false);
    expect(stored().color).toStrictEqual({ x: 300, y: 100, width: 248, z: 1 });
  });

  it('ignores a non-primary button', async () => {
    await open('color');
    const event = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 2, buttons: 2 });
    Object.defineProperty(event, 'pointerId', { value: 7 });
    act(() => { handle('color', 'se').dispatchEvent(event); });
    pointer(window, 'pointermove', 900, 900);
    expect(floating('color')!.hasAttribute('data-resizing')).toBe(false);
    expect(size('color')).toEqual(['248px', '']);
  });

  it.each(['e', 's', 'se'] as const)('resets to the default width and auto height by double-clicking the %s handle', async (axis) => {
    await open('layers', { width: 500, height: 600 });
    act(() => { handle('layers', axis).dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(size('layers')).toEqual(['276px', '']);
    expect(stored().layers).not.toHaveProperty('height');
    expect(floating('layers')!.hasAttribute('data-sized')).toBe(false);
  });

  it('resizes and resets with the keyboard on the corner handle', async () => {
    await open('color');
    measure('color', 248, 333);
    const corner = () => handle('color', 'se');
    const current = () => [stored().color.width, stored().color.height];

    expect(key(corner(), 'ArrowRight').defaultPrevented).toBe(true);
    expect(current()).toEqual([264, undefined]);
    key(corner(), 'ArrowDown');
    // 自動の高さは表示中の実寸から。
    expect(current()).toEqual([264, 349]);
    key(corner(), 'ArrowLeft', { shiftKey: true });
    expect(current()).toEqual([216, 349]);
    key(corner(), 'ArrowUp', { shiftKey: true });
    expect(current()).toEqual([216, 301]);
    key(corner(), 'ArrowRight', { shiftKey: true });
    key(corner(), 'ArrowUp');
    expect(current()).toEqual([264, 285]);
    expect(corner().getAttribute('aria-valuenow')).toBe('264');
    expect(corner().getAttribute('aria-valuetext')).toBe('幅 264、高さ 285');

    key(corner(), 'Home');
    expect(current()).toEqual([248, undefined]);
    expect(size('color')).toEqual(['248px', '']);
    expect(corner().getAttribute('aria-valuetext')).toBe('幅 248、高さ 自動');

    for (const [name, init] of [['a', {}], ['Enter', {}], ['ArrowRight', { ctrlKey: true }]] as const) {
      expect(key(corner(), name, init).defaultPrevented, name).toBe(false);
    }
    expect(current()).toEqual([248, undefined]);
  });

  it('stops at the limits with the keyboard', async () => {
    await open('color', { width: 160, height: 120 });
    key(handle('color', 'se'), 'ArrowLeft');
    key(handle('color', 'se'), 'ArrowUp');
    expect(stored().color).toMatchObject({ width: 160, height: 120 });
  });

  it('starts a drag from the measured size', async () => {
    await open('color');
    measure('color', 248, 500);
    drag(handle('color', 's'), [400, 600], [400, 550]);
    expect(stored().color).toMatchObject({ width: 248, height: 450 });
  });

  it.each([
    ['window blur', () => act(() => { window.dispatchEvent(new Event('blur')); })],
    ['lostpointercapture on the handle', () => pointer(handle('color', 'se'), 'lostpointercapture', 600, 450, 0)],
    ['a move without any button', () => pointer(window, 'pointermove', 900, 900, 0)],
    ['pointercancel', () => pointer(window, 'pointercancel', 600, 450, 0)],
    ['a new press of the same pointer', () => pointer($('.stage')!, 'pointerdown', 700, 700)],
  ])('ends a resize, removes its listeners and releases capture on %s', async (_, interrupt) => {
    const captured = new Set<Element>();
    const proto = Element.prototype as unknown as Record<string, unknown>;
    proto.setPointerCapture = function (this: Element) { captured.add(this); };
    proto.releasePointerCapture = function (this: Element) { captured.delete(this); };
    try {
      await open('color');
      const added = vi.spyOn(window, 'addEventListener');
      const removed = vi.spyOn(window, 'removeEventListener');
      const corner = handle('color', 'se');
      pointer(corner, 'pointerdown', 548, 400);
      expect([...captured]).toEqual([corner]);
      pointer(window, 'pointermove', 600, 450);
      const listeners = added.mock.calls.filter(([type]) => /^(pointer|lostpointer|blur)/.test(type));
      expect(listeners).toHaveLength(6);

      interrupt();
      expect(captured.size).toBe(0);
      expect(floating('color')!.hasAttribute('data-resizing')).toBe(false);
      for (const [type, listener] of listeners) {
        expect(removed.mock.calls.some((call) => call[0] === type && call[1] === listener), type).toBe(true);
      }
      expect(stored().color).toMatchObject({ width: 300, height: 290 });
      pointer(window, 'pointermove', 800, 800);
      expect(size('color')).toEqual(['300px', '290px']);
    } finally {
      delete proto.setPointerCapture;
      delete proto.releasePointerCapture;
    }
  });

  it('removes its listeners when the app unmounts mid resize', async () => {
    await open('color');
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    pointer(handle('color', 'se'), 'pointerdown', 548, 400);
    const listeners = added.mock.calls.filter(([type]) => /^(pointer|lostpointer|blur)/.test(type));
    expect(listeners).toHaveLength(6);
    act(() => root.unmount());
    for (const [type, listener] of listeners) {
      expect(removed.mock.calls.some((call) => call[0] === type && call[1] === listener), type).toBe(true);
    }
  });

  it('aborts without resizing when the frame is removed and capture loss reaches the document', async () => {
    await open('color');
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    const resize = vi.spyOn(Storage.prototype, 'setItem');
    pointer(handle('color', 'se'), 'pointerdown', 548, 400);
    pointer(window, 'pointermove', 600, 450);
    const listeners = added.mock.calls.filter(([type]) => /^(pointer|lostpointer|blur)/.test(type));
    const frame = floating('color')!;
    const layer = frame.parentElement!;
    const before = stored();
    resize.mockClear();
    frame.remove();
    // 捕捉していた要素が消えると、ブラウザは document へ通知する(target はハンドルではない)。
    pointer(document, 'lostpointercapture', 600, 450, 0);
    for (const [type, listener] of listeners) {
      expect(removed.mock.calls.some((call) => call[0] === type && call[1] === listener), type).toBe(true);
    }
    pointer(window, 'pointermove', 800, 800);
    pointer(window, 'pointerup', 800, 800);
    expect(stored()).toEqual(before);
    expect(resize).not.toHaveBeenCalled();
    // React が後で外せるよう戻す。
    layer.appendChild(frame);
  });
});

describe('sanitizeDockOrder', () => {
  it('returns the default for anything that is not a dock order', () => {
    for (const raw of [null, undefined, 3, 'x', [], {}, { left: 'brushes', right: 5 }]) {
      expect(sanitizeDockOrder(raw), JSON.stringify(raw)).toEqual(DEFAULT_DOCK_ORDER);
    }
  });

  it('drops unknown ids, deduplicates across sides and restores missing ids to their default side', () => {
    expect(sanitizeDockOrder({
      left: ['layers', 'toolbar', 'nope', 7, null, 'color', 'color'],
      right: ['color', 'layers', 'swatches'],
    })).toEqual({ left: ['layers', 'color', 'brushes', 'brush-settings'], right: ['swatches'] });
    expect(sanitizeDockOrder({ left: ['color'], right: [] }))
      .toEqual({ left: ['color', 'brushes', 'swatches', 'brush-settings'], right: ['layers'] });
  });
});

describe('dock insertion', () => {
  const zero = { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } as DOMRect;
  const box = (left: number, top: number, width: number, height: number) =>
    ({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;
  /**
   * jsdom はレイアウトしないので列とパネルの矩形を差し込む。左の列は x 0..248、右は 700..976。
   * 列内のパネルは、今の DOM 順に y 40 から 100px ずつ積む。
   */
  function layout() {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const column = this.closest<HTMLElement>('.leftpanel, .rightpanel');
      if (!column || column.hidden) return zero;
      const [left, width] = column.classList.contains('leftpanel') ? [0, 248] : [700, 276];
      if (this === column) return box(left, 40, width, 700);
      const index = Array.from(column.querySelectorAll('[data-dock-id]')).indexOf(this);
      return index < 0 ? zero : box(left, 40 + index * 100, width, 100);
    });
  }
  /** index 番目のパネルの上半分 / 下半分の中ほど。 */
  const at = (side: 'left' | 'right', index: number, half: 'top' | 'bottom'): [number, number] =>
    [side === 'left' ? 100 : 800, 40 + index * 100 + (half === 'top' ? 25 : 75)];
  const docked = (side: 'left' | 'right') =>
    Array.from(host.querySelectorAll<HTMLElement>(`.${side}panel > section[data-dock-id]`), (el) => el.dataset.dockId);
  const section = (id: string) => $(`section[data-dock-id="${id}"]`)!;
  const storedOrder = () => JSON.parse(localStorage.getItem(DOCK_ORDER_STORAGE_KEY)!) as unknown;
  const marks = () => Array.from(host.querySelectorAll('[data-drop-indicator], [data-drop-dock]'), (el) => [
    (el as HTMLElement).dataset.dockId ?? el.className,
    el.getAttribute('data-drop-indicator') ?? 'dock',
  ]);
  const float = (...ids: FloatingPaletteId[]) => localStorage.setItem(FLOATING_STORAGE_KEY,
    JSON.stringify(Object.fromEntries(ids.map((id, i) => [id, { x: 300, y: 100 + i * 40, width: 248, z: i + 1 }]))));
  /** 浮動パレットのタイトルバーを掴んで to で離す。 */
  const dropFloating = (id: FloatingPaletteId, to: [number, number]) => drag(floatingHeader(id), [400, 300], to);

  it('renders the default order with dock markers on every docked panel', async () => {
    await mount();
    expect(docked('left')).toEqual(['brushes', 'color', 'swatches', 'brush-settings']);
    expect(docked('right')).toEqual(['layers']);
    for (const el of host.querySelectorAll<HTMLElement>('section[data-dock-id]')) {
      expect(el.dataset.dockSide).toBe(el.closest('.leftpanel') ? 'left' : 'right');
    }
    expect(storedOrder()).toEqual(DEFAULT_DOCK_ORDER);
  });

  it('inserts a floating palette before the panel whose top half it is dropped on', async () => {
    float('swatches');
    await mount();
    expect(floating('swatches')!.querySelector('[data-dock-id]')).toBeNull();
    layout();
    dropFloating('swatches', at('left', 0, 'top'));
    expect(floating('swatches')).toBeNull();
    expect(docked('left')).toEqual(['swatches', 'brushes', 'color', 'brush-settings']);
    expect(storedOrder()).toEqual({ left: ['swatches', 'brushes', 'color', 'brush-settings'], right: ['layers'] });
    expect(stored()).toEqual({});
  });

  it('inserts a floating palette after the panel whose bottom half it is dropped on', async () => {
    await mount();
    // mount() は左列のブラシタブを待つので、seed せず画面から切り離す。
    click(detachButton('brushes')!);
    layout();
    dropFloating('brushes', at('left', 0, 'bottom'));
    expect(docked('left')).toEqual(['color', 'brushes', 'swatches', 'brush-settings']);
  });

  it('moves palettes between the two columns and keeps the order across a reload', async () => {
    await mount();
    layout();
    drag(dockedHeader('color'), [100, 150], at('right', 0, 'top'));
    expect(docked('right')).toEqual(['color', 'layers']);
    expect(docked('left')).toEqual(['brushes', 'swatches', 'brush-settings']);
    expect($('.rightpanel > .inspector-scroll')!.nextElementSibling).toBe(section('color'));
    expect(section('color').dataset.dockSide).toBe('right');
    expect($('.rightpanel > section[data-dock-id="color"] input[aria-label="描画色ピッカー"]')).not.toBeNull();

    drag(dockedHeader('layers'), [800, 150], at('left', 0, 'bottom'));
    expect(docked('left')).toEqual(['brushes', 'layers', 'swatches', 'brush-settings']);
    expect(docked('right')).toEqual(['color']);
    await vi.waitFor(async () => {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      expect($('.leftpanel > .layers-dock[aria-label="レイヤー"] .layer-props')).not.toBeNull();
    });

    act(() => root.unmount());
    root = createRoot(host);
    await mount();
    expect(docked('left')).toEqual(['brushes', 'layers', 'swatches', 'brush-settings']);
    expect(docked('right')).toEqual(['color']);
  });

  it('reorders a docked palette directly onto another in the same column', async () => {
    await mount();
    layout();
    // 切り離し後の左列は [color, swatches, brush-settings]。
    drag(dockedHeader('brushes'), [100, 60], at('left', 1, 'bottom'));
    expect(floating('brushes')).toBeNull();
    expect(docked('left')).toEqual(['color', 'swatches', 'brushes', 'brush-settings']);
    // 端の吸着域内でも、一度も外へ出ていなくても、挿入先が優先する。
    drag(dockedHeader('brush-settings'), [20, 360], [20, 60]);
    expect(docked('left')).toEqual(['brush-settings', 'color', 'swatches', 'brushes']);
  });

  it('returns a moved palette to its new column by the button and by that edge', async () => {
    localStorage.setItem(DOCK_ORDER_STORAGE_KEY, JSON.stringify({ left: ['brushes'], right: ['color', 'layers'] }));
    await mount();
    click(detachButton('color')!);
    click(dockButton('color')!);
    expect(docked('right')).toEqual(['color', 'layers']);

    click(detachButton('color')!);
    drag(floatingHeader('color'), [500, 300], [20, 300]);
    expect(floating('color')).not.toBeNull();
    drag(floatingHeader('color'), [500, 300], [window.innerWidth - 20, 300]);
    expect(floating('color')).toBeNull();
    expect(docked('right')).toEqual(['color', 'layers']);
  });

  it('keeps the left column open when the layers move into it, and collapses it once it has nothing', async () => {
    localStorage.setItem(DOCK_ORDER_STORAGE_KEY, JSON.stringify({ left: ['layers'], right: DEFAULT_DOCK_ORDER.left }));
    float('brushes');
    act(() => root.render(createElement(App)));
    await vi.waitFor(async () => {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      expect($('.leftpanel > .layers-dock .layer-props')).not.toBeNull();
    }, { timeout: 10_000 });
    expect($('.leftpanel')!.hidden).toBe(false);
    click(detachButton('layers')!);
    expect($('.leftpanel')!.hidden).toBe(true);
  });

  it('docks into the empty opposite edge column even if the pointer jumps there in one move', async () => {
    localStorage.setItem(DOCK_ORDER_STORAGE_KEY, JSON.stringify({ left: [], right: ['layers', 'brushes', 'swatches', 'brush-settings', 'color'] }));
    // 左の列が空だと mount() の待ち条件(左のタブ)を満たさないので、右の列の描画だけ待つ。
    act(() => root.render(createElement(App)));
    await vi.waitFor(async () => {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      expect(docked('right')).toHaveLength(5);
    }, { timeout: 10_000 });
    layout();
    // 出発側(右)の端は一度外へ出るまで吸着させないが、反対側の端は最初の 1 回の移動でも受ける。
    drag(dockedHeader('color'), [800, 490], [20, 300]);
    expect(floating('color')).toBeNull();
    expect(docked('left')).toEqual(['color']);
    expect(docked('right')).toEqual(['layers', 'brushes', 'swatches', 'brush-settings']);
  });

  it('accepts a drop into a column without any docked panel', async () => {
    float('layers');
    await mount();
    await vi.waitFor(() => expect(floating('layers')).not.toBeNull());
    layout();
    pointer(floatingHeader('layers'), 'pointerdown', 400, 300);
    pointer(window, 'pointermove', 800, 500);
    expect(marks()).toEqual([['rightpanel', 'dock']]);
    pointer(window, 'pointerup', 800, 500);
    expect(marks()).toEqual([]);
    expect(floating('layers')).toBeNull();
    expect(docked('right')).toEqual(['layers']);
  });

  it('shows one indicator at a time and clears it when leaving the columns', async () => {
    float('swatches');
    await mount();
    layout();
    pointer(floatingHeader('swatches'), 'pointerdown', 400, 300);
    pointer(window, 'pointermove', ...at('left', 0, 'top'));
    expect(marks()).toEqual([['brushes', 'before']]);
    expect(floating('swatches')!.hasAttribute('data-docking')).toBe(true);
    pointer(window, 'pointermove', ...at('left', 1, 'bottom'));
    expect(marks()).toEqual([['color', 'after']]);
    // 最後のパネルより下の余白は、そのパネルの後ろ。
    pointer(window, 'pointermove', 100, 700);
    expect(marks()).toEqual([['brush-settings', 'after']]);
    pointer(window, 'pointermove', 500, 300);
    expect(marks()).toEqual([]);
    expect(floating('swatches')!.hasAttribute('data-docking')).toBe(false);
    pointer(window, 'pointerup', 500, 300);
    expect(floating('swatches')).not.toBeNull();
    expect(storedOrder()).toEqual(DEFAULT_DOCK_ORDER);
  });

  it.each([
    ['pointercancel', () => pointer(window, 'pointercancel', 100, 65)],
    ['window blur', () => act(() => { window.dispatchEvent(new Event('blur')); })],
    ['a move without any button', () => pointer(window, 'pointermove', 100, 65, 0)],
  ])('clears the indicator without docking on %s', async (_, interrupt) => {
    float('swatches');
    await mount();
    layout();
    pointer(floatingHeader('swatches'), 'pointerdown', 400, 300);
    pointer(window, 'pointermove', ...at('left', 0, 'top'));
    expect(marks()).toHaveLength(1);
    interrupt();
    expect(marks()).toEqual([]);
    expect(floating('swatches')!.hasAttribute('data-docking')).toBe(false);
    expect(storedOrder()).toEqual(DEFAULT_DOCK_ORDER);
  });

  it('clears the indicator when the app unmounts mid drag', async () => {
    float('swatches');
    await mount();
    layout();
    pointer(floatingHeader('swatches'), 'pointerdown', 400, 300);
    pointer(window, 'pointermove', ...at('left', 0, 'top'));
    const target = section('brushes');
    expect(target.getAttribute('data-drop-indicator')).toBe('before');
    act(() => root.unmount());
    expect(target.hasAttribute('data-drop-indicator')).toBe(false);
  });

  it('ignores a hidden column and never offers a dock slot to the toolbar', async () => {
    float('swatches');
    await mount();
    layout();
    click($('.inspector-toggle')!);
    dropFloating('swatches', at('right', 0, 'top'));
    expect(floating('swatches')).not.toBeNull();

    click(detachButton('toolbar')!);
    pointer(floatingHeader('toolbar'), 'pointerdown', 400, 300);
    pointer(window, 'pointermove', ...at('left', 0, 'top'));
    expect(marks()).toEqual([]);
    pointer(window, 'pointerup', ...at('left', 0, 'top'));
    expect(floating('toolbar')).not.toBeNull();
    expect(storedOrder()).toEqual(DEFAULT_DOCK_ORDER);
  });

  it.each(['{oops', '{"left":["color","color"],"right":["color",null]}'])('starts with every palette from a corrupt order: %s', async (raw) => {
    localStorage.setItem(DOCK_ORDER_STORAGE_KEY, raw);
    await mount();
    expect([...docked('left'), ...docked('right')].sort()).toEqual(['brush-settings', 'brushes', 'color', 'layers', 'swatches']);
  });
});

describe('floating palette review blockers', () => {
  const LEFT_IDS = ['brushes', 'color', 'swatches', 'brush-settings'] as const;
  const zero = { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } as DOMRect;
  const box = (left: number, top: number, width: number, height: number) =>
    ({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;
  /**
   * 列は x 0..248 と 700..976、列内のパネルは y 40 から 100px ずつ。hidden と collapsed の列は矩形なし。
   * rail を渡すと .body と、その左端のツールレール(幅 52px)にも矩形を与える。
   */
  function layout({ collapsed, rail = false }: { collapsed?: 'left' | 'right'; rail?: boolean } = {}) {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (rail && this.matches('.body')) return box(0, 40, 1024, 700);
      if (rail && this.matches('.body > .toolbar')) return box(0, 40, 52, 700);
      const column = this.closest<HTMLElement>('.leftpanel, .rightpanel');
      if (!column || column.hidden || (collapsed && column.classList.contains(`${collapsed}panel`))) return zero;
      const [left, width] = column.classList.contains('leftpanel') ? [rail ? 52 : 0, 248] : [700, 276];
      if (this === column) return box(left, 40, width, 700);
      const index = Array.from(column.querySelectorAll('[data-dock-id]')).indexOf(this);
      return index < 0 ? zero : box(left, 40 + index * 100, width, 100);
    });
  }
  const docked = (side: 'left' | 'right') =>
    Array.from(host.querySelectorAll<HTMLElement>(`.${side}panel > section[data-dock-id]`), (el) => el.dataset.dockId);
  const marks = () => host.querySelectorAll('[data-drop-indicator], [data-drop-dock]').length;
  const float = (...ids: FloatingPaletteId[]) => localStorage.setItem(FLOATING_STORAGE_KEY,
    JSON.stringify(Object.fromEntries(ids.map((id, i) => [id, { x: 300, y: 100 + i * 40, width: 248, z: i + 1 }]))));
  /** 左の 4 枚をヘッダのドラッグで右の列へ移し、左の列を畳ませる。 */
  function emptyLeftColumn() {
    for (const id of LEFT_IDS) drag(dockedHeader(id), [100, 150], [800, 700]);
    expect(docked('left')).toEqual([]);
    expect($('.leftpanel')!.hidden).toBe(true);
  }

  it('decides the drop by the release point, not the last pointermove', async () => {
    float('swatches');
    await mount();
    layout();
    // 列の上を通ってから、列の外で離す。
    pointer(floatingHeader('swatches'), 'pointerdown', 400, 300);
    pointer(window, 'pointermove', 100, 65);
    expect(marks()).toBe(1);
    pointer(window, 'pointerup', 500, 300);
    expect(marks()).toBe(0);
    expect(floating('swatches')).not.toBeNull();
    expect(stored().swatches).toMatchObject({ x: 400, y: 100 });
    expect(position('swatches')).toEqual(['400px', '100px']);
    expect(docked('left')).toEqual(['brushes', 'color', 'brush-settings']);

    // 端の吸着域を通ってから外で離しても戻らない。
    pointer(floatingHeader('swatches'), 'pointerdown', 500, 300);
    pointer(window, 'pointermove', 20, 300);
    pointer(window, 'pointerup', 500, 300);
    expect(floating('swatches')).not.toBeNull();

    // 逆に、外を通って列の上で離せば入る。
    pointer(floatingHeader('swatches'), 'pointerdown', 500, 300);
    pointer(window, 'pointermove', 500, 310);
    pointer(window, 'pointerup', 100, 65);
    expect(floating('swatches')).toBeNull();
    expect(docked('left')).toEqual(['swatches', 'brushes', 'color', 'brush-settings']);
  });

  it.each([
    ['right-handed', false, 20],
    ['left-handed', true, window.innerWidth - 20],
  ])('docks back into the emptied left column from its edge (%s)', async (_, leftHanded, edge) => {
    await mount();
    if (leftHanded) click($('.handed-toggle')!);
    layout();
    emptyLeftColumn();

    pointer(dockedHeader('color'), 'pointerdown', 800, 150);
    pointer(window, 'pointermove', 500, 300);
    pointer(window, 'pointermove', edge, 300);
    expect(floating('color')!.hasAttribute('data-dock-snap')).toBe(true);
    pointer(window, 'pointermove', 500, 300);
    expect(floating('color')!.hasAttribute('data-dock-snap')).toBe(false);
    pointer(window, 'pointerup', edge, 300);
    expect(floating('color')).toBeNull();
    expect($('.leftpanel')!.hidden).toBe(false);
    expect(docked('left')).toEqual(['color']);
    expect((JSON.parse(localStorage.getItem(DOCK_ORDER_STORAGE_KEY)!) as { left: string[] }).left).toEqual(['color']);

    // 最後の 1 枚を端の近くで引き出しても、すぐには戻らない。
    drag(dockedHeader('color'), [edge, 65], [edge, 120]);
    expect(floating('color')).not.toBeNull();
  });

  it('accepts the area beside the docked toolbar, but not a column the user has closed', async () => {
    await mount();
    layout({ rail: true });
    for (const id of LEFT_IDS) drag(dockedHeader(id), [100, 150], [800, 700]);

    click($('.tool-props-toggle')!);
    drag(dockedHeader('color'), [800, 150], [500, 300], [80, 300]);
    expect(floating('color')).not.toBeNull();

    click($('.tool-props-toggle')!);
    drag(floatingHeader('color'), [500, 300], [130, 300]);
    expect(floating('color'), 'beyond the toolbar zone').not.toBeNull();
    drag(floatingHeader('color'), [500, 300], [80, 300]);
    expect(floating('color')).toBeNull();
    expect(docked('left')).toEqual(['color']);
  });

  it('keeps the dock order when a palette returns to its own emptied column', async () => {
    await mount();
    for (const id of LEFT_IDS) click(detachButton(id)!);
    layout();
    drag(floatingHeader('brushes'), [500, 300], [20, 300]);
    for (const id of LEFT_IDS.slice(1)) click(dockButton(id)!);
    expect(docked('left')).toEqual([...LEFT_IDS]);
  });

  it('docks into an emptied right column from its edge', async () => {
    await mount();
    layout();
    drag(dockedHeader('layers'), [800, 150], [100, 700]);
    expect(docked('right')).toEqual([]);
    vi.mocked(Element.prototype.getBoundingClientRect).mockRestore();
    layout({ collapsed: 'right' });
    // CSS で消された列(EX ドックが引き継いだ状態)へは入れない。
    $('.rightpanel')!.style.display = 'none';
    drag(dockedHeader('layers'), [100, 500], [500, 300], [window.innerWidth - 20, 300]);
    expect(floating('layers')).not.toBeNull();
    $('.rightpanel')!.style.display = '';
    drag(floatingHeader('layers'), [500, 300], [window.innerWidth - 20, 300]);
    expect(floating('layers')).toBeNull();
    expect(docked('right')).toEqual(['layers']);
  });

  it.each(['redock all', 'frame removed from the DOM'])('never leaks or resurrects a palette lost mid drag (%s)', async (how) => {
    const proto = Element.prototype as unknown as Record<string, unknown>;
    proto.setPointerCapture = () => {};
    proto.releasePointerCapture = () => {};
    try {
      float('color');
      await mount();
      layout();
      const added = vi.spyOn(window, 'addEventListener');
      const removed = vi.spyOn(window, 'removeEventListener');
      pointer(floatingHeader('color'), 'pointerdown', 400, 300);
      pointer(window, 'pointermove', 100, 65);
      expect(marks()).toBe(1);
      const listeners = added.mock.calls.filter(([type]) => /^(pointer|lostpointer|blur)/.test(type));
      const frame = floating('color')!;
      const layer = frame.parentElement!;
      const before = stored();
      if (how === 'redock all') {
        click(Array.from(host.querySelectorAll('.menu-list button')).find((b) => b.textContent === 'パレットをすべてドックに戻す')!);
      } else frame.remove();
      // 捕捉していた要素が消えると、ブラウザは document へ通知する。
      pointer(document, 'lostpointercapture', 100, 65, 0);
      expect(marks()).toBe(0);
      for (const [type, listener] of listeners) {
        expect(removed.mock.calls.some((call) => call[0] === type && call[1] === listener), type).toBe(true);
      }
      pointer(window, 'pointercancel', 100, 65, 0);
      if (how === 'redock all') {
        expect(floating('color')).toBeNull();
        expect(stored()).toEqual({});
      } else {
        expect(stored()).toEqual(before);
        layer.appendChild(frame);
      }
    } finally {
      delete proto.setPointerCapture;
      delete proto.releasePointerCapture;
    }
  });

  it.each([
    ['move', (id: FloatingPaletteId) => floatingHeader(id)],
    ['resize', (id: FloatingPaletteId) => floating(id)!.querySelector<HTMLElement>('.floating-resize-se')!],
  ])('aborts an active %s as soon as its palette unmounts', async (_, handle) => {
    float('color');
    await mount();
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    pointer(handle('color'), 'pointerdown', 400, 300);
    pointer(window, 'pointermove', 450, 350);
    const listeners = added.mock.calls.filter(([type]) => /^(pointer|lostpointer|blur)/.test(type));
    click(dockButton('color')!);
    for (const [type, listener] of listeners) {
      expect(removed.mock.calls.some((call) => call[0] === type && call[1] === listener), type).toBe(true);
    }
    pointer(window, 'pointerup', 500, 400);
    expect(floating('color')).toBeNull();
    expect(stored()).toEqual({});
  });
});
