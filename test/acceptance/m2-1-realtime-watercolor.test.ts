// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { act, createElement, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composite } from '../../src/core/compositor';
import { activeLayer, createLayerMask, createRasterLayer } from '../../src/core/document';
import { createStrokeStabilizer } from '../../src/domain/stroke-stabilizer';
import * as pigment from '../../src/engine/pigment-mix';
import { correctStrokeSamples, StoreStrokeEngine } from '../../src/engine/store-stroke-engine';
import {
  BUILTIN_SUB_TOOLS, createCustomSubTool, CUSTOM_SUB_TOOLS_STORAGE_KEY,
  loadCustomSubTools, resolveSubToolBrushSettings, saveCustomSubTools,
} from '../../src/engine/sub-tools';
import { getSQL } from '../../src/io/sqlite';
import { getDirtyRectHint, type DirtyRect } from '../../src/state/dirty-rect-hint';
import { getActiveStrokeForPreview, useStore } from '../../src/state/store';
import { DEFAULT_BRUSH, type BrushSettings, type Layer, type PointerSample, type RGBA } from '../../src/types';
import { Canvas } from '../../src/ui/Canvas';
import { ASSET_LIBRARY_STORAGE_KEY, AssetLibraryPanel } from '../../src/ui/palettes/AssetLibraryPanel';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';

type Edge = Required<pigment.WatercolorEdgeOptions>;
type NewSettings = {
  waterColorMixMode?: 'linear' | 'subtractive';
  watercolorEdge?: Edge | null;
};
type Brush = BrushSettings & NewSettings;
type Patch = DirtyRect & { data: Uint8ClampedArray };
type Size = { width: number; height: number };
type Bytes = Uint8ClampedArray;
type Preview = NonNullable<ReturnType<typeof getActiveStrokeForPreview>>['engine'];

const get = useStore.getState;
const SMALL = { width: 16, height: 16 };
const TILE_DOC = { width: 133, height: 83 };
const R3_BLUE = { r: 0, g: 0, b: 255, a: 255 };
const RED = { r: 255, g: 0, b: 0, a: 255 };
const BLUE = { r: 20, g: 80, b: 230, a: 255 };
const YELLOW = { r: 250, g: 225, b: 20, a: 255 };
const CLEAR = { r: 17, g: 29, b: 41, a: 0 };
const RIM = { r: 200, g: 160, b: 160, a: 255 };
const EDGE = { rangePx: 2, darkness: 0.4, opacityBoost: 0.15 };
const DEFAULT_EDGE = { rangePx: 2, darkness: 0.35, opacityBoost: 0.2 };
const SUBTRACTIVE = { waterColor: true, waterColorMixMode: 'subtractive' } as const;

function brush(settings: Partial<Brush> = {}): Brush {
  return {
    ...DEFAULT_BRUSH, shape: 'pixel', size: 1, spacing: 1, opacity: 1, flow: 1,
    pressureSize: false, pressureOpacity: false, ...settings,
  };
}

function rgba({ r, g, b, a }: RGBA) {
  return [r, g, b, a];
}

function offset({ width }: Size, x: number, y: number) {
  return (y * width + x) * 4;
}

function at(pixels: Bytes, size: Size, x: number, y: number) {
  const i = offset(size, x, y);
  return Array.from(pixels.subarray(i, i + 4));
}

function solid(size: Size, color: RGBA): Bytes {
  const pixels = new Uint8ClampedArray(size.width * size.height * 4);
  const pixel = rgba(color);
  for (let i = 0; i < pixels.length; i += 4) pixels.set(pixel, i);
  return pixels;
}

function sameBytes(actual: Bytes | undefined, expected: Bytes, label: string, softly = false) {
  const check = softly ? expect.soft : expect;
  check(actual?.length, label).toBe(expected.length);
  if (!actual) return;
  const first = actual.findIndex((value, i) => value !== expected[i]);
  check(first, first < 0 ? label : `${label}, byte ${first}: ${actual[first]} != ${expected[first]}`).toBe(-1);
}

function point(x: number, y: number, t = 0, pressure = 1): PointerSample {
  return { x, y, t, pressure };
}

function setup(size: Size, settings: Brush, pixels: Bytes, color = YELLOW) {
  get().newDocument(size.width, size.height, 'M2-1 acceptance');
  const layer = { ...activeLayer(get().doc)!, pixels };
  useStore.setState({ doc: { ...get().doc, layers: [layer] }, brush: brush(), maskEditMode: false });
  get().setTool('brush');
  get().setBrush(settings);
  get().setPrimary(color);
  get().resetViewport();
  get().setDynamics({ sizeJitter: 0, opacityJitter: 0, scatter: 0, seed: 0 });
  get().setSymmetry({ mode: 'none', centerX: size.width / 2, centerY: size.height / 2 });
}

function layer() {
  return activeLayer(get().doc)!;
}

function pixels() {
  return layer().pixels!;
}

function patchLayer(update: Partial<Layer>) {
  const doc = get().doc;
  useStore.setState({ doc: { ...doc, layers: doc.layers.map(value => value.id === doc.activeLayerId
    ? { ...value, ...update } : value) } });
}

function settings(): NewSettings {
  return get().brush as Brush;
}

function engine(size: Size, b: Brush, color?: RGBA, wetSource?: Bytes) {
  return new StoreStrokeEngine(size.width, size.height, b, false,
    { mode: 'none', centerX: size.width / 2, centerY: size.height / 2 }, {},
    color, undefined, undefined, wetSource);
}

function feed(e: StoreStrokeEngine, points: readonly PointerSample[]) {
  for (const sample of points) e.addSample(sample);
  e.finishStroke();
  return e;
}

function commit(e: StoreStrokeEngine, target: Bytes, color = YELLOW, selection?: Bytes) {
  const output = target.slice();
  e.commit(output, color, selection, true);
  return output;
}

function begin(points: readonly PointerSample[]) {
  get().beginStroke(points[0]);
  if (points.length > 1) get().extendStroke(points.slice(1));
}

function activePreview() {
  const preview = getActiveStrokeForPreview();
  expect(preview, 'ストアがライブ描画用のストロークを公開する').not.toBeNull();
  return preview!;
}

// SPEC fixes the result shape and leaves the method name open. Keep the
// call binding here, with the same positional inputs as commit.
function previewPatch(e: Preview, target: Bytes, color: RGBA, selection?: Bytes | null): Patch {
  const members = new Set(Object.getOwnPropertyNames(e));
  for (let proto = Object.getPrototypeOf(e); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const key of Object.getOwnPropertyNames(proto)) members.add(key);
  }
  const names = [...members].filter(key => /preview|patch/i.test(key) && key !== 'tintWetPreview'
    && typeof Reflect.get(e, key) === 'function');
  expect(names.length, 'CPU の置換 RGBA プレビュー入口が公開される').toBeGreaterThan(0);
  const patch = Reflect.apply(Reflect.get(e, names[0]), e, [target, color, selection]) as Patch;
  expect(patch).toMatchObject({
    x: expect.any(Number), y: expect.any(Number),
    width: expect.any(Number), height: expect.any(Number), data: expect.any(Uint8ClampedArray),
  });
  expect(patch.data.length).toBe(patch.width * patch.height * 4);
  return patch;
}

function replace(target: Bytes, size: Size, patch: Patch): Bytes {
  expect([patch.x, patch.y, patch.width, patch.height].every(Number.isInteger)).toBe(true);
  expect(patch.x).toBeGreaterThanOrEqual(0);
  expect(patch.y).toBeGreaterThanOrEqual(0);
  expect(patch.width).toBeGreaterThan(0);
  expect(patch.height).toBeGreaterThan(0);
  expect(patch.x + patch.width).toBeLessThanOrEqual(size.width);
  expect(patch.y + patch.height).toBeLessThanOrEqual(size.height);
  const output = target.slice();
  const stride = patch.width * 4;
  for (let row = 0; row < patch.height; row++) {
    output.set(patch.data.subarray(row * stride, (row + 1) * stride), offset(size, patch.x, patch.y + row));
  }
  return output;
}

function history(before: Bytes, after: Bytes, cycles = 1) {
  for (let i = 0; i < cycles; i++) {
    expect(get().canUndo).toBe(true);
    get().undo();
    sameBytes(pixels(), before, 'Undo');
    expect(get().canUndo, '画素履歴はちょうど一件').toBe(false);
    expect(get().canRedo).toBe(true);
    get().redo();
    sameBytes(pixels(), after, 'Redo');
    expect(get().canRedo).toBe(false);
  }
}

function mix(color: RGBA, pickup: RGBA, mass: number, options?: pigment.PigmentMixOptions) {
  const { r, g, b } = mass === 0 ? color : pigment.mixPigmentRgb(color, pickup, 1 - mass, options);
  return [r, g, b, 255];
}

function sourceOver(dst: Bytes, i: number, [r, g, b, a]: number[], mask = 255) {
  const sa = a / 255 * (mask / 255);
  if (sa === 0) return;
  const kept = dst[i + 3] / 255 * (1 - sa);
  const alpha = sa + kept;
  dst.set([
    (r * sa + dst[i] * kept) / alpha,
    (g * sa + dst[i + 1] * kept) / alpha,
    (b * sa + dst[i + 2] * kept) / alpha,
    alpha * 255,
  ], i);
}

