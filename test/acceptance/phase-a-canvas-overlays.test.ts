import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  drawBrushCursor,
  drawMarchingAnts,
  extractSelectionContour,
  extractSelectionLoops,
} from '../../src/ui/canvas-overlays';
import { lassoSelection } from '../../src/tools/selection';
import type { Selection } from '../../src/types';

function makeSelection(
  width: number,
  height: number,
  inside: (x: number, y: number) => boolean,
): Selection {
  const mask = new Uint8ClampedArray(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) if (inside(x, y)) mask[y * width + x] = 255;
  }
  return { width, height, mask };
}

/** 境界を単位辺の集合に分解する(重複・欠落の照合用)。 */
function unitEdges(segs: ArrayLike<number>): string[] {
  const [x0, y0, x1, y1] = [segs[0], segs[1], segs[2], segs[3]];
  const len = Math.abs(x1 - x0) + Math.abs(y1 - y0);
  return Array.from({ length: len }, (_, i) =>
    y0 === y1 ? `h${Math.min(x0, x1) + i},${y0}` : `v${x0},${Math.min(y0, y1) + i}`,
  );
}

function expectLoopsCoverContour(sel: Selection): void {
  const contour = extractSelectionContour(sel);
  const expected: string[] = [];
  for (let i = 0; i < contour.length; i += 4) {
    expected.push(...unitEdges(contour.subarray(i, i + 4)));
  }
  const actual: string[] = [];
  for (const loop of extractSelectionLoops(sel)) {
    expect([loop[loop.length - 2], loop[loop.length - 1]]).toEqual([loop[0], loop[1]]);
    for (let i = 0; i + 3 < loop.length; i += 2) {
      expect(loop[i] === loop[i + 2] || loop[i + 1] === loop[i + 3]).toBe(true);
      actual.push(...unitEdges(loop.subarray(i, i + 4)));
    }
  }
  expect(actual.sort()).toEqual(expected.sort());
}

