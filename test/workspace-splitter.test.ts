// 左右パネルの幅調整(スプリッター)。App を実際にマウントして検証する。
import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../src/App';
import { useStore } from '../src/state/store';
import { CanvasTextPopover } from '../src/ui/CanvasTextPopover';
import { PANEL_STORAGE_KEY, fitPanelWidths, loadPanelWidths, maxPanelWidth, type PanelId } from '../src/ui/panel-widths';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const flush = () => act(() => new Promise<void>((done) => setTimeout(done, 0)));
const until = (check: () => void) => vi.waitFor(async () => { await flush(); check(); }, { timeout: 10_000 });

const shell = () => $('.studio-shell')!;
const splitter = (panel: PanelId) => $(`.ws-splitter[data-panel="${panel}"]`)!;
const now = (panel: PanelId) => Number(splitter(panel).getAttribute('aria-valuenow'));
const cssWidth = (name: string) => shell().style.getPropertyValue(`--${name}-w`);
const stored = () => JSON.parse(localStorage.getItem(PANEL_STORAGE_KEY) ?? 'null') as Record<string, number> | null;
const handedToggle = () => $<HTMLButtonElement>('.menubar .handed-toggle')!;
const toggleHanded = () => act(() => handedToggle().click());
const HANDED_KEY = 'hitpaint.handed.v1';

function setViewport(width: number) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
}
function resizeTo(width: number) {
  act(() => {
    setViewport(width);
    window.dispatchEvent(new Event('resize'));
  });
}

/** jsdom には PointerEvent が無いので MouseEvent に pointerId を足す。 */
function pointer(
  el: Element,
  type: string,
  clientX: number,
  { button = 0, pointerId = 1, buttons = type === 'pointerdown' || type === 'pointermove' ? 1 : 0 } = {},
) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button, buttons });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  act(() => { el.dispatchEvent(event); });
  return event;
}
function drag(panel: PanelId, dx: number) {
  const el = splitter(panel);
  pointer(el, 'pointerdown', 500);
  pointer(el, 'pointermove', 500 + dx);
  pointer(el, 'pointerup', 500 + dx);
}
function press(panel: PanelId, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  act(() => { splitter(panel).dispatchEvent(event); });
  return event;
}

async function mount(width = 1440) {
  setViewport(width);
  root = createRoot(host);
  act(() => root.render(createElement(App)));
  await until(() => {
    expect($('button[data-tool]')).not.toBeNull();
    expect($('.ws-splitter[data-panel="toolbar"]:not([hidden])')).not.toBeNull();
    expect($('.ws-splitter[data-panel="right"]:not([hidden])')).not.toBeNull();
    expect($('.menubar .handed-toggle')).not.toBeNull();
  });
}
async function openDock() {
  act(() => { $<HTMLButtonElement>('[aria-label="EX Studio パレット切替"]')!.click(); });
  await until(() => {
    expect($('.ex-dock')).not.toBeNull();
    expect($('.ws-splitter[data-panel="ex"]:not([hidden])')).not.toBeNull();
  });
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => {
    const max = Number(/^\(max-width: (\d+)px\)$/.exec(query)?.[1]);
    return {
      get matches() { return window.innerWidth <= max; },
      addEventListener: (_: string, listener: EventListener) => window.addEventListener('resize', listener),
      removeEventListener: (_: string, listener: EventListener) => window.removeEventListener('resize', listener),
    };
  });
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) => (target[key] ??= vi.fn()),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  localStorage.clear();
  useStore.getState().newDocument(400, 200, 'splitter');
  useStore.getState().setTool('brush');
  host = document.body.appendChild(document.createElement('div'));
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('panel-widths', () => {
  it('falls back to the default for broken, non-numeric and out-of-range values', () => {
    for (const raw of ['{oops', 'null', '42', '"text"', 'NaN', '{"toolbar":1e999,"right":-1e999}',
      '{"toolbar":"120","right":null,"ex":[]}', '{"toolbar":51,"right":521,"ex":219}']) {
      localStorage.setItem(PANEL_STORAGE_KEY, raw);
      expect(loadPanelWidths(), raw).toEqual({});
    }
    localStorage.setItem(PANEL_STORAGE_KEY, '{"toolbar":200,"right":9999,"ex":220,"other":1}');
    expect(loadPanelWidths()).toEqual({ toolbar: 200, ex: 220 });
  });

  it('ignores a storage that throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    expect(loadPanelWidths()).toEqual({});
  });

  it('caps the maximum so the stage keeps 240px and never goes below the minimum', () => {
    expect(maxPanelWidth('right', 1440, 52)).toBe(520);
    expect(maxPanelWidth('right', 800, 52)).toBe(508);
    expect(maxPanelWidth('right', 400, 52)).toBe(200);
  });

  it('shrinks only resized visible panels when the viewport is too narrow', () => {
    const preferred = { toolbar: 200, right: 520, ex: 480 };
    const widths = fitPanelWidths(preferred, 1101, ['toolbar', 'right', 'ex']);
    expect(1101 - widths.toolbar - widths.right - widths.ex).toBe(240);
    expect(widths).toEqual({ toolbar: 200, left: 248, right: 441, ex: 220 });
    expect(fitPanelWidths({ right: 520 }, 800, ['toolbar', 'ex', 'right'])).toEqual({ toolbar: 52, left: 248, right: 240, ex: 268 });
    expect(fitPanelWidths(preferred, 1600, ['toolbar', 'right', 'ex'])).toEqual({ ...preferred, left: 248 });
  });
});