function mount(Component: ComponentType) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  act(() => root.render(createElement(Component)));
  return { host, close() { act(() => root.unmount()); host.remove(); } };
}

function recordCanvas(webgl: WebGL2RenderingContext | null = null) {
  const images = new WeakMap<HTMLCanvasElement, ImageData>();
  const draws: Array<{ image: ImageData; position: number[]; replacement?: true }> = [];
  const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, id: string) {
    if (id === 'webgl2') return webgl as unknown as CanvasRenderingContext2D;
    let context = contexts.get(this);
    if (!context) {
      let saves = 0;
      const isStage = () => this.isConnected && this.classList.contains('paint-canvas');
      context = new Proxy({
        save: () => { if (saves++ === 0 && isStage()) draws.length = 0; },
        restore: () => { saves--; },
        putImageData: (image: ImageData, x: number, y: number, sx = 0, sy = 0, w = image.width, h = image.height) => {
          const copy = new ImageData(image.data.slice(), image.width, image.height);
          images.set(this, copy);
          if (isStage()) draws.push({ image: copy, position: [sx, sy, w, h, x + sx, y + sy, w, h], replacement: true });
        },
        drawImage: (source: HTMLCanvasElement, ...position: number[]) => {
          const image = images.get(source);
          if (image && isStage()) draws.push({ image, position });
        },
      }, { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) }) as unknown as CanvasRenderingContext2D;
      contexts.set(this, context);
    }
    return context;
  });
  return draws;
}

