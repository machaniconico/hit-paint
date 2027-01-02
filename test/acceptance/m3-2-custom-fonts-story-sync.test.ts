import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDocument } from '../../src/core/document';
import { useStore } from '../../src/state/store';
import { deserializePaintBook, serializePaintBook } from '../../src/io/book';
import { getCustomFonts } from '../../src/platform/browser/font-catalog';
import { registerNativeGlyphRasterizer } from '../../src/text/native-glyph';
import { rasterizeNativeGlyph } from '../../src/platform/browser/native-glyph';
import ToolPropertyPanel from '../../src/ui/palettes/ToolPropertyPanel';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';
import { StoryEditorPanel } from '../../src/ui/palettes/StoryEditorPanel';
import * as renderer from '../../src/ui/palettes/balloon-render';
import { rasterizeBalloon } from '../../src/domain/manga/balloon';
import { applyStoryEdits, applyStoryFontFamily, extractStoryEntries } from '../../src/domain/manga/story-editor';

const state = useStore.getState;
function setup(balloonText = '台詞') {
  state().newDocument(64, 64, '作品');
  const doc = createDocument(64, 64, '本文');
  doc.layers[0].textData = { x: 0, y: 0, text: '|漫《ま》', color: { r: 0, g: 0, b: 0, a: 255 },
    japaneseTypeset: { ruby: true, kinsoku: true } };
  doc.activeLayerId = doc.layers[0].id;
  const other = createDocument(80, 72, '会話');
  other.layers[0].id = doc.activeLayerId;
  other.layers[0].balloonData = {
    id: 'balloon', shape: 'ellipse', cx: 40, cy: 36, rx: 32, ry: 24,
    fillColor: { r: 255, g: 255, b: 255, a: 255 }, strokeColor: doc.layers[0].textData.color,
    strokeWidth: 2, tails: [], text: balloonText, vertical: true, fontFamily: 'sans-serif',
  };
  const project = { ...state().project, pages: [doc, other, createDocument(32, 32)], activePageId: doc.id };
  useStore.setState({ doc, project });
  return project;
}

it('M32-09 respects newer metadata even when pixels are identical', () => {
  const source = setup();
  const page = source.pages[0];
  const layer = page.layers[0];
  const { book } = applyStoryEdits(source, [{ pageId: page.id, layerId: layer.id, text: '改稿' }]);
  expect(state().commitStoryBook(source, book)).toBe(true);
  state().setLayerProps(layer.id, { textData: { ...state().doc.layers[0].textData!, fontFamily: '別書体' } });
  state().undo();
  expect(state().doc.layers[0].textData?.fontFamily).toBe('別書体');
});

it('M32-06/07 preserves sparse metadata and identities and rasterizes once per changed page layer', () => {
  const source = setup();
  const raster = vi.fn(rendererForSize);
  function rendererForSize(_: unknown, w: number, h: number) { return new Uint8ClampedArray(w * h * 4); }
  const { book, updatedCount } = applyStoryFontFamily(source, 'Yu Gothic', raster);
  expect(updatedCount).toBe(2);
  expect(book.pages[2]).toBe(source.pages[2]);
  expect(book.pages[0].layers[1]).toBe(source.pages[0].layers[1]);
  expect(raster.mock.calls.map(call => call.slice(1))).toEqual([[64, 64], [80, 72]]);
  expect(applyStoryFontFamily(book, 'Yu Gothic', raster).book).toBe(book);
  expect(raster).toHaveBeenCalledTimes(2);
  expect(extractStoryEntries(applyStoryFontFamily(book, null).book)).toEqual(extractStoryEntries(source));
  const { pageId, layerId } = extractStoryEntries(book)[0];
  const edited = applyStoryEdits(book, [{ pageId, layerId, vertical: true }, { pageId, layerId, text: '' }]);
  const data = edited.book.pages[0].layers[0].textData!;
  expect(data.text).toBe('');
  expect(data.vertical).toBeUndefined();
  expect(data.japaneseTypeset).not.toBe(source.pages[0].layers[0].textData?.japaneseTypeset);
  expect(data.japaneseTypeset).toEqual({ ruby: true, kinsoku: true });
  expect(state().commitStoryBook({ ...source }, book)).toBe(false);
  expect(state().project).toBe(source);
});

