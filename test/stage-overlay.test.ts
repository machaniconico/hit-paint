import { describe, expect, it } from 'vitest';
import type { Selection, VectorPath } from '../src/types';
import {
  hitTestHandle,
  selectStageOverlayScene,
  selectionBounds,
  type StageOverlayScene,
} from '../src/state/selectors/overlay';
import { selectionBounds as selectionBoundsFromSlice } from '../src/state/slices/selection-slice';

function selection(width: number, height: number, filled: Array<[number, number]>): Selection {
  const mask = new Uint8ClampedArray(width * height);
  for (const [x, y] of filled) mask[y * width + x] = 255;
  return { mask, width, height };
}

describe('stage overlay selection bounds', () => {
  it('shares the production selectionBounds implementation with the store slice', () => {
    expect(selectionBoundsFromSlice).toBe(selectionBounds);
  });

  it('returns null for empty or missing selections', () => {
    expect(selectStageOverlayScene({ selection: null, penPath: null }).selectionBounds).toBeNull();
    expect(selectStageOverlayScene({ selection: selection(4, 3, []), penPath: null }).selectionBounds).toBeNull();
    expect(selectionBounds(selection(4, 3, []))).toBeNull();
  });

  it('ignores selection masks with missing pixels', () => {
    const incomplete = { width: 4, height: 3, mask: new Uint8ClampedArray(1) };
    expect(selectStageOverlayScene({ selection: incomplete }).selectionBounds).toBeNull();
  });

  it('finds sparse selection bounds without changing the mask', () => {
    const sparse = selection(8, 6, [[1, 2], [5, 2], [3, 5]]);
    const before = Array.from(sparse.mask);

    const scene = selectStageOverlayScene({ selection: sparse, penPath: null });

    expect(scene.selectionBounds).toEqual({ x: 1, y: 2, w: 5, h: 4 });
    expect(Array.from(sparse.mask)).toEqual(before);
  });

  it('keeps an empty scene free of handles', () => {
    const scene = selectStageOverlayScene({});
    expect(scene).toEqual({ selectionBounds: null, penPathClosed: false, handles: [] });
  });
});

describe('stage overlay pen handles', () => {
  it('orders anchor, in and out handles per point with original indexes', () => {
    const penPath: VectorPath = {
      closed: true,
      points: [
        { x: 10, y: 20, inX: 8, inY: 18, outX: 12, outY: 22 },
        { x: 30, y: 40, outX: 32, outY: 42 },
      ],
    };

    const scene = selectStageOverlayScene({ selection: null, penPath });

    expect(scene.penPathClosed).toBe(true);
    expect(scene.handles).toEqual([
      { kind: 'anchor', pointIndex: 0, x: 10, y: 20 },
      { kind: 'in', pointIndex: 0, x: 8, y: 18 },
      { kind: 'out', pointIndex: 0, x: 12, y: 22 },
      { kind: 'anchor', pointIndex: 1, x: 30, y: 40 },
      { kind: 'out', pointIndex: 1, x: 32, y: 42 },
    ]);
  });

  it('skips incomplete and non-finite control coordinates', () => {
    const penPath = {
      closed: false,
      points: [
        { x: 1, y: 2, inX: 3, outX: 4 },
        { x: Number.NaN, y: 6, inX: 7, inY: Number.POSITIVE_INFINITY },
        { x: 8, y: 9, inX: 10, inY: 11, outX: Number.NaN, outY: 12 },
      ],
    } as VectorPath;

    const scene = selectStageOverlayScene({ selection: null, penPath });

    expect(scene.penPathClosed).toBe(false);
    expect(scene.handles).toEqual([
      { kind: 'anchor', pointIndex: 0, x: 1, y: 2 },
      { kind: 'anchor', pointIndex: 2, x: 8, y: 9 },
      { kind: 'in', pointIndex: 2, x: 10, y: 11 },
    ]);
  });

  it('clones handles so neither source nor scene aliases the other', () => {
    const penPath: VectorPath = {
      closed: false,
      points: [{ x: 1, y: 2, inX: 3, inY: 4, outX: 5, outY: 6 }],
    };
    const source = { selection: null, penPath };

    const scene = selectStageOverlayScene(source);
    const original = scene.handles.map((handle) => ({ ...handle }));

    penPath.points[0].x = 100;
    penPath.points[0].outX = 200;
    expect(scene.handles).toEqual(original);

    (scene.handles[0] as { x: number }).x = 999;
    expect(penPath.points[0].x).toBe(100);
    expect(source.penPath).toBe(penPath);
  });

  it('handles empty and sparse point arrays without throwing', () => {
    expect(selectStageOverlayScene({ penPath: { closed: true, points: [] } }).handles).toEqual([]);

    const sparse = { closed: false, points: new Array(3) } as unknown as VectorPath;
    sparse.points[1] = { x: 4, y: 5 };
    const scene = selectStageOverlayScene({ penPath: sparse });
    expect(scene.handles).toEqual([{ kind: 'anchor', pointIndex: 1, x: 4, y: 5 }]);
  });
});

