import { describe, it, expect, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { useStore, getActiveStrokeForPreview } from '../../src/state/store';

const W = 48;
const H = 48;
const OFFSETS = [-0.0625, 0, 0.0625];
const PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=',
    'base64',
  ),
);

async function fixture(): Promise<Uint8Array> {
  const SQL = await initSqlJs({
    locateFile: () => process.cwd() + '/node_modules/sql.js/dist/sql-wasm.wasm',
  });
  const db = new SQL.Database();
  db.run(
    'CREATE TABLE Manager(ToolType INTEGER, Version INTEGER); INSERT INTO Manager VALUES(0,145);' +
      "CREATE TABLE Node(NodeName TEXT); INSERT INTO Node VALUES('mip-ingress');" +
      'CREATE TABLE Variant(Opacity INT, BrushSize REAL, BrushFlow INT, BrushHardness INT, BrushInterval REAL, AntiAlias INT);' +
      'INSERT INTO Variant VALUES(100,8,100,100,20,3)',
  );
  const base = db.export();
  db.close();
  const bytes = new Uint8Array(base.length + PNG.length);
  bytes.set(base);
  bytes.set(PNG, base.length);
  return bytes;
}

function stripeDecoder() {
  return vi.fn(async (actual: Uint8Array) => {
    expect(actual).toEqual(PNG);
    const size = 64;
    const data = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < size * size; i++) {
      const v = i % 2 === 0 ? 0 : 255;
      data.set([v, v, v, 255], i * 4);
    }
    return { width: size, height: size, data };
  });
}

function importWithMode(bytes: Uint8Array, options: unknown): Promise<void> {
  const state = useStore.getState();
  return Reflect.apply(state.importSutBrush, state, [bytes, options]) as Promise<void>;
}

function central(offset: number): number[] {
  const get = useStore.getState;
  get().newDocument(W, H, 'prepared mip from .sut');
  get().beginStroke({ x: 16 + offset, y: 16, t: 0, pressure: 1 });
  const coverage = getActiveStrokeForPreview()!.engine.coverage;
  const values = Array.from({ length: 16 }, (_, i) => coverage[(14 + (i >> 2)) * W + 14 + (i & 3)]);
  get().endStroke();
  return [...new Set(values)];
}

describe('SUT tip minification ingress', () => {
  it('legacy import keeps per-phase stripe sampling [1, .5, 0]', async () => {
    const bytes = await fixture();
    const decodeTip = stripeDecoder();
    useStore.getState().newDocument(W, H, 'legacy');
    await useStore.getState().importSutBrush(bytes, { decodeTip });
    expect(decodeTip).toHaveBeenCalledTimes(1);
    useStore.getState().setBrush({ pressureSize: false, pressureOpacity: false });
    expect(OFFSETS.map(central)).toEqual([[1], [0.5], [0]]);
  });

  it("opt-in 'mip' yields phase-independent coverage [.5, .5, .5]", async () => {
    const bytes = await fixture();
    const decodeTip = stripeDecoder();
    useStore.getState().newDocument(W, H, 'mip');
    await importWithMode(bytes, { decodeTip, tipMinification: 'mip' });
    expect(decodeTip).toHaveBeenCalledTimes(1);
    useStore.getState().setBrush({ pressureSize: false, pressureOpacity: false });
    expect(OFFSETS.map(central)).toEqual([[0.5], [0.5], [0.5]]);
  });

  it('bogus opt-in rejects with RangeError before decoding and publishes nothing', async () => {
    const bytes = await fixture();
    const decodeTip = stripeDecoder();
    useStore.getState().newDocument(W, H, 'bogus');
    const before = useStore.getState();
    const listener = vi.fn();
    const unsubscribe = useStore.subscribe(listener);
    try {
      await expect(importWithMode(bytes, { decodeTip, tipMinification: 'bogus' })).rejects.toBeInstanceOf(
        RangeError,
      );
      expect(decodeTip).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
      expect(useStore.getState()).toBe(before);
    } finally {
      unsubscribe();
    }
  });
});

function badDims(width: number, height: number, length: number) {
  return vi.fn(async () => ({ width, height, data: new Uint8ClampedArray(length) }));
}

