// @vitest-environment node
import { expect, it, vi } from 'vitest';
import * as pigmentMix from '../../src/engine/pigment-mix';
import * as symmetryModule from '../../src/engine/symmetry';
import { StoreStrokeEngine, correctStrokeSamples } from '../../src/engine/store-stroke-engine';
import { TiledCoverageBuffer } from '../../src/engine/tiled-coverage';
import { DEFAULT_BRUSH, type BrushSettings } from '../../src/types';
import type { SymmetryConfig } from '../../src/engine/symmetry';

const texture = {
  width: 2,
  height: 2,
  pixels: new Uint8ClampedArray([11, 1, 2, 255, 22, 3, 4, 255, 33, 5, 6, 255, 44, 7, 8, 255]),
};
const ribbon = { texture, repeatPx: 4 };
const p = (x: number, y = 6, pressure = 1) => ({ x, y, pressure, t: 0 });
const line = [p(3), p(15)];
const fg = { r: 53, g: 70, b: 8, a: 255 };
function draw(points = line, opts: Partial<BrushSettings> = {}, mode: SymmetryConfig['mode'] = 'none', slices = 4) {
  const e = new StoreStrokeEngine(
    32,
    32,
    { ...DEFAULT_BRUSH, ribbon, size: 4, pressureSize: false, pressureOpacity: false, ...opts },
    false,
    { mode, centerX: 16, centerY: 16, slices },
    {},
  );
  points.forEach((s) => e.addSample(s));
  return e;
}
function bytes(e: StoreStrokeEngine) {
  const target = new Uint8ClampedArray(4096);
  e.commit(target, fg);
  return target;
}
const at = (x: number, y: number) => y * 32 + x;
it('matches Phase C butt ends, rows, longitudinal repeat and split phase', () => {
  const a = bytes(draw());
  const ref = new Uint8ClampedArray(4096);
  pigmentMix.renderRibbonStroke(ref, 32, 32, line, texture, 4);
  expect(a).toEqual(ref);
  expect(bytes(draw([p(3), p(6), p(15)]))).toEqual(ref);
  for (let x = 3; x < 15; x++)
    for (let y = 4; y < 8; y++) expect(a[at(x, y) * 4]).toBe((y < 6 ? 11 : 33) + ((x - 3) % 4 >= 2 ? 11 : 0));
  expect(bytes(draw([p(-7), p(-2), p(6)]))[at(0, 5) * 4]).toBe(22);
  const bend = bytes(draw([p(3), p(10), p(10, 15)]));
  expect(bend[at(10, 5) * 4 + 3]).toBe(255);
  expect(bend[at(10, 9) * 4]).toBe(22);
});
it('claims transparent and half-alpha intersections on the first pass', () => {
  const pixels = texture.pixels.map((v, i) => (i % 4 === 3 ? 128 : v));
  const path = [p(3), p(15), p(7, 12), p(7, 1)];
  const settings = { ribbon: { ...ribbon, texture: { ...texture, pixels } } };
  expect(bytes(draw(path, settings))[at(7, 5) * 4 + 3]).toBe(128);
  pixels[3] = 0;
  expect(bytes(draw(path, settings))[at(7, 5) * 4 + 3]).toBe(0);
});
it.each(['horizontal', 'vertical', 'both', 'radial'] as const)(
  'mirrors texture coordinates for %s',
  (mode) => {
    for (const path of [line, [p(5)], [p(3), p(10), p(10, 11)]]) {
      const actual = bytes(draw(path, {}, mode));
      const ref = bytes(draw(path));
      for (let x = 1; x < 15; x++)
        for (let y = 4; y < 12; y++) {
          const points =
            mode === 'radial'
              ? [
                  [31 - y, x],
                  [y, 31 - x],
                  [31 - x, 31 - y],
                ]
              : mode === 'both'
                ? [
                    [31 - x, y],
                    [x, 31 - y],
                    [31 - x, 31 - y],
                  ]
                : mode === 'horizontal'
                  ? [[31 - x, y]]
                  : [[x, 31 - y]];
          for (const [u, v] of points) expect(actual[at(u, v) * 4]).toBe(ref[at(x, y) * 4]);
        }
    }
  },
);
it('interpolates pressure and ignores bad geometry and duplicate pressure changes', () => {
  const path = [p(3, 6, 0.25), p(15, 6, 1)];
  const settings = { pressureSize: true, pressureOpacity: true };
  const e = draw(path, settings);
  expect(e.preview.coverage[at(3, 5)]).toBe(Math.fround(0.25 + (0.75 * 0.5) / 12));
  expect(e.preview.coverage[at(3, 4)]).toBe(0);
  expect(e.preview.coverage[at(14, 4)]).toBeGreaterThan(0.95);
  expect(
    bytes(draw([path[0], p(3), p(3.00001), p(Infinity), p(100001), p(4, 6, NaN), path[1]], settings)),
  ).toEqual(bytes(e));
  const target = new Uint8ClampedArray(4096);
  expect(e.commit(target, fg, new Uint8ClampedArray(1))).toBe(false);
  expect(e.preview.previewPatch!(target.subarray(1), fg).data).toHaveLength(0);
  expect(target.some(Boolean)).toBe(false);
});
it('keeps a tap on release and removes its backward half on extension', () => {
  const tap = draw([p(3)]);
  tap.finishStroke();
  expect(bytes(tap)[at(2, 5) * 4 + 3]).toBe(255);
  const e = draw([p(3)]);
  const view = e.preview;
  expect(view.coverage[at(2, 5)]).toBe(1);
  e.addSample(p(15));
  expect(view.coverage[at(2, 5)]).toBe(0);
  expect(view.getBounds()).toEqual({ x: 3, y: 4, w: 12, h: 4 });
});
it('clears an opaque symmetry replacement of a transparent tap claim on extension', () => {
  const pixels = new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 255]);
  const e = draw([p(16, 16), p(22, 16)], {
    size: 4,
    ribbon: { texture: { width: 1, height: 2, pixels } },
  }, 'vertical');
  expect(bytes(e)[at(15, 15) * 4 + 3]).toBe(0);
});
it('applies entry immediately, exit once at release, with minimum visible ink fallback', () => {
  const e = draw(line, { taper: { inLength: 4, outLength: 4 } });
  expect(e.preview.coverage[at(3, 5)]).toBe(0.125);
  expect(e.preview.coverage[at(14, 5)]).toBe(1);
  e.finishStroke();
  e.finishStroke();
  expect(e.preview.coverage[at(14, 5)]).toBe(0.125);
  const tiny = draw(line, { taper: { inLength: 0, outLength: 100000 } });
  tiny.finishStroke();
  expect(bytes(tiny)).toEqual(bytes(draw()));
});
it('matches the unexposed 4K ribbon exit taper without scanning exposed coverage blocks', () => {
  const width = 4096;
  const whiteRibbon = { texture: { width: 1, height: 1, pixels: new Uint8ClampedArray([255, 255, 255, 255]) } };
  const drawShortRibbon = () => {
    const engine = new StoreStrokeEngine(
      width,
      width,
      { ...DEFAULT_BRUSH, ribbon: whiteRibbon, size: 3, taper: { inLength: 0, outLength: 10 } },
      false,
      { mode: 'none', centerX: width / 2, centerY: width / 2 },
      {},
    );
    engine.addSample(p(3, 3));
    engine.addSample(p(15, 3));
    return engine;
  };
  const engine = drawShortRibbon();
  const coverage = engine.coverage;
  const tail = 3 * width + 14;
  expect(coverage[tail]).toBe(1);

  const visitBlocks = vi.spyOn(TiledCoverageBuffer.prototype, 'forEachCoverageBlock');
  try {
    engine.finishStroke();
    expect(visitBlocks).toHaveBeenCalledTimes(0);
  } finally {
    visitBlocks.mockRestore();
  }

  const reference = drawShortRibbon();
  reference.finishStroke();
  expect(engine.coverage).toBe(coverage);
  expect(coverage[tail]).toBe(Math.fround(0.05));
  expect(Buffer.from(coverage.buffer).equals(Buffer.from(reference.coverage.buffer))).toBe(true);
});
it.each([
  { outLength: 0, alpha: 255, opacity: 1, visible: true },
  { outLength: 4, alpha: 255, opacity: 1, visible: true },
  { outLength: 0, alpha: 0, opacity: 1, visible: false },
  { outLength: 0, alpha: 255, opacity: 0, visible: false },
])('preserves short ribbon ink with entry taper, exit $outLength, alpha $alpha and opacity $opacity', ({
  outLength, alpha, opacity, visible,
}) => {
  const pixels = new Uint8ClampedArray([11, 22, 33, alpha]);
  const e = draw([p(3.5, 3.5), p(4, 3.5)], {
    size: 1,
    opacity,
    ribbon: { texture: { width: 1, height: 1, pixels } },
    taper: { inLength: 4, outLength },
  });
  e.finishStroke();
  const target = new Uint8ClampedArray(32 * 32 * 4);
  expect(e.commit(target, fg)).toBe(visible);
  const expected = new Uint8ClampedArray(target.length);
  if (visible) expected.set(pixels, at(3, 3) * 4);
  expect(target).toEqual(expected);
});
it('preserves all untapered ribbon pixels when combined taper is sub-byte', () => {
  const e = draw([p(3.5, 3.5), p(5.5, 3.5)], {
    size: 1,
    taper: { inLength: 2000, outLength: 4 },
  });
  e.finishStroke();
  const target = bytes(e);
  expect(target[at(3, 3) * 4 + 3]).toBe(255);
  expect(target[at(4, 3) * 4 + 3]).toBe(255);
  expect(target[at(5, 3) * 4 + 3]).toBe(255);
});
it('promotes earlier ribbon pixels and retains the promoted ink when exit taper is sub-byte', () => {
  const e = draw([p(3.5, 3.5), p(4.5, 3.5)], { size: 1, taper: { inLength: 1000, outLength: 4 } });
  const { coverage } = e.preview;
  expect(coverage[at(3, 3)]).toBe(1);
  expect(coverage[at(4, 3)]).toBe(1);

  e.addSample(p(5.5, 3.5));

  expect(coverage[at(3, 3)]).toBe(0);
  expect(coverage[at(4, 3)]).toBe(Math.fround(0.001));
  expect(coverage[at(5, 3)]).toBe(Math.fround(0.002));
  e.finishStroke();
  expect(coverage[at(4, 3)]).toBe(Math.fround(0.001));
  expect(coverage[at(5, 3)]).toBe(Math.fround(0.002));
  expect(bytes(e)[at(5, 3) * 4 + 3]).toBe(1);
});
it('preserves both horizontal copies of a short entry-tapered ribbon', () => {
  const e = draw([p(3.5, 3.5), p(4, 3.5)], { size: 1, taper: { inLength: 4, outLength: 0 } }, 'horizontal');
  e.finishStroke();
  const target = bytes(e);
  expect(target[at(3, 3) * 4 + 3]).toBe(255);
  expect(target[at(28, 3) * 4 + 3]).toBe(255);
});
it('keeps entry-tapered ribbon ink when post-correction misses the pixel', () => {
  const path = [p(3.25, 2, 0.05), p(3.5, 3.5, 0.05), p(3.75, 2, 0.05)];
  const e = draw(path, { size: 1, pressureSize: true, postCorrection: 100, taper: { inLength: 2000, outLength: 0 } });
  e.finishStroke();
  const target = new Uint8ClampedArray(32 * 32 * 4);
  expect(e.commit(target, fg)).toBe(true);
  expect(target[at(3, 3) * 4 + 3]).toBe(255);
});
it('preserves other entry-tapered ribbon pixels after the furthest pixel is erased', () => {
  const e = draw([p(3.5, 3.5), p(5.5, 3.5)], { size: 1, taper: { inLength: 2000, outLength: 0 } });
  const coverage = e.coverage;
  coverage[101] = 0;
  e.finishStroke();
  const target = new Uint8ClampedArray(32 * 32 * 4);
  expect(e.commit(target, fg)).toBe(true);
  expect(coverage[101]).toBe(0);
  expect(target[101 * 4 + 3]).toBe(0);
  expect(target[at(3, 3) * 4 + 3]).toBe(255);
  expect(target[at(4, 3) * 4 + 3]).toBe(255);
});
it('preserves the last visible ribbon pixel after a writable coverage edit', () => {
  const e = draw([p(3.5, 3.5), p(4.5, 3.5)], { size: 1, taper: { inLength: 0, outLength: 2 } });
  const coverage = e.coverage;
  const start = at(3, 3);
  const end = at(4, 3);
  expect(coverage[start]).toBe(1);
  expect(coverage[end]).toBe(1);
  coverage[start] = 0;
  e.finishStroke();
  expect(coverage[start]).toBe(0);
  expect(coverage[end]).toBe(1);
  expect(bytes(e)[end * 4 + 3]).toBe(255);
});
it('rebuilds corrected geometry only on release, retaining writable coverage', () => {
  const path = [p(2), p(23), p(23, 25)];
  const e = draw(path, { postCorrection: 100 });
  expect(bytes(e)).toEqual(bytes(draw(path)));
  const exposed = e.coverage;
  exposed[0] = 0.5;
  e.finishStroke();
  const corrected = draw(correctStrokeSamples(path, 100)!);
  corrected.coverage[0] = 0.5;
  expect(e.coverage).toBe(exposed);
  expect(bytes(e)).toEqual(bytes(corrected));
  expect(bytes(e)).not.toEqual(bytes(draw(path)));
});

