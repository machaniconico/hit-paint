import { describe, expect, it } from 'vitest';
import {
  alignSmartShape,
  booleanShapeMask,
  generatePresetShapeVector,
  normalizeShapeInput,
  rotateSmartShape,
  scaleSmartShape,
  shapeToVectorLayerData,
  shapeToVectorPath,
  type SmartPresetShapeKind,
} from '../../src/vector/smart-shape-ops';
import {
  addControlPoint,
  applyVectorTaper,
  connectVectorLines,
  deleteControlPoint,
  moveControlPoint,
  redrawVectorLineWidth,
  redrawVectorSegment,
  restyleVectorLayer,
  simplifyVectorLayer,
  splitVectorLine,
  toggleCornerPoint,
} from '../../src/vector/vector-correction';
import { rasterizeShape } from '../../src/vector/shape';
import { Smax } from '../../src/core/shape-budget';
import { flattenPath } from '../../src/vector/path';
import type { PathPoint, ShapeData, VectorLayerData } from '../../src/types';

describe('Smart Shape Complete Toolkit', () => {
  const baseRect: ShapeData = {
    shape: 'rounded-rect',
    x: 10,
    y: 10,
    width: 40,
    height: 20,
    cornerRadius: 6,
    style: {
      fill: { r: 255, g: 0, b: 0, a: 255 },
      stroke: { color: { r: 0, g: 0, b: 0, a: 255 }, width: 2 },
    },
  };

  it('converts all 6 base shapes to editable VectorPath / VectorLayerData with rotation', () => {
    for (const kind of ['rect', 'rounded-rect', 'ellipse', 'polygon', 'star', 'line'] as const) {
      const path = shapeToVectorPath({ ...baseRect, shape: kind }, 30);
      expect(path.points.length).toBeGreaterThanOrEqual(2);
    }
    const vec = shapeToVectorLayerData(baseRect, { rotationDeg: 45, dashArray: [6, 4] });
    expect(vec.subpaths.length).toBe(1);
    expect(vec.subpaths[0].stroke?.dashArray).toEqual([6, 4]);
    expect(vec.subpaths[0].path.closed).toBe(true);
  });

  it('generates all 8 extended smart shape presets as editable VectorLayerData', () => {
    const presets: SmartPresetShapeKind[] = [
      'arrow', 'heart', 'gear', 'speech-bubble', 'spiral', 'wave', 'cross', 'diamond',
    ];
    for (const kind of presets) {
      const vec = generatePresetShapeVector(
        kind,
        { x: 0, y: 0, width: 64, height: 64 },
        baseRect.style,
      );
      expect(vec.subpaths.length).toBe(1);
      expect(vec.subpaths[0].path.points.length).toBeGreaterThanOrEqual(4);
    }
  });

  it('supports boolean operations, aspect-locked scaling, and canvas alignment', () => {
    const a: ShapeData = { ...baseRect, shape: 'rect', x: 4, y: 4, width: 16, height: 16 };
    const b: ShapeData = { ...baseRect, shape: 'rect', x: 12, y: 4, width: 16, height: 16 };
    const u = booleanShapeMask(a, b, 'union', 32, 32);
    const i = booleanShapeMask(a, b, 'intersect', 32, 32);
    const s = booleanShapeMask(a, b, 'subtract', 32, 32);
    const x = booleanShapeMask(a, b, 'xor', 32, 32);
    const count = (m: Uint8ClampedArray) => m.reduce((acc, v) => acc + (v > 0 ? 1 : 0), 0);
    expect(count(u)).toBeGreaterThan(count(i));
    expect(count(s)).toBeGreaterThan(0);
    expect(count(x)).toBe(count(u) - count(i));

    const scaled = scaleSmartShape(baseRect, 80, 999, true);
    expect(scaled.width).toBe(80);
    expect(scaled.height).toBe(40); // 2:1 aspect preserved

    const centered = alignSmartShape(baseRect, 100, 100, 'hcenter');
    expect(centered.x).toBe(30);
  });
});

