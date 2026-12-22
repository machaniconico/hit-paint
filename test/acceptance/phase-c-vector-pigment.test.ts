import { describe, expect, it } from 'vitest';
import {
  adjustVectorPointWidth,
  fitStrokeToVectorPath,
  flattenPressurePath,
  hasVariablePressure,
  rasterizePressureVectorLayer,
  rasterizePressureVectorStroke,
  rasterizeVectorLayerWithPressure,
  rasterizeVectorStrokeMask,
  simplifyWithPressure,
} from '../../src/vector/pressure-vector';
import {
  applyWatercolorEdge,
  mixPigmentRgb,
  pigmentWeight,
  renderRibbonStroke,
} from '../../src/engine/pigment-mix';
import { rasterizeVectorLayer, setPressureStrokeMask } from '../../src/vector/vector-layer';
import { rasterizeDashedStroke, rasterizeStroke } from '../../src/vector/path';
import { createVectorLayer } from '../../src/domain/layer-factories';
import { useStore } from '../../src/state/store';
import { activeLayer } from '../../src/core/document';
import type { PathPoint, RGBA, VectorLayerData, VectorPath, VectorStroke } from '../../src/types';

const BLACK: RGBA = { r: 0, g: 0, b: 0, a: 255 };
const RED: RGBA = { r: 255, g: 0, b: 0, a: 255 };
const WHITE: RGBA = { r: 255, g: 255, b: 255, a: 255 };

/** 水平線 (4,16)→(28,16)、左端は筆圧 0.2・右端は筆圧 1.0。 */
function taperedLine(): VectorPath {
  return {
    closed: false,
    points: [
      { x: 4, y: 16, pressure: 0.2 },
      { x: 28, y: 16, pressure: 1 },
    ],
  };
}

/** RGBA バッファの列 x で α>0 の行数を数える。 */
function alphaSpan(px: Uint8ClampedArray, w: number, h: number, x: number): number {
  let n = 0;
  for (let y = 0; y < h; y += 1) if (px[(y * w + x) * 4 + 3] > 0) n += 1;
  return n;
}

/** 被覆マスクの列 x で被覆>0 の行数を数える。 */
function maskSpan(m: Uint8ClampedArray, w: number, h: number, x: number): number {
  let n = 0;
  for (let y = 0; y < h; y += 1) if (m[y * w + x] > 0) n += 1;
  return n;
}