it('preserves the last visible ribbon pixel when corrected coverage is merged with external erasures', () => {
  const e = draw([p(3.5, 3.5), p(11.5, 3.75), p(20.5, 3.5)], {
    size: 1,
    postCorrection: 100,
    taper: { inLength: 0, outLength: 2 },
  });
  const coverage = e.coverage;
  coverage.fill(0, 99, 116);
  expect(coverage[116]).toBe(1);

  e.finishStroke();

  const target = new Uint8ClampedArray(32 * 32 * 4);
  expect(e.commit(target, fg)).toBe(true);
  expect(coverage.subarray(99, 116).some(Boolean)).toBe(false);
  expect(target[116 * 4 + 3]).toBe(255);
});

it.each(['none', 'horizontal'] as const)('keeps the first transparent claim on a fold-back with %s symmetry', (mode) => {
  const pixels = new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 255]);
  const path = [p(3, 6), p(8.5, 6), p(3, 6)];
  const opts = { size: 4, ribbon: { texture: { width: 1, height: 2, pixels } } };
  expect(bytes(draw(path, opts, mode))[at(8, 5) * 4 + 3]).toBe(0);
});

it('keeps both mirrored pixels transparent when a losing copy folds back', () => {
  const pixels = new Uint8ClampedArray(4 * 4);
  pixels[2 * 4 + 3] = 255;
  const path = [p(15, 3), p(15, 8.5), p(15, 3)];
  const opts = { size: 4, ribbon: { texture: { width: 1, height: 4, pixels } } };
  const target = bytes(draw(path, opts, 'horizontal'));

  expect([15, 16].map((x) => target[at(x, 8) * 4 + 3])).toEqual([0, 0]);
});

