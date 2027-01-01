import { clamp01 } from '../core/pixel-utils';
import type { BrushSettings, PointerSample } from '../types';
import { ribbonOffset, visitRibbonSegment } from './pigment-mix';
import type { Ribbon } from './normalize-brush-textures';
import type { ContributionMapper } from './paper-texture';
import { mirrorPointsWithMeta, type SymmetryConfig } from './symmetry';
import { TiledCoverageBuffer, TILE_SIZE } from './tiled-coverage';

const BOUNDARY_EPS = 1e-9;
const MAX_RADIAL_SLICES = 256;

interface Tile {
  claims: Uint32Array;
  claimRgb?: Uint32Array;
  symmetry?: {
    copyClaims: (Uint32Array | undefined)[];
    claimS: Float64Array;
    claimA: Float32Array;
    ownerPos?: Map<number, number>;
  };
  maxArc: number;
  owners?: number[]; // triples of local pixel, arc and original Float32 alpha
}
type Vertex = { x: number; y: number; half: number; flow: number };
type Direction = { x: number; y: number };
type ToCanonical = (px: number, py: number) => Direction;
type CanonicalTransform = { ref: number; toCanonical: ToCanonical };

function radialSlices(cfg: SymmetryConfig): number {
  return Number.isFinite(cfg.slices) ? Math.min(MAX_RADIAL_SLICES, Math.max(2, Math.floor(cfg.slices!))) : 6;
}

// Only rotations by multiples of 90 degrees can reuse a reference slice's pixel grid.
function radialReferenceCount(slices: number): number {
  if (slices % 4 === 0) return slices / 4;
  if (slices % 2 === 0) return slices / 2;
  return slices;
}

function canonicalTransforms(cfg: SymmetryConfig): (CanonicalTransform | undefined)[] {
  if (cfg.mode === 'none') return [undefined];
  const { centerX: cx, centerY: cy } = cfg;
  const horizontal: CanonicalTransform = { ref: 0, toCanonical: (x, y) => ({ x: 2 * cx - x, y }) };
  const vertical: CanonicalTransform = { ref: 0, toCanonical: (x, y) => ({ x, y: 2 * cy - y }) };
  const opposite: ToCanonical = (x, y) => ({ x: 2 * cx - x, y: 2 * cy - y });
  switch (cfg.mode) {
    case 'horizontal': return [undefined, horizontal];
    case 'vertical': return [undefined, vertical];
    case 'both': return [undefined, horizontal, vertical, { ref: 0, toCanonical: opposite }];
    case 'radial': {
      const slices = radialSlices(cfg);
      const refs = radialReferenceCount(slices);
      const transforms = new Array<CanonicalTransform | undefined>(slices).fill(undefined);
      const inverse90: ToCanonical = (x, y) => ({ x: cx + (y - cy), y: cy - (x - cx) });
      const inverse270: ToCanonical = (x, y) => ({ x: cx - (y - cy), y: cy + (x - cx) });
      for (let ref = 0; ref < refs; ref++) {
        if (slices % 2 === 0) transforms[ref + slices / 2] = { ref, toCanonical: opposite };
        if (slices % 4 === 0) {
          transforms[ref + refs] = { ref, toCanonical: inverse90 };
          transforms[ref + 3 * refs] = { ref, toCanonical: inverse270 };
        }
      }
      return transforms;
    }
  }
}

function mirrorRibbonPoints(x: number, y: number, cfg: SymmetryConfig) {
  if (cfg.mode !== 'radial') return mirrorPointsWithMeta(x, y, cfg);

  const slices = radialSlices(cfg);
  const refs = radialReferenceCount(slices);
  const dx = x - cfg.centerX;
  const dy = y - cfg.centerY;
  const points = [{ x, y, flip: false }];
  const rotate = (cos: number, sin: number) => ({
    x: cfg.centerX + dx * cos - dy * sin,
    y: cfg.centerY + dx * sin + dy * cos,
    flip: false,
  });
  // Rotate the same coefficients exactly so the bounds follow the canonical samples.
  for (let ref = 0; ref < refs; ref++) {
    const angle = (Math.PI * 2 * ref) / slices;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    if (ref !== 0) points[ref] = rotate(cos, sin);
    if (slices % 2 === 0) points[ref + slices / 2] = rotate(-cos, -sin);
    if (slices % 4 === 0) {
      points[ref + refs] = rotate(-sin, cos);
      points[ref + 3 * refs] = rotate(sin, -cos);
    }
  }
  return points;
}

