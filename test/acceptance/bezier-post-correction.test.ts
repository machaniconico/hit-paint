// R3 受け入れテスト: ブループリント 3.2 Bézier 後補正(base 0f230660)
// 実装前提: BrushSettings.postCorrection?: number (現在は未宣言)、
// correctStrokeSamples(samples, strength) (store-stroke-engine.ts からの再公開、現在は未実装)。
// どちらも base には存在しないため、構造的な別名型 / Reflect 経由でのみ触れ、
// 未宣言フィールドを直接読まない。実装後に型を確定させ、この迂回を外すこと。

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { useStore, getActiveStroke, getActiveStrokeForPreview } from '../../src/state/store';
import { activeLayer } from '../../src/core/document';
import { DEFAULT_BRUSH, type BrushSettings, type PointerSample } from '../../src/types';
import * as StoreStrokeEngineModule from '../../src/engine/store-stroke-engine';
import type { SymmetryConfig } from '../../src/engine/symmetry';
import type { DynamicsConfig } from '../../src/engine/brush-dynamics';

const st = () => useStore.getState();

// postCorrection は仮称かつ現状未宣言のため、BrushSettings を直接拡張した
// WetBrush 的な構造的別名型でのみ参照する(直接の未宣言フィールド読み取りを避ける)。
type BrushWithPostCorrection = BrushSettings & { postCorrection?: number };

function setBrushWithCorrection(strength: number | undefined, overrides: Partial<BrushSettings> = {}) {
  const value: BrushWithPostCorrection = { ...DEFAULT_BRUSH, ...overrides, postCorrection: strength };
  // Reflect.apply の引数リストは any[] 相当なので、contextual typing による
  // excess-property チェックを避けつつ setBrush に渡せる(baseline fixture と同じ手法)。
  Reflect.apply(st().setBrush, st(), [value]);
}

function readPostCorrection(settings: unknown): unknown {
  return Reflect.get(settings as object, 'postCorrection');
}

// correctStrokeSamples は実装後、store-stroke-engine.ts から再公開される想定。
// モジュール名前空間から Reflect で取得し、base では undefined (未実装)を許容する。
type CorrectFn = (samples: PointerSample[], strength: number) => PointerSample[] | null;
const correctStrokeSamples = Reflect.get(StoreStrokeEngineModule as object, 'correctStrokeSamples') as
  | CorrectFn
  | undefined;

function digest(pixels: Uint8ClampedArray): string {
  return createHash('sha256').update(pixels).digest('hex').slice(0, 16);
}

function point(x: number, y: number, pressure: number, t: number): PointerSample {
  return { x, y, pressure, t };
}

function runZigzagStroke(strength: number) {
  st().newDocument(96, 64, 'RC stroke');
  const initial = activeLayer(st().doc)!.pixels!;
  initial.fill(0);
  st().setTool('brush');
  setBrushWithCorrection(strength, { shape: 'pixel', size: 5, spacing: 0.2, pressureSize: true, pressureOpacity: false });
  const samples = [
    [9.5, 15.5, 0.85], [24.5, 38.5, 0.65], [39.5, 12.5, 0.9], [56.5, 38.5, 0.65], [74.5, 15.5, 0.85],
  ] as const;
  const points = samples.map(([x, y, pressure], i) => point(x, y, pressure, i * 25));
  st().beginStroke(points[0]);
  for (const p of points.slice(1)) st().extendStroke(p);
  const preview = getActiveStrokeForPreview();
  const previewPixels = initial.slice();
  if (preview) preview.engine.commit(previewPixels, preview.color, undefined, true);
  st().endStroke();
  const committed = activeLayer(st().doc)!.pixels!.slice();
  return { initial: initial.slice(), committed, previewPixels, hash: digest(committed) };
}

describe('RC1: postCorrection の到達性と clamp', () => {
  it.each([
    [NaN, 0],
    [-5, 0],
    [150, 100],
    [49.6, 50],
  ])('setBrush 経路で %s -> %s に clamp される', (input, expected) => {
    st().newDocument(8, 8, 'RC1');
    setBrushWithCorrection(input as number);
    const stored = readPostCorrection(st().brush);
    expect(stored).toBe(expected);
  });
});

describe('RC2: s=0 は従来経路とバイト同一', () => {
  it('ジグザグストロークの s=0 ハッシュが legacy(postCorrection 未指定)と一致する', () => {
    const withZero = runZigzagStroke(0);
    st().undo();
    const legacy = (() => {
      st().newDocument(96, 64, 'RC2 legacy');
      const initial = activeLayer(st().doc)!.pixels!;
      initial.fill(0);
      st().setTool('brush');
      st().setBrush({ shape: 'pixel', size: 5, spacing: 0.2, pressureSize: true, pressureOpacity: false });
      const samples = [
        [9.5, 15.5, 0.85], [24.5, 38.5, 0.65], [39.5, 12.5, 0.9], [56.5, 38.5, 0.65], [74.5, 15.5, 0.85],
      ] as const;
      const points = samples.map(([x, y, pressure], i) => point(x, y, pressure, i * 25));
      st().beginStroke(points[0]);
      for (const p of points.slice(1)) st().extendStroke(p);
      st().endStroke();
      return digest(activeLayer(st().doc)!.pixels!);
    })();
    expect(withZero.hash).toBe(legacy);
  });
});