afterEach(() => {
  get().endStroke();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const R3_BASE = '7f630e9e508d33de1944949e11190f29b33c405f';
const R3_DAB = point(5.5, 5.5);

// Capture recipe at R3_BASE: captureR3(brush({ waterColor: true })) and
// captureR3(brush()) with the browser presenter disabled by jsdom. The
// full buffers below are stored in sparse form (fill plus one RGBA tuple).
// SHA-256 fingerprints of the captured buffers verify the sparse encoding.
const R3_FRAME_HASH = {
  wet: {
    live: '8f2c8c5be6fdb01a8e0bf1ed6ed7b5fce2d1a167e6616547e03d054db0c0a8dc',
    final: 'daf5da8dabde6fc54a708de6eb89854e36068a10e53b2539a41ed288ed4316ec',
  },
  dry: {
    live: 'd4f2385a3321866ebfd7bfb9ba9630039ba8cbbfb003764d0babaffa07184a4d',
    final: '080a50e33927c38b7dcd0bd3c193587e9c24643b0b328e79751ecf1108cc3733',
  },
  undone: '3fb5701c6e0bed57fa2f6dae58d0a486aa1889245c022dc6917814179c8088c4',
};

// To capture on R3_BASE, run captureR3 for wet and dry once and hash
// Object.entries(result) with sha256(). The acceptance run only compares.
function sha256(value: Bytes | string) {
  return createHash('sha256').update(value).digest('hex');
}

async function captureR3(b: Brush) {
  setup(SMALL, b, solid(SMALL, R3_BLUE), RED);
  const draws = recordCanvas();
  const view = mount(Canvas);
  try {
    await act(() => vi.dynamicImportSettled());
    draws.length = 0;
    act(() => begin([R3_DAB]));
    const upload = draws.filter(draw => draw.position.length === 8).pop();
    expect(upload, 'Canvas の R3 ライブオーバーレイ').toBeDefined();
    const [sx, sy, width, height, x, y] = upload!.position;
    const live = new Uint8ClampedArray(SMALL.width * SMALL.height * 4);
    for (let row = 0; row < height; row++) {
      const start = offset(upload!.image, sx, sy + row);
      live.set(upload!.image.data.subarray(start, start + width * 4), offset(SMALL, x, y + row));
    }
    act(() => get().endStroke());
    const final = pixels().slice();
    act(() => get().undo());
    const undone = pixels().slice();
    act(() => get().redo());
    return { live, final, undone, redone: pixels().slice() };
  } finally {
    view.close();
  }
}

describe('WC2-01 既存 R3 の確定・ライブ・履歴', () => {
  const variants: Array<[string, Partial<Brush>, number[]]> = [
    ['水彩のみ', { waterColor: true }, [128, 0, 128, 255]],
    ['linear', { waterColor: true, waterColorMixMode: 'linear' }, [128, 0, 128, 255]],
    ['境界 null', { waterColor: true, watercolorEdge: null }, [128, 0, 128, 255]],
    ['暗化・ブースト 0', { waterColor: true, watercolorEdge: { darkness: 0, opacityBoost: 0 } } as Partial<Brush>, [128, 0, 128, 255]],
    ['未知モード', { waterColor: true, waterColorMixMode: 'other' } as unknown as Partial<Brush>, [128, 0, 128, 255]],
    ['ドライ対照', {}, [255, 0, 0, 255]],
  ];
  it.each(variants)('%s が基点の全バイトを維持する', async (_name, values, color) => {
    const start = solid(SMALL, R3_BLUE);
    const expected = start.slice();
    const overlay = new Uint8ClampedArray(expected.length);
    expected.set(color, offset(SMALL, 5, 5));
    overlay.set(color, offset(SMALL, 5, 5));
    const hashes = values.waterColor ? R3_FRAME_HASH.wet : R3_FRAME_HASH.dry;
    expect(sha256(overlay)).toBe(hashes.live);
    expect(sha256(expected)).toBe(hashes.final);
    expect(sha256(start)).toBe(R3_FRAME_HASH.undone);
    const actual = await captureR3(brush(values));
    sameBytes(actual.live, overlay, `Canvas live @ ${R3_BASE}`);
    sameBytes(actual.final, expected, '確定');
    sameBytes(actual.undone, start, 'Undo');
    sameBytes(actual.redone, expected, 'Redo');
  });
});

describe('WC2-02 打点単位の減法混色', () => {
  const controls = [
    ['waterColorAmount', 'amountOfPaint'],
    ['waterColorDensity', 'densityOfPaint'],
    ['waterColorStretch', 'colorStretch'],
  ] as const;
  const cases = ([255, 128] as const).flatMap(alpha => [
    { alpha, name: '既定値', patch: {}, options: {} },
    ...controls.flatMap(([field, option]) => [0, 50, 100].map(value => ({
      alpha, name: `${field}=${value}`, patch: { [field]: value }, options: { [option]: value / 100 },
    }))),
  ]);

  it.each(cases)('α=$alpha $name がエンジンとストアで数値オラクルに一致する', ({ alpha, patch, options }) => {
    const groundColor = { ...BLUE, a: alpha };
    const ground = solid(SMALL, groundColor);
    const b = brush({ ...SUBTRACTIVE, ...patch });
    const expected = ground.slice();
    const mixed = mix(YELLOW, groundColor, alpha / 510, options);
    expected.set(mixed, offset(SMALL, 5, 5));
    const direct = commit(feed(engine(SMALL, b, YELLOW, ground), [R3_DAB]), ground);
    setup(SMALL, b, ground.slice());
    begin([R3_DAB]);
    get().endStroke();
    if (alpha === 255 && Object.keys(patch).length === 0) {
      const [r, g, blue] = at(pixels(), SMALL, 5, 5);
      expect.soft(g).toBeGreaterThan(r + 20);
      expect.soft(g).toBeGreaterThan(blue + 20);
    }
    sameBytes(direct, expected, 'エンジン・確定', true);
    sameBytes(pixels(), expected, 'ストア・確定');
  });

  it('完全透明の隠れ RGB と無効な開始入力ではドライ描画と一致する', () => {
    const hidden = solid(SMALL, { ...BLUE, a: 0 });
    const opaque = solid(SMALL, BLUE);
    const oversized = new Uint8ClampedArray(opaque.length + 4);
    oversized.set(opaque);
    const b = brush({ ...SUBTRACTIVE, watercolorEdge: EDGE });
    const cases = [
      { target: hidden, source: hidden, color: YELLOW },
      { target: opaque, source: undefined, color: YELLOW },
      { target: opaque, source: opaque.subarray(0, opaque.length - 4), color: YELLOW },
      { target: opaque, source: oversized, color: YELLOW },
      { target: opaque, source: opaque, color: undefined },
    ];
    const dryExpected = (target: Bytes) => {
      const stroke = new Uint8ClampedArray(target.length);
      stroke.set(rgba(YELLOW), offset(SMALL, 5, 5));
      const rim = pigment.applyWatercolorEdge(stroke, SMALL.width, SMALL.height, EDGE);
      const expected = target.slice();
      const i = offset(SMALL, 5, 5);
      sourceOver(expected, i, Array.from(rim.subarray(i, i + 4)));
      return expected;
    };
    for (const { target, source, color } of cases) {
      const dry = commit(feed(engine(SMALL, brush({ watercolorEdge: EDGE }), YELLOW), [R3_DAB]), target);
      const actual = commit(feed(engine(SMALL, b, color, source), [R3_DAB]), target);
      sameBytes(actual, dry, '無効な採取元・エンジン');
      sameBytes(actual, dryExpected(target), '境界付きドライのオラクル');
    }
    const dryNoEdge = commit(feed(engine(SMALL, brush(), YELLOW), [R3_DAB]), hidden);
    const wetNoEdge = commit(feed(engine(SMALL, brush(SUBTRACTIVE), YELLOW, hidden), [R3_DAB]), hidden);
    sameBytes(wetNoEdge, dryNoEdge, '隠れ RGB、境界オフ');
    setup(SMALL, b, hidden.slice());
    begin([R3_DAB]);
    get().endStroke();
    sameBytes(pixels(), dryExpected(hidden), '隠れ RGB・ストア');
  });

  it('色延び未指定と明示 0 はストローク全体で同一バイトになる', () => {
    const ground = solid(SMALL, CLEAR);
    ground.set(rgba(BLUE), offset(SMALL, 5, 5));
    const path = [R3_DAB, point(8.5, 5.5, 10)];
    const expected = ground.slice();
    expected.set(mix(YELLOW, BLUE, 0.5), offset(SMALL, 5, 5));
    for (let x = 6; x <= 8; x++) expected.set(rgba(YELLOW), offset(SMALL, x, 5));
    for (const waterColorStretch of [undefined, 0, Infinity, NaN]) {
      const b = brush({ ...SUBTRACTIVE, waterColorStretch });
      sameBytes(commit(feed(engine(SMALL, b, YELLOW, ground), path), ground), expected, 'エンジン');
      setup(SMALL, b, ground.slice());
      begin(path);
      get().endStroke();
      sameBytes(pixels(), expected, 'ストア');
    }
  });
});

describe('WC2-03 運搬の方向と開始時の採取元', () => {
  it.each([100, 0, undefined])('左右の走査で色延び %s の運搬だけを反映する', stretch => {
    const ground = solid(SMALL, CLEAR);
    for (let x = 0; x < 8; x++) ground.set(rgba(BLUE), offset(SMALL, x, 5));
    for (const reverse of [false, true]) {
      const b = brush({ ...SUBTRACTIVE, waterColorStretch: stretch });
      const path = reverse ? [point(10.5, 5.5), point(5.5, 5.5, 12)]
        : [point(5.5, 5.5), point(10.5, 5.5, 12)];
      setup(SMALL, b, ground.slice());
      begin(path);
      get().endStroke();
      // On the three blue points m = 1 - 2^-3 when retention is 1.
      const expected = !reverse && stretch === 100
        ? mix(YELLOW, BLUE, 7 / 8, { colorStretch: 1 }) : rgba(YELLOW);
      for (let x = 8; x <= 10; x++) expect(at(pixels(), SMALL, x, 5)).toEqual(expected);
      const firstBlue = reverse ? 7 : 5;
      expect(at(pixels(), SMALL, firstBlue, 5)).toEqual(mix(YELLOW, BLUE, 0.5, { colorStretch: (stretch ?? 0) / 100 }));
    }
  });

  it.each([1, 0.5, 0])('n=1…8 で閉形式と同じ色になる (s=%s)', s => {
    const ground = solid(SMALL, BLUE);
    const b = brush({ ...SUBTRACTIVE, waterColorStretch: s * 100 });
    const path = [point(2.5, 7.5), point(9.5, 7.5, 16)];
    const out = commit(feed(engine(SMALL, b, YELLOW, ground), path), ground);
    const a = 0.5 * s;
    const expected = ground.slice();
    for (let n = 1; n <= 8; n++) {
      const mass = 0.5 * (1 - a ** n) / (1 - a);
      expected.set(mix(YELLOW, BLUE, mass, { colorStretch: s }), offset(SMALL, n + 1, 7));
    }
    sameBytes(out, expected, '閉形式の打点列');
  });

  it('配列置換後は元の採取色を運び、鏡映側は独立して確定・Undo・Redo する', () => {
    const ground = solid(SMALL, CLEAR);
    ground.set(rgba(BLUE), offset(SMALL, 3, 5));
    ground.set(rgba(RED), offset(SMALL, 12, 5));
    ground.set(rgba(RED), offset(SMALL, 4, 5));
    const replacement = solid(SMALL, { r: 94, g: 94, b: 94, a: 176 });
    setup(SMALL, brush({ ...SUBTRACTIVE, waterColorStretch: 100 }), ground);
    get().setSymmetry({ mode: 'horizontal', centerX: 8, centerY: 8 });
    get().beginStroke(point(3.5, 5.5));
    patchLayer({ pixels: replacement });
    get().extendStroke(point(5.5, 5.5, 12));
    get().endStroke();

    const expected = replacement.slice();
    const twicePicked = pigment.mixPigmentRgb(RED, BLUE, 0.5 / 0.75);
    for (const [x, pickup, mass] of [
      [3, BLUE, 0.5], [4, twicePicked, 0.75], [5, twicePicked, 0.75],
      [12, RED, 0.5], [11, RED, 0.5], [10, RED, 0.5],
    ] as const) {
      expected.set(mix(YELLOW, pickup, mass, { colorStretch: 1 }), offset(SMALL, x, 5));
    }
    sameBytes(pixels(), expected, '開始時の採取元、コピーごとの保持、確定直前の宛先');
    history(replacement, expected);
  });
});

function squareTip(length: number, coverage = 1) {
  return { width: length, height: length, data: new Float32Array(length * length).fill(coverage) };
}

function squareStroke(size: Size, x: number, y: number, length: number, color: RGBA) {
  const result = new Uint8ClampedArray(size.width * size.height * 4);
  const value = rgba(color);
  for (let py = Math.max(0, y); py < Math.min(size.height, y + length); py++) {
    for (let px = Math.max(0, x); px < Math.min(size.width, x + length); px++) {
      result.set(value, offset(size, px, py));
    }
  }
  return result;
}

function applyStroke(ground: Bytes, stroke: Bytes, selection?: Bytes) {
  const output = ground.slice();
  for (let i = 0; i < output.length; i += 4) {
    sourceOver(output, i, Array.from(stroke.subarray(i, i + 4)), selection?.[i / 4]);
  }
  return output;
}

function observeFullAllocations(size: Size) {
  const full = size.width * size.height;
  const allocations: string[] = [];
  const track = (name: string, length: number) => {
    if (length === full || length === full * 4) allocations.push(`${name}(${length})`);
  };
  for (const key of ['Uint8Array', 'Uint8ClampedArray', 'Float32Array', 'Float64Array', 'Uint16Array'] as const) {
    const original = globalThis[key];
    vi.stubGlobal(key, new Proxy(original, {
      construct(target, args, newTarget) {
        const result = Reflect.construct(target, args, newTarget) as ArrayLike<number>;
        if (!(args[0] instanceof ArrayBuffer)) track(key, result.length);
        return result;
      },
    }));
  }
  const original = globalThis.ImageData;
  vi.stubGlobal('ImageData', new Proxy(original, {
    construct(target, args, newTarget) {
      const result = Reflect.construct(target, args, newTarget) as ImageData;
      track('ImageData', result.width * result.height);
      return result;
    },
  }));
  const originalSlice = Uint8ClampedArray.prototype.slice;
  vi.spyOn(Uint8ClampedArray.prototype, 'slice').mockImplementation(function (this: Bytes, start?, end?) {
    const result = originalSlice.call(this, start, end);
    track('RGBA.slice', result.length);
    return result;
  });
  return allocations;
}

describe('WC2-04 局所水彩境界', () => {
  it.each([
    { name: '露出縁', x: 14, y: 21, edge: EDGE },
    { name: 'タイル境界', x: 59, y: 59, edge: EDGE },
    { name: '文書とタイルの端', x: 123, y: 73, edge: EDGE },
    { name: '範囲 1、暗化のみ', x: 59, y: 59, edge: { rangePx: 1, darkness: 0.4, opacityBoost: 0 } },
    { name: '範囲 10、ブーストのみ', x: 59, y: 59, edge: { rangePx: 10, darkness: 0, opacityBoost: 0.15 } },
  ])('$name で全体オラクルに一致する', ({ x, y, edge }) => {
    const size = TILE_DOC;
    const ground = solid(size, CLEAR);
    const stroke = squareStroke(size, x, y, 10, { ...RIM, a: 220 });
    const rim = pigment.applyWatercolorEdge(stroke, size.width, size.height, edge);
    const output = ground.slice();
    const expected = applyStroke(ground, rim);
    const b = brush({ size: 10, tip: squareTip(10), opacity: 220 / 255, watercolorEdge: edge });
    const e = feed(engine(size, b, RIM), [point(x + 5, y + 5)]);
    e.commit(output, RIM, null, true);
    if (edge === EDGE) {
      expect(at(expected, size, x, y)).toEqual([131, 105, 105, 253]);
      expect(at(expected, size, x + 4, y + 4)).toEqual([200, 160, 160, 220]);
    }
    expect(at(output, size, x - 1, y)).toEqual(rgba(CLEAR));
    sameBytes(output, expected, 'タイル・文書端を含む全 RGBA');
  });

  it('既存リニアの打点色と被覆に境界を一度だけ適用する', () => {
    const ground = solid(SMALL, R3_BLUE);
    const oldWet = brush({ waterColor: true, opacity: 220 / 255 });
    const raw = new Uint8ClampedArray(ground.length);
    raw.set([128, 0, 128, 220], offset(SMALL, 5, 5));
    const expected = applyStroke(ground, pigment.applyWatercolorEdge(raw, SMALL.width, SMALL.height, EDGE));
    for (const waterColorMixMode of [undefined, 'linear'] as const) {
      const b = { ...oldWet, waterColorMixMode, watercolorEdge: EDGE };
      setup(SMALL, b, ground.slice(), RED);
      begin([R3_DAB]);
      get().endStroke();
      sameBytes(pixels(), expected, 'R3 の色と境界を併用した確定');
    }
  });

  it('A−minA の 2 と 3 を区別する', () => {
    const size = SMALL;
    const tip = squareTip(8, 128 / 255);
    tip.data[3 * 8 + 1] = 126 / 255;
    tip.data[3 * 8 + 6] = 125 / 255;
    const edge = { rangePx: 1, darkness: 1, opacityBoost: 1 };
    const clear = solid(size, CLEAR);
    const b = brush({ size: 8, tip });
    const samples = [point(8, 8)];
    const dry = commit(feed(engine(size, b, RIM), samples), new Uint8ClampedArray(clear.length), RIM);
    const expected = applyStroke(clear, pigment.applyWatercolorEdge(dry, size.width, size.height, edge));
    expect(at(expected, size, 6, 7)).toEqual([200, 160, 160, 128]);
    expect(at(expected, size, 9, 7)).toEqual([198, 158, 158, 131]);
    const actual = commit(feed(engine(size, { ...b, watercolorEdge: edge }, RIM), samples), clear, RIM);
    sameBytes(actual, expected, '閾値の両側');
  });

  it('境界判定は ties-to-even で丸め、ブーストなしの選択には元の float α を使う', () => {
    const ground = solid(SMALL, CLEAR);
    const selection = new Uint8ClampedArray(SMALL.width * SMALL.height).fill(129);
    const i = offset(SMALL, 5, 5);
    for (const [opacity, edge, mask, expectedAlpha] of [
      [126.5 / 255, { rangePx: 1, darkness: 0.4, opacityBoost: 0.5 }, undefined, 189],
      [0.5, { rangePx: 1, darkness: 0.4, opacityBoost: 0 }, selection, 64],
    ] as const) {
      const raw = new Uint8ClampedArray(ground.length);
      raw.set([RIM.r, RIM.g, RIM.b, opacity * 255], i);
      const edged = pigment.applyWatercolorEdge(raw, SMALL.width, SMALL.height, edge);
      const expected = ground.slice();
      expected.set([edged[i], edged[i + 1], edged[i + 2], expectedAlpha], i);
      const stroke = feed(engine(SMALL, brush({ opacity, watercolorEdge: edge }), RIM), [R3_DAB]);
      sameBytes(commit(stroke, ground, RIM, mask), expected, '境界と選択の丸め順序', true);
    }
  });

  it('疎なプレビューと確定ではレイヤー全面の作業配列を確保しない', () => {
    const size = { width: 277, height: 193 };
    const ground = solid(size, CLEAR);
    const dst = ground.slice();
    const tip = squareTip(10);
    const b = brush({ size: 10, tip, opacity: 220 / 255, watercolorEdge: EDGE });
    const stroke = squareStroke(size, 59, 59, 10, { ...RIM, a: 220 });
    const expected = applyStroke(ground, pigment.applyWatercolorEdge(stroke, size.width, size.height, EDGE));
    const edgeOracle = vi.spyOn(pigment, 'applyWatercolorEdge');
    const allocations = observeFullAllocations(size);
    const e = feed(engine(size, b, RIM), [point(64, 64)]);
    const patch = previewPatch(e.preview, ground, RIM);
    e.commit(dst, RIM, null, true);
    expect(allocations).toEqual([]);
    expect(edgeOracle.mock.calls.some(([input]) => input.length === ground.length)).toBe(false);
    expect(patch.width * patch.height).toBeLessThan(size.width * size.height);
    sameBytes(dst, expected, '局所確定');
    sameBytes(replace(ground, size, patch), expected, '局所プレビュー');
  });
});

function displayBytes(draws: ReturnType<typeof recordCanvas>, size: Size) {
  const out = new Uint8ClampedArray(size.width * size.height * 4);
  for (const { image, position, replacement } of draws) {
    const [sx, sy, w, h, x, y] = position.length === 8 ? position
      : [0, 0, image.width, image.height, position[0], position[1]];
    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++) {
        if (x + px < 0 || y + py < 0 || x + px >= size.width || y + py >= size.height) continue;
        const i = offset(size, x + px, y + py);
        const value = at(image.data, image, sx + px, sy + py);
        if (replacement) out.set(value, i);
        else sourceOver(out, i, value);
      }
    }
  }
  return out;
}

