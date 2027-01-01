import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { hexToRgba } from '../src/color/color';
import { StoreStrokeEngine } from '../src/engine/store-stroke-engine';
import {
  BUILTIN_SUB_TOOLS,
  CUSTOM_SUB_TOOLS_STORAGE_KEY,
  loadCustomSubTools,
  resolveSubToolBrushSettings,
} from '../src/engine/sub-tools';
import * as tipScatter from '../src/engine/tip-scatter';
import { useStore } from '../src/state/store';
import { DEFAULT_BRUSH, type BrushSettings } from '../src/types';
import { SubToolPalette } from '../src/ui/palettes/SubToolPalette';
import ToolPropertyPanel from '../src/ui/palettes/ToolPropertyPanel';

const EXISTING_IDS = [
  'csp-gpen', 'csp-marupen', 'csp-turnip', 'csp-millipen',
  'csp-dark-pencil', 'csp-mech-pencil',
  'csp-transparent-wc-pigment', 'csp-impasto-round-pigment',
  'csp-opaque-wc', 'csp-transparent-wc', 'csp-oil-flat',
  'csp-soft-airbrush', 'csp-spray', 'csp-eraser-hard', 'csp-eraser-soft',
];

function expectFiniteNumbers(value: unknown, path: string): void {
  if (typeof value === 'number') expect(Number.isFinite(value), path).toBe(true);
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) expectFiniteNumbers(child, `${path}.${key}`);
  }
}