function makeMockCtx() {
  const calls: string[] = [];
  const ctx = {
    lineWidth: 1,
    strokeStyle: '',
    lineDashOffset: 0,
    save: vi.fn(() => calls.push('save')),
    restore: vi.fn(() => calls.push('restore')),
    translate: vi.fn(() => calls.push('translate')),
    beginPath: vi.fn(() => calls.push('beginPath')),
    moveTo: vi.fn(() => calls.push('moveTo')),
    lineTo: vi.fn(() => calls.push('lineTo')),
    arc: vi.fn(() => calls.push('arc')),
    stroke: vi.fn(() => calls.push('stroke')),
    setLineDash: vi.fn(() => calls.push('setLineDash')),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

describe('Phase A: Real Marching-Ants Contour & Brush Cursor', () => {
  it('extracts merged contour segments for L-shaped selection and caches by reference', () => {
    // 4x4 mask with an L-shape:
    // . . . .
    // . X . .
    // . X X .
    // . . . .
    const mask = new Uint8ClampedArray(16);
    mask[1 * 4 + 1] = 255;
    mask[2 * 4 + 1] = 255;
    mask[2 * 4 + 2] = 255;
    const sel: Selection = { width: 4, height: 4, mask };

    const segs = extractSelectionContour(sel);
    // L-shape has 6 edges (3 horizontal, 3 vertical) -> 24 floats
    expect(segs.length).toBe(24);
    // WeakMap cache returns the exact same Float32Array instance
    expect(extractSelectionContour(sel)).toBe(segs);
  });

  it('returns an empty contour for invalid dimensions instead of hanging', () => {
    const sel = { width: 2, height: Infinity, mask: new Uint8ClampedArray(4) } as Selection;
    expect(extractSelectionContour(sel).length).toBe(0);
  });

  it('draws dual-contrast marching ants along real contour', () => {
    const mask = new Uint8ClampedArray(9);
    mask[4] = 255; // single center pixel
    const sel: Selection = { width: 3, height: 3, mask };
    const { ctx } = makeMockCtx();

    drawMarchingAnts(ctx, sel, 2, 3);
    expect(ctx.moveTo).toHaveBeenCalledTimes(1);
    expect(ctx.lineTo).toHaveBeenCalledTimes(4);
    expect(ctx.stroke).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'ellipse',
      makeSelection(24, 16, (x, y) => ((x + 0.5 - 12) / 10) ** 2 + ((y + 0.5 - 8) / 6) ** 2 <= 1),
    ],
    [
      'lasso',
      lassoSelection(24, 24, [
        { x: 2, y: 3 },
        { x: 21, y: 7 },
        { x: 13, y: 21 },
      ]),
    ],
  ])('draws a %s selection as one continuous dashed path', (_name, sel) => {
    expect(extractSelectionLoops(sel)).toHaveLength(1);
    expectLoopsCoverContour(sel);
    const { ctx } = makeMockCtx();
    drawMarchingAnts(ctx, sel, 1);
    expect(ctx.moveTo).toHaveBeenCalledTimes(1);
  });

  it('extracts outer and inner loops for a donut selection and caches them', () => {
    const sel = makeSelection(7, 7, (x, y) => {
      const d = Math.max(Math.abs(x - 3), Math.abs(y - 3));
      return d === 1 || d === 2;
    });
    const loops = extractSelectionLoops(sel);
    expect(loops).toHaveLength(2);
    expect(extractSelectionLoops(sel)).toBe(loops);
    expectLoopsCoverContour(sel);
  });

  it.each([
    ['main diagonal', (x: number, y: number) => x === y],
    ['anti diagonal', (x: number, y: number) => x + y === 1],
  ])('splits saddle-point pixels on the %s into two loops', (_name, inside) => {
    const sel = makeSelection(2, 2, inside);
    expect(extractSelectionLoops(sel)).toHaveLength(2);
    expectLoopsCoverContour(sel);
  });

  it('consumes every boundary edge exactly once on checkerboard and noise masks', () => {
    expectLoopsCoverContour(makeSelection(9, 7, (x, y) => (x + y) % 2 === 0));
    expectLoopsCoverContour(makeSelection(31, 29, (x, y) => (x * 7 + y * 13 + x * y) % 5 < 2));
    expect(extractSelectionLoops(makeSelection(3, 3, () => false))).toEqual([]);
  });

  it.each([
    [-2, 1],
    [1, -2],
    [0, 4],
    [4, 0],
    [1.5, 2],
    [Number.NaN, 2],
    [2, Number.POSITIVE_INFINITY],
    [8, 8], // マスクが寸法より短い
  ])('returns nothing without throwing for the invalid size %s x %s', (width, height) => {
    const sel: Selection = { width, height, mask: new Uint8ClampedArray(4).fill(255) };
    const { ctx } = makeMockCtx();
    expect(extractSelectionLoops(sel)).toEqual([]);
    expect(() => drawMarchingAnts(ctx, sel, 1)).not.toThrow();
    expect(ctx.stroke).not.toHaveBeenCalled();
  });

  /** 呼び出し履歴を残さない計数だけの ctx(大きなマスク用)。 */
  function makeCountingCtx() {
    const count = { moveTo: 0, lineTo: 0 };
    const ctx = {
      save() {},
      restore() {},
      beginPath() {},
      stroke() {},
      setLineDash() {},
      moveTo() { count.moveTo += 1; },
      lineTo() { count.lineTo += 1; },
    };
    return { ctx: ctx as unknown as CanvasRenderingContext2D, count };
  }

  it('draws a 1024x1024 checkerboard without creating per-loop arrays', () => {
    const sel = makeSelection(1024, 1024, (x, y) => (x + y) % 2 === 0);
    const { ctx, count } = makeCountingCtx();
    const subarray = vi.spyOn(Float32Array.prototype, 'subarray');
    drawMarchingAnts(ctx, sel, 1);
    expect(subarray).not.toHaveBeenCalled();
    subarray.mockRestore();
    expect(count).toEqual({ moveTo: 524_288, lineTo: 524_288 * 4 });
  }, 30_000);

  it('falls back to the bounding box when the boundary is pathologically long', () => {
    // 2048x2048 の市松は約 840 万辺で上限超え。左右 1 列は未選択にして矩形の位置も確かめる。
    const sel = makeSelection(2048, 2048, (x, y) => x > 0 && x < 2047 && (x + y) % 2 === 0);
    const loops = extractSelectionLoops(sel);
    expect(loops.map((loop) => Array.from(loop))).toEqual([[1, 0, 2047, 0, 2047, 2048, 1, 2048, 1, 0]]);
    const { ctx, count } = makeCountingCtx();
    drawMarchingAnts(ctx, sel, 1);
    expect(count).toEqual({ moveTo: 1, lineTo: 4 });
  }, 30_000);

  it('draws dual-contrast brush cursor for brush/eraser/liquify and skips pan', () => {
    const { ctx: brushCtx } = makeMockCtx();
    drawBrushCursor(brushCtx, { x: 20, y: 30 }, 24, 1, 'brush', 0.5);
    expect(brushCtx.arc).toHaveBeenCalledTimes(2);
    expect(brushCtx.stroke).toHaveBeenCalled();

    const { ctx: panCtx } = makeMockCtx();
    drawBrushCursor(panCtx, { x: 20, y: 30 }, 24, 1, 'pan', 0);
    expect(panCtx.arc).not.toHaveBeenCalled();
  });
  // Canvas.tsx のカーソル保護(ソース文字列検査)
  it('Canvas: overlay import failure is caught and cursor stays crosshair until loaded', () => {
    const src = readFileSync('src/ui/Canvas.tsx', 'utf8');
    expect(src).toMatch(/import\('\.\/canvas-overlays'\)[\s\S]*?\.catch\(\(\) => \{\}\)/);
    expect(src).toContain("brushCursor && overlayModRef.current ? 'none' : 'crosshair'");
  });
});