function presets(state: object): unknown[] {
  return Reflect.ownKeys(state)
    .filter((k) => typeof k === 'string' && /preset/i.test(k))
    .map((k) => Reflect.get(state, k));
}

async function expectAtomicReject(bytes: Uint8Array, decodeTip: unknown): Promise<void> {
  const before = useStore.getState();
  const beforePresets = presets(before);
  const listener = vi.fn();
  const unsubscribe = useStore.subscribe(listener);
  try {
    await expect(importWithMode(bytes, { decodeTip, tipMinification: 'mip' })).rejects.toBeInstanceOf(Error);
    expect(listener).not.toHaveBeenCalled();
    expect(useStore.getState()).toBe(before);
    expect(presets(useStore.getState())).toEqual(beforePresets);
  } finally {
    unsubscribe();
  }
}

describe('SUT tip minification ingress: malformed decoded tips', () => {
  it('mip with fractional dims (2.5x4) rejects atomically, then a valid retry succeeds', async () => {
    const bytes = await fixture();
    useStore.getState().newDocument(W, H, 'fractional');
    const bad = badDims(2.5, 4, 40);
    await expectAtomicReject(bytes, bad);
    expect(bad).toHaveBeenCalledTimes(1);
    const good = stripeDecoder();
    await importWithMode(bytes, { decodeTip: good, tipMinification: 'mip' });
    expect(good).toHaveBeenCalledTimes(1);
    useStore.getState().setBrush({ pressureSize: false, pressureOpacity: false });
    expect(OFFSETS.map(central)).toEqual([[0.5], [0.5], [0.5]]);
  });

  it('mip with integral dims but wrong RGBA length rejects before any notification', async () => {
    const bytes = await fixture();
    useStore.getState().newDocument(W, H, 'short-rgba');
    await expectAtomicReject(bytes, badDims(4, 4, 4 * 4 * 4 - 1));
  });

  it('mip with null decoder result matches no-option effects and publishes once', async () => {
    const bytes = await fixture();
    const nullDecoder = () => vi.fn(async () => null);
    useStore.getState().newDocument(W, H, 'null-plain');
    await importWithMode(bytes, { decodeTip: nullDecoder() });
    useStore.getState().setBrush({ pressureSize: false, pressureOpacity: false });
    const plainBrush = Reflect.get(useStore.getState(), 'brush');
    const plain = OFFSETS.map(central);

    useStore.getState().newDocument(W, H, 'null-mip');
    const listener = vi.fn();
    const unsubscribe = useStore.subscribe(listener);
    try {
      await importWithMode(bytes, { decodeTip: nullDecoder(), tipMinification: 'mip' });
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
    useStore.getState().setBrush({ pressureSize: false, pressureOpacity: false });
    expect(Reflect.get(useStore.getState(), 'brush')).toEqual(plainBrush);
    expect(OFFSETS.map(central)).toEqual(plain);
  });

  it('concurrent invalid and valid mip imports settle independently with one publication', async () => {
    const bytes = await fixture();
    useStore.getState().newDocument(W, H, 'concurrent');
    const listener = vi.fn();
    const unsubscribe = useStore.subscribe(listener);
    try {
      const [bad, good] = await Promise.allSettled([
        importWithMode(bytes, { decodeTip: badDims(2.5, 4, 40), tipMinification: 'mip' }),
        importWithMode(bytes, { decodeTip: stripeDecoder(), tipMinification: 'mip' }),
      ]);
      expect(bad.status).toBe('rejected');
      expect((bad as PromiseRejectedResult).reason).toBeInstanceOf(Error);
      expect(good.status).toBe('fulfilled');
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
    useStore.getState().setBrush({ pressureSize: false, pressureOpacity: false });
    expect(OFFSETS.map(central)).toEqual([[0.5], [0.5], [0.5]]);
  });
});

function setupBrush(size: number): void {
  const s = useStore.getState();
  s.setTool('brush');
  s.setBrush({ size, dualBrush: null, pressureSize: false, pressureOpacity: false });
}

async function withRestore(body: () => Promise<void>): Promise<void> {
  const saved = useStore.getState();
  try {
    await body();
  } finally {
    useStore.setState(saved, true);
  }
}

function coverageAt(sizes: number[]): number[][][] {
  return sizes.map((size) => {
    setupBrush(size);
    return OFFSETS.map(central);
  });
}

describe('SUT tip minification ingress: R3 independent', () => {
  it('mip snapshot is unaffected by mutating brush.tip.data during and between strokes', () =>
    withRestore(async () => {
      const bytes = await fixture();
      useStore.getState().newDocument(W, H, 'mutation');
      await importWithMode(bytes, { decodeTip: stripeDecoder(), tipMinification: 'mip' });
      const sizes = [8, 64, 96];
      const before = coverageAt(sizes);
      setupBrush(8);
      useStore.getState().beginStroke({ x: 16, y: 16, t: 0, pressure: 1 });
      useStore.getState().brush.tip!.data.fill(0);
      useStore.getState().endStroke();
      const during = coverageAt(sizes);
      useStore.getState().brush.tip!.data.fill(0);
      const between = coverageAt(sizes);
      expect(during).toEqual(before);
      expect(between).toEqual(before);
    }));

  it('size 64 and 96 coverage is identical for no-option and opt-in imports', () =>
    withRestore(async () => {
      const bytes = await fixture();
      useStore.getState().newDocument(W, H, 'plain-large');
      await importWithMode(bytes, { decodeTip: stripeDecoder() });
      const plain = coverageAt([64, 96]);
      useStore.getState().newDocument(W, H, 'mip-large');
      await importWithMode(bytes, { decodeTip: stripeDecoder(), tipMinification: 'mip' });
      expect(coverageAt([64, 96])).toEqual(plain);
    }));

  it('explicit dualBrush bypasses mip and keeps [1, .5, 0] at size 8', () =>
    withRestore(async () => {
      const bytes = await fixture();
      useStore.getState().newDocument(W, H, 'dual');
      await importWithMode(bytes, { decodeTip: stripeDecoder(), tipMinification: 'mip' });
      setupBrush(8);
      useStore.getState().setBrush({
        dualBrush: {
          secondary: new Float32Array([1]),
          secondaryWidth: 1,
          secondaryHeight: 1,
          mode: 'multiply',
          strength: 1,
        },
      });
      expect(OFFSETS.map(central)).toEqual([[1], [0.5], [0]]);
    }));

  it('opt-in preset reapplied commits alpha 128, undo 0, redo 128', () =>
    withRestore(async () => {
      const bytes = await fixture();
      useStore.getState().newDocument(W, H, 'commit');
      await importWithMode(bytes, { decodeTip: stripeDecoder(), tipMinification: 'mip' });
      const s = useStore.getState();
      const list = s.brushPresets.presets;
      const id = list[list.length - 1].id;
      s.setBrush({ tip: null });
      s.applyBrushPreset(id);
      setupBrush(8);
      const alpha = (): number => {
        const doc = useStore.getState().doc;
        const pixels = doc.layers.find((l) => l.id === doc.activeLayerId)?.pixels;
        if (!pixels) throw new Error('active layer pixels missing');
        return pixels[(14 * W + 14) * 4 + 3];
      };
      useStore.getState().beginStroke({ x: 16 - 0.0625, y: 16, t: 0, pressure: 1 });
      useStore.getState().endStroke();
      expect(alpha()).toBe(128);
      useStore.getState().undo();
      expect(alpha()).toBe(0);
      useStore.getState().redo();
      expect(alpha()).toBe(128);
    }));
});

import { stampTip } from '../../src/engine/tip-stamp';

type Mode = undefined | 'mip';
type Tip = NonNullable<ReturnType<typeof useStore.getState>['brush']['tip']>;
const MODES: Mode[] = [undefined, 'mip'];
const KINDS = ['Float32Array', 'Uint8ClampedArray', 'ArrayBuffer'] as const;
const COMBOS: Array<[number, boolean]> = [[0, false], [0, true], [Math.PI / 2, false], [Math.PI / 2, true]];

async function importTip(mode: Mode, decodeTip: ReturnType<typeof stripeDecoder>): Promise<Tip> {
  const bytes = await fixture();
  useStore.getState().newDocument(W, H);
  await importWithMode(bytes, { decodeTip, tipMinification: mode });
  const tip = useStore.getState().brush.tip!;
  expect(tip).toBeDefined();
  return tip;
}

function halfDecoder() {
  return vi.fn(async (actual: Uint8Array) => {
    expect(actual).toEqual(PNG);
    const size = 64, data = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < size * size; i++) {
      const v = i % size < 32 ? 255 : 0;
      data.set([v, v, v, 255], i * 4);
    }
    return { width: size, height: size, data };
  });
}

const maxDiff = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
};