describe('workspace splitters', () => {
  it('toggles and restores handedness, defaulting to the right-handed layout', async () => {
    localStorage.setItem(HANDED_KEY, 'invalid');
    await mount();
    expect(shell().hasAttribute('data-handed')).toBe(false);
    expect(handedToggle().getAttribute('aria-pressed')).toBe('false');
    expect(handedToggle().getAttribute('aria-label')).toBe('左利きレイアウト切替');
    expect(handedToggle().title).toBe('左利きレイアウト（左右反転）');
    expect(handedToggle().nextElementSibling).toBe($('.tool-props-toggle'));

    toggleHanded();
    expect(shell().getAttribute('data-handed')).toBe('left');
    expect(handedToggle().getAttribute('aria-pressed')).toBe('true');
    expect(localStorage.getItem(HANDED_KEY)).toBe('left');

    act(() => root.unmount());
    await mount();
    expect(shell().getAttribute('data-handed')).toBe('left');
    expect(handedToggle().getAttribute('aria-pressed')).toBe('true');
    toggleHanded();
    expect(shell().hasAttribute('data-handed')).toBe(false);
    expect(handedToggle().getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem(HANDED_KEY)).toBe('right');
  });

  it('reverses drag and arrow directions for the toolbar, tools and inspector in left-handed mode', async () => {
    await mount();
    toggleHanded();
    for (const [panel, growBy, growKey] of [
      ['toolbar', -24, 'ArrowLeft'],
      ['left', -24, 'ArrowLeft'],
      ['right', 24, 'ArrowRight'],
    ] as const) {
      const start = now(panel);
      drag(panel, growBy);
      expect(now(panel), panel).toBe(start + 24);
      drag(panel, -growBy);
      expect(now(panel), panel).toBe(start);
      press(panel, growKey);
      expect(now(panel), panel).toBe(start + 12);
    }
  });

  it('sits between the panels as an accessible separator without overriding default widths', async () => {
    await mount();
    expect(splitter('toolbar').previousElementSibling).toBe($('.toolbar'));
    expect(splitter('right').nextElementSibling).toBe($('.rightpanel'));
    for (const [panel, min, max, value] of [['toolbar', 52, 200, 52], ['right', 200, 520, 276]] as const) {
      const el = splitter(panel);
      expect(el.getAttribute('role')).toBe('separator');
      expect(el.getAttribute('aria-orientation')).toBe('vertical');
      expect(el.getAttribute('aria-label')).toBeTruthy();
      expect(el.tabIndex).toBe(0);
      expect(el.getAttribute('aria-valuemin')).toBe(String(min));
      expect(el.getAttribute('aria-valuemax')).toBe(String(max));
      expect(el.getAttribute('aria-valuenow')).toBe(String(value));
      expect(shell().hasAttribute(`data-${panel}-resized`)).toBe(false);
      expect(cssWidth(panel)).toBe('');
    }
    expect(stored()).toBeNull();
  });

  it('widens and narrows the toolbar by dragging, clamped to 52-200px', async () => {
    await mount();
    drag('toolbar', 30);
    expect(cssWidth('toolbar')).toBe('82px');
    expect(shell().hasAttribute('data-toolbar-resized')).toBe(true);
    expect(shell().hasAttribute('data-toolbar-wide')).toBe(false);
    drag('toolbar', 500);
    expect(now('toolbar')).toBe(200);
    expect(shell().hasAttribute('data-toolbar-wide')).toBe(true);
    expect(stored()).toEqual({ toolbar: 200 });
    expect(shell().style.getPropertyValue('--toolbar-cols')).toBe('4');
    drag('toolbar', -112);
    expect(now('toolbar')).toBe(88);
    expect(shell().hasAttribute('data-toolbar-wide')).toBe(true);
    expect(shell().style.getPropertyValue('--toolbar-cols')).toBe('2');
    drag('toolbar', -500);
    expect(now('toolbar')).toBe(52);
    expect(shell().hasAttribute('data-toolbar-wide')).toBe(false);
  });

  it('widens the inspector when dragged to the left, clamped to 200-520px', async () => {
    await mount();
    drag('right', -100);
    expect(cssWidth('right')).toBe('376px');
    drag('right', 50);
    expect(now('right')).toBe(326);
    drag('right', -900);
    expect(now('right')).toBe(520);
    drag('right', 900);
    expect(now('right')).toBe(200);
    expect(stored()).toEqual({ right: 200 });
  });

  it('does not record a width for a click without movement', async () => {
    await mount();
    drag('right', 0);
    expect(shell().hasAttribute('data-right-resized')).toBe(false);
    expect(stored()).toEqual({});
  });

  it('resets to the default width on double click', async () => {
    await mount();
    drag('toolbar', 100);
    drag('right', -100);
    act(() => { splitter('toolbar').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(now('toolbar')).toBe(52);
    expect(shell().hasAttribute('data-toolbar-resized')).toBe(false);
    expect(shell().hasAttribute('data-toolbar-wide')).toBe(false);
    expect(cssWidth('toolbar')).toBe('');
    expect(stored()).toEqual({ right: 376 });
  });

  it('steps with arrows (12px, 32px with Shift) and jumps with Home / End', async () => {
    await mount();
    expect(press('toolbar', 'ArrowRight').defaultPrevented).toBe(true);
    expect(now('toolbar')).toBe(64);
    press('toolbar', 'ArrowRight', { shiftKey: true });
    expect(now('toolbar')).toBe(96);
    press('toolbar', 'ArrowLeft');
    expect(now('toolbar')).toBe(84);
    press('toolbar', 'End');
    expect(now('toolbar')).toBe(200);
    press('toolbar', 'Home');
    expect(now('toolbar')).toBe(52);
    // 右側のパネルは区切り線の向きに合わせて左矢印で広がる。
    press('right', 'ArrowLeft');
    expect(now('right')).toBe(288);
    press('right', 'ArrowRight', { shiftKey: true });
    expect(now('right')).toBe(256);
    press('right', 'End');
    expect(now('right')).toBe(520);
    press('right', 'Home');
    expect(now('right')).toBe(200);
    expect(stored()).toEqual({ toolbar: 52, right: 200 });
    expect(press('right', 'ArrowLeft', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press('right', 'a').defaultPrevented).toBe(false);
    expect(now('right')).toBe(200);
  });

  it.each(['pointerup', 'pointercancel', 'lostpointercapture'])('ends the drag on %s', async (type) => {
    await mount();
    const el = splitter('right');
    const down = pointer(el, 'pointerdown', 500);
    expect(down.defaultPrevented).toBe(true);
    expect(el.hasAttribute('data-dragging')).toBe(true);
    pointer(el, 'pointermove', 480);
    pointer(el, 'pointermove', 100, { pointerId: 2 });
    expect(now('right')).toBe(296);
    pointer(el, type, 480);
    expect(el.hasAttribute('data-dragging')).toBe(false);
    pointer(el, 'pointermove', 300);
    expect(now('right')).toBe(296);
    expect(stored()).toEqual({ right: 296 });
  });

  describe('without pointer capture', () => {
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'setPointerCapture');
    beforeEach(() => {
      Object.defineProperty(Element.prototype, 'setPointerCapture', {
        configurable: true,
        value: () => { throw new Error('InvalidStateError'); },
      });
    });
    afterEach(() => {
      if (original) Object.defineProperty(Element.prototype, 'setPointerCapture', original);
      else delete (Element.prototype as Partial<Element>).setPointerCapture;
    });

    it.each(['pointerup', 'pointercancel'])('ends the drag on a %s outside the splitter', async (type) => {
      await mount();
      const el = splitter('right');
      pointer(el, 'pointerdown', 500);
      pointer(document.body, 'pointermove', 460);
      expect(now('right')).toBe(316);
      pointer(document.body, type, 460);
      expect(el.hasAttribute('data-dragging')).toBe(false);
      expect(stored()).toEqual({ right: 316 });
      // ボタンを押したまま戻ってきても、終わったドラッグは再開しない。
      pointer(el, 'pointermove', 300);
      expect(now('right')).toBe(316);
    });

    it('ends the drag on a move with no buttons pressed', async () => {
      await mount();
      const el = splitter('right');
      pointer(el, 'pointerdown', 500);
      pointer(el, 'pointermove', 480);
      pointer(el, 'pointermove', 300, { buttons: 0 });
      expect(el.hasAttribute('data-dragging')).toBe(false);
      pointer(el, 'pointermove', 300);
      expect(now('right')).toBe(296);
      expect(stored()).toEqual({ right: 296 });
    });

    it('removes the window listeners and saves when unmounted mid-drag', async () => {
      await mount();
      const remove = vi.spyOn(window, 'removeEventListener');
      pointer(splitter('right'), 'pointerdown', 500);
      pointer(document.body, 'pointermove', 480);
      act(() => root.unmount());
      for (const type of ['pointermove', 'pointerup', 'pointercancel']) {
        expect(remove).toHaveBeenCalledWith(type, expect.any(Function), true);
      }
      expect(stored()).toEqual({ right: 296 });
    });
  });

  it('ignores non-primary buttons', async () => {
    await mount();
    const el = splitter('right');
    pointer(el, 'pointerdown', 500, { button: 2 });
    pointer(el, 'pointermove', 400, { button: 2 });
    expect(now('right')).toBe(276);
    expect(el.hasAttribute('data-dragging')).toBe(false);
  });

  it('restores saved widths and survives broken storage', async () => {
    localStorage.setItem(PANEL_STORAGE_KEY, '{"toolbar":120,"right":400}');
    await mount();
    await until(() => expect(now('right')).toBe(400));
    expect(now('toolbar')).toBe(120);
    expect(shell().hasAttribute('data-toolbar-wide')).toBe(true);
    act(() => root.unmount());

    localStorage.setItem(PANEL_STORAGE_KEY, '{broken');
    await mount();
    expect(now('toolbar')).toBe(52);
    expect(now('right')).toBe(276);
    expect(shell().hasAttribute('data-right-resized')).toBe(false);
  });

  it('keeps working when saving fails', async () => {
    await mount();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    drag('right', -40);
    expect(now('right')).toBe(316);
  });

  it('clamps to the viewport without overwriting the saved preference', async () => {
    await mount();
    drag('right', -900);
    resizeTo(780);
    await until(() => expect(now('right')).toBe(488));
    expect(splitter('right').getAttribute('aria-valuemax')).toBe('488');
    pointer(splitter('right'), 'pointerdown', 500);
    pointer(splitter('right'), 'pointerup', 500);
    expect(stored()).toEqual({ right: 520 });
    resizeTo(1440);
    await until(() => expect(now('right')).toBe(520));
  });

  it('resizes the EX dock and hands the right column to it between 761px and 1100px', async () => {
    await mount();
    await openDock();
    expect(splitter('ex').nextElementSibling).toBe($('.ex-dock'));
    drag('ex', -100);
    expect(cssWidth('ex')).toBe('368px');
    expect(shell().hasAttribute('data-ex-resized')).toBe(true);
    press('ex', 'End');
    expect(now('ex')).toBe(480);
    expect(stored()).toEqual({ ex: 480 });

    resizeTo(1024);
    expect(splitter('right').hidden).toBe(true);
    // 隠れたインスペクタの幅は上限の計算に含めない。
    expect(splitter('ex').getAttribute('aria-valuemax')).toBe('480');
    resizeTo(1440);
    expect(splitter('right').hidden).toBe(false);
  });

  it('hides the inspector splitter while the inspector is collapsed', async () => {
    await mount();
    const toggle = $<HTMLButtonElement>('.menubar button[aria-label="インスペクタ切替"]')!;
    act(() => { toggle.click(); });
    await until(() => expect(splitter('right').hidden).toBe(true));
    act(() => { toggle.click(); });
    await until(() => expect(splitter('right').hidden).toBe(false));
  });

  it('does not commit an open text input when a splitter is dragged', async () => {
    await mount();
    act(() => { useStore.getState().setTool('text'); });
    act(() => { $('main.stage')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await until(() => expect($('.canvas-text-popover')).not.toBeNull());
    const layers = useStore.getState().doc.layers.length;
    drag('right', -40);
    await flush();
    expect($('.canvas-text-popover')).not.toBeNull();
    expect(useStore.getState().doc.layers.length).toBe(layers);
    expect(now('right')).toBe(316);
  });
});

describe('left tool properties', () => {
  const panel = () => $('aside#tool-props-panel.leftpanel')!;
  const toggle = () => $<HTMLButtonElement>('.menubar .tool-props-toggle')!;

  it('toggles the panel and splitter without remounting the lazy color and brush controls', async () => {
    await mount();
    await until(() => {
      expect(panel().querySelector('input[aria-label="描画色ピッカー"]')).not.toBeNull();
      expect(panel().querySelector('input[aria-label="SUT ブラシ読込"]')).not.toBeNull();
      expect(splitter('left').hidden).toBe(false);
    });
    const picker = panel().querySelector('input[aria-label="描画色ピッカー"]');
    expect(toggle().getAttribute('aria-label')).toBe('ツール設定切替');
    expect(toggle().getAttribute('aria-controls')).toBe(panel().id);
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(toggle().nextElementSibling).toBe($('.inspector-toggle'));
    expect(splitter('toolbar').nextElementSibling).toBe(panel());
    expect(panel().nextElementSibling).toBe(splitter('left'));
    expect(splitter('left').nextElementSibling).toBe($('.stage'));
    act(() => { toggle().click(); });
    await until(() => expect(splitter('left').hidden).toBe(true));
    expect(panel().hidden).toBe(true);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    act(() => { toggle().click(); });
    await until(() => expect(splitter('left').hidden).toBe(false));
    expect(panel().hidden).toBe(false);
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(panel().querySelector('input[aria-label="描画色ピッカー"]')).toBe(picker);
  });

  it('resizes to 200–420px by dragging, steps with arrows and resets to 248px', async () => {
    await mount();
    expect(now('left')).toBe(248);
    drag('left', 40);
    expect(now('left')).toBe(288);
    expect(cssWidth('left')).toBe('288px');
    press('left', 'ArrowRight');
    expect(now('left')).toBe(300);
    press('left', 'ArrowLeft', { shiftKey: true });
    expect(now('left')).toBe(268);
    drag('left', 700);
    expect(now('left')).toBe(420);
    drag('left', -700);
    expect(now('left')).toBe(200);
    act(() => { splitter('left').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(now('left')).toBe(248);
    expect(cssWidth('left')).toBe('');
    expect(stored()).toEqual({});
  });

  it('restores the saved width on remount and gives the stage at least 240px', async () => {
    await mount();
    drag('left', 300);
    drag('right', -300);
    expect(stored()).toEqual({ left: 420, right: 520 });
    act(() => root.unmount());
    await mount(1101);
    const stageWidth = 1101 - now('toolbar') - now('left') - now('right');
    expect(stageWidth).toBe(240);
    expect(stored()).toEqual({ left: 420, right: 520 });
    resizeTo(1440);
    expect(now('left')).toBe(420);
    expect(cssWidth('left')).toBe('420px');
  });

  it('automatically hides through 1100px and through 1360px with EX open', async () => {
    await mount();
    drag('left', 80);
    const checkVisibility = async (width: number, hidden: boolean) => {
      resizeTo(width);
      expect(panel().hidden).toBe(hidden);
      expect(panel().hasAttribute('data-left-overlay')).toBe(hidden);
      await until(() => expect(splitter('left').hidden).toBe(hidden));
    };
    await checkVisibility(1100, true);
    await checkVisibility(1101, false);
    expect(now('left')).toBe(328);
    await checkVisibility(1360, false);
    await openDock();
    await checkVisibility(1360, true);
    await checkVisibility(1101, true);
    press('right', 'End');
    expect(1101 - now('toolbar') - now('right') - now('ex')).toBe(500);
    await checkVisibility(1361, false);
    expect(now('left')).toBe(328);
  });

  it.each([[1024, false], [1280, true]] as const)('opens and closes tool settings at %ipx (EX open: %s)', async (width, docked) => {
    await mount(width);
    if (docked) await openDock();
    act(() => {
      useStore.getState().setTool('pen');
      useStore.getState().addPenPoint(10, 10);
      useStore.getState().addPenPoint(20, 20);
    });
    const stylesheet = document.head.appendChild(document.createElement('style'));
    stylesheet.textContent = ['app', 'responsive', 'splitter']
      .map((name) => readFileSync(`src/styles/${name}.css`, 'utf8')).join('\n');
    const clickToggle = () => act(() => { toggle().click(); });
    try {
      expect(getComputedStyle(toggle()).display).not.toBe('none');
      expect(toggle().disabled).toBe(false);
      expect(toggle().getAttribute('aria-expanded')).toBe('false');
      expect(getComputedStyle(panel()).display).toBe('none');
      clickToggle();
      await until(() => {
        expect(panel().querySelector('.pen-actions button:not(:disabled)')?.textContent).toContain('線で確定');
        expect(panel().querySelector('input[aria-label="描画色ピッカー"]')).not.toBeNull();
        expect(splitter('left').hidden).toBe(true);
      });
      expect(getComputedStyle(panel()).display).toBe('flex');
      expect(getComputedStyle(panel()).position).toBe('fixed');
      expect(getComputedStyle(toggle()).display).not.toBe('none');
      expect(toggle().getAttribute('aria-expanded')).toBe('true');
      clickToggle();
      expect(getComputedStyle(panel()).display).toBe('none');
      expect(toggle().getAttribute('aria-expanded')).toBe('false');

      clickToggle();
      const close = $<HTMLButtonElement>('.leftpanel-close')!;
      expect(document.activeElement).toBe(close);
      act(() => { close.click(); });
      expect(document.activeElement).toBe(toggle());
      expect(panel().hidden).toBe(true);

      clickToggle();
      resizeTo(1440);
      expect(panel().hidden).toBe(false);
      resizeTo(width);
      expect(panel().hidden).toBe(true);
    } finally {
      stylesheet.remove();
    }
  });
});

describe('gradient drag on the stage', () => {
  const original = useStore.getState().applyGradient;
  let apply: ReturnType<typeof vi.fn>;
  const stage = () => $('main.stage')!;
  async function start() {
    await mount();
    apply = vi.fn();
    act(() => { useStore.setState({ applyGradient: apply }); useStore.getState().setTool('gradient'); });
    pointer(stage(), 'pointerdown', 100);
    pointer(stage(), 'pointermove', 150);
  }
  afterEach(() => { useStore.setState({ applyGradient: original }); });

  it('applies the gradient when released on the stage', async () => {
    await start();
    pointer(stage(), 'pointerup', 200);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('discards the drag when the same pointer presses a splitter after releasing outside the window', async () => {
    await start();
    pointer(splitter('right'), 'pointerdown', 500);
    pointer(splitter('right'), 'pointerup', 500);
    pointer(stage(), 'pointerup', 200);
    expect(apply).not.toHaveBeenCalled();
  });

  it('discards the drag when released over a splitter', async () => {
    await start();
    pointer(splitter('right'), 'pointerup', 500);
    pointer(stage(), 'pointerup', 200);
    expect(apply).not.toHaveBeenCalled();
  });

  it('discards the drag on a move with no buttons pressed', async () => {
    await start();
    pointer(document.body, 'pointermove', 300, { buttons: 0 });
    pointer(stage(), 'pointerup', 200);
    expect(apply).not.toHaveBeenCalled();
  });

  it('discards the drag when released over a splitter while the pointer is captured by the stage', async () => {
    await start();
    const had = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => splitter('right') });
    try {
      pointer(stage(), 'pointerup', 200);
    } finally {
      if (had) Object.defineProperty(document, 'elementFromPoint', had);
      else delete (document as unknown as Record<string, unknown>).elementFromPoint;
    }
    expect(apply).not.toHaveBeenCalled();
  });

  it('discards a leftover drag when the pointer returns to the stage with no buttons after a failed capture', async () => {
    const had = Object.getOwnPropertyDescriptor(Element.prototype, 'setPointerCapture');
    Object.defineProperty(Element.prototype, 'setPointerCapture', {
      configurable: true,
      value: () => { throw new Error('InvalidStateError'); },
    });
    try {
      await start();
      pointer(stage(), 'pointermove', 300, { buttons: 0 });
      // 別のポインタの新しい操作が、残留ドラッグに邪魔されず適用される。
      pointer(stage(), 'pointerdown', 100, { pointerId: 2 });
      pointer(stage(), 'pointerup', 200, { pointerId: 2 });
      expect(apply).toHaveBeenCalledTimes(1);
    } finally {
      if (had) Object.defineProperty(Element.prototype, 'setPointerCapture', had);
      else delete (Element.prototype as unknown as Record<string, unknown>).setPointerCapture;
    }
  });

  it('does not paint a different layer when the active layer changed mid-drag', async () => {
    await start();
    const before = useStore.getState().doc.activeLayerId;
    act(() => { useStore.getState().addLayer(); });
    expect(useStore.getState().doc.activeLayerId).not.toBe(before);
    pointer(stage(), 'pointerup', 200);
    expect(apply).not.toHaveBeenCalled();
  });
});

describe('CanvasTextPopover stage clamping', () => {
  const size = { width: 800, height: 600 };
  const form = () => $<HTMLFormElement>('form.canvas-text-popover')!;
  const position = () => [form().style.left, form().style.top, form().style.maxWidth];

  beforeEach(() => {
    Object.assign(size, { width: 800, height: 600 });
    // jsdom はレイアウトしないので、ステージ(host)と入力欄の寸法を差し込む。
    Object.defineProperties(host, {
      clientWidth: { configurable: true, get: () => size.width },
      clientHeight: { configurable: true, get: () => size.height },
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(240);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(50);
  });
  afterEach(() => vi.unstubAllGlobals());

  function render() {
    root = createRoot(host);
    act(() => root.render(createElement(CanvasTextPopover, { left: 500, top: 400, onCommit: vi.fn(), onCancel: vi.fn() })));
    expect(position()).toEqual(['500px', '400px', '792px']);
  }

  it('re-clamps when the stage is observed to shrink and restores when it grows', () => {
    let notify = () => {};
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { notify = callback; }
      observe = observe;
      disconnect = disconnect;
    });
    render();
    expect(observe).toHaveBeenCalledWith(host);
    Object.assign(size, { width: 400, height: 300 });
    act(() => notify());
    expect(position()).toEqual(['160px', '250px', '392px']);
    Object.assign(size, { width: 800, height: 600 });
    act(() => notify());
    expect(position()).toEqual(['500px', '400px', '792px']);
    act(() => root.unmount());
    expect(disconnect).toHaveBeenCalled();
  });

  it('falls back to window resize without ResizeObserver', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    render();
    Object.assign(size, { width: 400, height: 300 });
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(position()).toEqual(['160px', '250px', '392px']);
  });
});
