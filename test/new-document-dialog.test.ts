// ファイル → 新規 のダイアログ: 単位換算・前回値の検証・ドキュメント組み立て・操作。
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../src/App';
import { deserializePaintBook, serializePaintBook } from '../src/io/book';
import { useStore } from '../src/state/store';
import {
  buildNewBook, buildNewDocument, clampMangaLength, convertSize, DEFAULT_MANGA_SETTINGS, DEFAULT_NEW_DOC_FORM,
  estimateLayerMemoryMb, estimateTotalMemoryMb, fromPixels, isOverMemoryLimit, mangaGuideGeometry,
  MAX_TOTAL_MEMORY_MB, NEW_DOC_PRESETS, NEW_DOC_STORAGE_KEY, rasterLayerCount, sanitizeNewDocForm,
  toPixels, type MangaSettings, type NewDocSpec,
} from '../src/ui/new-document-presets';
import { CANCEL_TEXT_INPUT_EVENT } from '../src/ui/StudioShell';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const spec = (patch: Partial<NewDocSpec> = {}): NewDocSpec => ({
  name: 'テスト', widthPx: 4, heightPx: 3, dpi: 350, paperMode: 'white', customPaperColor: '#336699',
  initialLayerKind: 'raster', multiPage: false, pageCount: 1, ...patch,
});

describe('単位換算', () => {
  it('converts print sizes to integer pixels', () => {
    expect([toPixels(210, 'mm', 350), toPixels(297, 'mm', 350)]).toEqual([2894, 4093]);
    expect(toPixels(21, 'cm', 350)).toBe(2894);
    expect(toPixels(2, 'in', 300)).toBe(600);
    expect(toPixels(1920.4, 'px', 72)).toBe(1920);
  });

  it('clamps to 1..8192 and survives broken input', () => {
    expect(toPixels(12_000, 'px', 72)).toBe(8192);
    expect(toPixels(500, 'mm', 600)).toBe(8192);
    expect(toPixels(0.001, 'mm', 72)).toBe(1);
    for (const bad of [NaN, Infinity, -Infinity, 0, -10]) {
      expect(toPixels(bad, 'px', 72), String(bad)).toBe(1);
      expect(toPixels(10, 'mm', bad), `dpi ${bad}`).toBe(1);
    }
  });

  it('rounds px to integers and physical units to two decimals', () => {
    expect(fromPixels(2894.4, 'px', 350)).toBe(2894);
    expect(fromPixels(2894, 'mm', 350)).toBe(210.02);
    expect(fromPixels(2894, 'cm', 350)).toBe(21);
    expect(fromPixels(600, 'in', 300)).toBe(2);
    expect(fromPixels(NaN, 'mm', 350)).toBe(0);
    expect(fromPixels(100, 'mm', 0)).toBe(0);
  });

  it('converts between physical units without going through pixels', () => {
    expect(convertSize(210, 'mm', 'cm', 72)).toBeCloseTo(21, 10);
    expect(convertSize(1, 'in', 'mm', 72)).toBeCloseTo(25.4, 10);
    expect(convertSize(210, 'mm', 'px', 350)).toBe(2894);
    expect(convertSize(NaN, 'mm', 'px', 350)).toBeNaN();
  });

  it('keeps the exact aspect ratio of a B4 manuscript at 350 dpi', () => {
    expect([toPixels(257, 'mm', 350), toPixels(364, 'mm', 350)]).toEqual([3541, 5016]);
  });

  it('estimates one RGBA layer in MB', () => {
    expect(estimateLayerMemoryMb(1024, 1024)).toBe(4);
  });

  it('defines the presets per usage', () => {
    const summary = Object.fromEntries(Object.entries(NEW_DOC_PRESETS).map(([usage, list]) =>
      [usage, list.map((p) => `${p.width}x${p.height}${p.unit}@${p.dpi}${p.multiPage ? `*${p.pageCount}` : ''}`)]));
    expect(summary).toEqual({
      illustration: ['210x297mm@350', '182x257mm@350', '148x210mm@350', '100x148mm@350', '1920x1080px@72',
        '3840x2160px@72', '2048x2048px@350'],
      comic: ['257x364mm@350', '210x297mm@350', '188x263mm@300*2', '154x216mm@300*4', '188x263mm@350'],
      webtoon: ['800x2560px@72', '800x4000px@72', '1600x5120px@72'],
      sns: ['1600x900px@72', '1080x1080px@72', '1080x1350px@72', '1280x720px@72', '1000x1000px@72'],
      animation: ['1920x1080px@144', '1280x720px@144', '3840x2160px@144'],
    });
  });
});

