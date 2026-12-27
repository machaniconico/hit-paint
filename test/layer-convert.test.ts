import { act, createElement, type FunctionComponent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { composite } from '../src/core/compositor';
import { useStore } from '../src/state/store';
import { FileMenus } from '../src/ui/FileMenus';
import { clippingBaseIndex, rasterizeLayer, traceLayer } from '../src/ui/layer-convert-apply';
import { captureConvertTarget, convertTargetProblem } from '../src/ui/layer-convert-kind';
import { addBesideActive } from '../src/ui/add-beside-active';
import { LayerControls } from '../src/ui/palettes/LayerControls';
import { startTimelapseCapture } from '../src/ui/timelapse-capture';
import {
  rasterizeVectorToPixels, sanitizeRasterToVectorOptions, traceRasterToVector,
  DEFAULT_RASTER_TO_VECTOR_OPTIONS, TRACE_MAX_POINTS, TRACE_MAX_SUBPATHS, type RasterToVectorOptions,
} from '../src/vector/layer-convert';
import type { VectorLayerData } from '../src/types';

type Color = [number, number, number, number];
const BLACK: Color = [0, 0, 0, 255];
const WHITE: Color = [255, 255, 255, 255];
const RED: Color = [220, 30, 30, 255];
const BLUE: Color = [30, 60, 220, 255];

function image(width: number, height: number, at: (x: number, y: number) => Color | null): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = at(x, y);
      if (color) out.set(color, (y * width + x) * 4);
    }
  }
  return out;
}

const within = (x: number, y: number, x0: number, y0: number, x1: number, y1: number) =>
  x >= x0 && x < x1 && y >= y0 && y < y1;

/** 元の画素 ink のうち、再ラスタライズ結果の半径 slack 以内に画素がある割合。 */
function coverage(source: Uint8ClampedArray, result: Uint8ClampedArray, width: number, slack = 1): number {
  let total = 0;
  let hit = 0;
  for (let p = 0; p < source.length / 4; p++) {
    if (source[p * 4 + 3] === 0 || source[p * 4] === 255) continue;
    total++;
    let found = false;
    for (let dy = -slack; dy <= slack && !found; dy++) {
      for (let dx = -slack; dx <= slack && !found; dx++) {
        found = (result[(p + dy * width + dx) * 4 + 3] ?? 0) > 0;
      }
    }
    if (found) hit++;
  }
  return total ? hit / total : 0;
}

const inkCount = (pixels: Uint8ClampedArray) => {
  let n = 0;
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 0) n++;
  return n;
};

const alphaAt = (pixels: Uint8ClampedArray, width: number, x: number, y: number) => pixels[(y * width + x) * 4 + 3];

function trace(pixels: Uint8ClampedArray, width: number, height: number, options?: Partial<RasterToVectorOptions>) {
  const result = traceRasterToVector(pixels, width, height, options);
  return { ...result, again: rasterizeVectorToPixels(result.vectorData, width, height) };
}

const line = (pressure?: number): VectorLayerData => ({
  subpaths: [{
    path: { closed: false, points: [{ x: 4, y: 16, pressure }, { x: 60, y: 16, pressure }] },
    fill: null,
    stroke: { color: { r: 10, g: 20, b: 30, a: 255 }, width: 10 },
  }],
});

describe('rasterizeVectorToPixels', () => {
  it('draws the strokes into an RGBA buffer', () => {
    const out = rasterizeVectorToPixels(line(), 64, 32);
    expect(out).toHaveLength(64 * 32 * 4);
    expect(Array.from(out.slice((16 * 64 + 30) * 4, (16 * 64 + 30) * 4 + 4))).toEqual([10, 20, 30, 255]);
    expect(alphaAt(out, 64, 30, 2)).toBe(0);
  });

  it('honours per-point pressure', () => {
    expect(inkCount(rasterizeVectorToPixels(line(0.3), 64, 32)))
      .toBeLessThan(inkCount(rasterizeVectorToPixels(line(1), 64, 32)) / 2);
  });

  it('applies the optional mask', () => {
    const mask = new Uint8ClampedArray(64 * 32);
    expect(inkCount(rasterizeVectorToPixels(line(), 64, 32, mask))).toBe(0);
  });

  it.each([
    [0, 32], [64, -1], [Number.NaN, 32], [64, Number.POSITIVE_INFINITY], [1.5, 2], [1e6, 1e6],
  ])('returns an empty buffer for the invalid size %s x %s', (width, height) => {
    expect(rasterizeVectorToPixels(line(), width, height)).toHaveLength(0);
  });

  it('returns an empty buffer for data without subpaths', () => {
    expect(rasterizeVectorToPixels(null as unknown as VectorLayerData, 8, 8)).toHaveLength(0);
  });
});

describe('sanitizeRasterToVectorOptions', () => {
  it('fills defaults for missing and non-finite values', () => {
    expect(sanitizeRasterToVectorOptions({
      mode: 'x', threshold: Number.NaN, simplifyTolerance: Number.POSITIVE_INFINITY,
      minPathLength: '9', maxColors: undefined, ignoreWhite: 1,
    })).toEqual({
      mode: 'centerline', threshold: 128, simplifyTolerance: 1.5, minPathLength: 6, maxColors: 1, ignoreWhite: true,
    });
    expect(sanitizeRasterToVectorOptions(null).threshold).toBe(128);
  });

  it('clamps out-of-range values', () => {
    expect(sanitizeRasterToVectorOptions({
      mode: 'contour', threshold: 999, simplifyTolerance: -3, minPathLength: 1000, maxColors: 3.4, ignoreWhite: false,
    })).toEqual({
      mode: 'contour', threshold: 245, simplifyTolerance: 0.5, minPathLength: 30, maxColors: 3, ignoreWhite: false,
    });
  });
});

