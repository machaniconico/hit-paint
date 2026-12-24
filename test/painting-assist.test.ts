import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hexToRgba, rgbToHsv } from '../src/color/color';
import { computePaintingAssistColors, type AssistColorChip } from '../src/color/painting-assist';
import { useStore } from '../src/state/store';
import type { RGBA } from '../src/types';
import ToolPropertyPanel from '../src/ui/palettes/ToolPropertyPanel';

const WHITE = hexToRgba('#ffffff');
const SHADING = ['深影', '薄影', '反射光', '光・弱', '光・強', '中間色'];
const HARMONY = ['類似−', '類似＋', '補色', '対比1', '対比2', '三色'];

const lightness = ({ r, g, b }: RGBA) => (Math.max(r, g, b) + Math.min(r, g, b)) / 510;
const hueDistance = (color: RGBA, target: number) => {
  const d = Math.abs(rgbToHsv(color).h - target) % 360;
  return Math.min(d, 360 - d);
};
const byLabel = (chips: readonly AssistColorChip[]) =>
  Object.fromEntries(chips.map((chip) => [chip.label, chip.color]));
const all = (primary: RGBA, secondary: RGBA = WHITE) => {
  const { shading, harmony } = computePaintingAssistColors(primary, secondary);
  return [...shading, ...harmony];
};