describe('漫画原稿設定', () => {
  const manga = (patch: Partial<MangaSettings> = {}): MangaSettings => ({ ...DEFAULT_MANGA_SETTINGS, ...patch });

  it.each([
    ['manuscript-b4', '商業誌 B4', [182, 257, 5, 150, 220], 'mono'],
    ['manuscript-a4', '商業誌 A4', [148, 210, 5, 120, 180], 'mono'],
    ['doujin-b5', '同人誌 B5', [182, 257, 3, 150, 220], 'mono'],
    ['doujin-a5', '同人誌 A5', [148, 210, 3, 120, 180], 'mono'],
    ['doujin-b5-cover', '同人誌 B5 表紙(カラー)', [182, 257, 3, 150, 220], 'color'],
  ] as const)('defines the %s preset', (id, label, [trimWidth, trimHeight, bleed, innerWidth, innerHeight], color) => {
    const found = NEW_DOC_PRESETS.comic.find((p) => p.id === id)!;
    expect(found.label).toBe(label);
    expect(found.manga).toEqual({
      trimWidth, trimHeight, bleed, innerWidth, innerHeight,
      binding: 'right', startPage: 'left', expressionColor: color,
    });
  });

  it('clamps typed lengths and replaces blank or non-numeric text with the default', () => {
    expect(clampMangaLength('trimWidth', '5')).toBe(10);
    expect(clampMangaLength('innerHeight', '5000')).toBe(1000);
    expect(clampMangaLength('bleed', '-1')).toBe(0);
    expect(clampMangaLength('bleed', '31')).toBe(30);
    expect(clampMangaLength('bleed', '')).toBe(3);
    expect(clampMangaLength('trimHeight', 'abc')).toBe(257);
  });

  // 254 dpi を使うと 1mm = 10px になり、座標を暗算できる。
  it('centres the boxes and draws inner and outer crop marks where the paper has a margin', () => {
    const g = mangaGuideGeometry(2570, 3640, 254, manga({ bleed: 5 }));
    expect(g.bleed).toEqual({ x: 325, y: 485, width: 1920, height: 2670 });
    expect(g.trim).toEqual({ x: 375, y: 535, width: 1820, height: 2570 });
    expect(g.inner).toEqual({ x: 535, y: 720, width: 1500, height: 2200 });
    expect(g.marks).toHaveLength(16);
    expect(g.marks).toContainEqual({ x1: 325, y1: 535, x2: 225, y2: 535 });
    expect(g.marks).toContainEqual({ x1: 325, y1: 485, x2: 225, y2: 485 });
  });

  it('keeps crop marks inside the bleed margin when the paper is exactly the bleed size', () => {
    const g = mangaGuideGeometry(1880, 2630, 254, manga());
    expect(g.bleed).toEqual({ x: 0, y: 0, width: 1880, height: 2630 });
    expect(g.marks).toHaveLength(8);
    expect(g.marks).toContainEqual({ x1: 30, y1: 30, x2: 0, y2: 30 });
    expect(g.marks).toContainEqual({ x1: 1850, y1: 2600, x2: 1850, y2: 2630 });
  });

  it.each(['raster', 'vector'] as const)('adds a locked guide layer above the %s drawing layer', (initialLayerKind) => {
    const doc = buildNewDocument(spec({
      widthPx: 1880, heightPx: 2630, dpi: 254, initialLayerKind, manga: manga(),
    }));
    expect(doc.layers.map((l) => l.name)).toEqual(['用紙', 'レイヤー 1', 'トンボ・枠ガイド（右綴じ）']);
    const guide = doc.layers[2];
    expect([guide.locked, guide.visible, guide.opacity]).toEqual([true, true, 0.75]);
    expect(doc.activeLayerId).toBe(doc.layers[1].id);
    const at = (x: number, y: number) => Array.from(guide.pixels!.slice((y * 1880 + x) * 4, (y * 1880 + x) * 4 + 4));
    const cyan = [0, 168, 232, 255];
    expect(at(0, 1000)).toEqual(cyan); // 裁ち落とし枠
    expect(at(30, 1000)).toEqual(cyan); // 仕上がり枠
    expect(at(190, 1000)).toEqual(cyan); // 基本枠
    expect(at(10, 30)).toEqual(cyan); // トンボ
    expect(at(940, 1315)).toEqual([0, 0, 0, 0]); // 中央は空
  });

  it('gives every page of a manga book its own guide layer', () => {
    const book = buildNewBook(spec({
      widthPx: 188, heightPx: 263, dpi: 25.4, multiPage: true, pageCount: 4, manga: manga(),
    }));
    const guides = book.pages.map((p) => p.layers[p.layers.length - 1]);
    expect(guides.map((l) => l.name)).toEqual(Array(4).fill('トンボ・枠ガイド（右綴じ）'));
    expect(new Set(guides.map((l) => l.pixels)).size).toBe(4);
    expect(() => serializePaintBook(book)).not.toThrow();
  });

  it('clips guides that do not fit the paper instead of failing', () => {
    const doc = buildNewDocument(spec({ widthPx: 40, heightPx: 30, dpi: 72, manga: manga() }));
    expect(doc.layers[doc.layers.length - 1].pixels).toHaveLength(40 * 30 * 4);
  });
});

