// @vitest-environment node
import { expect, it, vi } from 'vitest';
import * as symmetryModule from '../../src/engine/symmetry';
import { BUILTIN_SUB_TOOLS, resolveSubToolBrushSettings } from '../../src/engine/sub-tools';
import { preparePaperTexture } from '../../src/engine/paper-texture';
import { normalizePaperTexture } from '../../src/engine/normalize-brush-textures';
import { prepareTips, selectTipIndex, type Multi } from '../../src/engine/multi-tip';
import { applyDualBrush } from '../../src/engine/dual-brush';
import { stampStroke } from '../../src/engine/stroke-stamp';
import { StoreStrokeEngine } from '../../src/engine/store-stroke-engine';
import { DEFAULT_BRUSH } from '../../src/types';

const paper = { width: 2, height: 1, data: new Float32Array([0.25, 0.75]), mode: 'multiply' as const };
const sample = (opts = {}) => preparePaperTexture(normalizePaperTexture({ ...paper, ...opts }));
it('samples document centers with signed wrap, scale and inversion', () => {
  const xs = [-1, 0, 1, 2, 63, 64, 65];
  expect(xs.map((x) => sample()!(x, -4, 0.5))).toEqual([0.375, 0.125, 0.375, 0.125, 0.375, 0.125, 0.375]);
  expect([0, 1, 2, 3].map((x) => sample({ scale: 2, invert: true })!(x, 0, 0.5))).toEqual([
    0.375, 0.375, 0.125, 0.125,
  ]);
  expect([0, 1].map((x) => sample({ mode: 'height-compare' })!(x, 0, 0.5))).toEqual([0, 0.25]);
  expect(sample({ strength: 0 })).toBeUndefined();
  expect(sample()!(0, 0, Infinity)).toBe(0);
});
const tip = { width: 1, height: 1, data: new Float32Array([1]) };
const chiral = { width: 2, height: 2, data: new Float32Array([1, 0, 1, 1]) };
const multi: Multi = {
  tips: [tip, chiral, { ...tip, data: new Float32Array([0.35]) }],
  seed: 1,
  mode: 'cycle',
};
it('selects from logical index and raw pressure independently of angle', () => {
  const sequence = (mode: Multi['mode'], seed = 1) =>
    Array.from({ length: 10 }, (_, i) => selectTipIndex({ ...multi, mode, seed }, i, 1));
  expect(sequence('cycle').slice(0, 5)).toEqual([0, 1, 2, 0, 1]);
  expect(sequence('random')).toEqual([2, 0, 2, 1, 1, 0, 2, 0, 2, 0]);
  expect(sequence('random', 97)).toEqual([0, 0, 0, 2, 0, 2, 2, 0, 2, 2]);
  expect(
    [-0.2, 0, 1 / 3, 2 / 3, 1, 2, NaN].map((p) => selectTipIndex({ ...multi, mode: 'pressure' }, 0, p)),
  ).toEqual([0, 0, 1, 2, 2, 2, 0]);
});
const pt = (x: number, y = 4, pressure = 1) => ({ x, y, pressure, t: 0 });

it.each([
  {
    feature: 'ex-multi-tip-cycle',
    brush: resolveSubToolBrushSettings(BUILTIN_SUB_TOOLS.find((p) => p.id === 'ex-multi-tip-cycle')!.settings),
    // The first tip's transparent top-right texel has weight (7/12) * (5/12).
    alpha: Math.fround(1 - (7 / 12) * (5 / 12)),
  },
  { feature: 'paper texture', brush: { shape: 'pixel' as const, size: 8, paperTexture: paper }, alpha: 0.25 },
])('skips both mirror helpers for a 4K $feature tap without symmetry', ({ brush, alpha }) => {
  const meta = vi.spyOn(symmetryModule, 'mirrorPointsWithMeta');
  const points = vi.spyOn(symmetryModule, 'mirrorPoints');
  try {
    const engine = new StoreStrokeEngine(
      4096, 4096, { ...DEFAULT_BRUSH, ...brush }, false,
      { mode: 'none', centerX: 2048, centerY: 2048 }, {},
    );
    engine.addSample(pt(32, 32));
    expect(engine.preview.coverage[32 * 4096 + 32]).toBe(alpha);
    expect(meta).toHaveBeenCalledTimes(0);
    expect(points).toHaveBeenCalledTimes(0);
  } finally {
    meta.mockRestore();
    points.mockRestore();
  }
});

