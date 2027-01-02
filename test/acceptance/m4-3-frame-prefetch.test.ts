// @vitest-environment node
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

interface RgbaFrame {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

interface Cursor {
  frameCount: number;
  currentFrame: number;
  direction: 1 | -1;
  mode: 'once' | 'loop' | 'pingpong';
}

interface Limits { maxBytes?: number; maxFrames?: number }
interface JobRequest extends RgbaFrame {
  frame: number;
  generation: number;
  isCancelled(): boolean;
}

type Step = (budget: { deadlineMs: number; canContinue(): boolean }) =>
  'yield' | 'done' | PromiseLike<'yield' | 'done'>;

interface SchedulerOptions extends Limits {
  lookaheadFrames?: number;
  nowMs(): number;
  isEligible?(frame: number): boolean;
  createJob(request: JobRequest): { step: Step } | undefined;
}

interface Stats {
  generation: number;
  residentBytes: number;
  residentFrames: number;
  reservedBytes: number;
  inFlight: number;
  pendingFrames: number[];
  hits: number;
  misses: number;
  hitRate: number;
}

interface Scheduler {
  setWindow(cursor: Cursor, width: number, height: number): void;
  pump(availableMs?: number): void;
  getForDisplay(frame: number): RgbaFrame | undefined;
  invalidate(): void;
  dispose(): void;
  getStats(): Stats;
}

interface PrefetchModule {
  FramePrefetchCache: new (limits?: Limits) => {
    put(frame: number, value: RgbaFrame): boolean;
    get(frame: number): RgbaFrame | undefined;
    clear(): void;
    readonly residentBytes: number;
    readonly residentFrames: number;
  };
  FramePrefetchScheduler: new (options: SchedulerOptions) => Scheduler;
  planFrameLookahead(cursor: Cursor, lookaheadFrames: number): number[];
}

function loadPrefetch() {
  // Resolve the S8 module inside each case so Vitest can collect all five cases in S7.
  return vi.importActual<PrefetchModule>('../../src/domain/anim/frame-prefetch-cache');
}

function px(red: number, width = 1): RgbaFrame {
  const rgba = new Uint8ClampedArray(width * 4);
  for (let i = 0; i < width; i++) rgba.set([red, 0, 0, 255], i * 4);
  return { width, height: 1, rgba };
}

function cursor(currentFrame: number, frameCount = 5): Cursor {
  return { frameCount, currentFrame, direction: 1, mode: 'once' };
}

function deferred<T>() {
  let resolve!: (result: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

const idle = { reservedBytes: 0, inFlight: 0 };

it('M43-01 evicts frames by deterministic LRU under byte and frame limits', async () => {
  const { FramePrefetchCache } = await loadPrefetch();
  const bytes = new FramePrefetchCache({ maxBytes: 12, maxFrames: 3 });
  expect(bytes.put(0, px(10))).toBe(true);
  expect(bytes.put(1, px(11))).toBe(true);
  expect(bytes.put(2, px(12, 2))).toBe(true);
  expect(bytes.get(0)).toBeUndefined();
  expect(bytes.get(1)).toEqual(px(11));
  expect(bytes.get(2)).toEqual(px(12, 2));
  expect(bytes).toMatchObject({ residentBytes: 12, residentFrames: 2 });

  const frames = new FramePrefetchCache({ maxBytes: 16, maxFrames: 2 });
  expect(frames.put(0, px(10))).toBe(true);
  expect(frames.put(1, px(11))).toBe(true);
  expect(frames.get(0)).toEqual(px(10));
  expect(frames.get(99)).toBeUndefined();
  expect(frames.put(2, px(12))).toBe(true);
  expect(frames.put(0, px(19, 2))).toBe(true);
  expect(frames.get(1)).toBeUndefined();
  expect(frames.get(2)).toEqual(px(12));
  expect(frames.get(0)).toEqual(px(19, 2));
  expect(frames).toMatchObject({ residentBytes: 12, residentFrames: 2 });
  frames.clear();
  expect(frames).toMatchObject({ residentBytes: 0, residentFrames: 0 });
  expect(frames.get(0)).toBeUndefined();
  expect(frames.get(2)).toBeUndefined();
});

it('M43-02 rejects invalid and oversize RGBA frames without changing residency', async () => {
  const { FramePrefetchCache, FramePrefetchScheduler } = await loadPrefetch();
  const cache = new FramePrefetchCache({ maxBytes: 8, maxFrames: 2 });
  const first = px(10);
  const detached = px(33);
  structuredClone(detached.rgba.buffer, { transfer: [detached.rgba.buffer as ArrayBuffer] });
  const resizable = Reflect.construct(ArrayBuffer, [4, { maxByteLength: 8 }]) as ArrayBuffer;
  expect(resizable).toHaveProperty('resizable', true);
  expect(cache.put(0, first)).toBe(true);
  expect(cache.put(1, px(11))).toBe(true);
  const invalid: [number, unknown][] = [
    [2, px(20, 3)], [0, px(20, 3)], [2, { ...px(20), width: 2 }],
    [2, { ...px(20), rgba: new Uint8ClampedArray(8).subarray(0, 4) }],
    [2, { ...px(20), rgba: new Uint8ClampedArray(8).subarray(4) }],
    [2, { ...first, rgba: new Uint8ClampedArray(first.rgba.buffer) }],
    [2, { ...px(20), rgba: new Uint8ClampedArray(new SharedArrayBuffer(4)) }],
    [2, { ...px(20), rgba: new Uint8ClampedArray(resizable) }],
    [2, { ...px(20), rgba: new Uint8Array(4) }], [2, detached],
  ];
  for (const dimension of ['width', 'height'] as const) {
    for (const value of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER]) {
      invalid.push([2, { ...px(20), [dimension]: value }]);
    }
  }
  for (const index of [-1, NaN, 1.5, 1_000_000]) {
    invalid.push([index, px(20)]);
    expect(cache.get(index)).toBeUndefined();
  }
  for (const [index, value] of invalid) {
    expect(cache.put(index, value as RgbaFrame)).toBe(false);
    expect(cache).toMatchObject({ residentBytes: 8, residentFrames: 2 });
  }
  expect(cache.get(0)).toEqual(px(10));
  expect(cache.get(1)).toEqual(px(11));
  expect(cache.put(2, px(12))).toBe(true);
  expect(cache.get(0)).toBeUndefined();
  expect(cache.get(1)).toEqual(px(11));

  // Check the failed writes' LRU effect without successful reads between writes and eviction.
  cache.clear();
  expect(cache.put(0, first)).toBe(true);
  expect(cache.put(1, px(11))).toBe(true);
  for (const [index, value] of invalid) expect(cache.put(index, value as RgbaFrame)).toBe(false);
  expect(cache.put(2, px(12))).toBe(true);
  expect(cache.get(0)).toBeUndefined();

  const owned = px(77, 2);
  cache.clear();
  expect(cache.put(0, owned)).toBe(true);
  expect(cache.put(0, { ...owned, width: 1, height: 2 })).toBe(false);
  const record = cache.get(0);
  expect(Object.isFrozen(record)).toBe(true);
  expect(record).not.toBe(owned);
  expect(record?.rgba).toBe(owned.rgba);
  expect(cache.put(0, { ...owned })).toBe(true);
  owned.width = 99;
  expect(cache.get(0)).toBe(record);
  expect(cache.get(0)?.width).toBe(2);
  expect(cache).toMatchObject({ residentBytes: 8, residentFrames: 1 });
  structuredClone(owned.rgba.buffer, { transfer: [owned.rgba.buffer as ArrayBuffer] });
  expect(cache.get(0)).toBeUndefined();
  expect(cache).toMatchObject({ residentBytes: 0, residentFrames: 0 });

  const touched = new FramePrefetchCache({ maxBytes: 8, maxFrames: 2 });
  const again = px(10);
  expect(touched.put(0, again)).toBe(true);
  expect(touched.put(1, px(11))).toBe(true);
  expect(touched.put(0, { ...again })).toBe(true);
  expect(touched.put(2, px(12))).toBe(true);
  expect(touched.get(1)).toBeUndefined();
  expect(touched.get(0)?.rgba).toBe(again.rgba);
  const foreign = runInNewContext('new Uint8ClampedArray([9, 0, 0, 255])') as Uint8ClampedArray;
  expect(cache.put(999_999, { width: 1, height: 1, rgba: foreign })).toBe(true);
  expect(cache.get(999_999)?.rgba).toBe(foreign);

  const createJob = vi.fn<SchedulerOptions['createJob']>(() => undefined);
  const nowMs = () => 0;
  const bounds = { maxBytes: 268_435_456, maxFrames: 256, lookaheadFrames: 32 };
  expect(() => new FramePrefetchScheduler({ ...bounds, createJob, nowMs })).not.toThrow();
  for (const [key, max] of Object.entries(bounds)) {
    for (const value of [-1, NaN, Infinity, 1.5, max + 1]) {
      const limits = { [key]: value };
      if (key !== 'lookaheadFrames') expect(() => new FramePrefetchCache(limits)).toThrow(RangeError);
      expect(() => new FramePrefetchScheduler({ ...limits, createJob, nowMs })).toThrow(RangeError);
    }
  }

  for (const [limits, width] of [
    [{ maxBytes: 0 }, 1], [{ maxFrames: 0 }, 1],
    [{ maxBytes: 4 }, 2], [{ lookaheadFrames: 0 }, 1],
  ] as const) {
    if ('maxBytes' in limits || 'maxFrames' in limits) {
      expect(new FramePrefetchCache(limits).put(0, px(20, 2))).toBe(false);
    }
    const scheduler = new FramePrefetchScheduler({ ...limits, createJob, nowMs });
    scheduler.setWindow(cursor(0), width, 1);
    scheduler.pump();
    expect(scheduler.getStats()).toMatchObject(idle);
  }

  for (const throws of [false, true]) {
    const eligibilityStats: Stats[] = [];
    const isEligible = vi.fn((_frame: number) => {
      eligibilityStats.push(scheduler.getStats());
      if (throws) throw new Error('eligibility check failed');
      return false;
    });
    const scheduler = new FramePrefetchScheduler({ createJob, nowMs, lookaheadFrames: 1, isEligible });
    scheduler.setWindow(cursor(1), 1, 1);
    scheduler.pump();
    scheduler.setWindow(cursor(1), 1, 1);
    scheduler.pump();
    expect(isEligible).toHaveBeenCalledTimes(1);
    expect(isEligible).toHaveBeenCalledWith(2);
    expect(eligibilityStats).toMatchObject([idle]);
    expect(scheduler.getStats()).toMatchObject({ ...idle, pendingFrames: [] });
  }
  expect(createJob).not.toHaveBeenCalled();
});

it('M43-03 plans unique lookahead across once loop and pingpong directions', async () => {
  const { planFrameLookahead } = await loadPrefetch();
  const cases: [number, number, Cursor['direction'], Cursor['mode'], number, number[]][] = [
    [4, 2, 1, 'once', 6, [3]], [4, 1, -1, 'once', 6, [0]],
    [4, 3, 1, 'loop', 6, [0, 1, 2]], [4, 0, -1, 'loop', 6, [3, 2, 1]],
    [4, 3, 1, 'pingpong', 6, [2, 1, 0]], [4, 1, -1, 'pingpong', 6, [0, 2, 3]],
    [2, 0, -1, 'pingpong', 6, [1]], [1, 0, 1, 'loop', 6, []], [0, 0, 1, 'once', 6, []],
    [1_000_000, 999_999, 1, 'loop', 2, [0, 1]],
  ];
  for (const [frameCount, currentFrame, direction, mode, count, expected] of cases) {
    expect(planFrameLookahead({ frameCount, currentFrame, direction, mode }, count)).toEqual(expected);
  }
  for (const invalid of [
    { currentFrame: NaN }, { currentFrame: -1 }, { currentFrame: 4 }, { currentFrame: 0.5 },
    { direction: 0 }, { mode: 'unknown' }, { frameCount: 1_000_001 }, { frameCount: 4.5 },
  ]) {
    expect(planFrameLookahead({ ...cursor(0, 4), ...invalid } as Cursor, 6)).toEqual([]);
  }
  for (const count of [-1, NaN, 0, 0.5, 33]) expect(planFrameLookahead(cursor(0, 4), count)).toEqual([]);
});

it('M43-04 schedules one cooperative step under the per-frame deadline', async () => {
  const { FramePrefetchScheduler } = await loadPrefetch();
  let now = 10;
  const finish = deferred<'done'>();
  const failure = deferred<'done'>();
  const buffers: Uint8ClampedArray[] = [];
  const stepOne = vi.fn<Step>(({ deadlineMs, canContinue }) => {
    expect(canContinue()).toBe(true);
    if (buffers.length === 1) {
      expect(deadlineMs).toBe(14);
      now = 14;
      expect(canContinue()).toBe(false);
      return 'yield';
    }
    expect(deadlineMs).toBe(21.5);
    return finish.promise;
  });
  const createJob = vi.fn(({ frame, rgba }: JobRequest) => ({
    step: frame === 1 ? (budget: Parameters<Step>[0]) => {
      buffers.push(rgba);
      return stepOne(budget);
    } : () => failure.promise,
  }));
  const scheduler = new FramePrefetchScheduler({
    maxBytes: 8, maxFrames: 2, lookaheadFrames: 2, nowMs: () => now, createJob,
  });
  const withinBudget = () => {
    const stats = scheduler.getStats();
    expect(stats.residentBytes + stats.reservedBytes).toBeLessThanOrEqual(8);
    expect(stats.residentFrames + stats.inFlight).toBeLessThanOrEqual(2);
  };

  scheduler.setWindow(cursor(0), 1, 1);
  expect(scheduler.getStats().pendingFrames).toEqual([1, 2]);
  scheduler.getStats().pendingFrames.length = 0;
  expect(scheduler.getStats().pendingFrames).toEqual([1, 2]);
  for (const available of [0, NaN, Infinity, -1]) scheduler.pump(available);
  for (const invalidClock of [NaN, Infinity, -Infinity]) {
    now = invalidClock;
    scheduler.pump();
  }
  expect(createJob).not.toHaveBeenCalled();
  now = 10;
  scheduler.pump();
  expect(stepOne).toHaveBeenCalledTimes(1);
  expect(scheduler.getStats()).toMatchObject({ pendingFrames: [2], inFlight: 1, reservedBytes: 4 });
  withinBudget();
  now = NaN;
  scheduler.pump();
  expect(stepOne).toHaveBeenCalledTimes(1);
  now = 20;
  scheduler.pump(1.5);
  expect(stepOne).toHaveBeenCalledTimes(2);
  expect(buffers[1]).toBe(buffers[0]);
  for (let i = 0; i < 3; i++) scheduler.pump(4);
  expect(createJob).toHaveBeenCalledTimes(1);
  expect(stepOne).toHaveBeenCalledTimes(2);
  expect(scheduler.getStats()).toMatchObject({ inFlight: 1, reservedBytes: 4, pendingFrames: [2] });
  withinBudget();
  buffers[0].set(px(21).rgba);
  finish.resolve('done');
  await flush();
  expect(scheduler.getStats()).toMatchObject({ ...idle, residentBytes: 4, residentFrames: 1 });
  expect(scheduler.getForDisplay(1)?.rgba).toBe(buffers[0]);
  scheduler.pump();
  expect(createJob.mock.calls.map(([request]) => request.frame)).toEqual([1, 2]);
  withinBudget();
  failure.reject(new Error('render failed'));
  await flush();
  expect(scheduler.getStats()).toMatchObject(idle);
  scheduler.setWindow(cursor(0), 1, 1);
  scheduler.pump();
  expect(createJob).toHaveBeenCalledTimes(2);
  scheduler.setWindow(cursor(2), 1, 1);
  scheduler.setWindow(cursor(0), 1, 1);
  scheduler.pump();
  expect(createJob.mock.calls.map(([request]) => request.frame)).toEqual([1, 2, 2]);
  await flush();
  withinBudget();

  const complete = vi.fn<Step>(({ deadlineMs }) => {
    expect(deadlineMs).toBe(24);
    priority.pump();
    return 'done';
  });
  const priority = new FramePrefetchScheduler({
    maxBytes: 4, maxFrames: 1, lookaheadFrames: 2, nowMs: () => 20,
    createJob: () => {
      priority.pump();
      return { step: complete };
    },
  });
  priority.setWindow(cursor(0), 1, 1);
  priority.pump(100);
  expect(complete).toHaveBeenCalledTimes(1);
  expect(priority.getStats()).toMatchObject({ ...idle, residentFrames: 1 });
  priority.pump();
  priority.pump();
  expect(complete).toHaveBeenCalledTimes(1);
  expect(priority.getForDisplay(1)).toBeDefined();
  expect(priority.getForDisplay(2)).toBeUndefined();
  priority.setWindow(cursor(1), 1, 1);
  priority.pump();
  expect(complete).toHaveBeenCalledTimes(2);
  expect(priority.getForDisplay(2)).toBeDefined();

  for (const fail of [
    () => undefined,
    () => { throw new Error('create failed'); },
    () => ({ step: () => { throw new Error('step failed'); } }),
    () => ({ step: () => 'foo' }),
    () => ({ step: () => Promise.resolve('foo') }),
  ]) {
    const factory = vi.fn(fail);
    const invalid = new FramePrefetchScheduler({
      createJob: factory as SchedulerOptions['createJob'], nowMs: () => 0, lookaheadFrames: 1,
    });
    invalid.setWindow(cursor(0), 1, 1);
    invalid.pump();
    await flush();
    invalid.pump();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(invalid.getStats()).toMatchObject({ ...idle, residentFrames: 0, pendingFrames: [] });
  }
});

it('M43-05 discards cancelled generations and keeps their reservation until settlement', async () => {
  const { FramePrefetchScheduler } = await loadPrefetch();
  const jobs = new Map<number, { request: JobRequest; result: ReturnType<typeof deferred<'done'>> }>();
  const createJob = vi.fn((request: JobRequest) => {
    expect(request.rgba.every(value => value === 0)).toBe(true);
    const result = deferred<'done'>();
    jobs.set(request.frame, { request, result });
    return { step: () => result.promise };
  });
  const scheduler = new FramePrefetchScheduler({
    maxBytes: 4, maxFrames: 1, lookaheadFrames: 1, nowMs: () => 0, createJob,
  });
  expect(scheduler.getStats()).toMatchObject({ generation: 0, hits: 0, misses: 0, hitRate: 0 });
  scheduler.setWindow(cursor(0, 4), 1, 1);
  scheduler.pump();
  const old = jobs.get(1)!;
  expect(old.request.generation).toBe(0);
  old.request.rgba.set(px(91).rgba);
  scheduler.invalidate();
  expect(old.request.isCancelled()).toBe(true);
  expect(scheduler.getStats()).toMatchObject({
    generation: 1, residentFrames: 0, residentBytes: 0, reservedBytes: 4, inFlight: 1, pendingFrames: [],
  });
  scheduler.setWindow(cursor(1, 4), 1, 1);
  scheduler.pump();
  expect(createJob).toHaveBeenCalledTimes(1);
  old.result.resolve('done');
  await flush();
  expect(scheduler.getStats()).toMatchObject({ ...idle, residentFrames: 0, hits: 0, misses: 0 });
  expect(scheduler.getForDisplay(1)).toBeUndefined();

  scheduler.pump();
  const second = jobs.get(2)!;
  expect(second.request.generation).toBe(1);
  second.request.rgba.set(px(92).rgba);
  scheduler.setWindow(cursor(2, 4), 1, 1);
  expect(second.request.isCancelled()).toBe(true);
  scheduler.pump();
  expect(createJob).toHaveBeenCalledTimes(2);
  expect(scheduler.getStats()).toMatchObject({ generation: 1, reservedBytes: 4, inFlight: 1 });
  second.result.reject(new Error('cancelled render'));
  await flush();
  expect(scheduler.getStats()).toMatchObject(idle);
  scheduler.pump();
  const third = jobs.get(3)!;
  third.request.rgba.set(px(23).rgba);
  third.result.resolve('done');
  await flush();
  expect(scheduler.getForDisplay(3)).toEqual(px(23));
  expect(scheduler.getStats()).toMatchObject({ hits: 1, misses: 1, hitRate: 0.5 });
  scheduler.invalidate();
  expect(scheduler.getStats()).toMatchObject({ generation: 2, residentFrames: 0, hits: 1, misses: 1 });
  scheduler.setWindow(cursor(0, 4), 1, 1);
  scheduler.pump();
  const closing = jobs.get(1)!;
  scheduler.dispose();
  scheduler.dispose();
  expect(closing.request.isCancelled()).toBe(true);
  expect(scheduler.getStats()).toMatchObject({ generation: 3, reservedBytes: 4, inFlight: 1 });
  closing.result.resolve('done');
  await flush();
  const disposed = scheduler.getStats();
  expect(disposed).toMatchObject({ ...idle, generation: 3, residentBytes: 0, residentFrames: 0, pendingFrames: [] });
  scheduler.setWindow(cursor(0), 1, 1);
  scheduler.pump();
  expect(scheduler.getForDisplay(1)).toBeUndefined();
  expect(scheduler.getStats()).toEqual(disposed);
  expect(createJob).toHaveBeenCalledTimes(4);

  for (const cancel of ['invalidate', 'dispose', 'setWindow'] as const) {
    for (const phase of ['create', 'step'] as const) {
      const observations: { cancelled: boolean; reservedBytes: number }[] = [];
      const ran = vi.fn();
      const cancelDuringCall = (request: JobRequest) => {
        if (cancel === 'setWindow') reentrant.setWindow(cursor(2), 1, 1);
        else reentrant[cancel]();
        observations.push({ cancelled: request.isCancelled(), reservedBytes: reentrant.getStats().reservedBytes });
      };
      const reentrant = new FramePrefetchScheduler({
        nowMs: () => 0, lookaheadFrames: 1,
        createJob: request => {
          if (phase === 'create') cancelDuringCall(request);
          return { step: () => {
            ran();
            if (phase === 'step') cancelDuringCall(request);
            return 'done';
          } };
        },
      });
      reentrant.setWindow(cursor(0), 1, 1);
      reentrant.pump();
      expect(ran).toHaveBeenCalledTimes(phase === 'step' ? 1 : 0);
      expect(observations).toEqual([{ cancelled: true, reservedBytes: 4 }]);
      expect(reentrant.getStats()).toMatchObject({ ...idle, residentFrames: 0 });
      expect(reentrant.getForDisplay(1)).toBeUndefined();
    }
  }

  let output!: Uint8ClampedArray;
  const sized = new FramePrefetchScheduler({
    nowMs: () => 0, lookaheadFrames: 1,
    createJob: ({ rgba }) => { output = rgba; return { step: () => 'done' }; },
  });
  sized.setWindow(cursor(0), 1, 1);
  sized.pump();
  expect(sized.getStats()).toMatchObject({ generation: 0, residentFrames: 1 });
  sized.setWindow(cursor(0), 2, 1);
  expect(sized.getStats()).toMatchObject({ generation: 1, residentFrames: 0 });
  expect(sized.getForDisplay(1)).toBeUndefined();
  sized.pump();
  structuredClone(output.buffer, { transfer: [output.buffer as ArrayBuffer] });
  expect(sized.getForDisplay(1)).toBeUndefined();
  expect(sized.getStats()).toMatchObject({ residentFrames: 0, residentBytes: 0 });
});