describe('traceRasterToVector: centerline', () => {
  const W = 96;
  const H = 96;
  const shapes: [string, (x: number, y: number) => boolean][] = [
    ['a horizontal line', (x, y) => within(x, y, 10, 40, 80, 44)],
    ['an L shape', (x, y) => within(x, y, 10, 10, 15, 80) || within(x, y, 10, 75, 80, 80)],
    ['a thin diagonal line', (x, y) => x === y && x >= 10 && x < 80],
    ['a 2px diagonal line', (x, y) => (x === y || x === y + 1) && y >= 10 && y < 80],
    ['a thick diagonal line', (x, y) => Math.abs(x - y) <= 4 && x >= 10 && x < 80 && y >= 10 && y < 80],
  ];

  it.each(shapes)('turns %s into open stroked paths that redraw in place', (_, inside) => {
    const source = image(W, H, (x, y) => (inside(x, y) ? BLACK : null));
    const { vectorData, pathCount, pointCount, truncated, scaleFactor, again } = trace(source, W, H);
    expect(pathCount).toBeGreaterThanOrEqual(1);
    expect(pathCount).toBeLessThanOrEqual(3);
    expect(pointCount).toBeLessThanOrEqual(24);
    expect(truncated).toBe(false);
    expect(scaleFactor).toBe(1);
    for (const sub of vectorData.subpaths) {
      expect(sub.path.closed).toBe(false);
      expect(sub.fill).toBeNull();
      expect(sub.stroke?.color).toEqual({ r: 0, g: 0, b: 0, a: 255 });
      expect(sub.stroke?.width).toBeGreaterThan(0);
    }
    expect(coverage(source, again, W, 2)).toBeGreaterThan(0.95);
    // 太り過ぎていないこと。
    expect(inkCount(again)).toBeLessThan(inkCount(source) * 1.8);
  });

  it('estimates the line width', () => {
    for (const thickness of [1, 2, 5, 8]) {
      const source = image(W, H, (x, y) => (within(x, y, 10, 40, 80, 40 + thickness) ? BLACK : null));
      const [sub] = trace(source, W, H).vectorData.subpaths;
      const drawn = sub.path.points.map((p) => sub.stroke!.width * (p.pressure ?? 1));
      expect(Math.max(...drawn)).toBeGreaterThanOrEqual(thickness * 0.8);
      expect(Math.max(...drawn)).toBeLessThanOrEqual(thickness * 1.25);
    }
  });

  it.each([
    ['cross', (x: number, y: number) => within(x, y, 10, 44, 86, 52) || within(x, y, 44, 10, 52, 86)],
    ['X', (x: number, y: number) => within(x, y, 10, 10, 86, 86) && (Math.abs(x - y) <= 5 || Math.abs(x + y - 95) <= 5)],
  ])('does not leave knots where lines form a %s', (_, inside) => {
    const source = image(W, H, (x, y) => (inside(x, y) ? BLACK : null));
    const { vectorData, again } = trace(source, W, H);
    const drawn = vectorData.subpaths.flatMap((s) => s.path.points.map((p) => s.stroke!.width * (p.pressure ?? 1)));
    expect(Math.max(...drawn)).toBeLessThanOrEqual(10.5);
    expect(coverage(source, again, W, 2)).toBeGreaterThan(0.95);
  });

  it('flattens translucent ink to an opaque colour so overlapping ends do not darken', () => {
    const source = image(W, H, (x, y) => (
      within(x, y, 10, 44, 86, 52) || within(x, y, 44, 10, 52, 86) ? [0, 0, 0, 191] : null
    ));
    for (const sub of trace(source, W, H).vectorData.subpaths) {
      expect(sub.stroke!.color).toEqual({ r: 64, g: 64, b: 64, a: 255 });
    }
  });

  it('keeps a filled dot', () => {
    const source = image(W, H, (x, y) => ((x - 40) ** 2 + (y - 40) ** 2 <= 36 ? BLACK : null));
    const { pathCount, again } = trace(source, W, H);
    expect(pathCount).toBeGreaterThanOrEqual(1);
    expect(alphaAt(again, W, 40, 40)).toBeGreaterThan(0);
  });

  it('traces a circle outline as a continuous line', () => {
    const source = image(W, H, (x, y) => (Math.abs(Math.hypot(x - 48, y - 48) - 30) <= 2 ? BLACK : null));
    const { pathCount, again } = trace(source, W, H);
    expect(pathCount).toBeLessThanOrEqual(3);
    expect(coverage(source, again, W, 2)).toBeGreaterThan(0.95);
    expect(alphaAt(again, W, 48, 48)).toBe(0);
  });

  it('drops short noise', () => {
    const source = image(W, H, (x, y) => (within(x, y, 5, 5, 7, 6) || within(x, y, 50, 50, 51, 51) ? BLACK : null));
    expect(trace(source, W, H).pathCount).toBe(0);
  });

  it('extracts only the black line from an opaque white page', () => {
    const source = image(W, H, (x, y) => (within(x, y, 10, 40, 80, 44) ? BLACK : WHITE));
    const { vectorData, again } = trace(source, W, H);
    expect(vectorData.subpaths).toHaveLength(1);
    expect(vectorData.subpaths[0].stroke!.color.r).toBe(0);
    expect(alphaAt(again, W, 45, 41)).toBe(255);
    expect(alphaAt(again, W, 45, 10)).toBe(0);
    // 白を背景にしない場合は紙全体が前景になる。
    expect(trace(source, W, H, { ignoreWhite: false }).vectorData).not.toEqual(vectorData);
  });

  it('keeps thin lines on a downscaled large page at their position and width', () => {
    const width = 3000;
    const height = 2000;
    const source = image(width, height, (x, y) => (within(x, y, 300, 1000, 2700, 1001) || within(x, y, 500, 1200, 512, 1800) ? BLACK : null));
    const { vectorData, scaleFactor, again } = trace(source, width, height);
    expect(scaleFactor).toBeLessThan(0.42);
    expect(coverage(source, again, width, 4)).toBeGreaterThan(0.95);
    const widths = vectorData.subpaths.map((s) => s.stroke!.width);
    expect(Math.min(...widths)).toBeLessThan(3);
    expect(Math.max(...widths)).toBeGreaterThan(9);
    expect(Math.max(...widths)).toBeLessThan(20);
  });
});