describe('Phase C: Pressure Vector Lineart, Perceptual Pigment Mix, Watercolor Edge & Ribbon', () => {
  it('fits freehand samples into pressure-preserving vector path and rasterizes variable width', () => {
    const samples = [
      { x: 4, y: 16, pressure: 0.2, t: 0 },
      { x: 16, y: 16, pressure: 0.6, t: 10 },
      { x: 28, y: 16, pressure: 1.0, t: 20 },
    ];
    const path = fitStrokeToVectorPath(samples, 0.5);
    expect(hasVariablePressure(path)).toBe(true);

    const cov = rasterizePressureVectorStroke(
      path,
      { color: { r: 0, g: 0, b: 0, a: 255 }, width: 10 },
      32,
      32,
    );
    // Right end (pressure 1.0 -> radius 5) should have wider vertical coverage than left end (pressure 0.2 -> radius 1)
    let leftSpan = 0;
    let rightSpan = 0;
    for (let y = 0; y < 32; y += 1) {
      if (cov[y * 32 + 5] > 0) leftSpan += 1;
      if (cov[y * 32 + 27] > 0) rightSpan += 1;
    }
    expect(rightSpan).toBeGreaterThan(leftSpan);

    // Local width adjustment modifies only nearby control points
    const data = {
      subpaths: [{ path, stroke: { color: { r: 0, g: 0, b: 0, a: 255 }, width: 10 } }],
    };
    const thickened = adjustVectorPointWidth(data, 4, 16, 6, 'thicken', 0.5);
    expect(thickened.subpaths[0].path.points[0].pressure!).toBeGreaterThan(
      data.subpaths[0].path.points[0].pressure!,
    );
    const lastIdx = data.subpaths[0].path.points.length - 1;
    expect(thickened.subpaths[0].path.points[lastIdx].pressure).toBe(
      data.subpaths[0].path.points[lastIdx].pressure,
    );

    const pixels = rasterizePressureVectorLayer(thickened, 32, 32);
    expect(pixels[(16 * 32 + 16) * 4 + 3]).toBeGreaterThan(200);
  });

  it('mixes Blue + Yellow perceptually into natural Green (not muddy gray)', () => {
    const blue = { r: 20, g: 80, b: 230, a: 255 };
    const yellow = { r: 250, g: 225, b: 20, a: 255 };
    const mixed = mixPigmentRgb(blue, yellow, 0.5, { amountOfPaint: 0.7, colorStretch: 0.4 });
    // Green channel must clearly dominate both Red and Blue
    expect(mixed.g).toBeGreaterThan(mixed.r + 20);
    expect(mixed.g).toBeGreaterThan(mixed.b + 20);
  });

  it('darkens rim pixels with Watercolor Edge while preserving interior pixels', () => {
    const w = 16;
    const h = 16;
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let y = 3; y <= 12; y += 1) {
      for (let x = 3; x <= 12; x += 1) {
        const i = (y * w + x) * 4;
        buf[i] = 200;
        buf[i + 1] = 160;
        buf[i + 2] = 160;
        buf[i + 3] = 220;
      }
    }
    const edged = applyWatercolorEdge(buf, w, h, { rangePx: 2, darkness: 0.4, opacityBoost: 0.15 });
    const rimIdx = (3 * w + 3) * 4;
    const centerIdx = (8 * w + 8) * 4;
    // Rim is darkened, center is untouched
    expect(edged[rimIdx]).toBeLessThan(buf[rimIdx]);
    expect(edged[centerIdx]).toBe(buf[centerIdx]);
  });

  it('warps a repeating RGBA pattern along a stroke with renderRibbonStroke', () => {
    const w = 32;
    const h = 32;
    const target = new Uint8ClampedArray(w * h * 4);
    // 4x4 red-blue checkered ribbon tile
    const tex = new Uint8ClampedArray(4 * 4 * 4);
    for (let p = 0; p < 16; p += 1) {
      tex[p * 4] = p % 2 === 0 ? 255 : 0;
      tex[p * 4 + 2] = p % 2 === 0 ? 0 : 255;
      tex[p * 4 + 3] = 255;
    }
    renderRibbonStroke(
      target,
      w,
      h,
      [
        { x: 4, y: 16, pressure: 1, t: 0 },
        { x: 28, y: 16, pressure: 1, t: 10 },
      ],
      { width: 4, height: 4, pixels: tex },
      6,
    );
    let painted = 0;
    for (let p = 0; p < w * h; p += 1) {
      if (target[p * 4 + 3] > 0) painted += 1;
    }
    expect(painted).toBeGreaterThan(80);
  });
});