let root: Root | undefined;
const host = document.createElement('div');
const find = <T extends HTMLElement = HTMLInputElement>(selector: string) => host.querySelector<T>(selector)!;
const area = (index = 0) => host.querySelectorAll('.story-row textarea')[index] as HTMLTextAreaElement;
const families = () => extractStoryEntries(state().project).map(e => e.fontFamily);
function change(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}
function click(label: string) {
  const button = [...host.querySelectorAll('button')].find(el => el.textContent === label)!;
  act(() => button.click());
}
async function mount(dock = false, balloonText?: string) {
  setup(balloonText);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  registerNativeGlyphRasterizer(() => null);
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement('div', null, createElement(ToolPropertyPanel),
    dock ? createElement(ExStudioDock) : createElement(StoryEditorPanel))));
  await act(async () => vi.dynamicImportSettled());
  if (dock) click('作品/コマ');
}

function stubBalloonCanvas() {
  // jsdom cannot rasterize balloon text. Supply the context for tests that
  // need a successful render to exercise Story commits, history or persistence.
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(public width: number, public height: number) {}
    getContext() {
      const image = { data: new Uint8ClampedArray(this.width * this.height * 4) };
      return {
        createImageData: () => image,
        putImageData() {},
        beginPath() {},
        ellipse() {},
        clip() {},
        save() {},
        translate() {},
        rotate() {},
        scale() {},
        restore() {},
        fillText() {},
        measureText: () => ({
          actualBoundingBoxLeft: 0, actualBoundingBoxRight: 0,
          actualBoundingBoxAscent: 0, actualBoundingBoxDescent: 0,
        }),
        getImageData: () => image,
      };
    }
  });
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  registerNativeGlyphRasterizer(rasterizeNativeGlyph);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'fonts');
});

it('M32-06 applies both kinds and preserves Japanese options changed since drafting', async () => {
  await mount();
  const render = vi.spyOn(renderer, 'renderBalloonWithText');
  change(area(), '|字《じ》{{12}}');
  change(find<HTMLSelectElement>('.story-row label select'), 'Yu Gothic');
  change(find<HTMLSelectElement>('.story-row .font-actions select'), 'vertical');
  change(area(1), '');
  act(() => state().setActiveTextLayout({ japaneseTypeset: { ruby: true, rubyScale: 0.6 } }));
  expect(families()).toEqual([undefined, 'sans-serif']);
  click('一括反映');
  expect(render).toHaveBeenCalledWith(expect.objectContaining({ text: '' }), 80, 72, 'sans-serif', { throwOnError: true });
  expect(state().doc.layers[0].textData).toMatchObject({
    text: '|字《じ》{{12}}', vertical: true, fontFamily: 'Yu Gothic', japaneseTypeset: { ruby: true, rubyScale: 0.6 },
  });
  expect(find('.text-edit-toggle input').checked).toBe(true);
  expect(find('.text-edit [aria-label="書体"]').value).toBe('Yu Gothic');
  expect(find('.story-editor [role=status]').textContent).toContain('2件更新');
});

it('M32-07 rebases only unaffected fields and skips conflicts during replay', async () => {
  stubBalloonCanvas();
  await mount();
  change(area(), '未反映');
  change(find<HTMLSelectElement>('.story-row label select'), 'Meiryo');
  change(find<HTMLSelectElement>('[aria-label="全ページの書体"]'), 'Yu Gothic');
  click('全ページに書体を適用');
  expect(families()).toEqual(['Yu Gothic', 'Yu Gothic']);
  expect(area().value).toBe('未反映');
  expect(find('.story-row label select').value).toBe('Yu Gothic');
  const applied = state().project;
  click('全ページに書体を適用');
  expect(state().project).toBe(applied);
  act(() => state().undo());
  expect(families()).toEqual([undefined, 'sans-serif']);
  const source = state().project;
  const pages = source.pages.slice();
  const other = pages[1];
  const layer = other.layers[0];
  pages[1] = { ...other, layers: [{ ...layer, balloonData: { ...layer.balloonData!, vertical: false } }, other.layers[1]] };
  act(() => useStore.setState({ project: { ...source, pages } }));
  act(() => state().redo());
  expect(families()).toEqual(['Yu Gothic', 'sans-serif']);
  expect(state().project.pages[1].layers[0].balloonData?.vertical).toBe(false);
});