export class RibbonStroke {
  private tiles = new Map<number, Tile>();
  private arc = 0;
  private previous?: Vertex;
  private tangents: Direction[] = [];
  private tap = new Set<number>();
  private visible = 0;
  private liveEntry = false;
  private pendingEntry: number[] = []; // triples of pixel index, arc and untapered alpha
  private pendingIndex?: Map<number, number>;
  private readonly pendingVisible = new Set<number>();
  private readonly symmetric: boolean;
  private readonly repeat: number;
  private readonly cols: number;
  private readonly transforms?: (CanonicalTransform | undefined)[];
  // Only mutable compatibility callers need a second copy of our own deposits.
  expected?: TiledCoverageBuffer;

  constructor(
    private buf: TiledCoverageBuffer,
    private brush: BrushSettings,
    private settings: Ribbon,
    private symmetry: SymmetryConfig,
    private erase: boolean,
    private paper: ContributionMapper | undefined,
    private entry: number,
    private exit: number,
    private bounds: (x: number, y: number) => void,
    private resetBounds: () => void,
  ) {
    this.symmetric = symmetry.mode !== 'none';
    if (this.symmetric) {
      this.transforms = canonicalTransforms(symmetry);
      if (entry > 0) this.pendingIndex = new Map();
    }
    this.repeat = settings.repeatPx ?? brush.size;
    this.cols = Math.ceil(buf.width / TILE_SIZE);
  }

  expose() {
    if (this.expected) return;
    const { width, height } = this.buf;
    const expected = (this.expected = new TiledCoverageBuffer(width, height, { tiled: true }));
    this.buf.forEachCoverageBlock((data, x, y, w, h) => {
      for (let k = 0; k < w * h; k++)
        if (data[k]) expected.set((y + Math.floor(k / w)) * width + x + (k % w), data[k]);
    });
  }

  private canWrite(i: number): boolean {
    if (!this.expected) return true;
    const expected = this.expected.get(i);
    if (Number.isNaN(expected)) return false;
    if (Object.is(this.buf.get(i), expected)) return true;
    // Keep the override even if a later deposit matches the external value.
    this.expected.set(i, NaN);
    return false;
  }

  private write(i: number, alpha: number) {
    if (this.expected) {
      if (!this.canWrite(i)) return false;
      this.expected.set(i, alpha);
    }
    this.buf.set(i, alpha);
    return true;
  }

  private clearColor(i: number) {
    if (!this.erase && this.settings.colorMode === 'rgba')
      for (let c = 1; c <= 4; c++) this.buf.set(i, 0, c);
  }

  private writeColor(i: number, offset: number) {
    const pixels = this.settings.texture.pixels;
    if (!this.erase && this.settings.colorMode === 'rgba') {
      for (let c = 0; c < 3; c++) this.buf.set(i, pixels[offset + c], c + 1);
      this.buf.set(i, 1, 4);
    }
  }

  private entryAlpha(base: number, s: number) {
    // Mirroring can move a winning sample across the half-byte promotion
    // threshold by less than the arc tolerance. Round both as a boundary hit.
    if (this.symmetric && s > 0 && s < this.entry) {
      const threshold = this.entry * 0.5 / (base * this.brush.opacity * 255);
      if (threshold <= this.entry && Math.abs(s - threshold) <= BOUNDARY_EPS) s = threshold;
    }
    return Math.fround(base * clamp01(s / this.entry));
  }

