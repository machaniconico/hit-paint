// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeLayer, createDocument } from '../../src/core/document';
import { rasterizeBalloon } from '../../src/domain/manga/balloon';
import { samplePressureCurve } from '../../src/domain/pressure-curve';
import {
  BUILTIN_ASSETS,
  mergeAssetLibraries,
  normalizePressureCurve,
  parseAssetLibrary,
  searchAssets,
  serializeAssetLibrary,
  type AssetItem,
} from '../../src/domain/workflow/asset-library';
import { downloadBlob, pickFile } from '../../src/io/files';
import { useStore } from '../../src/state/store';
import { DEFAULT_BRUSH, type PaintBook, type RGBA } from '../../src/types';
import { rasterizeTextLayer } from '../../src/text/text-layer';
import { AssetLibraryPanel, ASSET_LIBRARY_STORAGE_KEY } from '../../src/ui/palettes/AssetLibraryPanel';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';
import { PressureCurveEditor } from '../../src/ui/palettes/PressureCurveEditor';
import { StoryEditorPanel } from '../../src/ui/palettes/StoryEditorPanel';
import { renderBalloonWithText } from '../../src/ui/palettes/balloon-render';

vi.mock('../../src/io/files', async (original) => ({
  ...(await original<typeof import('../../src/io/files')>()),
  downloadBlob: vi.fn(),
  pickFile: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RED: RGBA = { r: 255, g: 0, b: 0, a: 255 };

let host: HTMLDivElement;
let root: Root;

function mount(node: ReturnType<typeof createElement>): void {
  root = createRoot(host);
  act(() => root.render(node));
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((done) => setTimeout(done, 0));
  });
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function clickButton(label: string, container: ParentNode = host): void {
  const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent === label);
  if (!button) throw new Error(`Button missing: ${label}`);
  act(() => button.click());
}

function selectTab(label: string): void {
  clickButton(label, host.querySelector('[role="tablist"]')!);
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  useStore.getState().newDocument(64, 64, 'workflow-panels');
  useStore.setState({ brush: { ...DEFAULT_BRUSH }, tool: 'brush' });
  host = document.createElement('div');
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PR #17 asset library domain', () => {
  it('ships curated built-ins across all five categories', () => {
    expect(BUILTIN_ASSETS.length).toBeGreaterThanOrEqual(10);
    const categories = new Set(BUILTIN_ASSETS.map((item) => item.category));
    expect([...categories].sort()).toEqual(['brush', 'gradient', 'palette', 'pose', 'tone']);
    expect(BUILTIN_ASSETS.map((item) => item.name)).toEqual(expect.arrayContaining([
      'Gペン強弱', '濃密水彩', '60LPI 網点 30%', '60LPI 網点 50%',
      '夕暮れグラデマップ', '月光グラデマップ', '立ちポーズ基本', '疾走ポーズ',
      '肌色パレット', '夜景パレット',
    ]));
  });

  it('searches by name and tags case-insensitively and filters categories', () => {
    const items: AssetItem[] = [
      ...BUILTIN_ASSETS,
      { id: 'custom-ink', name: 'Ink Brush', category: 'brush', tags: ['CopiC'], payload: {}, createdAt: 1 },
    ];
    expect(searchAssets(items, '  gペン  ').map((item) => item.id)).toEqual(['builtin-brush-gpen-pressure']);
    expect(searchAssets(items, 'copi').map((item) => item.id)).toEqual(['custom-ink']);
    const tones = searchAssets(items, '網点', 'tone');
    expect(tones).toHaveLength(2);
    expect(tones.every((item) => item.category === 'tone')).toBe(true);
    expect(searchAssets(items, '', 'palette')).toHaveLength(2);
    expect(searchAssets(items, 'missing')).toEqual([]);
  });

  it('serializes and parses a roundtrip, strips prototype pollution, and rejects malformed input', () => {
    const json = serializeAssetLibrary(BUILTIN_ASSETS);
    expect(parseAssetLibrary(json)).toEqual(BUILTIN_ASSETS);

    const polluted = JSON.parse(
      '[{"id":"x","name":"X","category":"brush","tags":["t"],"createdAt":1,"payload":{"__proto__":{"polluted":true},"safe":1}}]',
    ) as unknown;
    const parsed = parseAssetLibrary(JSON.stringify(polluted));
    expect(parsed).toHaveLength(1);
    expect(Object.prototype.hasOwnProperty.call(parsed[0].payload, '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(parsed[0].payload.safe).toBe(1);

    expect(() => parseAssetLibrary('{not json')).toThrow();
    expect(() => parseAssetLibrary('{}')).toThrow();
    expect(() => parseAssetLibrary('[{"id":"x","name":"X","category":"unknown","tags":[],"payload":{},"createdAt":1}]')).toThrow();
    expect(() => parseAssetLibrary('[{"id":"x","name":"X","category":"brush","tags":[],"payload":[],"createdAt":1}]')).toThrow();
    expect(() => parseAssetLibrary('[{"id":"x","name":"X","category":"brush","tags":[],"payload":null,"createdAt":1}]')).toThrow();
  });

  it('merges libraries deduplicating by id while preserving order', () => {
    const a: AssetItem = { id: 'a', name: 'A', category: 'brush', tags: [], payload: {}, createdAt: 1 };
    const b: AssetItem = { id: 'b', name: 'B', category: 'tone', tags: [], payload: {}, createdAt: 2 };
    const c: AssetItem = { id: 'c', name: 'C', category: 'pose', tags: [], payload: {}, createdAt: 3 };
    const merged = mergeAssetLibraries([a, b], [b, c, a]);
    expect(merged.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(merged[0]).toBe(a);
    expect(merged[1]).toBe(b);
  });
});

describe('PR #17 PressureCurveEditor', () => {
  it('renders an SVG curve and applies presets and midpoint controls to the store', () => {
    mount(createElement(PressureCurveEditor));
    const path = host.querySelector('svg.pressure-curve-path, svg path.pressure-curve-path')!;
    expect(path).not.toBeNull();
    expect(path.getAttribute('d')).toMatch(/^M/);

    const soft = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '軟らかめ')!;
    act(() => soft.click());
    const curved = useStore.getState().brush.pressureCurve!;
    expect(curved.points).toEqual([0, 0.42, 0.68, 0.86, 1]);
    expect(samplePressureCurve(curved, 0.5)).toBeGreaterThan(0.5);

    const linear = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'リニア')!;
    act(() => linear.click());
    const linearCurve = useStore.getState().brush.pressureCurve!;
    expect(samplePressureCurve(linearCurve, 0.25)).toBeCloseTo(0.25, 5);

    const slider = host.querySelector<HTMLInputElement>('input[aria-label="筆圧カーブ 50%"]')!;
    expect(slider).not.toBeNull();
    act(() => setInputValue(slider, '0.85'));
    const edited = useStore.getState().brush.pressureCurve!;
    expect(edited.points).toEqual([0, 0.25, 0.75, 0.75, 1]);
    act(() => setInputValue(slider, '0.1'));
    expect(useStore.getState().brush.pressureCurve?.points).toEqual([0, 0.25, 0.25, 0.75, 1]);
    expect(path.getAttribute('d')).not.toBe('');
  });

  it('uses the selected pressure curve for width and center alpha in a real store stroke', () => {
    useStore.getState().setBrush({
      size: 32, flow: 1, opacity: 1, pressureSize: true, pressureOpacity: true,
    });
    mount(createElement(PressureCurveEditor));
    const paint = (preset: string) => {
      const store = useStore.getState();
      act(() => store.newDocument(64, 64, preset));
      clickButton(preset);
      act(() => {
        store.beginStroke({ x: 32, y: 20, pressure: 0.5, t: 0 });
        store.extendStroke({ x: 32, y: 44, pressure: 0.5, t: 100 });
        store.endStroke();
      });
      const pixels = activeLayer(useStore.getState().doc)!.pixels!;
      const alpha = (x: number) => pixels[(32 * 64 + x) * 4 + 3];
      return { width: Array.from({ length: 64 }, (_, x) => alpha(x)).filter(Boolean).length, alpha: alpha(32) };
    };
    const linear = paint('リニア');
    const hard = paint('硬め');
    expect(hard.width).toBeGreaterThan(0);
    expect(linear.width).toBeGreaterThan(hard.width);
    expect(hard.alpha).toBeGreaterThan(0);
    expect(linear.alpha).toBeGreaterThan(hard.alpha);
  });
});

describe('PR #17 StoryEditorPanel', () => {
  function storyBook(): PaintBook {
    const p1 = createDocument(32, 32, 'P1');
    p1.id = 'p1';
    p1.name = 'P1';
    p1.layers[0].textData = { text: '第一話の導入', x: 0, y: 0, color: RED, vertical: true };
    const p2 = createDocument(32, 32, 'P2');
    p2.id = 'p2';
    p2.name = 'P2';
    p2.layers[0].textData = { text: '第二話のセリフ', x: 0, y: 0, color: RED, vertical: false };
    return { version: 2, id: 'book-story', name: 'Story', pages: [p1, p2], activePageId: 'p1' };
  }

  function replaceP2Text(): void {
    mount(createElement(StoryEditorPanel));
    act(() => {
      setInputValue(host.querySelector<HTMLInputElement>('[aria-label="検索語"]')!, '第二話');
      setInputValue(host.querySelector<HTMLInputElement>('[aria-label="置換後"]')!, '最終話');
    });
    clickButton('一括置換');
    expect(useStore.getState().project.pages[1].layers[0].textData?.text).toBe('最終話のセリフ');
  }

  it('lists multi-page entries, applies inline edits in a batch, and replaces across pages', async () => {
    const book = storyBook();
    useStore.setState({ project: book, doc: book.pages[0] });
    mount(createElement(StoryEditorPanel));

    expect(host.textContent).toContain('P1');
    expect(host.textContent).toContain('P2');
    const textareas = Array.from(host.querySelectorAll('textarea'));
    expect(textareas).toHaveLength(2);
    expect(textareas.map((area) => area.value)).toEqual(['第一話の導入', '第二話のセリフ']);

    act(() => setInputValue(textareas[0], '第一話の改稿'));
    const apply = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '一括反映')!;
    act(() => apply.click());
    expect(useStore.getState().project.pages[0].layers[0].textData?.text).toBe('第一話の改稿');
    expect(useStore.getState().project.pages[1].layers[0].textData?.text).toBe('第二話のセリフ');

    const search = host.querySelector<HTMLInputElement>('input[aria-label="検索語"]')!;
    const replace = host.querySelector<HTMLInputElement>('input[aria-label="置換後"]')!;
    act(() => setInputValue(search, '第二話'));
    act(() => setInputValue(replace, '最終話'));
    const replaceButton = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '一括置換')!;
    act(() => replaceButton.click());
    expect(useStore.getState().project.pages[1].layers[0].textData?.text).toBe('最終話のセリフ');
    await flush();
  });

  it('renders a clear empty state when no text or balloon layers exist', () => {
    const book: PaintBook = {
      version: 2,
      id: 'book-empty',
      name: 'Empty',
      pages: [createDocument(16, 16, 'P1')],
      activePageId: '',
    };
    book.activePageId = book.pages[0].id;
    useStore.setState({ project: book, doc: book.pages[0] });
    mount(createElement(StoryEditorPanel));
    expect(host.textContent).toContain('テキスト・フキダシレイヤーがありません');
    expect(host.querySelectorAll('textarea')).toHaveLength(0);
  });

  it('lists balloons, rasterizes inline edits across pages, and batch-clears text and balloon ink', () => {
    // jsdom has no native canvas. Keep glyph drawing observable in the output buffer.
    vi.stubGlobal('OffscreenCanvas', class {
      constructor(public width: number, public height: number) {}
      getContext() {
        let pixels: Uint8ClampedArray = new Uint8ClampedArray(this.width * this.height * 4);
        return {
          createImageData: () => ({ data: pixels }),
          putImageData: ({ data }: { data: Uint8ClampedArray }) => { pixels = data; },
          beginPath() {}, ellipse() {}, clip() {},
          save() {}, translate() {}, rotate() {}, scale() {}, restore() {},
          measureText: () => ({ actualBoundingBoxLeft: 0, actualBoundingBoxRight: 0, actualBoundingBoxAscent: 0, actualBoundingBoxDescent: 0 }),
          fillText: (glyph: string) => { pixels[glyph.charCodeAt(0) * 4 + 3] = 255; },
          getImageData: () => ({ data: pixels }),
        };
      }
    });
    const book = storyBook();
    const text = book.pages[0].layers[0];
    text.textData = { text: 'OLD', x: 0, y: 0, color: RED };
    text.pixels = rasterizeTextLayer(text.textData, 32, 32);
    const balloon = book.pages[1].layers[0];
    delete balloon.textData;
    balloon.name = 'Balloon';
    balloon.balloonData = {
      id: 'balloon', shape: 'ellipse', cx: 16, cy: 16, rx: 14, ry: 12, tails: [],
      fillColor: { r: 255, g: 255, b: 255, a: 255 }, strokeColor: RED, strokeWidth: 1,
      fontFamily: 'sans-serif', text: 'OLD', vertical: false,
    };
    balloon.pixels = renderBalloonWithText(balloon.balloonData, 32, 32);
    useStore.setState({ project: book, doc: book.pages[0] });
    mount(createElement(StoryEditorPanel));

    const [textInput, balloonInput] = Array.from(host.querySelectorAll('textarea'));
    expect(balloonInput.getAttribute('aria-label')).toBe('P2 Balloon');
    expect(balloonInput.value).toBe('OLD');
    act(() => {
      setInputValue(textInput, 'NEW');
      setInputValue(balloonInput, 'NEW');
    });
    clickButton('一括反映');
    const layerOn = (index: number) => useStore.getState().project.pages[index].layers[0];
    expect(layerOn(0).textData?.text).toBe('NEW');
    expect(layerOn(0).pixels).toEqual(rasterizeTextLayer({ ...text.textData, text: 'NEW' }, 32, 32));
    expect(layerOn(0).pixels).not.toEqual(text.pixels);
    expect(layerOn(1).balloonData?.text).toBe('NEW');
    expect(layerOn(1).pixels).toEqual(renderBalloonWithText({ ...balloon.balloonData, text: 'NEW' }, 32, 32));
    expect(layerOn(1).pixels).not.toEqual(balloon.pixels);

    const edited = [layerOn(0), layerOn(1)];
    act(() => setInputValue(host.querySelector<HTMLInputElement>('[aria-label="検索語"]')!, 'NEW'));
    clickButton('一括置換');
    expect(layerOn(0).textData?.text).toBe('');
    expect(layerOn(0).pixels).toEqual(new Uint8ClampedArray(32 * 32 * 4));
    expect(layerOn(1).balloonData?.text).toBe('');
    expect(layerOn(1).pixels).toEqual(rasterizeBalloon(balloon.balloonData, 32, 32));
    const empty = [layerOn(0), layerOn(1)];
    act(() => { useStore.getState().undo(); });
    expect([layerOn(0), layerOn(1)]).toEqual(edited);
    expect(useStore.getState().doc).toBe(useStore.getState().project.pages[0]);
    act(() => { useStore.getState().redo(); });
    expect([layerOn(0), layerOn(1)]).toEqual(empty);
    expect(useStore.getState().doc).toBe(useStore.getState().project.pages[0]);
    act(() => { expect(useStore.getState().selectPage('p2')).toBe(true); });
    expect(useStore.getState().doc.layers[0]).toBe(layerOn(1));
    const cleared = layerOn(1);
    act(() => setInputValue(balloonInput, 'AGAIN'));
    clickButton('一括反映');
    const filled = layerOn(1);
    expect(filled.balloonData?.text).toBe('AGAIN');
    expect(filled.pixels).not.toEqual(cleared.pixels);
    act(() => { useStore.getState().undo(); });
    expect(layerOn(1).balloonData).toEqual(cleared.balloonData);
    expect(layerOn(1).pixels).toEqual(cleared.pixels);
    act(() => { useStore.getState().redo(); });
    expect(layerOn(1).balloonData).toEqual(filled.balloonData);
    expect(layerOn(1).pixels).toEqual(filled.pixels);
  });

  it('undoes and redoes all active-page text changes as one history item', () => {
    const book = storyBook();
    const page = book.pages[0];
    const textLayers = page.layers.map((layer) => {
      layer.textData = { text: 'OLD', x: 0, y: 0, color: RED };
      layer.pixels = rasterizeTextLayer(layer.textData, page.width, page.height);
      return layer;
    });
    useStore.setState({ project: book, doc: page });
    useStore.getState().addLayer();
    const priorLayerId = useStore.getState().doc.activeLayerId;
    mount(createElement(StoryEditorPanel));
    act(() => {
      setInputValue(host.querySelector<HTMLInputElement>('[aria-label="検索語"]')!, 'OLD');
      setInputValue(host.querySelector<HTMLInputElement>('[aria-label="置換後"]')!, 'NEW');
    });
    clickButton('一括置換');
    const current = () => textLayers.map(({ id }) => useStore.getState().doc.layers.find((layer) => layer.id === id)!);
    const edited = current();
    expect(edited.map((layer) => layer.textData?.text)).toEqual(['NEW', 'NEW']);
    act(() => { useStore.getState().undo(); });
    expect(current()).toEqual(textLayers);
    expect(useStore.getState().doc.activeLayerId).toBe(priorLayerId);
    expect(useStore.getState().project.pages[0]).toBe(useStore.getState().doc);
    act(() => { useStore.getState().redo(); });
    expect(current()).toEqual(edited);
  });

  it('undoes a P2-only replacement before the prior P1 edit and redoes it from P1', () => {
    const book = storyBook();
    const original = book.pages[1].layers[0];
    original.pixels = new Uint8ClampedArray(32 * 32 * 4).fill(99);
    useStore.setState({ project: book, doc: book.pages[0] });
    useStore.getState().addLayer();
    const p1 = useStore.getState().doc;
    replaceP2Text();
    const p2Layer = () => useStore.getState().project.pages[1].layers[0];
    const edited = p2Layer();
    expect(edited.pixels).not.toEqual(original.pixels);
    act(() => { useStore.getState().undo(); });
    expect(p2Layer()).toEqual(original);
    expect(useStore.getState().doc).toBe(p1);
    act(() => { useStore.getState().redo(); });
    expect(p2Layer()).toEqual(edited);
    expect(useStore.getState().doc).toBe(p1);
  });

  it.each(['deleted page', 'deleted layer', 'resized page'])(
    'advances P1 undo past a P2-only replacement with a %s', (change) => {
      const book = storyBook();
      const [p1, p2] = book.pages;
      useStore.setState({ project: book, doc: p1 });
      useStore.getState().addLayer();
      replaceP2Text();

      act(() => {
        const store = useStore.getState();
        if (change === 'deleted page') {
          expect(store.removePage(p2.id)).toBe(true);
        } else {
          expect(store.selectPage(p2.id)).toBe(true);
          if (change === 'deleted layer') store.removeLayer(p2.layers[0].id);
          else store.resizeCanvasTo(40, 32);
          expect(store.selectPage(p1.id)).toBe(true);
        }
      });
      const { project, doc } = useStore.getState();
      expect(doc.layers).toHaveLength(p1.layers.length + 1);
      act(() => { useStore.getState().undo(); });
      expect(useStore.getState().project).toBe(project);
      expect(useStore.getState().canRedo).toBe(true);
      act(() => { useStore.getState().undo(); });
      expect(useStore.getState().doc.layers).toEqual(p1.layers);
      expect(useStore.getState().project.pages[1]).toBe(project.pages[1]);
    },
  );

  it.each([
    ['undo', 'text'], ['undo', 'pixels'], ['redo', 'text'], ['redo', 'pixels'],
  ] as const)('skips P1 %s when P2 has newer %s edits', (direction, change) => {
    const book = storyBook();
    const [p1, p2] = book.pages;
    const p2Layer = () => useStore.getState().project.pages[1].layers[0];
    useStore.setState({ project: book, doc: p1 });
    replaceP2Text();

    act(() => {
      const store = useStore.getState();
      if (direction === 'redo') store.undo();
      const before = p2Layer();
      const beforePixels = before.pixels!.slice();
      expect(store.selectPage(p2.id)).toBe(true);
      store.selectLayer(before.id);
      if (change === 'text') {
        store.updateActiveTextLayer({ text: 'X' });
        expect(p2Layer().textData?.text).toBe('X');
      } else {
        store.beginStroke({ x: 16, y: 16, pressure: 1, t: 0 });
        store.endStroke();
        expect(p2Layer().textData?.text).toBe(before.textData?.text);
        expect(p2Layer().pixels).not.toEqual(beforePixels);
      }
      expect(store.selectPage(p1.id)).toBe(true);
    });
    const edited = p2Layer();
    act(() => { useStore.getState()[direction](); });
    expect(p2Layer()).toBe(edited);
    expect(useStore.getState().canRedo).toBe(direction === 'undo');
  });

  it('keeps unsaved drafts across EX tabs and clears them on a project change', async () => {
    const book = storyBook();
    useStore.setState({ project: book, doc: book.pages[0] });
    mount(createElement(ExStudioDock));
    await flush();
    selectTab('作品/コマ');
    const input = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label^="P1 "]')!;
    act(() => setInputValue(input(), '下書き'));
    selectTab('カラー');
    expect(input()).toBeNull();
    selectTab('作品/コマ');
    expect(input().value).toBe('下書き');
    expect(useStore.getState().doc.layers[0].textData?.text).toBe('第一話の導入');
    selectTab('カラー');
    act(() => useStore.setState({ project: { ...book, id: 'other' } }));
    selectTab('作品/コマ');
    expect(input().value).toBe('第一話の導入');
  });

  it('preserves a P1 draft when batch replacement only changes P2', () => {
    const book = storyBook();
    useStore.setState({ project: book, doc: book.pages[0] });
    mount(createElement(StoryEditorPanel));
    const [p1, p2] = Array.from(host.querySelectorAll('textarea'));
    act(() => {
      setInputValue(p1, '未反映の下書き');
      setInputValue(p2, 'P2 draft');
      setInputValue(host.querySelector<HTMLInputElement>('[aria-label="検索語"]')!, '第二話');
      setInputValue(host.querySelector<HTMLInputElement>('[aria-label="置換後"]')!, '最終話');
    });
    clickButton('一括置換');
    expect(p1.value).toBe('未反映の下書き');
    expect(p2.value).toBe('最終話のセリフ');
    expect(useStore.getState().project.pages[0]).toBe(book.pages[0]);
    clickButton('一括反映');
    expect(useStore.getState().doc.layers[0].textData?.text).toBe('未反映の下書き');
  });
});

