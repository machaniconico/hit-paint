// @vitest-environment jsdom
import { WatercolorPreview } from '../../src/ui/watercolor-preview';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { activeLayer } from '../../src/core/document';
import { getActiveStrokeForPreview, useStore } from '../../src/state/store';
import { getDirtyRectHint } from '../../src/state/dirty-rect-hint';
import { DEFAULT_BRUSH, type BrushSettings } from '../../src/types';
import { StoreStrokeEngine } from '../../src/engine/store-stroke-engine';
import * as pigment from '../../src/engine/pigment-mix';
import { TiledCoverageBuffer } from '../../src/engine/tiled-coverage';
import { buildupAlpha } from '../../src/engine/airbrush';
import * as stamps from '../../src/engine/tip-scatter';
import { correctStrokeSamples, MAX_POST_CORRECTION_SAMPLES } from '../../src/domain/stroke-post-correction';

const get = useStore.getState;
const pixels = () => activeLayer(get().doc)!.pixels!;
const point = (x: number, y: number, pressure = 1) => ({ x, y, pressure, t: x });
const color = { r: 34, g: 168, b: 61, a: 255 };
const tip = { width: 2, height: 2, data: new Float32Array([1, 0, 1, 1]) };
const dualBrush = {
  secondary: new Float32Array([0.3, 1]),
  secondaryWidth: 2,
  secondaryHeight: 1,
  mode: 'multiply' as const,
  strength: 0.7,
};
const scatter = { tip, dualBrush, tipScatter: 3, tipScatterDensity: 3, tipAngleJitter: 1 };
const wet = { waterColor: true, waterColorMixMode: 'subtractive' as const };
const samples = [point(3, 4, 0.5), point(11, 10, 0.85), point(19, 6)];
function setup(settings: Partial<BrushSettings>, source = new Uint8ClampedArray(24 * 16 * 4)) {
  get().newDocument(24, 16, 'M2-2');
  const doc = get().doc;
  useStore.setState({
    doc: { ...doc, layers: [{ ...activeLayer(doc)!, pixels: source }] },
    brush: { ...DEFAULT_BRUSH, size: 6, spacing: 0.4, flow: 0.7, ...settings },
  });
  get().setTool('brush');
  get().setPrimary(color);
  get().setDynamics({ sizeJitter: 0, opacityJitter: 0, scatter: 0, seed: 0 });
  get().setSymmetry({ mode: 'none', centerX: 12, centerY: 8 });
}
function readPreview() {
  const { engine } = getActiveStrokeForPreview()!;
  const bytes = pixels().slice();
  if (!engine.eachReplacement) engine.commit(bytes, color, get().doc.selection?.mask);
  else
    engine.eachReplacement(pixels(), color, get().doc.selection?.mask, (p) => {
      for (let y = 0; y < p.height; y++)
        bytes.set(p.data.subarray(y * p.width * 4, (y + 1) * p.width * 4), ((p.y + y) * 24 + p.x) * 4);
    });
  return bytes;
}
function render(settings: Partial<BrushSettings>, batch = true) {
  const source = Uint8ClampedArray.from({ length: 24 * 16 * 4 }, (_, i) => (i * 71 + 19) % 256);
  setup(settings, source.slice());
  get().beginStroke(samples[0]);
  if (batch) get().extendStroke(samples.slice(1));
  else samples.slice(1).forEach((s) => get().extendStroke(s));
  const preview = readPreview();
  expect(pixels()).toEqual(source);
  get().endStroke();
  const after = pixels().slice();
  expect(after).toEqual(preview);
  get().setBrush({ size: 21 });
  get().undo();
  expect(pixels()).toEqual(source);
  get().redo();
  expect(pixels()).toEqual(after);
  return after;
}
// SHA-256 of every destination byte at 01179e2.
const golden = [
  'd1a5fd98517be6b6980c7ff917e6fa5d4659a4eadc8ad55ede6812f625247d15',
  '8b85a709468f98f7e1ac09fedebbe2d4dfd134c2f01ecba111e4af291c93d630',
  'b5bc19dae05d9dea57f6240a1170632ca610a14a8a6290231eb49a825ef39a07',
  '40bfee582f00ff0b7e945558c33dc0506deea1d9b1327bca99f514733c9cedaa',
];
[{}, { tip }, scatter, wet].forEach((settings, i) =>
  it('legacy bytes ' + i, () => {
    const bytes = render(settings);
    expect(render({ ...settings, ribbon: null, paperTexture: null, multiTip: null })).toEqual(bytes);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(golden[i]);
  }),
);

