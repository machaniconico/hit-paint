/// <reference types="vite/client" />
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeLayer } from '../../src/core/document';
import { connectStrokeDestination } from '../../src/platform/browser/stroke-destination';
import * as snapshotTimerModule from '../../src/state/snapshot-timer';
import { useStore } from '../../src/state/store';

// `src/platform/browser/stroke-destination.ts` is a forthcoming module (ABI below); it does not
// exist in the current baseline. Loading it through `import.meta.glob` lets this suite compile and
// run against both the absent baseline (producing a deterministic RED) and the future module.
const candidateModules = import.meta.glob('../../src/platform/browser/stroke-destination.ts', {
  eager: true,
}) as Record<string, unknown>;
const candidateModule = Object.values(candidateModules)[0];

type ScratchPrimer = {
  prime: (byteLength: number) => void;
  takeIfReady: (source: Uint8ClampedArray) => Uint8ClampedArray | undefined;
  precopy: (source: Uint8ClampedArray) => boolean;
  invalidateCopy: () => void;
  invalidate: () => void;
  dispose: () => void;
};

interface FakeWorker {
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessageerror: ((ev: unknown) => void) | null;
  postMessage: (data: unknown) => void;
  terminate: () => void;
}

interface FakeWorkerRecord {
  worker: FakeWorker;
  sent: Array<{ gen: number; byteLength: number }>;
  terminated: boolean;
}

function makeWorkerFactory() {
  const workers: FakeWorkerRecord[] = [];
  const factory = (): FakeWorker => {
    const record: FakeWorkerRecord = { sent: [], terminated: false, worker: undefined as unknown as FakeWorker };
    const worker: FakeWorker = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      postMessage(data: unknown) {
        record.sent.push(data as { gen: number; byteLength: number });
      },
      terminate() {
        record.terminated = true;
      },
    };
    record.worker = worker;
    workers.push(record);
    return worker;
  };
  return { factory, workers };
}

function createScratchPrimer(opts: {
  workerFactory: () => FakeWorker;
  minBytes?: number;
  maxBytes?: number;
  poolSize?: number;
  onReady?: () => void;
}): ScratchPrimer {
  const create = candidateModule && Reflect.get(candidateModule, 'createScratchPrimer');
  if (typeof create !== 'function') {
    throw new Error('src/platform/browser/stroke-destination.ts: createScratchPrimer is not implemented yet');
  }
  return create(opts) as ScratchPrimer;
}

function reply(record: FakeWorkerRecord, gen: number, byteLength: number): void {
  record.worker.onmessage?.({ data: { gen, buffer: new ArrayBuffer(byteLength) } });
}

function spyOnNativeCopy() {
  const set = Uint8ClampedArray.prototype.set as unknown as {
    call(target: Uint8ClampedArray, source: Uint8ClampedArray, offset?: number): void;
  };
  return vi.spyOn(set, 'call');
}

