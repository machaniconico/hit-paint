import { readFileSync } from 'node:fs';
import { act, createElement, lazy, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../src/App';
import { LazyPart } from '../src/ui/LazyPart';
import { useStore } from '../src/state/store';
import { createGroupLayer, createRasterLayer } from '../src/core/document';
import { screenToDoc } from '../src/ui/screen-to-doc';
import { StatusBar } from '../src/ui/StatusBar';
import { Toolbar, TOOL_GROUPS } from '../src/ui/Toolbar';
import { ShortcutService, TEMP_TOOL_HOLD_MS } from '../src/ui/input/shortcut-service';
import type { ToolId } from '../src/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BLACK = { r: 0, g: 0, b: 0, a: 255 };
const WHITE = { r: 255, g: 255, b: 255, a: 255 };

let host: HTMLDivElement;
let root: Root;

const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector)!;
const byLabel = <T extends Element = HTMLButtonElement>(label: string) => $<T>(`[aria-label="${label}"]`);
/** 現在値を含むラベル(「表示倍率 125%、…」)は前方一致で引く。 */
const byPrefix = (prefix: string) => $<HTMLButtonElement>(`[aria-label^="${prefix}"]`);
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });

beforeEach(() => {
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) => (target[key] ??= vi.fn()),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const store = useStore.getState();
  store.newDocument(400, 200, 'chrome');
  store.setTool('brush');
  store.setMaskEditMode(false);
  store.resetViewport();
  store.setPrimary({ ...BLACK });
  store.setSecondary({ ...WHITE });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe('StatusBar', () => {
  let stage: HTMLDivElement;
  let renders: number;

  beforeEach(() => {
    stage = document.body.appendChild(document.createElement('div'));
    stage.className = 'stage';
    Object.defineProperties(stage, { clientWidth: { value: 200 }, clientHeight: { value: 100 } });
    renders = 0;
    act(() => root.render(
      createElement(Profiler, { id: 'status', onRender: () => { renders += 1; } }, createElement(StatusBar)),
    ));
  });

  afterEach(() => stage.remove());

  const move = (target: EventTarget, clientX: number, clientY: number) =>
    act(() => { target.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX, clientY })); });

  it('shows tool, active layer, document size, mask warning and selection badge', () => {
    expect($('.status-tool').textContent).toBe('ブラシ');
    const { doc } = useStore.getState();
    expect($('.status-layer').textContent).toBe(doc.layers.find((l) => l.id === doc.activeLayerId)!.name);
    expect($('.status-center').textContent).toContain('400×200 px');
    expect(host.querySelector('.status-pill')).toBeNull();

    act(() => {
      useStore.getState().setTool('eraser');
      useStore.getState().setMaskEditMode(true);
      useStore.getState().selectAllArea();
    });
    expect($('.status-tool').textContent).toBe('消しゴム');
    expect($('.status-pill.warn').textContent).toBe('MASK編集中');
    expect(host.textContent).toContain('選択範囲あり');
  });

  it('writes cursor coordinates without re-rendering and clears them outside the stage', () => {
    act(() => useStore.getState().setViewport({ panX: 10, panY: 20, zoom: 2 }));
    const before = renders;
    move(stage, 50, 60);
    expect($('.status-coords').textContent).toBe('X: 20  Y: 20');
    move(document.body, 50, 60);
    expect($('.status-coords').textContent).toBe('X: ---  Y: ---');
    expect(renders).toBe(before);
  });

  it.each([0, -1, Infinity, NaN])('never shows NaN/Infinity coordinates when zoom is %s', (zoom) => {
    act(() => useStore.getState().setViewport({ zoom }));
    move(stage, 50, 60);
    const text = $('.status-coords').textContent!;
    expect(text).not.toMatch(/NaN|Infinity/);
  });

  it('shows 100% and 0° when zoom and rotation are NaN', () => {
    act(() => useStore.getState().setViewport({ zoom: NaN, rotation: NaN }));
    for (const el of [$('.status-zoom'), $('.status-rotation')]) {
      expect(el.textContent).not.toMatch(/NaN|Infinity/);
      expect(el.getAttribute('aria-label')).not.toMatch(/NaN|Infinity/);
    }
    expect($('.status-zoom').textContent).toBe('100%');
    expect($('.status-rotation').textContent).toBe('0°');
  });

  it('does not re-render while a stroke is being extended', () => {
    act(() => useStore.getState().beginStroke({ x: 8, y: 8, pressure: 1, t: 0 }));
    const before = renders;
    act(() => useStore.getState().extendStroke({ x: 30, y: 8, pressure: 1, t: 10 }));
    act(() => useStore.getState().extendStroke({ x: 60, y: 8, pressure: 1, t: 20 }));
    expect(renders).toBe(before);
    act(() => useStore.getState().endStroke());
  });

  it('zooms and resets rotation around the stage centre', () => {
    act(() => useStore.getState().setViewport({ panX: 7, panY: -3, rotation: Math.PI / 2 }));
    const centre = () => screenToDoc(100, 50, useStore.getState().viewport);
    const original = centre();
    const expectSameCentre = () => {
      expect(centre().x).toBeCloseTo(original.x);
      expect(centre().y).toBeCloseTo(original.y);
    };
    expect(byPrefix('回転 ').textContent).toBe('90°');

    click(byLabel('拡大'));
    expect(useStore.getState().viewport.zoom).toBeCloseTo(1.25);
    expect(byPrefix('表示倍率 ').textContent).toBe('125%');
    expectSameCentre();

    click(byPrefix('回転 '));
    expect(useStore.getState().viewport.rotation).toBe(0);
    expectSameCentre();

    click(byLabel('縮小'));
    click(byPrefix('表示倍率 '));
    expect(useStore.getState().viewport.zoom).toBe(1);
    expectSameCentre();
  });

  it('clamps zoom to the canvas wheel range', () => {
    act(() => useStore.getState().setViewport({ zoom: 32 }));
    click(byLabel('拡大'));
    expect(useStore.getState().viewport.zoom).toBe(32);
    act(() => useStore.getState().setViewport({ zoom: 0.05 }));
    click(byLabel('縮小'));
    expect(useStore.getState().viewport.zoom).toBe(0.05);
  });

  const controls = [
    ['縮小', () => byLabel('縮小')],
    ['100%', () => byPrefix('表示倍率 ')],
    ['拡大', () => byLabel('拡大')],
    ['回転リセット', () => byPrefix('回転 ')],
  ] as const;

  it.each([
    { zoom: 0 }, { zoom: -2 }, { zoom: NaN }, { zoom: Infinity }, { zoom: -Infinity },
    { panX: NaN }, { panY: Infinity }, { rotation: NaN }, { rotation: Infinity },
    { zoom: NaN, panX: NaN, panY: NaN, rotation: NaN },
  ])('keeps the view finite from a broken viewport %o', (broken) => {
    for (const [name, button] of controls) {
      act(() => {
        useStore.getState().resetViewport();
        useStore.getState().setViewport(broken);
      });
      click(button());
      const { zoom, rotation, panX, panY } = useStore.getState().viewport;
      expect([zoom, rotation, panX, panY].every(Number.isFinite), name).toBe(true);
      expect(zoom, name).toBeGreaterThan(0);
    }
  });

  it('returns the pan to the origin when the current zoom is unusable', () => {
    for (const zoom of [0, -1, NaN, Infinity]) {
      for (const [name, button] of controls) {
        act(() => useStore.getState().setViewport({ zoom, rotation: 0, panX: 40, panY: 30 }));
        click(button());
        expect(useStore.getState().viewport, `${name} ${zoom}`).toMatchObject({ zoom: 1, panX: 0, panY: 0 });
      }
    }
  });
});