describe('WC2-05 選択・レイヤーの合成と従来のマスク経路', () => {
  it('選択 0/128/255、tip の穴、レイヤーマスク付きの置換パッチが確定・合成に一致する', async () => {
    const size = { width: 24, height: 24 };
    const ground = solid(size, CLEAR);
    ground.set([70, 92, 117, 113], offset(size, 8, 10));
    const mask = new Uint8ClampedArray(size.width * size.height).fill(255);
    for (let y = 0; y < size.height; y++) {
      mask.fill(0, y * size.width, y * size.width + 9);
      mask[y * size.width + 9] = 128;
    }
    const tip = squareTip(10);
    tip.data[7 * 10 + 6] = 0;
    const stroke = squareStroke(size, 6, 6, 10, { ...RIM, a: 220 });
    stroke.fill(0, offset(size, 12, 13), offset(size, 12, 13) + 4);
    const rim = pigment.applyWatercolorEdge(stroke, size.width, size.height, EDGE);
    const expected = applyStroke(ground, rim, mask);
    const [lower, upper] = [
      createRasterLayer(size.width, size.height, '下地', BLUE),
      createRasterLayer(size.width, size.height, '上層', { ...RED, a: 122 }),
    ];
    upper.opacity = 0.56;
    const layerMask = createLayerMask(size.width, size.height, 173);
    setup(size, brush({ ...SUBTRACTIVE, size: 10, tip, opacity: 220 / 255, watercolorEdge: EDGE }), ground, RIM);
    const target: Layer = { ...layer(), opacity: 0.72, blendMode: 'multiply', mask: layerMask };
    const doc = { ...get().doc, layers: [lower, target, upper] };
    useStore.setState({ doc: { ...doc, selection: { ...size, mask } } });
    // Disable the ants overlay so presentation samples contain raster compositing only.
    useStore.setState({ showSelectionOverlay: false });
    const draws = recordCanvas();
    const view = mount(Canvas);
    try {
      await act(() => vi.dynamicImportSettled());
      draws.length = 0;
      act(() => begin([point(11, 11)]));
      const original = ground.slice();
      const selectionBefore = mask.slice();
      const st = activePreview();
      const patch = previewPatch(st.engine, ground, st.color, mask);
      const layerLive = replace(ground, size, patch);
      sameBytes(ground, original, 'プレビューが宛先を更新しない');
      sameBytes(mask, selectionBefore, 'プレビューが選択を更新しない');
      expect(get().canUndo).toBe(false);
      sameBytes(layerLive, expected, '境界の後に選択を一度だけ乗算');
      expect(at(layerLive, size, 8, 10)).toEqual(at(original, size, 8, 10));
      expect(at(layerLive, size, 9, 10)).toEqual([200, 160, 160, 110]);
      expect(at(layerLive, size, 10, 10)).toEqual([200, 160, 160, 220]);
      expect(at(layerLive, size, 12, 13)).toEqual(rgba(CLEAR));
      const liveComposite = composite({ ...doc, layers: [lower, { ...target, pixels: layerLive }, upper] }).data;
      sameBytes(displayBytes(draws, size), liveComposite, 'Canvas が対象レイヤーを置き換えて合成');
      draws.length = 0;
      act(() => get().endStroke());
      sameBytes(pixels(), layerLive, '対象レイヤーの確定');
      sameBytes(composite(get().doc).data, liveComposite, '文書の確定合成');
      sameBytes(displayBytes(draws, size), liveComposite, 'Canvas の確定表示');
    } finally {
      view.close();
    }
  });

  it('消しゴム、クイックマスク、レイヤーマスクは新設定の有無で全バイト同一になる', async () => {
    async function run(mode: 'brush' | 'eraser' | 'quick' | 'layer-mask', values: Partial<Brush>) {
      const ground = solid(SMALL, BLUE);
      setup(SMALL, brush({ size: mode === 'brush' ? 1 : 4, ...values }), ground);
      if (mode === 'eraser' || mode === 'layer-mask') get().setTool('eraser');
      if (mode === 'quick') await get().toggleQuickMaskMode();
      if (mode === 'layer-mask') {
        patchLayer({ mask: createLayerMask(SMALL.width, SMALL.height) });
        get().setMaskEditMode(true);
      }
      const edited = () => (mode === 'quick' ? get().quickMaskBuffer
        : mode === 'layer-mask' ? layer().mask : pixels())!;
      const initial = edited().slice();
      begin([R3_DAB, point(7.5, 5.5, 16)]);
      const draft = mode === 'quick' || mode === 'layer-mask' ? edited().slice() : null;
      get().endStroke();
      const result = { paint: pixels().slice(), data: edited().slice(), draft };
      expect(result.data, mode).not.toEqual(initial);
      if (mode === 'quick') await get().toggleQuickMaskMode();
      return result;
    }
    const newValues = { ...SUBTRACTIVE, watercolorEdge: EDGE };
    for (const mode of ['eraser', 'quick', 'layer-mask'] as const) {
      const control = await run(mode, { waterColor: true });
      const actual = await run(mode, newValues);
      sameBytes(actual.paint, control.paint, `${mode}: RGBA`);
      sameBytes(actual.data, control.data, `${mode}: 確定`);
      expect(actual.draft).toEqual(control.draft);
    }
    // Positive control proves that the preceding bypasses exercise active settings.
    const wet = await run('brush', newValues);
    const legacy = await run('brush', { waterColor: true });
    expect(wet.paint).not.toEqual(legacy.paint);
  });
});

