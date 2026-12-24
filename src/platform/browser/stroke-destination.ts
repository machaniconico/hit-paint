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
const bufferOf = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const brandOf = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;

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
}: {
  workerFactory: () => WorkerPort;
  minBytes?: number;
  maxBytes?: number;
}) {
  let worker: WorkerPort | undefined;
  let disposed = false;
  let generation = 0;
  let desiredBytes = 0;
  let pending: { gen: number; byteLength: number } | undefined;
  let ready: ArrayBuffer | undefined;

  function dispose(): void {
    disposed = true;
    pending = undefined;
    ready = undefined;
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
    ready = data.buffer;
  }

  function request(): void {
    if (disposed || !desiredBytes || pending || ready) return;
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
    ready = undefined;
    // Keep the request until its reply arrives, even when its result is obsolete.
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
    takeIfReady(source: Uint8ClampedArray): Uint8ClampedArray | undefined {
      if (!ready || !usesNativeSlice(source) || ready.byteLength !== byteLengthOf.call(source)) return undefined;
      const pixels = new Uint8ClampedArray(ready);
      nativeSet.call(pixels, source);
      ready = undefined;
      return pixels;
    },
    invalidate,
    dispose,
  };
}

export function connectStrokeDestination(
  getDimensions: () => { width: number; height: number },
  register: (
    copy?: (source: Uint8ClampedArray) => Uint8ClampedArray | undefined,
    invalidate?: () => void,
  ) => void,
): void {
  const primer = createScratchPrimer({
    workerFactory: () => new Worker(new URL('./stroke-destination-worker.ts', import.meta.url), { type: 'module' }),
    minBytes: 16 * 1024 * 1024,
  });
  let scheduled = false;
  let active = true;

  function schedulePrime(): void {
    if (scheduled || !active) return;
    scheduled = true;
    const prime = () => {
      scheduled = false;
      if (!active) return;
      const { width, height } = getDimensions();
      primer.prime(width * height * 4);
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(prime);
    else setTimeout(prime, 0);
  }

  register((source) => {
    const pixels = primer.takeIfReady(source);
    if (pixels) schedulePrime();
    return pixels;
  }, () => {
    primer.invalidate();
    schedulePrime();
  });
  addEventListener('pagehide', () => {
    active = false;
    register();
    primer.dispose();
  }, { once: true });
  schedulePrime();
}