describe('tool shortcuts', () => {
  let tool: ToolId;
  let clock: number;
  let service: ShortcutService;

  beforeEach(() => {
    tool = 'pan';
    clock = 0;
    service = new ShortcutService(() => tool, (next) => { tool = next; }, undefined, () => clock);
  });

  const press = (key: string, shiftKey: boolean, holdMs = 50) => {
    service.handleKeyDown({ key, shiftKey });
    clock += holdMs;
    service.handleKeyUp({ key, shiftKey });
  };

  it('keeps a shift+İ (U+0130) override across serialize -> deserialize and still fires it', () => {
    service.deserializeShortcuts('{"shift+İ":"eraser"}');
    service.deserializeShortcuts(service.serializeShortcuts());
    expect(service.shortcuts).toEqual({ 'shift+İ': 'eraser' });
    expect(service.handleKeyDown({ key: 'İ', shiftKey: true })).toBe(true);
    expect(tool).toBe('eraser');
  });

  it('selects the tool advertised by every Toolbar key label', () => {
    for (const { id, key } of TOOL_GROUPS.flat()) {
      if (!key) continue;
      const shift = key.startsWith('Shift+');
      const letter = key.slice(-1);
      tool = id === 'pan' ? 'brush' : 'pan';
      press(shift ? letter : letter.toLowerCase(), shift);
      expect(tool, key).toBe(id);
    }
  });

  it('decides by shiftKey, not by letter case, and falls back for unshifted-only keys', () => {
    press('G', false); // CapsLock
    expect(tool).toBe('fill');
    press('B', true);
    expect(tool).toBe('brush');
  });

  it('restores the previous tool after holding, even if Shift is released first', () => {
    service.handleKeyDown({ key: 'M', shiftKey: true });
    expect(tool).toBe('select-ellipse');
    clock += TEMP_TOOL_HOLD_MS;
    service.handleKeyUp({ key: 'm', shiftKey: false });
    expect(tool).toBe('pan');
  });

  it('keeps Shift bindings through a JSON roundtrip', () => {
    service.deserializeShortcuts(service.serializeShortcuts());
    press('G', true);
    expect(tool).toBe('gradient');
    press('M', true);
    expect(tool).toBe('select-ellipse');
  });
});

