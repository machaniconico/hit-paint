import type { PaintRect as Rect, PaintTile, StrokePatch } from '../types/watercolor';
import type { BrushSettings, RGBA } from '../types';
import { copyMappedBuffer } from '../core/doc-ops';
import { clamp01 } from '../core/pixel-utils';
import { applyWatercolorEdge } from './pigment-mix';
import { TILE_SIZE, type TiledCoverageBuffer } from './tiled-coverage';

type Bytes = Uint8ClampedArray;
type Edge = NonNullable<BrushSettings['watercolorEdge']>;
type RGB = Pick<RGBA, 'r' | 'g' | 'b'>;
export type Deposit = RGB & { mix?: { fg: RGB; bg: RGB; weight: number } };

// Bounded live contribution lists. A long stroke can always use the CPU color planes.
export class Contributions {
  private indices: number[] = [];
  private colors: Deposit[] = [];
  private alphas: number[] = [];
  private entries = new Map<number, number[]>();
  overflow = false;

  private accumulated = 0;

  // Reuse the live contribution stream for CPU fallback and commit. Until
  // then the shader needs coverage and pigment inputs only, no RGB planes.
  accumulate(buf: TiledCoverageBuffer) {
    while (this.accumulated < this.indices.length) {
      const k = this.accumulated++;
      const c = this.colors[k];
      const a = this.alphas[k];
      buf.addColor(this.indices[k], c.r * a, c.g * a, c.b * a, a);
    }
  }

  add(i: number, color: Deposit, alpha: number, buf: TiledCoverageBuffer) {
    if (this.overflow || this.indices.length >= 262144) {
      this.accumulate(buf);
      this.overflow = true;
      this.indices = [];
      this.colors = [];
      this.alphas = [];
      this.entries.clear();
      return false;
    }
    this.indices.push(i);
    this.colors.push(color);
    this.alphas.push(alpha);
    return true;
  }

  // Group lazily, only if the browser actually requests a live mixing pass.
  private grouped = 0;
  prepare() {
    while (!this.overflow && this.grouped < this.indices.length) {
      const i = this.indices[this.grouped];
      const list = this.entries.get(i);
      if (!list) this.entries.set(i, [this.grouped]);
      else if (list.length >= 128) this.overflow = true;
      else list.push(this.grouped);
      this.grouped++;
    }
    return !this.overflow;
  }

  append(i: number, output: number[]) {
    const list = this.entries.get(i);
    if (!list) return 0;
    for (const index of list) {
      const { fg, bg, weight } = this.colors[index].mix!;
      output.push(fg.r, fg.g, fg.b, weight, bg.r, bg.g, bg.b, this.alphas[index]);
    }
    return list.length;
  }
}

export class WatercolorTiles {
  contributions = new Contributions();
  // Half-open byte runs for the last commit. Bound metadata for dense strokes.
  changes?: { start: number; end: number }[];

  constructor(private buf: TiledCoverageBuffer, private opacity: number, private offset: RGB,
    private edge?: Edge, private erase = false, private stamped?: () => TiledCoverageBuffer | undefined) {}

  private valid(target: Bytes, selection?: Bytes | null) {
    return target.length === this.buf.length * 4 && (selection == null || selection.length === this.buf.length);
  }

  private regions(visit: (r: Rect) => void, bounds?: Rect) {
    const { width, height } = this.buf;
    // Use the sparse snapshot only for tile locations. Pixel values always come from live coverage.
    const blockSource = bounds && this.buf.isDense() ? this.stamped?.() ?? this.buf : this.buf;
    blockSource.forEachCoverageBlock((_, bx, by, w, h) => {
      const right = Math.min(bx + w, bounds ? bounds.x + bounds.width : width);
      const bottom = Math.min(by + h, bounds ? bounds.y + bounds.height : height);
      for (let y = Math.max(by, bounds?.y ?? 0); y < bottom; y += TILE_SIZE) {
        for (let x = Math.max(bx, bounds?.x ?? 0); x < right; x += TILE_SIZE) {
          visit({ x, y, width: Math.min(TILE_SIZE, right - x), height: Math.min(TILE_SIZE, bottom - y) });
        }
      }
    });
  }