describe('RC3: 実補正でハッシュが変化し、再現性がある', () => {
  it('0/25/50/100 は互いに相異し、同条件での再実行は一致する', () => {
    const results = [0, 25, 50, 100].map((strength) => {
      const run = runZigzagStroke(strength);
      st().undo();
      return run.hash;
    });
    const unique = new Set(results);
    expect(unique.size).toBe(results.length);

    const first = runZigzagStroke(100).hash;
    st().undo();
    const second = runZigzagStroke(100).hash;
    st().undo();
    expect(first).toBe(second);
  });

  it('setBrush 経路と engine 直呼び経路のハッシュが一致する', () => {
    const viaSetBrush = runZigzagStroke(50).hash;
    st().undo();

    const brush: BrushWithPostCorrection = {
      ...DEFAULT_BRUSH, shape: 'pixel', size: 5, spacing: 0.2, pressureSize: true, pressureOpacity: false,
      postCorrection: 50,
    };
    const symNone: SymmetryConfig = { mode: 'none', centerX: 48, centerY: 32 };
    const dynamicsZero: DynamicsConfig = {};
    const primary = st().primary;
    const Engine = StoreStrokeEngineModule.StoreStrokeEngine;
    const engine = new Engine(96, 64, brush as unknown as BrushSettings, false, symNone, dynamicsZero, primary);
    const samples = [
      [9.5, 15.5, 0.85], [24.5, 38.5, 0.65], [39.5, 12.5, 0.9], [56.5, 38.5, 0.65], [74.5, 15.5, 0.85],
    ] as const;
    const points = samples.map(([x, y, pressure], i) => point(x, y, pressure, i * 25));
    for (const p of points) engine.addSample(p);
    engine.finishStroke();
    const canvas = new Uint8ClampedArray(96 * 64 * 4);
    engine.commit(canvas, primary, null, true);
    const viaDirect = digest(canvas);
    expect(viaDirect).toBe(viaSetBrush);
  });
});

describe('RC4: 幾何の参照値(correctStrokeSamples 純関数)', () => {
  const corner = (p: [number, number], t: number): PointerSample => ({ x: p[0], y: p[1], pressure: 1, t });

  it('直角コーナーで s=100 は N=10 相当の中点(87.5,12.5)を生む', () => {
    if (!correctStrokeSamples) throw new Error('correctStrokeSamples is not yet exported (expected RED on base)');
    const input = [corner([0, 0], 0), corner([100, 0], 10), corner([100, 100], 20)];
    const out = correctStrokeSamples(input, 100);
    expect(out).not.toBeNull();
    const list = out!;
    expect(list[0]).toMatchObject({ x: 0, y: 0 });
    expect(list[list.length - 1]).toMatchObject({ x: 100, y: 100 });
    const mid = list[Math.floor(list.length / 2)];
    expect(mid.x).toBeCloseTo(87.5, 1);
    expect(mid.y).toBeCloseTo(12.5, 1);
  });

  it('同コーナーで s=50 は中点(93.75,6.25)を生む', () => {
    if (!correctStrokeSamples) throw new Error('correctStrokeSamples is not yet exported (expected RED on base)');
    const input = [corner([0, 0], 0), corner([100, 0], 10), corner([100, 100], 20)];
    const out = correctStrokeSamples(input, 50);
    expect(out).not.toBeNull();
    const mid = out![Math.floor(out!.length / 2)];
    expect(mid.x).toBeCloseTo(93.75, 1);
    expect(mid.y).toBeCloseTo(6.25, 1);
  });

  it('pressure/time も同じ重みで補間され、時間は単調である', () => {
    if (!correctStrokeSamples) throw new Error('correctStrokeSamples is not yet exported (expected RED on base)');
    const input: PointerSample[] = [
      { x: 0, y: 0, pressure: 0.2, t: 0 },
      { x: 100, y: 0, pressure: 1.0, t: 10 },
      { x: 100, y: 100, pressure: 0.4, t: 20 },
    ];
    const out = correctStrokeSamples(input, 100)!;
    const mid = out[Math.floor(out.length / 2)];
    expect(mid.pressure).toBeCloseTo(0.825, 2);
    for (let i = 1; i < out.length; i++) expect(out[i].t).toBeGreaterThanOrEqual(out[i - 1].t);
  });

  it.each([
    ['点数が3未満', [corner([0, 0], 0), corner([10, 10], 5)]],
    ['隣接辺が0.01px未満', [corner([0, 0], 0), corner([0, 0.001], 1), corner([10, 0], 2)]],
    ['共線', [corner([0, 0], 0), corner([10, 0], 1), corner([20, 0], 2)]],
    ['折返し(cos<=-0.966)', [corner([0, 0], 0), corner([10, 0], 1), corner([-10, 0.01], 2)]],
  ])('ガード: %s は角を変更せず null を返す', (_label, input) => {
    if (!correctStrokeSamples) throw new Error('correctStrokeSamples is not yet exported (expected RED on base)');
    expect(correctStrokeSamples(input as PointerSample[], 100)).toBeNull();
  });
});