const ribbon = { texture: { width: 1, height: 1, pixels: new Uint8ClampedArray([200, 40, 60, 128]) } };
const fixed = { pressureSize: false, pressureOpacity: false, flow: 1 };
const multiTip = { tips: [tip, { ...tip, data: new Float32Array([0, 1, 1, 0]) }], mode: 'cycle' as const };
const paperTexture = { width: 2, height: 1, data: new Float32Array([0, 0.5]), mode: 'multiply' as const };
it.each(['rgba', 'alpha', 'erase'] as const)(
  'publishes selected %s ribbon replacements with one undo',
  (mode) => {
    const erase = mode === 'erase';
    const source = Uint8ClampedArray.from({ length: 24 * 16 * 4 }, (_, i) =>
      i % 4 === 3 ? (erase ? 255 : 0) : 15,
    );
    setup(
      {
        ...fixed,
        size: 2,
        ribbon: { ...ribbon, colorMode: mode === 'alpha' ? 'alpha' : 'rgba' },
        opacity: 0.5,
        ...wet,
        ...scatter,
        multiTip,
      },
      source.slice(),
    );
    if (erase) get().setTool('eraser');
    const mask = new Uint8ClampedArray(24 * 16);
    const start = 24 * 5 + 3;
    mask.set([0, 128, 255], start);
    useStore.setState({ doc: { ...get().doc, selection: { width: 24, height: 16, mask } } });
    get().beginStroke(point(3, 6));
    get().extendStroke(point(7, 6));
    expect(pixels()).toEqual(source);
    const expected = source.slice();
    for (let i = 1; i <= 2; i++) {
      const offset = (start + i) * 4;
      if (!erase) expected.set(mode === 'alpha' ? [34, 168, 61] : [200, 40, 60], offset);
      expected[offset + 3] = erase ? 255 - i * 32 : i * 32;
    }
    expect(readPreview()).toEqual(expected);
    get().endStroke();
    expect(pixels()).toEqual(expected);
    expect(getDirtyRectHint(get().rev, get().doc)?.tiles).toEqual([{ x: 3, y: 5, width: 4, height: 2 }]);
    get().setBrush({ ribbon: null, opacity: 0 });
    get().undo();
    expect(pixels()).toEqual(source);
    expect(get().canUndo).toBe(false);
    get().redo();
    expect(pixels()).toEqual(expected);
  },
);
it.each(['empty', 'frame', 'page'])('drops %s replacement and restores presentation', (kind) => {
  setup({ ribbon, flow: kind === 'empty' ? 0 : 1 });
  const before = pixels().slice();
  get().beginStroke(samples[0]);
  if (kind === 'frame') {
    const { timeline } = get();
    useStore.setState({
      timeline: {
        ...timeline,
        frames: timeline.frames.map((f, i) => (i === timeline.currentIndex ? { ...f, id: 'retired' } : f)),
      },
    });
  }
  if (kind === 'page') get().addPage({ width: 24, height: 16, name: 'next' });
  if (kind !== 'empty') expect(getActiveStrokeForPreview()).toBeNull();
  get().endStroke();
  expect(pixels()).toEqual(before);
  expect(get().canUndo).toBe(false);
});
it.each([{}, { waterColor: true }, wet])(
  'keeps batched multi-tip scatter and wet pickup deterministic %j',
  (options) => {
    const b = { ...scatter, tip: undefined, multiTip, paperTexture, ...options };
    expect(render(b)).toEqual(render(b, false));
  },
);
it.each([
  {},
  { tip },
  { multiTip },
  { airbrushFlow: 0.5 },
  { ...wet, watercolorEdge: { rangePx: 1, darkness: 0.3, opacityBoost: 0.8 } },
  { ribbon },
])('maps grain before accumulation %j', (options) => {
  setup({ ...fixed, ...options, size: 2, shape: 'pixel', paperTexture });
  get().beginStroke(point(6, 6));
  const e = getActiveStrokeForPreview()!.engine;
  const i = 24 * 5 + 5;
  expect(e.coverage[i + 1]).toBe(0);
  const alpha =
    'airbrushFlow' in options
      ? Math.fround(buildupAlpha(0, 0.5, 0.5, 1))
      : 'ribbon' in options
        ? Math.fround(64 / 255)
        : 0.5;
  expect(e.coverage[i]).toBe(alpha);
  if ('waterColor' in options) {
    const tile = e.gpuTiles!(pixels(), color)![0];
    expect(tile.inputs[((5 - tile.y) * tile.width + 5 - tile.x) * 4]).toBe(alpha);
    expect(tile.contributions[7]).toBe(alpha);
  }
  const preview = readPreview();
  expect(preview[(i + 1) * 4 + 3]).toBe(0);
  get().endStroke();
  expect(pixels()).toEqual(preview);
});
it('erases through paper and preserves destination RGB', () => {
  setup({ ...fixed, size: 2, paperTexture, shape: 'pixel' }, new Uint8ClampedArray(24 * 16 * 4).fill(255));
  get().setTool('eraser');
  get().beginStroke(point(6, 6));
  const preview = readPreview();
  expect([...preview.slice(500, 508)]).toEqual([255, 255, 255, 128, 255, 255, 255, 255]);
  get().endStroke();
  expect(pixels()).toEqual(preview);
});
it('mirrors a chiral tip and reuses the same selected instance per logical index during taper replay', () => {
  const spy = vi.spyOn(stamps, 'stampScatteredTip');
  try {
    setup({ ...fixed, multiTip, size: 2, spacing: 2, taper: { inLength: 0, outLength: 7 } });
    get().setSymmetry({ mode: 'horizontal', centerX: 12, centerY: 8 });
    get().beginStroke(point(4, 6));
    const e = getActiveStrokeForPreview()!.engine;
    expect([3, 4, 19, 20].map((x) => e.coverage[5 * 24 + x])).toEqual([1, 0, 0, 1]);
    get().extendStroke(point(20, 6));
    const count = spy.mock.calls.length;
    get().endStroke();
    expect(spy.mock.calls.length).toBeGreaterThan(count);
    for (const [, , , selected, opts] of spy.mock.calls)
      expect(selected).toBe(multiTip.tips[(opts.step! - 1) % 2]);
  } finally {
    spy.mockRestore();
  }
});
it('restarts corrected tip selection without applying dual twice', () => {
  const run = (path: typeof samples, postCorrection: number) => {
    setup({ ...fixed, multiTip, dualBrush, postCorrection, paperTexture });
    get().beginStroke(path[0]);
    get().extendStroke(path.slice(1));
    get().endStroke();
    return pixels().slice();
  };
  expect(run(samples, 100)).toEqual(run(correctStrokeSamples(samples, 100)!, 0));
});
it.each([
  { path: 'curved', tiled: true },
  { path: 'curved', tiled: false },
  { path: 'straight', tiled: true },
  { path: 'straight', tiled: false },
])('preserves coverage edits on the $path stabilizer tail (tiled=$tiled)', ({ path, tiled }) => {
  const straight = path === 'straight';
  const points = straight
    ? [point(3, 3), point(14, 3), point(35, 3), point(55, 3)]
    : [point(3, 3), point(14, 55), point(35, 10), point(55, 50)];
  const tailPixel = (straight ? 2 : 29) * 64 + 42;
  const startPixel = 3 * 64 + 3;
  const run = (access: 'none' | 'read' | 'write') => {
    const engine = new StoreStrokeEngine(
      64,
      64,
      {
        ...DEFAULT_BRUSH,
        size: 3,
        spacing: 0.2,
        stabilizer: 10,
        postCorrection: 100,
        paperTexture: tiled
          ? { width: 1, height: 1, data: new Float32Array([1]), mode: 'multiply' }
          : undefined,
      },
      false,
      { mode: 'none', centerX: 32, centerY: 32 },
      {},
    );
    for (const sample of points) engine.addSample(sample);
    if (access === 'write') {
      const coverage = engine.coverage;
      expect(coverage[startPixel]).toBeGreaterThan(0);
      coverage[startPixel] = 0;
      coverage[tailPixel] = 0.25;
    }
    if (access === 'read') void engine.coverage;
    engine.finishStroke();
    const bytes = new Uint8ClampedArray(64 * 64 * 4);
    engine.commit(bytes, color);
    return bytes;
  };
  const untouched = run('none');
  const read = run('read');
  expect(untouched[tailPixel * 4 + 3]).toBe(255);
  expect(read[tailPixel * 4 + 3]).toBe(255);
  expect(read).toEqual(untouched);

  const edited = run('write');
  expect(untouched[startPixel * 4 + 3]).toBeGreaterThan(0);
  expect(edited[startPixel * 4 + 3]).toBe(0);
  expect(edited[tailPixel * 4 + 3]).toBe(64);
  if (straight) {
    expect(edited[(tailPixel + 1) * 4 + 3]).toBe(255);
    expect(edited[(tailPixel + 10) * 4 + 3]).toBe(255);
  }
});
it.each([
  { count: MAX_POST_CORRECTION_SAMPLES, tiled: false },
  { count: MAX_POST_CORRECTION_SAMPLES + 1, tiled: false },
  { count: MAX_POST_CORRECTION_SAMPLES + 1, tiled: true },
])('preserves coverage on the stabilizer tail after $count samples (tiled=$tiled)', ({ count, tiled }) => {
  const engine = new StoreStrokeEngine(
    64,
    64,
    {
      ...DEFAULT_BRUSH,
      size: 3,
      spacing: 0.2,
      stabilizer: 10,
      postCorrection: 100,
      paperTexture: tiled
        ? { width: 1, height: 1, data: new Float32Array([1]), mode: 'multiply' }
        : undefined,
    },
    false,
    { mode: 'none', centerX: 32, centerY: 32 },
    {},
  );
  // Long gaps emit one sample each. The coalesced endpoint only appears at finish.
  for (let i = 0; i < count; i++) {
    engine.addSample({ ...point(3, 3), t: i * 1000 });
  }
  engine.addSample({ ...point(55, 3), t: (count - 1) * 1000 });
  const tailPixel = 2 * 64 + 42;
  const coverage = engine.coverage;
  expect(coverage[tailPixel]).toBe(0);
  coverage[tailPixel] = 0.25;
  engine.finishStroke();
  expect(coverage[tailPixel]).toBe(0.25);
  expect(coverage[tailPixel + 1]).toBe(1);
  const bytes = new Uint8ClampedArray(64 * 64 * 4);
  engine.commit(bytes, color);
  expect(bytes[tailPixel * 4 + 3]).toBe(64);
  expect(bytes[(tailPixel + 1) * 4 + 3]).toBe(255);
});
function shortExitTaperStroke(size: number, paperTexture?: BrushSettings['paperTexture']) {
  const engine = new StoreStrokeEngine(
    size,
    size,
    { ...DEFAULT_BRUSH, size: 3, spacing: 0.2, taper: { inLength: 0, outLength: 10 }, paperTexture },
    false,
    { mode: 'none', centerX: size / 2, centerY: size / 2 },
    {},
  );
  engine.addSample(point(3, 3));
  engine.addSample(point(15, 3));
  return engine;
}