  private tryPromoteEntry() {
    if (this.liveEntry || this.pendingVisible.size === 0) return;
    for (const i of this.pendingVisible) {
      if (this.canWrite(i)) break;
      this.pendingVisible.delete(i);
    }
    if (this.pendingVisible.size === 0) return;

    this.liveEntry = true;
    const pending = this.pendingEntry;
    for (let k = 0; k < pending.length; k += 3) {
      const i = pending[k];
      const value = this.entryAlpha(pending[k + 2], pending[k + 1]);
      if (!this.write(i, value)) continue;
      if (value === 0) this.clearColor(i);
    }
    this.pendingEntry = [];
    this.pendingIndex = undefined;
    this.pendingVisible.clear();

    this.visible = 0;
    if (!this.exit) return;
    const scale = this.brush.opacity * 255;
    for (const { owners } of this.tiles.values()) {
      if (!owners) continue;
      for (let k = 0; k < owners.length; k += 3) {
        const s = owners[k + 1];
        if (s < this.entry) owners[k + 2] = this.entryAlpha(owners[k + 2], s);
        if (owners[k + 2] * scale > 0.5) this.visible++;
      }
    }
  }

  private deposit(i: number, s: number, offset: number, flow: number, copy: number, tap = false) {
    const x = i % this.buf.width,
      y = Math.floor(i / this.buf.width);
    const key = (y >> 6) * this.cols + (x >> 6);
    const local = (y & 63) * 64 + (x & 63);
    let tile = this.tiles.get(key);
    if (!tile) {
      tile = { claims: new Uint32Array(128), maxArc: -Infinity };
      if (this.symmetric) {
        tile.symmetry = {
          copyClaims: [],
          claimS: new Float64Array(TILE_SIZE * TILE_SIZE),
          claimA: new Float32Array(TILE_SIZE * TILE_SIZE),
          ownerPos: this.exit > 0 && !tap ? new Map() : undefined,
        };
        if (!this.erase && this.settings.colorMode === 'rgba')
          tile.claimRgb = new Uint32Array(TILE_SIZE * TILE_SIZE);
      }
      this.tiles.set(key, tile);
    }
    const word = local >> 5;
    const bit = 1 << (local & 31);
    const replace = (tile.claims[word] & bit) !== 0;
    const symmetry = tile.symmetry;
    if (symmetry) {
      let copyClaim = symmetry.copyClaims[copy];
      if (!copyClaim) {
        copyClaim = new Uint32Array(128);
        symmetry.copyClaims[copy] = copyClaim;
      }
      if ((copyClaim[word] & bit) !== 0) return;
      // A first visit consumes this copy's claim even if the pixel stays transparent or another copy wins.
      copyClaim[word] |= bit;
      // Copies are rasterized one at a time, so a later copy may arrive earlier along the stroke.
      if (replace && s - symmetry.claimS[local] > BOUNDARY_EPS) return;
    } else {
      if (replace) return;
      tile.claims[word] |= bit;
    }
    const pixels = this.settings.texture.pixels;
    let a = (pixels[offset + 3] / 255) * flow;
    if (this.paper) a = this.paper(x, y, a);
    const base = Math.fround(a);
    if (symmetry) {
      const { claimS, claimA } = symmetry;
      const { claimRgb } = tile;
      const rgb = claimRgb ? (pixels[offset] << 16) | (pixels[offset + 1] << 8) | pixels[offset + 2] : 0;
      // Compare untapered alpha so entry promotion cannot change the winner of a tie.
      if (replace && s >= claimS[local] - BOUNDARY_EPS) {
        if (Math.abs(s - claimS[local]) > BOUNDARY_EPS || base < claimA[local]) return;
        if (base === claimA[local]) {
          if (claimRgb && rgb !== claimRgb[local]) {
            if (rgb < claimRgb[local]) return;
          } else if (!(s < claimS[local])) {
            return;
          }
        }
      }
      if (!replace) tile.claims[word] |= bit;
      claimS[local] = s;
      claimA[local] = base;
      if (claimRgb) claimRgb[local] = rgb;
    }
    const scale = this.brush.opacity * 255;
    const hasEntry = !tap && this.entry > 0;
    a = hasEntry && this.liveEntry ? this.entryAlpha(base, s) : base;
    if (!(a > 0) && !replace) return;
    if (!this.write(i, a)) return;
    if (hasEntry && !this.liveEntry) {
      const pending = this.pendingEntry;
      const k = replace ? this.pendingIndex?.get(i) : undefined;
      if (k === undefined) {
        this.pendingIndex?.set(i, pending.length);
        pending.push(i, s, base);
      } else {
        pending[k + 1] = s;
        pending[k + 2] = base;
      }
      const tapered = this.entryAlpha(base, s);
      if (tapered * scale > 0.5) this.pendingVisible.add(i);
      else this.pendingVisible.delete(i);
    }
    if (a > 0) {
      this.writeColor(i, offset);
      this.bounds(x, y);
    } else this.clearColor(i);
    if (tap) {
      if (a > 0) this.tap.add(i);
    } else if (this.exit) {
      // A replaced maximum remains a conservative upper bound for finish().
      tile.maxArc = Math.max(tile.maxArc, s);
      const owners = (tile.owners ??= []);
      const k = replace ? symmetry?.ownerPos?.get(local) : undefined;
      if (k === undefined) {
        symmetry?.ownerPos?.set(local, owners.length);
        owners.push(local, s, a);
      } else {
        if (owners[k + 2] * scale > 0.5) this.visible--;
        owners[k + 1] = s;
        owners[k + 2] = a;
      }
      if (a * scale > 0.5) this.visible++;
    }
  }