describe('createScratchPrimer (forthcoming src/platform/browser/stroke-destination.ts)', () => {
  it('cold: before any reply, takeIfReady returns undefined and exactly one allocation is requested', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    primer.prime(16);

    expect(workers).toHaveLength(1);
    expect(workers[0].sent).toHaveLength(1);
    const [{ gen, byteLength }] = workers[0].sent;
    expect(byteLength).toBe(16);
    expect(typeof gen).toBe('number');

    const source = new Uint8ClampedArray(16).fill(7);
    expect(primer.takeIfReady(source)).toBeUndefined();

    primer.dispose();
  });

  it('ready: a matching reply lets takeIfReady copy the full current bytes of source into an independent buffer', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    primer.prime(8);
    const { gen } = workers[0].sent[0];
    reply(workers[0], gen, 8);

    const source = new Uint8ClampedArray(8);
    source.set([1, 2, 3, 4, 5, 6, 7, 8]);
    const taken = primer.takeIfReady(source);

    expect(taken).toBeInstanceOf(Uint8ClampedArray);
    expect(Array.from(taken!)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(taken).not.toBe(source);
    expect(taken!.buffer).not.toBe(source.buffer);

    // The copy must reflect the bytes as of the takeIfReady call, not a later mutation of source.
    source.fill(0);
    expect(Array.from(taken!)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    primer.dispose();
  });

  it('hands off a fully pre-copied view without another native copy', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    const source = new Uint8ClampedArray([99, 5, 6, 7, 99]).subarray(1, 4);
    primer.prime(source.length);
    reply(workers[0], workers[0].sent[0].gen, source.length);
    expect(primer.precopy(source)).toBe(false);

    const copy = spyOnNativeCopy();
    try {
      const pixels = primer.takeIfReady(source)!;
      expect(copy).not.toHaveBeenCalled();
      expect(pixels).toEqual(source);
      expect(pixels.buffer).not.toBe(source.buffer);
      pixels[0] = 42;
      expect(source[0]).toBe(5);
    } finally {
      copy.mockRestore();
    }
  });

  it('copies only the remaining tail for the same source', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    const chunk = 4 * 1024 * 1024;
    const source = new Uint8ClampedArray(chunk + 3).fill(8);
    primer.prime(source.length);
    reply(workers[0], workers[0].sent[0].gen, source.length);
    expect(primer.precopy(source)).toBe(true);

    const copy = spyOnNativeCopy();
    try {
      const pixels = primer.takeIfReady(source)!;
      expect(copy).toHaveBeenCalledOnce();
      const [target, tail, offset] = copy.mock.calls[0];
      expect(target === pixels).toBe(true);
      expect(tail).toEqual(new Uint8ClampedArray([8, 8, 8]));
      expect(offset).toBe(chunk);
      expect([pixels[0], pixels[chunk - 1], pixels[chunk + 2]]).toEqual([8, 8, 8]);
    } finally {
      copy.mockRestore();
    }
  });

  it('fills and replenishes a two-slot FIFO, with idle precopy only for its head', () => {
    const { factory, workers } = makeWorkerFactory();
    const onReady = vi.fn();
    const primer = createScratchPrimer({ workerFactory: factory, poolSize: 2, onReady });
    const source = new Uint8ClampedArray([1, 2, 3, 4]);
    const next = new Uint8ClampedArray([5, 6, 7, 8]);
    const copy = spyOnNativeCopy();
    try {
      primer.prime(source.length);
      const { sent, worker } = workers[0];
      const slots = [new ArrayBuffer(4), new ArrayBuffer(4)];
      expect(sent).toHaveLength(1);
      worker.onmessage?.({ data: { gen: sent[0].gen, buffer: slots[0] } });
      expect(onReady).toHaveBeenCalledTimes(1);
      expect(sent).toHaveLength(2);
      worker.onmessage?.({ data: { gen: sent[1].gen, buffer: slots[1] } });
      primer.prime(source.length);
      expect(sent).toHaveLength(2);
      expect(onReady).toHaveBeenCalledTimes(2);

      expect(primer.precopy(source)).toBe(false);
      copy.mockClear();
      const first = primer.takeIfReady(source)!;
      expect(first.buffer).toBe(slots[0]);
      expect(first).toEqual(source);
      expect(copy).not.toHaveBeenCalled();
      expect(sent).toHaveLength(3);

      const second = primer.takeIfReady(next)!;
      expect(second.buffer).toBe(slots[1]);
      expect(second).toEqual(next);
      expect(copy).toHaveBeenCalledOnce();
      expect(copy).toHaveBeenCalledWith(second, next);
      expect(primer.takeIfReady(source)).toBeUndefined();
      expect(sent).toHaveLength(3);

      reply(workers[0], sent[2].gen, source.length);
      expect(sent).toHaveLength(4);
      reply(workers[0], sent[3].gen, source.length);
      expect(sent).toHaveLength(4);
      expect(onReady).toHaveBeenCalledTimes(4);
    } finally {
      copy.mockRestore();
      primer.dispose();
    }
  });

  it.each(['invalidate', 'dispose'] as const)('%s drops both ready slots and the precopy guard', (clear) => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory, poolSize: 2 });
    const source = new Uint8ClampedArray([1, 2, 3, 4]);
    try {
      primer.prime(source.length);
      const record = workers[0];
      reply(record, record.sent[0].gen, source.length);
      reply(record, record.sent[1].gen, source.length);
      primer.precopy(source);
      expect(Object.getOwnPropertyDescriptor(source, 'fill')).toBeDefined();

      primer[clear]();
      expect(Object.getOwnPropertyDescriptor(source, 'fill')).toBeUndefined();
      primer.prime(source.length);
      expect(primer.takeIfReady(source)).toBeUndefined();
      expect(record.sent).toHaveLength(clear === 'invalidate' ? 3 : 2);
      expect(record.terminated).toBe(clear === 'dispose');
      expect(workers).toHaveLength(1);
    } finally {
      if (!workers[0]?.terminated) primer.dispose();
    }
  });

  it('reuses the ready allocation but discards prepared bytes for a different source or explicit invalidation', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    const source = new Uint8ClampedArray([1, 2, 3, 4]);
    const next = new Uint8ClampedArray([4, 3, 2, 1]);
    primer.prime(source.length);
    reply(workers[0], workers[0].sent[0].gen, source.length);
    primer.precopy(source);
    expect(primer.takeIfReady(next)).toEqual(next);

    primer.prime(source.length);
    const requests = workers[0].sent;
    expect(requests).toHaveLength(2);
    const request = requests[requests.length - 1];
    const buffer = new ArrayBuffer(source.length);
    workers[0].worker.onmessage?.({ data: { gen: request.gen, buffer } });
    primer.precopy(source);
    source[0] = 9;
    primer.invalidateCopy();
    const pixels = primer.takeIfReady(source)!;
    expect(pixels.buffer).toBe(buffer);
    expect(pixels).toEqual(source);
    expect(workers[0].sent).toHaveLength(3);
  });

  it('size mismatch: a ready buffer whose length disagrees with the live source falls back without throwing or consuming it', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    primer.prime(8);
    const { gen } = workers[0].sent[0];
    reply(workers[0], gen, 8);

    const mismatched = new Uint8ClampedArray(16).fill(9);
    expect(() => primer.takeIfReady(mismatched)).not.toThrow();
    expect(primer.takeIfReady(mismatched)).toBeUndefined();

    const matching = new Uint8ClampedArray(8).fill(5);
    expect(Array.from(primer.takeIfReady(matching)!)).toEqual([5, 5, 5, 5, 5, 5, 5, 5]);

    primer.dispose();
  });

  it('exotic source: an own slice override or an altered Symbol.species falls back (undefined) without ever being invoked or consuming the ready buffer', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    primer.prime(4);
    const { gen } = workers[0].sent[0];
    reply(workers[0], gen, 4);

    // Legacy compatibility: a source with its own `slice` override must be rejected outright
    // (fallback, not consumed) so the caller's own `source.slice()` fallback still runs.
    class SliceOverride extends Uint8ClampedArray {
      sliceCalls = 0;
      slice(...args: [number?, number?]) {
        this.sliceCalls++;
        return super.slice(...args);
      }
    }
    const ownSliceSource = new SliceOverride(4);
    ownSliceSource.set([11, 22, 33, 44]);
    expect(primer.takeIfReady(ownSliceSource)).toBeUndefined();
    expect(ownSliceSource.sliceCalls).toBe(0);

    // Legacy compatibility: an altered Symbol.species on the plain constructor must be rejected
    // the same way. The global is restored afterward so other tests see the baseline behavior.
    const originalSpecies = Object.getOwnPropertyDescriptor(Uint8ClampedArray, Symbol.species);
    try {
      class SpeciesOverride {}
      Object.defineProperty(Uint8ClampedArray, Symbol.species, {
        value: SpeciesOverride,
        configurable: true,
      });
      const speciesSource = new Uint8ClampedArray(4);
      speciesSource.set([55, 66, 77, 88]);
      expect(primer.takeIfReady(speciesSource)).toBeUndefined();
    } finally {
      if (originalSpecies) {
        Object.defineProperty(Uint8ClampedArray, Symbol.species, originalSpecies);
      } else {
        delete (Uint8ClampedArray as unknown as Record<symbol, unknown>)[Symbol.species];
      }
    }
    expect((Uint8ClampedArray as unknown as Record<symbol, unknown>)[Symbol.species]).toBe(Uint8ClampedArray);

    // Neither exotic attempt consumed the ready buffer: a plain source still succeeds afterward.
    const plain = new Uint8ClampedArray(4).fill(5);
    expect(Array.from(primer.takeIfReady(plain)!)).toEqual([5, 5, 5, 5]);

    primer.dispose();
  });

  it('invalidate while pending retains the stale pending; a new desired length enqueues only after the old reply arrives', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    primer.prime(8);
    expect(workers[0].sent).toHaveLength(1);
    const staleGen = workers[0].sent[0].gen;

    primer.invalidate(); // nothing ready yet: the outstanding pending request must be retained, not aborted.
    primer.prime(16); // desired length changed while the stale pending is still outstanding.
    expect(workers[0].sent).toHaveLength(1); // must not enqueue a second request yet.

    reply(workers[0], staleGen, 8); // the old (now-invalidated) reply finally arrives.
    const source8 = new Uint8ClampedArray(8).fill(2);
    expect(primer.takeIfReady(source8)).toBeUndefined(); // an invalidated reply must never become ready.

    primer.prime(16);
    expect(workers[0].sent).toHaveLength(2);
    const nextGen = workers[0].sent[1].gen;
    expect(nextGen).not.toBe(staleGen);

    reply(workers[0], nextGen, 16);
    const source16 = new Uint8ClampedArray(16).fill(3);
    expect(Array.from(primer.takeIfReady(source16)!)).toEqual(new Array(16).fill(3));

    primer.dispose();
  });

  it('a duplicate reply for the same generation, arriving before consumption, does not corrupt the ready buffer', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    primer.prime(4);
    const { gen } = workers[0].sent[0];
    reply(workers[0], gen, 4);
    reply(workers[0], gen, 4); // duplicate for the same generation, must be ignored.

    const source = new Uint8ClampedArray(4).fill(6);
    expect(Array.from(primer.takeIfReady(source)!)).toEqual([6, 6, 6, 6]);

    primer.dispose();
  });

  it('dispose terminates the worker; further prime/takeIfReady calls are inert fallbacks and spin up no new worker', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    primer.prime(4);
    primer.dispose();

    expect(workers[0].terminated).toBe(true);

    expect(() => primer.prime(4)).not.toThrow();
    expect(workers).toHaveLength(1);
    const source = new Uint8ClampedArray(4).fill(3);
    expect(primer.takeIfReady(source)).toBeUndefined();
  });

  it('a worker error permanently disables priming: it terminates the worker and further prime calls stay inert', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    primer.prime(4);
    workers[0].worker.onerror?.({ message: 'boom' });

    expect(workers[0].terminated).toBe(true);

    primer.prime(4);
    expect(workers).toHaveLength(1); // no retry/replacement worker after a fatal error.

    const source = new Uint8ClampedArray(4).fill(8);
    expect(primer.takeIfReady(source)).toBeUndefined();

    primer.dispose();
  });

  it('a worker messageerror permanently disables priming the same way a worker error does', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    primer.prime(4);
    workers[0].worker.onmessageerror?.({ message: 'undeliverable' });

    expect(workers[0].terminated).toBe(true);

    primer.prime(4);
    expect(workers).toHaveLength(1);
    const source = new Uint8ClampedArray(4).fill(1);
    expect(primer.takeIfReady(source)).toBeUndefined();

    primer.dispose();
  });

  it('regression: a Proxy with a baseline-valid bound slice and a counting getPrototypeOf trap falls back without ever triggering the trap, and keeps the ready buffer for a later plain source', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    primer.prime(4);
    const { gen } = workers[0].sent[0];
    reply(workers[0], gen, 4);

    const target = new Uint8ClampedArray(4);
    target.set([21, 22, 23, 24]);
    let getPrototypeOfCalls = 0;
    const proxySource = new Proxy(target, {
      get(t, prop) {
        // A bound `slice` kept valid for the legacy fallback path, independent of `this`.
        if (prop === 'slice') return t.slice.bind(t);
        return Reflect.get(t, prop, t);
      },
      getPrototypeOf(t) {
        getPrototypeOfCalls++;
        return Reflect.getPrototypeOf(t);
      },
    });

    expect(primer.takeIfReady(proxySource)).toBeUndefined();
    expect(getPrototypeOfCalls).toBe(0);

    // Legacy fallback: calling the proxy's own (bound) slice still produces a correct, independent clone.
    const legacyClone = proxySource.slice();
    expect(Array.from(legacyClone)).toEqual([21, 22, 23, 24]);
    expect(legacyClone).not.toBe(target);

    // The rejected proxy attempt did not consume the ready buffer: a plain source still succeeds.
    const plain = new Uint8ClampedArray(4).fill(9);
    expect(Array.from(primer.takeIfReady(plain)!)).toEqual([9, 9, 9, 9]);

    primer.dispose();
  });

  it('regression: a Uint16Array with its prototype swapped to Uint8ClampedArray.prototype falls back, without consuming the ready buffer', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    primer.prime(4);
    const { gen } = workers[0].sent[0];
    reply(workers[0], gen, 4);

    const faux = new Uint16Array(2).fill(42);
    Object.setPrototypeOf(faux, Uint8ClampedArray.prototype);
    const source = faux as unknown as Uint8ClampedArray;

    // Faux-prototype semantics: byteLength reports 4 (2 Uint16 elements), but its legacy fallback
    // (`slice`, resolved through the swapped prototype) still runs the real Uint16Array algorithm:
    // a 2-element result built from Uint16 reads, not a 4-byte reinterpretation.
    expect(source.byteLength).toBe(4);
    const legacySlice = source.slice();
    expect(Array.from(legacySlice)).toEqual([42, 42]);

    expect(primer.takeIfReady(source)).toBeUndefined();

    // The rejected faux-prototype attempt did not consume the ready buffer.
    const plain = new Uint8ClampedArray(4).fill(7);
    expect(Array.from(primer.takeIfReady(plain)!)).toEqual([7, 7, 7, 7]);

    primer.dispose();
  });

  it('regression: a Uint8ClampedArray view over a SharedArrayBuffer masquerading as a plain ArrayBuffer still falls back, without consuming the ready buffer', () => {
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory });
    primer.prime(4);
    const { gen } = workers[0].sent[0];
    reply(workers[0], gen, 4);

    const shared = new SharedArrayBuffer(4);
    const source = new Uint8ClampedArray(shared);
    source.set([1, 2, 3, 4]);

    // Masquerade: fake the backing buffer's apparent brand via its prototype, without changing
    // what it actually is underneath. A real brand check must see through this.
    Object.setPrototypeOf(shared, ArrayBuffer.prototype);
    expect(source.buffer instanceof SharedArrayBuffer).toBe(false);
    expect(source.buffer instanceof ArrayBuffer).toBe(true);

    expect(primer.takeIfReady(source)).toBeUndefined();

    // The rejected masqueraded SharedArrayBuffer attempt did not consume the ready buffer.
    const plain = new Uint8ClampedArray(4).fill(6);
    expect(Array.from(primer.takeIfReady(plain)!)).toEqual([6, 6, 6, 6]);

    primer.dispose();
  });
});