it('retains all six visible pixels when exit taper would erase the externally edited stroke', () => {
  const size = 64;
  const engine = shortExitTaperStroke(size);
  const coverage = engine.coverage;
  for (let y = 0; y < size; y++) coverage.fill(0, y * size, y * size + 13);

  const before = coverage.slice();
  expect(before.filter((value) => value * 255 > 0.5)).toHaveLength(6);
  engine.finishStroke();
  expect(engine.coverage).toBe(coverage);
  expect(coverage.filter((value) => value * 255 > 0.5)).toHaveLength(6);
  expect(coverage).toEqual(before);
});

it('retains all six edited 4K paper stroke pixels without scanning exposed coverage', () => {
  const size = 4096;
  const rows = 16;
  const whitePaper = { width: 1, height: 1, data: new Float32Array([1]), mode: 'multiply' as const };
  const engine = shortExitTaperStroke(size, whitePaper);
  const coverage = engine.coverage;
  for (let y = 0; y < rows; y++) coverage.fill(0, y * size, y * size + 13);

  const touchedRows = coverage.subarray(0, rows * size);
  const before = touchedRows.slice();
  expect(before.filter((value) => value * 255 > 0.5)).toHaveLength(6);

  const some = vi.spyOn(Float32Array.prototype, 'some');
  try {
    engine.finishStroke();
    expect(some).toHaveBeenCalledTimes(0);
  } finally {
    some.mockRestore();
  }

  expect(engine.coverage).toBe(coverage);
  expect(Buffer.from(touchedRows.buffer, touchedRows.byteOffset, touchedRows.byteLength).equals(Buffer.from(before.buffer))).toBe(true);
});