describe('sanitizeNewDocForm', () => {
  const good = {
    usage: 'comic', name: '原稿', width: 182, height: 257, unit: 'mm', dpi: 600, paperMode: 'custom',
    customPaperColor: '#AABBCC', initialLayerKind: 'vector', multiPage: true, pageCount: 8, mangaGuides: true,
    manga: {
      trimWidth: 148, trimHeight: 210, bleed: 5, innerWidth: 120, innerHeight: 180,
      binding: 'left', startPage: 'right', expressionColor: 'gray',
    },
  };

  it('keeps a valid form, from an object or a JSON string', () => {
    expect(sanitizeNewDocForm(good)).toEqual(good);
    expect(sanitizeNewDocForm(JSON.stringify(good))).toEqual(good);
  });

  it.each(['{not json', '', 'null', '42', null, undefined, 7, []])('falls back to defaults for %j', (raw) => {
    expect(sanitizeNewDocForm(raw)).toEqual(DEFAULT_NEW_DOC_FORM);
  });

  it.each([
    ['usage', 'x'], ['dpi', 0], ['dpi', 2401], ['dpi', NaN], ['dpi', Infinity], ['dpi', '600'],
    ['paperMode', 'red'], ['customPaperColor', '#abc'], ['customPaperColor', '#gggggg'], ['customPaperColor', 'red'],
    ['initialLayerKind', 'text'], ['multiPage', 'yes'], ['pageCount', 0], ['pageCount', 33], ['pageCount', 1.5],
    ['name', 3], ['mangaGuides', 'true'],
  ] as const)('replaces only %s when it is %j', (key, value) => {
    expect(sanitizeNewDocForm({ ...good, [key]: value })).toEqual({ ...good, [key]: DEFAULT_NEW_DOC_FORM[key] });
  });

  it.each([
    ['trimWidth', 9], ['trimHeight', 1001], ['bleed', -1], ['bleed', 31], ['bleed', '5'], ['innerWidth', NaN],
    ['innerHeight', null], ['binding', 'top'], ['startPage', 1], ['expressionColor', 'sepia'],
  ] as const)('replaces only manga.%s when it is %j', (key, value) => {
    expect(sanitizeNewDocForm({ ...good, manga: { ...good.manga, [key]: value } }))
      .toEqual({ ...good, manga: { ...good.manga, [key]: DEFAULT_MANGA_SETTINGS[key] } });
  });

  it.each([undefined, null, 'x', 5, []])('uses the default manga settings when manga is %j', (value) => {
    expect(sanitizeNewDocForm({ ...good, manga: value })).toEqual({ ...good, manga: DEFAULT_MANGA_SETTINGS });
  });

  it.each([['width', NaN], ['width', Infinity], ['height', -1], ['height', 0], ['unit', 'pt']] as const)(
    'replaces width, height and unit together when %s is %j', (key, value) => {
      const { width, height, unit } = DEFAULT_NEW_DOC_FORM;
      expect(sanitizeNewDocForm({ ...good, [key]: value })).toEqual({ ...good, width, height, unit });
    });
});

describe('buildNewDocument', () => {
  it.each([
    ['white', [255, 255, 255, 255]],
    ['black', [0, 0, 0, 255]],
    ['custom', [51, 102, 153, 255]],
  ] as const)('fills the %s paper layer under the drawing layer', (paperMode, rgba) => {
    const doc = buildNewDocument(spec({ paperMode }));
    expect(doc.layers.map((l) => l.name)).toEqual(['用紙', 'レイヤー 1']);
    expect(Array.from(doc.layers[0].pixels!.slice(0, 4))).toEqual(rgba);
    expect(Array.from(doc.layers[0].pixels!.slice(-4))).toEqual(rgba);
    expect(doc.layers[1].pixels!.every((v) => v === 0)).toBe(true);
    expect(doc.activeLayerId).toBe(doc.layers[1].id);
    expect([doc.width, doc.height, doc.dpi, doc.name, doc.selection]).toEqual([4, 3, 350, 'テスト', null]);
  });

  it('has no paper layer when transparent', () => {
    const doc = buildNewDocument(spec({ paperMode: 'transparent' }));
    expect(doc.layers.map((l) => l.name)).toEqual(['レイヤー 1']);
    expect(doc.layers[0].pixels).toHaveLength(4 * 3 * 4);
  });

  it('creates an empty vector drawing layer and falls back to 無題', () => {
    const doc = buildNewDocument(spec({ initialLayerKind: 'vector', name: '  ' }));
    expect(doc.layers[1].vectorData).toEqual({ subpaths: [] });
    expect(doc.layers[1].pixels).toHaveLength(4 * 3 * 4);
    expect(doc.name).toBe('無題');
  });

  it('builds a saveable book whose pages share size, paper and layer kind', () => {
    const book = buildNewBook(spec({ multiPage: true, pageCount: 4, initialLayerKind: 'vector', paperMode: 'black' }));
    expect(book.pages).toHaveLength(4);
    expect(book.activePageId).toBe(book.pages[0].id);
    expect(new Set(book.pages.map((p) => p.id)).size).toBe(4);
    for (const page of book.pages) {
      expect([page.width, page.height, page.dpi]).toEqual([4, 3, 350]);
      expect(page.layers.map((l) => [l.name, Boolean(l.vectorData)])).toEqual([['用紙', false], ['レイヤー 1', true]]);
      expect(Array.from(page.layers[0].pixels!.slice(0, 4))).toEqual([0, 0, 0, 255]);
    }
    expect(book.pages[0].layers[0].pixels).not.toBe(book.pages[1].layers[0].pixels);
    expect(() => serializePaintBook(book)).not.toThrow();
  });

  it('builds one page unless multiPage is on', () => {
    expect(buildNewBook(spec({ multiPage: false, pageCount: 9 })).pages).toHaveLength(1);
    expect(buildNewBook(spec({ multiPage: true, pageCount: 99 })).pages).toHaveLength(32);
  });
});

const LIMIT_ERROR = '合計メモリが上限（256 MB）を超えています。解像度・サイズ・ページ数を下げてください。';