it('M32-08/09 reconciles hidden rows and jumps with repeated IDs without applying drafts', async () => {
  stubBalloonCanvas();
  await mount(true);
  change(area(), '改稿');
  change(area(1), '保留');
  click('マクロ');
  change(find('.text-edit [aria-label="書体"]'), 'Meiryo');
  click('作品/コマ');
  expect(area().value).toBe('|漫《ま》');
  expect(area(1).value).toBe('保留');
  expect(find('.story-editor [role=status]').textContent).toContain('1件解除');
  const jump = host.querySelectorAll<HTMLButtonElement>('.story-row button')[1];
  act(() => useStore.setState({ isStroking: true }));
  act(() => jump.click());
  expect(find('.story-editor [role=status]').textContent).toContain('描画中');
  act(() => useStore.setState({ isStroking: false }));
  await act(async () => state().toggleQuickMaskMode());
  act(() => jump.click());
  expect(find('.story-editor [role=status]').textContent).toContain('クイックマスク');
  await act(async () => state().toggleQuickMaskMode());
  jump.focus();
  act(() => jump.click());
  expect(document.activeElement).toBe(jump);
  expect(state().doc.id).toBe(state().project.pages[1].id);
  expect(state().doc.activeLayerId).toBe(state().doc.layers[0].id);
  expect(find('[aria-label="フキダシセリフ"]').value).toBe('台詞');
  expect(area(1).value).toBe('保留');
  act(() => { state().movePage(1, 0); });
  expect(area().value).toBe('保留');
  click('一括反映');
  expect(find('[aria-label="フキダシセリフ"]').value).toBe('保留');
  change(area(), '削除予定');
  act(() => state().setLayerProps(state().doc.layers[0].id, { balloonData: undefined }));
  expect(area().value).toBe('|漫《ま》');
  act(() => state().newDocument(32, 32));
  expect(find('.story-editor [role=status]')).toBeNull();
});

it.each([
  ['missing canvas', 'Balloon text rendering requires a 2D canvas'],
  ['null context', 'Balloon text rendering requires a 2D canvas context'],
])('M32-06/07 rejects %s in strict mode and preserves the default fallback', (failure, message) => {
  const spec = setup('A').pages[1].layers[0].balloonData!;
  vi.stubGlobal('CanvasRenderingContext2D', undefined);
  vi.stubGlobal('OffscreenCanvas', failure === 'missing canvas' ? undefined : class {
    getContext() { return null; }
  });
  expect(() => renderer.renderBalloonWithText(spec, 80, 72, 'Meiryo', { throwOnError: true }))
    .toThrow(new Error(message));
  expect(renderer.renderBalloonWithText(spec, 80, 72, 'Meiryo')).toEqual(rasterizeBalloon(spec, 80, 72));
});

describe.each([
  { failure: 'throws', getContext: () => { throw Error('canvas unavailable'); } },
  { failure: 'returns null', getContext: () => null },
])('when the balloon canvas getContext $failure', ({ getContext }) => {
  it.each(['全ページに書体を適用', '一括反映', '一括置換'])('M32-06/07 aborts %s without losing drafts', async command => {
    await mount(false, 'A');
    change(area(), '未反映');
    change(area(1), 'AB');
    const picker = host.querySelectorAll<HTMLSelectElement>('.story-row label select')[1];
    change(picker, 'Meiryo');
    change(find<HTMLSelectElement>('[aria-label="全ページの書体"]'), 'Yu Gothic');
    change(find('[aria-label="検索語"]'), 'A');
    change(find('[aria-label="置換後"]'), 'AB');
    const getContextMock = vi.fn(getContext);
    vi.stubGlobal('OffscreenCanvas', class { getContext = getContextMock; });
    const before = state();
    const mutated = vi.fn();
    const stop = useStore.subscribe(mutated);
    try {
      click(command);
      expect(getContextMock).toHaveBeenCalledWith('2d');
      expect(mutated).not.toHaveBeenCalled();
      expect(state()).toBe(before);
      expect(area().value).toBe('未反映');
      expect(area(1).value).toBe('AB');
      expect(picker.value).toBe('Meiryo');
      expect(find('.story-editor [role=status]').textContent).toContain('再試行');
    } finally {
      stop();
    }
  });
});