describe('RC5: 直線・タップは s=0 とハッシュ一致', () => {
  it('単発タップは補正ありなしでハッシュが一致する', () => {
    st().newDocument(32, 32, 'RC5 tap');
    st().setTool('brush');
    setBrushWithCorrection(100, { shape: 'pixel', size: 5, spacing: 0.2, pressureSize: false, pressureOpacity: false });
    st().beginStroke(point(16, 16, 1, 0));
    st().endStroke();
    const withCorrection = digest(activeLayer(st().doc)!.pixels!);
    st().undo();

    st().setBrush({ shape: 'pixel', size: 5, spacing: 0.2, pressureSize: false, pressureOpacity: false });
    st().beginStroke(point(16, 16, 1, 0));
    st().endStroke();
    const legacy = digest(activeLayer(st().doc)!.pixels!);
    expect(withCorrection).toBe(legacy);
  });

  it('完全な直線ストロークは補正ありなしでハッシュが一致する', () => {
    st().newDocument(32, 32, 'RC5 straight');
    st().setTool('brush');
    setBrushWithCorrection(100, { shape: 'pixel', size: 5, spacing: 0.2, pressureSize: false, pressureOpacity: false });
    st().beginStroke(point(2, 16, 1, 0));
    st().extendStroke(point(16, 16, 1, 10));
    st().extendStroke(point(30, 16, 1, 20));
    st().endStroke();
    const withCorrection = digest(activeLayer(st().doc)!.pixels!);
    st().undo();

    st().setBrush({ shape: 'pixel', size: 5, spacing: 0.2, pressureSize: false, pressureOpacity: false });
    st().beginStroke(point(2, 16, 1, 0));
    st().extendStroke(point(16, 16, 1, 10));
    st().extendStroke(point(30, 16, 1, 20));
    st().endStroke();
    const legacy = digest(activeLayer(st().doc)!.pixels!);
    expect(withCorrection).toBe(legacy);
  });
});

describe('RC6: live と commit の分離', () => {
  it('move ごとの live coverage は strength 0/100 で同一であり、commit 後のみ補正差が出る', () => {
    function run(strength: number) {
      st().newDocument(40, 40, 'RC6 live');
      st().setTool('brush');
      setBrushWithCorrection(strength, { shape: 'pixel', size: 4, spacing: 0.2, pressureSize: false, pressureOpacity: false });
      const pts = [point(5, 5, 1, 0), point(20, 5, 1, 10), point(20, 20, 1, 20)];
      st().beginStroke(pts[0]);
      const liveHashes: string[] = [];
      for (const p of pts.slice(1)) {
        st().extendStroke(p);
        const preview = getActiveStrokeForPreview();
        const canvas = new Uint8ClampedArray(40 * 40 * 4);
        if (preview) preview.engine.commit(canvas, preview.color, undefined, true);
        liveHashes.push(digest(canvas));
      }
      st().endStroke();
      const committed = digest(activeLayer(st().doc)!.pixels!);
      st().undo();
      return { liveHashes, committed };
    }
    const strength0 = run(0);
    const strength100 = run(100);
    expect(strength0.liveHashes.length).toBeGreaterThan(0);
    expect(strength0.liveHashes).toEqual(strength100.liveHashes);
    expect(strength0.committed).not.toBe(strength100.committed);
  });

  it('コミット後も3箇所の直接 coverage 書き込みが残り、alias は同一オブジェクトのまま維持される', () => {
    st().newDocument(160, 96, 'RC6 external');
    st().setTool('brush');
    setBrushWithCorrection(100, { shape: 'pixel', size: 4, spacing: 0.2, pressureSize: false, pressureOpacity: false });
    st().beginStroke(point(10, 10, 1, 0));
    st().extendStroke(point(35, 10, 1, 10));
    st().extendStroke(point(35, 35, 1, 20));

    const active = getActiveStroke();
    if (!active) throw new Error('expected active stroke');
    const coverage = active.engine.coverage; // legacy 露出: 密化し、以降も同一配列を共有する
    const width = 160;
    const touchedIndex = 12 * width + 12; // 既存ストロークが触れたタイル(0,0)内
    const untouchedIndex = 10 * width + 140; // 別タイル(2,0)、ストローク未到達
    const outsideBboxIndex = 80 * width + 10; // 旧 bbox(10..35,10..35) 外、別タイル(0,1)
    coverage[touchedIndex] = 1;
    coverage[untouchedIndex] = 1;
    coverage[outsideBboxIndex] = 1;

    expect(coverage[touchedIndex]).toBe(1);
    expect(coverage[untouchedIndex]).toBe(1);
    expect(coverage[outsideBboxIndex]).toBe(1);

    st().extendStroke(point(35, 36, 1, 30));
    expect(active.engine.coverage).toBe(coverage); // alias は finish 前も同一オブジェクト

    st().endStroke();
    expect(active.engine.coverage).toBe(coverage); // finish/commit を経ても alias は維持される

    const pixels = activeLayer(st().doc)!.pixels!;
    for (const idx of [touchedIndex, untouchedIndex, outsideBboxIndex]) {
      expect(pixels[idx * 4 + 3]).toBeGreaterThan(0);
    }
  });
});