describe('合計メモリの上限', () => {
  it('counts every raster layer of every page', () => {
    expect(MAX_TOTAL_MEMORY_MB).toBe(256);
    expect([rasterLayerCount('transparent', false), rasterLayerCount('white', false), rasterLayerCount('white', true)])
      .toEqual([1, 2, 3]);
    expect(estimateTotalMemoryMb(1024, 1024, 3, 32)).toBe(384);
    expect(isOverMemoryLimit(8192, 8192, 1, 1)).toBe(false); // ちょうど 256 MB
    expect(isOverMemoryLimit(8192, 8192, 1, 2)).toBe(true);
  });

  it.each([
    ['8192px 32 pages', { widthPx: 8192, heightPx: 8192, multiPage: true, pageCount: 32 }],
    ['10000px 32 pages', { widthPx: 10_000, heightPx: 10_000, multiPage: true, pageCount: 32 }],
    ['small pages that only exceed in total', { widthPx: 1024, heightPx: 1024, multiPage: true, pageCount: 32 }],
  ])('refuses %s before allocating', (_, patch) => {
    const big = spec({ ...patch, dpi: 72, manga: DEFAULT_MANGA_SETTINGS });
    expect(() => buildNewBook(big)).toThrow(LIMIT_ERROR);
  });

  it('refuses a single over-limit page in buildNewDocument', () => {
    expect(() => buildNewDocument(spec({ widthPx: 8192, heightPx: 8192 }))).toThrow(LIMIT_ERROR);
  });

  // 実寸で組んで保存まで通す。画素は Base64 で 4/3 倍になる。
  it.each(NEW_DOC_PRESETS.comic.map((p) => [p.label, p] as const))(
    'builds and saves the %s preset at full size', (_, p) => {
      const widthPx = toPixels(p.width, p.unit, p.dpi);
      const heightPx = toPixels(p.height, p.unit, p.dpi);
      const pageCount = p.pageCount ?? 1;
      const totalMb = estimateTotalMemoryMb(widthPx, heightPx, rasterLayerCount('white', true), pageCount);
      expect(totalMb).toBeLessThan(MAX_TOTAL_MEMORY_MB);
      const book = buildNewBook(spec({
        widthPx, heightPx, dpi: p.dpi, multiPage: Boolean(p.multiPage), pageCount, manga: p.manga,
      }));
      expect(book.pages).toHaveLength(pageCount);
      const length = serializePaintBook(book).length;
      expect(length).toBeGreaterThan((totalMb * 1024 * 1024 * 4) / 3);
      expect(length).toBeLessThan(2 ** 29 - 24);
    }, 120_000);
});

describe('漫画原稿の表現色・綴じ・開始ページ', () => {
  // 25.4 dpi で 1mm = 1px。裁ち落とし枠は x=0 と 187、仕上がり枠は x=3、ノドの帯は幅 3px。
  const build = (patch: Partial<MangaSettings>, pageCount = 4) => buildNewBook(spec({
    name: '原稿', widthPx: 188, heightPx: 263, dpi: 25.4, multiPage: pageCount > 1, pageCount,
    manga: { ...DEFAULT_MANGA_SETTINGS, ...patch },
  }));
  const spine = (page: ReturnType<typeof build>['pages'][number]) => {
    const pixels = page.layers[2].pixels!;
    const opaque = (x: number) => pixels[(100 * page.width + x) * 4 + 3] === 255;
    return [opaque(1) && 'left', opaque(page.width - 2) && 'right'].filter(Boolean).join();
  };

  it.each([['mono', 'monochrome'], ['gray', 'gray'], ['color', 'color']] as const)(
    'sets %s on the drawing layer of every page and keeps it through saving', (expressionColor, expected) => {
      const restored = deserializePaintBook(serializePaintBook(build({ expressionColor })));
      for (const page of restored.pages) {
        expect(page.layers.map((l) => l.expressionColor)).toEqual([undefined, expected, undefined]);
      }
    });

  it.each([
    ['right', 'left', '右綴じ', ['1P（左）', '2P（右）', '3P（左）', '4P（右）'], ['right', 'left', 'right', 'left']],
    ['right', 'right', '右綴じ', ['1P（右）', '2P（左）', '3P（右）', '4P（左）'], ['left', 'right', 'left', 'right']],
    ['left', 'left', '左綴じ', ['1P（左）', '2P（右）', '3P（左）', '4P（右）'], ['right', 'left', 'right', 'left']],
    ['left', 'right', '左綴じ', ['1P（右）', '2P（左）', '3P（右）', '4P（左）'], ['left', 'right', 'left', 'right']],
  ] as const)('reflects %s binding starting on the %s', (binding, startPage, label, names, sides) => {
    const book = build({ binding, startPage });
    expect(book.name).toBe('原稿');
    expect(book.pages.map((p) => p.name)).toEqual(names);
    expect(book.pages.map((p) => p.layers[2].name)).toEqual(Array(4).fill(`トンボ・枠ガイド（${label}）`));
    expect(book.pages.map(spine)).toEqual(sides);
  });

  it('keeps the typed name on a single manuscript page', () => {
    const book = build({}, 1);
    expect([book.name, book.pages[0].name]).toEqual(['原稿', '原稿']);
  });

  it.each([[72, 1], [350, 2], [600, 4], [2400, 4]])('draws %i dpi guides %i px thick', (dpi, thickness) => {
    const doc = buildNewDocument(spec({ widthPx: 1000, heightPx: 1000, dpi, manga: {
      ...DEFAULT_MANGA_SETTINGS, trimWidth: 10, trimHeight: 10, bleed: 0, innerWidth: 10, innerHeight: 10,
    } }));
    const size = Math.round((10 * dpi) / 25.4);
    const left = Math.round((1000 - size) / 2);
    const top = Math.round((1000 - size) / 2);
    const pixels = doc.layers[2].pixels!;
    let run = 0;
    while (pixels[((top + Math.floor(size / 2)) * 1000 + left + run) * 4 + 3] === 255) run++;
    expect(run).toBe(thickness);
  });
});

