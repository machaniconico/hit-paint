// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useStore } from '../../src/state/store';
import { DEFAULT_BRUSH } from '../../src/types';
import { isEscapeHandled } from '../../src/ui/menu-popover';
import ToolPropertyPanel from '../../src/ui/palettes/ToolPropertyPanel';
import { detailResetPatch } from '../../src/ui/palettes/sub-tool-detail-settings';

const get = useStore.getState;
const initial = get();
const brush = () => get().brush;
const source = (name: string) => readFileSync('src/ui/palettes/' + name, 'utf8');
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
const dialog = () => document.querySelector('dialog')!;
const button = (name: string) => [...(dialog() ?? host).querySelectorAll('button')].find(b => b.textContent === name)!;
const click = (name: string) => act(() => button(name).click());
const input = (name: string, type = 'number') => dialog().querySelector<HTMLInputElement>(`input[type="${type}"][aria-label="${name}"]`)!;
const choice = (name: string) => dialog().querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`)!;
function key(key: string, extra: KeyboardEventInit = {}, el = document.activeElement!) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...extra });
  act(() => { el.dispatchEvent(event); });
  return event;
}
function draft(name: string, value: string, type = 'number') {
  const el = type === 'select' ? choice(name) : input(name, type);
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value);
  act(() => { el.dispatchEvent(new Event(type === 'select' ? 'change' : 'input', { bubbles: true })); });
  return el;
}
function edit(name: string, value: string, type = 'number') {
  const el = draft(name, value, type);
  if (type === 'number') key('Enter', {}, el);
}
const toggle = (name: string) => act(() => input(name, 'checkbox').click());
const reset = 'このカテゴリを初期化';
const title = 'サブツール詳細';
async function open(name = title) {
  await act(async () => { button(name).click(); await import('../../src/ui/palettes/SubToolDetailDialog'); });
  await vi.waitFor(() => expect(dialog()?.open).toBe(true));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  useStore.setState({ tool: 'brush', brush: DEFAULT_BRUSH });
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(ToolPropertyPanel)));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useStore.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('M25-01 owns a single cancellable lazy entry in the brush palette', async () => {
  const panel = source('ToolPropertyPanel.tsx');
  expect(panel).toContain("lazy(() => import('./SubToolDetailDialog'))");
  expect(panel).not.toMatch(/^import (?!type).*['"].*(SubToolDetailDialog|sub-tool-detail)/m);
  expect(dialog()).toBeNull();
  expect(host.querySelectorAll('[data-dock-id="brush-settings"] [aria-haspopup="dialog"]')).toHaveLength(2);
  click(title);
  expect(host.textContent).toContain('サブツール詳細を読み込み中');
  expect(document.activeElement).toBe(button(title));
  click('閉じる');
  await act(async () => { await import('../../src/ui/palettes/SubToolDetailDialog'); });
  expect(dialog()).toBeNull();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  HTMLDialogElement.prototype.showModal = () => { throw Error('unavailable'); };
  await act(async () => button(title).click());
  expect(host.querySelector('[role=alert]')).toBeTruthy();
  click('閉じる');
  act(() => get().setTool('pen'));
  expect(button(title).disabled && button('定規・対称').disabled).toBe(true);
});

it('M25-01 only summarizes valid textures and gives valid ribbon precedence', () => {
  const mask = { width: 1, height: 1, data: new Float32Array([1]) };
  const short = { ...mask, width: 2 };
  const summary = () => button(title).nextElementSibling?.textContent;
  act(() => useStore.setState({ brush: {
    ...DEFAULT_BRUSH, waterColor: true, ribbon: {} as never,
    paperTexture: { ...short, mode: 'multiply' }, multiTip: { mode: 'cycle', tips: [short] },
  } }));
  expect(summary()).toBe('水彩');
  const texture = { width: 1, height: 1, pixels: new Uint8ClampedArray(4) };
  act(() => useStore.setState({ brush: {
    ...brush(), ribbon: { texture: { ...texture, height: 2 } },
    paperTexture: { ...mask, mode: 'multiply' }, multiTip: { mode: 'cycle', tips: [short, mask] },
  } }));
  expect(summary()).toBe('水彩・紙質・複数先端');
  act(() => get().setBrush({ ribbon: { texture } }));
  expect(summary()).toBe('リボン・紙質');
});

it('M25-02 leaves navigation, mix mode and drafts alone during IME composition', async () => {
  act(() => get().setBrush({ waterColor: true, waterColorAmount: 12 }));
  await open();
  const tab = button('水彩・厚塗り');
  for (const k of ['ArrowDown', 'End', 'Escape']) {
    expect(key(k, { isComposing: true }, tab).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(tab);
  }
  const mode = choice('混色方式');
  key('ArrowDown', { isComposing: true }, mode);
  expect(mode.value).toBe('linear');
  const amount = draft('絵具量', '53');
  key('Enter', { keyCode: 229, isComposing: false }, amount);
  expect(brush().waterColorAmount).toBe(12);
  key('Enter', {}, amount);
  expect(brush().waterColorAmount).toBe(53);
});

it('M25-03 uses the engine fallback for non-finite ribbon width and aspect fit', async () => {
  const texture = { width: 1, height: 1, pixels: new Uint8ClampedArray(4) };
  act(() => useStore.setState({ brush: { ...DEFAULT_BRUSH, size: Infinity, ribbon: { texture } } }));
  await open(); click('リボン');
  expect(dialog().textContent).toContain('幅 1 px');
  click('素材の比率に合わせる');
  expect(brush().ribbon?.repeatPx).toBe(1);
});

it('M25-03 clears an invalid repeat interval when switching to automatic spacing', async () => {
  const texture = { width: 1, height: 1, pixels: new Uint8ClampedArray(4) };
  act(() => get().setBrush({ size: 32, ribbon: { texture, repeatPx: 91 } }));
  await open(); click('リボン');
  const repeat = input('繰り返し間隔');
  expect(repeat.value).toBe('91');
  edit('繰り返し間隔', '');
  expect(brush().ribbon?.repeatPx).toBe(91);
  expect(repeat.value).toBe('');
  expect(repeat.getAttribute('aria-invalid')).toBe('true');
  expect(dialog().querySelector('[role="alert"]')?.textContent).toBe('有効な数値を入力してください。');

  toggle('自動（ブラシサイズ）');
  expect(brush().ribbon?.repeatPx).toBeUndefined();
  expect(repeat).toMatchObject({ disabled: true, value: '32' });
  expect(repeat.getAttribute('aria-invalid')).toBe('false');
  expect(repeat.hasAttribute('aria-describedby')).toBe(false);
  expect(dialog().querySelector('[role="alert"]')).toBeNull();

  toggle('自動（ブラシサイズ）');
  expect(repeat).toMatchObject({ disabled: false, value: '32' });
});

it.each([91, 32])('M25-03 clears an invalid repeat interval when fitting the texture ratio from %i px', async (repeatPx) => {
  const texture = { width: 1, height: 1, pixels: new Uint8ClampedArray(4) };
  act(() => get().setBrush({ size: 32, ribbon: { texture, repeatPx } }));
  await open(); click('リボン');
  const repeat = input('繰り返し間隔');
  expect(repeat.value).toBe(String(repeatPx));
  edit('繰り返し間隔', '');
  expect(brush().ribbon?.repeatPx).toBe(repeatPx);
  expect(repeat.value).toBe('');
  expect(repeat.getAttribute('aria-invalid')).toBe('true');

  click('素材の比率に合わせる');
  expect(brush().ribbon?.repeatPx).toBe(32);
  expect(repeat.value).toBe('32');
  expect(repeat.getAttribute('aria-invalid')).toBe('false');
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
});

it('M25-02 hydrates both pigment presets, preserves legacy amounts and edits the edge independently', async () => {
  click('筆・水彩'); click('透明水彩（減法・境界）');
  await open();
  expect(choice('混色方式').value).toBe('subtractive');
  for (const label of ['絵具量', '絵具濃度', '色伸び', '暗さ', '不透明度ブースト'])
    expect(input(label, 'range')).toMatchObject({ min: '0', max: '100', step: '1' });
  expect(input('範囲')).toMatchObject({ min: '1', max: '10', step: '1' });
  edit('絵具量', ''); edit('絵具濃度', '63'); edit('色伸び', '33', 'range');
  expect(brush().waterColorAmount).toBeUndefined();
  key('ArrowUp', {}, choice('混色方式'));
  expect(brush().waterColorMixMode).toBe('linear');
  toggle('水彩混色');
  expect(brush()).toMatchObject({ waterColorDensity: 63, waterColorStretch: 33, waterColorMixMode: undefined });
  expect(choice('混色方式').disabled).toBe(true);
  toggle('水彩境界'); toggle('水彩境界');
  expect(brush().watercolorEdge).toEqual({ rangePx: 2, darkness: .35, opacityBoost: .2 });
  edit('暗さ', '48'); edit('不透明度ブースト', '13');
  expect(brush().watercolorEdge).toEqual({ rangePx: 2, darkness: .48, opacityBoost: .13 });
  click(reset); expect(brush()).toMatchObject(detailResetPatch('watercolor'));
  click('閉じる'); click('厚塗り丸筆（減法）'); await open();
  expect(input('色伸び').value).toBe('20');
  act(() => get().setTool('eraser')); await open();
  expect(input('絵具量').matches(':disabled')).toBe(true);
  expect(brush().waterColor).toBe(true);
});

it('M25-03 protects texture data, applies precedence and bounds duplicate tips', async () => {
  act(() => useStore.setState({ brush: { ...DEFAULT_BRUSH, ribbon: {} as never, tip: {} as never } }));
  await open(); click('複数ブラシ先端');
  const add = () => edit('先端を追加', '0', 'select');
  expect(choice('先端を追加').options.length).toBe(3);
  add(); add(); edit('先端を追加', '1', 'select');
  const last = brush().multiTip!.tips[2];
  act(() => dialog().querySelector<HTMLButtonElement>('[aria-label="先端3を上へ"]')!.click());
  expect(brush().multiTip!.tips[1]).toBe(last);
  expect(document.activeElement?.ariaLabel).toContain('先端2');
  expect(input('乱数シード').disabled).toBe(true);
  edit('順序', 'random', 'select'); edit('乱数シード', '4294967296');
  expect(brush().multiTip?.seed).toBe(4294967295);
  for (let i = 3; i < 16; i++) add();
  expect(choice('先端を追加').disabled).toBe(true);
  click('リボン'); toggle('リボンを使う');
  const pixels = brush().ribbon!.texture.pixels;
  const bytes = pixels.slice();
  edit('色モード', 'alpha', 'select'); edit('繰り返し間隔', '91');
  toggle('リボンを使う'); toggle('リボンを使う');
  expect(brush().ribbon).toMatchObject({ repeatPx: 91, colorMode: 'alpha' });
  toggle('自動（ブラシサイズ）'); expect(brush().ribbon?.repeatPx).toBeUndefined();
  click('素材の比率に合わせる'); expect(brush().ribbon?.repeatPx).toBe(brush().size);
  expect(brush().ribbon!.texture.pixels).toEqual(bytes);
  click('水彩・厚塗り'); expect(input('水彩混色', 'checkbox').matches(':disabled')).toBe(true);
  click('複数ブラシ先端'); expect(choice('順序').matches(':disabled')).toBe(true);
  click('紙質'); expect(input('濃度').disabled).toBe(true);
  act(() => get().setBrush({ paperTexture: {
    width: 1, height: 1, data: new Float32Array([1]), mode: 'multiply', scale: 3, strength: .25,
  } }));
  edit('紙質パターン', 'dry', 'select');
  expect(brush().paperTexture).toMatchObject({ width: 2, height: 2, scale: 3, strength: .25 });
  edit('紙質パターン', 'none', 'select'); expect(brush().paperTexture).toBeNull();
  edit('紙質パターン', 'dry', 'select');
  expect(brush().paperTexture).toMatchObject({ scale: 2, strength: .75 });
  edit('合成モード', 'height-compare', 'select');
  edit('拡大率', '1.07'); edit('濃度', '48'); toggle('反転');
  expect(brush().paperTexture).toMatchObject({ mode: 'height-compare', scale: 1.0625, strength: .48, invert: true });
  click(reset); expect(brush().paperTexture).toBeUndefined();
  click('リボン'); click(reset); expect(brush().ribbon).toBeUndefined();
  click('複数ブラシ先端'); expect(brush().multiTip?.tips).toHaveLength(16);
  for (let i = 0; i < 16; i++) click('削除');
  expect(brush().multiTip).toBeNull();
  expect(document.activeElement).toBe(choice('先端を追加'));
  click(reset); expect(brush().multiTip).toBeUndefined();
});

it('M25-04 commits only edits and resets correction in one patch', async () => {
  act(() => get().setBrush({ taper: { inLength: 5000.5, outLength: 4.2 } }));
  const before = get();
  await open(); click('入り抜き・補正');
  act(() => { input('入り').focus(); input('入り').blur(); });
  expect(brush()).toBe(before.brush);
  edit('入り', ''); expect(input('入り').getAttribute('aria-invalid')).toBe('true');
  edit('抜き', '18.6'); expect(brush().taper).toEqual({ inLength: 5000.5, outLength: 19 });
  edit('入り', '5000'); edit('手ブレ補正', '101'); edit('後補正', '14');
  click('閉じる'); await open(); click('入り抜き・補正');
  expect(input('入り').value).toBe('4096');
  expect(brush()).toMatchObject({ stabilizer: 100, postCorrection: 14 });
  const spy = vi.fn(before.setBrush);
  act(() => useStore.setState({ setBrush: spy }));
  click(reset);
  expect(spy.mock.calls).toStrictEqual([[{ taper: undefined, stabilizer: undefined, postCorrection: undefined }]]);
  expect(button(reset).disabled).toBe(true);
  for (const k of ['doc', 'canUndo', 'canRedo', 'symmetry', 'specialRuler', 'brushPresets'] as const) expect(get()[k]).toBe(before[k]);
  act(() => get().setTool('eraser')); await open(); click('入り抜き・補正');
  expect(input('後補正').disabled).toBe(true);
  edit('入り', '14'); edit('入り', '0'); expect(brush().taper).toBeUndefined();
});

it('M25-05 navigates a modal, reports live guides and restores both openers', async () => {
  const opener = button('定規・対称');
  await open('定規・対称');
  expect(document.activeElement).toBe(button('定規・対称'));
  expect(dialog().querySelector('footer')?.textContent).toBe('閉じる');
  act(() => get().setSpecialRulerEnabled(true, { kind: 'parallel', origin: { x: 0, y: 0 }, angleRad: 0 }));
  expect(dialog().textContent).toContain('平行線');
  act(() => get().setSymmetry({ mode: 'radial', slices: 7 }));
  expect(dialog().textContent).toContain('放射（7分割）');
  act(() => get().setPerspSnapOn(true));
  expect(dialog().textContent).toContain('パース定規スナップ設定オン');
  key('ArrowDown');
  const tab = button('水彩・厚塗り');
  expect(tab).toBe(document.activeElement);
  expect(document.getElementById(tab.getAttribute('aria-controls')!)?.getAttribute('aria-labelledby')).toBe(tab.id);
  key('End'); key('Home'); key('Tab', { shiftKey: true });
  expect(document.activeElement).toBe(button('閉じる'));
  key('Tab'); expect(document.activeElement).toBe(tab);
  key('Escape', { isComposing: true }); expect(dialog().open).toBe(true);
  expect(isEscapeHandled(key('Escape'))).toBe(true);
  await Promise.resolve(); expect(document.activeElement).toBe(opener);
  await open(); click('閉じる'); await Promise.resolve(); expect(document.activeElement).toBe(button(title));
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  await open();
  expect(dialog().querySelector('[role=tablist]')?.getAttribute('aria-orientation')).toBe('horizontal');
  key('ArrowLeft'); expect(document.activeElement).toBe(button('定規・対称'));
  key('ArrowRight'); expect(document.activeElement).toBe(button('水彩・厚塗り'));
  const cancel = new Event('cancel', { cancelable: true });
  act(() => { dialog().dispatchEvent(cancel); });
  expect(cancel.defaultPrevented).toBe(true);
  expect(dialog()).toBeNull();
});

it('M25-06 uses token chrome and bounded, optional motion', () => {
  const css = source('sub-tool-detail.css');
  expect(css).not.toMatch(/#[\da-f]{3,8}\b|rgba?\(/i);
  expect(css).toContain('var(--studio-accent)');
  expect(css).toMatch(/prefers-reduced-motion: reduce[^]*transition: none/);
  for (const [, ms] of css.matchAll(/(\d+)ms/g)) expect(+ms).toBeLessThanOrEqual(120);
});

it('M25-06 allows vertical tab scrolling and keeps horizontal scrolling on narrow screens', () => {
  const css = source('sub-tool-detail.css');
  const tablist = css.match(/\.sub-tool-detail \[role="tablist"\]\s*\{([^}]*)\}/)?.[1];
  expect(tablist).toMatch(/overflow-y:\s*auto;/);
  expect(tablist).toMatch(/min-height:\s*0;/);
  const narrow = css.split('@media (max-width: 600px)')[1];
  expect(narrow).toMatch(/\.sub-tool-detail \[role="tablist"\]\s*\{[^}]*overflow-x:\s*auto;/);
});

it('M25-06 shows muted placeholders at full opacity', () => {
  const css = source('sub-tool-detail.css');
  const placeholder = css.match(/\.sub-tool-detail input::placeholder\s*\{([^}]*)\}/)?.[1];
  expect(placeholder).toMatch(/color:\s*var\(--studio-muted\);/);
  expect(placeholder).toMatch(/opacity:\s*1;/);
});