it('keeps exposed 4K paper coverage tile-local and matches the unexposed exit taper exactly', () => {
  const size = 4096;
  const whitePaper = { width: 1, height: 1, data: new Float32Array([1]), mode: 'multiply' as const };
  const engine = shortExitTaperStroke(size, whitePaper);
  const coverage = engine.coverage;
  const tail = 3 * size + 14;
  expect(coverage[tail]).toBeGreaterThan(0);

  const set = TiledCoverageBuffer.prototype.set;
  const writes = vi.spyOn(TiledCoverageBuffer.prototype, 'set').mockImplementation(function (
    this: TiledCoverageBuffer, ...args: Parameters<typeof set>
  ) {
    // Fail before a full-canvas regression can record millions of spy calls.
    if (writes.mock.calls.length >= 1000) throw new Error('Exit taper exceeded 999 coverage writes');
    set.apply(this, args);
  });
  try {
    engine.finishStroke();
    expect(writes.mock.calls.length).toBeLessThan(1000);
  } finally {
    writes.mockRestore();
  }

  const reference = shortExitTaperStroke(size, whitePaper);
  reference.finishStroke();
  expect(engine.coverage).toBe(coverage);
  expect(coverage[tail]).toBe(0);
  expect(Buffer.from(coverage.buffer).equals(Buffer.from(reference.coverage.buffer))).toBe(true);
});