describe('narrow window layout', () => {
  // jsdom はレイアウトしないので、宣言された幅から .stage の残り幅を計算する。
  const css = readFileSync('src/styles/app.css', 'utf8');
  const declared = (selector: string) =>
    new RegExp(`^\\${selector} \\{[^}]*?\\bwidth: ([^;]+);`, 'm').exec(css)![1];
  const resolve = (value: string, viewport: number): number => {
    const min = /^min\((\d+)px, (\d+)vw\)$/.exec(value);
    if (min) return Math.min(Number(min[1]), (viewport * Number(min[2])) / 100);
    return Number(/^(\d+)px$/.exec(value)![1]);
  };

  it.each([320, 360, 480, 640])('leaves at least 120px of stage at %ipx', (viewport) => {
    const side = resolve(declared('.toolbar'), viewport) + resolve(declared('.rightpanel'), viewport);
    expect(viewport - side).toBeGreaterThanOrEqual(120);
  });

  it('overlays the EX dock at <=760px and keeps the desktop side dock', () => {
    const tokens = readFileSync('src/styles/tokens.css', 'utf8');
    const media = /@media \(max-width: 760px\) \{([\s\S]*?\n)\}/.exec(tokens)![1];
    const rule = /\.ex-dock \{([^}]*)\}/.exec(media)![1];
    expect(rule).toMatch(/position: fixed/);
    expect(rule).toMatch(/min-width: 0/);
    expect(rule).toMatch(/width: min\(268px, 85vw\)/);
    const base = /^\.ex-dock \{([^}]*)\}/m.exec(tokens)![1];
    expect(base).toMatch(/\bwidth: 268px/);
    expect(base).not.toMatch(/position: fixed/);
  });

  it.each([1024, 1440])('keeps the desktop widths at %ipx', (viewport) => {
    expect(resolve(declared('.toolbar'), viewport)).toBe(52);
    expect(resolve(declared('.rightpanel'), viewport)).toBe(276);
  });
});

describe('tool shortcuts behind the overlay EX dock', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('drops a held temporary tool when the overlay dock makes the canvas inert', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 760px)', addEventListener() {}, removeEventListener() {},
    }));
    let clock = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    act(() => root.render(createElement(App)));
    const keyOnWindow = (type: 'keydown' | 'keyup') =>
      act(() => { window.dispatchEvent(new KeyboardEvent(type, { key: 'e', bubbles: true })); });
    // ShortcutService は動的 import なので、E が効くまで待つ。
    await vi.waitFor(async () => {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      keyOnWindow('keyup');
      act(() => useStore.getState().setTool('brush'));
      keyOnWindow('keydown');
      expect(useStore.getState().tool).toBe('eraser');
    }, { timeout: 10_000 });
    click(byLabel('EX Studio パレット切替'));
    expect(host.querySelector('[inert]')).not.toBeNull();
    clock += TEMP_TOOL_HOLD_MS + 50;
    keyOnWindow('keyup');
    expect(useStore.getState().tool).toBe('eraser');
  });
});

