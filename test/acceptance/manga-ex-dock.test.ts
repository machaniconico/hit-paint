// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDocument } from '../../src/core/document';
import { composite } from '../../src/core/compositor';
import * as spreadModule from '../../src/domain/manga/spread';
import { createPaintBook } from '../../src/io/book';
import { downloadBlob } from '../../src/io/files';
import { exportStreamingPdf } from '../../src/io/pdf';
import { useStore } from '../../src/state/store';
import type { PaintDocument } from '../../src/types';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';

vi.mock('../../src/io/files', async (original) => ({
  ...(await original<typeof import('../../src/io/files')>()),
  downloadBlob: vi.fn(),
}));

vi.mock('../../src/io/pdf', async (original) => {
  const pdf = await original<typeof import('../../src/io/pdf')>();
  return { ...pdf, exportStreamingPdf: vi.fn(pdf.exportStreamingPdf) };
});

const RED = [220, 25, 40, 255];
const BLUE = [20, 65, 215, 255];
const GREEN = [35, 180, 80, 255];

function page(name: string, width: number, height: number, dpi: number, color: number[]) {
  const doc = createDocument(width, height, name, dpi);
  const pixels = doc.layers[0].pixels!;
  for (let offset = 0; offset < pixels.length; offset += 4) pixels.set(color, offset);
  return doc;
}

function pixel(pixels: Uint8ClampedArray, width: number, x: number, y: number) {
  const offset = (y * width + x) * 4;
  return Array.from(pixels.subarray(offset, offset + 4));
}