function rectContains(outer: DirtyRect, inner: DirtyRect) {
  return outer.x <= inner.x && outer.y <= inner.y
    && inner.x + inner.width <= outer.x + outer.width
    && inner.y + inner.height <= outer.y + outer.height;
}

function changedBounds(before: Bytes, after: Bytes, size: Size): DirtyRect {
  let left = size.width;
  let top = size.height;
  let right = -1;
  let bottom = -1;
  for (let i = 0; i < before.length; i += 4) {
    if (before[i] === after[i] && before[i + 1] === after[i + 1]
      && before[i + 2] === after[i + 2] && before[i + 3] === after[i + 3]) continue;
    const x = (i / 4) % size.width;
    const y = Math.floor(i / 4 / size.width);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  expect(right, 'fixture must change pixels').toBeGreaterThanOrEqual(left);
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

// Observe alpha reads without changing the values or copying the pickup plane.
function tracePickup(bytes: Bytes) {
  const reads: number[] = [];
  const source = new Proxy(bytes, {
    get(target, key) {
      if (typeof key === 'string' && /^\d+$/.test(key) && Number(key) % 4 === 3) reads.push(Number(key));
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' && key !== 'constructor' ? value.bind(target) : value;
    },
  });
  return { source, reads };
}

const REPLAY_BRUSH = brush({
  ...SUBTRACTIVE, watercolorEdge: EDGE, size: 7, spacing: 0.4, flow: 0.78, opacity: 0.86,
  waterColorStretch: 50, stabilizer: 62, postCorrection: 80, taper: { inLength: 9, outLength: 13 },
});

describe('WC2-06 補正済み打点の再生、差分範囲と履歴', () => {
  it('テーパー・手ブレ補正・後補正を経た最終パッチと独立再生が一致する', async () => {
    const size = { width: 112, height: 96 };
    const original = solid(size, BLUE);
    for (let y = 0; y < size.height; y++) {
      for (let x = 28; x < 58; x++) original.set(rgba(x < 44 ? { ...RED, a: 128 } : CLEAR), offset(size, x, y));
    }
    const samples = [
      point(13, 18, 0), point(29, 18, 35), point(49, 18, 75),
      point(69, 18, 115), point(70, 36, 155), point(70, 53, 195),
    ];
    const stabilized: PointerSample[] = [];
    const filter = createStrokeStabilizer({ strength: REPLAY_BRUSH.stabilizer!, onSample: s => stabilized.push(s) });
    for (const sample of samples) filter.addSample(sample);
    filter.finish();
    const corrected = correctStrokeSamples(stabilized, REPLAY_BRUSH.postCorrection!);
    expect(corrected).not.toBeNull();
    expect(corrected).not.toEqual(stabilized);

    const pickup = tracePickup(original);
    const direct = feed(engine(size, { ...REPLAY_BRUSH, stabilizer: 0, postCorrection: 0 },
      YELLOW, pickup.source), corrected!);
    const length = corrected!.slice(1).reduce((total, p, i) =>
      total + Math.hypot(p.x - corrected![i].x, p.y - corrected![i].y), 0);
    const dabCount = 1 + Math.floor(length / (REPLAY_BRUSH.size * REPLAY_BRUSH.spacing));
    const expected = commit(direct, original);
    const stamp = direct.getBounds()!;
    const envelope = { x: stamp.x, y: stamp.y, width: stamp.w, height: stamp.h };

    const observed = tracePickup(original.slice());
    setup(size, REPLAY_BRUSH, original.slice());
    const draws = recordCanvas();
    const view = mount(Canvas);
    try {
      await act(() => vi.dynamicImportSettled());
      const canvas = view.host.querySelector('canvas.paint-canvas')!;
      const predicted = vi.fn(() => [{ clientX: 101, clientY: 82 }]);
      const send = (type: string, sample: PointerSample) => {
        const event = new MouseEvent(type, { bubbles: true, clientX: sample.x, clientY: sample.y });
        Object.defineProperties(event, {
          pointerType: { value: 'pen' }, pointerId: { value: 1 },
          pressure: { value: sample.pressure }, timeStamp: { value: sample.t },
          getPredictedEvents: { value: predicted },
        });
        canvas.dispatchEvent(event);
      };
      act(() => {
        // Only the engine retains the traced source. Presentation and history
        // can read the equivalent replacement without contaminating this trace.
        patchLayer({ pixels: observed.source });
        send('pointerdown', samples[0]);
        patchLayer({ pixels: original.slice() });
      });
      observed.reads.length = 0;
      for (const sample of samples.slice(1)) act(() => send('pointermove', sample));
      expect(predicted).toHaveBeenCalled();
      const predictedAlpha = offset(size, 101, 82) + 3;
      expect(observed.reads).not.toContain(predictedAlpha);
      const live = activePreview();
      const beforeFinish = previewPatch(live.engine, original, YELLOW);
      const livePixels = replace(original, size, beforeFinish);
      expect(at(livePixels, size, 101, 82)).toEqual(at(original, size, 101, 82));
      expect(livePixels).not.toEqual(expected);
      observed.reads.length = 0;
      draws.length = 0;
      act(() => send('pointerup', samples[samples.length - 1]));
      const final = previewPatch(live.engine, original, YELLOW);
      sameBytes(replace(original, size, final), expected, '確定済み打点のプレビュー');
      sameBytes(pixels(), expected, '独立再生とストア確定');
      expect(pickup.reads).toHaveLength(dabCount);
      expect(observed.reads, '補正済み打点ごとに一度だけ採取').toEqual(pickup.reads);

      const actual = getDirtyRectHint(get().rev, get().doc);
      expect(actual).not.toBeNull();
      expect(rectContains(actual!, changedBounds(original, expected, size))).toBe(true);
      expect(rectContains(envelope, actual!)).toBe(true);
      expect(rectContains({ ...size, x: 0, y: 0 }, actual!)).toBe(true);
      expect(actual!.width * actual!.height).toBeLessThan(size.width * size.height);
      // Compare the whole displayed frame, including any erased part of the old preview.
      sameBytes(displayBytes(draws, size), composite(get().doc).data, '最終表示が古いライブ範囲を復元');

      const mixing = vi.spyOn(pigment, 'mixPigmentRgb');
      act(() => history(original, expected, 3));
      expect(mixing).not.toHaveBeenCalled();
    } finally {
      view.close();
    }
  });

  it('選択外、同色のタップ、無効座標・フレームの履歴増分と dirtyRect がすべて空になる', () => {
    const options = ['選択外', '同色', '座標無効', 'フレーム無効'];
    for (const option of options) {
      const ground = solid(SMALL, option === '同色' ? YELLOW : BLUE);
      // An opaque interior with zero edge strengths would exercise legacy R3.
      // A boost-only edge on opaque ink keeps this same-color dab on the new path.
      const same = brush({ ...SUBTRACTIVE, watercolorEdge: { rangePx: 2, darkness: 0, opacityBoost: 1 } });
      setup(SMALL, option === '同色' ? same : REPLAY_BRUSH, ground);
      if (option === '選択外') {
        const mask = new Uint8ClampedArray(SMALL.width * SMALL.height);
        mask[0] = 255;
        useStore.setState({ doc: { ...get().doc, selection: { ...SMALL, mask } } });
      }
      begin([option === '座標無効' ? point(NaN, 5.5) : point(8.5, 8.5)]);
      if (option === 'フレーム無効') {
        const { timeline } = get();
        useStore.setState({ timeline: { ...timeline, frames: timeline.frames.map((f, i) =>
          i === timeline.currentIndex ? { ...f, id: 'retired-frame-wc2' } : f) } });
      }
      get().endStroke();
      sameBytes(pixels(), ground, option);
      expect.soft(get().canUndo, option).toBe(false);
      expect.soft(getDirtyRectHint(get().rev, get().doc), option).toBeNull();
    }
  });
});

const LEGACY_IDS = [
  'csp-charcoal', 'csp-color-jitter', 'csp-dark-pencil', 'csp-eraser-hard', 'csp-eraser-soft',
  'csp-fude-pen', 'csp-gpen', 'csp-hard-airbrush', 'csp-impasto-round', 'csp-kneaded-eraser',
  'csp-marker', 'csp-marupen', 'csp-mech-pencil', 'csp-millipen', 'csp-oil-flat', 'csp-opaque-wc',
  'csp-pastel', 'csp-real-gpen', 'csp-school-pen', 'csp-sketch-pencil', 'csp-soft-airbrush',
  'csp-sparkle-scatter', 'csp-spray', 'csp-sumi-brush', 'csp-tone-scrape', 'csp-transparent-wc',
  'csp-turnip', 'csp-wet-wash',
];

function hashPresets() {
  const legacy = LEGACY_IDS.map(id => BUILTIN_SUB_TOOLS.find(preset => preset.id === id));
  return sha256(JSON.stringify(legacy));
}

function localEntry(key: string, value: unknown) {
  const previous = localStorage.getItem(key);
  if (value === undefined) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify(value));
  return () => {
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  };
}

async function sutFixture(wet: 0 | 1) {
  const { Database } = await getSQL();
  const db = new Database();
  try {
    db.run(`
      CREATE TABLE Manager(ToolType INTEGER, Version INTEGER);
      INSERT INTO Manager VALUES(0,145);
      CREATE TABLE Node(NodeName TEXT);
      INSERT INTO Node VALUES('Existing wet SUT');
      CREATE TABLE Variant(
        BrushUseWaterColor INTEGER, BrushPaintAmount REAL, BrushPaintDensity REAL,
        BrushColorStretch REAL, BrushSize REAL, Opacity INTEGER
      );
    `);
    db.run('INSERT INTO Variant VALUES(?,40,60,20,8,100)', [wet]);
    return db.export();
  } finally {
    db.close();
  }
}

function labelledControl(host: HTMLElement, name: string): HTMLInputElement | HTMLSelectElement {
  const found = [...host.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select')].find(control =>
    control.getAttribute('aria-label') === name
    || control.getAttribute('aria-labelledby')?.split(/\s+/).some(id => document.getElementById(id)?.textContent?.includes(name))
    || [...(control.labels ?? [])].some(label => label.textContent?.includes(name)));
  expect(found, `「${name}」にラベル付き入力がある`).toBeDefined();
  return found!;
}

// jsdom dispatches the key event but does not perform native form defaults.
// Simulate only these defaults on the focused native control, then let React handle the changes.
function key(control: HTMLInputElement | HTMLSelectElement, value: string) {
  act(() => {
    control.focus();
    expect(document.activeElement).toBe(control);
    const accepted = control.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }));
    if (accepted && value === ' ' && control instanceof HTMLInputElement && control.type === 'checkbox') control.click();
    if (accepted && value.startsWith('Arrow')) {
      const delta = value === 'ArrowUp' || value === 'ArrowRight' ? 1 : -1;
      if (control instanceof HTMLSelectElement) {
        control.selectedIndex = Math.max(0, Math.min(control.options.length - 1, control.selectedIndex + delta));
      } else {
        const old = Number(control.value);
        const changed = old + delta * Number(control.step || 1);
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        set.call(control, String(Math.max(Number(control.min), Math.min(Number(control.max), changed))));
      }
      control.dispatchEvent(new Event('input', { bubbles: true }));
      control.dispatchEvent(new Event('change', { bubbles: true }));
    }
    control.dispatchEvent(new KeyboardEvent('keyup', { key: value, bubbles: true }));
  });
}

