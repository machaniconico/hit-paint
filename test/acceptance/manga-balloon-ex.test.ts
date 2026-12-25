import { act, createElement, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addBalloonTail, evaluateBalloonUnionSdf, layoutBalloonText, rasterizeBalloon, removeBalloonTail,
  type BalloonSpec, type BalloonTail,
} from '../../src/domain/manga/balloon';
import { dragBalloonHandle, extractBalloonHandles } from '../../src/domain/canvas-handles';
import { createPaintBook, deserializePaintBook, serializePaintBook, validatePage } from '../../src/io/book';
import { deserializeProject } from '../../src/io/project';
import { useStore } from '../../src/state/store';
import * as Canvas from '../../src/ui/Canvas';
import { FileMenus } from '../../src/ui/FileMenus';
import * as balloonRender from '../../src/ui/palettes/balloon-render';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';

const white = { r: 255, g: 255, b: 255, a: 255 };
const black = { r: 0, g: 0, b: 0, a: 255 };
const body: BalloonSpec = {
  id: 'balloon', shape: 'ellipse', cx: 64, cy: 50, rx: 34, ry: 24, tails: [],
  fillColor: white, strokeColor: black, strokeWidth: 2, text: '', vertical: true,
};
const down: BalloonTail = { style: 'straight', baseAngleRad: Math.PI / 2, baseWidthPx: 18, tipX: 64, tipY: 105 };
const right: BalloonTail = { style: 'curved', baseAngleRad: 0, baseWidthPx: 20, tipX: 120, tipY: 50 };
const left: BalloonTail = { style: 'straight', baseAngleRad: Math.PI, baseWidthPx: 18, tipX: 10, tipY: 50 };

function pixel(rgba: Uint8ClampedArray, x: number, y: number): number[] {
  const idx = (y * 128 + x) * 4;
  return Array.from(rgba.subarray(idx, idx + 4));
}

