type PixelWriter = (this: Uint8ClampedArray, ...args: unknown[]) => unknown;

const mutationMethods = ['set', 'fill', 'copyWithin', 'reverse', 'sort'] as const;
const guards = new WeakMap<Uint8ClampedArray, {
  listeners: Set<() => void>;
  methods: ((detach?: boolean) => boolean)[];
}>();

/**
 * PaintLayer.pixels copy-on-write contract: outside a stroke, replace the array,
 * bump the store rev after an in-place edit, or invalidate the destination.
 * This guard is best-effort protection for set, fill, copyWithin, reverse and sort
 * on this array only. It cannot observe p[i] = v or writes through aliased views.
 * Each consumer can detach independently.
 */
export function watchPixelWrites(pixels: Uint8ClampedArray, onWrite: () => void) {
  let guard = guards.get(pixels);
  if (!guard) {
    const listeners = new Set<() => void>();
    const methods: ((detach?: boolean) => boolean)[] = [];
    for (const key of mutationMethods) {
      const descriptor = Object.getOwnPropertyDescriptor(pixels, key);
      const original = descriptor ? descriptor.value : pixels[key];
      if (typeof original !== 'function') continue;
      const write: PixelWriter = function (...args) {
        if (this === pixels) listeners.forEach(listener => listener());
        return Reflect.apply(original, this, args);
      };
      const installed = Reflect.defineProperty(pixels, key, descriptor
        ? { ...descriptor, value: write }
        : { value: write, configurable: true, writable: true });
      if (!installed) continue;
      methods.push((detach = false) => {
        if (Object.getOwnPropertyDescriptor(pixels, key)?.value !== write) return false;
        if (detach) {
          if (descriptor) Reflect.defineProperty(pixels, key, descriptor);
          else Reflect.deleteProperty(pixels, key);
        }
        return true;
      });
    }
    guard = { listeners, methods };
    guards.set(pixels, guard);
  }
  const { listeners, methods } = guard;
  listeners.add(onWrite);
  return {
    intact: () => methods.length === mutationMethods.length && methods.every(check => check()),
    detach() {
      if (!listeners.delete(onWrite) || listeners.size) return;
      guards.delete(pixels);
      methods.forEach(check => check(true));
    },
  };
}