function expectValid(chips: readonly AssistColorChip[]) {
  expect(chips).toHaveLength(12);
  expect(new Set(chips.map((chip) => chip.id)).size).toBe(12);
  for (const { hex, color, label } of chips) {
    expect(hex, label).toMatch(/^#[0-9a-f]{6}$/);
    expect(hexToRgba(hex, color.a), label).toEqual(color);
    for (const value of Object.values(color)) {
      expect(Number.isInteger(value) && value >= 0 && value <= 255, `${label} ${value}`).toBe(true);
    }
  }
}

describe('computePaintingAssistColors', () => {
  it('6 色ずつの 2 行を決まった順で返す', () => {
    const { shading, harmony } = computePaintingAssistColors(hexToRgba('#dba374'), WHITE);
    expect(shading.map((chip) => chip.label)).toEqual(SHADING);
    expect(harmony.map((chip) => chip.label)).toEqual(HARMONY);
    expectValid([...shading, ...harmony]);
  });

  it.each(['#dba374', '#e03c31', '#3b82f6'])('%s: 深影 < 薄影 < 基準 < 光・弱 < 光・強', (hex) => {
    const base = hexToRgba(hex);
    const c = byLabel(computePaintingAssistColors(base, WHITE).shading);
    const values = [c['深影'], c['薄影'], base, c['光・弱'], c['光・強']].map(lightness);
    values.slice(1).forEach((value, i) => expect(value).toBeGreaterThan(values[i]));
  });

  it.each(['#dba374', '#e03c31', '#ffcc00', '#ffe2cc'])('%s: 影は青紫へ、光は暖かい黄へ色相が寄る', (hex) => {
    const base = hexToRgba(hex);
    const c = byLabel(computePaintingAssistColors(base, WHITE).shading);
    expect(hueDistance(c['薄影'], 245)).toBeLessThan(hueDistance(base, 245));
    expect(hueDistance(c['深影'], 245)).toBeLessThan(hueDistance(c['薄影'], 245));
    // ffcc00 はほぼ目標色相上なので、離れないことだけを見る。
    expect(hueDistance(c['光・弱'], 50)).toBeLessThanOrEqual(hueDistance(base, 50) + 1);
    expect(hueDistance(c['光・強'], 50)).toBeLessThanOrEqual(hueDistance(c['光・弱'], 50) + 1);
  });

  it('中間色は描画色と背景色の中点', () => {
    const c = byLabel(computePaintingAssistColors(
      { r: 10, g: 200, b: 31, a: 255 }, { r: 110, g: 100, b: 200, a: 255 },
    ).shading);
    expect(c['中間色']).toEqual({ r: 60, g: 150, b: 116, a: 255 });
  });

  it('配色行は彩度と明度を保って色相を回す', () => {
    const c = byLabel(computePaintingAssistColors(hexToRgba('#ff0000'), WHITE).harmony);
    const hues = HARMONY.map((label) => Math.round(rgbToHsv(c[label]).h));
    expect(hues).toEqual([330, 30, 180, 150, 210, 120]);
    for (const label of HARMONY) expect(lightness(c[label]), label).toBeCloseTo(0.5, 2);
  });

  it.each(['#000000', '#ffffff', '#808080'])('無彩色 %s: 有効な色で、影は寒色寄り・光は暖色寄り', (hex) => {
    const chips = all(hexToRgba(hex));
    expectValid(chips);
    const c = byLabel(chips);
    for (const label of ['深影', '薄影']) {
      expect(c[label].b, label).toBeGreaterThan(c[label].r);
      expect(c[label].b - c[label].r, label).toBeLessThanOrEqual(24);
    }
    for (const label of ['光・弱', '光・強']) {
      expect(c[label].r, label).toBeGreaterThan(c[label].b);
      expect(c[label].r - c[label].b, label).toBeLessThanOrEqual(24);
    }
  });

  it.each(['#010000', '#fffffe', '#fefeff', '#818080'])('ほぼ無彩色の %s で派手な色に飛ばない', (hex) => {
    const c = byLabel(all(hexToRgba(hex)));
    for (const label of ['深影', '薄影', '光・弱', '光・強', '類似−', '類似＋']) {
      const { r, g, b } = c[label];
      expect(Math.max(r, g, b) - Math.min(r, g, b), label).toBeLessThanOrEqual(24);
    }
  });

  it('無彩色から有彩色へ連続して変化する', () => {
    let previous = all({ r: 128, g: 128, b: 128, a: 255 });
    for (let r = 129; r <= 160; r += 1) {
      const next = all({ r, g: 128, b: 128, a: 255 });
      next.forEach(({ color, label }, i) => {
        const before = previous[i].color;
        const jump = Math.max(
          Math.abs(color.r - before.r), Math.abs(color.g - before.g), Math.abs(color.b - before.b));
        expect(jump, `${label} at r=${r}`).toBeLessThanOrEqual(24);
      });
      previous = next;
    }
  });

  it('非有限値と範囲外のチャンネルを 0..255 に収める', () => {
    const bad = { r: NaN, g: Infinity, b: -40, a: NaN };
    const chips = all(bad, { r: 999, g: -Infinity, b: NaN, a: 9999 });
    expectValid(chips);
    expect(chips).toEqual(all(
      { r: 0, g: 255, b: 0, a: 255 }, { r: 255, g: 0, b: 0, a: 255 }));
  });
});

describe('ToolPropertyPanel の塗りアシスト', () => {
  let host: HTMLDivElement;
  let root: Root;
  let initialState: ReturnType<typeof useStore.getState>;

  const section = () => host.querySelector<HTMLDetailsElement>('details.painting-assist')!;
  const swatches = () => Array.from(section().querySelectorAll<HTMLButtonElement>('button.swatch'));
  const labels = () => swatches().map((button) => button.getAttribute('aria-label')!);
  const expectedLabels = () => {
    const { primary, secondary } = useStore.getState();
    return all(primary, secondary).map((chip) => `${chip.label} ${chip.hex}`);
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    initialState = useStore.getState();
    useStore.setState({ primary: hexToRgba('#dba374'), secondary: { ...WHITE } });
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    act(() => root.render(createElement(ToolPropertyPanel)));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useStore.setState(initialState, true);
    vi.unstubAllGlobals();
  });

  it('カラーパネル内に開いた状態で 12 色を名称つきで表示する', () => {
    expect(section().open).toBe(true);
    expect(section().querySelector('summary')!.textContent).toBe('塗りアシスト');
    expect(section().closest('section')!.querySelector('h3')!.textContent).toBe('カラー');
    for (const [name, names] of [['立体塗り', SHADING], ['相性カラー', HARMONY]] as const) {
      const group = section().querySelector(`[role="group"][aria-label="${name}"]`)!;
      expect(group.querySelectorAll('button.swatch')).toHaveLength(6);
      expect(Array.from(group.querySelectorAll('.assist-chip > span'), (el) => el.textContent)).toEqual(names);
    }
    expect(labels()).toEqual(expectedLabels());
    for (const button of swatches()) expect(button.title).toBe(button.getAttribute('aria-label'));
  });

  it('描画色と背景色の変更に追従する', () => {
    const before = labels();
    act(() => useStore.getState().setPrimary(hexToRgba('#3b82f6')));
    expect(labels()).toEqual(expectedLabels());
    expect(labels()).not.toEqual(before);

    const midtone = labels()[5];
    act(() => useStore.getState().setSecondary(hexToRgba('#000000')));
    expect(labels()).toEqual(expectedLabels());
    expect(labels()[5]).not.toBe(midtone);
  });

  it.each([...Array(12).keys()])('%i 番目の色をクリックするとそのまま描画色になる', (index) => {
    const { primary, secondary } = useStore.getState();
    const chip = all(primary, secondary)[index];
    act(() => swatches()[index].click());
    expect(useStore.getState().primary).toEqual(chip.color);
    expect(labels()).toEqual(expectedLabels());
  });
});