it('skips mirroring for a ribbon that folds back without symmetry', () => {
  const mirror = vi.spyOn(symmetryModule, 'mirrorPointsWithMeta');
  try {
    draw([p(15, 3), p(15, 8.5), p(15, 3)], {}, 'none');
    expect(mirror).toHaveBeenCalledTimes(0);
  } finally {
    mirror.mockRestore();
  }
});

it('does not accumulate mirrored ink on an axis and fills reversing joins', () => {
  const pixels = texture.pixels.map((v, i) => (i % 4 === 3 ? 128 : v));
  const opts = { ribbon: { ...ribbon, texture: { ...texture, pixels } } };
  const e = draw([p(2, 16), p(20, 16), p(2, 16)], opts, 'vertical');
  const a = bytes(e);
  expect(a[at(12, 15) * 4 + 3]).toBe(128);
  expect(a[at(20, 15) * 4 + 3]).toBe(128);
});
it('bypasses disabled grain and sanitizes ribbon-only size, flow and opacity', () => {
  const e = draw(line, {
    flow: NaN,
    opacity: Infinity,
    paperTexture: { width: 1, height: 1, data: new Float32Array(1), mode: 'multiply', strength: 0 },
  });
  expect(bytes(e)).toEqual(bytes(draw()));
  expect(bytes(draw(line, { size: Infinity }))).toEqual(bytes(draw(line, { size: 1 })));
  expect(draw(line, { ribbon: null }).preview.previewPatch).toBeUndefined();
});