  private ink(rect: Rect, color: RGB, pad: number) {
    const { buf, offset } = this;
    const width = rect.width + 2 * pad;
    const height = rect.height + 2 * pad;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      const py = rect.y + y - pad;
      if (py < 0 || py >= buf.height) continue;
      for (let x = 0; x < width; x++) {
        const px = rect.x + x - pad;
        if (px < 0 || px >= buf.width) continue;
        const i = py * buf.width + px;
        const alpha = buf.get(i) * this.opacity;
        if (!(alpha > 0)) continue;
        const j = (y * width + x) * 4;
        data[j + 3] = alpha * 255;
        if (x < pad || y < pad || x >= width - pad || y >= height - pad) continue;
        const w = buf.get(i, 4);
        data[j] = w ? buf.get(i, 1) / w + offset.r : color.r;
        data[j + 1] = w ? buf.get(i, 2) / w + offset.g : color.g;
        data[j + 2] = w ? buf.get(i, 3) / w + offset.b : color.b;
      }
    }
    return data;
  }

  gpuTiles(target: Bytes, color: RGB, selection?: Bytes | null, bounds?: Rect): PaintTile[] | null {
    if (!this.valid(target, selection) || !this.contributions.prepare()) return null;
    const tiles: PaintTile[] = [];
    this.regions(rect => {
      if (tiles.length > 128) return;
      const { x, y, width, height } = rect;
      const inputs = new Float32Array(width * height * 4);
      const values: number[] = [];
      for (let p = 0; p < width * height; p++) {
        const i = (y + Math.floor(p / width)) * this.buf.width + x + p % width;
        inputs[p * 4] = clamp01(this.buf.get(i) * this.opacity);
        inputs[p * 4 + 1] = selection ? selection[i] / 255 : 1;
        inputs[p * 4 + 2] = values.length / 4;
        inputs[p * 4 + 3] = this.contributions.append(i, values);
      }
      tiles.push({ ...rect, inputs, contributions: Float32Array.from(values), edge: this.edge,
        destination: this.crop(target, rect), ink: this.ink(rect, color, this.edge?.rangePx ?? 0) });
    }, bounds);
    return tiles.length > 128 ? null : tiles;
  }

  private crop(target: Bytes, r: Rect) {
    return copyMappedBuffer(target, this.buf.width, this.buf.height, r.width, r.height, 4, -r.x, -r.y);
  }

  // Either composite directly into the destination or emit independent local replacements.
  evaluate(target: Bytes, color: RGB, selection?: Bytes | null, emit?: (patch: StrokePatch) => void,
    bounds?: Rect, stamps?: Rect) {
    if (!this.valid(target, selection)) return false;
    this.contributions.accumulate(this.buf);
    let changed = false;
    if (!emit) this.changes = [];
    this.regions(rect => {
      const { x, y, width, height } = rect;
      const edge = stamps && this.edge && x < stamps.x + stamps.width && x + width > stamps.x
        && y < stamps.y + stamps.height && y + height > stamps.y ? this.edge : undefined;
      const pad = edge?.rangePx ?? 0;
      const stride = width + 2 * pad;
      const raw = this.ink(rect, color, pad);
      const rim = edge ? applyWatercolorEdge(raw, stride, height + 2 * pad, edge) : raw;
      const out = emit ? this.crop(target, rect) : target;
      for (let row = 0; row < height; row++) {
        for (let col = 0; col < width; col++) {
          const i = (y + row) * this.buf.width + x + col;
          let sa = clamp01(this.buf.get(i) * this.opacity);
          if (!(sa > 0)) continue;
          const j = ((row + pad) * stride + col + pad) * 4;
          const ink = stamps && x + col >= stamps.x && x + col < stamps.x + stamps.width
            && y + row >= stamps.y && y + row < stamps.y + stamps.height ? rim : raw;
          if (ink[j + 3] !== raw[j + 3]) sa = ink[j + 3] / 255;
          if (selection) sa *= selection[i] / 255;
          if (!(sa > 0)) continue;
          const o = (emit ? row * width + col : i) * 4;
          const weight = !edge?.darkness && this.buf.get(i, 4);
          const da = out[o + 3] / 255;
          const kept = da * (1 - sa);
          const alpha = sa + kept;
          let differs = false;
          for (let c = this.erase ? 3 : 0; c < 4; c++) {
            const before = out[o + c];
            if (c === 3) out[o + c] = this.erase ? before * (1 - sa) : alpha * 255;
            else {
              // With no darkening, preserve the original float contribution
              // and the dry brush's order of operations through source-over.
              const offset = c === 0 ? this.offset.r : c === 1 ? this.offset.g : this.offset.b;
              const channel = weight ? this.buf.get(i, c + 1) / weight + offset : ink[j + c];
              out[o + c] = (channel * sa + before * da * (1 - sa)) / alpha;
            }
            if (before !== out[o + c]) differs = true;
          }
          if (!differs || emit) continue;
          changed = true;
          if (this.changes) {
            const last = this.changes[this.changes.length - 1];
            if (last?.end === o) last.end += 4;
            else if (this.changes.length < 16384) this.changes.push({ start: o, end: o + 4 });
            else this.changes = undefined;
          }
        }
      }
      emit?.({ ...rect, data: out });
    }, bounds);
    return changed;
  }

  replacement(target: Bytes, color: RGB, selection: Bytes | null | undefined, rect: Rect): StrokePatch {
    if (!this.valid(target, selection)) return { x: 0, y: 0, width: 0, height: 0, data: new Uint8ClampedArray() };
    const data = this.crop(target, rect);
    this.evaluate(target, color, selection, patch => {
      for (let row = 0; row < patch.height; row++) {
        const start = row * patch.width * 4;
        data.set(patch.data.subarray(start, start + patch.width * 4),
          ((row + patch.y - rect.y) * rect.width + patch.x - rect.x) * 4);
      }
    }, rect, rect);
    return { ...rect, data };
  }
}
