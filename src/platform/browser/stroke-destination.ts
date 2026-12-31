import { activeLayer } from '../../core/document';
import { watchPixelWrites } from '../../core/pixel-write-guard';
import type { PaintDocument } from '../../types';

type WorkerPort = Pick<Worker, 'onmessage' | 'onerror' | 'onmessageerror' | 'postMessage' | 'terminate'>;

const typedArrayPrototype = Object.getPrototypeOf(Uint8ClampedArray.prototype);
const typedArrayConstructor = Object.getPrototypeOf(Uint8ClampedArray);
const nativeSlice = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'slice')?.value;
const nativeSet = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'set')?.value;
const nativeSpecies = Object.getOwnPropertyDescriptor(typedArrayConstructor, Symbol.species)?.get;
const nativeSliceSource = /^function\s+slice\s*\(\s*\)\s*\{\s*\[native code\]\s*\}$/;
const nativeSpeciesSource = /^function\s+(?:get\s+)?\[Symbol\.species\]\s*\(\s*\)\s*\{\s*\[native code\]\s*\}$/;
const nativeSetSource = /^function\s+set\s*\(\s*\)\s*\{\s*\[native code\]\s*\}$/;
const nativeCopy = nativeSpecies && typeof nativeSet === 'function' && typeof nativeSlice === 'function'
  && nativeSpeciesSource.test(Function.prototype.toString.call(nativeSpecies))
  && nativeSliceSource.test(Function.prototype.toString.call(nativeSlice))
  && nativeSetSource.test(Function.prototype.toString.call(nativeSet));
const byteLengthOf = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const byteOffsetOf = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset')!.get!;
const bufferOf = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const brandOf = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const isResizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'resizable')?.get;
const PRECOPY_CHUNK_BYTES = 4 * 1024 * 1024;

function ordinaryBufferLength(buffer: unknown): number | undefined {
  try {
    const length = arrayBufferLength.call(buffer);
    return Object.getPrototypeOf(buffer) === ArrayBuffer.prototype ? length : undefined;
  } catch {
    return undefined;
  }
}

function usesNativeSlice(source: Uint8ClampedArray): boolean {
  const constructor = Uint8ClampedArray;
  const prototype = constructor.prototype;
  return nativeCopy === true
    && ArrayBuffer.isView(source)
    && brandOf.call(source) === 'Uint8ClampedArray'
    && Object.getPrototypeOf(source) === prototype
    && !Object.getOwnPropertyDescriptor(source, 'slice')
    && !Object.getOwnPropertyDescriptor(source, 'constructor')
    && !Object.getOwnPropertyDescriptor(prototype, 'slice')
    && Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value === constructor
    && Object.getPrototypeOf(prototype) === typedArrayPrototype
    && Object.getOwnPropertyDescriptor(typedArrayPrototype, 'slice')?.value === nativeSlice
    && Object.getPrototypeOf(constructor) === typedArrayConstructor
    && !Object.getOwnPropertyDescriptor(constructor, Symbol.species)
    && Object.getOwnPropertyDescriptor(typedArrayConstructor, Symbol.species)?.get === nativeSpecies
    && ordinaryBufferLength(bufferOf.call(source)) !== undefined;
}