function tabTo(host: HTMLElement, from: HTMLElement, to: HTMLElement) {
  const order = [...host.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]')]
    .filter(node => node.tabIndex >= 0 && !node.matches(':disabled, input[type=hidden]')
      && !node.closest('[hidden], [aria-hidden="true"]'))
    .sort((a, b) => (a.tabIndex || Infinity) - (b.tabIndex || Infinity));
  const first = order.indexOf(from);
  const destination = order.indexOf(to);
  expect(first).toBeGreaterThanOrEqual(0);
  expect(destination).toBeGreaterThan(first);
  act(() => {
    from.focus();
    for (let i = first; i < destination; i++) {
      const allowed = order[i].dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      if (allowed) order[i + 1].focus();
    }
  });
  expect(document.activeElement).toBe(to);
}

describe('WC2-07 設定の正規化と保存、切替、キーボード', () => {
  it('入力型とフィールド既定値を共有し、DEFAULT_BRUSH にキーを追加しない', () => {
    setup(SMALL, brush(SUBTRACTIVE), solid(SMALL, BLUE));
    const cases: Array<[unknown, Edge | null | undefined]> = [
      [{ rangePx: 20.6, darkness: -1, opacityBoost: Infinity }, { rangePx: 10, darkness: 0, opacityBoost: 0.2 }],
      [{}, DEFAULT_EDGE],
      [{ rangePx: 0.4 }, { ...DEFAULT_EDGE, rangePx: 1 }],
      [{ rangePx: 2.5 }, { ...DEFAULT_EDGE, rangePx: 3 }],
      [{ rangePx: -0.5 }, { ...DEFAULT_EDGE, rangePx: 1 }],
      [{ rangePx: '3', darkness: NaN, opacityBoost: -Infinity, extra: true }, DEFAULT_EDGE],
      [{ rangePx: Infinity, darkness: 20, opacityBoost: -6 }, { rangePx: 2, darkness: 1, opacityBoost: 0 }],
      [{ rangePx: null, darkness: '0.45', opacityBoost: NaN }, DEFAULT_EDGE],
      [null, null], [undefined, undefined], [[], undefined], [() => ({}), undefined],
      [true, undefined], [10, undefined], ['edge', undefined],
    ];
    for (const [input, expected] of cases) {
      const patch = { watercolorEdge: input } as Partial<Brush>;
      get().setBrush(patch);
      expect.soft(settings().watercolorEdge).toEqual(expected);
      expect.soft((resolveSubToolBrushSettings({ ...patch, waterColor: true }) as Brush).watercolorEdge).toEqual(expected);
    }
    get().setBrush({ waterColor: true, waterColorMixMode: 'other' } as unknown as Partial<Brush>);
    expect.soft(settings().waterColorMixMode).toBeUndefined();
    expect(DEFAULT_BRUSH).not.toHaveProperty('waterColorMixMode');
    expect(DEFAULT_BRUSH).not.toHaveProperty('watercolorEdge');
  });

  it('通常の部分更新は保持し、明示 undefined と水彩オフは方式を解除する', () => {
    setup(SMALL, brush({ ...SUBTRACTIVE, watercolorEdge: EDGE }), solid(SMALL, BLUE));
    get().setBrush({ size: 3 });
    expect(settings()).toMatchObject({ waterColorMixMode: 'subtractive', watercolorEdge: EDGE });
    get().setBrush({ waterColorMixMode: undefined, watercolorEdge: undefined } as Partial<Brush>);
    expect(settings().waterColorMixMode).toBeUndefined();
    expect(settings().watercolorEdge).toBeUndefined();
    get().setBrush(brush({ ...SUBTRACTIVE, watercolorEdge: EDGE }));
    get().setBrush({ waterColor: false });
    expect(settings().waterColorMixMode).toBeUndefined();
    expect(settings().watercolorEdge).toEqual(EDGE);
  });

  it('サブツールとストアのプリセットは適用先にない設定を解除する', () => {
    const wet = brush({ ...SUBTRACTIVE, watercolorEdge: EDGE });
    const linear = brush({ waterColor: true, waterColorMixMode: 'linear' });
    setup(SMALL, wet, solid(SMALL, BLUE));
    get().setBrush(resolveSubToolBrushSettings(linear));
    expect.soft(settings().waterColorMixMode).toBe('linear');
    expect.soft(settings().watercolorEdge).toBeUndefined();
    get().setBrush(wet);
    const preset = { id: 'wc2-legacy-preset', name: '旧ブラシ', settings: brush({ waterColor: true }) };
    useStore.setState({ brushPresets: { ...get().brushPresets, presets: [preset] } });
    get().applyBrushPreset(preset.id);
    expect(settings().waterColorMixMode).toBeUndefined();
    expect(settings().watercolorEdge).toBeUndefined();
  });

  it('ローカルブラシ素材は新項目を取り込み、旧素材で解除する', () => {
    setup(SMALL, brush({ ...SUBTRACTIVE, watercolorEdge: EDGE }), solid(SMALL, BLUE));
    const assets = [
      { id: 'old-brush', name: '旧素材', payload: { waterColor: true } },
      { id: 'new-brush', name: '新素材', payload: { waterColor: true, waterColorMixMode: 'linear', watercolorEdge: null } },
    ].map(value => ({ category: 'brush', tags: [], createdAt: 1, ...value }));
    const restore = localEntry(ASSET_LIBRARY_STORAGE_KEY, assets);
    const view = mount(AssetLibraryPanel);
    try {
      const apply = (name: string) => {
        const label = [...view.host.querySelectorAll('span')].find(span => span.textContent === name);
        const button = label?.parentElement?.querySelector('button');
        expect(button).toBeTruthy();
        act(() => button!.click());
      };
      apply('旧素材');
      expect.soft(settings().waterColorMixMode).toBeUndefined();
      expect.soft(settings().watercolorEdge).toBeUndefined();
      apply('新素材');
      expect(settings().waterColorMixMode).toBe('linear');
      expect(settings().watercolorEdge).toBeNull();
    } finally {
      view.close();
      restore();
    }
  });

  it('カスタム v1 で新設定と明示 null を往復し、旧・未知のキーを解除する', () => {
    const restore = localEntry(CUSTOM_SUB_TOOLS_STORAGE_KEY, undefined);
    try {
      const specs = [
        brush({ ...SUBTRACTIVE, watercolorEdge: EDGE }),
        brush({ waterColor: true, waterColorMixMode: 'linear', watercolorEdge: null }),
        brush({ waterColor: true }),
        brush({ waterColor: true, waterColorMixMode: 'unknown' } as unknown as Partial<Brush>),
      ];
      const stored = specs.map((b, i) => createCustomSubTool(`筆 ${i}`, 'brush', b, `wc2-${i}`));
      expect(saveCustomSubTools(stored)).toBe(true);
      // Inject an unknown mode into v1 on disk to test the reader independently of the writer.
      const raw = JSON.parse(localStorage.getItem(CUSTOM_SUB_TOOLS_STORAGE_KEY)!);
      raw[3].settings.waterColorMixMode = 'unknown';
      localStorage.setItem(CUSTOM_SUB_TOOLS_STORAGE_KEY, JSON.stringify(raw));
      const loaded = loadCustomSubTools().map(preset => preset.settings as Brush);
      expect(loaded).toHaveLength(4);
      expect.soft(loaded[0]).toMatchObject({ waterColorMixMode: 'subtractive', watercolorEdge: EDGE });
      expect.soft(loaded[1]).toMatchObject({ waterColorMixMode: 'linear', watercolorEdge: null });
      expect(loaded[2].waterColorMixMode).toBeUndefined();
      expect(loaded[2].watercolorEdge).toBeUndefined();
      expect(loaded[3].waterColorMixMode).toBeUndefined();
    } finally {
      restore();
    }
  });

  it('.sut は従来の水彩値を読み、新しい二項目を解除する', async () => {
    setup(SMALL, brush({ ...SUBTRACTIVE, watercolorEdge: EDGE }), solid(SMALL, BLUE));
    await get().importSutBrush(await sutFixture(1));
    expect(get().brush).toMatchObject({
      waterColor: true, waterColorAmount: 40, waterColorDensity: 60, waterColorStretch: 20,
    });
    expect.soft(settings().waterColorMixMode).toBeUndefined();
    expect.soft(settings().watercolorEdge).toBeUndefined();
    get().setBrush(brush({ ...SUBTRACTIVE, watercolorEdge: EDGE }));
    await get().importSutBrush(await sutFixture(0));
    expect(get().brush.waterColor).toBeUndefined();
    expect(settings().waterColorMixMode).toBeUndefined();
    expect(settings().watercolorEdge).toBeUndefined();
  });

  it('旧組み込みを固定し、新しい透明水彩と厚塗りの定常前景重みを検査する', () => {
    // R3_BASE で hashPresets() を採取。
    expect(hashPresets()).toBe('930678571be1f30084a26e83d83982f5dc3a75a6c608a66bf749a57400900379');
    const pigmentIds = ['csp-transparent-wc-pigment', 'csp-impasto-round-pigment'];
    const added = BUILTIN_SUB_TOOLS.filter(preset => pigmentIds.includes(preset.id));
    expect(added.map(preset => preset.id)).toEqual(pigmentIds);
    expect(added).toHaveLength(2);
    expect(added.filter(preset => !!(preset.settings as Brush).watercolorEdge)).toHaveLength(1);
    for (const preset of added) {
      const b = resolveSubToolBrushSettings(preset.settings) as Brush;
      expect(b).toMatchObject(SUBTRACTIVE);
      const stretch = (b.waterColorStretch ?? 0) / 100;
      const mass = 0.5 / (1 - 0.5 * stretch);
      const weight = (1 - mass) * ((b.waterColorAmount ?? 100) / 100)
        * ((b.waterColorDensity ?? 100) / 100) * (1 - 0.5 * stretch);
      expect(weight, preset.name).toBeGreaterThanOrEqual(0.15);
    }
  });

  it('ExStudioDock のフォーカス・キー操作が次のストロークの画素に反映される', () => {
    const ground = solid(SMALL, R3_BLUE);
    setup(SMALL, brush(), ground, RED);
    const view = mount(ExStudioDock);
    try {
      const mode = labelledControl(view.host, '混色方式') as HTMLSelectElement;
      const wet = labelledControl(view.host, '水彩混色');
      const rim = labelledControl(view.host, '水彩境界');
      expect(mode.disabled).toBe(true);
      key(wet, ' ');
      expect(get().brush.waterColor).toBe(true);
      expect(mode.disabled).toBe(false);
      tabTo(view.host, wet, mode);
      expect(mode.tabIndex).toBeGreaterThanOrEqual(0);
      const subtractive = [...mode.options].findIndex(option => option.text.includes('減法'));
      expect(subtractive).toBeGreaterThanOrEqual(0);
      act(() => begin([R3_DAB]));
      key(mode, subtractive > mode.selectedIndex ? 'ArrowDown' : 'ArrowUp');
      expect(settings().waterColorMixMode).toBe('subtractive');
      tabTo(view.host, mode, rim);
      expect(rim.matches(':focus-visible')).toBe(true);
      key(rim, ' ');
      expect(settings().watercolorEdge).toEqual(DEFAULT_EDGE);
      const range = labelledControl(view.host, '範囲');
      const darkness = labelledControl(view.host, '暗さ');
      const boost = labelledControl(view.host, '不透明度ブースト');
      tabTo(view.host, rim, range);
      key(range, 'ArrowRight');
      key(darkness, 'ArrowRight');
      key(boost, 'ArrowRight');
      expect(settings().watercolorEdge!.rangePx).toBe(3);
      expect(settings().watercolorEdge!.darkness).toBeGreaterThan(DEFAULT_EDGE.darkness);
      expect(settings().watercolorEdge!.opacityBoost).toBeGreaterThan(DEFAULT_EDGE.opacityBoost);
      expect(view.host.textContent).toMatch(/3\s*px/);
      expect(view.host.textContent).toMatch(/\d+\s*%/);

      act(() => get().endStroke());
      expect(at(pixels(), SMALL, 5, 5)).toEqual([128, 0, 128, 255]);
      const dab = point(9.5, 5.5);
      act(() => { begin([dab]); get().endStroke(); });
      const raw = new Uint8ClampedArray(ground.length);
      raw.set(mix(RED, R3_BLUE, 0.5), offset(SMALL, 9, 5));
      const expected = pigment.applyWatercolorEdge(raw, SMALL.width, SMALL.height, settings().watercolorEdge!);
      expect(at(pixels(), SMALL, 9, 5)).toEqual(at(expected, SMALL, 9, 5));
      key(rim, ' ');
      expect(settings().watercolorEdge).toBeNull();
      key(wet, ' ');
      expect(mode.disabled).toBe(true);
      expect(settings().waterColorMixMode).toBeUndefined();
    } finally {
      view.close();
    }
  });
});