describe('Manga EX speech balloons', () => {
  it('renders a bowed curved tail and preserves the M5 root fill', () => {
    const straight = rasterizeBalloon({ ...body, tails: [down] }, 128, 128);
    const curvedSpec: BalloonSpec = { ...body, tails: [{ ...down, style: 'curved' }] };
    const curved = rasterizeBalloon(curvedSpec, 128, 128);
    const opposite = rasterizeBalloon({
      ...curvedSpec, tails: [{ ...down, style: 'curved', curveOffset: -10 }],
    }, 128, 128);

    expect(pixel(straight, 64, 74)).toEqual([255, 255, 255, 255]);
    expect(pixel(curved, 64, 74)).toEqual([255, 255, 255, 255]);
    expect(pixel(curved, 58, 87)).toEqual([255, 255, 255, 255]);
    expect(pixel(straight, 58, 87)[3]).toBe(0);
    expect(pixel(opposite, 69, 87)).toEqual([255, 255, 255, 255]);
    expect(pixel(curved, 69, 87)[3]).toBe(0);
  });

  it('antialiases the inner border and both sides of the silhouette', () => {
    const spec: BalloonSpec = { ...body, shape: 'rounded-rect', cx: 64.25 };
    const rgba = rasterizeBalloon(spec, 128, 128);
    expect(pixel(rgba, 95, 50)).toEqual([255, 255, 255, 255]);
    expect(pixel(rgba, 96, 50)).toEqual([191, 191, 191, 255]);
    expect(pixel(rgba, 97, 50)).toEqual([0, 0, 0, 255]);
    expect(pixel(rgba, 98, 50)).toEqual([0, 0, 0, 64]);
    expect(pixel(rgba, 99, 50)).toEqual([0, 0, 0, 0]);

    const shifted = rasterizeBalloon({ ...spec, cx: 64.75 }, 128, 128);
    expect(pixel(shifted, 98, 50)).toEqual([0, 0, 0, 191]);
  });

  it.each([2, 3])('joins %i tails to the body without an internal line at any root', (count) => {
    const tails = [down, right, left].slice(0, count);
    const spec = { ...body, tails };
    const rgba = rasterizeBalloon(spec, 128, 128);
    const rootSections = [
      [[62, 74], [63, 74], [64, 74], [65, 74], [66, 74]],
      [[98, 51], [98, 52], [98, 53], [98, 54], [98, 55]],
      [[30, 48], [30, 49], [30, 50], [30, 51], [30, 52]],
    ];
    const tipSections = [[64, 98], [113, 51], [16, 50]];
    const withoutTails = rasterizeBalloon(body, 128, 128);
    for (let i = 0; i < count; i += 1) {
      for (const [x, y] of rootSections[i]) {
        expect(evaluateBalloonUnionSdf(spec, x + 0.5, y + 0.5)).toBeLessThan(-spec.strokeWidth);
        expect(pixel(rgba, x, y)).toEqual([255, 255, 255, 255]);
      }
      const [x, y] = tipSections[i];
      expect(evaluateBalloonUnionSdf(spec, x + 0.5, y + 0.5)).toBeLessThan(-0.5);
      expect(pixel(rgba, x, y)[3]).toBe(255);
      expect(pixel(withoutTails, x, y)[3]).toBe(0);
    }
  });

  it('adds separated tails up to the cap and removes a chosen or final tail', () => {
    const first = addBalloonTail(body);
    const second = addBalloonTail(first, 'curved');
    const third = addBalloonTail(second);
    const fourth = addBalloonTail(third);
    expect(first.tails[0].style).toBe('straight');
    expect(second.tails[1].style).toBe('curved');
    expect(second.tails[1].baseAngleRad).toBe(-Math.PI / 2);
    expect(new Set(fourth.tails.map((tail) => tail.baseAngleRad)).size).toBe(4);
    for (const tail of fourth.tails) {
      expect(Math.hypot((tail.tipX - body.cx) / body.rx, (tail.tipY - body.cy) / body.ry)).toBeGreaterThan(1);
    }
    expect(addBalloonTail(fourth)).toBe(fourth);
    expect(addBalloonTail(second, 'thought', 2)).toBe(second);
    expect(removeBalloonTail(fourth, 1).tails).toEqual([fourth.tails[0], ...fourth.tails.slice(2)]);
    expect(removeBalloonTail(fourth).tails).toEqual(third.tails);
    expect(removeBalloonTail(body)).toBe(body);
    for (const index of [-1, 1, 0.5, NaN]) expect(removeBalloonTail(first, index)).toBe(first);
  });

  it('centers right-to-left vertical Japanese while preserving ruby, tatechuyoko and rotation', () => {
    const glyphs = layoutBalloonText({ ...body, text: '｜漢字《かんじ》\n12ー' }, { fontSizePx: 10 });
    const kanji = glyphs.find((g) => g.text === '漢')!;
    expect(kanji.columnIndex).toBe(0);
    const digits = glyphs.find((g) => g.text === '12')!;
    expect(digits).toMatchObject({ isTatechuyoko: true, rotateDeg: 0, columnIndex: 1 });
    expect(digits.x).toBeLessThan(kanji.x);
    expect(glyphs.find((g) => g.text === 'ー')?.rotateDeg).toBe(90);
    expect(glyphs.filter((g) => g.isRuby).map((g) => g.text).join('')).toBe('かんじ');
    expect((Math.min(...glyphs.map((g) => g.x - g.fontSizePx / 2))
      + Math.max(...glyphs.map((g) => g.x + g.fontSizePx / 2))) / 2).toBeCloseTo(body.cx);
    expect((Math.min(...glyphs.map((g) => g.y - g.fontSizePx / 2))
      + Math.max(...glyphs.map((g) => g.y + g.fontSizePx / 2))) / 2).toBeCloseTo(body.cy);
  });

  it('wraps and centers horizontal lines including explicit line breaks', () => {
    const glyphs = layoutBalloonText({ ...body, vertical: false, text: 'あいうえお\r\n界' }, { fontSizePx: 10 });
    expect(glyphs.map((g) => g.columnIndex)).toEqual([0, 0, 0, 0, 1, 2]);
    expect((glyphs[0].x + glyphs[3].x) / 2).toBe(body.cx);
    expect(glyphs[4].x).toBe(body.cx);
    expect(glyphs[5].x).toBe(body.cx);
    expect((glyphs[0].y + glyphs[5].y) / 2).toBe(body.cy);
    expect(glyphs.every((g) => g.rotateDeg === 0)).toBe(true);
    expect(layoutBalloonText({ ...body, text: '　 \n\t' })).toEqual([]);
  });

  it('exposes one independent handle per tail and translates every tail with the center', () => {
    const spec = { ...body, tails: [down, right, left] };
    const [center, ...tails] = extractBalloonHandles(spec);
    expect(center).toMatchObject({ kind: 'balloon-center', x: 64, y: 50 });
    expect(tails.map(({ kind, meta, x, y }) => [kind, meta?.tailIndex, x, y])).toEqual([
      ['balloon-tail', 0, 64, 105], ['balloon-tail', 1, 120, 50], ['balloon-tail', 2, 10, 50],
    ]);
    const dragged = dragBalloonHandle(spec, tails[1], 106, 33);
    expect(dragged.tails[0]).toBe(down);
    expect(dragged.tails[1]).toMatchObject({ tipX: 106, tipY: 33, baseAngleRad: Math.atan2(-17, 42) });
    expect(dragged.tails[2]).toBe(left);
    const moved = dragBalloonHandle(dragged, center, 69, 43);
    expect(moved.tails.map(({ tipX, tipY, baseAngleRad }) => [tipX, tipY, baseAngleRad])).toEqual([
      [69, 98, down.baseAngleRad], [111, 26, dragged.tails[1].baseAngleRad], [15, 43, left.baseAngleRad],
    ]);
  });

  it('undoes and redoes balloon pixels, tail geometry, text settings and the layer name together', () => {
    const state = useStore.getState();
    state.newDocument(128, 128);
    state.addLayer();
    const active = () => {
      const { doc } = useStore.getState();
      return doc.layers.find((layer) => layer.id === doc.activeLayerId)!;
    };
    const original = active();
    const spec = { ...body, tails: [down], fontFamily: 'sans-serif' };
    const first = { name: 'フキダシ', role: 'balloon' as const, balloonData: spec, pixels: rasterizeBalloon(spec, 128, 128) };
    state.setLayerProps(original.id, first);
    state.commitEdit('フキダシ作成', original.id, original.pixels!, undefined, {
      balloonData: original.balloonData, name: original.name, role: original.role,
    });
    state.undo();
    expect(active().balloonData).toBeUndefined();
    expect(active().role).toBe(original.role);
    expect(active().name).toBe(original.name);
    expect(active().pixels).toEqual(original.pixels);
    state.redo();
    expect(active()).toMatchObject(first);
    expect(active().balloonData!.tails[0]).not.toBe(spec.tails[0]);

    const edited = { ...addBalloonTail(spec, 'curved'), text: 'せりふ', vertical: false, fontFamily: 'serif' };
    const second = { ...first, name: 'フキダシ(せりふ)', balloonData: edited, pixels: rasterizeBalloon(edited, 128, 128) };
    const before = active();
    state.setLayerProps(before.id, second);
    state.commitEdit('フキダシ更新', before.id, before.pixels!, undefined, {
      balloonData: before.balloonData, name: before.name, role: before.role,
    });
    expect(active()).toMatchObject(second);
    state.undo();
    expect(active()).toMatchObject(first);
    state.redo();
    expect(active()).toMatchObject(second);
  });

  it('returns the unmodified balloon raster when Canvas is unavailable', () => {
    const spec = { ...body, tails: [down], text: '｜漢字《かんじ》12' };
    expect(balloonRender.renderBalloonWithText(spec, 128, 128)).toEqual(rasterizeBalloon(spec, 128, 128));
  });
});