it('preserves an externally erased tap pixel when the strip replaces the tap', () => {
  const e = draw([p(3, 6)]);
  const coverage = e.coverage;
  expect(coverage[195]).toBe(1);
  coverage[195] = 0;
  e.addSample(p(15, 6));
  expect(coverage[195]).toBe(0);
  expect(coverage[196]).toBe(1);
  expect(bytes(e)[195 * 4 + 3]).toBe(0);
});

it('includes boundary pixel centers on all four radial ribbon replicas', () => {
  const { coverage } = draw([p(3.5, 3.5), p(10.5, 3.5)], { size: 2 }, 'radial');
  for (let x = 3; x <= 10; x++)
    for (let y = 2; y <= 4; y++) {
      expect(coverage[at(x, y)]).toBe(1);
      expect(coverage[at(31 - y, x)]).toBe(1);
      expect(coverage[at(31 - x, 31 - y)]).toBe(1);
      expect(coverage[at(y, 31 - x)]).toBe(1);
    }
});

it('samples the same texel at a row boundary on a radial ribbon replica', () => {
  const pixels = new Uint8ClampedArray([11, 1, 2, 0, 22, 3, 4, 255, 33, 5, 6, 255, 44, 7, 8, 255]);
  const { coverage } = draw(
    [p(3.5, 3.5), p(10.5, 3.5)],
    { size: 2, ribbon: { ...ribbon, texture: { ...texture, pixels } } },
    'radial',
  );
  expect(coverage[at(3, 3)]).toBe(1);
  expect(coverage[at(3, 28)]).toBe(1);
});

it('snaps radial ribbon texel boundaries with a tall texture on a 256px canvas', () => {
  const pixels = new Uint8ClampedArray(256 * 4);
  pixels[128 * 4 + 3] = 255;
  const e = new StoreStrokeEngine(
    256,
    256,
    {
      ...DEFAULT_BRUSH,
      ribbon: { ...ribbon, texture: { width: 1, height: 256, pixels } },
      size: 2,
      pressureSize: false,
      pressureOpacity: false,
    },
    false,
    { mode: 'radial', centerX: 128, centerY: 128, slices: 4 },
    {},
  );
  e.addSample(p(3.5, 3.5));
  e.addSample(p(10.5, 3.5));

  const { coverage } = e.preview;
  expect(coverage[3 * 256 + 3]).toBe(1);
  expect(coverage[252 * 256 + 3]).toBe(1);
});