describe('T4 .sut tip stamp geometry under mip vs legacy', () => {
  it('T4a: onBounds coordinate ranges match exactly between legacy and mip', async () => {
    const legacy = await importTip(undefined, stripeDecoder());
    const mip = await importTip('mip', stripeDecoder());
    for (const [rotation, flipX] of COMBOS) {
      const boxes = [legacy, mip].map((tip) => {
        const calls: number[][] = [];
        stampTip(new Float32Array(W * H), W, H, tip, {
          x: 16 - 0.0625, y: 16, size: 8, rotation, flipX,
          onBounds: (a, b, c, d) => calls.push([a, b, c, d]),
        });
        return calls;
      });
      expect(boxes[0].length).toBeGreaterThan(0);
      expect(boxes[1]).toEqual(boxes[0]);
    }
  });

  it('T4b: mip central 4x4 equals stripe area mean 0.5 for angles and flips', async () => {
    const tip = await importTip('mip', stripeDecoder());
    for (const [rotation, flipX] of COMBOS) {
      const dst = new Float32Array(W * H);
      stampTip(dst, W, H, tip, { x: 16 - 0.0625, y: 16, size: 8, rotation, flipX });
      for (let i = 0; i < 16; i++) expect(dst[(14 + (i >> 2)) * W + 14 + (i & 3)]).toBeCloseTo(0.5, 2);
    }
  });

  it('T4c: flipX mirrors an asymmetric tip about x=16 on a 32x32 canvas', async () => {
    const S = 32;
    for (const mode of MODES) {
      const tip = await importTip(mode, halfDecoder());
      const plain = new Float32Array(S * S);
      const flipped = new Float32Array(S * S);
      stampTip(plain, S, S, tip, { x: 16, y: 16, size: 8, rotation: 0, flipX: false });
      stampTip(flipped, S, S, tip, { x: 16, y: 16, size: 8, rotation: 0, flipX: true });
      const mirror = plain.map((_, i) => plain[Math.floor(i / S) * S + (S - 1 - (i % S))]);
      expect(maxDiff(plain, mirror)).toBeGreaterThan(0.1);
      expect(maxDiff(flipped, mirror)).toBeLessThanOrEqual(1 / 255);
    }
  });
});