describe('CSP Vector Line Correction Suite (線修正系統完備)', () => {
  const sampleData: VectorLayerData = {
    subpaths: [
      {
        path: {
          closed: false,
          points: [
            { x: 0, y: 10, pressure: 0.4 },
            { x: 20, y: 10, pressure: 0.8 },
            { x: 40, y: 10, pressure: 1.0 },
          ],
        },
        stroke: { color: { r: 0, g: 0, b: 0, a: 255 }, width: 4 },
      },
    ],
  };

  it('moves, adds (with pressure interpolation), deletes, toggles corner/smooth, and splits control points', () => {
    const moved = moveControlPoint(sampleData, 0, 1, 0, 5);
    expect(moved.subpaths[0].path.points[1].y).toBe(15);

    const added = addControlPoint(sampleData, 10, 10, 8);
    expect(added.subpaths[0].path.points.length).toBe(4);
    expect(added.subpaths[0].path.points[1].pressure).toBeCloseTo(0.6, 4);

    const toggledSmooth = toggleCornerPoint(sampleData, 20, 10, 5);
    expect(toggledSmooth.subpaths[0].path.points[1].inX).toBeDefined();
    expect(toggledSmooth.subpaths[0].path.points[1].outX).toBeDefined();

    const toggledCorner = toggleCornerPoint(toggledSmooth, 20, 10, 5);
    expect(toggledCorner.subpaths[0].path.points[1].inX).toBeUndefined();

    const split = splitVectorLine(sampleData, 20, 10, 5);
    expect(split.subpaths.length).toBe(2);

    const deleted = deleteControlPoint(sampleData, 20, 10, 5);
    expect(deleted.subpaths[0].path.points.length).toBe(2);
  });

  it('simplifies lines while removing short debris, connects nearby open endpoints, and applies taper', () => {
    const dense: VectorLayerData = {
      subpaths: [
        {
          path: {
            closed: false,
            points: [
              { x: 0, y: 0, pressure: 1 },
              { x: 10, y: 0.2, pressure: 1 },
              { x: 20, y: -0.1, pressure: 1 },
              { x: 30, y: 0, pressure: 1 },
            ],
          },
          stroke: { color: { r: 0, g: 0, b: 0, a: 255 }, width: 3 },
        },
        {
          path: { closed: false, points: [{ x: 50, y: 50 }, { x: 51, y: 50 }] }, // 1px debris
          stroke: { color: { r: 0, g: 0, b: 0, a: 255 }, width: 3 },
        },
      ],
    };
    const simplified = simplifyVectorLayer(dense, 1.0, 3.0);
    expect(simplified.subpaths.length).toBe(1);
    expect(simplified.subpaths[0].path.points.length).toBe(2);

    const twoLines: VectorLayerData = {
      subpaths: [
        {
          path: { closed: false, points: [{ x: 0, y: 0 }, { x: 20, y: 0 }] },
          stroke: { color: { r: 0, g: 0, b: 0, a: 255 }, width: 3 },
        },
        {
          path: { closed: false, points: [{ x: 25, y: 0 }, { x: 50, y: 0 }] },
          stroke: { color: { r: 0, g: 0, b: 0, a: 255 }, width: 3 },
        },
      ],
    };
    const connected = connectVectorLines(twoLines, 10);
    expect(connected.subpaths.length).toBe(1);
    expect(connected.subpaths[0].path.points.length).toBe(4);

    const tapered = applyVectorTaper(connected, 0.25, 0.25, 0.1);
    const pts = tapered.subpaths[0].path.points;
    expect(pts[0].pressure!).toBeCloseTo(0.1, 3);
    expect(pts[pts.length - 1].pressure!).toBeCloseTo(0.1, 3);
  });

  it('redraws vector segment, redraws vector line width, and restyles vector layer', () => {
    const redrawn = redrawVectorSegment(
      sampleData,
      [
        { x: 1, y: 10, pressure: 0.5, t: 0 },
        { x: 20, y: 25, pressure: 0.9, t: 10 },
        { x: 39, y: 10, pressure: 0.5, t: 20 },
      ],
      10,
    );
    expect(redrawn.subpaths[0].path.points[1].y).toBe(25);

    const widthRedrawn = redrawVectorLineWidth(
      sampleData,
      [{ x: 0, y: 10, pressure: 1.8, t: 0 }],
      8,
    );
    expect(widthRedrawn.subpaths[0].path.points[0].pressure!).toBeGreaterThan(1.0);

    const restyled = restyleVectorLayer(sampleData, {
      color: { r: 255, g: 0, b: 0, a: 255 },
      width: 8,
      dashArray: [10, 4],
    });
    expect(restyled.subpaths[0].stroke?.color.r).toBe(255);
    expect(restyled.subpaths[0].stroke?.width).toBe(8);
    expect(restyled.subpaths[0].stroke?.dashArray).toEqual([10, 4]);
  });
});