describe('内蔵ブラシ', () => {
  it('既存 ID を含む 33 種を正しいカテゴリに登録する', () => {
    const ids = BUILTIN_SUB_TOOLS.map(({ id }) => id);
    expect(ids).toHaveLength(33);
    expect(new Set(ids).size).toBe(33);
    expect(ids).toEqual(expect.arrayContaining(EXISTING_IDS));
    expect(ids.slice(-3)).toEqual(['ex-ribbon-stripe', 'ex-paper-dry', 'ex-multi-tip-cycle']);
    const [stripe, paper, cycle] = BUILTIN_SUB_TOOLS.slice(-3).map(p => resolveSubToolBrushSettings(p.settings));
    expect(stripe.ribbon?.texture.pixels).toHaveLength(16);
    expect(paper.paperTexture?.data).toEqual(new Float32Array([1, 0.25, 0.5, 0.75]));
    expect(cycle.multiTip?.tips.map(t => t.data.length)).toEqual([4, 4]);
    expect(['pen', 'pencil', 'brush', 'airbrush', 'eraser'].map((category) =>
      BUILTIN_SUB_TOOLS.filter((preset) => preset.category === category).length,
    )).toEqual([7, 5, 13, 5, 3]);
  });

  it('全種類を有限で有効なブラシ設定に解決する', () => {
    for (const { id, settings } of BUILTIN_SUB_TOOLS) {
      const brush = resolveSubToolBrushSettings(settings);
      expectFiniteNumbers(brush, id);
      expect(brush.size, id).toBeGreaterThan(0);
      expect(brush.spacing, id).toBeGreaterThan(0);
      expect(['round', 'soft', 'pixel'], id).toContain(brush.shape);
      expect(typeof brush.pressureSize, id).toBe('boolean');
      expect(typeof brush.pressureOpacity, id).toBe('boolean');
      for (const key of ['opacity', 'flow', 'hardness'] as const) {
        expect(brush[key], `${id}.${key}`).toBeGreaterThanOrEqual(0);
        expect(brush[key], `${id}.${key}`).toBeLessThanOrEqual(1);
      }
      if (brush.tip) {
        const { width, height, data } = brush.tip;
        expect(width, id).toBeGreaterThan(0);
        expect(height, id).toBeGreaterThan(0);
        expect(data, id).toBeInstanceOf(Float32Array);
        expect(data, id).toHaveLength(width * height);
        expect(data.every((alpha) => alpha >= 0 && alpha <= 1), id).toBe(true);
        expect(data.some((alpha) => alpha > 0), id).toBe(true);
      }
    }
  });

  it('キラキラ散布のチップで散布と色の変化が同時に描画される', () => {
    const preset = BUILTIN_SUB_TOOLS.find(({ id }) => id === 'csp-sparkle-scatter')!;
    const brush = { ...DEFAULT_BRUSH, ...resolveSubToolBrushSettings(preset.settings) };
    const { dynamics, symmetry } = useStore.getState();
    const base = { r: 220, g: 85, b: 150, a: 255 };
    const engine = new StoreStrokeEngine(120, 120, brush, false, symmetry, dynamics, base);
    engine.addSample({ x: 60, y: 60, pressure: 1, t: 0 });
    const pixels = new Uint8ClampedArray(120 * 120 * 4);
    engine.commit(pixels, base);
    const scatteredColor = pixels.some((alpha, index) => {
      if (index % 4 !== 3 || alpha === 0) return false;
      const pixel = Math.floor(index / 4);
      const distance = Math.hypot(pixel % 120 + 0.5 - 60, Math.floor(pixel / 120) + 0.5 - 60);
      return distance > brush.size && (pixels[index - 3] !== base.r || pixels[index - 2] !== base.g || pixels[index - 1] !== base.b);
    });
    expect(scatteredColor).toBe(true);
  });

  it('破損したカスタムサブツールを選んでも左パネルに既定サイズを表示する', () => {
    const previous = localStorage.getItem(CUSTOM_SUB_TOOLS_STORAGE_KEY);
    const initialState = useStore.getState();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);

    try {
      localStorage.setItem(CUSTOM_SUB_TOOLS_STORAGE_KEY,
        '[{"id":"x","name":"X","tool":"brush","settings":{"size":{}}}]');
      const loaded = loadCustomSubTools();
      expect(loaded.map(({ id }) => id)).toEqual(['x']);
      expect(loaded[0].settings.size).toBeUndefined();
      expect(resolveSubToolBrushSettings(loaded[0].settings).size).toBe(DEFAULT_BRUSH.size);

      initialState.setBrush({ size: 42 });
      act(() => root.render([createElement(SubToolPalette, { key: 'subtools' }),
        createElement(ToolPropertyPanel, { key: 'properties' })]));
      const click = (name: string) => {
        const button = [...host.querySelectorAll('button')].find((b) => b.textContent === name);
        expect(button).toBeDefined();
        act(() => button!.click());
      };
      click('カスタム/.sut');
      click('X');
      expect(useStore.getState().brush.size).toBe(DEFAULT_BRUSH.size);
      expect([...host.querySelectorAll('label b')].map((label) => label.textContent))
        .toContain(`${DEFAULT_BRUSH.size}px`);
    } finally {
      act(() => root.unmount());
      host.remove();
      useStore.setState(initialState, true);
      if (previous === null) localStorage.removeItem(CUSTOM_SUB_TOOLS_STORAGE_KEY);
      else localStorage.setItem(CUSTOM_SUB_TOOLS_STORAGE_KEY, previous);
      vi.unstubAllGlobals();
    }
  });

  it('プリセットの型違いと非有限値を既定値へ戻し、有限値を範囲内に収める', () => {
    const malformed = {
      size: {}, opacity: 'bad', flow: -2, hardness: 3, spacing: Infinity,
      pressureSize: false, pressureOpacity: 0, tipFollowStroke: 'false',
      tipAngle: NaN, tipScatter: 999, tipScatterDensity: 1e9,
      colorDynamics: { hueJitter: NaN, satJitter: 'bad', valueJitter: 0.25, fgBgJitter: 2 },
      taper: { inLength: 9, outLength: Infinity },
    } as unknown as Partial<BrushSettings>;

    expect(resolveSubToolBrushSettings(malformed)).toMatchObject({
      size: DEFAULT_BRUSH.size, opacity: DEFAULT_BRUSH.opacity, flow: 0, hardness: 1,
      spacing: DEFAULT_BRUSH.spacing, pressureSize: false, pressureOpacity: DEFAULT_BRUSH.pressureOpacity,
      tipFollowStroke: undefined, tipAngle: undefined, tipScatter: 500, tipScatterDensity: 16,
      colorDynamics: { hueJitter: 0, satJitter: 0, valueJitter: 0.25, fgBgJitter: 1 },
      taper: { inLength: 9, outLength: 0 },
    });
  });

  it.each([
    { scatter: 1, density: 1e9, expectedScatter: 1, expectedDensity: 16 },
    { scatter: Infinity, density: NaN, expectedScatter: 0, expectedDensity: 1 },
    { scatter: -1, density: -1, expectedScatter: 0, expectedDensity: 1 },
  ])('散布 $scatter・密度 $density を描画直前に制限する', ({
    scatter, density, expectedScatter, expectedDensity,
  }) => {
    const stamp = tipScatter.stampScatteredTip;
    const spy = vi.spyOn(tipScatter, 'stampScatteredTip').mockImplementation((...args) => {
      // Check before allocating offsets so a regression fails without exhausting memory.
      expect(args[4]).toMatchObject({ scatter: expectedScatter, density: expectedDensity });
      stamp(...args);
    });

    try {
      const { dynamics, symmetry } = useStore.getState();
      const brush = {
        ...DEFAULT_BRUSH, size: 4, tip: { width: 1, height: 1, data: new Float32Array([1]) },
        tipScatter: scatter, tipScatterDensity: density,
      };
      const color = { r: 0, g: 0, b: 0, a: 255 };
      const engine = new StoreStrokeEngine(16, 16, brush, false, symmetry, dynamics, color);
      engine.addSample({ x: 8, y: 8, pressure: 1, t: 0 });
      const pixels = new Uint8ClampedArray(16 * 16 * 4);
      engine.commit(pixels, color);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(pixels.some((alpha, index) => index % 4 === 3 && alpha > 0)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('左パネルから筆ペンと練り消しを即時適用し、選択を表示する', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({
      matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    const context = new Proxy({} as Record<string | symbol, unknown>, {
      get: (target, key) => (target[key] ??= vi.fn()),
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
    const initialState = useStore.getState();
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const tablist = () => host.querySelector('.leftpanel [role="tablist"][aria-label="ブラシカテゴリ"]');
    const visibleGrid = () => host.querySelector('.leftpanel [role="tabpanel"]:not([hidden]) .brush-presets');
    const tab = (name: string) => Array.from(tablist()!.querySelectorAll('button')).find((b) => b.textContent === name)!;
    const click = (button: HTMLButtonElement) => act(() => button.click());
    const select = (name: string, id: string, tool: 'brush' | 'eraser') => {
      const button = Array.from(visibleGrid()!.querySelectorAll('button')).find((b) => b.textContent === name)!;
      expect(button.getAttribute('aria-pressed')).toBe('false');
      click(button);
      const settings = resolveSubToolBrushSettings(BUILTIN_SUB_TOOLS.find((sub) => sub.id === id)!.settings);
      expect(useStore.getState().tool).toBe(tool);
      expect(useStore.getState().brush).toEqual({ ...settings, postCorrection: settings.postCorrection ?? 0 });
      expect(button.getAttribute('aria-pressed')).toBe('true');
    };

    try {
      initialState.setTool('fill');
      await act(async () => root.render(createElement(App)));
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(tablist()).not.toBeNull();
      });
      const sections = Array.from(host.querySelectorAll('.leftpanel > section.panel'));
      expect(sections.slice(0, 4).map((section) => section.querySelector('h3')?.textContent))
        .toEqual(['ブラシ種類', 'カラー', 'スウォッチ', 'ブラシ']);
      expect(tablist()!.closest('section')).toBe(sections[0]);
      expect(Array.from(tablist()!.querySelectorAll('[role="tab"]'), (button) => button.textContent))
        .toEqual(['ペン', '鉛筆', '筆・水彩', 'エアブラシ', '消しゴム']);
      click(tab('鉛筆'));
      expect(tab('鉛筆').getAttribute('aria-selected')).toBe('true');
      expect(visibleGrid()!.children).toHaveLength(5);
      act(() => {
        tab('鉛筆').focus();
        tab('鉛筆').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      });
      expect(document.activeElement).toBe(tab('ペン'));
      expect(tab('ペン').getAttribute('aria-selected')).toBe('true');
      select('筆ペン', 'csp-fude-pen', 'brush');
      click(tab('消しゴム'));
      expect(useStore.getState().tool).toBe('brush');
      expect(tab('消しゴム').getAttribute('aria-selected')).toBe('true');
      select('練り消し', 'csp-kneaded-eraser', 'eraser');
      expect(useStore.getState().brush.taper).toBeUndefined();
    } finally {
      act(() => root.unmount());
      host.remove();
      useStore.setState(initialState, true);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it('スウォッチ欄に既定の24色を表示し、保存欄を変えずに描画色へ適用する', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const initialState = useStore.getState();
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);

    try {
      useStore.setState({ swatches: [], primary: hexToRgba('#123456') });
      act(() => root.render(createElement(ToolPropertyPanel)));
      const group = host.querySelector('[aria-label="デフォルトスウォッチ"]')!;
      expect(group.closest('section')?.querySelector('h3')?.textContent).toBe('スウォッチ');
      const buttons = Array.from(group.querySelectorAll<HTMLButtonElement>('button.swatch'));
      expect(buttons).toHaveLength(24);
      const colors = new Set<string>();
      for (const button of buttons) {
        const label = button.getAttribute('aria-label')!;
        expect(label).toMatch(/^[\p{Script=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]+ #[0-9a-f]{6}$/u);
        expect(button.title).toBe(label);
        const hex = label.slice(-7);
        colors.add(hex);
        act(() => button.click());
        expect(useStore.getState().primary).toEqual(hexToRgba(hex));
      }
      expect(colors.size).toBe(24);
      expect(useStore.getState().swatches).toEqual([]);
      expect(host.querySelector('.saved-swatches')?.children).toHaveLength(0);
    } finally {
      act(() => root.unmount());
      host.remove();
      useStore.setState(initialState, true);
      vi.unstubAllGlobals();
    }
  });
});