const GPU_MODULE = '../../src/platform/browser/gpu-watercolor';
const OVERLAYS_MODULE = '../../src/ui/canvas-overlays';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

type GpuIdentity = { strokeId: string | number; previewRev: number; docRev: number };
type GpuReply = GpuIdentity & { ok: true; patch: Patch };

// Binding for the future module boundary. SPEC specifies identity, borrowed GL,
// and success/failure, while export names and the result envelope are provisional.
function fakeWatercolorModule(render: (request: GpuIdentity) => GpuReply | null | Promise<GpuReply | null>) {
  const session = { render: vi.fn(render), dispose: vi.fn() };
  const createGpuWatercolorSession = vi.fn((): typeof session | null => session);
  return { session, exports: { createGpuWatercolorSession } };
}

function gpuReply(request: GpuIdentity, x = 5): GpuReply {
  return {
    ...request, ok: true,
    patch: { x, y: 5, width: 1, height: 1, data: Uint8ClampedArray.of(13, 211, 173, 255) },
  };
}

function cpuGpuFixture(lastX = 5) {
  const original = solid(SMALL, BLUE);
  const paint = new Uint8ClampedArray(original.length);
  // Opaque blue, retention 0, and 1px consecutive dabs with no overlap.
  for (let x = 5; x <= lastX; x++) paint.set(mix(YELLOW, BLUE, 0.5), offset(SMALL, x, 5));
  return applyStroke(original, pigment.applyWatercolorEdge(paint, SMALL.width, SMALL.height, EDGE));
}