describe('hitTestHandle', () => {
  const scene: StageOverlayScene = selectStageOverlayScene({
    penPath: {
      closed: false,
      points: [
        { x: 10, y: 10 },
        { x: 20, y: 10, outX: 20, outY: 20 },
      ],
    },
  });

  it('returns the nearest handle inside an inclusive radius', () => {
    expect(hitTestHandle(scene, { x: 11, y: 10 }, 1)).toBe(scene.handles[0]);
    expect(hitTestHandle(scene, { x: 10, y: 11 }, 1)).toBe(scene.handles[0]);
    expect(hitTestHandle(scene, { x: 20, y: 18 }, 2)).toBe(scene.handles[2]);
    expect(hitTestHandle(scene, { x: 20, y: 17.9 }, 2)).toBeNull();
  });

  it('honors the first handle when distances tie', () => {
    const tied: StageOverlayScene = {
      selectionBounds: null,
      penPathClosed: false,
      handles: [
        { kind: 'anchor', pointIndex: 0, x: 5, y: 0 },
        { kind: 'in', pointIndex: 1, x: 0, y: 5 },
      ],
    };

    expect(hitTestHandle(tied, { x: 0, y: 0 }, 5)).toBe(tied.handles[0]);
    expect(hitTestHandle(tied, { x: 0, y: 0 }, 4.999)).toBeNull();
  });

  it('returns null for invalid radius, point or missing target', () => {
    expect(hitTestHandle(scene, { x: 10, y: 10 }, -1)).toBeNull();
    expect(hitTestHandle(scene, { x: 10, y: 10 }, Number.NaN)).toBeNull();
    expect(hitTestHandle(scene, { x: 10, y: 10 }, Number.POSITIVE_INFINITY)).toBeNull();
    expect(hitTestHandle(scene, { x: Number.NaN, y: 10 }, 100)).toBeNull();
    expect(hitTestHandle(scene, { x: 10, y: Number.NEGATIVE_INFINITY }, 100)).toBeNull();
    expect(hitTestHandle(scene, { x: 100, y: 100 }, 5)).toBeNull();
  });

  it.each([1e-200, 1e200])('compares finite distances at scale %s without overflow or underflow', (scale) => {
    const far = { kind: 'anchor', pointIndex: 0, x: scale * 2, y: 0 } as const;
    const near = { kind: 'anchor', pointIndex: 1, x: scale, y: 0 } as const;
    const scene = { selectionBounds: null, penPathClosed: false, handles: [far, near] };
    expect(hitTestHandle(scene, { x: 0, y: 0 }, scale)).toBe(near);
    expect(hitTestHandle(scene, { x: 0, y: 0 }, scale / 2)).toBeNull();
  });

  it('skips non-finite handle coordinates', () => {
    const dirty: StageOverlayScene = {
      selectionBounds: null,
      penPathClosed: false,
      handles: [
        { kind: 'anchor', pointIndex: 0, x: Number.NaN, y: 0 },
        { kind: 'in', pointIndex: 1, x: 1, y: Number.POSITIVE_INFINITY },
        { kind: 'out', pointIndex: 2, x: 2, y: 2 },
      ],
    };

    expect(hitTestHandle(dirty, { x: 2, y: 2 }, 0)).toBe(dirty.handles[2]);
  });
});