describe('Toolbar colour swatches', () => {
  beforeEach(() => act(() => root.render(createElement(Toolbar))));

  it('shows, swaps and resets the foreground and background colours', () => {
    act(() => useStore.getState().setPrimary({ r: 255, g: 0, b: 0, a: 255 }));
    const fg = () => byLabel<HTMLInputElement>('描画色を選択').value;
    const bg = () => byLabel<HTMLInputElement>('背景色').value;
    expect([fg(), bg()]).toEqual(['#ff0000', '#ffffff']);

    click(byLabel('描画色と背景色を入れ替え'));
    expect([fg(), bg()]).toEqual(['#ffffff', '#ff0000']);
    expect(useStore.getState().secondary).toEqual({ r: 255, g: 0, b: 0, a: 255 });

    click(byLabel('描画色と背景色を初期化'));
    expect(useStore.getState().primary).toEqual(BLACK);
    expect(useStore.getState().secondary).toEqual(WHITE);
  });

  it('leaves arrow keys pressed on a swatch control alone', () => {
    const swap = byLabel('描画色と背景色を入れ替え');
    act(() => swap.focus());
    act(() => { swap.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    expect(document.activeElement).toBe(swap);
  });
});

describe('App chrome', () => {
  beforeEach(async () => {
    act(() => root.render(createElement(App)));
    // lazy の解決は act を抜けるたびに反映されるので、act の外でポーリングする。
    await vi.waitFor(async () => {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      for (const selector of ['.menu-popover', '.layer-props', '.anim-panel', '.status-tool']) {
        expect(host.querySelector(selector)).not.toBeNull();
      }
    }, { timeout: 10_000 });
  });

  it('keeps the layer panel outside the scrolling inspector and folds low-frequency sections', () => {
    expect($('.rightpanel > .inspector-scroll')).not.toBeNull();
    expect($('.rightpanel > .layers-dock')).not.toBeNull();
    expect($('.inspector-scroll .layers-dock')).toBeNull();
    for (const name of ['filters', 'transform-tools', 'align-tools', 'selection-tools', 'doc-tools', 'adjustments', 'color-grading', 'tool-actions', 'anim-panel']) {
      expect($<HTMLDetailsElement>(`details.${name}`).open).toBe(false);
    }
    act(() => useStore.getState().setTool('liquify'));
    expect($<HTMLDetailsElement>('details.tool-actions').open).toBe(true);
    act(() => useStore.getState().setTool('brush'));
    expect($<HTMLDetailsElement>('details.tool-actions').open).toBe(true);
  });

  it('does not close a section the user opened when its auto-open condition ends', () => {
    const anim = $<HTMLDetailsElement>('details.anim-panel');
    act(() => { anim.open = true; });
    act(() => useStore.getState().addAnimFrame());
    act(() => useStore.getState().removeAnimFrame(1));
    expect(useStore.getState().timeline.frames).toHaveLength(1);
    expect(anim.open).toBe(true);
  });

  it('edits opacity, lock and clipping of the active layer from the dock header', () => {
    const active = () => {
      const { doc } = useStore.getState();
      return doc.layers.find((l) => l.id === doc.activeLayerId)!;
    };
    const slider = byLabel<HTMLInputElement>('レイヤー不透明度');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, '40');
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(active().opacity).toBeCloseTo(0.4);

    const toggle = (text: string) =>
      Array.from(host.querySelectorAll('.layer-flags button')).find((el) => el.textContent === text)!;
    click(toggle('ロック'));
    click(toggle('クリッピング'));
    expect([active().locked, active().clipping]).toEqual([true, true]);
    expect(toggle('ロック').getAttribute('aria-pressed')).toBe('true');
  });

  it('moves the EX Studio toggle into the menu bar', () => {
    const toggle = byLabel('EX Studio パレット切替');
    expect(toggle.closest('.menubar')).not.toBeNull();
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.textContent).toBe('EX 閉じる');
  });

  it('returns focus to the menu after running an item', async () => {
    const menu = $<HTMLDetailsElement>('.menu-popover');
    const item = Array.from(menu.querySelectorAll('button')).find((b) => b.textContent === 'PSD保存')!;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    menu.open = true;
    item.focus();
    click(item);
    expect(menu.open).toBe(false);
    expect(document.activeElement).toBe(menu.querySelector('summary'));
    // 非同期の保存がモック解除後に走らないよう、完了まで待つ。
    await vi.waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalled(), { timeout: 10_000 });
  });

  it('keeps one file menu open and closes it on Escape or an outside pointer', async () => {
    const [save, exports] = Array.from(host.querySelectorAll<HTMLDetailsElement>('.menu-popover'));
    // jsdom は toggle イベントを非同期に送る。
    const open = async (menu: HTMLDetailsElement) =>
      act(async () => {
        menu.open = true;
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

    await open(save);
    await open(exports);
    expect([save.open, exports.open]).toEqual([false, true]);

    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(exports.open).toBe(false);
    expect(document.activeElement).toBe(exports.querySelector('summary'));

    await open(save);
    act(() => { document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); });
    expect(save.open).toBe(false);
  });
});