// `registerStrokeDestination` is a forthcoming headless port on the existing `snapshot-timer.ts`.
// Accessed via `Reflect.get` (rather than a named import) so this file still type-checks and runs
// against the current baseline, where the export does not exist yet.
function registerStrokeDestination(
  copy?: (source: Uint8ClampedArray) => Uint8ClampedArray | undefined,
  invalidate?: () => void,
): void {
  const register = Reflect.get(snapshotTimerModule, 'registerStrokeDestination');
  if (typeof register !== 'function') {
    throw new Error('src/state/snapshot-timer.ts: registerStrokeDestination is not implemented yet');
  }
  register(copy, invalidate);
}

afterEach(() => {
  const register = Reflect.get(snapshotTimerModule, 'registerStrokeDestination');
  if (typeof register === 'function') register(undefined, undefined);
});

describe('registerStrokeDestination headless port on endStroke publication', () => {
  it('drops pre-copied bytes on a same-reference edit before a reentrant subscriber can consume them', () => {
    const { factory, workers } = makeWorkerFactory();
    const idle: IdleRequestCallback[] = [];
    vi.stubGlobal('Worker', function () { return factory(); });
    vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) => idle.push(callback));
    const state = useStore.getState;
    state().newDocument(2048, 2048, 'Revision invalidation');
    const source = activeLayer(state().doc)!.pixels!;
    const before = source.slice();
    let result: Uint8ClampedArray | undefined;
    const off = useStore.subscribe((next, previous) => {
      if (next.rev !== previous.rev) result = snapshotTimerModule.tryCopyStrokeDestination(source);
    });
    const flushIdle = () => {
      while (idle.length) idle.shift()!({ didTimeout: false, timeRemaining: () => 0 });
    };
    try {
      connectStrokeDestination(useStore, registerStrokeDestination);
      flushIdle();
      const [{ gen, byteLength }] = workers[0].sent;
      const buffer = new ArrayBuffer(byteLength);
      workers[0].worker.onmessage?.({ data: { gen, buffer } });
      flushIdle();
      expect(new Uint8ClampedArray(buffer)[5]).toBe(source[5]);
      source[5] = 127;
      state().commitEdit('In-place edit', state().doc.activeLayerId!, before);
      expect(result?.buffer).toBe(buffer);
      expect(result?.[5]).toBe(127);
    } finally {
      off();
      dispatchEvent(new Event('pagehide'));
      vi.unstubAllGlobals();
    }
  });

  function withPrecopiedLayer(check: (p: Uint8ClampedArray, scratch: Uint8ClampedArray) => void) {
    const { factory, workers } = makeWorkerFactory();
    const idle: IdleRequestCallback[] = [];
    vi.stubGlobal('Worker', function () { return factory(); });
    vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) => idle.push(callback));
    const store = useStore.getState();
    store.newDocument(2048, 2048, 'Out-of-stroke edit');
    store.setTool('brush');
    const p = activeLayer(useStore.getState().doc)!.pixels!;
    const flushIdle = () => {
      while (idle.length) idle.shift()!({ didTimeout: false, timeRemaining: () => 0 });
    };

    try {
      connectStrokeDestination(useStore, registerStrokeDestination);
      flushIdle();
      const [{ gen, byteLength }] = workers[0].sent;
      const buffer = new ArrayBuffer(byteLength);
      const scratch = new Uint8ClampedArray(buffer);
      scratch.fill(91, -4);
      workers[0].worker.onmessage?.({ data: { gen, buffer } });
      flushIdle();
      expect(scratch.slice(-4)).toEqual(p.slice(-4));

      check(p, scratch);
    } finally {
      dispatchEvent(new Event('pagehide'));
      vi.unstubAllGlobals();
    }
  }

  it('preserves an out-of-stroke tail fill after the idle pre-copy completes', () => {
    withPrecopiedLayer((p, scratch) => {
      const store = useStore.getState();
      const rev = store.rev;
      p.fill(200, -4);
      expect(useStore.getState().rev).toBe(rev);
      store.beginStroke({ x: 10, y: 10, pressure: 1, t: 0 });
      store.endStroke();

      const committed = activeLayer(useStore.getState().doc)!.pixels!;
      expect(committed.buffer).toBe(scratch.buffer);
      expect(Array.from(committed.slice(-4))).toEqual([200, 200, 200, 200]);
      expect(Object.getOwnPropertyDescriptor(p, 'fill')).toBeUndefined();
    });
  });

  it('endStroke preserves an indexed write when only the store rev changes after idle pre-copy', () => {
    withPrecopiedLayer((p, scratch) => {
      const { doc, rev, bump, beginStroke, endStroke } = useStore.getState();
      const index = p.length - 1;
      p[index] = 127;
      expect(scratch[index]).not.toBe(127);
      bump();
      expect(useStore.getState().rev).toBe(rev + 1);
      expect(useStore.getState().doc === doc).toBe(true);
      expect(activeLayer(doc)!.pixels === p).toBe(true);

      beginStroke({ x: 10, y: 10, pressure: 1, t: 0 });
      endStroke();

      const committed = activeLayer(useStore.getState().doc)!.pixels!;
      expect(committed.buffer).toBe(scratch.buffer);
      expect(committed[index]).toBe(127);
    });
  });

  it('endStroke uses the registered copy for the published pixels when it returns a buffer of matching dimensions', () => {
    const st = () => useStore.getState();
    st().newDocument(8, 8, 'prewarm-copy');
    st().setTool('brush');
    st().setBrush({ size: 2, tip: undefined, pressureSize: false, pressureOpacity: false });
    st().setPrimary({ r: 255, g: 0, b: 0, a: 255 });

    let calls = 0;
    let lastSource: Uint8ClampedArray | undefined;
    const sentinel = new Uint8ClampedArray(8 * 8 * 4);
    registerStrokeDestination((source) => {
      calls++;
      lastSource = source;
      sentinel.set(source);
      return sentinel;
    });

    st().beginStroke({ x: 2, y: 2, pressure: 1, t: 0 });
    st().endStroke();

    expect(calls).toBe(1);
    expect(lastSource).toBeInstanceOf(Uint8ClampedArray);
    const activeLayer = st().doc.layers.find((l) => l.id === st().doc.activeLayerId);
    expect(activeLayer?.pixels).toBe(sentinel);
    expect(activeLayer?.pixels?.some((v) => v !== 0)).toBe(true);
  });

  it('falls back to an independent slice for the published pixels when the registered copy returns undefined', () => {
    const st = () => useStore.getState();
    st().newDocument(8, 8, 'prewarm-fallback');
    st().setTool('brush');
    st().setBrush({ size: 2, tip: undefined, pressureSize: false, pressureOpacity: false });
    st().setPrimary({ r: 0, g: 255, b: 0, a: 255 });

    let calls = 0;
    registerStrokeDestination(() => {
      calls++;
      return undefined;
    });

    const layerId = st().doc.activeLayerId!;
    const before = st().doc.layers.find((l) => l.id === layerId)!.pixels!;

    st().beginStroke({ x: 2, y: 2, pressure: 1, t: 0 });
    st().endStroke();

    expect(calls).toBe(1);
    const after = st().doc.layers.find((l) => l.id === layerId)!.pixels!;
    expect(after).not.toBe(before);
    expect(after.some((v) => v !== 0)).toBe(true);

    st().undo();
    expect(st().doc.layers.find((l) => l.id === layerId)!.pixels).toEqual(before);
  });

  it('publishes independent pooled pixels through endStroke, undo and redo', () => {
    const st = useStore.getState;
    st().newDocument(8, 8, 'prewarm-replay');
    st().setTool('brush');
    st().setBrush({ size: 2, tip: undefined, pressureSize: false, pressureOpacity: false });
    st().setPrimary({ r: 255, g: 0, b: 0, a: 255 });
    const pixels = () => activeLayer(st().doc)!.pixels!;
    const original = pixels();
    original.set([11, 22, 33, 255], original.length - 4);
    const before = original.slice();
    const { factory, workers } = makeWorkerFactory();
    const primer = createScratchPrimer({ workerFactory: factory, poolSize: 2 });
    const copy = vi.fn(primer.takeIfReady);

    try {
      registerStrokeDestination(copy, primer.invalidateCopy);
      primer.prime(original.length);
      const { sent, worker } = workers[0];
      const slots = Array.from({ length: 3 }, () => new ArrayBuffer(original.length));
      const ready = (index: number) => worker.onmessage?.({ data: { gen: sent[index].gen, buffer: slots[index] } });
      ready(0);
      ready(1);
      expect(primer.precopy(original)).toBe(false);

      st().beginStroke({ x: 2, y: 2, pressure: 1, t: 0 });
      st().endStroke();
      const committed = pixels();
      expect(committed.buffer).toBe(slots[0]);
      expect(committed).not.toEqual(before);
      expect(committed.slice(-4)).toEqual(before.slice(-4));
      const painted = committed.slice();

      st().undo();
      const undone = pixels();
      expect(undone.buffer).toBe(slots[1]);
      expect(undone).toEqual(before);

      ready(2);
      st().redo();
      expect(pixels().buffer).toBe(slots[2]);
      expect(pixels()).toEqual(painted);
      expect(copy).toHaveBeenCalledTimes(3);
      expect(copy.mock.calls[0][0]).toBe(original);
      expect(copy.mock.calls[1][0]).toBe(committed);
      expect(copy.mock.calls[2][0]).toBe(undone);
      expect(original).toEqual(before);
      expect(committed).toEqual(painted);
      expect(undone).toEqual(before);
    } finally {
      registerStrokeDestination(undefined, undefined);
      primer.dispose();
    }
  });

  it('a raw pixel write outside the brush stroke lifecycle never invokes the registered stroke-destination copy', () => {
    const st = () => useStore.getState();
    st().newDocument(8, 8, 'raw-write');
    const layerId = st().doc.activeLayerId!;

    let calls = 0;
    registerStrokeDestination(() => {
      calls++;
      return undefined;
    });

    const raw = new Uint8ClampedArray(8 * 8 * 4);
    raw.fill(123);
    st().setLayerProps(layerId, { pixels: raw });

    expect(calls).toBe(0);
    expect(st().doc.layers.find((l) => l.id === layerId)?.pixels).toBe(raw);

    st().undo();
    expect(calls).toBe(0);
    expect(st().canUndo).toBe(false);
  });

  it('regression: the invalidate callback fires before every public frame-transition notification, even when an early subscriber reentrantly jumps frames A->B->A', () => {
    const st = () => useStore.getState();
    st().newDocument(8, 8, 'invalidate-order');
    st().addAnimFrame(); // frames: [A=0, B=1]
    st().gotoAnimFrame(0);

    const events: string[] = [];
    let invalidateCalls = 0;
    registerStrokeDestination(undefined, () => {
      invalidateCalls++;
      events.push(`invalidate:${invalidateCalls}`);
    });

    let jumped = false;
    const unsubscribe = useStore.subscribe(() => {
      // An early subscriber: it reads the current frame as soon as it is notified, then
      // reentrantly jumps straight back to A inside this very notification (A->B->A).
      events.push(`notify:frame=${st().timeline.currentIndex}`);
      if (!jumped) {
        jumped = true;
        st().gotoAnimFrame(0);
      }
    });

    try {
      st().gotoAnimFrame(1); // A -> B, reentrantly continuing B -> A inside the notification above.
    } finally {
      unsubscribe();
    }

    expect(st().timeline.currentIndex).toBe(0);

    // invalidate must precede the notification for both the A->B transition and the reentrant
    // B->A transition: the early subscriber can never observe a frame change before invalidation
    // for that same change has already run, so it can never consume a stale, pre-invalidation
    // ready slot.
    expect(events).toEqual([
      'invalidate:1',
      'notify:frame=1',
      'invalidate:2',
      'notify:frame=0',
    ]);
  });
});