describe('RC7: 曲線での通常挙動の再実証', () => {
  it('筆圧→サイズ、Undo/Redo が exact に機能する', () => {
    st().newDocument(32, 32, 'RC7');
    st().setTool('brush');
    setBrushWithCorrection(60, { shape: 'pixel', size: 10, spacing: 0.2, pressureSize: true, pressureOpacity: false });
    const before = activeLayer(st().doc)!.pixels!.slice();
    st().beginStroke(point(4, 16, 0.2, 0));
    st().extendStroke(point(16, 4, 0.9, 10));
    st().extendStroke(point(28, 16, 0.5, 20));
    st().endStroke();
    const painted = activeLayer(st().doc)!.pixels!.slice();
    expect(painted).not.toEqual(before);

    st().undo();
    expect(activeLayer(st().doc)!.pixels!).toEqual(before);

    st().redo();
    expect(activeLayer(st().doc)!.pixels!).toEqual(painted);
  });

  it('ブラシとダッジ/バーンなど別ツールの履歴は独立している', () => {
    st().newDocument(32, 32, 'RC7 independent history');
    activeLayer(st().doc)!.pixels!.fill(0);
    const initial = activeLayer(st().doc)!.pixels!.slice();
    st().setPrimary({ r: 100, g: 100, b: 100, a: 255 });
    st().setTool('brush');
    setBrushWithCorrection(40, { shape: 'pixel', size: 6, spacing: 0.2, pressureSize: false, pressureOpacity: false });
    st().beginStroke(point(4.5, 4.5, 1, 0));
    st().extendStroke(point(20.5, 4.5, 1, 10));
    st().extendStroke(point(20.5, 20.5, 1, 20));
    st().endStroke();
    const afterBrush = activeLayer(st().doc)!.pixels!.slice();
    expect(afterBrush).not.toEqual(initial);

    // ストローク確定後の独立したダッジ操作(進行中ストローク中の Brush+Dodge 挙動とは別経路)
    st().effectBrushDab('dodge', 5.5, 4.5);
    const afterDodge = activeLayer(st().doc)!.pixels!.slice();
    expect(afterDodge).not.toEqual(afterBrush);

    st().undo();
    expect(activeLayer(st().doc)!.pixels!).toEqual(afterBrush);
    st().undo();
    expect(activeLayer(st().doc)!.pixels!).toEqual(initial);
  });
});

describe('RC8: 資源・フォールバック', () => {
  it('ガードされた角(直線)を含むストロークは例外を投げず完了する', () => {
    st().newDocument(32, 32, 'RC8');
    st().setTool('brush');
    setBrushWithCorrection(100, { shape: 'pixel', size: 4, spacing: 0.2, pressureSize: false, pressureOpacity: false });
    expect(() => {
      st().beginStroke(point(2, 16, 1, 0));
      st().extendStroke(point(16, 16, 1, 10));
      st().extendStroke(point(30, 16, 1, 20));
      st().endStroke();
    }).not.toThrow();
  });

  it('不正な postCorrection 値でもストロームは完了しドキュメントは健全なまま', () => {
    st().newDocument(32, 32, 'RC8 invalid');
    st().setTool('brush');
    setBrushWithCorrection(NaN, { shape: 'pixel', size: 4, spacing: 0.2, pressureSize: false, pressureOpacity: false });
    expect(() => {
      st().beginStroke(point(4, 4, 1, 0));
      st().extendStroke(point(20, 20, 1, 10));
      st().endStroke();
    }).not.toThrow();
    expect(st().doc.width).toBe(32);
  });
});