describe('traceRasterToVector: contour', () => {
  const W = 96;
  const H = 96;

  it('turns a filled rectangle into one closed filled path', () => {
    const source = image(W, H, (x, y) => (within(x, y, 20, 30, 70, 60) ? RED : null));
    const { vectorData, again, pointCount } = trace(source, W, H, { mode: 'contour' });
    expect(vectorData.subpaths).toHaveLength(1);
    const [sub] = vectorData.subpaths;
    expect(sub.path.closed).toBe(true);
    expect(sub.fill).toEqual({ r: 220, g: 30, b: 30, a: 255 });
    expect(sub.stroke).toBeNull();
    expect(pointCount).toBe(4);
    expect(again).toEqual(source);
  });

  it('separates colours when maxColors allows it', () => {
    const source = image(W, H, (x, y) => {
      if (within(x, y, 5, 5, 35, 35)) return RED;
      if (within(x, y, 50, 5, 90, 35)) return BLUE;
      return within(x, y, 5, 50, 90, 90) ? BLACK : null;
    });
    const { vectorData, again } = trace(source, W, H, { mode: 'contour', maxColors: 3 });
    expect(vectorData.subpaths).toHaveLength(3);
    expect(vectorData.subpaths.every((s) => s.path.closed && s.fill && !s.stroke)).toBe(true);
    expect(again).toEqual(source);
    const single = trace(source, W, H, { mode: 'contour', maxColors: 1 }).vectorData.subpaths;
    expect(new Set(single.map((s) => JSON.stringify(s.fill))).size).toBe(1);
  });

  it('keeps holes transparent, including an island inside a hole', () => {
    const source = image(W, H, (x, y) => {
      if (within(x, y, 40, 40, 55, 55)) return BLUE;
      if (within(x, y, 20, 20, 75, 75)) return null;
      return within(x, y, 5, 5, 90, 90) ? RED : null;
    });
    const { again } = trace(source, W, H, { mode: 'contour', maxColors: 2 });
    expect(again).toEqual(source);
  });

  it('keeps several holes in one shape transparent', () => {
    const source = image(W, H, (x, y) => {
      if (within(x, y, 15, 15, 30, 30) || within(x, y, 40, 50, 60, 70) || within(x, y, 65, 20, 80, 35)) return null;
      return within(x, y, 5, 5, 90, 90) ? BLACK : null;
    });
    const { pathCount, again } = trace(source, W, H, { mode: 'contour' });
    expect(pathCount).toBe(1);
    expect(again).toEqual(source);
  });

  it('keeps a round ring hollow', () => {
    const source = image(W, H, (x, y) => (Math.abs(Math.hypot(x - 48, y - 48) - 30) <= 5 ? BLACK : null));
    const { again } = trace(source, W, H, { mode: 'contour' });
    expect(alphaAt(again, W, 48, 48)).toBe(0);
    expect(alphaAt(again, W, 48, 18)).toBe(255);
    expect(coverage(source, again, W, 2)).toBeGreaterThan(0.98);
  });
});

describe('traceRasterToVector: safety', () => {
  const empty = { vectorData: { subpaths: [] }, pathCount: 0, pointCount: 0, truncated: false, scaleFactor: 1 };

  it.each([
    [0, 4], [-4, 4], [Number.NaN, 4], [4, Number.POSITIVE_INFINITY], [1e9, 1e9], [5, 4],
  ])('returns empty data for size %s x %s with a 64 byte buffer', (width, height) => {
    expect(traceRasterToVector(new Uint8ClampedArray(64), width, height)).toEqual(empty);
  });

  it.each(['centerline', 'contour'] as const)('%s returns nothing for an empty image', (mode) => {
    expect(traceRasterToVector(new Uint8ClampedArray(64 * 64 * 4), 64, 64, { mode }).pathCount).toBe(0);
  });

  it('tolerates non-finite options', () => {
    const source = image(32, 32, (x, y) => (within(x, y, 4, 10, 28, 13) ? BLACK : null));
    const bad = { threshold: Number.NaN, simplifyTolerance: Number.POSITIVE_INFINITY, minPathLength: -Infinity, maxColors: Number.NaN };
    expect(traceRasterToVector(source, 32, 32, bad)).toEqual(traceRasterToVector(source, 32, 32));
  });

  it.each(['centerline', 'contour'] as const)('%s is deterministic', (mode) => {
    const source = image(128, 128, (x, y) => ((x * 7 + y * 13) % 11 < 4 ? BLACK : (x + y) % 17 === 0 ? RED : null));
    const options = { mode, maxColors: 3 };
    expect(traceRasterToVector(source, 128, 128, options)).toEqual(traceRasterToVector(source, 128, 128, options));
  });

  it.each(['centerline', 'contour'] as const)('%s truncates at the path and point limits', (mode) => {
    const size = 900;
    const source = image(size, size, (x, y) => (x % 20 < 14 && y % 16 < 6 ? BLACK : null));
    const result = traceRasterToVector(source, size, size, { mode });
    expect(result.truncated).toBe(true);
    expect(result.pathCount).toBe(TRACE_MAX_SUBPATHS);
    expect(result.pointCount).toBeLessThanOrEqual(TRACE_MAX_POINTS);
  });

  it.each(['centerline', 'contour'] as const)('%s finishes on a fully black large page', (mode) => {
    const source = new Uint8ClampedArray(2000 * 1500 * 4);
    for (let i = 3; i < source.length; i += 4) source[i] = 255;
    const started = performance.now();
    const result = traceRasterToVector(source, 2000, 1500, { mode });
    expect(performance.now() - started).toBeLessThan(8000);
    expect(result.pointCount).toBeLessThanOrEqual(TRACE_MAX_POINTS);
  });
});