function large(mode: 'none' | 'horizontal' = 'none') {
  return new StoreStrokeEngine(
    4096,
    4096,
    { ...DEFAULT_BRUSH, ...fixed, ribbon, size: 2, taper: { inLength: 0, outLength: 8 } },
    false,
    { mode, centerX: 2048, centerY: 2048 },
    {},
  );
}
function blocks(e: StoreStrokeEngine) {
  let count = 0,
    bytes = 0;
  e.preview.forEachCoverageBlock!((data) => {
    count++;
    bytes += data.length * 4;
  });
  return { count, bytes };
}
it('bounds diagonal tile allocations, visits only one new strip and tapers only suffix tiles', () => {
  const e = large();
  const segment = vi.spyOn(pigment, 'visitRibbonSegment');
  const writes = vi.spyOn(TiledCoverageBuffer.prototype, 'set');
  const materialize = vi.spyOn(TiledCoverageBuffer.prototype, 'materialize');
  try {
    e.addSample(point(2, 2));
    expect(blocks(e).count).toBe(1);
    e.addSample(point(4000, 4000));
    expect(blocks(e).count).toBeLessThan(192);
    expect(blocks(e).bytes).toBeLessThan(4 * 1024 * 1024);
    const prefix = e.preview.coverage[100 * 4096 + 100];
    expect(prefix).toBeGreaterThan(0);
    segment.mockClear();
    writes.mockClear();
    e.addSample(point(4020, 4020));
    expect(segment).toHaveBeenCalledTimes(1);
    expect(writes.mock.calls.length).toBeLessThan(400);
    expect(e.preview.coverage[100 * 4096 + 100]).toBe(prefix);
    writes.mockClear();
    e.finishStroke();
    expect(writes.mock.calls.length).toBeGreaterThan(0);
    expect(writes.mock.calls.every(([i]) => i >= 4013 * 4096)).toBe(true);
    expect(materialize).not.toHaveBeenCalled();
    const mirrored = large('horizontal');
    mirrored.addSample(point(5, 8));
    mirrored.addSample(point(24, 8));
    expect(blocks(mirrored).count).toBe(2);
  } finally {
    segment.mockRestore();
    writes.mockRestore();
    materialize.mockRestore();
  }
});
it('preserves explicit tap, suffix and distant writes on the same backing array', () => {
  const e = new StoreStrokeEngine(
    24,
    16,
    { ...DEFAULT_BRUSH, ...fixed, size: 4, ribbon, taper: { inLength: 0, outLength: 4 } },
    false,
    { mode: 'none', centerX: 12, centerY: 8 },
    {},
  );
  e.addSample(point(5, 6));
  const values = e.coverage;
  values[5 * 24 + 4] = 0.25;
  values[0] = 0.75;
  e.addSample(point(15, 6));
  values[5 * 24 + 14] = 0.5;
  e.finishStroke();
  expect(e.coverage).toBe(values);
  expect([values[5 * 24 + 4], values[0], values[5 * 24 + 14]]).toEqual([0.25, 0.75, 0.5]);
  const bytes = new Uint8ClampedArray(values.length * 4);
  e.commit(bytes, color);
  expect([...bytes.slice(0, 4)]).toEqual([34, 168, 61, 191]);
});