function activeLayer() {
  const { doc } = useStore.getState();
  return doc.layers.find((layer) => layer.id === doc.activeLayerId)!;
}

function addEditableBalloon(spec: BalloonSpec = { ...body, tails: [down, right] }) {
  const state = useStore.getState();
  state.addLayer();
  const balloonData = { ...spec, fontFamily: 'sans-serif' };
  const pixels = rasterizeBalloon(spec, state.doc.width, state.doc.height);
  state.setLayerProps(activeLayer().id, { pixels, balloonData, role: 'balloon' });
  return balloonData;
}

describe('Manga EX balloon review regressions', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | undefined;

  async function mount(Component: ComponentType) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => root!.render(createElement(Component)));
  }

  function button(label: string) {
    const match = Array.from(host.querySelectorAll('button')).find((item) => item.textContent?.trim() === label);
    expect(match, label).toBeDefined();
    return match!;
  }

  async function click(label: string) {
    await act(async () => {
      button(label).click();
      await vi.dynamicImportSettled();
    });
  }

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      host.remove();
      root = undefined;
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('rejects malformed balloon metadata when loading a book', () => {
    useStore.getState().newDocument(128, 128);
    const data = addEditableBalloon();
    const json = serializePaintBook(createPaintBook(useStore.getState().doc));
    const page = deserializePaintBook(json).pages[0];
    const layer = page.layers.find((item) => item.id === page.activeLayerId)!;
    expect(layer.balloonData).toEqual(data);
    Object.assign(layer, { balloonData: {} });
    expect(() => validatePage(page, 'v2')).toThrow(/balloon/i);
    const book = JSON.parse(json);
    book.pages[0].layers.find((layer: { id: string }) => layer.id === page.activeLayerId).balloonData = {};
    expect(() => deserializePaintBook(JSON.stringify(book))).toThrow(/balloon/i);
  });

  it.each(['か\u3099', '𠮷'])('lays out %s as one horizontal glyph', (text) => {
    const glyphs = layoutBalloonText({ ...body, vertical: false, text });
    expect(glyphs.map((glyph) => glyph.text)).toEqual([text]);
  });

  it.each([
    ['center', body.cx, body.cy],
    ['tail', down.tipX, down.tipY],
  ] as const)('keeps the saved font during a %s drag with an unapplied font selection', async (_, x, y) => {
    const register = vi.spyOn(Canvas, 'registerCanvasRulerBridge');
    const render = vi.spyOn(balloonRender, 'renderBalloonWithText');
    useStore.getState().newDocument(128, 128);
    const saved = addEditableBalloon({ ...body, text: '字', tails: [down] });
    await mount(ExStudioDock);
    await click('作品/コマ');
    const font = host.querySelector<HTMLSelectElement>('select[aria-label="マンガ書体"]')!;
    await act(async () => {
      font.value = 'Yu Gothic';
      font.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(font.value).toBe('Yu Gothic');
    const handle = register.mock.lastCall?.[0]?.onHandle!;
    await act(async () => {
      expect(handle('down', x, y)).toBe(true);
      expect(handle('move', x + 5, y)).toBe(true);
      expect(handle('up', x + 5, y)).toBe(true);
    });
    expect(activeLayer().balloonData?.fontFamily).toBe(saved.fontFamily);
    expect(render).toHaveBeenCalledWith(activeLayer().balloonData, 128, 128, saved.fontFamily);
  });

  it('draws a stroke-only center handle and fills the tail dot', async () => {
    const register = vi.spyOn(Canvas, 'registerCanvasRulerBridge');
    useStore.getState().newDocument(128, 128);
    addEditableBalloon({ ...body, text: '字', tails: [down] });
    await mount(ExStudioDock);
    await act(async () => vi.dynamicImportSettled());
    const bridge = register.mock.calls.find(([entry]) => entry?.drawOverlay)?.[0];
    expect(bridge?.drawOverlay).toBeDefined();
    const ctx = {
      arc: vi.fn(), beginPath: vi.fn(), fill: vi.fn(), stroke: vi.fn(),
      save: vi.fn(), restore: vi.fn(), setLineDash: vi.fn(),
    };
    bridge!.drawOverlay!(ctx as unknown as CanvasRenderingContext2D, 128, 128, 2);
    expect(ctx.arc.mock.calls.map(([x, y]) => [x, y])).toEqual([[body.cx, body.cy], [down.tipX, down.tipY]]);
    expect(ctx.stroke).toHaveBeenCalledTimes(2);
    expect(ctx.stroke.mock.invocationCallOrder[0]).toBeLessThan(ctx.arc.mock.invocationCallOrder[1]);
    expect(ctx.fill).toHaveBeenCalledTimes(1);
    expect(ctx.fill.mock.invocationCallOrder[0]).toBeGreaterThan(ctx.arc.mock.invocationCallOrder[1]);
  });

  it('B1 translates center and tips on resize and recovers exact fractional coordinates on undo', () => {
    const state = useStore.getState();
    state.newDocument(128, 128);
    const before = addEditableBalloon({
      ...body, cx: 64.00000000000001, cy: 50.1,
      tails: [{ ...down, tipX: 64.1 }, { ...right, tipY: 0.1 }],
    });
    state.resizeCanvasTo(256, 64, 'center');
    const resized = {
      ...before, cx: before.cx + 64, cy: before.cy - 32,
      tails: before.tails.map((tail) => ({ ...tail, tipX: tail.tipX + 64, tipY: tail.tipY - 32 })),
    };
    expect(activeLayer().balloonData).toEqual(resized);
    state.undo();
    expect(activeLayer().balloonData).toEqual(before);
    state.redo();
    expect(activeLayer().balloonData).toEqual(resized);
  });

  it('B2 disables merge down onto an editable balloon', async () => {
    const state = useStore.getState();
    state.newDocument(128, 128);
    const balloonData = addEditableBalloon();
    const bottomId = activeLayer().id;
    state.addLayer();
    await mount(FileMenus);
    expect(button('下のレイヤーと結合').disabled).toBe(true);
    await act(async () => state.setLayerProps(bottomId, { balloonData: undefined }));
    expect(button('下のレイヤーと結合').disabled).toBe(false);
    await act(async () => state.setLayerProps(bottomId, { balloonData }));
    expect(button('下のレイヤーと結合').disabled).toBe(true);
  });

  it('B3 preserves mixed and empty tails when updating text after reselecting a balloon', async () => {
    const state = useStore.getState();
    state.newDocument(128, 128);
    const backgroundId = activeLayer().id;
    await mount(ExStudioDock);
    await click('作品/コマ');
    await click('フキダシを配置');
    const balloonId = activeLayer().id;
    const tailStyle = host.querySelector<HTMLSelectElement>('select[aria-label="しっぽ形状"]')!;
    await act(async () => {
      tailStyle.value = 'curved';
      tailStyle.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('しっぽ追加');
    const tails = activeLayer().balloonData!.tails;
    expect(tails.map((tail) => tail.style)).toEqual(['straight', 'curved']);

    await act(async () => state.selectLayer(backgroundId));
    await act(async () => state.selectLayer(balloonId));
    expect(tailStyle.value).toBe('straight');
    const text = host.querySelector<HTMLInputElement>('input[aria-label="フキダシセリフ"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(text, '𠮷か\u3099');
      text.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('フキダシ更新');
    expect(activeLayer().balloonData).toMatchObject({ text: '𠮷か\u3099', tails });
    await click('しっぽ削除');
    await act(async () => {
      tailStyle.value = 'thought';
      tailStyle.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('フキダシ更新');
    expect(activeLayer().balloonData!.tails).toEqual([{ ...tails[0], style: 'thought' }]);
    await click('しっぽ削除');
    await click('フキダシ更新');
    expect(activeLayer().balloonData!.tails).toEqual([]);
  });

  it('B4 keeps surrogate pairs, decomposed kana and variation selectors in single vertical glyphs', () => {
    const glyphs = layoutBalloonText({ ...body, text: '𠮷か\u3099𠮷\u{E0100}《か\u3099》' });
    expect(glyphs.filter((glyph) => !glyph.isRuby).map((glyph) => glyph.text)).toEqual(['𠮷', 'か\u3099', '𠮷\u{E0100}']);
    expect(glyphs.filter((glyph) => glyph.isRuby).map((glyph) => glyph.text)).toEqual(['か\u3099']);
  });

  it('B5 moves raster pixels and all balloon coordinates by the same rounded offset through undo and redo', () => {
    const state = useStore.getState();
    state.newDocument(128, 128);
    const before = addEditableBalloon();
    const beforePixels = activeLayer().pixels!.slice();
    state.moveActiveLayer(3.6, -2.7);
    const moved = {
      ...before, cx: before.cx + 4, cy: before.cy - 3,
      tails: before.tails.map((tail) => ({ ...tail, tipX: tail.tipX + 4, tipY: tail.tipY - 3 })),
    };
    const movedPixels = activeLayer().pixels!.slice();
    expect(pixel(movedPixels, 68, 47)).toEqual(pixel(beforePixels, 64, 50));
    expect(movedPixels).not.toEqual(beforePixels);
    expect(activeLayer().balloonData).toEqual(moved);
    state.undo();
    expect(activeLayer()).toMatchObject({ balloonData: before, pixels: beforePixels });
    state.redo();
    expect(activeLayer()).toMatchObject({ balloonData: moved, pixels: movedPixels });
  });

  it.each([
    ['flip', () => useStore.getState().flipActiveLayer('h')],
    ['rotate', () => useStore.getState().rotateActiveLayer('cw')],
    ['align', () => useStore.getState().alignActiveLayer('left')],
  ] as const)('B5 clears stale balloon geometry on %s and restores it on undo', (_name, transform) => {
    const state = useStore.getState();
    state.newDocument(128, 128);
    const before = addEditableBalloon();
    const beforePixels = activeLayer().pixels!.slice();
    transform();
    const transformedPixels = activeLayer().pixels!.slice();
    expect(transformedPixels).not.toEqual(beforePixels);
    expect(activeLayer().balloonData).toBeUndefined();
    state.undo();
    expect(activeLayer()).toMatchObject({ balloonData: before, pixels: beforePixels });
    state.redo();
    expect(activeLayer().pixels).toEqual(transformedPixels);
    expect(activeLayer().balloonData).toBeUndefined();
  });

  it.each(['flash', 'ellipse'] as const)('B6 keeps every glyph corner strictly inside the canvas clip for a small %s', (shape) => {
    const text = '甲乙丙\n丁戊己\n庚辛壬';
    const ellipse = vi.fn<(x: number, y: number, rx: number, ry: number) => void>();
    const fillText = vi.fn();
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() {
        return {
          createImageData: (w: number, h: number) => new ImageData(w, h),
          getImageData: () => new ImageData(128, 128),
          putImageData: vi.fn(), beginPath: vi.fn(), clip: vi.fn(), ellipse, fillText,
          measureText: () => ({ actualBoundingBoxLeft: 0, actualBoundingBoxRight: 0,
            actualBoundingBoxAscent: 0, actualBoundingBoxDescent: 0 }),
        };
      }
    });
    for (const vertical of [true, false]) {
      const spec = { ...body, shape, rx: 14, ry: 11, vertical, text };
      const glyphs = layoutBalloonText(spec);
      ellipse.mockClear();
      fillText.mockClear();
      balloonRender.renderBalloonWithText(spec, 128, 128);
      expect(ellipse).toHaveBeenCalledTimes(1);
      const [cx, cy, rx, ry] = ellipse.mock.calls[0];
      expect(glyphs).toHaveLength(9);
      expect(fillText).toHaveBeenCalledTimes(glyphs.length);
      for (const { x, y, fontSizePx } of glyphs) {
        for (const dx of [-fontSizePx / 2, fontSizePx / 2]) {
          for (const dy of [-fontSizePx / 2, fontSizePx / 2]) {
            expect(Math.hypot((x + dx - cx) / rx, (y + dy - cy) / ry)).toBeLessThan(1);
            expect(evaluateBalloonUnionSdf(spec, x + dx, y + dy)).toBeLessThan(-spec.strokeWidth);
          }
        }
      }
    }
  });

  it('B7 rejects malformed balloon metadata on project load and accepts a valid round trip', () => {
    const state = useStore.getState();
    state.newDocument(128, 128);
    const data = addEditableBalloon();
    const json = state.saveProjectJson();
    expect(deserializeProject(json).layers.find((layer) => layer.id === activeLayer().id)?.balloonData).toEqual(data);
    const project = JSON.parse(json);
    const layer = project.layers.find((item: { id: string }) => item.id === activeLayer().id);
    for (const invalid of [
      null, [], { ...data, id: 12 }, { ...data, shape: 'square' }, { ...data, rx: 0 }, { ...data, ry: -2 },
      { ...data, cx: '0' }, { ...data, cy: null }, { ...data, strokeWidth: -1 },
      { ...data, fillColor: { ...white, a: 256 } }, { ...data, strokeColor: { ...black, b: '0' } },
      { ...data, tails: {} }, { ...data, tails: [{ ...down, style: 'invalid' }] },
      { ...data, tails: [{ ...down, baseWidthPx: 0 }] }, { ...data, tails: [{ ...down, tipY: null }] },
      { ...data, tails: [{ ...right, curveOffset: null }] }, { ...data, text: null },
      { ...data, fontFamily: false }, { ...data, vertical: 'true' },
    ]) {
      layer.balloonData = invalid;
      expect(() => deserializeProject(JSON.stringify(project))).toThrow(/balloonData/);
    }
    expect(() => deserializeProject(json.replace('"rx":34', '"rx":1e309'))).toThrow(/balloonData/);
  });

  it.each([{ rx: NaN }, { ry: Infinity }, { rx: 0 }, { ry: -1 }, { cx: Infinity }, { cy: NaN }])(
    'B7 returns an empty layout immediately for invalid geometry %j',
    (invalid) => expect(layoutBalloonText({ ...body, text: '文字', ...invalid })).toEqual([]),
  );
});