describe('Menubar dropdowns', () => {
  beforeEach(async () => {
    localStorage.clear();
    act(() => root.render(createElement(App)));
    await vi.waitFor(async () => {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      expect(host.querySelectorAll('.menu-popover')).toHaveLength(6);
      expect(host.querySelector('.ws-splitter[data-panel="right"]')).not.toBeNull();
    }, { timeout: 10_000 });
  });

  afterEach(() => localStorage.clear());

  const menu = (label: string) => Array.from(host.querySelectorAll<HTMLDetailsElement>('.menu-popover'))
    .find((m) => m.querySelector('summary')!.textContent!.trim() === label)!;
  const item = (menuLabel: string, label: string) => Array.from(menu(menuLabel).querySelectorAll('button'))
    .find((b) => b.querySelector('.menu-label')!.textContent === label)!;
  const layers = () => useStore.getState().doc.layers;
  const key = (target: Element, value: string) =>
    act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true })); });

  it('offers the six menus in Photoshop order and drops the old bare buttons', () => {
    expect(Array.from(host.querySelectorAll('.menu-popover > summary')).map((s) => s.textContent!.trim()))
      .toEqual(['ファイル', '編集', 'レイヤー', '選択範囲', '表示', 'ウィンドウ']);
    const bare = Array.from(host.querySelectorAll('.menubar > button')).map((b) => b.textContent);
    for (const label of ['新規', '開く', '全選択', '選択反転', '選択解除']) expect(bare).not.toContain(label);
    for (const [name, labels] of [
      ['ファイル', ['新規', '開く', '上書き保存', '履歴なし', 'PSD保存', 'CMYK PSD 書き出し…', 'CLIP保存', 'PNG書き出し', 'SVG書き出し', 'アップデートを確認', 'プロジェクト保存(JSON)', '作品保存']],
      ['編集', ['元に戻す', 'やり直し', '描画色と背景色を入れ替え', '切り取り', 'コピー', '表示レイヤーをコピー', 'ペースト', '消去', '境界線を描く...', '描画色と背景色を初期化']],
      ['レイヤー', ['新規ラスターレイヤー', '新規ベクターレイヤー', '選択範囲をコピーしてレイヤーを作成', '選択範囲を切り取ってレイヤーを作成', '新規フォルダー', 'レイヤーの変換...', 'ラスタライズ', '下のレイヤーと結合', 'レイヤーを削除']],
      ['選択範囲', ['全選択', '選択反転', '選択解除', '再選択', '枠線...', '滑らかに...', '拡張...', '縮小...', '境界をぼかす...', '境界線を描く...', 'クイックマスクモード (Q)', '色域指定...', '選択とマスク...', '選択範囲を変形', '選択範囲を保存...', '選択範囲を読み込む...', '近似色を拡張', '近似色を選択', '選択範囲を隠す']],
      ['表示', ['拡大', '縮小', '100% 表示', '回転をリセット', 'CMYKソフトプルーフ表示', 'ソフトプルーフ設定…', '左利きレイアウト']],
      ['ウィンドウ', ['ツール設定', 'インスペクタ', 'EX Studio', 'パネル幅をリセット']],
    ] as const) {
      expect(Array.from(menu(name).querySelectorAll('.menu-label')).map((el) => el.textContent)).toEqual(labels);
    }
    expect(menu('ファイル').querySelector('input[type="file"][aria-label="作品を開く"]')).not.toBeNull();
  });

  it('moves focus with the arrow keys, Home and End, wrapping and skipping disabled items', () => {
    const file = menu('ファイル');
    const summary = file.querySelector('summary')!;
    file.open = true;
    summary.focus();
    key(summary, 'ArrowDown');
    expect(document.activeElement).toBe(item('ファイル', '新規'));
    key(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(item('ファイル', '開く'));
    key(document.activeElement!, 'End');
    expect(document.activeElement).toBe(file.querySelector('input[type="file"]'));
    key(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(item('ファイル', '新規'));
    key(document.activeElement!, 'ArrowUp');
    expect(document.activeElement).toBe(file.querySelector('input[type="file"]'));
    key(document.activeElement!, 'Home');
    expect(document.activeElement).toBe(item('ファイル', '新規'));

    const edit = menu('編集');
    edit.open = true;
    const editSummary = edit.querySelector('summary')!;
    editSummary.focus();
    key(editSummary, 'ArrowDown');
    expect(document.activeElement).toBe(item('編集', '描画色と背景色を入れ替え'));
    key(document.activeElement!, 'ArrowUp');
    expect(document.activeElement).toBe(item('編集', '描画色と背景色を初期化'));
  });

  it('enables undo, redo and deselect only when they can act', () => {
    expect(item('編集', '元に戻す').disabled).toBe(true);
    expect(item('編集', 'やり直し').disabled).toBe(true);
    expect(item('選択範囲', '選択解除').disabled).toBe(true);

    click(item('選択範囲', '全選択'));
    expect(item('選択範囲', '選択解除').disabled).toBe(false);
    click(item('選択範囲', '選択解除'));
    expect(useStore.getState().doc.selection).toBeFalsy();

    const before = layers().length;
    click(item('レイヤー', '新規ラスターレイヤー'));
    expect(layers()).toHaveLength(before + 1);
    click(item('編集', '元に戻す'));
    expect(layers()).toHaveLength(before);
    expect(item('編集', 'やり直し').disabled).toBe(false);
  });

  it('adds, deletes and merges layers, merging only after confirmation', () => {
    click(item('レイヤー', '新規ベクターレイヤー'));
    const { doc } = useStore.getState();
    expect(doc.layers.find((l) => l.id === doc.activeLayerId)!.vectorData).toBeDefined();
    // ベクターが下になる結合は、焼き込んだ画素が失われるので実行させない。
    click(item('レイヤー', '新規ラスターレイヤー'));
    expect(item('レイヤー', '下のレイヤーと結合').disabled).toBe(true);
    click(item('レイヤー', 'レイヤーを削除'));

    act(() => useStore.getState().newDocument(400, 200, 'merge'));
    // 新規ドキュメントは「背景」+「レイヤー 1」なので、最初から結合できる。
    const count = layers().length;
    const list = menu('レイヤー');
    list.open = true;
    click(item('レイヤー', '下のレイヤーと結合'));
    expect(layers()).toHaveLength(count);
    expect(list.open).toBe(true);
    click(item('レイヤー', 'もう一度押すと結合（取消不可）'));
    expect(layers()).toHaveLength(count - 1);
    expect(list.open).toBe(false);

    act(() => useStore.getState().newDocument(400, 200, 'delete'));
    while (layers().length > 1) click(item('レイヤー', 'レイヤーを削除'));
    expect(item('レイヤー', 'レイヤーを削除').disabled).toBe(true);
    click(item('レイヤー', '新規フォルダー'));
    expect(layers().some((l) => l.kind === 'group')).toBe(true);
  });

  it('refuses to merge down a layer whose blend mode would be lost', () => {
    // 1x1: 下=不透明の青、中=透明、上=赤の乗算。結合すると透明部分が赤に化け、見た目が黒→赤に変わる。
    const blue = createRasterLayer(1, 1, 'blue', { r: 0, g: 0, b: 255, a: 255 });
    const middle = createRasterLayer(1, 1, 'middle');
    const red = { ...createRasterLayer(1, 1, 'red', { r: 255, g: 0, b: 0, a: 255 }), blendMode: 'multiply' as const };
    act(() => useStore.setState((s) => ({ doc: { ...s.doc, width: 1, height: 1, layers: [blue, middle, red], activeLayerId: red.id } })));
    expect(item('レイヤー', '下のレイヤーと結合').disabled).toBe(true);
    act(() => useStore.setState((s) => ({ doc: { ...s.doc, layers: [blue, middle, { ...red, blendMode: 'normal' }] } })));
    expect(item('レイヤー', '下のレイヤーと結合').disabled).toBe(false);
  });

  it('refuses to merge down inside a folder unless the lower layer is directly below in the folder', () => {
    // フォルダーの children は index 0 が最下。[red, blue] なら red は blue の下なので、red を blue へ結合できない。
    const blue = createRasterLayer(4, 4, 'blue', { r: 0, g: 0, b: 255, a: 255 });
    const red = createRasterLayer(4, 4, 'red', { r: 255, g: 0, b: 0, a: 255 });
    const group = createGroupLayer('folder', [red.id, blue.id]);
    act(() => useStore.setState((s) => ({ doc: { ...s.doc, layers: [blue, red, group], activeLayerId: red.id } })));
    expect(item('レイヤー', '下のレイヤーと結合').disabled).toBe(true);
    act(() => useStore.setState((s) => ({ doc: { ...s.doc, layers: [blue, red, { ...group, children: [blue.id, red.id] }] } })));
    expect(item('レイヤー', '下のレイヤーと結合').disabled).toBe(false);
  });

  it('swaps and resets colours, and reflects window and view state with check marks', () => {
    click(item('編集', '描画色と背景色を入れ替え'));
    expect(useStore.getState().primary).toEqual(WHITE);
    click(item('編集', '描画色と背景色を初期化'));
    expect([useStore.getState().primary, useStore.getState().secondary]).toEqual([BLACK, WHITE]);

    for (const [name, label] of [['ウィンドウ', 'ツール設定'], ['ウィンドウ', 'インスペクタ'], ['ウィンドウ', 'EX Studio'], ['表示', '左利きレイアウト']] as const) {
      const before = item(name, label).getAttribute('aria-pressed');
      click(item(name, label));
      const after = item(name, label);
      expect(after.getAttribute('aria-pressed'), label).toBe(before === 'true' ? 'false' : 'true');
      expect(after.querySelector('.menu-check svg') !== null, label).toBe(before !== 'true');
      click(after);
    }
  });

  it('resets the panel widths the user changed', async () => {
    const shell = $('.studio-shell');
    key($('.ws-splitter[data-panel="right"]'), 'ArrowLeft');
    expect(shell.hasAttribute('data-right-resized')).toBe(true);
    expect(localStorage.getItem('hitpaint.panelWidths.v1')).toContain('right');
    click(item('ウィンドウ', 'パネル幅をリセット'));
    expect(shell.hasAttribute('data-right-resized')).toBe(false);
    expect(shell.style.getPropertyValue('--right-w')).toBe('');
    expect(localStorage.getItem('hitpaint.panelWidths.v1')).toBe('{}');
  });
});

