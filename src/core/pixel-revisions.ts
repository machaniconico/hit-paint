// Pixel buffers can be edited in place even when the layer is no longer active.
const revisions = new WeakMap<Uint8ClampedArray, number>();

export function pixelRevision(pixels: Uint8ClampedArray): number {
  return revisions.get(pixels) ?? 0;
}

export function markPixelsChanged(pixels: Uint8ClampedArray): void {
  revisions.set(pixels, pixelRevision(pixels) + 1);
}