it('restores previous presenter regions after tap removal, cancellation and disjoint publication', () => {
  setup({ ...fixed, ribbon, size: 4 });
  const view = new WatercolorPreview();
  const frame = pixels().slice();
  const presenter = {
    updateActivePreview(data: Uint8ClampedArray, r: { x: number; y: number; width: number; height: number }) {
      for (let row = 0; row < r.height; row++) {
        const start = ((r.y + row) * 24 + r.x) * 4;
        const src = data.length === frame.length ? start : row * r.width * 4;
        frame.set(data.subarray(src, src + r.width * 4), start);
      }
      return true;
    },
  } as Parameters<WatercolorPreview['present']>[1];
  const show = () => view.present(getActiveStrokeForPreview()!, presenter, get().doc);
  get().beginStroke(point(5, 6));
  show();
  expect(frame[(5 * 24 + 4) * 4 + 3]).toBe(128);
  get().extendStroke(point(16, 6));
  show();
  expect(frame).toEqual(readPreview());
  expect(frame[(5 * 24 + 4) * 4 + 3]).toBe(0);
  view.committed([{ x: 19, y: 11, width: 2, height: 2 }]);
  view.restore(presenter, get().doc);
  expect(frame).toEqual(pixels());
  show();
  get().beginStroke(point(20, 12));
  show();
  expect(frame).toEqual(readPreview());
  get().endStroke();
});
it('uses the original layer for linear and subtractive multi-tip pickup with paper', () => {
  const ground = Uint8ClampedArray.from({ length: 24 * 16 * 4 }, (_, i) => [220, 65, 12, 255][i % 4]);
  for (const waterColorMixMode of ['linear', 'subtractive'] as const) {
    const b = {
      ...fixed,
      waterColor: true,
      waterColorMixMode,
      waterColorStretch: 0,
      size: 2,
      paperTexture,
      multiTip,
    };
    setup(b, ground.slice());
    get().beginStroke(point(6, 6));
    const e = getActiveStrokeForPreview()!.engine;
    const i = 5 * 24 + 5;
    expect(e.coverage[i]).toBe(0.5);
    expect(pixels()).toEqual(ground);
    if (waterColorMixMode === 'subtractive') {
      const tile = e.gpuTiles!(ground, color)![0];
      expect([...tile.contributions.slice(4, 8)]).toEqual([220, 65, 12, 0.5]);
    } else {
      const preview = readPreview();
      expect(preview[i * 4]).toBe(174);
    }
    const preview = readPreview();
    get().endStroke();
    expect(pixels()).toEqual(preview);
  }
});
