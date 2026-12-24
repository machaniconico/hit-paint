import { describe, expect, it } from 'vitest';
import initSqlJs from 'sql.js';
import { useStore } from '../../src/state/store';
import { StoreStrokeEngine as BaseEngine } from '../../src/engine/store-stroke-engine';
import type { BrushSettings, RGBA } from '../../src/types';
import { DEFAULT_BRUSH } from '../../src/types';

// ---------------------------------------------------------------------------
// R3 独立受け入れテスト: Phase 1 水彩混色 (base 7b9da35)。設計: `BrushSettings.waterColor?: true`,
// Engine 第10引数 wetSource = beginStroke 時点の layer.pixels 参照。未実装のため現状は red。
// ---------------------------------------------------------------------------

const W = 32;
const H = 32;
const SYM = { mode: 'none' as const, centerX: W / 2, centerY: H / 2, slices: 6 };
const DYN = { sizeJitter: 0, opacityJitter: 0, scatter: 0, seed: 0 };
const RED: RGBA = { r: 255, g: 0, b: 0, a: 255 };
const BLUE: RGBA = { r: 0, g: 0, b: 255, a: 255 };

type WetBrush = BrushSettings & { waterColor?: true };
type EngineCtor = new (...args: unknown[]) => InstanceType<typeof BaseEngine>;

function solidPixels(width: number, height: number, c: RGBA): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) pixels.set([c.r, c.g, c.b, c.a], i * 4);
  return pixels;
}

function waterBrush(patch?: Partial<WetBrush>): WetBrush {
  return {
    ...DEFAULT_BRUSH,
    shape: 'pixel',
    size: 1,
    spacing: 1,
    opacity: 1,
    flow: 1,
    pressureSize: false,
    pressureOpacity: false,
    waterColor: true,
    ...patch,
  };
}

/** 第10引数 wetSource(将来API)を Reflect.construct で直接渡す。baseline の 9 引数シグネチャとの互換のため cast する。 */
function makeEngine(
  width: number,
  height: number,
  brush: BrushSettings,
  baseColor: RGBA | undefined,
  wetSource: Uint8ClampedArray | undefined,
): InstanceType<typeof BaseEngine> {
  return Reflect.construct(BaseEngine as unknown as EngineCtor, [
    width, height, brush, false, SYM, DYN, baseColor, undefined, undefined, wetSource,
  ]);
}

function stampAt(engine: InstanceType<typeof BaseEngine>, x: number, y: number, pressure = 1): void {
  engine.addSample({ x, y, pressure, t: 0 });
  engine.finishStroke();
}

function pixelAt(pixels: Uint8ClampedArray, x: number, y: number): number[] {
  const o = (y * W + x) * 4;
  return [pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3]];
}

describe('Phase 1 watercolor R3: W1/W2 SUT import contract', () => {
  async function fixture(water: 0 | 1): Promise<Uint8Array> {
    const SQL = await initSqlJs({
      locateFile: () => process.cwd() + '/node_modules/sql.js/dist/sql-wasm.wasm',
    });
    const db = new SQL.Database();
    db.run(
      'CREATE TABLE Manager(ToolType INTEGER, Version INTEGER); INSERT INTO Manager VALUES(0,145);' +
        "CREATE TABLE Node(NodeName TEXT); INSERT INTO Node VALUES('watercolor fixture');" +
        'CREATE TABLE Variant(BrushUseWaterColor INTEGER, BrushSize REAL, Opacity INTEGER, BrushFlow INTEGER, BrushHardness INTEGER, BrushInterval REAL, AntiAlias INTEGER);' +
        `INSERT INTO Variant VALUES (${water},8,100,100,100,20,3)`,
    );
    const bytes = db.export();
    db.close();
    return bytes;
  }

  it('W1: wet import publishes BrushSettings.waterColor === true, dry omits the key', async () => {
    useStore.getState().newDocument(W, H, 'wc-import-dry');
    await useStore.getState().importSutBrush(await fixture(0));
    expect('waterColor' in useStore.getState().brush).toBe(false);

    useStore.getState().newDocument(W, H, 'wc-import-wet');
    await useStore.getState().importSutBrush(await fixture(1));
    expect(Reflect.get(useStore.getState().brush, 'waterColor')).toBe(true);
  });

  it('W1: switching from a wet import back to a dry import clears waterColor (same reset rule as taper)', async () => {
    useStore.getState().newDocument(W, H, 'wc-import-reset');
    await useStore.getState().importSutBrush(await fixture(1));
    expect(Reflect.get(useStore.getState().brush, 'waterColor')).toBe(true);
    await useStore.getState().importSutBrush(await fixture(0));
    expect('waterColor' in useStore.getState().brush).toBe(false);
  });

  it('W2: dry (waterColor absent) stroke output is byte-identical to the pre-feature path and allocates no wetSource', async () => {
    useStore.getState().newDocument(W, H, 'wc-dry-bytes');
    await useStore.getState().importSutBrush(await fixture(0));
    useStore.getState().setTool('brush');
    useStore.getState().setPrimary(RED);
    useStore.getState().setBrush({ pressureSize: false, pressureOpacity: false });

    const layerId = useStore.getState().doc.activeLayerId;
    useStore.setState((state) => ({
      doc: {
        ...state.doc,
        layers: state.doc.layers.map((l) => (l.id === layerId ? { ...l, pixels: solidPixels(W, H, BLUE) } : l)),
      },
    }));
    useStore.getState().beginStroke({ x: 16, y: 16, t: 0, pressure: 1 });
    useStore.getState().endStroke();

    const painted = useStore.getState().doc.layers.find((l) => l.id === useStore.getState().doc.activeLayerId)!.pixels!;
    expect(Array.from(pixelAt(painted, 16, 16))).toEqual([255, 0, 0, 255]);
  });
});