async function gpuCanvas(load: () => object | Promise<object>, supported = true) {
  // This double records presentation and lends an identity-only context.
  // It never computes GPU pixels or claims shader parity.
  const gl = { isContextLost: () => false } as WebGL2RenderingContext;
  const draws = recordCanvas(supported ? gl : null);
  const surface = document.createElement('canvas');
  let presented: Bytes | undefined;
  const updates: Bytes[] = [];
  const publish = (bytes: Bytes) => {
    presented = bytes.slice();
    updates.push(presented);
    return true;
  };
  const presenter = {
    canvas: surface, gl, readbackCount: 0, dispose: vi.fn(),
    setDocument: (doc: ReturnType<typeof get>['doc']) => publish(composite(doc).data),
    updateActivePreview: (value: Bytes | Patch, rect?: DirtyRect) => {
      if (value instanceof Uint8ClampedArray && !rect) return publish(value);
      if (value instanceof Uint8ClampedArray && value.length === SMALL.width * SMALL.height * 4) return publish(value);
      const patch = value instanceof Uint8ClampedArray ? { ...rect!, data: value } : value;
      return publish(replace(presented!, SMALL, patch));
    },
  };
  const importer = vi.fn(load);
  vi.doMock(GPU_MODULE, importer);
  vi.doMock(OVERLAYS_MODULE, async () => {
    const actual = await vi.importActual<typeof import('../../src/ui/canvas-overlays')>(OVERLAYS_MODULE);
    return { ...actual, createBrowserZeroReadbackPresenter: () => supported ? presenter : null };
  });
  const view = mount(Canvas);
  await act(() => vi.dynamicImportSettled());
  return {
    importer, updates,
    frame: () => draws.length ? displayBytes(draws, SMALL) : presented,
    clearFrame: () => { draws.length = 0; },
    close() {
      view.close();
      vi.doUnmock(GPU_MODULE);
      vi.doUnmock(OVERLAYS_MODULE);
    },
  };
}

describe('WC2-09 GPU モジュール境界と CPU フォールバック', () => {
  const start = () => setup(SMALL, brush({ ...SUBTRACTIVE, watercolorEdge: EDGE }), solid(SMALL, BLUE));
  const stroke = [R3_DAB, point(7.5, 5.5, 16)];

  it.each(['WebGL2 非対応', 'import 失敗', '初期化失敗', '描画失敗'])('%s でも CPU が描画を継続し、一度だけ確定する', async issue => {
    start();
    const gpu = fakeWatercolorModule(gpuReply);
    if (issue === '初期化失敗') gpu.exports.createGpuWatercolorSession.mockReturnValue(null);
    if (issue === '描画失敗') gpu.session.render.mockReturnValue(null);
    const view = await gpuCanvas(() => {
      if (issue === 'import 失敗') throw new Error('watercolor chunk unavailable');
      return gpu.exports;
    }, issue !== 'WebGL2 非対応');
    try {
      if (issue === '初期化失敗' || issue === '描画失敗') {
        act(() => begin([stroke[0]]));
        await act(() => vi.dynamicImportSettled());
        act(() => { get().endStroke(); get().undo(); });
      }
      view.clearFrame();
      act(() => begin([stroke[0]]));
      await act(() => vi.dynamicImportSettled());
      if (issue !== 'WebGL2 非対応') expect.soft(view.importer).toHaveBeenCalled();
      if (issue === '初期化失敗') expect.soft(gpu.exports.createGpuWatercolorSession).toHaveBeenCalled();
      if (issue === '描画失敗') expect.soft(gpu.session.render).toHaveBeenCalled();
      else expect.soft(gpu.session.render).not.toHaveBeenCalled();
      sameBytes(view.frame(), cpuGpuFixture(), '障害直後の CPU フレーム', true);
      const calls = gpu.session.render.mock.calls.length;
      gpu.session.render.mockImplementation(gpuReply);
      view.clearFrame();
      act(() => get().extendStroke(stroke[1]));
      await act(() => vi.dynamicImportSettled());
      expect(gpu.session.render).toHaveBeenCalledTimes(calls);
      sameBytes(view.frame(), cpuGpuFixture(7), '同一ストロークの CPU 継続', true);
      act(() => get().endStroke());
      sameBytes(pixels(), cpuGpuFixture(7), 'CPU 確定');
      act(() => history(solid(SMALL, BLUE), cpuGpuFixture(7)));
      expect(gpu.session.render).toHaveBeenCalledTimes(calls);
      if (issue === '描画失敗') {
        // The repaired module may be used after a new gesture starts.
        act(() => { get().undo(); begin([stroke[0]]); });
        await act(() => vi.dynamicImportSettled());
        expect(gpu.session.render.mock.calls.length).toBeGreaterThan(calls);
      }
    } finally {
      view.close();
    }
  });

  it('GPU モジュール未ロードでも CPU プレビューと同期確定ができる', async () => {
    start();
    const gpu = fakeWatercolorModule(gpuReply);
    const load = deferred<typeof gpu.exports>();
    const view = await gpuCanvas(() => load.promise);
    try {
      view.clearFrame();
      act(() => begin(stroke));
      // Do not wait on the import after drawing or during endStroke.
      sameBytes(view.frame(), cpuGpuFixture(7), 'ロード未完了時の CPU フレーム', true);
      act(() => get().endStroke());
      expect(get().isStroking).toBe(false);
      sameBytes(pixels(), cpuGpuFixture(7), 'ロード完了に先行する CPU 確定');
      await vi.waitFor(() => expect(view.importer).toHaveBeenCalledTimes(1), { timeout: 300 });
      expect(gpu.session.render).not.toHaveBeenCalled();
      await act(async () => { load.resolve(gpu.exports); await vi.dynamicImportSettled(); });
      expect(gpu.session.render).not.toHaveBeenCalled();
      sameBytes(pixels(), cpuGpuFixture(7), '遅延ロードで確定を再実行しない');
      act(() => history(solid(SMALL, BLUE), cpuGpuFixture(7)));
    } finally {
      load.resolve(gpu.exports);
      await act(() => vi.dynamicImportSettled());
      view.close();
    }
  });

  it.each(['strokeId', 'previewRev', 'docRev'] as const)('%s だけが不一致の GPU 応答を表示しない', async staleKey => {
    start();
    const delayed = deferred<GpuReply>();
    const gpu = fakeWatercolorModule(() => delayed.promise);
    const view = await gpuCanvas(() => gpu.exports);
    try {
      // First engagement may warm the lazy module while using CPU for the gesture.
      act(() => begin([stroke[0]]));
      await act(() => vi.dynamicImportSettled());
      act(() => get().endStroke());
      act(() => get().undo());
      gpu.session.render.mockClear();

      view.clearFrame();
      act(() => begin([stroke[0]]));
      await vi.waitFor(() => expect(gpu.session.render).toHaveBeenCalled(), { timeout: 300 });
      const request = gpu.session.render.mock.calls[0][0];
      expect(request).toEqual(expect.objectContaining({
        strokeId: expect.anything(), previewRev: expect.any(Number), docRev: expect.any(Number),
      }));
      const stale = gpuReply(staleKey === 'strokeId'
        ? { ...request, strokeId: `retired-${request.strokeId}` }
        : { ...request, [staleKey]: request[staleKey] - 1 });
      await act(async () => { delayed.resolve(stale); await delayed.promise; });
      expect(view.updates.some(frame => at(frame, SMALL, 5, 5).join() === '13,211,173,255')).toBe(false);
      sameBytes(view.frame(), cpuGpuFixture(), '古い結果は表示に反映しない');
      act(() => get().endStroke());
      sameBytes(pixels(), cpuGpuFixture(), 'CPU 確定');
      act(() => history(solid(SMALL, BLUE), cpuGpuFixture()));
      // A matching reply is visible, proving that this double can exercise publication.
      gpu.session.render.mockImplementation(gpuReply);
      view.clearFrame();
      act(() => { get().undo(); begin([stroke[0]]); });
      await act(() => vi.dynamicImportSettled());
      expect(at(view.frame()!, SMALL, 5, 5)).toEqual([13, 211, 173, 255]);
      act(() => get().endStroke());
      sameBytes(pixels(), cpuGpuFixture(), 'GPU プレビューの後も確定は CPU');
    } finally {
      view.close();
    }
  });

  it('GPU 描画待ちに endStroke とページ切替を通過しても古い結果を公開しない', async () => {
    start();
    const pending = deferred<GpuReply>();
    const gpu = fakeWatercolorModule(() => pending.promise);
    const view = await gpuCanvas(() => gpu.exports);
    try {
      act(() => begin([stroke[0]]));
      await act(() => vi.dynamicImportSettled());
      act(() => get().endStroke());
      act(() => get().undo());
      gpu.session.render.mockClear();
      act(() => begin(stroke));
      await vi.waitFor(() => expect(gpu.session.render).toHaveBeenCalled(), { timeout: 300 });
      const request = gpu.session.render.mock.calls[0][0];

      act(() => get().endStroke());
      expect(get().isStroking).toBe(false);
      sameBytes(pixels(), cpuGpuFixture(7), 'GPU 描画待ちに CPU で確定');
      const origin = get().doc.id;
      act(() => { get().addPage({ ...SMALL, name: '次ページ' }); });
      const next = pixels().slice();
      const committedView = view.frame()?.slice();
      await act(async () => { pending.resolve(gpuReply(request)); await pending.promise; });
      sameBytes(pixels(), next, '別ページの画素');
      expect(view.frame()).toEqual(committedView);
      expect(get().canUndo).toBe(false);
      act(() => { get().selectPage(origin); });
      act(() => history(solid(SMALL, BLUE), cpuGpuFixture(7)));
    } finally {
      view.close();
    }
  });
});
