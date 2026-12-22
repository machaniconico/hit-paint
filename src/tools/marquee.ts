import { featherSelection, lassoSelection } from './selection-core';

type MaskOptions = { antiAlias?: boolean; feather?: number };

function finish(mask: Uint8ClampedArray, width: number, height: number, options: MaskOptions) {
  return options.feather ? featherSelection({ mask, width, height }, options.feather).mask : mask;
}

export type RectMaskBounds = {
  x: number;
  y: number;
  rw: number;
  rh: number;
};

export type EllipseMaskBounds = {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
};

export type Point = {
  x: number;
  y: number;
};

function makeMask(width: number, height: number): Uint8ClampedArray {
  return new Uint8ClampedArray(width * height);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function rectMask(width: number, height: number, bounds: RectMaskBounds, options: MaskOptions = {}): Uint8ClampedArray {
  const mask = makeMask(width, height);
  const { x, y, rw, rh } = bounds;
  if (rw <= 0 || rh <= 0) return mask;

  const left = clamp(Math.floor(x), 0, width);
  const top = clamp(Math.floor(y), 0, height);
  const right = clamp(Math.ceil(x + rw), 0, width);
  const bottom = clamp(Math.ceil(y + rh), 0, height);
  if (left >= right || top >= bottom) return mask;

  for (let py = top; py < bottom; py++) {
    const row = py * width;
    for (let px = left; px < right; px++) {
      mask[row + px] = 255;
    }
  }

  return finish(mask, width, height, options);
}

export function ellipseMask(width: number, height: number, bounds: EllipseMaskBounds, options: MaskOptions = {}): Uint8ClampedArray {
  const mask = makeMask(width, height);
  const { cx, cy, rx, ry } = bounds;
  if (rx <= 0 || ry <= 0) return mask;

  if (options.antiAlias) {
    for (let y = Math.max(0, Math.floor(cy - ry)); y < Math.min(height, cy + ry); y++) {
      for (let x = Math.max(0, Math.floor(cx - rx)); x < Math.min(width, cx + rx); x++) {
        let hits = 0;
        for (let sy = 0.125; sy < 1; sy += 0.25)
          for (let sx = 0.125; sx < 1; sx += 0.25)
            if (((x + sx - cx) / rx) ** 2 + ((y + sy - cy) / ry) ** 2 <= 1) hits++;
        mask[y * width + x] = hits * 255 / 16;
      }
    }
    return finish(mask, width, height, options);
  }

  const left = clamp(Math.ceil(cx - rx), 0, width);
  const top = clamp(Math.ceil(cy - ry), 0, height);
  const right = clamp(Math.floor(cx + rx) + 1, 0, width);
  const bottom = clamp(Math.floor(cy + ry) + 1, 0, height);
  if (left >= right || top >= bottom) return mask;

  const invRx = 1 / rx;
  const invRy = 1 / ry;

  for (let py = top; py < bottom; py++) {
    const dy = (py - cy) * invRy;
    const dy2 = dy * dy;
    const row = py * width;
    for (let px = left; px < right; px++) {
      const dx = (px - cx) * invRx;
      if (dx * dx + dy2 <= 1) {
        mask[row + px] = 255;
      }
    }
  }

  return finish(mask, width, height, options);
}

function pointInPolygon(x: number, y: number, points: Point[]): boolean {
  let inside = false;

  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i];
    const b = points[j];
    if (pointOnSegment(x, y, a, b)) return true;

    const crosses = (a.y > y) !== (b.y > y);
    if (!crosses) continue;

    const xAtY = ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x;
    if (x < xAtY) inside = !inside;
  }

  return inside;
}

function pointOnSegment(x: number, y: number, a: Point, b: Point): boolean {
  const cross = (x - a.x) * (b.y - a.y) - (y - a.y) * (b.x - a.x);
  if (Math.abs(cross) > 1e-9) return false;

  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  return x >= minX && x <= maxX && y >= minY && y <= maxY;
}

export function polygonMask(width: number, height: number, points: Point[], options: MaskOptions = {}): Uint8ClampedArray {
  const mask = makeMask(width, height);
  if (points.length < 3) return mask;

  if (options.antiAlias) {
    // The scan converter samples integer x and half-integer y.
    for (const dx of [0.25, 0.75]) {
      for (const dy of [-0.25, 0.25]) {
        const shifted = points.map(({ x, y }) => ({ x: x - dx, y: y - dy }));
        const sample = lassoSelection(width, height, shifted);
        for (let i = 0; i < mask.length; i++) if (sample.mask[i]) mask[i] += 64;
      }
    }
    return finish(mask, width, height, options);
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const point of points) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }

  const left = clamp(Math.floor(minX), 0, width);
  const top = clamp(Math.floor(minY), 0, height);
  const right = clamp(Math.ceil(maxX), 0, width);
  const bottom = clamp(Math.ceil(maxY), 0, height);
  if (left >= right || top >= bottom) return mask;

  for (let py = top; py < bottom; py++) {
    const row = py * width;
    for (let px = left; px < right; px++) {
      if (pointInPolygon(px, py, points)) {
        mask[row + px] = 255;
      }
    }
  }

  return finish(mask, width, height, options);
}

export function singleRowMask(width: number, height: number, y: number) {
  return rectMask(width, height, { x: 0, y: Math.floor(y), rw: width, rh: 1 });
}

export function singleColMask(width: number, height: number, x: number) {
  return rectMask(width, height, { x: Math.floor(x), y: 0, rw: 1, rh: height });
}