describe('T10 .sut beginStroke allocation under mip vs legacy', () => {
  it('allocates the same typed buffers in both modes, each below 64*64*4 bytes', async () => {
    const out: Array<Array<[string, number]>> = [];
    for (const mode of MODES) {
      await importTip(mode, stripeDecoder());
      const get = useStore.getState;
      get().setBrush({ pressureSize: false, pressureOpacity: false } as never);
      get().newDocument(48, 48);
      const g = globalThis as unknown as Record<string, unknown>;
      const originals = KINDS.map((k) => [k, g[k]] as const);
      const arrays: Array<[string, number]> = [];
      try {
        for (const [name, original] of originals) {
          g[name] = new Proxy(original as new (...a: unknown[]) => { byteLength: number }, {
            construct(target, args, newTarget) {
              const value = Reflect.construct(target, args, newTarget) as { byteLength: number };
              arrays.push([name, value.byteLength]);
              return value;
            },
          });
        }
        get().beginStroke({ x: 16, y: 16, t: 0, pressure: 1 });
      } finally {
        for (const [name, original] of originals) g[name] = original;
      }
      get().endStroke();
      out.push(arrays);
    }
    expect(out[1]).toEqual(out[0]);
    for (const [, bytes] of out[1]) expect(bytes).toBeLessThan(64 * 64 * 4);
  });
});