it('M32-09 declines stale commits, missing targets and failed rendering without partial changes', async () => {
  stubBalloonCanvas();
  await mount();
  const source = state().project;
  change(area(), '未反映');
  change(area(1), '他ページ');
  const commitStoryBook = state().commitStoryBook, selectPage = state().selectPage;
  const decline = vi.fn(() => false);
  try {
    act(() => useStore.setState({ commitStoryBook: decline, selectPage: () => false }));
    vi.spyOn(renderer, 'renderBalloonWithText').mockImplementationOnce(() => { throw Error(); });
    click('一括反映');
    expect(decline).not.toHaveBeenCalled();
    expect(host.textContent).toContain('描画できません');
    click('一括反映');
    expect(decline).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('作品の状態が変わりました');
    act(() => host.querySelectorAll<HTMLButtonElement>('.story-row button')[1].click());
    expect(host.textContent).toContain('対象のページまたはレイヤーが見つかりません');
    expect(state().project).toBe(source);
    expect(area().value).toBe('未反映');
    expect(area(1).value).toBe('他ページ');
  } finally {
    act(() => useStore.setState({ commitStoryBook, selectPage }));
  }
});

it('M32-01/05 shares imports, confirms removal and round-trips the current format without files', async () => {
  stubBalloonCanvas();
  vi.stubGlobal('FontFace', class { async load() { return this; } });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new Set() });
  await mount(true);
  const file = find('.text-edit input[type=file]');
  const bytes = new Uint8Array(28);
  bytes.set([0, 1, 0, 0, 0, 1]);
  Object.defineProperty(file, 'files', { value: [{ name: '自作.ttf', size: 28, arrayBuffer: async () => bytes.buffer }] });
  act(() => file.dispatchEvent(new Event('change', { bubbles: true })));
  await act(async () => find('.text-edit .font-controls button:not(:first-child)').click());
  expect(getCustomFonts()[0]?.family).toBe('自作');
  expect(host.querySelectorAll('option[value="自作"]')).toHaveLength(5);
  const picker = find<HTMLSelectElement>('.text-edit select[aria-label="書体"]');
  change(picker, '自作');
  const [bold, italic] = host.querySelectorAll<HTMLInputElement>('.text-edit .font-actions input');
  act(() => bold.click());
  act(() => italic.click());
  act(() => state().undo());
  expect(italic.checked).toBe(false);
  act(() => state().redo());
  expect(italic.checked).toBe(true);
  change(find<HTMLSelectElement>('[aria-label="全ページの書体"]'), '自作');
  click('全ページに書体を適用');
  const source = state().project;
  const json = serializePaintBook(source);
  expect(json).not.toContain('自作.ttf');
  const reopened = deserializePaintBook(json);
  expect(reopened.pages[0].layers[0].textData).toMatchObject({ bold: true, italic: true, fontFamily: '自作' });
  expect(reopened.pages[1].layers[0].balloonData?.fontFamily).toBe('自作');
  expect(reopened.pages[1].layers[0].pixels).toEqual(source.pages[1].layers[0].pixels);
  act(() => find('[aria-label="自作 を削除"]').click());
  expect(host.textContent).toContain('キャンセル');
  act(() => find('.text-edit .font-actions button:not([aria-label])').click());
  expect(getCustomFonts()).toHaveLength(0);
  expect(state().project).toBe(source);
  expect(picker.selectedOptions[0].textContent).toBe('自作（一覧外）');
  expect(host.querySelectorAll('optgroup option[value="自作"]')).toHaveLength(0);
  expect(host.textContent).toContain('再登録');
  change(picker, '');
  expect(families()).toEqual([undefined, '自作']);
});