export function createScratchPrimer({
  workerFactory,
  minBytes = 1,
  maxBytes = 64 * 1024 * 1024,
  poolSize = 1,
  onReady,
}: {
  workerFactory: () => WorkerPort;
  minBytes?: number;
  maxBytes?: number;
  poolSize?: number;
  onReady?: () => void;
}) {
  const maxPool = Number.isInteger(poolSize) && poolSize >= 1 ? Math.min(poolSize, 4) : 1;
  let worker: WorkerPort | undefined;
  let disposed = false;
  let generation = 0;
  let desiredBytes = 0;
  let pending: { gen: number; byteLength: number } | undefined;
  const readyQueue: Uint8ClampedArray[] = [];
  let copiedSource: Uint8ClampedArray | undefined;
  let copiedBytes = 0;
  let writeGuard: ReturnType<typeof watchPixelWrites> | undefined;

  function invalidateCopy(): void {
    writeGuard?.detach();
    writeGuard = undefined;
    copiedSource = undefined;
    copiedBytes = 0;
  }

  function dispose(): void {
    disposed = true;
    pending = undefined;
    readyQueue.length = 0;
    invalidateCopy();
    worker?.terminate();
    worker = undefined;
  }

  function receive({ data }: MessageEvent): void {
    if (!pending || data?.gen !== pending.gen) return;
    const { gen, byteLength } = pending;
    pending = undefined;
    if (gen !== generation) {
      request();
      return;
    }
    if (ordinaryBufferLength(data.buffer) !== byteLength) {
      dispose();
      return;
    }
    readyQueue.push(new Uint8ClampedArray(data.buffer));
    onReady?.();
    if (readyQueue.length < maxPool) request();
  }

  function request(): void {
    if (disposed || !desiredBytes || pending || readyQueue.length >= maxPool) return;
    try {
      if (!worker) {
        worker = workerFactory();
        worker.onmessage = receive;
        worker.onerror = dispose;
        worker.onmessageerror = dispose;
      }
      pending = { gen: ++generation, byteLength: desiredBytes };
      worker.postMessage(pending);
    } catch {
      dispose();
    }
  }

  function invalidate(): void {
    generation++;
    desiredBytes = 0;
    readyQueue.length = 0;
    invalidateCopy();
    // Keep the request until its reply arrives, even when its result is obsolete.
  }

  function copyRange(pixels: Uint8ClampedArray, source: Uint8ClampedArray, start: number, end: number): void {
    // Use intrinsic accessors so even a source with its own subarray or buffer property
    // is read exactly as native slice would read it.
    const bytes = new Uint8ClampedArray(bufferOf.call(source), byteOffsetOf.call(source) + start, end - start);
    nativeSet.call(pixels, bytes, start);
  }

  return {
    prime(byteLength: number): void {
      const size = Number.isSafeInteger(byteLength) && byteLength >= minBytes && byteLength <= maxBytes
        ? byteLength : 0;
      if (size !== desiredBytes) {
        invalidate();
        desiredBytes = size;
      }
      request();
    },
    // Returns whether there is more work for another idle slice.
    precopy(source: Uint8ClampedArray): boolean {
      if (source !== copiedSource) invalidateCopy();
      const ready = readyQueue[0];
      if (!ready || !usesNativeSlice(source) || ready.length !== byteLengthOf.call(source)
        || isResizable?.call(bufferOf.call(source))) {
        invalidateCopy();
        return false;
      }
      writeGuard ??= watchPixelWrites(source, invalidateCopy);
      if (!writeGuard.intact()) {
        invalidateCopy();
        return false;
      }
      if (copiedBytes === ready.length) return false;
      const end = Math.min(ready.length, copiedBytes + PRECOPY_CHUNK_BYTES);
      copyRange(ready, source, copiedBytes, end);
      copiedSource = source;
      copiedBytes = end;
      return end < ready.length;
    },
    takeIfReady(source: Uint8ClampedArray): Uint8ClampedArray | undefined {
      const head = readyQueue[0];
      if (!head || !usesNativeSlice(source) || head.length !== byteLengthOf.call(source)) {
        invalidateCopy();
        return undefined;
      }
      if (source !== copiedSource || !writeGuard?.intact()) invalidateCopy();
      const pixels = readyQueue.shift()!;
      if (!copiedBytes) nativeSet.call(pixels, source);
      else if (copiedBytes < pixels.length) copyRange(pixels, source, copiedBytes, pixels.length);
      invalidateCopy();
      request();
      return pixels;
    },
    invalidateCopy,
    invalidate,
    dispose,
  };
}

interface StrokeDestinationSource {
  getState(): { doc: PaintDocument; rev: number };
  subscribe(listener: () => void): () => void;
}

export function connectStrokeDestination(
  store: StrokeDestinationSource,
  register: (
    copy?: (source: Uint8ClampedArray) => Uint8ClampedArray | undefined,
    invalidate?: () => void,
  ) => void,
): void {
  const primer = createScratchPrimer({
    workerFactory: () => new Worker(new URL('./stroke-destination-worker.ts', import.meta.url), { type: 'module' }),
    minBytes: 16 * 1024 * 1024,
    poolSize: 2,
    onReady: schedulePrime,
  });
  let preparedDoc: PaintDocument | undefined;
  let preparedRev: number | undefined;
  let source: Uint8ClampedArray | undefined;
  let scheduled = false;
  let active = true;

  // Idle copies rely on the PaintLayer.pixels copy-on-write contract. Outside a
  // stroke, edits must bump store rev, replace the array or invalidate the destination
  // before reuse. watchPixelWrites is a best-effort fallback for set, fill, copyWithin,
  // reverse and sort. Indexed writes (p[i] = v) and aliased views bypass it.
  function refreshSource(): boolean {
    const { doc, rev } = store.getState();
    const layer = activeLayer(doc);
    const pixels = layer?.kind === 'raster' ? layer.pixels : undefined;
    if (preparedDoc === doc && preparedRev === rev && source === pixels) return false;
    preparedDoc = doc;
    preparedRev = rev;
    source = pixels;
    primer.invalidateCopy();
    return true;
  }

  function invalidateCopy(): void {
    primer.invalidateCopy();
    schedulePrime();
  }

  function schedulePrime(): void {
    if (scheduled || !active) return;
    scheduled = true;
    const prime = (deadline?: IdleDeadline) => {
      scheduled = false;
      if (!active) return;
      refreshSource();
      primer.prime(source?.byteLength ?? 0);
      if (!source) return;
      const stop = performance.now() + 4;
      while (primer.precopy(source)) {
        if (!deadline || deadline.timeRemaining() < 1 || performance.now() >= stop) {
          schedulePrime();
          break;
        }
      }
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(prime);
    else setTimeout(prime, 0);
  }

  register((pixels) => {
    // An earlier, reentrant store subscriber can commit before our listener runs.
    const changed = refreshSource();
    const destination = primer.takeIfReady(pixels);
    if (changed || destination) schedulePrime();
    return destination;
  }, invalidateCopy);
  const unsubscribe = store.subscribe(() => {
    if (refreshSource()) schedulePrime();
  });
  addEventListener('pagehide', () => {
    active = false;
    unsubscribe();
    register();
    primer.dispose();
  }, { once: true });
  schedulePrime();
}