describe('Manga EX dock · 作品/コマ', () => {
  let container: HTMLDivElement;
  let root: Root;

  const button = (label: string) => {
    const element = Array.from(container.querySelectorAll('button')).find((item) => item.textContent === label);
    if (!element) throw new Error(`Button missing: ${label}`);
    return element;
  };

  const control = <T extends HTMLInputElement | HTMLSelectElement>(label: string) => {
    const element = Array.from(container.querySelectorAll('label')).find((item) =>
      item.textContent?.trim() === label || item.querySelector('[aria-label]')?.getAttribute('aria-label') === label
      || item.querySelector('span')?.textContent === label,
    )?.querySelector<T>('input, select');
    if (!element) throw new Error(`Control missing: ${label}`);
    return element;
  };

  const click = async (label: string) => {
    await act(async () => {
      button(label).click();
      await vi.dynamicImportSettled();
    });
  };

  const change = (label: string, value: string) => act(() => {
    const element = control(label);
    const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLSelectElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLInputElement ? 'input' : 'change', { bubbles: true }));
  });

  const blur = (label: string) => act(() => {
    const input = control<HTMLInputElement>(label);
    input.focus();
    input.blur();
  });

  const toggle = (label: string) => act(() => control<HTMLInputElement>(label).click());
  const status = () => container.querySelector('[role="status"]')?.textContent;
  const panelLayer = () => useStore.getState().doc.layers.find((layer) => layer.role === 'panel-folder')!;

  const load = async (pages: PaintDocument[], active = 0) => {
    const book = { ...createPaintBook(pages[0]), pages, activePageId: pages[active].id };
    await act(async () => { await useStore.getState().loadDocumentAsync(Promise.resolve(book)); });
  };

  const mountDock = async () => {
    root = createRoot(container);
    await act(async () => {
      root.render(createElement(ExStudioDock));
      await vi.dynamicImportSettled();
    });
    await click('作品/コマ');
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useStore.getState().loadDocument(createDocument(192, 240));
    container = document.createElement('div');
    document.body.appendChild(container);
    await mountDock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('disables unavailable actions on one portrait page and exposes print defaults', () => {
    expect(button('隣接2Pを見開き結合').disabled).toBe(true);
    expect(button('見開きを2Pに分割').disabled).toBe(true);
    expect(button('コマをナイフ分割').disabled).toBe(true);
    expect(control('綴じ方向').value).toBe('rtl');
    expect(control('ノド幅 (mm)').value).toBe('0');
    expect(control('断ち切り (mm)').value).toBe('3');
    expect(control<HTMLInputElement>('トンボ出力').checked).toBe(true);
    expect(control<HTMLInputElement>('見開きPDFモード').checked).toBe(false);
  });

  it.each(['隣接2Pを見開き結合', '印刷PDF (CMYK) 書出'])('rejects oversized mixed-DPI spreads before allocation in %s', async (action) => {
    const pages = [createDocument(2000, 2000, '一', 72), createDocument(10, 10, '二', 600)];
    await load(pages);
    if (action === '印刷PDF (CMYK) 書出') toggle('見開きPDFモード');
    // Keep a regression from allocating the 16677 × 16667 RGBA buffer in the test runner.
    const merge = vi.spyOn(spreadModule, 'mergePagesToSpread').mockImplementation(() => {
      throw new Error('Unexpected spread allocation');
    });

    await click(action);
    expect(merge.mock.calls.length).toBe(0);
    expect(status()).toContain('見開きの寸法が上限を超えています');
    expect(useStore.getState().project.pages).toEqual(pages);
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it.each([
    { binding: 'rtl', left: BLUE, right: RED, active: 0 },
    { binding: 'ltr', left: RED, right: BLUE, active: 1 },
  ])('restores $binding spread dimensions, DPI and reading order after remounting the dock', async ({ binding, left, right, active }) => {
    const first = page('一', 40, 60, 254, RED);
    const second = page('二', 22, 32, 127, BLUE);
    await load([first, second], active);
    change('綴じ方向', binding);
    change('ノド幅 (mm)', '2');

    await click('隣接2Pを見開き結合');
    expect(status()).toContain('見開きを作品の末尾に追加');
    const spread = useStore.getState().doc;
    expect([spread.width, spread.height, spread.dpi]).toEqual([104, 64, 254]);
    expect(useStore.getState().project.pages.map(({ id }) => id)).toEqual([first.id, second.id, spread.id]);
    const rgba = composite(spread).data;
    expect(pixel(rgba, spread.width, 2, 10)).toEqual(left);
    expect(pixel(rgba, spread.width, 52, 10)).toEqual([0, 0, 0, 0]);
    expect(pixel(rgba, spread.width, 100, 10)).toEqual(right);

    act(() => root.unmount());
    await mountDock();
    change('綴じ方向', binding === 'rtl' ? 'ltr' : 'rtl');
    change('ノド幅 (mm)', '0');
    await click('見開きを2Pに分割');
    expect(status()).toContain('読順の2ページに分割');
    const { doc, project: { pages } } = useStore.getState();
    expect(pages).toHaveLength(5);
    expect(pages.slice(0, 3).map(({ id }) => id)).toEqual([first.id, second.id, spread.id]);
    const [, , , splitFirst, splitSecond] = pages;
    expect(splitFirst).toMatchObject({ name: '一', width: 40, height: 60, dpi: 254 });
    expect(splitSecond).toMatchObject({ name: '二', width: 22, height: 32, dpi: 127 });
    expect(doc.id).toBe(splitFirst.id);
    expect(composite(splitFirst).data).toEqual(composite(first).data);
    expect(composite(splitSecond).data).toEqual(composite(second).data);
  });

  it('splits an unrecorded odd-width page at the center in the selected reading order', async () => {
    const spread = page('横長', 11, 6, 72, BLUE);
    for (let y = 0; y < spread.height; y += 1) {
      for (let x = 5; x < spread.width; x += 1) spread.layers[0].pixels!.set(RED, (y * spread.width + x) * 4);
    }
    await load([spread]);
    await click('見開きを2Pに分割');
    const [, right, left] = useStore.getState().project.pages;
    expect([right.width, left.width]).toEqual([6, 5]);
    expect(pixel(composite(right).data, right.width, 0, 0)).toEqual(RED);
    expect(pixel(composite(left).data, left.width, 0, 0)).toEqual(BLUE);
  });

  it('appends split pages and preserves the landscape source layers and undo history', async () => {
    const landscape = page('横長の原稿', 1280, 720, 254, BLUE);
    const nextPage = createDocument(20, 30);
    await load([landscape, nextPage]);
    await click('コマ枠を自動生成');
    act(() => {
      const state = useStore.getState();
      state.setLayerProps(landscape.layers[0].id, { visible: false });
      state.createTextLayerAt(16, 16, 'Dialog');
    });
    const source = useStore.getState().doc;
    expect(source.layers).toHaveLength(4);
    expect(source.layers[0].visible).toBe(false);
    expect(source.layers[2].vectorData?.subpaths.length).toBeGreaterThan(0);
    expect(source.layers[3].textData?.text).toBe('Dialog');

    await click('見開きを2Pに分割');
    expect(status()).toContain('元のページは保持しました');
    const { doc, project: { pages } } = useStore.getState();
    expect(pages).toHaveLength(4);
    expect(pages[0]).toBe(source);
    expect(pages[1]).toBe(nextPage);
    for (const splitPage of pages.slice(2)) {
      expect(splitPage).toMatchObject({ width: 640, height: 720, dpi: 254 });
      expect(splitPage.layers).toHaveLength(1);
      expect(pixel(splitPage.layers[0].pixels!, splitPage.width, 0, 0)).toEqual([0, 0, 0, 0]);
    }
    expect(doc.id).toBe(pages[2].id);

    act(() => { useStore.getState().selectPage(source.id); });
    expect(useStore.getState().doc.layers).toBe(source.layers);
    act(() => { useStore.getState().undo(); });
    expect(useStore.getState().doc.layers.map(({ id }) => id)).toEqual(source.layers.slice(0, -1).map(({ id }) => id));
  });

  it('disables splitting a recorded spread resized to one pixel wide', async () => {
    await load([createDocument(20, 30), createDocument(20, 30)]);
    await click('隣接2Pを見開き結合');
    expect(button('見開きを2Pに分割').disabled).toBe(false);
    act(() => { useStore.getState().resizeCanvasTo(1, 30); });
    expect(useStore.getState().doc.width).toBe(1);
    expect(button('見開きを2Pに分割').disabled).toBe(true);
  });

  it('undoes panel generation in one step and redoes the named panel layer', async () => {
    const before = useStore.getState().doc;
    await click('コマ枠を自動生成');
    const generated = panelLayer();
    expect(generated).toMatchObject({ name: 'コマ枠', role: 'panel-folder' });
    expect(useStore.getState().doc.layers).toHaveLength(before.layers.length + 1);

    act(() => { useStore.getState().undo(); });
    expect(useStore.getState().doc.layers).toEqual(before.layers);
    expect(useStore.getState().doc.activeLayerId).toBe(before.activeLayerId);
    expect(useStore.getState().canUndo).toBe(false);

    act(() => { useStore.getState().redo(); });
    expect(panelLayer()).toEqual(generated);
  });

  it('keeps panel field drafts while typing and applies integer bounds on blur and generation', async () => {
    change('コマ間隔', '1');
    expect(control('コマ間隔').value).toBe('1');
    blur('コマ間隔');
    expect(control('コマ間隔').value).toBe('2');
    change('コマ間隔', '');
    expect(control('コマ間隔').value).toBe('');
    change('コマ間隔', '1');
    change('コマ間隔', '16');
    expect(control<HTMLInputElement>('コマ間隔').valueAsNumber).toBe(16);

    change('枠線幅', '');
    expect(control('枠線幅').value).toBe('');
    blur('枠線幅');
    expect(control('枠線幅').value).toBe('3');
    change('枠線幅', '1');
    change('枠線幅', '12.6');
    expect(control('枠線幅').value).toBe('12.6');
    blur('枠線幅');
    expect(control('枠線幅').value).toBe('13');
    change('枠線幅', '26');
    expect(control('枠線幅').value).toBe('26');

    await click('コマ枠を自動生成');
    const [, left, right] = panelLayer().vectorData!.subpaths;
    expect(right.path.points[0].x - left.path.points[1].x).toBeCloseTo(16);
    expect(left.stroke?.width).toBe(20);
  });

  it.each(['horizontal', 'vertical', 'diagonal'])('cuts panels %s and restores geometry and pixels with undo and redo', async (direction) => {
    await click('コマ枠を自動生成');
    const before = panelLayer().pixels!.slice();
    const originalPaths = panelLayer().vectorData!.subpaths;
    const baselineCount = originalPaths.length;
    change('コマ間隔', '8');
    change('枠線幅', '4');
    change('分割方向', direction);

    await click('コマをナイフ分割');
    const cut = panelLayer();
    const paths = cut.vectorData!.subpaths;
    expect(paths).toHaveLength(baselineCount * 2);
    expect(cut.pixels).not.toEqual(before);
    expect(status()).toContain(`${baselineCount} → ${baselineCount * 2}コマ`);
    expect(paths.every(({ stroke }) => stroke?.width === 4)).toBe(true);
    const firstPanel = originalPaths[0].path.points;
    const cx = (firstPanel[0].x + firstPanel[2].x) / 2;
    const cy = (firstPanel[0].y + firstPanel[2].y) / 2;
    const distance = ({ x, y }: { x: number; y: number }) =>
      direction === 'horizontal' ? y - cy : direction === 'vertical' ? x - cx : ((y - cy) - (x - cx)) / Math.SQRT2;
    const clearDistance = paths.slice(0, 2).map(({ path }) => Math.min(...path.points.map((point) => Math.abs(distance(point)))));
    for (const offset of clearDistance) expect(offset).toBeCloseTo(6); // (gutter 8 + border 4) / 2

    act(() => { useStore.getState().undo(); });
    expect(panelLayer().vectorData!.subpaths).toEqual(originalPaths);
    expect(panelLayer().pixels).toEqual(before);
    act(() => { useStore.getState().redo(); });
    expect(panelLayer().vectorData!.subpaths).toEqual(paths);
    expect(panelLayer().pixels).toEqual(cut.pixels);
  });

  it('reports an oversized knife gap without recording a pixel change', async () => {
    await load([page('小さいページ', 40, 55, 72, RED)]);
    await click('コマ枠を自動生成');
    const layer = panelLayer();
    change('コマ間隔', '80');
    await click('コマをナイフ分割');
    expect(status()).toContain('分割できるコマがありません');
    expect(panelLayer()).toBe(layer);
  });

  it('exports grouped pages with the selected binding, clamped gutter and bleed, crop marks disabled, and RGB', async () => {
    const first = page('一', 24, 32, 254, RED);
    const second = page('二', 24, 32, 254, BLUE);
    const third = page('三', 24, 32, 254, GREEN);
    await load([first, second, third], 2);
    change('綴じ方向', 'ltr');
    change('ノド幅 (mm)', '31');
    change('断ち切り (mm)', '17');
    toggle('トンボ出力');
    toggle('見開きPDFモード');
    toggle('CMYK PDF');

    await click('印刷PDF (RGB) 書出');
    expect(exportStreamingPdf).toHaveBeenCalledTimes(1);
    const [sources, options] = vi.mocked(exportStreamingPdf).mock.calls[0];
    expect(options).toEqual({ colorSpace: 'rgb', maxTac: 3 });
    expect(sources.map(({ widthPx, heightPx, dpi, bleedMm, includeCropMarks }) =>
      [widthPx, heightPx, dpi, bleedMm, includeCropMarks])).toEqual([[348, 32, 254, 15, false], [24, 32, 254, 15, false]]);
    const [spread, final] = sources;
    const rgba = spread.renderBand(0, 1);
    expect(pixel(rgba, spread.widthPx, 0, 0)).toEqual(RED);
    expect(pixel(rgba, spread.widthPx, 24, 0)).toEqual([0, 0, 0, 0]);
    expect(pixel(rgba, spread.widthPx, 347, 0)).toEqual(BLUE);
    expect(pixel(final.renderBand(0, 1), final.widthPx, 0, 0)).toEqual(GREEN);
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), '一.pdf');
    expect(status()).toContain('2P / DeviceRGB');
    expect(useStore.getState().project.pages).toEqual([first, second, third]);
  });

  it('keeps default CMYK and crop marks for a single page even if spread mode is checked', async () => {
    change('断ち切り (mm)', '');
    toggle('見開きPDFモード');
    await click('印刷PDF (CMYK) 書出');
    const [sources, options] = vi.mocked(exportStreamingPdf).mock.calls[0];
    expect(options).toEqual({ colorSpace: 'cmyk', maxTac: 3 });
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ bleedMm: 3, includeCropMarks: true, widthPx: 192 });
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), '無題-cmyk.pdf');
  });

  it('announces a PDF export failure and allows retry', async () => {
    vi.mocked(exportStreamingPdf).mockImplementationOnce(() => { throw new Error('書出テストエラー'); });
    await click('印刷PDF (CMYK) 書出');
    expect(status()).toContain('書出テストエラー');
    expect(downloadBlob).not.toHaveBeenCalled();
    expect(button('印刷PDF (CMYK) 書出').disabled).toBe(false);
    await click('印刷PDF (CMYK) 書出');
    expect(status()).toContain('PDF 書出完了');
  });
});
