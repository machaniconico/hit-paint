import type { Point } from './marquee';
import { PolygonalLasso, distance } from './polygonal-lasso';

export function sobel(pixels: Uint8ClampedArray, width: number, height: number) {
  const edge = new Uint8ClampedArray(width * height);
  const gray = new Uint8ClampedArray(edge.length);
  const alpha = new Uint8ClampedArray(edge.length);
  for (let i = 0; i < gray.length; i++) {
    const j = i * 4;
    alpha[i] = pixels[j + 3];
    gray[i] = (.213 * pixels[j] + .715 * pixels[j + 1] + .072 * pixels[j + 2]) * pixels[j + 3] / 255;
  }
  // A black stroke on transparency has no luminance gradient, but a strong alpha edge.
  function magnitude(channel: Uint8ClampedArray, i: number) {
    const a = i - width, b = i + width;
    const dx = channel[a+1] - channel[a-1] + 2 * (channel[i+1] - channel[i-1]) + channel[b+1] - channel[b-1];
    const dy = channel[b-1] - channel[a-1] + 2 * (channel[b] - channel[a]) + channel[b+1] - channel[a+1];
    return Math.hypot(dx, dy) / 4;
  }
  for (let y = 1; y < height - 1; y++) {
    for (let i = y * width + 1; i < (y + 1) * width - 1; i++) {
      edge[i] = Math.max(magnitude(gray, i), magnitude(alpha, i));
    }
  }
  return edge;
}

export class MagneticLasso extends PolygonalLasso {
  private edges?: Uint8ClampedArray;
  constructor(private pixels: Uint8ClampedArray, private width: number, private height: number,
    private radius: number, private contrast: number, private interval: number) { super(); }

  snap(p: Point) {
    const edges = this.edges ??= sobel(this.pixels, this.width, this.height);
    let best = p, strength = 0, nearest = Infinity;
    const r = this.radius;
    for (let y = Math.max(0, Math.ceil(p.y-r)); y <= Math.min(this.height-1, p.y+r); y++) {
      for (let x = Math.max(0, Math.ceil(p.x-r)); x <= Math.min(this.width-1, p.x+r); x++) {
        const v = edges[y * this.width + x];
        const d = (p.x-x)**2 + (p.y-y)**2;
        if (d > r*r || !v || v < this.contrast * 2.55) continue;
        if (v > strength || (v === strength && d < nearest)) {
          best = { x, y };
          strength = v;
          nearest = d;
        }
      }
    }
    return best;
  }

  override move(point: Point) {
    const last = this.vertices[this.vertices.length - 1];
    this.cursor = this.snap(point);
    if (last && distance(last, this.cursor) >= this.interval) this.vertices.push(this.cursor);
  }
}