it('keeps a thin ribbon on opaque row 512 in all four radial copies on a 4K canvas', () => {
  const size = 4096;
  const pixels = new Uint8ClampedArray(1024 * 4);
  pixels[512 * 4 + 3] = 255;
  function drawThinRibbon(mode: SymmetryConfig['mode']) {
    const e = new StoreStrokeEngine(
      size,
      size,
      {
        ...DEFAULT_BRUSH,
        ribbon: { texture: { width: 1, height: 1024, pixels } },
        size: 1,
        pressureSize: true,
        pressureOpacity: false,
      },
      false,
      { mode, centerX: 2048, centerY: 2048, slices: 4 },
      {},
    );
    e.addSample(p(3.3, 3.4, 0.05));
    e.addSample(p(5.5, 4.5, 0.05));
    return e.preview.coverage;
  }

  const origin = 3 * size + 3;
  const expected = drawThinRibbon('none')[origin];
  expect(expected).toBe(1);

  const coverage = drawThinRibbon('radial');
  const quadrants = [origin, 3 * size + 4092, 4092 * size + 4092, 4092 * size + 3];
  expect(quadrants.map((index) => coverage[index])).toEqual(Array(4).fill(expected));
});

it.each([
  [Infinity, 6],
  [NaN, 6],
  [-Infinity, 6],
  [0, 2],
  [1, 2],
  [Number.MAX_VALUE, 256],
])('normalizes radial ribbon slices %s to %s', (slices, expected) => {
  const path = [p(8.5, 8.5), p(12.5, 8.5)];
  const e = draw([path[0]], {}, 'radial', slices);
  expect(e.preview.coverage[at(8, 8)]).toBe(1);
  e.addSample(path[1]);
  expect(e.preview.coverage[at(10, 8)]).toBe(1);
  expect(bytes(e)).toEqual(bytes(draw(path, {}, 'radial', expected)));
});

it('keeps pending entry ink when an externally erased pixel would promote the taper', () => {
  const e = draw([p(3.5, 3.5)], { size: 2, pressureSize: true, taper: { inLength: 4, outLength: 0 } });
  const coverage = e.coverage;
  expect(coverage[100]).toBe(1);
  coverage[100] = 0;
  e.addSample(p(4.5, 3.5, 0.5));
  e.finishStroke();

  const target = new Uint8ClampedArray(4096);
  expect(e.commit(target, fg)).toBe(true);
  expect(coverage[100]).toBe(0);
  expect(target[100 * 4 + 3]).toBe(0);
  expect(target[at(3, 3) * 4 + 3]).toBe(255);
});

it.each([
  [4, 0, [0, 64, 64, 0]],
  [4, 4, [0, 32, 32, 0]],
  [1000, 0, [255, 255, 255, 255]],
  [2000, 4, [255, 255, 255, 255]],
] as const)('uses the earliest mirrored arc across the axis with entry %s and exit %s', (inLength, outLength, alpha) => {
  const opts = { size: 1, taper: { inLength, outLength } };
  const start = p(14.5, 3.5);
  const end = p(17.5, 3.5);
  const direct = draw([start, end], opts, 'horizontal');
  const split = draw([start, p(16, 3.5), end], opts, 'horizontal');
  direct.finishStroke();
  split.finishStroke();
  const target = bytes(direct);
  expect([14, 15, 16, 17].map((x) => target[at(x, 3) * 4 + 3])).toEqual(alpha);
  expect(target).toEqual(bytes(split));
});

it('keeps the earliest texture row on both sides of a nearly vertical mirrored ribbon', () => {
  const pixels = new Uint8ClampedArray([11, 1, 2, 255, 0, 0, 0, 0]);
  const target = bytes(draw([p(16, 3.4), p(16.00001, 28.4)], {
    size: 2,
    ribbon: { texture: { width: 1, height: 2, pixels } },
  }, 'horizontal'));

  // At row 23 the earlier arc samples the transparent texel on both sides.
  expect([15, 16].map((x) => target[at(x, 23) * 4 + 3])).toEqual([0, 0]);
  for (let y = 3; y <= 28; y++) {
    expect(target[at(15, y) * 4 + 3], `row ${y}`).toBe(target[at(16, y) * 4 + 3]);
  }
});