describe('A. 筆圧ベクターと製品経路の接続', () => {
  const stroke: VectorStroke = { color: BLACK, width: 10 };
  const taperedLayer = (): VectorLayerData => ({ subpaths: [{ path: taperedLine(), stroke }] });

  it('A1: 製品経路の rasterizeVectorLayer が筆圧を反映し、rasterizeVectorLayerWithPressure と一致する', () => {
    const viaProduct = rasterizeVectorLayer(taperedLayer(), 32, 32);
    const viaPressure = rasterizeVectorLayerWithPressure(taperedLayer(), 32, 32);
    expect(Array.from(viaProduct)).toEqual(Array.from(viaPressure));
    // 筆圧 1.0 側(右)は筆圧 0.2 側(左)より太い
    expect(alphaSpan(viaProduct, 32, 32, 27)).toBeGreaterThan(alphaSpan(viaProduct, 32, 32, 5) + 4);
  });

  it('A1: layer-factories.createVectorLayer の初期ピクセルが筆圧を反映する', () => {
    const layer = createVectorLayer(32, 32, taperedLayer());
    expect(alphaSpan(layer.pixels!, 32, 32, 27)).toBeGreaterThan(alphaSpan(layer.pixels!, 32, 32, 5) + 4);
  });

  it('A1: store の addVectorLayer / updateActiveVectorLayer / transformActiveVectorLayer が筆圧を反映する', () => {
    useStore.getState().newDocument(32, 32, 'pressure product path');
    useStore.getState().addVectorLayer(taperedLayer());
    let layer = activeLayer(useStore.getState().doc)!;
    expect(alphaSpan(layer.pixels!, 32, 32, 27)).toBeGreaterThan(alphaSpan(layer.pixels!, 32, 32, 5) + 4);

    // 筆圧を逆転(左を太く)して更新 → 太さも逆転する
    const reversed: VectorPath = {
      closed: false,
      points: [
        { x: 4, y: 16, pressure: 1 },
        { x: 28, y: 16, pressure: 0.2 },
      ],
    };
    useStore.getState().updateActiveVectorLayer({ subpaths: [{ path: reversed, stroke }] });
    layer = activeLayer(useStore.getState().doc)!;
    expect(alphaSpan(layer.pixels!, 32, 32, 5)).toBeGreaterThan(alphaSpan(layer.pixels!, 32, 32, 27) + 4);

    // x=16 を通る縦軸で左右反転 → 右が太く戻る(mirrorPath の規約: axis='y' が x を反転、axis='x' は y を反転)
    useStore.getState().transformActiveVectorLayer({ kind: 'mirror', axis: 'y', pivot: { x: 16, y: 16 } });
    layer = activeLayer(useStore.getState().doc)!;
    expect(alphaSpan(layer.pixels!, 32, 32, 27)).toBeGreaterThan(alphaSpan(layer.pixels!, 32, 32, 5) + 4);
  });

  it('A1: 筆圧/不透明度の無い均一パスは従来の rasterizeStroke / rasterizeDashedStroke と同一被覆', () => {
    const plain: VectorPath = {
      closed: false,
      points: [
        { x: 2, y: 3 },
        { x: 20, y: 27, outX: 30, outY: 20 },
        { x: 29, y: 5, inX: 25, inY: 2 },
      ],
    };
    // 筆圧 1 を明示すると筆圧実装側を通る。均一なら旧実装とビット一致すること。
    const explicit: VectorPath = { ...plain, points: plain.points.map((p) => ({ ...p, pressure: 1 })) };
    expect(Array.from(rasterizeVectorStrokeMask(explicit, { color: BLACK, width: 5 }, 32, 32)))
      .toEqual(Array.from(rasterizeStroke(plain, 32, 32, 5)));
    expect(Array.from(rasterizeVectorStrokeMask(explicit, { color: BLACK, width: 3, dashArray: [5, 3, 1, 2], dashOffset: 4 }, 32, 32)))
      .toEqual(Array.from(rasterizeDashedStroke(plain, 32, 32, 3, [5, 3, 1, 2], 4)));
  });

  it('A2: 元の subpaths 順に fill → stroke を合成し、閉じた塗り図形の筆圧付きでも塗りが消えない', () => {
    const square: VectorPath = {
      closed: true,
      points: [
        { x: 4, y: 4, pressure: 0.5 },
        { x: 20, y: 4, pressure: 1 },
        { x: 20, y: 20, pressure: 0.5 },
        { x: 4, y: 20, pressure: 1 },
      ],
    };
    // 0: 筆圧付き黒線(y=26) / 1: 筆圧付きの赤塗り+黒枠の四角 / 2: 均一の白い塗りで黒線を覆う
    const cover: VectorPath = {
      closed: true,
      points: [
        { x: 0, y: 23 },
        { x: 32, y: 23 },
        { x: 32, y: 30 },
        { x: 0, y: 30 },
      ],
    };
    const line: VectorPath = {
      closed: false,
      points: [
        { x: 2, y: 26, pressure: 0.8 },
        { x: 30, y: 26, pressure: 0.8 },
      ],
    };
    const data: VectorLayerData = {
      subpaths: [
        { path: line, stroke: { color: BLACK, width: 4 } },
        { path: square, fill: RED, stroke: { color: BLACK, width: 2 } },
        { path: cover, fill: WHITE },
      ],
    };
    const px = rasterizeVectorLayerWithPressure(data, 32, 32);
    const at = (x: number, y: number) => Array.from(px.slice((y * 32 + x) * 4, (y * 32 + x) * 4 + 4));
    // 筆圧付きの閉図形でも塗り(赤)が残る
    expect(at(12, 12)).toEqual([255, 0, 0, 255]);
    // 枠線(黒)は塗りの上
    expect(at(20, 12).slice(0, 3)).toEqual([0, 0, 0]);
    // 後の subpath(白塗り)が先の筆圧線を覆う(筆圧線を最後に描かない)
    expect(at(16, 26)).toEqual([255, 255, 255, 255]);
    // 互換名も同じ結果
    expect(Array.from(rasterizePressureVectorLayer(data, 32, 32))).toEqual(Array.from(px));
  });

  it('A3: ベジェ区間を平坦化し、筆圧は弧長に沿って補間される', () => {
    // (4,24)→(28,24) を上に膨らむ 3 次ベジェで結ぶ。弦の中点 (16,24) は通らない。
    const arc: VectorPath = {
      closed: false,
      points: [
        { x: 4, y: 24, outX: 4, outY: 4, pressure: 0.2 },
        { x: 28, y: 24, inX: 28, inY: 4, pressure: 1 },
      ],
    };
    const m = rasterizeVectorStrokeMask(arc, { color: BLACK, width: 4 }, 32, 32);
    // 頂点 t=0.5 は (16, 9)
    expect(m[9 * 32 + 16]).toBe(255);
    expect(m[24 * 32 + 16]).toBe(0);
    // 平坦化頂点の筆圧は単調増加し、弧長の中点付近で約 0.6
    const verts = flattenPressurePath(arc);
    expect(verts.length).toBeGreaterThan(2);
    for (let i = 1; i < verts.length; i += 1) expect(verts[i].p).toBeGreaterThanOrEqual(verts[i - 1].p);
    const mid = verts[Math.floor(verts.length / 2)];
    expect(mid.p).toBeGreaterThan(0.5);
    expect(mid.p).toBeLessThan(0.7);
  });

  it('A3: 不透明度は弧長に沿って補間され、被覆値に反映される', () => {
    const fade: VectorPath = {
      closed: false,
      points: [
        { x: 2, y: 16, opacity: 0.2 },
        { x: 30, y: 16, opacity: 1 },
      ],
    };
    const m = rasterizeVectorStrokeMask(fade, { color: BLACK, width: 4 }, 32, 32);
    expect(m[16 * 32 + 3]).toBeGreaterThan(40);
    expect(m[16 * 32 + 3]).toBeLessThan(80);
    expect(m[16 * 32 + 16]).toBeGreaterThan(m[16 * 32 + 3]);
    expect(m[16 * 32 + 29]).toBeGreaterThan(240);
  });

  it('A3: 両端 opacity 0 の線は pressure-vector の読込前後どちらでも描かれない', () => {
    const data: VectorLayerData = {
      subpaths: [{
        path: { closed: false, points: [{ x: 1, y: 4, opacity: 0 }, { x: 6, y: 4, opacity: 0 }] },
        stroke: { color: RED, width: 4 },
      }],
    };
    const painted = (px: Uint8ClampedArray) => {
      let n = 0;
      for (let i = 3; i < px.length; i += 4) if (px[i] > 0) n += 1;
      return n;
    };
    try {
      setPressureStrokeMask(undefined); // 遅延モジュール読込前(同期フォールバック)
      expect(painted(createVectorLayer(8, 8, data).pixels!)).toBe(0);
      expect(painted(rasterizeVectorLayer(data, 8, 8))).toBe(0);
      // opacity を持たない同形の線はフォールバックでも描かれる(判定が過剰でない)
      const visible: VectorLayerData = {
        subpaths: [{ ...data.subpaths[0], path: { closed: false, points: [{ x: 1, y: 4 }, { x: 6, y: 4 }] } }],
      };
      expect(painted(rasterizeVectorLayer(visible, 8, 8))).toBeGreaterThan(0);
    } finally {
      setPressureStrokeMask(rasterizeVectorStrokeMask); // 読込後
    }
    expect(painted(createVectorLayer(8, 8, data).pixels!)).toBe(0);
  });

  it('A3: 筆圧付きでも dash / dashArray / dashOffset を同じ弧長で処理する', () => {
    const p = taperedLine();
    const solid = rasterizeVectorStrokeMask(p, { color: BLACK, width: 4 }, 32, 32);
    const dashed = rasterizeVectorStrokeMask(p, { color: BLACK, width: 2, dashArray: [4, 4] }, 32, 32);
    const legacyDash = rasterizeVectorStrokeMask(p, { color: BLACK, width: 2, dash: [4, 4] }, 32, 32);
    const shifted = rasterizeVectorStrokeMask(p, { color: BLACK, width: 2, dashArray: [4, 4], dashOffset: 4 }, 32, 32);
    const row = (m: Uint8ClampedArray) => Array.from({ length: 32 }, (_, x) => (m[16 * 32 + x] > 0 ? 1 : 0));
    expect(row(solid).slice(4, 28).every((v) => v === 1)).toBe(true);
    // 破線は途中に隙間がある
    expect(row(dashed).slice(4, 28)).toContain(0);
    expect(Array.from(legacyDash)).toEqual(Array.from(dashed));
    // オフセット 4 で ON/OFF が反転(端の丸みを除いた中央部で比較)
    for (let x = 10; x < 24; x += 1) {
      const center = x + 0.5 - 4;
      if (Math.abs(center % 4) < 1.2 || Math.abs((center % 4) - 4) < 1.2) continue;
      expect(row(shifted)[x]).toBe(1 - row(dashed)[x]);
    }
    // 破線区間の太さも筆圧に沿う(右の ON 区間の方が太い)
    const thick = rasterizeVectorStrokeMask(p, { color: BLACK, width: 10, dashArray: [6, 2] }, 32, 32);
    expect(maskSpan(thick, 32, 32, 26)).toBeGreaterThan(maskSpan(thick, 32, 32, 6));
  });

  it('A4: simplifyWithPressure は XY に加えて筆圧・不透明度の補間誤差も評価する', () => {
    const line = (pressure: number[], opacity?: number[]): PathPoint[] =>
      pressure.map((pr, i) => ({ x: i * 4, y: 10, pressure: pr, ...(opacity ? { opacity: opacity[i] } : {}) }));
    // 直線上・筆圧も線形 → 両端だけ残る
    expect(simplifyWithPressure(line([0.2, 0.4, 0.6, 0.8, 1]), 1)).toHaveLength(2);
    // 直線上だが中央で筆圧が跳ねる → 跳ねた点は残る
    const spike = simplifyWithPressure(line([0.5, 0.5, 1, 0.5, 0.5]), 1);
    expect(spike.some((p) => p.pressure === 1)).toBe(true);
    // 不透明度の跳ねも残す
    const op = simplifyWithPressure(line([1, 1, 1, 1, 1], [1, 1, 0.1, 1, 1]), 1);
    expect(op.some((p) => p.opacity === 0.1)).toBe(true);
    // XY の折れ点は従来通り残す
    const bent: PathPoint[] = [
      { x: 0, y: 0, pressure: 1 },
      { x: 5, y: 0, pressure: 1 },
      { x: 10, y: 10, pressure: 1 },
    ];
    expect(simplifyWithPressure(bent, 1)).toHaveLength(3);
    // fitStrokeToVectorPath も筆圧の跳ねを保持する
    const fitted = fitStrokeToVectorPath(
      [0.5, 0.5, 1, 0.5, 0.5].map((pr, i) => ({ x: i * 4, y: 10, pressure: pr, t: i })),
      1,
    );
    expect(fitted.points.some((p) => p.pressure === 1)).toBe(true);
  });

  it('A4: simplifyWithPressure は大量点でもスタック溢れせず、入力を変更しない', () => {
    // 1 点おきに筆圧が振動 → 全点が保持され分割が最大深さになる入力
    const n = 200_000;
    const pts: PathPoint[] = Array.from({ length: n }, (_, i) => ({ x: i, y: 0, pressure: i % 2 === 0 ? 0.1 : 1 }));
    const snapshot = JSON.stringify(pts.slice(0, 10));
    const out = simplifyWithPressure(pts, 0.5);
    expect(out.length).toBe(n);
    expect(out[0]).not.toBe(pts[0]);
    expect(JSON.stringify(pts.slice(0, 10))).toBe(snapshot);
    // 筆圧が単調な直線(XY も直線)は 2 点に縮む
    const mono: PathPoint[] = Array.from({ length: n }, (_, i) => ({ x: i, y: 0, pressure: i / (n - 1) }));
    expect(simplifyWithPressure(mono, 0.5)).toHaveLength(2);
  });

  it('A5: 寸法が負・0・非有限なら空結果(例外なし)', () => {
    const bad = [-1, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    for (const w of bad) {
      expect(rasterizeVectorStrokeMask(taperedLine(), { color: BLACK, width: 4 }, w, 32).length).toBe(0);
      expect(rasterizePressureVectorStroke(taperedLine(), { color: BLACK, width: 4 }, 32, w).length).toBe(0);
      expect(rasterizeVectorLayerWithPressure(taperedLayer(), w, 32).length).toBe(0);
    }
    // 線幅が非有限・0 なら何も描かない
    expect(rasterizeVectorStrokeMask(taperedLine(), { color: BLACK, width: Number.POSITIVE_INFINITY }, 8, 8).every((v) => v === 0)).toBe(true);
    expect(rasterizeVectorStrokeMask(taperedLine(), { color: BLACK, width: 0 }, 8, 8).every((v) => v === 0)).toBe(true);
  });

  it('A5: 過大・無限大の線分でも破線走査が有界で終わり、画面内の破線は描かれる', () => {
    const huge: VectorPath = {
      closed: false,
      points: [
        { x: -1e12, y: 16, pressure: 1 },
        { x: 1e12, y: 16, pressure: 1 },
      ],
    };
    const started = Date.now();
    // 半径 1 の丸端は OFF 区間を左右 0.87px ずつ埋めるので、隙間が画素中心に届くよう OFF を 4 にする
    // ([2, 2] だと旧 rasterizeDashedStroke でも行全体が被覆され、隙間は原理的に現れない)。
    const m = rasterizeVectorStrokeMask(huge, { color: BLACK, width: 2, dashArray: [2, 4] }, 32, 32);
    expect(Date.now() - started).toBeLessThan(2000);
    const row = Array.from({ length: 32 }, (_, x) => m[16 * 32 + x] > 0);
    expect(row.some(Boolean)).toBe(true);
    expect(row.some((v) => !v)).toBe(true);

    const inf: VectorPath = {
      closed: false,
      points: [
        { x: 0, y: 16, pressure: 1 },
        { x: Number.POSITIVE_INFINITY, y: 16, pressure: 1 },
        { x: 4, y: 4, pressure: 1 },
        { x: 28, y: 4, pressure: 1 },
      ],
    };
    const mi = rasterizeVectorStrokeMask(inf, { color: BLACK, width: 2, dashArray: [1, 1] }, 32, 32);
    const mSolid = rasterizeVectorStrokeMask(inf, { color: BLACK, width: 2 }, 32, 32);
    // 無限大区間は飛ばし、後続の有限区間は描く
    expect(mi.length).toBe(32 * 32);
    expect(mSolid[4 * 32 + 16]).toBe(255);
  });
});

describe('B. 顔料混色・リボン・水彩境界の端点とガード', () => {
  it('B1: 混合端点 t=0 は背景・t=1 は前景をそのまま返す', () => {
    const fg: RGBA = { r: 20, g: 80, b: 230, a: 255 };
    expect(mixPigmentRgb(fg, BLACK, 0)).toEqual(BLACK);
    expect(mixPigmentRgb(fg, BLACK, 1)).toEqual(fg);
    expect(mixPigmentRgb(BLACK, WHITE, 1)).toEqual(BLACK);
    expect(mixPigmentRgb(BLACK, WHITE, 0)).toEqual(WHITE);
  });

  it('B1: 同色混合は恒等(白+白 t=0.5 は白、任意色も保つ)', () => {
    expect(mixPigmentRgb(WHITE, WHITE, 0.5)).toEqual(WHITE);
    const c: RGBA = { r: 100, g: 150, b: 200, a: 255 };
    expect(mixPigmentRgb(c, c, 0.37, { amountOfPaint: 0.6, densityOfPaint: 0.4, colorStretch: 0.3 })).toEqual(c);
  });

  it('B1: 青黄の緑化補正は彩度・色相の条件を満たす時だけ効く', () => {
    const blue: RGBA = { r: 20, g: 80, b: 230, a: 255 };
    // 青+白: 白は黄系ではないので緑化しない(青みが残る)
    const bw = mixPigmentRgb(blue, WHITE, 0.5);
    expect(bw.b - bw.g).toBeGreaterThan(60);
    // くすんだ青 + くすんだ黄(彩度 < 0.35)も緑化しない: 青黄の緑化が働けば g が r,b を大きく上回る
    const dullBlue: RGBA = { r: 120, g: 130, b: 160, a: 255 };
    const dullYellow: RGBA = { r: 160, g: 155, b: 120, a: 255 };
    const dull = mixPigmentRgb(dullBlue, dullYellow, 0.5);
    expect(dull.g - Math.max(dull.r, dull.b)).toBeLessThan(10);
    // 鮮やかな青 + 黄は緑化する
    const vivid = mixPigmentRgb(blue, { r: 250, g: 225, b: 20, a: 255 }, 0.5);
    expect(vivid.g).toBeGreaterThan(vivid.r + 20);
    expect(vivid.g).toBeGreaterThan(vivid.b + 20);
  });

  it('B2: densityOfPaint と amountOfPaint が重みに効き、amountOfPaint=0 は背景を保持', () => {
    const fg: RGBA = { r: 200, g: 30, b: 30, a: 255 };
    const bg: RGBA = { r: 30, g: 30, b: 200, a: 200 };
    expect(mixPigmentRgb(fg, bg, 0.8, { amountOfPaint: 0 })).toEqual(bg);
    expect(mixPigmentRgb(fg, bg, 0.8, { densityOfPaint: 0 })).toEqual(bg);
    expect(pigmentWeight(0.8, { densityOfPaint: 0.5 })).toBeCloseTo(0.4, 10);
    expect(pigmentWeight(0.8, { amountOfPaint: 0.5, densityOfPaint: 0.5 })).toBeCloseTo(0.2, 10);
    const dense = mixPigmentRgb(fg, bg, 0.8, { densityOfPaint: 1 });
    const thin = mixPigmentRgb(fg, bg, 0.8, { densityOfPaint: 0.3 });
    // 濃度が低いほど背景(青)寄り
    expect(thin.r).toBeLessThan(dense.r);
    expect(thin.b).toBeGreaterThan(dense.b);
  });

  it('B3: リボンは同一画素を 1 度だけ合成する(自己交差でも α が蓄積しない)', () => {
    const w = 32;
    const h = 32;
    const target = new Uint8ClampedArray(w * h * 4);
    // 半透明(α=128)の 2 色縞テクスチャ
    const tex = new Uint8ClampedArray(4 * 4 * 4);
    for (let p = 0; p < 16; p += 1) {
      tex[p * 4] = p % 2 === 0 ? 255 : 0;
      tex[p * 4 + 2] = p % 2 === 0 ? 0 : 255;
      tex[p * 4 + 3] = 128;
    }
    // 右へ行って同じ線上を戻る(往復で同じ画素を 2 度覆う)+細かいサンプル
    const samples = [
      ...Array.from({ length: 25 }, (_, i) => ({ x: 4 + i, y: 16, pressure: 1, t: i })),
      ...Array.from({ length: 25 }, (_, i) => ({ x: 28 - i, y: 16, pressure: 1, t: 25 + i })),
    ];
    renderRibbonStroke(target, w, h, samples, { width: 4, height: 4, pixels: tex }, 6);
    let painted = 0;
    let red = 0;
    let blue = 0;
    for (let p = 0; p < w * h; p += 1) {
      const a = target[p * 4 + 3];
      if (a === 0) continue;
      painted += 1;
      expect(a).toBe(128);
      if (target[p * 4] === 255) red += 1;
      if (target[p * 4 + 2] === 255) blue += 1;
    }
    expect(painted).toBeGreaterThan(100);
    // 被覆画素ごとにテクスチャを取得している(両色が現れる)
    expect(red).toBeGreaterThan(0);
    expect(blue).toBeGreaterThan(0);
  });

  it('B3: リボン幅・線分長・寸法が非有限なら描かず、過大な線分も有界時間で終わる', () => {
    const tex = { width: 1, height: 1, pixels: new Uint8ClampedArray([255, 0, 0, 255]) };
    const seg = [
      { x: 0, y: 4, pressure: 1, t: 0 },
      { x: 8, y: 4, pressure: 1, t: 1 },
    ];
    for (const rw of [Number.NaN, Number.POSITIVE_INFINITY, 0, -2]) {
      const t = new Uint8ClampedArray(8 * 8 * 4);
      renderRibbonStroke(t, 8, 8, seg, tex, rw);
      expect(t.every((v) => v === 0)).toBe(true);
    }
    for (const [cw, ch] of [[Number.NaN, 8], [8, Number.POSITIVE_INFINITY], [-8, 8], [8.5, 8]]) {
      const t = new Uint8ClampedArray(8 * 8 * 4);
      renderRibbonStroke(t, cw, ch, seg, tex, 2);
      expect(t.every((v) => v === 0)).toBe(true);
    }
    // 配列長が足りないキャンバスには描かない
    const short = new Uint8ClampedArray(10);
    renderRibbonStroke(short, 8, 8, seg, tex, 2);
    expect(short.every((v) => v === 0)).toBe(true);
    // 非有限座標の線分は飛ばし、過大な線分は画面内だけ走査する
    const t = new Uint8ClampedArray(8 * 8 * 4);
    const started = Date.now();
    renderRibbonStroke(
      t,
      8,
      8,
      [
        { x: Number.NaN, y: 4, pressure: 1, t: 0 },
        { x: -1e9, y: 4, pressure: 1, t: 1 },
        { x: 1e9, y: 4, pressure: 1, t: 2 },
      ],
      tex,
      2,
    );
    expect(Date.now() - started).toBeLessThan(2000);
    expect(t[(4 * 8 + 4) * 4 + 3]).toBe(255);
  });

  it('B4: applyWatercolorEdge は不正な寸法・配列長を入口で弾き、無変更のコピーを返す', () => {
    const src = new Uint8ClampedArray(4 * 4 * 4).fill(200);
    for (const [w, h] of [[0, 4], [-4, 4], [Number.NaN, 4], [4, Number.POSITIVE_INFINITY], [2.5, 4], [4, 5]]) {
      const out = applyWatercolorEdge(src, w, h, { rangePx: 2 });
      expect(out).not.toBe(src);
      expect(Array.from(out)).toEqual(Array.from(src));
    }
    // 正しい寸法なら縁が暗くなる
    const ok = applyWatercolorEdge(src, 4, 4, { rangePx: 1, darkness: 0.5 });
    expect(ok[0]).toBeLessThan(200);
  });
});