  private disk(center: Direction, tangent: Direction, flip: boolean, vertex: Vertex, copy: number, tap: boolean,
    toCanonical?: ToCanonical, canonicalOrigin?: Direction) {
    const { width, height } = this.buf;
    const { half, flow } = vertex;
    const origin = canonicalOrigin ?? center;
    // Allow for rounding in the transformed center used to bound canonical samples.
    const margin = toCanonical ? 1 : 0;
    const top = Math.max(0, Math.floor(center.y - half - margin));
    const left = Math.max(0, Math.floor(center.x - half - margin));
    for (let y = top; y < height && y <= center.y + half + margin; y++) {
      for (let x = left; x < width && x <= center.x + half + margin; x++) {
        const point = toCanonical?.(x + 0.5, y + 0.5);
        const dx = (point?.x ?? x + 0.5) - origin.x;
        const dy = (point?.y ?? y + 0.5) - origin.y;
        if (dx * dx + dy * dy > half * half + BOUNDARY_EPS) continue;
        const v = dy * tangent.x - dx * tangent.y;
        const offset = ribbonOffset(this.settings.texture, this.arc, this.repeat, flip ? -v : v, half);
        this.deposit(y * width + x, this.arc, offset, flow, copy, tap);
      }
    }
  }

  add(sample: PointerSample, pressure: number) {
    const { x, y } = sample;
    const factor = Math.max(0.05, pressure);
    const next = {
      x,
      y,
      half: (this.brush.size * (this.brush.pressureSize ? factor : 1)) / 2,
      flow: this.brush.flow * (this.brush.pressureOpacity ? factor : 1),
    };
    const prev = this.previous;
    if (!prev) {
      if (!this.symmetric) {
        this.disk(next, { x: 1, y: 0 }, false, next, 0, true);
      } else {
        const transforms = this.transforms!;
        const ends = mirrorRibbonPoints(x, y, this.symmetry);
        const axis = mirrorRibbonPoints(x + 1, y, this.symmetry);
        ends.forEach((p, k) => {
          const transform = transforms[k];
          const i = transform?.ref ?? k;
          const tangent = { x: axis[i].x - ends[i].x, y: axis[i].y - ends[i].y };
          this.disk(p, tangent, !transform && p.flip, next, k, true, transform?.toCanonical, ends[i]);
        });
      }
      this.previous = next;
      return true;
    }
    const length = Math.hypot(x - prev.x, y - prev.y);
    if (length < 1e-4 || !Number.isFinite(this.arc + length)) return false;
    if (!this.arc) {
      for (const i of this.tap) {
        if (!this.write(i, 0)) continue;
        this.clearColor(i);
      }
      this.tap.clear();
      this.liveEntry = false;
      this.pendingEntry = [];
      this.pendingIndex?.clear();
      this.pendingVisible.clear();
      this.visible = 0;
      this.tiles.clear();
      this.resetBounds();
    }
    if (!this.symmetric) {
      const dir = { x: (x - prev.x) / length, y: (y - prev.y) / length };
      const old = this.tangents[0];
      if (old && (Math.abs(old.x * dir.y - old.y * dir.x) > 1e-12 || old.x * dir.x + old.y * dir.y < 0))
        this.disk(prev, old, false, prev, 0, false);
      this.tangents[0] = dir;
      visitRibbonSegment(
        this.buf.width,
        this.buf.height,
        { a: prev, b: next, length, arc: this.arc, start: prev.half, end: next.half, repeat: this.repeat, flip: false },
        this.settings.texture,
        (i, s, t, offset) => this.deposit(i, s, offset, prev.flow + (next.flow - prev.flow) * t, 0),
        BOUNDARY_EPS,
      );
    } else {
      const transforms = this.transforms!;
      const starts = mirrorRibbonPoints(prev.x, prev.y, this.symmetry);
      const ends = mirrorRibbonPoints(x, y, this.symmetry);
      ends.forEach((b, k) => {
        const a = starts[k];
        const transform = transforms[k];
        const i = transform?.ref ?? k;
        const start = starts[i];
        const end = ends[i];
        const dir = { x: (end.x - start.x) / length, y: (end.y - start.y) / length };
        const old = this.tangents[k];
        if (old && (Math.abs(old.x * dir.y - old.y * dir.x) > 1e-12 || old.x * dir.x + old.y * dir.y < 0))
          this.disk(a, old, !transform && a.flip, prev, k, false, transform?.toCanonical, start);
        this.tangents[k] = dir;
        visitRibbonSegment(
          this.buf.width,
          this.buf.height,
          {
            a, b, length, arc: this.arc, start: prev.half, end: next.half, repeat: this.repeat, flip: a.flip,
            canonical: transform ? { a: start, b: end, toCanonical: transform.toCanonical } : undefined,
          },
          this.settings.texture,
          (i, s, t, offset) => this.deposit(i, s, offset, prev.flow + (next.flow - prev.flow) * t, k),
          BOUNDARY_EPS,
        );
      });
    }
    // All copies have now supplied their earliest claims for this segment.
    this.tryPromoteEntry();
    this.arc += length;
    this.previous = next;
    return true;
  }

