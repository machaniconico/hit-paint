import type { Point } from './marquee';
import { featherSelection } from './selection-core';

// A stroke accumulates connected regions. Re-entering a region costs one lookup.
export class QuickSelect {
  readonly mask: Uint8ClampedArray;
  private queue: Int32Array;
  private last?: Point;

  constructor(private pixels: Uint8ClampedArray, readonly width: number, readonly height: number,
    private radius: number) {
    this.mask = new Uint8ClampedArray(width * height);
    this.queue = new Int32Array(this.mask.length);
  }

  drag(point: Point) {
    const start = this.last ?? point;
    const steps = Math.max(1, Math.ceil(Math.hypot(point.x-start.x, point.y-start.y) / Math.max(1, this.radius / 2)));
    for (let n = 1; n <= steps; n++) {
      this.grow(Math.floor(start.x + (point.x-start.x)*n/steps), Math.floor(start.y + (point.y-start.y)*n/steps));
    }
    this.last = point;
  }

  private grow(x: number, y: number) {
    const { width, height, pixels, mask, queue, radius } = this;
    const seed = y * width + x;
    if (x < 0 || x >= width || y < 0 || y >= height || mask[seed]) return;
    function diff(i: number, j: number) {
      i *= 4;
      j *= 4;
      return Math.max(Math.abs(pixels[i]-pixels[j]), Math.abs(pixels[i+1]-pixels[j+1]),
        Math.abs(pixels[i+2]-pixels[j+2]), Math.abs(pixels[i+3]-pixels[j+3]));
    }
    // Robust local RMS: exclude the far side of a strong boundary from the sample.
    let sum = 0, count = 0;
    for (let v = Math.max(0, Math.ceil(y-radius)); v <= Math.min(height-1, y+radius); v++) {
      for (let u = Math.max(0, Math.ceil(x-radius)); u <= Math.min(width-1, x+radius); u++) {
        if ((u-x)**2 + (v-y)**2 > radius**2) continue;
        const delta = diff(seed, v*width+u);
        if (delta <= 64) { sum += delta*delta; count++; }
      }
    }
    const tolerance = Math.min(72, 14 + 2 * Math.sqrt(sum / count));
    const gradient = Math.min(36, tolerance * .8);
    let tail = 0;
    function visit(i: number, from: number) {
      if (mask[i] || diff(i, seed) > tolerance || diff(i, from) > gradient) return;
      mask[i] = 255;
      queue[tail++] = i;
    }
    visit(seed, seed);
    for (let head = 0; head < tail; head++) {
      const i = queue[head];
      if (i % width) visit(i-1, i);
      if (i % width < width-1) visit(i+1, i);
      if (i >= width) visit(i-width, i);
      if (i + width < mask.length) visit(i+width, i);
    }
  }

  finish(feather: number, antiAlias: boolean) {
    const { width, height, mask } = this;
    const selection = { width, height, mask };
    return feather || antiAlias ? featherSelection(selection, feather || 1) : selection;
  }
}