describe('NewDocumentDialog', () => {
  let host: HTMLDivElement;
  let root: Root;

  const flush = (ms = 0) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
  const until = (check: () => void) => vi.waitFor(async () => { await flush(); check(); }, { timeout: 10_000 });
  const dialog = () => document.querySelector<HTMLElement>('.new-doc-dialog');
  const q = <T extends Element = HTMLButtonElement>(selector: string) => dialog()!.querySelector<T>(selector)!;
  const field = (name: string) => q<HTMLInputElement>(`[name="${name}"]`);
  const readout = (key: string) => q<HTMLElement>(`[data-readout="${key}"]`).textContent;
  const submitButton = () => q('button[type="submit"]');
  const fileSummary = () => Array.from(host.querySelectorAll('summary')).find((s) => s.textContent!.includes('ファイル'))!;
  const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
  const type = (el: HTMLInputElement | HTMLSelectElement, value: string) => act(() => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
  const press = (key: string, init: KeyboardEventInit = {}, target: EventTarget = document.activeElement ?? document.body) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    act(() => { target.dispatchEvent(event); });
    act(() => { target.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, ...init })); });
    return event;
  };

  async function open() {
    const item = Array.from(fileSummary().parentElement!.querySelectorAll('button'))
      .find((b) => b.textContent === '新規')!;
    act(() => { fileSummary().focus(); });
    click(item);
    await until(() => expect(dialog()).not.toBeNull());
  }

  async function submit() {
    click(submitButton());
    await until(() => expect(dialog()).toBeNull());
  }

  beforeEach(async () => {
    const context = new Proxy({} as Record<string | symbol, unknown>, {
      get: (target, key) => (target[key] ??= vi.fn()),
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
    localStorage.clear();
    const store = useStore.getState();
    store.newDocument(40, 20, 'before');
    store.setTool('brush');
    store.setPrimary({ r: 0, g: 0, b: 0, a: 255 });
    store.setSecondary({ r: 255, g: 255, b: 255, a: 255 });
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    act(() => root.render(createElement(App)));
    await until(() => expect(fileSummary()).toBeDefined());
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('opens from ファイル → 新規 as a labelled modal without replacing the document', async () => {
    const before = useStore.getState().doc;
    await open();
    expect(dialog()!.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog()!.getAttribute('aria-labelledby')!)!.textContent).toBe('新規作成');
    expect(document.activeElement).toBe(field('fileName'));
    expect(fileSummary().parentElement).not.toHaveProperty('open', true);
    expect(useStore.getState().doc).toBe(before);
  });

  it('switches usage tabs with click and arrow keys', async () => {
    await open();
    const selected = () => q('[role="tab"][aria-selected="true"]').textContent;
    expect(dialog()!.querySelectorAll('[role="tab"]')).toHaveLength(5);
    click(q('[data-usage="comic"]'));
    expect(selected()).toBe('コミック');
    expect(q('[role="tabpanel"]').textContent).toContain('同人誌 B5');
    act(() => q('[data-usage="comic"]').focus());
    press('ArrowRight');
    expect(selected()).toBe('Webtoon');
    expect(document.activeElement).toBe(q('[data-usage="webtoon"]'));
    press('End');
    expect(selected()).toBe('アニメーション');
  });

  it('applies a preset and converts units without drifting', async () => {
    await open();
    click(q('[data-preset="a4"]'));
    expect(q('[data-preset="a4"]').getAttribute('aria-pressed')).toBe('true');
    expect(readout('size')).toBe('2894 × 4093 px');
    expect(readout('dpi')).toBe('350 dpi');
    expect(field('fileName').value).toBe('イラスト');
    const size = () => [field('width').value, field('height').value];
    expect(size()).toEqual(['210', '297']);
    type(field('unit'), 'px');
    expect(size()).toEqual(['2894', '4093']);
    type(field('unit'), 'cm');
    expect(size()).toEqual(['21', '29.7']);
    type(field('unit'), 'mm');
    expect(size()).toEqual(['210', '297']);
    expect(readout('size')).toBe('2894 × 4093 px');
  });

  it('keeps a hand-typed file name when a preset is applied', async () => {
    await open();
    type(field('fileName'), '表紙');
    click(q('[data-preset="b5"]'));
    expect(field('fileName').value).toBe('表紙');
  });

  it('keeps the physical size in mm and the pixel size in px when dpi changes', async () => {
    await open();
    click(q('[data-preset="a4"]'));
    click(q('[data-dpi="600"]'));
    expect(field('width').value).toBe('210');
    expect(readout('size')).toBe('4961 × 7016 px');
    type(field('unit'), 'px');
    click(q('[data-dpi="72"]'));
    expect(readout('size')).toBe('4961 × 7016 px');
  });

  it('swaps orientation and shows the exact aspect ratio in the preview', async () => {
    await open();
    click(q('[data-preset="a4"]'));
    click(q('[aria-label="縦横を入れ替え"]'));
    expect(readout('size')).toBe('4093 × 2894 px');
    expect(q<SVGElement>('svg.new-doc-canvas').getAttribute('viewBox')).toBe('0 0 4093 2894');
  });

  it('creates a transparent vector document at the chosen size and dpi', async () => {
    await open();
    type(field('width'), '30');
    type(field('height'), '10');
    type(field('dpi'), '144');
    click(q('[data-value="transparent"]'));
    expect(dialog()!.querySelector('svg.new-doc-canvas pattern')).not.toBeNull();
    click(q('[data-value="vector"]'));
    await submit();
    const { doc, project } = useStore.getState();
    expect([doc.width, doc.height, doc.dpi]).toEqual([30, 10, 144]);
    expect(doc.layers.map((l) => l.name)).toEqual(['レイヤー 1']);
    expect(doc.layers[0].vectorData).toEqual({ subpaths: [] });
    expect(project.pages).toHaveLength(1);
  });

  it('creates custom-coloured paper', async () => {
    await open();
    expect(dialog()!.querySelector('input[type="color"]')).toBeNull();
    click(q('[data-value="custom"]'));
    type(field('paperColor'), '#102030');
    type(field('width'), '8');
    type(field('height'), '8');
    await submit();
    expect(Array.from(useStore.getState().doc.layers[0].pixels!.slice(0, 4))).toEqual([16, 32, 48, 255]);
  });

  it('creates a multi-page comic with page 1 active', async () => {
    await open();
    click(q('[data-usage="comic"]'));
    click(q('[data-preset="doujin-a5"]'));
    expect(field('multiPage').checked).toBe(true);
    expect(field('pageCount').value).toBe('4');
    type(field('dpi'), '30');
    await submit();
    const { doc, project } = useStore.getState();
    expect(project.pages).toHaveLength(4);
    expect(project.activePageId).toBe(project.pages[0].id);
    expect(doc).toBe(project.pages[0]);
    expect(new Set(project.pages.map((p) => `${p.width}x${p.height}@${p.dpi}`))).toEqual(new Set(['182x255@30']));
    for (const page of project.pages) {
      expect(page.layers.map((l) => l.name)).toEqual(['用紙', 'レイヤー 1', 'トンボ・枠ガイド（右綴じ）']);
      expect(page.layers[2].pixels!.some((v) => v !== 0)).toBe(true);
      expect(page.activeLayerId).toBe(page.layers[1].id);
    }
  });

  it('warns about large and clamped sizes', async () => {
    await open();
    expect(dialog()!.querySelector('[data-warning]')).toBeNull();
    click(q('[data-usage="comic"]'));
    click(q('[data-preset="manuscript-b4"]'));
    expect(readout('size')).toBe('3541 × 5016 px');
    expect(q('[data-warning="large"]')).not.toBeNull();
    expect(dialog()!.querySelector('[data-warning="clamped"]')).toBeNull();
    type(field('height'), '600');
    expect(readout('size')).toBe('3541 × 8192 px');
    expect(q('[data-warning="clamped"]').textContent).toContain('8192');
  });

  const guides = (kind: string) => Array.from(dialog()!.querySelectorAll(`[data-guide="${kind}"]`));
  const choice = (group: string, value: string) => q(`[aria-label="${group}"] [data-value="${value}"]`);

  it('fills the manuscript settings from each comic preset', async () => {
    await open();
    click(q('[data-usage="comic"]'));
    for (const preset of NEW_DOC_PRESETS.comic) {
      click(q(`[data-preset="${preset.id}"]`));
      expect(field('mangaGuides').checked, preset.id).toBe(true);
      expect(Array.from(dialog()!.querySelectorAll('[data-preset][aria-pressed="true"]'))
        .map((el) => el.getAttribute('data-preset'))).toEqual([preset.id]);
      expect(readout('trim')).toBe(`${preset.manga!.trimWidth} × ${preset.manga!.trimHeight} mm`);
      expect(readout('bleed')).toBe(`${preset.manga!.bleed} mm`);
      expect(readout('binding')).toBe('右綴じ・開始 左から');
      expect(readout('expression')).toBe(preset.id === 'doujin-b5-cover' ? 'カラー' : 'モノクロ');
      expect(dialog()!.querySelector('[data-warning="guides"]')).toBeNull();
    }
  });

  it('toggles and edits the manuscript settings with a live preview', async () => {
    await open();
    expect(field('mangaGuides').checked).toBe(false);
    expect(field('trimWidth')).toBeNull();
    expect(guides('trim')).toHaveLength(0);

    click(q('[data-usage="comic"]'));
    click(q('[data-preset="manuscript-b4"]'));
    expect([guides('bleed'), guides('trim'), guides('inner'), guides('mark')].map((g) => g.length))
      .toEqual([1, 1, 1, 16]);
    expect(guides('bleed')[0].getAttribute('stroke-dasharray')).not.toBeNull();
    expect(guides('spine')[0].getAttribute('x')).not.toBe('0');
    expect(guides('binding-label')[0].textContent).toBe('右綴じ');

    const trimBefore = guides('trim')[0].getAttribute('width');
    type(field('trimWidth'), '100');
    expect(guides('trim')[0].getAttribute('width')).not.toBe(trimBefore);
    expect(q('[data-preset="manuscript-b4"]').getAttribute('aria-pressed')).toBe('false');
    type(field('trimHeight'), '200');
    type(field('innerWidth'), '80');
    type(field('innerHeight'), '160');
    expect(readout('trim')).toBe('100 × 200 mm');
    expect(guides('inner')[0].getAttribute('width')).toBe(String(Math.round((80 * 350) / 25.4)));

    click(q('[data-bleed="3"]'));
    expect(field('bleed').value).toBe('3');
    type(field('bleed'), '99');
    expect(readout('bleed')).toBe('30 mm');
    act(() => { field('bleed').focus(); field('bleed').blur(); });
    expect(field('bleed').value).toBe('30');

    click(choice('綴じ位置', 'left'));
    click(choice('開始ページ', 'right'));
    click(choice('基本表現色', 'gray'));
    expect(readout('binding')).toBe('左綴じ・開始 右から');
    expect(readout('expression')).toBe('グレー');
    expect(guides('spine')[0].getAttribute('x')).toBe('0');
    expect(guides('binding-label')[0].textContent).toBe('左綴じ');

    click(field('mangaGuides'));
    expect(field('trimWidth')).toBeNull();
    expect(guides('trim')).toHaveLength(0);
    expect(dialog()!.querySelector('[data-readout="trim"]')).toBeNull();
  });

  it('turns manuscript guides off when a non-manga preset is chosen', async () => {
    await open();
    click(q('[data-usage="comic"]'));
    click(q('[data-preset="doujin-b5"]'));
    click(q('[data-usage="sns"]'));
    click(q('[data-preset="icon"]'));
    expect(field('mangaGuides').checked).toBe(false);
  });

  it('can be switched on for any usage and warns when the guides do not fit', async () => {
    await open();
    click(field('mangaGuides'));
    expect(dialog()!.querySelector('[data-warning="guides"]')).toBeNull(); // 1920×1080 px には収まる
    type(field('width'), '40');
    type(field('height'), '30');
    expect(q('[data-warning="guides"]')).not.toBeNull();
    await submit();
    expect(useStore.getState().doc.layers.map((l) => l.name)).toEqual(['用紙', 'レイヤー 1', 'トンボ・枠ガイド（右綴じ）']);
  });

  it('swaps the manuscript boxes together with the paper', async () => {
    await open();
    click(q('[data-usage="comic"]'));
    click(q('[data-preset="doujin-b5"]'));
    click(q('[aria-label="縦横を入れ替え"]'));
    expect(readout('trim')).toBe('257 × 182 mm');
    expect([field('innerWidth').value, field('innerHeight').value]).toEqual(['220', '150']);
    expect(dialog()!.querySelector('[data-warning="guides"]')).toBeNull();
  });

  it('creates a manga document and remembers its manuscript settings', async () => {
    await open();
    click(q('[data-usage="comic"]'));
    click(q('[data-preset="doujin-b5-cover"]'));
    type(field('dpi'), '30');
    click(choice('綴じ位置', 'left'));
    await submit();
    const { doc } = useStore.getState();
    expect(doc.layers.map((l) => [l.name, l.locked])).toEqual(
      [['用紙', false], ['レイヤー 1', false], ['トンボ・枠ガイド（左綴じ）', true]]);
    expect(doc.activeLayerId).toBe(doc.layers[1].id);
    expect(doc.layers[2].pixels!.some((v) => v !== 0)).toBe(true);
    expect(JSON.parse(localStorage.getItem(NEW_DOC_STORAGE_KEY)!)).toMatchObject({
      mangaGuides: true, manga: { trimWidth: 182, bleed: 3, binding: 'left', expressionColor: 'color' },
    });
    await open();
    expect(field('mangaGuides').checked).toBe(true);
    expect(readout('binding')).toBe('左綴じ・開始 左から');
  });

  it('opens with safe manuscript values when the stored ones are corrupt', async () => {
    localStorage.setItem(NEW_DOC_STORAGE_KEY, JSON.stringify({
      ...DEFAULT_NEW_DOC_FORM, mangaGuides: true,
      manga: { trimWidth: 'wide', trimHeight: -5, bleed: 400, binding: 'up', expressionColor: null },
    }));
    await open();
    expect([field('trimWidth').value, field('trimHeight').value, field('bleed').value]).toEqual(['182', '257', '3']);
    expect(readout('binding')).toBe('右綴じ・開始 左から');
    expect(readout('expression')).toBe('モノクロ');
  });

  it('blocks creation while a value is invalid', async () => {
    await open();
    type(field('width'), '');
    expect(submitButton().disabled).toBe(true);
    expect(field('width').getAttribute('aria-invalid')).toBe('true');
    expect(readout('size')).toBe('---');
    type(field('width'), '100');
    type(field('dpi'), '0');
    expect(submitButton().disabled).toBe(true);
    type(field('dpi'), '72');
    click(field('multiPage'));
    type(field('pageCount'), '1');
    expect(submitButton().disabled).toBe(true);
    type(field('pageCount'), '2');
    expect(submitButton().disabled).toBe(false);
  });

  it('closes on Escape without creating, returns focus and leaves background layers alone', async () => {
    const before = useStore.getState().doc;
    const cancelled = vi.fn();
    window.addEventListener(CANCEL_TEXT_INPUT_EVENT, cancelled);
    const behind = document.body.appendChild(document.createElement('form'));
    behind.className = 'canvas-text-popover';
    await open();
    const event = press('Escape');
    expect(event.defaultPrevented).toBe(true);
    expect(dialog()).toBeNull();
    expect(cancelled).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(fileSummary());
    expect(useStore.getState().doc).toBe(before);
    expect(localStorage.getItem(NEW_DOC_STORAGE_KEY)).toBeNull();
    behind.remove();
    window.removeEventListener(CANCEL_TEXT_INPUT_EVENT, cancelled);
  });

  it('blocks global shortcuts while open', async () => {
    const state = () => useStore.getState();
    const colours = () => [state().primary.r, state().secondary.r];
    // 陽性対照: 閉じている間は効く(ShortcutService は遅延読込)。
    await vi.waitFor(async () => {
      await flush();
      press('e', {}, document.body);
      expect(state().tool).toBe('eraser');
    });
    act(() => state().setTool('brush'));

    await open();
    act(() => submitButton().focus());
    press('e');
    press('a', { ctrlKey: true });
    press('x');
    press('e', {}, document.body);
    press('x', {}, document.body);
    expect(state().tool).toBe('brush');
    expect(state().doc.selection).toBeNull();
    expect(colours()).toEqual([0, 255]);
    expect(press('o', { ctrlKey: true }).defaultPrevented).toBe(true);

    click(q('[data-action="cancel"]'));
    press('x', {}, document.body);
    expect(colours()).toEqual([255, 0]);
    press('a', { ctrlKey: true }, document.body);
    expect(state().doc.selection).not.toBeNull();
  });

  it('traps Tab inside the dialog', async () => {
    await open();
    const first = q('[role="tab"][aria-selected="true"]');
    act(() => submitButton().focus());
    press('Tab');
    expect(document.activeElement).toBe(first);
    press('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(submitButton());
  });

  it('closes on a backdrop press and click, not on a drag that started inside', async () => {
    await open();
    const backdrop = document.querySelector('.new-doc-backdrop')!;
    const fire = (target: Element, kind: string) => act(() => {
      target.dispatchEvent(new MouseEvent(kind, { bubbles: true, cancelable: true }));
    });
    fire(field('fileName'), 'pointerdown');
    fire(backdrop, 'click');
    expect(dialog()).not.toBeNull();
    fire(backdrop, 'pointerdown');
    fire(field('fileName'), 'pointerup');
    fire(backdrop, 'click');
    expect(dialog()).not.toBeNull();
    fire(backdrop, 'pointerdown');
    fire(backdrop, 'pointerup');
    fire(backdrop, 'click');
    expect(dialog()).toBeNull();
  });

  it('remembers the last created settings', async () => {
    await open();
    click(q('[data-usage="sns"]'));
    click(q('[data-preset="icon"]'));
    type(field('width'), '12');
    type(field('height'), '16');
    click(q('[data-value="black"]'));
    await submit();
    expect(JSON.parse(localStorage.getItem(NEW_DOC_STORAGE_KEY)!)).toMatchObject({
      usage: 'sns', width: 12, height: 16, unit: 'px', dpi: 72, paperMode: 'black', multiPage: false,
    });
    await open();
    expect(q('[role="tab"][aria-selected="true"]').textContent).toBe('SNS');
    expect([field('width').value, field('height').value]).toEqual(['12', '16']);
    expect(q('[data-value="black"]').getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps the pixel size across sessions when it was saved in another unit', async () => {
    await open();
    type(field('width'), '1921');
    type(field('dpi'), '600');
    type(field('unit'), 'cm');
    // 表示は 8.13 cm だが、その丸め値を保存すると次回は 1920 px になる。
    expect(field('width').value).toBe('8.13');
    await submit();
    expect(useStore.getState().doc.width).toBe(1921);
    await open();
    expect(field('unit').value).toBe('cm');
    expect(readout('size')).toBe('1921 × 1080 px');
  });

  it('shows an alert and disables 作成 while the total memory is over the limit', async () => {
    const before = useStore.getState().doc;
    await open();
    const alert = () => dialog()!.querySelector('[role="alert"]')?.textContent;
    type(field('width'), '10000');
    type(field('height'), '10000');
    click(field('mangaGuides'));
    click(field('multiPage'));
    type(field('pageCount'), '32');
    expect(alert()).toBe(LIMIT_ERROR);
    expect(submitButton().disabled).toBe(true);
    // ボタンを経由しない送信でも作らない。
    await act(async () => {
      q<HTMLFormElement>('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(dialog()).not.toBeNull();
    expect(useStore.getState().doc).toBe(before);
    type(field('width'), '100');
    type(field('height'), '100');
    expect(alert()).toBeUndefined();
    expect(submitButton().disabled).toBe(false);
  });

  it('stays open and keeps the stored values when the document is not applied', async () => {
    const stored = JSON.stringify(DEFAULT_NEW_DOC_FORM);
    localStorage.setItem(NEW_DOC_STORAGE_KEY, stored);
    const original = useStore.getState().loadDocumentAsync;
    const load = vi.fn().mockResolvedValue(false);
    useStore.setState({ loadDocumentAsync: load });
    try {
      await open();
      type(field('width'), '12');
      click(submitButton());
      await until(() => expect(dialog()?.querySelector('[role="alert"]')?.textContent)
        .toBe('ドキュメントの作成を適用できませんでした。'));
      expect(load).toHaveBeenCalledTimes(1);
      expect(localStorage.getItem(NEW_DOC_STORAGE_KEY)).toBe(stored);
    } finally {
      useStore.setState({ loadDocumentAsync: original });
    }
  });

  /** 幅を後から狭められる matchMedia で App を描き直し、EX ドックを開く。 */
  async function openDockOnResizableViewport() {
    let narrow = false;
    const listeners = new Set<() => void>();
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() { return narrow && !query.includes('min-width'); },
      addEventListener: (_: string, listener: () => void) => { listeners.add(listener); },
      removeEventListener: (_: string, listener: () => void) => { listeners.delete(listener); },
    }));
    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(createElement(App)));
    await until(() => expect(host.querySelector('.ex-toggle')).not.toBeNull());
    click(host.querySelector('.ex-toggle')!);
    await until(() => expect(host.querySelector('.ex-dock-close')).not.toBeNull());
    return () => act(() => { narrow = true; listeners.forEach((listener) => listener()); });
  }

  it('moves focus to the dock close button when narrowing without a dialog', async () => {
    try {
      const shrink = await openDockOnResizableViewport();
      act(() => { fileSummary().focus(); });
      shrink();
      await until(() => expect(document.activeElement).toBe(host.querySelector('.ex-dock-close')));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps focus in the dialog when the viewport narrows or the dock closes behind it', async () => {
    try {
      const shrink = await openDockOnResizableViewport();
      await open();
      shrink();
      await flush(20);
      expect(host.querySelector('.ex-dock-backdrop')).not.toBeNull();
      expect(document.activeElement).toBe(field('fileName'));
      click(host.querySelector('.ex-dock-backdrop')!);
      await flush(20);
      expect(host.querySelector('.ex-dock-backdrop')).toBeNull();
      expect(document.activeElement).toBe(field('fileName'));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('opens with defaults when the stored value is corrupt', async () => {
    localStorage.setItem(NEW_DOC_STORAGE_KEY, '{broken');
    await open();
    expect([field('width').value, field('height').value, field('dpi').value]).toEqual(['1920', '1080', '72']);
  });
});