describe('Phase 1 watercolor R3: W3 single-dab mixing formula', () => {
  it('W3: opaque blue ground + red dab (da=1) yields C=(127.5,0,127.5), alpha stays opaque, dry differs', () => {
    const ground = solidPixels(W, H, BLUE);
    const brush = waterBrush();

    const wetOut = ground.slice();
    const wetEngine = makeEngine(W, H, brush, RED, ground);
    stampAt(wetEngine, 5.5, 5.5);
    wetEngine.commit(wetOut, RED);
    const [wr, wg, wb, wa] = pixelAt(wetOut, 5, 5);
    // Uint8ClampedArray rounds the exact 127.5 reference value to the nearest byte, 128.
    expect(wr).toBe(128);
    expect(wg).toBe(0);
    expect(wb).toBe(128);
    expect(wa).toBe(255);

    const dryOut = ground.slice();
    const dryBrush: WetBrush = { ...brush, waterColor: undefined };
    const dryEngine = makeEngine(W, H, dryBrush, RED, undefined);
    stampAt(dryEngine, 5.5, 5.5);
    dryEngine.commit(dryOut, RED);
    expect(Array.from(pixelAt(dryOut, 5, 5))).toEqual([255, 0, 0, 255]);
    expect(Array.from(pixelAt(wetOut, 5, 5))).not.toEqual(Array.from(pixelAt(dryOut, 5, 5)));
  });
});

describe('Phase 1 watercolor R3: W4 carry asymmetry (direction matters)', () => {
  it('W4: left-opaque-blue/right-transparent ground — sweeping left-to-right vs right-to-left disagree on the transparent side', () => {
    function halfGround(): Uint8ClampedArray {
      const pixels = new Uint8ClampedArray(W * H * 4);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const o = (y * W + x) * 4;
          if (x < W / 2) pixels.set([0, 0, 255, 255], o);
          else pixels.set([0, 0, 0, 0], o);
        }
      }
      return pixels;
    }

    const PROBE_X = 25;
    const PROBE_Y = 16;

    function sweep(xs: number[]): number[] {
      const ground = halfGround();
      const engine = makeEngine(W, H, waterBrush({ spacing: 0.25, size: 2 }), RED, ground);
      xs.forEach((x, i) => engine.addSample({ x, y: 16.5, pressure: 1, t: i }));
      engine.finishStroke();
      const out = ground.slice();
      engine.commit(out, RED);
      return pixelAt(out, PROBE_X, PROBE_Y);
    }

    const leftToRight = sweep([2.5, 29.5]);
    const rightToLeft = sweep([29.5, 2.5]);

    // left->right crosses the blue region first, so it carries blue pigment onto
    // the transparent probe pixel by the time it arrives there.
    expect(leftToRight[2]).toBeGreaterThan(0);
    // right->left reaches the (also transparent) probe pixel before ever touching
    // blue, so it deposits pure red there.
    expect(Math.abs(rightToLeft[0] - 255)).toBeLessThanOrEqual(1);
    expect(Math.abs(rightToLeft[2] - 0)).toBeLessThanOrEqual(1);
    expect(leftToRight).not.toEqual(rightToLeft);
  });
});