describe('PR #17 AssetLibraryPanel', () => {
  it('leaves truncated storage intact while showing built-ins', () => {
    const truncated = '[{"id":"unfinished';
    localStorage.setItem(ASSET_LIBRARY_STORAGE_KEY, truncated);
    mount(createElement(AssetLibraryPanel));
    expect(host.textContent).toContain('Gペン強弱');
    expect(localStorage.getItem(ASSET_LIBRARY_STORAGE_KEY)).toBe(truncated);
  });

  it('clamps brush pressure points monotonically on parse and apply', () => {
    expect(normalizePressureCurve({ points: [-1, 0.6, 0.3, 2] })).toEqual({ points: [0, 0.6, 0.6, 1] });
    const json = JSON.stringify([{
      id: 'descending', name: 'Descending brush', category: 'brush', tags: [], createdAt: 1,
      payload: { pressureCurve: { points: [1, 0] } },
    }]);
    expect(parseAssetLibrary(json)[0].payload.pressureCurve).toEqual({ points: [1, 1] });
    localStorage.setItem(ASSET_LIBRARY_STORAGE_KEY, json);
    mount(createElement(AssetLibraryPanel));
    act(() => setInputValue(host.querySelector<HTMLInputElement>('[aria-label="素材を検索"]')!, 'Descending'));
    clickButton('適用');
    expect(useStore.getState().brush.pressureCurve?.points).toEqual([1, 1]);
  });

  it('filters and applies assets without writing to localStorage', async () => {
    mount(createElement(AssetLibraryPanel));
    const search = host.querySelector<HTMLInputElement>('input[aria-label="素材を検索"]')!;
    expect(search).not.toBeNull();
    expect(host.textContent).toContain('Gペン強弱');

    act(() => setInputValue(search, 'Gペン'));
    expect(host.textContent).toContain('Gペン強弱');
    expect(host.textContent).not.toContain('夜景パレット');

    act(() => setInputValue(search, ''));
    const toneFilter = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'トーン')!;
    act(() => toneFilter.click());
    expect(host.textContent).toContain('60LPI 網点 30%');
    expect(host.textContent).toContain('60LPI 網点 50%');
    expect(host.textContent).not.toContain('Gペン強弱');

    const brushFilter = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'ブラシ')!;
    act(() => brushFilter.click());
    act(() => setInputValue(search, 'Gペン'));
    const apply = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '適用')!;
    act(() => apply.click());
    expect(useStore.getState().brush.size).toBe(7);
    expect(useStore.getState().brush.pressureCurve?.points).toEqual([0, 0.28, 0.62, 0.88, 1]);

    expect(localStorage.getItem(ASSET_LIBRARY_STORAGE_KEY)).toBeNull();
    await flush();
  });

  it('exports and imports JSON with deduplication and malformed input safety', async () => {
    mount(createElement(AssetLibraryPanel));
    const exportButton = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'JSON書出')!;
    act(() => exportButton.click());
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    const [blob, filename] = vi.mocked(downloadBlob).mock.calls[0] as [Blob, string];
    expect(filename).toBe('hitpaint-assets.json');
    const exported = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    });
    expect(parseAssetLibrary(exported)).toEqual(BUILTIN_ASSETS);

    const custom: AssetItem = {
      id: 'custom-star',
      name: '星ブラシ',
      category: 'brush',
      tags: ['星', 'カスタム'],
      payload: { size: 13, hardness: 0.8 },
      createdAt: 99,
    };
    const buffer = new TextEncoder().encode(serializeAssetLibrary([custom, BUILTIN_ASSETS[0]])).buffer;
    vi.mocked(pickFile).mockResolvedValueOnce({ name: 'custom.json', buffer });
    const importButton = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'JSON読込')!;
    await act(async () => {
      importButton.click();
      await flush();
    });
    expect(host.textContent).toContain('星ブラシ');
    const stored = parseAssetLibrary(localStorage.getItem(ASSET_LIBRARY_STORAGE_KEY)!);
    expect(stored.filter((item) => item.id === 'custom-star')).toHaveLength(1);
    expect(stored.filter((item) => item.id === BUILTIN_ASSETS[0].id)).toHaveLength(1);

    vi.mocked(pickFile).mockResolvedValueOnce({
      name: 'bad.json',
      buffer: new TextEncoder().encode('{bad').buffer,
    });
    await act(async () => {
      importButton.click();
      await flush();
    });
    expect(host.textContent).toContain('素材JSONを読み込めませんでした');
  });

  it('keeps every valid stored custom asset alongside corrupt entries', () => {
    const first = { ...BUILTIN_ASSETS[0], id: 'custom-ink', name: 'My Ink', builtIn: false };
    const second = { ...BUILTIN_ASSETS[2], id: 'custom-tone', name: 'My Tone', builtIn: false };
    const raw = JSON.stringify([null, first, { ...second, tags: 42 }, second, { ...first, category: 'future' }]);
    localStorage.setItem(ASSET_LIBRARY_STORAGE_KEY, raw);
    mount(createElement(AssetLibraryPanel));
    expect(host.textContent).toContain(first.name);
    expect(host.textContent).toContain(second.name);
    expect(localStorage.getItem(ASSET_LIBRARY_STORAGE_KEY)).toBe(raw);
  });

  it('applies every built-in asset to the corresponding dock controls or store state', async () => {
    mount(createElement(ExStudioDock));
    await flush();
    const field = (label: string) => host.querySelector<HTMLInputElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
    const apply = (name: string, tab = 'サブ') => {
      selectTab(tab);
      const label = Array.from(host.querySelectorAll('span')).find((item) => item.textContent === name);
      expect(label).toBeDefined();
      clickButton('適用', label!.parentElement!);
    };
    apply('濃密水彩');
    expect(useStore.getState().brush).toMatchObject({ shape: 'soft', size: 32, opacity: 0.9, flow: 0.85, waterColor: true });
    apply('Gペン強弱', 'マクロ');
    expect(useStore.getState().brush).toMatchObject({ shape: 'round', size: 7, opacity: 1, flow: 1, waterColor: false });

    for (const asset of BUILTIN_ASSETS) {
      const { category, name, payload } = asset;
      if (category === 'tone') {
        selectTab('効果/網');
        act(() => {
          setInputValue(field('線数') as HTMLInputElement, '75');
          setInputValue(field('角度') as HTMLInputElement, '25');
          setInputValue(field('トーン濃度') as HTMLInputElement, '0.1');
          const shape = field('網形状');
          shape.value = 'line';
          shape.dispatchEvent(new Event('change', { bubbles: true }));
        });
        apply(name);
        selectTab('効果/網');
        expect(['線数', '角度', 'トーン濃度', '網形状'].map((label) => field(label).value)).toEqual(
          [payload.lpi, payload.angle, payload.density, payload.shape].map(String),
        );
      } else if (category === 'gradient') {
        apply(name);
        const { doc } = useStore.getState();
        const stops = payload.stops as { position: number; color: number[] }[];
        expect(activeLayer(doc)).toMatchObject({
          name,
          kind: 'adjustment',
          adjustment: { type: 'gradient-map', gradientStops: stops.map(({ position, color: [r, g, b] }) => ({ pos: position, r, g, b })) },
        });
        expect(useStore.getState().project.pages[0]).toBe(doc);
      } else if (category === 'pose') {
        apply(name);
        selectTab('3D/LT');
        expect(['3D左腕', '3D右腕', '3D頭傾き'].map((label) => Number(field(label).value))).toEqual(
          [payload.armLeftDeg, payload.armRightDeg, payload.headTiltDeg],
        );
      } else if (category === 'palette') {
        apply(name);
        const { primary, secondary, swatches } = useStore.getState();
        const colors = payload.colors as RGBA[];
        expect([primary, secondary]).toEqual(colors.slice(0, 2));
        expect(swatches).toEqual(colors);
      }
    }
    await flush();
  });
});