describe('Smart Shape 回帰: 入力補正・既定値統一・属性保持・ガード', () => {
  const style = { fill: { r: 1, g: 2, b: 3, a: 255 }, stroke: null };
  const dims = { x: 10, y: 20, width: 60, height: 40 };

  it('縦横比ロックで anchorAxis=height のとき高さ基準で幅を求める', () => {
    const rect: ShapeData = { shape: 'rect', ...dims, style };
    const byHeight = scaleSmartShape(rect, 60, 80, true, 'height');
    expect(byHeight.height).toBe(80);
    expect(byHeight.width).toBe(120);
    const byWidth = scaleSmartShape(rect, 120, 40, true);
    expect(byWidth.width).toBe(120);
    expect(byWidth.height).toBe(80);
    expect(scaleSmartShape(rect, Number.NaN, 50, false)).toMatchObject({ width: 60, height: 50 });
  });

  it('sides 省略の polygon / star が shape.ts と同じ頂点数・短辺基準半径になる', () => {
    for (const kind of ['polygon', 'star'] as const) {
      const shape: ShapeData = { shape: kind, ...dims, style };
      const path = shapeToVectorPath(shape);
      expect(path.points.length).toBe(kind === 'star' ? 10 : 3);
      const cx = dims.x + dims.width / 2;
      const cy = dims.y + dims.height / 2;
      const r = Math.min(dims.width, dims.height) / 2;
      for (let i = 0; i < path.points.length; i += kind === 'star' ? 2 : 1) {
        expect(Math.hypot(path.points[i].x - cx, path.points[i].y - cy)).toBeCloseTo(r, 6);
      }
    }
    const tri: ShapeData = { shape: 'polygon', ...dims, style };
    const direct = booleanShapeMask(tri, tri, 'union', 100, 100);
    const raster = rasterizeShape(tri, 100, 100);
    const count = (m: ArrayLike<number>, step: number, off: number) => {
      let n = 0;
      for (let i = off; i < m.length; i += step) if (m[i] > 0) n += 1;
      return n;
    };
    expect(Math.abs(count(direct, 1, 0) - count(raster, 4, 3))).toBeLessThanOrEqual(count(raster, 4, 3) * 0.1);
  });

  it('rotateSmartShape が pressure / opacity を保持する', () => {
    const rotated = rotateSmartShape(
      { closed: false, points: [{ x: 0, y: 0, pressure: 0.3, opacity: 0.5 }, { x: 10, y: 0, pressure: 0.9 }] },
      90, 5, 0,
    );
    expect(rotated.points[0]).toMatchObject({ pressure: 0.3, opacity: 0.5 });
    expect(rotated.points[1].pressure).toBe(0.9);
    expect(rotated.points[1].opacity).toBeUndefined();
    expect(rotated.points[1].y).toBeCloseTo(5, 6);
    const spiral = generatePresetShapeVector('spiral', { x: 0, y: 0, width: 50, height: 50 }, style, { rotationDeg: 30 });
    expect(spiral.subpaths[0].path.points.every((p) => p.pressure !== undefined)).toBe(true);
  });

  it('alignSmartShape はキャンバスより大きい図形でも負座標を許可する', () => {
    const big: ShapeData = { shape: 'rect', x: 0, y: 0, width: 200, height: 150, style };
    expect(alignSmartShape(big, 100, 100, 'right').x).toBe(-100);
    expect(alignSmartShape(big, 100, 100, 'bottom').y).toBe(-50);
    expect(alignSmartShape(big, 100, 100, 'hcenter').x).toBe(-50);
  });

  it('非有限値・過大頂点数をガードする', () => {
    const huge = shapeToVectorPath({ shape: 'polygon', ...dims, sides: 1e12, style }, 0, 100);
    expect(huge.points.length).toBeLessThanOrEqual(Smax(100, false));
    const star = shapeToVectorPath({ shape: 'star', ...dims, sides: Number.POSITIVE_INFINITY, style });
    expect(star.points.length).toBe(10);
    const nan = shapeToVectorPath({ shape: 'polygon', x: Number.NaN, y: 0, width: 50, height: 50, sides: Number.NaN, style });
    expect(nan.points.length).toBe(3);
    expect(nan.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
    const sp = generatePresetShapeVector(
      'spiral', { x: 0, y: 0, width: Number.NaN, height: 50 }, style, { turns: Number.NaN, rotationDeg: Number.POSITIVE_INFINITY },
    );
    expect(sp.subpaths[0].path.points.length).toBe(73);
    expect(sp.subpaths[0].path.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
  });

  it('normalizeShapeInput が辺数・角丸・内径比を補正し非有限は null', () => {
    expect(normalizeShapeInput('sides', 2.4)).toBe(3);
    expect(normalizeShapeInput('sides', 7.6)).toBe(8);
    expect(normalizeShapeInput('sides', 1e9, 100)).toBe(100);
    expect(normalizeShapeInput('cornerRadius', -5)).toBe(0);
    expect(normalizeShapeInput('cornerRadius', 9.5, 8)).toBe(8);
    expect(normalizeShapeInput('innerRatio', 1.5)).toBe(1);
    expect(normalizeShapeInput('innerRatio', -1)).toBe(0);
    expect(normalizeShapeInput('sides', Number.NaN)).toBeNull();
    expect(normalizeShapeInput('innerRatio', Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe('ベクター線修正 回帰: 閉路・ベジェ保持・結合・単純化・入り抜き・スタイル', () => {
  const black = { r: 0, g: 0, b: 0, a: 255 };
  const square = (): VectorLayerData => ({
    subpaths: [
      {
        path: {
          closed: true,
          points: [
            { x: 0, y: 0 },
            { x: 40, y: 0 },
            { x: 40, y: 40 },
            { x: 0, y: 40 },
          ],
        },
        stroke: { color: black, width: 2 },
      },
    ],
  });
  const xy = (pts: readonly PathPoint[]) => pts.map((p) => [p.x, p.y]);
  const bez = (a: PathPoint, b: PathPoint, t: number) => {
    const mt = 1 - t;
    return {
      x: mt ** 3 * a.x + 3 * mt * mt * t * a.outX! + 3 * mt * t * t * b.inX! + t ** 3 * b.x,
      y: mt ** 3 * a.y + 3 * mt * mt * t * a.outY! + 3 * mt * t * t * b.inY! + t ** 3 * b.y,
    };
  };

  it('閉路を制御点で切断すると一周する開路になり、閉じ辺が残る', () => {
    const split = splitVectorLine(square(), 0, 0, 5);
    expect(split.subpaths.length).toBe(1);
    const sp = split.subpaths[0];
    expect(sp.path.closed).toBe(false);
    expect(xy(sp.path.points)).toEqual([[0, 0], [40, 0], [40, 40], [0, 40], [0, 0]]);

    const mid = splitVectorLine(square(), 40, 20, 5);
    expect(xy(mid.subpaths[0].path.points)).toEqual([[40, 20], [40, 40], [0, 40], [0, 0], [40, 0], [40, 20]]);
  });

  it('閉路の閉じ辺(末尾→先頭)の途中で切断しても辺が消えない', () => {
    const split = splitVectorLine(square(), 0, 20, 5);
    expect(split.subpaths.length).toBe(1);
    expect(xy(split.subpaths[0].path.points)).toEqual([[0, 20], [0, 0], [40, 0], [40, 40], [0, 40], [0, 20]]);
  });

  it('2 点線分は線分上への投影点で 2 本に分割され、筆圧が補間される', () => {
    const line: VectorLayerData = {
      subpaths: [{
        path: { closed: false, points: [{ x: 0, y: 0, pressure: 0.2 }, { x: 40, y: 0, pressure: 1 }] },
        stroke: { color: black, width: 2 },
      }],
    };
    const split = splitVectorLine(line, 20, 3, 5);
    expect(split.subpaths.length).toBe(2);
    expect(xy(split.subpaths[0].path.points)).toEqual([[0, 0], [20, 0]]);
    expect(xy(split.subpaths[1].path.points)).toEqual([[20, 0], [40, 0]]);
    expect(split.subpaths[0].path.points[1].pressure).toBeCloseTo(0.6, 6);
    expect(split.subpaths[1].path.points[0].pressure).toBeCloseTo(0.6, 6);
    // 端点付近は切らない
    expect(splitVectorLine(line, 0, 0, 0.5)).toBe(line);
  });

  it('閉路の描き直しは閉じ辺側の弧だけを置換し、配列全体を置換しない', () => {
    const redrawn = redrawVectorSegment(
      square(),
      [
        { x: 0, y: 39, pressure: 0.5, t: 0 },
        { x: -6, y: 20, pressure: 0.5, t: 1 },
        { x: 0, y: 1, pressure: 0.5, t: 2 },
      ],
      4,
    );
    const pts = redrawn.subpaths[0].path.points;
    expect(redrawn.subpaths[0].path.closed).toBe(true);
    expect(xy(pts)).toEqual([[0, 39], [-6, 20], [0, 1], [40, 0], [40, 40]]);

    // 逆方向(前進弧側)の軌跡: (40,0)→(40,40) を右側へ膨らませる
    const right = redrawVectorSegment(
      square(),
      [
        { x: 40, y: 1, pressure: 0.5, t: 0 },
        { x: 46, y: 20, pressure: 0.5, t: 1 },
        { x: 40, y: 39, pressure: 0.5, t: 2 },
      ],
      4,
    );
    expect(xy(right.subpaths[0].path.points)).toEqual([[40, 1], [46, 20], [40, 39], [0, 40], [0, 0]]);

    // 後退側の弧: (0,0) から (40,0) へ、下側を回る軌跡 → 上辺以外の 3 辺を置換
    const around = redrawVectorSegment(
      square(),
      [
        { x: 40, y: 1, pressure: 0.5, t: 0 },
        { x: 45, y: 45, pressure: 0.5, t: 1 },
        { x: -5, y: 45, pressure: 0.5, t: 2 },
        { x: 0, y: 1, pressure: 0.5, t: 3 },
      ],
      4,
    );
    expect(xy(around.subpaths[0].path.points)).toEqual([[40, 1], [45, 45], [-5, 45], [0, 1]]);

    const backward = redrawVectorSegment(
      square(),
      [
        { x: 0, y: 1, pressure: 0.5, t: 0 },
        { x: -5, y: 45, pressure: 0.5, t: 1 },
        { x: 45, y: 45, pressure: 0.5, t: 2 },
        { x: 40, y: 1, pressure: 0.5, t: 3 },
      ],
      4,
    );
    expect(xy(backward.subpaths[0].path.points)).toEqual([[40, 1], [45, 45], [-5, 45], [0, 1]]);
  });

  it('ベジェ区間への制御点追加は曲線上の最近点で de Casteljau 分割し形状を保つ', () => {
    const a: PathPoint = { x: 0, y: 0, outX: 10, outY: 40, pressure: 0.2 };
    const b: PathPoint = { x: 60, y: 0, inX: 50, inY: 40, pressure: 1 };
    const data: VectorLayerData = {
      subpaths: [{ path: { closed: false, points: [a, b] }, stroke: { color: black, width: 2 } }],
    };
    const onCurve = bez(a, b, 0.3);
    const added = addControlPoint(data, onCurve.x, onCurve.y, 4);
    const [na, mid, nb] = added.subpaths[0].path.points;
    expect(added.subpaths[0].path.points.length).toBe(3);
    // 曲線上の点(弦 y=0 への投影ではない)
    expect(mid.x).toBeCloseTo(onCurve.x, 3);
    expect(mid.y).toBeCloseTo(onCurve.y, 3);
    expect(mid.inX).toBeDefined();
    expect(mid.outX).toBeDefined();
    // 筆圧は描画側と同じく弧長比で補間する(生の t=0.3 ではない)
    const arcTo = (t1: number) => {
      let len = 0;
      let prev = bez(a, b, 0);
      for (let k = 1; k <= 2000; k += 1) {
        const q = bez(a, b, (t1 * k) / 2000);
        len += Math.hypot(q.x - prev.x, q.y - prev.y);
        prev = q;
      }
      return len;
    };
    expect(mid.pressure).toBeCloseTo(0.2 + 0.8 * (arcTo(0.3) / arcTo(1)), 3);
    // 分割後の 2 曲線が元曲線と一致
    for (let i = 0; i <= 10; i += 1) {
      const s = i / 10;
      const left = bez(na, mid, s);
      const origL = bez(a, b, 0.3 * s);
      expect(left.x).toBeCloseTo(origL.x, 3);
      expect(left.y).toBeCloseTo(origL.y, 3);
      const rightP = bez(mid, nb, s);
      const origR = bez(a, b, 0.3 + 0.7 * s);
      expect(rightP.x).toBeCloseTo(origR.x, 3);
      expect(rightP.y).toBeCloseTo(origR.y, 3);
    }
  });

  it('端点接続は 4 組の最短ペアを選び、反転時は in/out ハンドルを交換する', () => {
    const data: VectorLayerData = {
      subpaths: [
        { path: { closed: false, points: [{ x: 0, y: 0 }, { x: 20, y: 0 }] }, stroke: { color: black, width: 3 } },
        {
          path: {
            closed: false,
            points: [
              { x: 29, y: 0, outX: 26, outY: 3 },
              { x: 21, y: 0, inX: 24, inY: 3 },
            ],
          },
          stroke: { color: black, width: 3 },
        },
      ],
    };
    const joined = connectVectorLines(data, 10);
    expect(joined.subpaths.length).toBe(1);
    const pts = joined.subpaths[0].path.points;
    expect(xy(pts)).toEqual([[0, 0], [20, 0], [21, 0], [29, 0]]);
    expect(pts[2]).toMatchObject({ outX: 24, outY: 3 });
    expect(pts[2].inX).toBeUndefined();
    expect(pts[3]).toMatchObject({ inX: 26, inY: 3 });
    expect(pts[3].outX).toBeUndefined();
  });

  it('線幅・破線が異なるパス同士は結合しない', () => {
    const mk = (width: number, dashArray?: number[]): VectorLayerData['subpaths'][number] => ({
      path: { closed: false, points: [{ x: 0, y: 0 }, { x: 20, y: 0 }] },
      stroke: { color: black, width, ...(dashArray ? { dashArray } : {}) },
    });
    const other = (width: number, dashArray?: number[]) => {
      const sp = mk(width, dashArray);
      return { ...sp, path: { closed: false, points: [{ x: 22, y: 0 }, { x: 40, y: 0 }] } };
    };
    expect(connectVectorLines({ subpaths: [mk(3), other(5)] }, 10).subpaths.length).toBe(2);
    expect(connectVectorLines({ subpaths: [mk(3), other(3, [6, 4])] }, 10).subpaths.length).toBe(2);
    expect(connectVectorLines({ subpaths: [mk(3, [6, 4]), other(3, [6, 4])] }, 10).subpaths.length).toBe(1);
  });

  it('単純化は筆圧・不透明度の補間誤差も評価する', () => {
    const line = (attr: 'pressure' | 'opacity'): VectorLayerData => ({
      subpaths: [{
        path: {
          closed: false,
          points: [0, 10, 20, 30, 40].map((x) => ({ x, y: 0, [attr]: 0.2 + Math.abs(x - 20) * 0.04 })),
        },
        stroke: { color: black, width: 2 },
      }],
    });
    for (const attr of ['pressure', 'opacity'] as const) {
      const out = simplifyVectorLayer(line(attr), 1);
      expect(xy(out.subpaths[0].path.points)).toEqual([[0, 0], [20, 0], [40, 0]]);
      expect(out.subpaths[0].path.points[1][attr]).toBe(0.2);
    }
    // 属性が一定なら中間点は除去される
    const flat: VectorLayerData = {
      subpaths: [{
        path: { closed: false, points: [0, 10, 20].map((x) => ({ x, y: 0, pressure: 0.5 })) },
        stroke: { color: black, width: 2 },
      }],
    };
    expect(simplifyVectorLayer(flat, 1).subpaths[0].path.points.length).toBe(2);
  });

  it('短線削除はベジェ区間を弦長ではなく弧長で判定し、長い曲線を消さない', () => {
    // 端点間の弦長は 1px だが、曲線は y=170 まで膨らむ(弧長 ~300px)
    const curve: VectorLayerData = {
      subpaths: [{
        path: {
          closed: false,
          points: [
            { x: 20, y: 20, outX: 20, outY: 220 },
            { x: 21, y: 20, inX: 21, inY: 220 },
          ],
        },
        stroke: { color: black, width: 2 },
      }],
    };
    // UI 既定値(許容 2.0px / 短線削除 2px)
    const out = simplifyVectorLayer(curve, 2.0, 2);
    expect(out.subpaths.length).toBe(1);
    expect(out.subpaths[0].path.points).toEqual(curve.subpaths[0].path.points);
    // ハンドルの無い 1px の直線は従来どおり短線として削除される
    const shortLine: VectorLayerData = {
      subpaths: [{
        path: { closed: false, points: [{ x: 20, y: 20 }, { x: 21, y: 20 }] },
        stroke: { color: black, width: 2 },
      }],
    };
    expect(simplifyVectorLayer(shortLine, 2.0, 2).subpaths.length).toBe(0);
  });

  it('単純化はアンカーが一直線でもベジェ曲線の山と谷を保持する', () => {
    const path = {
      closed: false,
      points: [
        { x: 0, y: 50, outX: 0, outY: 50 },
        { x: 10, y: 50, inX: 10, inY: 150, outX: 10, outY: -50 },
        { x: 20, y: 50, inX: 20, inY: 50 },
      ],
    };
    const data: VectorLayerData = { subpaths: [{ path, stroke: { color: black, width: 2 } }] };
    const simplified = simplifyVectorLayer(data, 2, 2);
    const before = flattenPath(path).map((p) => p.y);
    const after = flattenPath(simplified.subpaths[0].path).map((p) => p.y);
    expect(Math.min(...after)).toBeCloseTo(Math.min(...before), 6);
    expect(Math.max(...after)).toBeCloseTo(Math.max(...before), 6);
  });

  it('塗りのある閉路は大きな許容値でも非退化な 3 頂点以上を保持する', () => {
    const filled: VectorLayerData = {
      subpaths: [{
        path: { closed: true, points: square().subpaths[0].path.points },
        fill: { r: 255, g: 0, b: 0, a: 255 },
        stroke: null,
      }],
    };
    const pts = simplifyVectorLayer(filled, 1000).subpaths[0].path.points;
    expect(pts.length).toBeGreaterThanOrEqual(3);
    let area = 0;
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i];
      const q = pts[(i + 1) % pts.length];
      area += p.x * q.y - q.x * p.y;
    }
    expect(Math.abs(area / 2)).toBeGreaterThan(1);
  });

  it('大量点でもスタック枯渇せず単純化できる(非再帰)', () => {
    // 交互ジグザグは分割が片側へ 1 点ずつ進むため、再帰実装は 12000 点で呼び出しスタックが溢れる
    const n = 12000;
    const points: PathPoint[] = [];
    for (let i = 0; i < n; i += 1) points.push({ x: i, y: i % 2 === 0 ? 0 : 1, pressure: 1 });
    const data: VectorLayerData = {
      subpaths: [{ path: { closed: false, points }, stroke: { color: black, width: 2 } }],
    };
    const keepAll = simplifyVectorLayer(data, 0.1);
    expect(keepAll.subpaths[0].path.points.length).toBe(n);
    const coarse = simplifyVectorLayer(data, 2);
    expect(xy(coarse.subpaths[0].path.points)).toEqual([[0, 0], [n - 1, 1]]);
  });

  it('孤立角の「滑らか」化で隣接区間のハンドルも生成され path.ts で曲線化される', () => {
    const data: VectorLayerData = {
      subpaths: [{
        path: { closed: false, points: [{ x: 0, y: 0 }, { x: 20, y: 20 }, { x: 40, y: 0 }] },
        stroke: { color: black, width: 2 },
      }],
    };
    const smooth = toggleCornerPoint(data, 20, 20, 5);
    const [p0, p1, p2] = smooth.subpaths[0].path.points;
    expect(p0.outX).toBeDefined();
    expect(p1.inX).toBeDefined();
    expect(p1.outX).toBeDefined();
    expect(p2.inX).toBeDefined();
    const flat = flattenPath(smooth.subpaths[0].path, 16);
    expect(flat.length).toBe(1 + 2 * 16);
    // 前区間の中点付近が弦 (0,0)-(20,20) から離れている = 曲線になっている
    const q = flat[8];
    expect(Math.abs(q.x - q.y) / Math.SQRT2).toBeGreaterThan(0.5);
    // 角に戻すと直線に戻る
    const corner = toggleCornerPoint(smooth, 20, 20, 5);
    expect(flattenPath(corner.subpaths[0].path, 16).length).toBe(3);
  });

  it('2 点線分の入り抜きは境界に補間点を挿入し中央を細らせない', () => {
    const line: VectorLayerData = {
      subpaths: [{
        path: { closed: false, points: [{ x: 0, y: 0, pressure: 1 }, { x: 100, y: 0, pressure: 1 }] },
        stroke: { color: black, width: 4 },
      }],
    };
    const pts = applyVectorTaper(line, 0.25, 0.25, 0.1).subpaths[0].path.points;
    expect(xy(pts)).toEqual([[0, 0], [25, 0], [75, 0], [100, 0]]);
    expect(pts.map((p) => p.pressure)).toEqual([0.1, 1, 1, 0.1]);
  });

  it('端点が重なるベジェ開路の入り抜きは形状を保ち、弧長の 20% と 80% で筆圧を戻す', () => {
    const path = {
      closed: false,
      points: [
        { x: 0, y: 0, outX: 0, outY: 100 },
        { x: 0, y: 0, inX: 100, inY: 100 },
      ],
    };
    const data: VectorLayerData = { subpaths: [{ path, stroke: { color: black, width: 4 } }] };
    const tapered = applyVectorTaper(data, 0.2, 0.2).subpaths[0].path;
    expect(tapered.closed).toBe(false);
    const pts = tapered.points;
    expect(pts.map((p) => p.pressure)).toEqual([0.12, 1, 1, 0.12]);

    const arcLength = (points: PathPoint[]) => {
      const flat = flattenPath({ closed: false, points }, 256);
      return flat.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x - flat[i].x, p.y - flat[i].y), 0);
    };
    const total = arcLength(path.points);
    expect(arcLength(pts.slice(0, 2)) / total).toBeCloseTo(0.2, 3);
    expect(arcLength(pts.slice(0, 3)) / total).toBeCloseTo(0.8, 3);
    expect(arcLength(pts)).toBeCloseTo(total, 2);

    // y(t) = 300t(1 - t) から境界の t を求め、分割後の各区間を元曲線と比較する。
    const ts = [0, (1 - Math.sqrt(1 - pts[1].y / 75)) / 2, (1 + Math.sqrt(1 - pts[2].y / 75)) / 2, 1];
    for (let i = 0; i < 3; i += 1) {
      for (const u of [0, 0.25, 0.5, 0.75, 1]) {
        const expected = bez(path.points[0], path.points[1], ts[i] + (ts[i + 1] - ts[i]) * u);
        const actual = bez(pts[i], pts[i + 1], u);
        expect(actual.x).toBeCloseTo(expected.x, 6);
        expect(actual.y).toBeCloseTo(expected.y, 6);
      }
    }
  });

  it('スタイル変更は stroke のあるパスに限定し、塗りだけの図形に輪郭を新設しない', () => {
    const data: VectorLayerData = {
      subpaths: [
        { path: { closed: true, points: square().subpaths[0].path.points }, fill: black, stroke: null },
        { path: { closed: true, points: square().subpaths[0].path.points }, fill: black },
        { path: { closed: false, points: [{ x: 0, y: 0 }, { x: 5, y: 5 }] }, stroke: { color: black, width: 3 } },
      ],
    };
    const out = restyleVectorLayer(data, { color: { r: 255, g: 0, b: 0, a: 255 }, width: 6, dashArray: [4, 2] });
    expect(out.subpaths[0].stroke).toBeNull();
    expect(out.subpaths[1].stroke).toBeUndefined();
    expect(out.subpaths[2].stroke).toMatchObject({ color: { r: 255 }, width: 6, dashArray: [4, 2] });
  });
});