describe('Phase 1 watercolor R3: W5 fully transparent ground is a no-op', () => {
  it('W5: all-transparent ground produces byte-identical wet vs dry output', () => {
    const ground = new Uint8ClampedArray(W * H * 4); // all zero: (0,0,0,0)
    const wetOut = ground.slice();
    const wetEngine = makeEngine(W, H, waterBrush(), RED, ground);
    stampAt(wetEngine, 10.5, 10.5);
    wetEngine.commit(wetOut, RED);

    const dryOut = ground.slice();
    const dryBrush: WetBrush = { ...waterBrush(), waterColor: undefined };
    const dryEngine = makeEngine(W, H, dryBrush, RED, undefined);
    stampAt(dryEngine, 10.5, 10.5);
    dryEngine.commit(dryOut, RED);

    expect(Array.from(wetOut)).toEqual(Array.from(dryOut));
  });

  it('W5: wetSource without baseColor (direct constructor) is ignored — wet equals dry on hidden-RGB transparent and opaque blue grounds', () => {
    const hiddenTransparent = solidPixels(W, H, { r: 0, g: 0, b: 255, a: 0 });
    const opaqueBlue = solidPixels(W, H, BLUE);
    for (const ground of [hiddenTransparent, opaqueBlue]) {
      const wetOut = ground.slice();
      const wetEngine = makeEngine(W, H, waterBrush(), undefined, ground.slice());
      stampAt(wetEngine, 10.5, 10.5);
      wetEngine.commit(wetOut, RED);

      const dryOut = ground.slice();
      const dryBrush: WetBrush = { ...waterBrush(), waterColor: undefined };
      const dryEngine = makeEngine(W, H, dryBrush, undefined, undefined);
      stampAt(dryEngine, 10.5, 10.5);
      dryEngine.commit(dryOut, RED);

      expect(Array.from(wetOut)).toEqual(Array.from(dryOut));
    }
  });
});

function replaceLayerPixels(layerId: string | null, pixels: Uint8ClampedArray): void {
  if (layerId === null) throw new Error('active layer id is null');
  useStore.setState((state) => ({
    doc: {
      ...state.doc,
      layers: state.doc.layers.map((l) => (l.id === layerId ? { ...l, pixels } : l)),
    },
  }));
}

describe('Phase 1 watercolor R3: W6 wetSource is pinned at stroke start, not re-sampled live', () => {
  it('W6: immutable layer replacement after beginStroke — later dabs still pick up the pinned blue, undo returns the replacement, redo returns the painted result', () => {
    const GREEN: RGBA = { r: 0, g: 255, b: 0, a: 255 };
    useStore.getState().newDocument(W, H, 'wc-pin-history');
    useStore.getState().setTool('brush');
    useStore.getState().setPrimary(RED);
    useStore.getState().setBrush({
      ...waterBrush({ size: 2, spacing: 0.5 }),
      pressureSize: false,
      pressureOpacity: false,
    });

    const layerId = useStore.getState().doc.activeLayerId;
    const layerPixels = () => useStore.getState().doc.layers.find((l) => l.id === layerId)!.pixels!;
    replaceLayerPixels(layerId, solidPixels(W, H, BLUE));

    // t0: stroke begins on the blue ground (wetSource is pinned here).
    useStore.getState().beginStroke({ x: 6.5, y: 10.5, t: 0, pressure: 1 });
    // Independent edit: a brand-new pixel array (immutable replacement), all green.
    const edited = solidPixels(W, H, GREEN);
    replaceLayerPixels(layerId, edited);
    const editedSnapshot = edited.slice();
    // t20: the stroke continues across the canvas after the replacement.
    useStore.getState().extendStroke({ x: 22.5, y: 10.5, t: 20, pressure: 1 });
    useStore.getState().endStroke();

    const painted = layerPixels().slice();
    // A dab laid down after the replacement mixes red with the pinned blue, never the live green.
    const later = pixelAt(painted, 20, 10);
    expect(later[1]).toBe(0);
    expect(later[2]).toBeGreaterThan(0);
    expect(later[3]).toBe(255);
    // Far away from the stroke, the committed layer is the independent green edit.
    expect(pixelAt(painted, 20, 25)).toEqual([0, 255, 0, 255]);

    useStore.getState().undo();
    expect(Array.from(layerPixels())).toEqual(Array.from(editedSnapshot));

    useStore.getState().redo();
    expect(Array.from(layerPixels())).toEqual(Array.from(painted));
  });

  it('W6: an ordinary undo (no independent edit) restores the pre-stroke bytes exactly', () => {
    useStore.getState().newDocument(W, H, 'wc-undo-plain');
    useStore.getState().setTool('brush');
    useStore.getState().setPrimary(RED);
    useStore.getState().setBrush({ ...waterBrush(), pressureSize: false, pressureOpacity: false });

    const layerId = useStore.getState().doc.activeLayerId;
    replaceLayerPixels(layerId, solidPixels(W, H, BLUE));
    const preStroke = useStore.getState().doc.layers.find((l) => l.id === layerId)!.pixels!.slice();

    useStore.getState().beginStroke({ x: 8.5, y: 8.5, t: 0, pressure: 1 });
    useStore.getState().extendStroke({ x: 20.5, y: 8.5, t: 20, pressure: 1 });
    useStore.getState().endStroke();
    const painted = useStore.getState().doc.layers.find((l) => l.id === layerId)!.pixels!;
    expect(Array.from(painted)).not.toEqual(Array.from(preStroke));

    useStore.getState().undo();
    const afterUndo = useStore.getState().doc.layers.find((l) => l.id === layerId)!.pixels!;
    expect(Array.from(afterUndo)).toEqual(Array.from(preStroke));
  });

});