it.each([
  { feature: 'paper texture', brush: { paperTexture: paper }, alpha: 0.25 },
  // The pixel center is half a canvas pixel from the tip center on each axis.
  { feature: 'multi-tip', brush: { multiTip: multi }, alpha: (1 - 0.5 / 8) ** 2 },
])('keeps 4K preview coverage tiled for a mirrored $feature tap', ({ brush, alpha }) => {
  const width = 4096;
  const height = 3072;
  const engine = new StoreStrokeEngine(
    width, height,
    { ...DEFAULT_BRUSH, shape: 'pixel', size: 8, ...brush },
    false,
    { mode: 'both', centerX: width / 2, centerY: height / 2 },
    {},
  );
  engine.addSample(pt(12, 12));

  const buf = engine['buf'];
  const tileBytes = 4 * 64 * 64 * Float32Array.BYTES_PER_ELEMENT;
  expect(buf.retainedBytes(0)).toBe(tileBytes);

  const coverage = engine.preview.coverage;
  expect(ArrayBuffer.isView(coverage)).toBe(false);
  expect(coverage[12 * width + 12]).toBe(alpha);
  expect(buf.isDense()).toBe(false);
  expect(buf.retainedBytes(0)).toBe(tileBytes);
});

it.each([NaN, Infinity])('renders radial multi-tip slices %s identically to six slices', (slices) => {
  const render = (sliceCount: number) => {
    const engine = new StoreStrokeEngine(
      32, 32, { ...DEFAULT_BRUSH, shape: 'pixel', size: 8, multiTip: multi }, false,
      { mode: 'radial', centerX: 16, centerY: 16, slices: sliceCount }, {},
    );
    engine.addSample(pt(5, 5));
    expect(engine.getBounds()).not.toBeNull();

    const bytes = new Uint8ClampedArray(32 * 32 * 4);
    engine.commit(bytes, { r: 0, g: 0, b: 0, a: 255 });
    return bytes;
  };

  const expected = render(6);
  expect(expected.some((byte) => byte !== 0)).toBe(true);
  expect(render(slices)).toEqual(expected);
});

it.each([
  { mode: 'horizontal', slices: NaN },
  { mode: 'horizontal', slices: Infinity },
  { mode: 'none', slices: Infinity },
] as const)('keeps $mode multi-tip symmetry after mutation to radial with $slices slices', ({ mode, slices }) => {
  const mirrorPointsWithMeta = symmetryModule.mirrorPointsWithMeta;
  const mirror = vi.spyOn(symmetryModule, 'mirrorPointsWithMeta').mockImplementation((x, y, config) => {
    // Fail immediately if a regression would send Infinity into the radial loop.
    if (config.mode === 'radial' && config.slices === Infinity) throw new Error('Unbounded radial slice count');
    return mirrorPointsWithMeta(x, y, config);
  });
  const render = (mutate: boolean) => {
    const symmetry: symmetryModule.SymmetryConfig = { mode, centerX: 16, centerY: 16 };
    const engine = new StoreStrokeEngine(
      32, 32, { ...DEFAULT_BRUSH, shape: 'pixel', size: 8, multiTip: multi, postCorrection: 100 },
      false, symmetry, {},
    );
    if (mutate) {
      symmetry.mode = 'radial';
      symmetry.slices = slices;
    }
    engine.addSample(pt(5, 5));
    if (mode === 'none') {
      // Force a corrected replay, which constructs another engine with the captured symmetry.
      engine.addSample(pt(12, 5));
      engine.addSample(pt(12, 12));
      engine.finishStroke();
    }
    const bytes = new Uint8ClampedArray(32 * 32 * 4);
    engine.commit(bytes, { r: 0, g: 0, b: 0, a: 255 });
    return bytes;
  };

  try {
    const expected = render(false);
    expect(expected.some((byte) => byte !== 0)).toBe(true);
    expect(render(true)).toEqual(expected);
  } finally {
    mirror.mockRestore();
  }
});