it('keeps entry alpha symmetric when RGB breaks a mirrored ribbon tie', () => {
  const pixels = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255]);
  const opts: Partial<BrushSettings> = {
    size: 2,
    taper: { inLength: 255, outLength: 0 },
    ribbon: { colorMode: 'rgba', texture: { width: 1, height: 2, pixels } },
  };
  const render = (dx: number) => bytes(draw([p(16, 3), p(16 + dx, 4)], opts, 'horizontal'));
  const right = render(8e-10);
  const left = render(-8e-10);
  for (const output of [right, left])
    expect(output[at(15, 3) * 4 + 3]).toBe(output[at(16, 3) * 4 + 3]);
  expect(right).toEqual(left);
});
it('keeps opaque ties and half-turn symmetry across a sixfold diagonal crossing', () => {
  const pixels = new Uint8ClampedArray([11, 1, 2, 255, 0, 0, 0, 0]);
  const target = bytes(draw([p(0, 0), p(32, 32)], {
    size: 2,
    ribbon: { texture: { width: 1, height: 2, pixels } },
  }, 'radial', 6));
  const alpha = (x: number, y: number) => target[at(x, y) * 4 + 3];
  expect([alpha(16, 15), alpha(15, 16)]).toEqual([255, 255]);
  // Half-turns are the nontrivial sixfold rotations that map pixel centers to pixel centers.
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 32; x++) expect(alpha(x, y)).toBe(alpha(31 - x, 31 - y));
});

function thinRadialAlpha(slices: number, start: ReturnType<typeof p>, end: ReturnType<typeof p>) {
  const width = 4096;
  const pixels = new Uint8ClampedArray(1024 * 4);
  pixels[512 * 4 + 3] = 255;
  const e = new StoreStrokeEngine(
    width, width,
    {
      ...DEFAULT_BRUSH, size: 1, pressureSize: true, pressureOpacity: false,
      ribbon: { texture: { width: 1, height: 1024, pixels } },
    },
    false,
    { mode: 'radial', centerX: 2048, centerY: 2048, slices },
    {},
  );
  e.addSample(start);
  e.addSample(end);
  const target = new Uint8ClampedArray(width * width * 4);
  expect(e.commit(target, fg)).toBe(true);
  return (x: number, y: number) => target[(y * width + x) * 4 + 3];
}

it('keeps both non-orthogonal half-turn copies on opaque row 512 on a 4K canvas', () => {
  const alpha = thinRadialAlpha(6,
    p(324.89886563141044, 1085.4987113059642, 0.05),
    p(344.89886563141044, 1050.8576951545867, 0.05),
  );
  expect([alpha(2043, 74), alpha(2052, 4021)]).toEqual([255, 255]);
});

it('keeps all quarter turns of a non-axis slice on opaque row 512 with 12-fold symmetry', () => {
  const alpha = thinRadialAlpha(12,
    p(-658.7674865720866, 1255.7411889816372, 0.05),
    p(-624.1264704207089, 1235.7411889816372, 0.05),
  );
  expect([alpha(104, 8), alpha(4087, 104), alpha(3991, 4087), alpha(8, 3991)]).toEqual([255, 255, 255, 255]);
});

it('uses the same RGBA for all quarter turns of a centered 12-fold ribbon tap', () => {
  const pixels = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255]);
  const target = bytes(draw([p(16, 16)], {
    size: 4,
    ribbon: { colorMode: 'rgba', texture: { width: 1, height: 2, pixels } },
  }, 'radial', 12));

  for (const [x, y] of [[15, 15], [16, 15], [16, 16], [15, 16]]) {
    const start = at(x, y) * 4;
    expect(Array.from(target.subarray(start, start + 4)), `pixel (${x}, ${y})`).toEqual([255, 0, 0, 255]);
  }
});

it('passes no inverse transform for a full-width 4K ribbon without symmetry', () => {
  const e = new StoreStrokeEngine(
    4096, 4096,
    { ...DEFAULT_BRUSH, ribbon, size: 32, pressureSize: false, pressureOpacity: false },
    false,
    { mode: 'none', centerX: 2048, centerY: 2048 },
    {},
  );
  const visit = vi.spyOn(pigmentMix, 'visitRibbonSegment');
  try {
    e.addSample(p(0, 2048));
    e.addSample(p(4096, 2048));
    expect(visit).toHaveBeenCalledTimes(1);
    expect(visit.mock.calls[0][2].canonical).toBeUndefined();
  } finally {
    visit.mockRestore();
  }
});

it('replaces mirrored entry claims across a 4K ribbon without a quadratic scan', () => {
  const pixels = new Uint8ClampedArray([11, 1, 2, 255]);
  const e = new StoreStrokeEngine(
    4096, 4096,
    {
      ...DEFAULT_BRUSH, size: 32, pressureSize: false, pressureOpacity: false,
      ribbon: { texture: { width: 1, height: 1, pixels } },
      taper: { inLength: 4, outLength: 0 },
    },
    false,
    { mode: 'horizontal', centerX: 2048, centerY: 2048 },
    {},
  );
  const start = performance.now();
  e.addSample(p(0, 2048));
  e.addSample(p(4096, 2048));
  // Leave generous headroom for slower runners while detecting the multi-second scan.
  expect(performance.now() - start).toBeLessThan(1000);
  const { coverage } = e.preview;
  const row = 2048 * 4096;
  expect([0, 4, 4091, 4095].map((x) => coverage[row + x])).toEqual([0.125, 1, 1, 0.125]);
});