describe('LazyPart', () => {
  it('keeps the surrounding UI when a chunk fails to load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const Broken = lazy(() => Promise.reject(new Error('chunk 404')));
    await act(async () => {
      root.render(createElement('main', null,
        createElement('canvas'),
        createElement(LazyPart, null, createElement(Broken)),
      ));
    });
    expect(host.querySelector('canvas')).not.toBeNull();
    expect($('[role="alert"]').textContent).toContain('読込に失敗しました');
  });
});

describe('cross-review regressions', () => {
  const RED = [255, 0, 0, 255];
  /** narrow=true は 760px 以下の幅(min-width を含むクエリは不一致)。 */
  async function mountApp(narrow = false) {
    if (narrow) {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: !query.includes('min-width'), addEventListener() {}, removeEventListener() {},
      }));
    }
    act(() => root.render(createElement(App)));
    await waitUi(() => {
      expect(host.querySelectorAll('.menu-popover')).toHaveLength(6);
      expect(host.querySelector('.leftpanel input[type="range"]')).not.toBeNull();
    });
  }
  const waitUi = (assertion: () => void) => vi.waitFor(async () => {
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    assertion();
  }, { timeout: 10_000 });
  const keydown = (target: EventTarget, key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    act(() => {
      target.dispatchEvent(event);
      target.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, ...init }));
    });
    return event;
  };
  /** ShortcutService は遅延 import なので、効き始めるまで待ってからブラシへ戻す。 */
  async function shortcutsReady() {
    await waitUi(() => {
      keydown(document.body, 'e');
      expect(useStore.getState().tool).toBe('eraser');
    });
    act(() => useStore.getState().setTool('brush'));
  }
  it('routes lasso, boundary, visibility, reselect and inverse shortcuts without changing pixels', async () => {
    await mountApp();
    await shortcutsReady();
    const st = useStore.getState;
    const shortcut = (key: string, init?: KeyboardEventInit) => keydown(document.body, key, init);
    shortcut('l');
    expect(st().tool).toBe('select-lasso');
    act(() => st().selectRect({ x: 5, y: 5, w: 5, h: 5 }));
    shortcut('ArrowRight');
    shortcut('ArrowDown', { shiftKey: true });
    const saved = st().doc.selection!;
    expect(saved.mask[15 * 400 + 6]).toBe(255);
    expect(saved.mask[15 * 400 + 5]).toBe(0);
    shortcut('d', { ctrlKey: true });
    expect(st().doc.selection).toBeNull();
    shortcut('d', { metaKey: true, shiftKey: true });
    expect(st().doc.selection).toEqual(saved);
    shortcut('i', { ctrlKey: true, shiftKey: true });
    expect(st().doc.selection!.mask[15 * 400 + 6]).toBe(0);
    shortcut('h', { ctrlKey: true });
    expect(st().showSelectionOverlay).toBe(false);
    shortcut('h', { ctrlKey: true });
    expect(st().showSelectionOverlay).toBe(true);
  });

  it('drags from the interior to move only the boundary and combines Ctrl-clicked layer alpha', async () => {
    await mountApp();
    await waitUi(() => expect(host.querySelector('.layer .name')).not.toBeNull());
    const st = useStore.getState;
    act(() => {
      st().setTool('select-rect');
      st().selectRect({ x: 5, y: 5, w: 8, h: 8 });
    });
    const rev = st().rev;
    const canvas = $('.paint-canvas');
    for (const [type, x] of [['pointerdown', 7], ['pointermove', 20], ['pointerup', 20]] as const) {
      act(() => { canvas.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: 7 })); });
    }
    expect(st().doc.selection!.mask[7 * 400 + 7]).toBe(0);
    expect(st().doc.selection!.mask[7 * 400 + 20]).toBe(255);
    expect(st().rev).toBe(rev);
    const active = st().doc.activeLayerId;
    const background = $('.layer:not(.active) .name');
    act(() => { background.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true, shiftKey: true })); });
    expect(st().doc.selection!.mask.every(v => v === 255)).toBe(true);
    expect(st().doc.activeLayerId).toBe(active);
  });

  const mergeButton = () => Array.from(host.querySelectorAll<HTMLButtonElement>('.menu-popover button'))
    .find((b) => /結合/.test(b.textContent!))!;
  /** 1x1 の 2 レイヤー。上は不透明な赤で、アクティブ。 */
  function redOverLower() {
    act(() => useStore.getState().newDocument(1, 1, 'merge'));
    const { doc } = useStore.getState();
    doc.layers[1].pixels!.set(RED);
    expect(doc.activeLayerId).toBe(doc.layers[1].id);
  }
  const patchLayer = (index: number, patch: object) => act(() => useStore.setState(({ doc }) => ({
    doc: { ...doc, layers: doc.layers.map((l, i) => (i === index ? { ...l, ...patch } : l)) },
  })));

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it.each([
    ['opacity 0', { opacity: 0 }],
    ['opacity 0.5', { opacity: 0.5 }],
    ['multiply', { blendMode: 'multiply' }],
    ['mask', { mask: new Uint8ClampedArray([0]) }],
    ['clipping', { clipping: true }],
  ])('refuses to merge down onto a lower layer with %s', async (_, patch) => {
    await mountApp();
    redOverLower();
    expect(mergeButton().disabled).toBe(false);
    patchLayer(0, patch);
    expect(mergeButton().disabled).toBe(true);
    click(mergeButton());
    click(mergeButton());
    const { layers } = useStore.getState().doc;
    expect(layers).toHaveLength(2);
    expect(Array.from(layers[1].pixels!)).toEqual(RED);
  });

  it('refuses to merge down under a layer that clips to the active one', async () => {
    await mountApp();
    redOverLower();
    const middle = useStore.getState().doc.activeLayerId!;
    act(() => useStore.getState().addLayer());
    patchLayer(2, { clipping: true });
    act(() => useStore.setState(({ doc }) => ({ doc: { ...doc, activeLayerId: middle } })));
    expect(mergeButton().disabled).toBe(true);
    patchLayer(2, { clipping: false });
    expect(mergeButton().disabled).toBe(false);
  });

  it('ignores every shortcut while the workspace is inert under the overlay EX dock', async () => {
    await mountApp(true);
    await shortcutsReady();
    click($('.ex-toggle'));
    await waitUi(() => expect(host.querySelector('.ex-dock-close')).not.toBeNull());
    expect($('.app').closest('[inert]')).not.toBeNull();
    const primary = useStore.getState().primary;
    for (const target of [$('.ex-dock-close'), document.body]) {
      expect(keydown(target, 'a', { ctrlKey: true }).defaultPrevented).toBe(false);
      keydown(target, 'x');
      keydown(target, 'e');
    }
    expect(useStore.getState().doc.selection).toBeFalsy();
    expect(useStore.getState().primary).toEqual(primary);
    expect(useStore.getState().tool).toBe('brush');

    click($('.ex-dock-close'));
    await waitUi(() => expect($('.app').closest('[inert]')).toBeNull());
    keydown(document.body, 'a', { ctrlKey: true });
    expect(useStore.getState().doc.selection).toBeTruthy();
  });

  it('ignores tool shortcuts when an ancestor of the main column (.studio-shell) is inert', async () => {
    await mountApp();
    await shortcutsReady();
    const shell = $('.studio-shell');
    shell.setAttribute('inert', '');
    try {
      keydown(document.body, 'e');
      expect(useStore.getState().tool).toBe('brush');
    } finally {
      shell.removeAttribute('inert');
    }
    keydown(document.body, 'e');
    expect(useStore.getState().tool).toBe('eraser');
  });

  it('keeps the current tool while a select has focus', async () => {
    await mountApp();
    await shortcutsReady();
    const select = host.appendChild(document.createElement('select'));
    select.setAttribute('aria-label', '合成モード');
    select.focus();
    keydown(select, 'e');
    expect(useStore.getState().tool).toBe('brush');
  });

  it('runs menu shortcuts from non-text inputs but not from text entry', async () => {
    await mountApp();
    const count = () => useStore.getState().doc.layers.length;
    const before = count();
    const input = host.appendChild(document.createElement('input'));
    for (const type of ['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color']) {
      input.type = type;
      act(() => useStore.getState().addLayer());
      keydown(input, 'z', { ctrlKey: true });
      expect(count(), type).toBe(before);
    }
    const slider = $('.leftpanel input[type="range"]');
    const primary = useStore.getState().primary;
    keydown(slider, 'x');
    expect(useStore.getState().primary).not.toEqual(primary);
    keydown(slider, 'd');
    expect(useStore.getState().primary).toEqual(BLACK);
    for (const type of ['text', 'number', 'search', 'password']) {
      input.type = type;
      expect(keydown(input, 'a', { ctrlKey: true }).defaultPrevented, type).toBe(false);
    }
  });

  it('leaves middle-button presses to canvas panning for pen, magic wand and text', async () => {
    await mountApp();
    const canvas = $('.stage canvas');
    const pointer = (type: string, x: number, button: number, buttons: number) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 10, button, buttons });
      Object.defineProperty(event, 'pointerId', { value: 3 });
      act(() => { canvas.dispatchEvent(event); });
    };
    const wand = vi.spyOn(useStore.getState(), 'magicWandSelectAt');
    const pen = vi.spyOn(useStore.getState(), 'addPenPoint');
    act(() => useStore.setState({ magicWandSelectAt: wand as never, addPenPoint: pen as never }));
    for (const tool of ['pen', 'magic-wand', 'text'] as ToolId[]) {
      act(() => useStore.getState().setTool(tool));
      const { panX } = useStore.getState().viewport;
      pointer('pointerdown', 10, 1, 4);
      pointer('pointermove', 50, -1, 4);
      pointer('pointerup', 50, 1, 0);
      await waitUi(() => expect(useStore.getState().viewport.panX, tool).toBe(panX + 40));
    }
    expect(pen).not.toHaveBeenCalled();
    expect(wand).not.toHaveBeenCalled();
    expect(useStore.getState().penPath).toBeFalsy();
    expect(host.querySelector('.canvas-text-popover')).toBeNull();

    act(() => useStore.getState().setTool('pen'));
    pointer('pointerdown', 10, 0, 1);
    expect(pen).toHaveBeenCalledTimes(1);
  });
});