const params = {
  size: 3,
  spacing: 0.6,
  multiTip: multi,
  angleJitter: 1,
  pressureSize: { points: [0.5, 0.75, 1] },
  paperTexture: paper,
};
it('continues overlapping chunks including duplicate samples, clipping and pressure changes', () => {
  const a = new Float32Array(32 * 12),
    b = a.slice();
  const path = [pt(-5), pt(4, 6, 0.3), pt(4, 6, 0.3), pt(14, 8, 0.7), pt(30, 2)];
  const whole = stampStroke(a, 32, 12, null, path, params);
  let cursor = { residual: 0, nextStepIndex: 0 };
  for (let i = 1; i < path.length; i++)
    cursor = stampStroke(b, 32, 12, null, path.slice(i - 1, i + 1), {
      ...params,
      residualStart: cursor.residual,
      stepIndexStart: cursor.nextStepIndex,
    });
  expect(cursor).toEqual(whole);
  expect(a.some(Boolean)).toBe(true);
  expect(a).toEqual(b);
});
it('normalizes active cursors after empty/no-tip returns and consumes invisible marks', () => {
  const bytes = new Float32Array(4);
  const options = { ...params, stepIndexStart: -1, residualStart: -3, flow: 0 };
  expect(stampStroke(bytes, 2, 2, null, [], options)).toEqual({ residual: -3, nextStepIndex: -1 });
  expect(stampStroke(bytes, 2, 2, null, [pt(1)], { ...options, multiTip: { ...multi, tips: [] } })).toEqual({
    residual: -3,
    nextStepIndex: -1,
  });
  for (const p of [pt(-40), pt(1, 1)])
    expect(stampStroke(bytes, 2, 2, null, [p], options)).toEqual({ residual: 0, nextStepIndex: 1 });
  for (const p of [pt(100001), pt(NaN)])
    expect(stampStroke(bytes, 2, 2, null, [p], options).nextStepIndex).toBe(0);
  expect(stampStroke(bytes, 3, 2, null, [pt(1)], options).nextStepIndex).toBe(0);
  expect(stampStroke(bytes, 2, 2, null, [pt(1)], { ...options, spacing: NaN }).nextStepIndex).toBe(0);
  expect(bytes.some(Boolean)).toBe(false);
});
it('uses a singleton over fallback and reflects chiral tips, falling back only for invalid lists', () => {
  for (const tips of [[chiral], [{ ...tip, width: 0 }]]) {
    const a = new Float32Array(4);
    stampStroke(a, 2, 2, tips[0] === chiral ? tip : chiral, [pt(1, 1)], {
      size: 2,
      spacing: 1,
      multiTip: { ...multi, tips },
      flipX: true,
    });
    expect([...a]).toEqual([0, 1, 1, 1]);
  }
});
const dual = {
  secondary: new Float32Array([0.5]),
  secondaryWidth: 1,
  secondaryHeight: 1,
  mode: 'multiply' as const,
  strength: 1,
};
it('prepares dual once per identity at native dimensions and compares grain after dual', () => {
  const list = { ...multi, tips: [tip, chiral, tip] };
  const prepared = prepareTips(list, dual);
  expect(prepared.tips[0]).toBe(prepared.tips[2]);
  expect(prepareTips(list, { ...dual, strength: 0 })).toBe(list);
  expect(prepareTips(list, { ...dual, secondaryWidth: 2 })).toBe(list);
  list.tips.forEach((t, i) =>
    expect(prepared.tips[i].data).toEqual(
      applyDualBrush(t.data, t.width, t.height, dual.secondary, 1, 1, 'multiply', 1),
    ),
  );
  const a = new Float32Array(2);
  stampStroke(a, 2, 1, tip, [pt(1.5, 0.5)], {
    size: 1,
    spacing: 1,
    dualBrush: dual,
    paperTexture: { ...paper, mode: 'height-compare' },
  });
  expect([...a]).toEqual([0, 0.25]);
});

it('anchors grain to the same pixels across overlapping stamps and a tile boundary', () => {
  for (const origin of [63, 65]) {
    const a = new Float32Array(128 * 8);
    const solid = { width: 6, height: 6, data: new Float32Array(36).fill(1) };
    stampStroke(a, 128, 8, solid, [pt(origin, 4)], { size: 6, spacing: 1, paperTexture: paper });
    expect([...a.slice(128 * 4 + 62, 128 * 4 + 66)]).toEqual([0.25, 0.75, 0.25, 0.75]);
  }
});

it('wraps the cycle cursor at MAX_SAFE_INTEGER identically across a split', () => {
  const blank = { ...tip, data: new Float32Array([0]) };
  const options = {
    size: 1,
    spacing: 1,
    stepIndexStart: Number.MAX_SAFE_INTEGER,
    multiTip: { ...multi, tips: [blank, blank, tip] },
  };
  const path = [pt(0.5, 0.5), pt(1.5, 0.5), pt(3.5, 0.5)];
  const a = new Float32Array(5);
  const b = a.slice();
  const whole = stampStroke(a, 5, 1, null, path, options);
  const first = stampStroke(b, 5, 1, null, path.slice(0, 2), options);
  const split = stampStroke(b, 5, 1, null, path.slice(1), {
    ...options,
    residualStart: first.residual,
    stepIndexStart: first.nextStepIndex,
  });
  expect(b).toEqual(a);
  expect([...a]).toEqual([0, 0, 0, 1, 0]);
  expect(first.nextStepIndex).toBe(1);
  expect(whole.nextStepIndex).toBe(3);
  expect(split).toEqual(whole);
});