it('preserves untapered ink across 4096 mirrored segments without scanning pending pixels', () => {
  const width = 4096;
  const y = 2048;
  const pixels = new Uint8ClampedArray([11, 1, 2, 255]);
  const e = new StoreStrokeEngine(
    width, width,
    {
      ...DEFAULT_BRUSH, size: 32, opacity: 1 / 255, flow: 1,
      ribbon: { texture: { width: 1, height: 1, pixels } },
      taper: { inLength: 8192, outLength: 0 },
    },
    false,
    { mode: 'horizontal', centerX: 2048, centerY: 2048 },
    {},
  );
  e.addSample(p(0, y));
  e.addSample(p(1, y));

  // The first segment resets the tap. From here, pending records only need writes.
  const stroke = e['ribbon']!;
  stroke['pendingEntry'] = new Proxy(stroke['pendingEntry'], {
    get(pending, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) throw new Error('Scanned a pending entry pixel');
      return Reflect.get(pending, key, receiver);
    },
  });
  for (let x = 2; x <= width; x++) e.addSample(p(x, y));
  e.finishStroke();

  const target = new Uint8ClampedArray(width * width * 4);
  expect(e.commit(target, fg)).toBe(true);
  for (let x = 0; x < width; x++) expect(target[(y * width + x) * 4 + 3]).toBe(1);
});

it.each([4, 40])('reads disabled symmetry only at construction for size %i', (size) => {
  for (const settings of [{ ribbon }, {}, { tip: { width: 1, height: 1, data: new Float32Array([1]) } }]) {
    const symmetry = { get mode() { return 'none' as const; }, centerX: 32, centerY: 32 };
    const mode = vi.spyOn(symmetry, 'mode', 'get');
    const engine = new StoreStrokeEngine(
      64, 64, { ...DEFAULT_BRUSH, ...settings, size, taper: { inLength: 10, outLength: 10 } },
      false, symmetry, {},
    );
    expect(mode).toHaveBeenCalled();
    mode.mockClear();
    engine.addSample(p(0, 1));
    engine.addSample(p(15, 1));
    engine.finishStroke();
    expect(mode).not.toHaveBeenCalled();
  }
});

it('limits exposed 4K ribbon previews and bounded commits to the four stamped corner tiles', () => {
  const width = 4096;
  const pixels = new Uint8ClampedArray([255, 255, 255, 255]);
  const engine = new StoreStrokeEngine(
    width, width, { ...DEFAULT_BRUSH, size: 4, ribbon: { texture: { width: 1, height: 1, pixels } } },
    false, { mode: 'both', centerX: 2048, centerY: 2048 }, {},
  );
  engine.addSample(p(0, 1));
  engine.addSample(p(15, 1));
  const coverage = engine.coverage;
  const outside = 2048 * width + 2048;
  coverage[0] = 0.5;
  coverage[outside] = 1;

  const target = new Uint8ClampedArray(width * width * 4);
  const expected = Buffer.alloc(target.length);
  for (const y of [0, 1, 2, width - 3, width - 2, width - 1]) {
    for (const x of [0, width - 15]) expected.fill(255, (y * width + x) * 4, (y * width + x + 15) * 4);
  }
  expected[3] = 128;

  const corners: number[] = [];
  engine.preview.eachReplacement!(target, fg, undefined, ({ x, y, width: w, height: h, data }) => {
    expect([w, h]).toEqual([64, 64]);
    corners.push(y * width + x);
    if (!x && !y) expect(data[3]).toBe(128);
  });
  const far = width - 64;
  expect(corners).toHaveLength(4);
  expect(corners.sort((a, b) => a - b)).toEqual([0, far, far * width, far * width + far]);

  const stamped = vi.spyOn(engine['ribbon']!.expected!, 'forEachCoverageBlock');
  const dense = vi.spyOn(engine['buf'], 'forEachCoverageBlock');
  const patch = engine.preview.previewPatch!(target, fg);
  expect(expected.equals(Buffer.from(patch.data.buffer))).toBe(true);
  expect(stamped).toHaveBeenCalledTimes(1);
  expect(engine.commit(target, fg, null, true)).toBe(true);
  expect(stamped).toHaveBeenCalledTimes(2);
  expect(dense).not.toHaveBeenCalled();
  expect(expected.equals(Buffer.from(target.buffer))).toBe(true);

  target.fill(0);
  expect(engine.commit(target, fg, null, false)).toBe(true);
  expected.set([fg.r, fg.g, fg.b, 255], outside * 4);
  expect(expected.equals(Buffer.from(target.buffer))).toBe(true);
});