  finish() {
    if (!this.exit || !this.arc) return;
    const scale = this.brush.opacity * 255;
    const expected = this.expected;
    let actualVisible = this.visible;
    if (expected) {
      actualVisible = 0;
      for (const [key, { owners }] of this.tiles) {
        if (!owners) continue;
        const origin = Math.floor(key / this.cols) * 64 * this.buf.width + (key % this.cols) * 64;
        for (let k = 0; k < owners.length; k += 3) {
          const local = owners[k];
          const idx = origin + (local >> 6) * this.buf.width + (local & 63);
          if (this.buf.get(idx) * scale > 0.5) actualVisible++;
        }
      }
    }
    // The release candidate includes both ramps when entry taper is still pending.
    const pendingEntry = this.entry > 0 && !this.liveEntry;
    const cutoff = this.arc - this.exit;
    let remaining = actualVisible;
    const changes: number[] = [];
    for (const [key, { maxArc, owners }] of this.tiles) {
      if (!owners || (!pendingEntry && maxArc <= cutoff)) continue;
      const origin = Math.floor(key / this.cols) * 64 * this.buf.width + (key % this.cols) * 64;
      for (let k = 0; k < owners.length; k += 3) {
        const local = owners[k],
          s = owners[k + 1],
          a = owners[k + 2];
        if (s <= cutoff && (!pendingEntry || s >= this.entry)) continue;
        const entryAlpha = pendingEntry ? this.entryAlpha(a, s) : a;
        const value = Math.fround(entryAlpha * clamp01((this.arc - s) / this.exit));
        const idx = origin + (local >> 6) * this.buf.width + (local & 63);
        if (value * scale <= 0.5) {
          if (expected) {
            const current = this.buf.get(idx);
            if (current * scale > 0.5 && Object.is(current, expected.get(idx))) remaining--;
          } else if (a * scale > 0.5) remaining--;
        }
        changes.push(idx, value);
      }
    }
    if (actualVisible > 0 && remaining <= 0) return;
    for (let k = 0; k < changes.length; k += 2) this.write(changes[k], changes[k + 1]);
  }
}