describe('layer conversion UI', () => {
  let host: HTMLDivElement;
  let root: Root;

  const layers = () => useStore.getState().doc.layers;
  const active = () => layers().find((l) => l.id === useStore.getState().doc.activeLayerId)!;
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
  const button = (label: string) => Array.from(document.querySelectorAll('button'))
    .find((b) => (b.querySelector('.menu-label') ?? b).textContent!.trim() === label)!;
  const click = async (el: HTMLElement) => { await act(async () => { el.click(); }); };
  const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
  const settle = async () => {
    await act(async () => { await vi.dynamicImportSettled(); });
    await wait(150);
  };
  const render = async (component: FunctionComponent) => {
    await act(async () => { root.render(createElement(component)); });
  };
  const openDialog = async () => {
    await render(LayerControls);
    const opener = button('変換');
    opener.focus();
    await click(opener);
    await act(async () => { await vi.dynamicImportSettled(); });
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    await wait(150);
    return opener;
  };
  const apply = async () => {
    await click(button('変換する'));
    await wait(80);
  };

  /** 選択中のベクターレイヤー「線」を用意する。 */
  function addVector() {
    useStore.getState().addVectorLayer({ subpaths: line(0.8).subpaths });
    const id = useStore.getState().doc.activeLayerId!;
    useStore.getState().setLayerProps(id, {
      name: '線', opacity: 0.5, blendMode: 'multiply', mask: new Uint8ClampedArray(64 * 48).fill(255),
    });
    return id;
  }

  /** 最初のラスターレイヤーに黒線を描く。 */
  function paintLine() {
    const layer = active();
    layer.pixels!.set(image(64, 48, (x, y) => (within(x, y, 8, 20, 56, 23) ? BLACK : null)));
    useStore.getState().setLayerProps(layer.id, { name: '下描き' });
    return layer.id;
  }

  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    useStore.getState().newDocument(64, 48);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    vi.restoreAllMocks();
  });

  it('rasterizes a vector layer above the source and keeps the source', async () => {
    const id = addVector();
    const count = layers().length;
    await openDialog();
    expect(dialog()!.textContent).toContain('ベクター → ラスター');
    expect(dialog()!.textContent).toContain('パス 1 / 制御点 2');
    await apply();
    expect(dialog()).toBeNull();
    expect(layers()).toHaveLength(count + 1);
    const added = active();
    expect(added).toMatchObject({ name: '線（ラスター）', opacity: 0.5, blendMode: 'multiply' });
    expect(added.vectorData).toBeUndefined();
    expect(added.pixels).toEqual(rasterizeVectorToPixels(line(0.8), 64, 48));
    const source = layers().find((l) => l.id === id)!;
    expect(layers().indexOf(added)).toBe(layers().indexOf(source) + 1);
    expect(source.vectorData).toBeDefined();
    expect(added.mask).toEqual(source.mask);
    expect(added.mask).not.toBe(source.mask);
  });

  it('replaces the source when it is not kept', async () => {
    const id = addVector();
    const count = layers().length;
    await openDialog();
    await click(dialog()!.querySelector<HTMLInputElement>('input[name="keepSource"]')!);
    await apply();
    expect(layers()).toHaveLength(count);
    expect(layers().some((l) => l.id === id)).toBe(false);
    expect(active()).toMatchObject({ name: '線' });
    expect(active().vectorData).toBeUndefined();
  });

  it('traces a raster layer into an editable vector layer', async () => {
    const id = paintLine();
    await openDialog();
    expect(dialog()!.textContent).toContain('ラスター → ベクター');
    expect(dialog()!.textContent).toMatch(/パス 1 \/ 制御点 \d+/);
    expect(dialog()!.textContent).toContain('構造上、グラデーションや微細な質感は簡略化されます');
    await apply();
    expect(dialog()).toBeNull();
    const added = active();
    expect(added.id).not.toBe(id);
    expect(added.name).toBe('下描き（ベクター）');
    expect(added.vectorData!.subpaths).toHaveLength(1);
    expect(alphaAt(added.pixels!, 64, 30, 21)).toBeGreaterThan(0);
    // 既存のベクター編集アクションがそのまま効く。
    await act(async () => { useStore.getState().transformActiveVectorLayer({ kind: 'mirror', axis: 'y' }); });
    expect(active().vectorData!.subpaths).toHaveLength(1);
  });

  it('switches to contour mode with a preset', async () => {
    paintLine();
    await openDialog();
    await click(button('ベタ・シルエット'));
    await wait(150);
    await apply();
    expect(active().vectorData!.subpaths[0]).toMatchObject({ path: { closed: true }, stroke: null });
  });

  it('reports an empty layer without creating one', async () => {
    const count = layers().length;
    await openDialog();
    expect(dialog()!.textContent).toContain('線や塗りが検出されていません');
    await apply();
    expect(layers()).toHaveLength(count);
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toContain('線や塗りが見つかりません');
  });

  it('does nothing when the source disappears while the dialog is open', async () => {
    useStore.getState().addLayer();
    const id = paintLine();
    await openDialog();
    await act(async () => { useStore.getState().removeLayer(id); });
    const before = layers();
    await apply();
    expect(layers()).toBe(before);
    expect(dialog()!.textContent).toContain('元のレイヤーが見つかりません');
  });

  it('closes on Escape without changing the document and restores focus', async () => {
    paintLine();
    const before = layers();
    const opener = await openDialog();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(dialog()).toBeNull();
    expect(layers()).toBe(before);
    expect(document.activeElement).toBe(opener);
  });

  it('disables conversion for locked layers and marks vector layers in the list', async () => {
    const id = addVector();
    await render(LayerControls);
    expect(host.querySelector('.layer-kind[title="ベクターレイヤー"]')).not.toBeNull();
    expect(button('変換').disabled).toBe(false);
    await act(async () => { useStore.getState().setLayerProps(id, { locked: true }); });
    expect(button('変換').disabled).toBe(true);
  });

  it('rasterizes from the layer menu in one click', async () => {
    await render(FileMenus);
    expect(button('ラスタライズ').disabled).toBe(true);
    expect(button('レイヤーの変換...').disabled).toBe(false);
    await act(async () => { addVector(); });
    const count = layers().length;
    await click(button('ラスタライズ'));
    await settle();
    expect(layers()).toHaveLength(count + 1);
    expect(active().name).toBe('線（ラスター）');
  });

  it('opens the dialog from the layer menu', async () => {
    paintLine();
    await render(FileMenus);
    await click(button('レイヤーの変換...'));
    await settle();
    expect(dialog()!.textContent).toContain('ラスター → ベクター');
    await click(button('キャンセル'));
    expect(dialog()).toBeNull();
  });

  /** レイヤー ID は同じで中身の実体が別の文書へ切り替える。 */
  function switchToTwin() {
    const { doc, loadDocument } = useStore.getState();
    loadDocument({ ...doc, id: `${doc.id}-twin`, layers: doc.layers.map((l) => ({ ...l, pixels: l.pixels?.slice() })) });
  }

  const dropKeepSource = () => click(dialog()!.querySelector<HTMLInputElement>('input[name="keepSource"]')!);
  const alertText = () => dialog()!.querySelector('[role="alert"]')!.textContent;

  it('leaves another document with the same layer id alone when it replaced the one in the dialog', async () => {
    addVector();
    await openDialog();
    await dropKeepSource();
    await act(async () => { switchToTwin(); });
    const before = layers();
    await apply();
    expect(layers()).toBe(before);
    expect(alertText()).toContain('ページが切り替わりました');
  });

  it('leaves a duplicated animation frame alone when it is entered while converting', async () => {
    addVector();
    useStore.getState().addAnimFrame();
    useStore.getState().gotoAnimFrame(0);
    await openDialog();
    await dropKeepSource();
    await click(button('変換する'));
    await act(async () => { useStore.getState().gotoAnimFrame(1); });
    const before = layers();
    await wait(80);
    expect(layers()).toBe(before);
    expect(alertText()).toContain('フレームが切り替わりました');
  });

  it('does not rasterize from the menu into a document switched to during the import', async () => {
    addVector();
    await render(FileMenus);
    let before = layers();
    await act(async () => {
      button('ラスタライズ').click();
      switchToTwin();
      before = layers();
    });
    await settle();
    expect(layers()).toBe(before);
  });

  it('rasterizes the pixels on screen, including baked layer effects', async () => {
    const id = addVector();
    useStore.getState().applyLayerEffect('drop-shadow', { dx: 0, dy: 16, blur: 0 });
    const baked = active().pixels!.slice();
    const plain = rasterizeVectorToPixels(line(0.8), 64, 48);
    const shadowOnly = baked.findIndex((v, i) => i % 4 === 3 && v > 0 && plain[i] === 0);
    expect(shadowOnly).toBeGreaterThan(0);

    let preview: Uint8ClampedArray | undefined;
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue({
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: (data: { data: Uint8ClampedArray }) => { preview = data.data; },
    } as unknown as CanvasRenderingContext2D);
    await openDialog();
    // 影だけがある画素は、市松模様の地色(255 / 208)とは違う色で表示される。
    expect([255, 208]).not.toContain(preview![shadowOnly - 3]);
    await apply();
    expect(active().id).not.toBe(id);
    expect(active().pixels).toEqual(baked);
  });

  it.each([
    ['missing', undefined], ['of the wrong size', new Uint8ClampedArray(4)],
  ])('redraws from the vector data when the pixels are %s', (_, pixels) => {
    const id = addVector();
    useStore.getState().setLayerProps(id, { pixels });
    rasterizeLayer(id, true);
    expect(active().pixels).toEqual(rasterizeVectorToPixels(line(0.8), 64, 48));
  });

  it.each([['at the root', false], ['inside a folder', true]])(
    'keeps the clipping base when the source is kept %s', async (_, grouped) => {
      const state = () => useStore.getState();
      const base = active();
      base.pixels!.set(image(64, 48, (x, y) => (within(x, y, 8, 20, 56, 23) ? BLACK : WHITE)));
      if (grouped) addBesideActive(() => state().addGroup());
      state().selectLayer(base.id);
      addBesideActive(() => state().addLayer());
      const clipped = active();
      clipped.pixels!.set(image(64, 48, () => RED));
      state().setLayerProps(clipped.id, { clipping: true });
      state().selectLayer(base.id);
      const looks = composite(state().doc).data.slice();

      await openDialog();
      await apply();
      const added = active();
      const order = grouped
        ? layers().find((l) => l.kind === 'group')!.children!
        : layers().slice(layers().findIndex((l) => l.id === base.id)).map((l) => l.id);
      expect(order).toEqual([base.id, clipped.id, added.id]);
      // 追加分を隠せば、変換前と同じ見た目に戻る(クリッピング先が元のまま)。
      await act(async () => { state().setLayerProps(added.id, { visible: false }); });
      expect(composite(state().doc).data).toEqual(looks);
    },
  );

  it.each([
    ['rasterize', 'commitEdit'], ['trace', 'updateActiveVectorLayer'], ['rasterize', 'setLayerProps'],
  ] as const)('removes the half-made layer when %s fails in %s', (direction, action) => {
    const id = direction === 'rasterize' ? addVector() : paintLine();
    const before = layers().map((l) => l.id);
    const original = useStore.getState()[action];
    useStore.setState({ [action]: () => { throw new Error('boom'); } });
    try {
      expect(() => (direction === 'rasterize'
        ? rasterizeLayer(id, false)
        : traceLayer(id, DEFAULT_RASTER_TO_VECTOR_OPTIONS, false))).toThrow('boom');
    } finally {
      useStore.setState({ [action]: original });
    }
    expect(layers().map((l) => l.id)).toEqual(before);
    expect(useStore.getState().doc.activeLayerId).toBe(id);
  });

  it.each([
    ['the layer menu', FileMenus, 'レイヤーの変換...'], ['the layer dock', LayerControls, '変換'],
  ] as const)('keeps the target pressed in %s when another document replaces it before the dialog loads', async (
    _, component, label,
  ) => {
    addVector();
    await render(component);
    let before = layers();
    // 押してから(遅延読み込みの)ダイアログが出るまでの間に、同じレイヤー ID の別文書へ切り替える。
    await act(async () => {
      button(label).click();
      switchToTwin();
      before = layers();
    });
    await settle();
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    await dropKeepSource();
    expect(button('変換する').disabled).toBe(true);
    await apply();
    expect(layers()).toBe(before);
    expect(alertText()).toContain('ページが切り替わりました');
  });

  it('refuses to convert another document that has the same layer id as the captured target', () => {
    const id = addVector();
    const target = captureConvertTarget(useStore.getState(), id)!;
    expect(convertTargetProblem(target, useStore.getState())).toBeNull();
    switchToTwin();
    expect(convertTargetProblem(target, useStore.getState())).toBe('ページが切り替わりました。');
    const before = layers();
    expect(() => rasterizeLayer(id, false, target)).toThrow('ページが切り替わりました');
    expect(layers()).toBe(before);
    expect(layers().some((l) => l.id === id)).toBe(true);
  });

  it('keeps every clipping base when a child folder sits between the source and its clipping layer', () => {
    const state = () => useStore.getState();
    const base = active();
    base.pixels!.set(image(64, 48, (x, y) => (within(x, y, 8, 20, 56, 23) ? BLACK : null)));
    // フォルダーの中に、下から「元」「子フォルダー(中に画素レイヤー)」「クリッピング」を並べる。
    addBesideActive(() => state().addGroup());
    const folderId = state().doc.activeLayerId!;
    state().selectLayer(base.id);
    addBesideActive(() => state().addLayer());
    const inner = active();
    inner.pixels!.set(image(64, 48, (x, y) => (within(x, y, 0, 0, 8, 8) ? BLUE : null)));
    addBesideActive(() => state().addGroup());
    const childId = state().doc.activeLayerId!;
    addBesideActive(() => state().addLayer());
    const clipped = active();
    clipped.pixels!.set(image(64, 48, () => RED));
    state().setLayerProps(clipped.id, { clipping: true });
    const folder = () => layers().find((l) => l.id === folderId)!;
    const frame = () => folder().children!.map((id) => layers().find((l) => l.id === id)!);
    const bases = () => frame().filter((l) => l.clipping).map((l) => [l.id, frame()[clippingBaseIndex(frame(), frame().indexOf(l))]?.id]);
    expect(folder().children).toEqual([base.id, childId, clipped.id]);
    expect(bases()).toEqual([[clipped.id, base.id]]);
    const looks = composite(state().doc).data.slice();

    traceLayer(base.id, DEFAULT_RASTER_TO_VECTOR_OPTIONS, true);
    const added = active();
    expect(folder().children).toEqual([base.id, childId, clipped.id, added.id]);
    expect(bases()).toEqual([[clipped.id, base.id]]);
    // 追加分を隠せば、変換前と同じ見た目に戻る(クリッピング先が元のまま)。
    state().setLayerProps(added.id, { visible: false });
    expect(composite(state().doc).data).toEqual(looks);
  });

  it.each([
    ['rasterize', 'commitEdit'], ['trace', 'updateActiveVectorLayer'], ['rasterize', 'setLayerProps'],
  ] as const)('leaves no undo step behind when %s fails in %s', (direction, action) => {
    const id = direction === 'rasterize' ? addVector() : paintLine();
    const earlier = layers().map((l) => l.id);
    // 変換前に積んだ最後の操作。失敗後の Undo はこれを取り消すはず。
    useStore.getState().addLayer();
    useStore.getState().selectLayer(id);
    const before = layers().map((l) => l.id);
    const original = useStore.getState()[action];
    useStore.setState({ [action]: () => { throw new Error('boom'); } });
    try {
      expect(() => (direction === 'rasterize'
        ? rasterizeLayer(id, false)
        : traceLayer(id, DEFAULT_RASTER_TO_VECTOR_OPTIONS, false))).toThrow('boom');
    } finally {
      useStore.setState({ [action]: original });
    }
    expect(layers().map((l) => l.id)).toEqual(before);
    useStore.getState().undo();
    expect(layers().map((l) => l.id)).toEqual(earlier);
  });

  it.each([
    ['rasterize', false], ['rasterize', true], ['trace', false], ['trace', true],
  ] as const)('keeps a top-level clipping base when %s converts a source inside a folder (folder clipping: %s)', (
    direction, inner,
  ) => {
    const state = () => useStore.getState();
    const id = direction === 'rasterize' ? addVector() : paintLine();
    addBesideActive(() => state().addGroup());
    const folderId = state().doc.activeLayerId!;
    const clips: string[] = [];
    const clip = (color: Color) => {
      addBesideActive(() => state().addLayer());
      const layer = active();
      layer.pixels!.set(image(64, 48, () => color));
      state().setLayerProps(layer.id, { clipping: true });
      clips.push(layer.id);
    };
    // フォルダー内で元の直上にクリッピング(任意)、フォルダーの直上に最上位のクリッピングを置く。
    // 最上位の走査は doc.layers の平らな並びで、画素の無いフォルダー行を通り抜けて元を土台にする。
    if (inner) {
      state().selectLayer(id);
      clip(BLUE);
    }
    state().selectLayer(folderId);
    clip(RED);
    const folder = () => layers().find((l) => l.id === folderId)!;
    const bases = () => clips.map((c) => {
      const frame = folder().children!.includes(c)
        ? folder().children!.map((child) => layers().find((l) => l.id === child)!)
        : layers();
      return frame[clippingBaseIndex(frame, frame.findIndex((l) => l.id === c))]?.id;
    });
    expect(folder().children).toContain(id);
    expect(bases()).toEqual(clips.map(() => id));
    const looks = composite(state().doc).data.slice();

    if (direction === 'rasterize') rasterizeLayer(id, true);
    else traceLayer(id, DEFAULT_RASTER_TO_VECTOR_OPTIONS, true);
    const added = active();
    expect(added.id).not.toBe(id);
    // 変換結果は元と同じフォルダーに残り、どちらの走査でもクリッピング先は元のまま。
    expect(folder().children).toContain(added.id);
    expect(bases()).toEqual(clips.map(() => id));
    state().setLayerProps(added.id, { visible: false });
    expect(composite(state().doc).data).toEqual(looks);
  });

  it.each([
    ['rasterize', 'commitEdit'], ['trace', 'updateActiveVectorLayer'], ['rasterize', 'setLayerProps'],
  ] as const)('restores the document and both history stacks when %s fails in %s', (direction, action) => {
    const state = () => useStore.getState();
    const id = direction === 'rasterize' ? addVector() : paintLine();
    // Redo に残る操作を一つ用意する。
    state().addLayer();
    const redoable = state().doc.activeLayerId!;
    state().undo();
    state().selectLayer(id);
    const { doc, canUndo, canRedo } = state();
    expect(canRedo).toBe(true);
    const original = state()[action];
    useStore.setState({ [action]: () => { throw new Error('boom'); } });
    try {
      expect(() => (direction === 'rasterize'
        ? rasterizeLayer(id, true)
        : traceLayer(id, DEFAULT_RASTER_TO_VECTOR_OPTIONS, true))).toThrow('boom');
    } finally {
      useStore.setState({ [action]: original });
    }
    expect(state().doc).toEqual(doc);
    expect([state().canUndo, state().canRedo]).toEqual([canUndo, canRedo]);
    // Redo で戻るのは変換前に取り消した操作だけで、作りかけは現れない。
    const known = new Set(doc.layers.map((l) => l.id));
    state().redo();
    state().redo();
    expect(layers().filter((l) => !known.has(l.id)).map((l) => l.id)).toEqual([redoable]);
    expect(state().canRedo).toBe(false);
  });

  it('does not bring the half-made layer back when undo is declined for causal order', () => {
    const state = () => useStore.getState();
    const id = paintLine();
    // 前のフレームのサイズ変更より新しいサイズ変更が別フレームにあると、このフレームの Undo は断られる。
    state().addAnimFrame();
    state().gotoAnimFrame(0);
    state().resizeCanvasTo(66, 48, 'top-left');
    state().gotoAnimFrame(1);
    state().resizeCanvasTo(64, 48, 'top-left');
    state().gotoAnimFrame(0);
    state().selectLayer(id);
    const { doc } = state();
    expect(state().undo()).toBe('declined:causalOrder');
    const { undo, updateActiveVectorLayer } = state();
    // 変換中に Undo が同じ理由で断られても、作りかけを消す操作を履歴に積まない。
    useStore.setState({
      undo: () => 'declined:causalOrder' as const,
      updateActiveVectorLayer: () => { throw new Error('boom'); },
    });
    try {
      expect(() => traceLayer(id, DEFAULT_RASTER_TO_VECTOR_OPTIONS, true)).toThrow('boom');
    } finally {
      useStore.setState({ undo, updateActiveVectorLayer });
    }
    expect(state().doc).toEqual(doc);
    expect(state().undo()).toBe('declined:causalOrder');
    expect(state().doc).toEqual(doc);
  });

  it('keeps a top-level clipping base that lies in a nested child folder when the source is kept', () => {
    const state = () => useStore.getState();
    const base = paintLine();
    // フォルダー内を下から「元」「子フォルダー(画素レイヤー P)」「クリッピング」、フォルダーの直上に最上位のクリッピング。
    addBesideActive(() => state().addGroup());
    const folderId = state().doc.activeLayerId!;
    state().selectLayer(base);
    addBesideActive(() => state().addLayer());
    const inner = active();
    inner.pixels!.set(image(64, 48, (x, y) => (within(x, y, 0, 0, 8, 8) ? BLUE : null)));
    addBesideActive(() => state().addGroup());
    const childId = state().doc.activeLayerId!;
    const clip = (color: Color) => {
      addBesideActive(() => state().addLayer());
      const layer = active();
      layer.pixels!.set(image(64, 48, () => color));
      state().setLayerProps(layer.id, { clipping: true });
      return layer.id;
    };
    const clipped = clip(RED);
    state().selectLayer(folderId);
    const top = clip(BLUE);
    const folder = () => layers().find((l) => l.id === folderId)!;
    // 合成と同じ規則で、全クリッピングレイヤーの土台(最上位は doc.layers の平らな並び、フォルダー内は children 順)。
    const bases = () => layers().filter((l) => l.clipping).map((l) => {
      const group = layers().find((g) => g.children?.includes(l.id));
      const frame = group ? group.children!.map((id) => layers().find((c) => c.id === id)!) : layers();
      return [l.id, frame[clippingBaseIndex(frame, frame.findIndex((c) => c.id === l.id))]?.id];
    });
    expect(folder().children).toEqual([base, childId, clipped]);
    const want = [[clipped, base], [top, inner.id]];
    expect(bases()).toEqual(want);
    const looks = composite(state().doc).data.slice();

    traceLayer(base, DEFAULT_RASTER_TO_VECTOR_OPTIONS, true);
    const added = active();
    expect(folder().children).toContain(added.id);
    expect(bases()).toEqual(want);
    state().setLayerProps(added.id, { visible: false });
    expect(composite(state().doc).data).toEqual(looks);
  });

  it('drops the timelapse frames of a rasterize that failed while recording', async () => {
    const state = () => useStore.getState();
    const id = addVector();
    state().setLayerProps(id, { visible: false });
    const { TimelapseRecorder } = await import('../src/domain/workflow/timelapse');
    const rec = new TimelapseRecorder(64, 300);
    rec.setEnabled(true);
    const stop = startTimelapseCapture(rec, () => {});
    const frames = () => rec.getFrames().map((f) => [f.rev, f.pixels]);
    const before = frames();
    const { setLayerProps } = state();
    useStore.setState({ setLayerProps: () => { throw new Error('boom'); } });
    try {
      expect(() => rasterizeLayer(id, true)).toThrow('boom');
    } finally {
      useStore.setState({ setLayerProps });
      stop();
    }
    // 作りかけ(非表示の絵が見えている途中)も、ロールバックの再描画も記録に残らない。
    expect(frames()).toEqual(before);
  });

  it('restores the book, page and every page history when a subscriber switches pages and throws', () => {
    const state = () => useStore.getState();
    const id = addVector();
    const pageA = state().project.activePageId;
    state().addPage();
    const pageB = state().project.activePageId;
    state().addLayer();
    state().selectPage(pageA);
    state().addLayer();
    state().selectLayer(id);
    const { doc, project, canUndo, canRedo } = state();
    const count = doc.layers.length;
    let fired = false;
    const unsubscribe = useStore.subscribe((s) => {
      if (fired || s.doc.layers.length === count) return;
      fired = true;
      state().selectPage(pageB);
      throw new Error('boom');
    });
    try {
      expect(() => rasterizeLayer(id, true)).toThrow('boom');
    } finally {
      unsubscribe();
    }
    expect(state().project.activePageId).toBe(pageA);
    expect(state().doc).toEqual(doc);
    expect(state().project.pages.map((p) => p.layers.length)).toEqual(project.pages.map((p) => p.layers.length));
    expect([state().canUndo, state().canRedo]).toEqual([canUndo, canRedo]);
    // 各ページの Undo は変換前の最後の操作から続く。
    state().undo();
    expect(state().doc.layers.length).toBe(count - 1);
    state().selectPage(pageB);
    const pageBCount = state().doc.layers.length;
    state().undo();
    expect(state().doc.layers.length).toBe(pageBCount - 1);
  });

  it('keeps the clipping base of an upper clipping layer when the lower of two clipping layers is kept', () => {
    const state = () => useStore.getState();
    const base = paintLine();
    const clip = (color: Color | null) => {
      addBesideActive(() => state().addLayer());
      const layer = active();
      layer.pixels!.set(image(64, 48, (x, y) => (color && within(x, y, 8, 20, 56, 23) ? color : null)));
      state().setLayerProps(layer.id, { clipping: true });
      return layer.id;
    };
    const lower = clip(BLACK);
    const upper = clip(RED);
    const bases = () => {
      const all = layers();
      return all.filter((l) => l.clipping).map((l) => [l.id, all[clippingBaseIndex(all, all.indexOf(l))]?.id]);
    };
    const want = bases();
    expect(want).toEqual([[lower, base], [upper, base]]);
    const looks = composite(state().doc).data.slice();

    traceLayer(lower, DEFAULT_RASTER_TO_VECTOR_OPTIONS, true);
    const added = active();
    expect(added.clipping).toBe(true);
    expect(bases().filter(([id]) => id !== added.id)).toEqual(want);
    state().setLayerProps(added.id, { visible: false });
    expect(composite(state().doc).data).toEqual(looks);
  });

  it('runs every rollback restore and rethrows the original error when a subscriber throws on each rev', async () => {
    const state = () => useStore.getState();
    const id = addVector();
    state().setLayerProps(id, { visible: false });
    const { TimelapseRecorder } = await import('../src/domain/workflow/timelapse');
    const rec = new TimelapseRecorder(64, 300);
    rec.setEnabled(true);
    const stop = startTimelapseCapture(rec, () => {});
    const frames = () => rec.getFrames().map((f) => [f.rev, f.pixels]);
    const before = frames();
    let rev = state().rev;
    let thrown = 0;
    // 変換中の最初の更新で投げ(元の例外)、ロールバックの setState でも投げる。
    const unsubscribe = useStore.subscribe((s) => {
      if (s.rev === rev) return;
      rev = s.rev;
      throw new Error(`subscriber ${++thrown}`);
    });
    try {
      expect(() => rasterizeLayer(id, true)).toThrow('subscriber 1');
    } finally {
      unsubscribe();
      stop();
    }
    expect(thrown).toBe(2);
    expect(frames()).toEqual(before);
  });

  it('restores pixels edited in place on every page when a subscriber paints and throws', () => {
    const state = () => useStore.getState();
    const id = paintLine();
    const pageA = state().project.activePageId;
    state().addPage();
    const pageB = state().project.activePageId;
    state().selectPage(pageA);
    state().selectLayer(id);
    const pixelsOf = () => state().project.pages.map((p) => (p.id === state().doc.id ? state().doc : p).layers
      .map((l) => [l.id, l.pixels?.join(), l.mask?.join()]));
    const before = pixelsOf();
    const count = state().doc.layers.length;
    let fired = false;
    const unsubscribe = useStore.subscribe((s) => {
      if (fired || s.doc.layers.length === count) return;
      fired = true;
      state().selectLayer(id);
      state().fillWithNoise({ seed: 5 });
      state().selectPage(pageB);
      state().fillWithNoise({ seed: 5 });
      throw new Error('boom');
    });
    try {
      expect(() => traceLayer(id, DEFAULT_RASTER_TO_VECTOR_OPTIONS, true)).toThrow('boom');
    } finally {
      unsubscribe();
    }
    expect(state().project.activePageId).toBe(pageA);
    expect(pixelsOf()).toEqual(before);
    state().selectPage(pageB);
    state().selectPage(pageA);
    expect(pixelsOf()).toEqual(before);
  });

  it('keeps pixels a subscriber paints during the rollback notification out of the restored state', () => {
    const state = () => useStore.getState();
    const id = paintLine();
    const pixelsOf = () => state().doc.layers.find((l) => l.id === id)!.pixels!;
    const before = pixelsOf().slice();
    expect(before[0]).toBe(0);
    let rev = state().rev;
    let n = 0;
    // 変換中の更新でも、ロールバックの setState でも画素を直接書き換えてから投げる。
    const unsubscribe = useStore.subscribe((s) => {
      if (s.rev === rev) return;
      rev = s.rev;
      s.doc.layers.find((l) => l.id === id)!.pixels![0] = 123;
      throw new Error(`fail${++n}`);
    });
    try {
      expect(() => traceLayer(id, DEFAULT_RASTER_TO_VECTOR_OPTIONS, true)).toThrow('fail1');
    } finally {
      unsubscribe();
    }
    expect(n).toBe(2);
    expect(pixelsOf()).toEqual(before);
  });

  it('drops a layer a subscriber adds during the rollback notification from the restored state', () => {
    const state = () => useStore.getState();
    const id = paintLine();
    const ids = () => state().doc.layers.map((l) => l.id);
    const before = ids();
    const { canUndo, canRedo } = state();
    let rev = state().rev;
    let n = 0;
    // 変換中の更新で投げ、ロールバックの setState ではレイヤーを足してから投げる。
    const unsubscribe = useStore.subscribe((s) => {
      if (s.rev === rev || n >= 2) return;
      rev = s.rev;
      if (++n === 2) state().addLayer();
      throw new Error(`fail${n}`);
    });
    try {
      expect(() => traceLayer(id, DEFAULT_RASTER_TO_VECTOR_OPTIONS, true)).toThrow('fail1');
    } finally {
      unsubscribe();
    }
    expect(n).toBe(2);
    expect(ids()).toEqual(before);
    expect([state().canUndo, state().canRedo]).toEqual([canUndo, canRedo]);
  });

  it('keeps resize undo pixels a subscriber forgets by removing a frame during the rollback notification', () => {
    const state = () => useStore.getState();
    const id = paintLine();
    state().addAnimFrame();
    state().resizeCanvasTo(32, 48);
    const { updateActiveVectorLayer } = state();
    let thrown = false;
    let fired = false;
    // 変換中に投げ、ロールバックの通知中にフレームを消して縮小前の画素を履歴から忘れさせる。
    useStore.setState({ updateActiveVectorLayer: () => { thrown = true; throw new Error('boom'); } });
    const unsubscribe = useStore.subscribe(() => {
      if (!thrown || fired) return;
      fired = true;
      state().removeAnimFrame(1);
    });
    try {
      expect(() => traceLayer(id, DEFAULT_RASTER_TO_VECTOR_OPTIONS, true)).toThrow('boom');
    } finally {
      unsubscribe();
      useStore.setState({ updateActiveVectorLayer });
    }
    expect(fired).toBe(true);
    state().undo();
    expect(state().doc.width).toBe(64);
    expect(state().doc.layers.find((l) => l.id === id)!.pixels![(20 * 64 + 48) * 4 + 3]).toBe(255);
  });

  it('keeps history a subscriber records during the rollback notification out of the restored stacks', () => {
    const state = () => useStore.getState();
    // withRollback を経ずに直接 undo した結果を基準にする。
    const undone = () => {
      state().undo();
      return [active().name, state().canUndo, state().canRedo, active().pixels!.join()];
    };
    paintLine();
    const want = undone();
    state().newDocument(64, 48);
    const id = paintLine();
    const before = active().pixels!.slice();
    let rev = state().rev;
    let n = 0;
    // 変換中の更新で投げ、ロールバックの setState ではノイズを塗って(履歴に積んで)から投げる。
    const unsubscribe = useStore.subscribe((s) => {
      if (s.rev === rev || n >= 2) return;
      rev = s.rev;
      if (++n === 2) {
        state().selectLayer(id);
        state().fillWithNoise({ seed: 5 });
      }
      throw new Error(`fail${n}`);
    });
    try {
      expect(() => traceLayer(id, DEFAULT_RASTER_TO_VECTOR_OPTIONS, true)).toThrow('fail1');
    } finally {
      unsubscribe();
    }
    expect(n).toBe(2);
    expect(active().pixels).toEqual(before);
    expect(undone()).toEqual(want);
  });
});