describe('PR #17 enhanced Sub-View zoom, flip, and reference switcher', () => {
  const picks: Array<{ x: number; y: number }> = [];
  let context: CanvasRenderingContext2D;

  beforeEach(() => {
    picks.length = 0;
    context = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: '',
      getImageData: vi.fn((x: number, y: number) => {
        picks.push({ x, y });
        return { data: new Uint8ClampedArray([x, y, 0, 255]) };
      }),
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context);
  });

  async function mountColorTab(innerHeight = 96): Promise<HTMLCanvasElement> {
    mount(createElement(ExStudioDock));
    await flush();
    selectTab('カラー');
    await flush();
    const canvas = host.querySelector<HTMLCanvasElement>('canvas[aria-label="サブビュー参照画像"]')!;
    expect(canvas).not.toBeNull();
    const frame = canvas.parentElement!;
    Object.defineProperties(frame, {
      clientWidth: { value: 160 }, clientHeight: { value: innerHeight },
      clientLeft: { value: 1 }, clientTop: { value: 1 },
    });
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, right: 162, bottom: 98, width: 162, height: 98, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(1, 1, 160, 96));
    return canvas;
  }

  it.each([94, 96])('samples the canvas row inside a 1px border with clientHeight %i', async (height) => {
    const canvas = await mountColorTab(height);
    const frame = canvas.parentElement!;
    expect(frame.style.boxSizing).toBe('content-box');
    frame.style.boxSizing = height === 94 ? 'border-box' : 'content-box';
    vi.mocked(frame.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 162, height + 2));
    clickButton('参照色票');
    act(() => { canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 41, clientY: 91 })); });
    expect(picks[picks.length - 1]).toEqual({ x: 40, y: 90 });
  });

  it('updates transform controls, clamps zoom, switches references, and maps flipped/zoomed eyedropper coordinates', async () => {
    const canvas = await mountColorTab();

    clickButton('参照色票');
    clickButton('参照色票');
    expect(host.textContent).toContain('参照色票 1');
    expect(host.textContent).toContain('参照色票 2');
    clickButton('参照色票 1');
    expect(host.textContent).toContain('サブビュー切替: 参照色票 1');

    clickButton('+');
    expect(host.textContent).toContain('ズーム: 125%');
    expect(canvas.style.transform).toContain('scale(1.25');
    for (let i = 0; i < 20; i += 1) clickButton('+');
    expect(host.textContent).toContain('ズーム: 400%');
    for (let i = 0; i < 30; i += 1) clickButton('-');
    expect(host.textContent).toContain('ズーム: 50%');

    clickButton('リセット');
    expect(host.textContent).toContain('ズーム: 100%');
    expect(canvas.style.transform).toContain('scale(1, 1)');

    clickButton('左右反転');
    expect(canvas.style.transform).toContain('scale(-1, 1)');
    act(() => {
      canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 41, clientY: 25 }));
    });
    expect(picks[picks.length - 1]).toEqual({ x: 120, y: 24 });
    expect(useStore.getState().primary).toEqual({ r: 120, g: 24, b: 0, a: 255 });

    clickButton('リセット');
    for (let i = 0; i < 4; i += 1) clickButton('+');
    expect(host.textContent).toContain('ズーム: 200%');
    vi.mocked(canvas.getBoundingClientRect).mockReturnValue(new DOMRect(-79, -47, 320, 192));
    act(() => {
      canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 41, clientY: 48 }));
    });
    expect(picks[picks.length - 1]).toEqual({ x: 60, y: 47 });
    expect(useStore.getState().primary).toEqual({ r: 60, g: 47, b: 0, a: 255 });
  });

  it('revokes each image Blob URL on load or decode failure and shows a friendly error', async () => {
    const createObjectURL = vi.fn().mockReturnValueOnce('blob:good').mockReturnValueOnce('blob:bad');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    });
    const images: HTMLImageElement[] = [];
    vi.stubGlobal('Image', function () {
      const image = document.createElement('img');
      images.push(image);
      return image;
    });
    vi.mocked(pickFile)
      .mockResolvedValueOnce({ name: 'good.png', buffer: new ArrayBuffer(1) })
      .mockResolvedValueOnce({ name: 'bad.png', buffer: new ArrayBuffer(1) });
    await mountColorTab();

    clickButton('画像読込');
    await flush();
    act(() => { images[0].dispatchEvent(new Event('load')); });
    expect(revokeObjectURL).toHaveBeenNthCalledWith(1, 'blob:good');
    expect(host.textContent).toContain('サブビュー読込: good.png');

    clickButton('画像読込');
    await flush();
    act(() => { images[1].dispatchEvent(new Event('error')); });
    expect(revokeObjectURL).toHaveBeenNthCalledWith(2, 'blob:bad');
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('サブビュー画像を読み込めませんでした');
    expect(host.querySelector('button[aria-pressed="true"]')?.textContent).toBe('good.png');
  });
});