it('excludes cleared 4K ribbon tiles from previews and bounded commits after post-correction', () => {
  const width = 4096;
  const pixels = new Uint8ClampedArray([255, 255, 255, 255]);
  const target = new Uint8ClampedArray(width * width * 4);
  function drawCorner() {
    const engine = new StoreStrokeEngine(
      width, width,
      { ...DEFAULT_BRUSH, size: 4, postCorrection: 100, ribbon: { texture: { width: 1, height: 1, pixels } } },
      false, { mode: 'none', centerX: 2048, centerY: 2048 }, {},
    );
    for (const point of [p(10, 10), p(4080, 10), p(4080, 4080)]) engine.addSample(point);
    return engine;
  }
  function countTiles(engine: StoreStrokeEngine) {
    let count = 0;
    engine.preview.eachReplacement!(target, fg, undefined, () => { count += 1; });
    return count;
  }

  const reference = drawCorner();
  reference.finishStroke();
  const expectedTiles = countTiles(reference);
  expect(expectedTiles).toBe(128);

  const engine = drawCorner();
  const coverage = engine.coverage;
  const corner = 10 * width + 4079;
  expect(coverage[corner]).toBe(1);
  engine.finishStroke();
  expect(coverage[corner]).toBe(0);
  expect.soft(countTiles(engine)).toBe(expectedTiles);

  coverage[corner] = 1;
  expect(engine.commit(target, fg, null, true)).toBe(true);
  expect(target[corner * 4 + 3]).toBe(0);
  const target2 = new Uint8ClampedArray(target.length);
  expect(engine.commit(target2, fg, null, false)).toBe(true);
  expect(target2[corner * 4 + 3]).toBe(255);
});

it('includes tiles first reached by ribbon post-correction after exposure', () => {
  const engine = new StoreStrokeEngine(
    128, 128, { ...DEFAULT_BRUSH, ribbon, size: 4, postCorrection: 100 },
    false, { mode: 'none', centerX: 64, centerY: 64 }, {},
  );
  for (const point of [p(4, 60), p(68, 60), p(68, 124)]) engine.addSample(point);
  const coverage = engine.coverage;
  const corner = 68 * 128 + 60;
  expect(coverage[corner]).toBe(0);
  engine.finishStroke();
  expect(coverage[corner]).toBe(1);
  const target = new Uint8ClampedArray(128 * 128 * 4);
  engine.commit(target, fg, null, true);
  expect(target[corner * 4 + 3]).toBe(255);
});

it('keeps GPU tiles sparse when a wet stroke starts after coverage exposure', () => {
  const engine = new StoreStrokeEngine(
    256, 256, { ...DEFAULT_BRUSH, size: 4, watercolorEdge: { rangePx: 2, darkness: 0.4, opacityBoost: 0.15 } },
    false, { mode: 'both', centerX: 128, centerY: 128 }, {},
  );
  void engine.coverage;
  engine.addSample(p(8, 8));
  const tiles = engine.preview.gpuTiles!(new Uint8ClampedArray(256 * 256 * 4), fg);
  expect(tiles).toHaveLength(4);
});

it.each([
  {
    operation: 'post-correction replay',
    points: [p(63, 10), p(10, 10), p(10, 4080), p(4080, 4080)],
    settings: { postCorrection: 100 },
    expectedTiles: 128,
  },
  {
    operation: 'exit taper',
    points: [p(10, 10), p(64.5, 10)],
    settings: { taper: { inLength: 0, outLength: 4 } },
    expectedTiles: 1,
  },
])('excludes empty 4K ribbon tiles after $operation with and without coverage exposure', ({
  points, settings, expectedTiles,
}) => {
  const width = 4096;
  const pixels = new Uint8ClampedArray([255, 255, 255, 255]);
  const target = new Uint8ClampedArray(width * width * 4);
  function replacements(expose: boolean) {
    const engine = new StoreStrokeEngine(
      width, width,
      { ...DEFAULT_BRUSH, size: 4, ribbon: { texture: { width: 1, height: 1, pixels } }, ...settings },
      false, { mode: 'none', centerX: 2048, centerY: 2048 }, {},
    );
    for (const point of points) engine.addSample(point);
    if (expose) void engine.coverage;
    engine.finishStroke();

    let tiles = 0;
    let empty = 0;
    engine.preview.eachReplacement!(target, fg, undefined, ({ data }) => {
      tiles += 1;
      if (!data.some((value, i) => i % 4 === 3 && value !== 0)) empty += 1;
    });
    return { tiles, empty };
  }

  const expected = { tiles: expectedTiles, empty: 0 };
  expect.soft(replacements(false)).toEqual(expected);
  expect.soft(replacements(true)).toEqual(expected);
});