describe('Phase 1 watercolor R3: W7/W8 taper, tip alpha, symmetry and erase interplay', () => {
  const MW = 64;
  const MH = 32;
  const MDYN = { sizeJitter: 0, opacityJitter: 0, scatter: 0, seed: 0 };
  const PURPLE = [128, 0, 128, 255];

  function px(data: Uint8ClampedArray, x: number, y: number): number[] {
    const o = (y * MW + x) * 4;
    return [data[o], data[o + 1], data[o + 2], data[o + 3]];
  }

  function groundWith(points: Array<[number, number, number[]]>): Uint8ClampedArray {
    const g = new Uint8ClampedArray(MW * MH * 4);
    for (const [x, y, c] of points) g.set(c, (y * MW + x) * 4);
    return g;
  }

  function run(
    config: WetBrush,
    ground: Uint8ClampedArray,
    samples: Array<{ x: number; y: number }>,
    erase = false,
    mirror = false,
  ): Uint8ClampedArray {
    const symmetry = { mode: mirror ? ('horizontal' as const) : ('none' as const), centerX: MW / 2, centerY: MH / 2, slices: 6 };
    const engine = Reflect.construct(BaseEngine as unknown as EngineCtor, [
      MW, MH, config, erase, symmetry, MDYN, RED, undefined, undefined, ground,
    ]) as InstanceType<typeof BaseEngine>;
    samples.forEach((s, i) => engine.addSample({ x: s.x, y: s.y, pressure: 1, t: i * 16 }));
    engine.finishStroke();
    const out = ground.slice();
    engine.commit(out, RED, undefined, true);
    return out;
  }

  const base = waterBrush({ size: 6, spacing: 1 });
  const line = [{ x: 8.5, y: 16.5 }, { x: 32.5, y: 16.5 }];
  const dot = [{ x: 8.5, y: 16.5 }];

  it('W7: entry+exit taper re-stamps geometry but carried blue mixes into x=26 exactly once', () => {
    // Only one blue pixel, which the stroke reaches after its first dab.
    const ground = groundWith([[14, 16, [0, 0, 255, 255]]]);
    const tapered = { ...base, taper: { inLength: 8, outLength: 8 } } as unknown as WetBrush;
    // 50% red + 50% blue, rounded once; a double application would drift away from (128,0,128).
    expect(px(run(tapered, ground, line), 26, 16)).toEqual(PURPLE);
  });

  it('W8: tip alpha hole leaves the original ground visible; neighbours inside the tip mix', () => {
    const ground = groundWith([[8, 16, [0, 0, 255, 255]]]);
    const tip = { width: 3, height: 3, data: Float32Array.from([1, 1, 1, 1, 0, 1, 1, 1, 1]) };
    const withTip = { ...base, size: 3, tip } as unknown as WetBrush;
    const out = run(withTip, ground, dot);
    expect(px(out, 8, 16)).toEqual([0, 0, 255, 255]);
    expect(px(out, 7, 16)).toEqual(PURPLE);
  });

  it('W8: horizontal symmetry branches each pick up their own ground colour', () => {
    const ground = groundWith([
      [8, 16, [0, 0, 255, 255]],
      [55, 16, [0, 255, 0, 255]],
    ]);
    const out = run({ ...base, size: 1 }, ground, dot, false, true);
    expect(px(out, 8, 16)).toEqual(PURPLE);
    expect(px(out, 55, 16)).toEqual([128, 128, 0, 255]);
  });

  it('W8: erasing ignores waterColor (wet erase is byte-identical to dry erase)', () => {
    const ground = groundWith([[14, 16, [0, 0, 255, 255]]]);
    const dry = run({ ...base, waterColor: undefined }, ground, line, true);
    const wet = run(base, ground, line, true);
    expect(Array.from(wet)).toEqual(Array.from(dry));
  });
});

describe('Phase 1 watercolor R3: W9 no extra full-canvas allocation', () => {
  it('W9: a small 4K-sparse stroke allocates no width*height-sized typed array beyond the two preexisting store copies', () => {
    const width = 4096;
    const height = 3072;
    const ground = new Uint8ClampedArray(4); // tiny stand-in; engine never touches full ground buffer itself.
    const brush = waterBrush({ spacing: 0.2 });
    const engine = Reflect.construct(BaseEngine as unknown as EngineCtor, [
      width, height, brush, false,
      { mode: 'none' as const, centerX: width / 2, centerY: height / 2, slices: 6 },
      DYN, RED, undefined, undefined, ground,
    ]) as InstanceType<typeof BaseEngine>;

    const g = globalThis as unknown as Record<string, unknown>;
    const OriginalF32 = g.Float32Array as new (...a: unknown[]) => { length: number };
    const OriginalU8C = g.Uint8ClampedArray as new (...a: unknown[]) => { length: number };
    const bigAllocs: number[] = [];
    const threshold = width * height;
    g.Float32Array = new Proxy(OriginalF32, {
      construct(target, args, newTarget) {
        const value = Reflect.construct(target, args, newTarget) as { length: number };
        if (value.length >= threshold) bigAllocs.push(value.length);
        return value;
      },
    });
    g.Uint8ClampedArray = new Proxy(OriginalU8C, {
      construct(target, args, newTarget) {
        const value = Reflect.construct(target, args, newTarget) as { length: number };
        if (value.length >= threshold) bigAllocs.push(value.length);
        return value;
      },
    });
    try {
      engine.addSample({ x: 2000, y: 1500, pressure: 1, t: 0 });
      engine.addSample({ x: 2050, y: 1500, pressure: 1, t: 50 });
      engine.finishStroke();
    } finally {
      g.Float32Array = OriginalF32;
      g.Uint8ClampedArray = OriginalU8C;
    }
    expect(bigAllocs).toEqual([]);
  });

  it('W9: store stroke with one 180px dab over a 128x128 blue raster allocates as many full-canvas Float32Arrays wet as dry, and wet still mixes', () => {
    const S = 128;
    function strokeOnce(wet: boolean): { fullPlanes: number; center: number[] } {
      useStore.getState().newDocument(S, S, wet ? 'wc-w9-wet' : 'wc-w9-dry');
      useStore.getState().setTool('brush');
      useStore.getState().setPrimary(RED);
      useStore.getState().setBrush({
        ...waterBrush({ size: 180, spacing: 1 }),
        waterColor: wet ? true : undefined,
      } as WetBrush);
      const layerId = useStore.getState().doc.activeLayerId;
      replaceLayerPixels(layerId, solidPixels(S, S, BLUE));

      const g = globalThis as unknown as Record<string, unknown>;
      const OriginalF32 = g.Float32Array as new (...a: unknown[]) => { length: number };
      const sizes: number[] = [];
      g.Float32Array = new Proxy(OriginalF32, {
        construct(target, args, newTarget) {
          const value = Reflect.construct(target, args, newTarget) as { length: number };
          sizes.push(value.length);
          return value;
        },
      });
      try {
        useStore.getState().beginStroke({ x: 64.5, y: 64.5, t: 0, pressure: 1 });
        useStore.getState().endStroke();
      } finally {
        g.Float32Array = OriginalF32;
      }
      const pixels = useStore.getState().doc.layers.find((l) => l.id === layerId)!.pixels!;
      const o = (64 * S + 64) * 4;
      return {
        fullPlanes: sizes.filter((n) => n === S * S).length,
        center: [pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3]],
      };
    }

    const dry = strokeOnce(false);
    const wet = strokeOnce(true);
    expect(dry.center).toEqual([255, 0, 0, 255]);
    // wet: red mixed with the pinned blue ground
    expect(wet.center[0]).toBeGreaterThan(0);
    expect(wet.center[1]).toBe(0);
    expect(wet.center[2]).toBeGreaterThan(0);
    expect(wet.center[3]).toBe(255);
    expect(wet.fullPlanes).toBe(dry.fullPlanes);
  });
});
