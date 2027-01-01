export const TILE_SIZE = 64;
export const MAX_PLANES = 5;

const DEFAULT_DENSE_RATIO = 0.5;

export interface TiledCoverageBufferOptions {
  planes?: number;
  planeCount?: number;
  denseRatio?: number;
  /** Keep planes after coverage in bounded tiles even when they fill. */
  tiledColorPlanes?: boolean;
  tiled?: boolean;
}

type TileData = Array<Float32Array | undefined>;

interface SparsePlane {
  tiles: TileData;
  tileNonZero: number[];
  nonZero: number;
}

// NaN markers for external edits must keep their tile allocated.
function updateNonZero(state: SparsePlane, tileIndex: number, previous: number, next: number): void {
  if (previous === 0 && next !== 0) {
    state.nonZero += 1;
    state.tileNonZero[tileIndex] = (state.tileNonZero[tileIndex] ?? 0) + 1;
  } else if (previous !== 0 && next === 0) {
    state.nonZero -= 1;
    const remaining = (state.tileNonZero[tileIndex] ?? 1) - 1;
    if (remaining <= 0) {
      state.tiles[tileIndex] = undefined;
      state.tileNonZero[tileIndex] = 0;
    } else {
      state.tileNonZero[tileIndex] = remaining;
    }
  }
}

type PlaneState = SparsePlane | Float32Array;

export class TiledCoverageBuffer {
  readonly width: number;
  readonly height: number;
  readonly length: number;
  readonly planeCount: number;

  private readonly tileCols: number;
  private readonly edgeWidth: number;
  private readonly edgeHeight: number;
  private readonly denseThreshold: number;
  private readonly densePlaneLimit: number;
  private readonly planes: Array<PlaneState | null>;

  private exposedExpected?: TiledCoverageBuffer;

  constructor(width: number, height: number, planes?: number | TiledCoverageBufferOptions) {
    if (![width, height].every((size) => Number.isInteger(size) && size >= 0)) {
      throw new RangeError(`TiledCoverageBuffer: invalid dimensions ${width}x${height}`);
    }

    const options = typeof planes === 'object' && planes !== null ? planes : null;
    const count = typeof planes === 'number'
      ? planes
      : options?.planeCount ?? options?.planes ?? MAX_PLANES;
    if (!Number.isInteger(count) || count < 1 || count > MAX_PLANES) {
      throw new RangeError(`TiledCoverageBuffer: invalid plane count ${count}`);
    }

    const ratio = options?.denseRatio ?? DEFAULT_DENSE_RATIO;
    const normalizedRatio = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : DEFAULT_DENSE_RATIO;

    this.width = width;
    this.height = height;
    this.length = width * height;
    this.planeCount = count;
    this.tileCols = Math.ceil(width / TILE_SIZE);
    this.edgeWidth = (width % TILE_SIZE) || TILE_SIZE;
    this.edgeHeight = (height % TILE_SIZE) || TILE_SIZE;
    this.denseThreshold = Math.max(1, Math.ceil(this.length * normalizedRatio));
    this.densePlaneLimit = options?.tiled ? 0 : options?.tiledColorPlanes ? 1 : count;
    this.planes = new Array(count).fill(null);
  }

  get(index: number, plane = 0): number {
    this.checkIndex(index);
    this.checkPlane(plane);

    const state = this.planes[plane];
    if (!state) return 0;
    if (state instanceof Float32Array) return state[index];

    const row = (index / this.width) | 0;
    const col = index - row * this.width;
    const tileCol = col >> 6;
    const tile = state.tiles[(row >> 6) * this.tileCols + tileCol];
    if (!tile) return 0;
    return tile[(row & 63) * this.tileWidth(tileCol) + (col & 63)];
  }

  set(index: number, value: number, plane = 0): void {
    this.checkIndex(index);
    this.checkPlane(plane);

    const next = Math.fround(value);
    let state = this.planes[plane];
    if (!state) {
      if (next === 0) return;
      state = {
        tiles: [],
        tileNonZero: [],
        nonZero: 0,
      };
      this.planes[plane] = state;
    }

    if (state instanceof Float32Array) {
      if (plane === 0 && this.exposedExpected) {
        const expected = this.exposedExpected.get(index);
        if (Number.isNaN(expected)) return;
        if (!Object.is(state[index], expected)) {
          // Keep the external override locked across subsequent stamps and replay.
          this.exposedExpected.set(index, NaN);
          return;
        }
        this.exposedExpected.set(index, next);
      }
      state[index] = next;
      return;
    }

    const row = (index / this.width) | 0;
    const col = index - row * this.width;
    const tileRow = row >> 6;
    const tileCol = col >> 6;
    const tileIndex = tileRow * this.tileCols + tileCol;
    const tileWidth = this.tileWidth(tileCol);
    const localIndex = (row & 63) * tileWidth + (col & 63);
    const tiles = state.tiles;
    let tile = tiles[tileIndex];
    if (!tile) {
      if (next === 0) return;
      tile = new Float32Array(tileWidth * this.tileHeight(tileRow));
      tiles[tileIndex] = tile;
    }

    const previous = tile[localIndex];
    if (Object.is(previous, next)) return;
    tile[localIndex] = next;
    updateNonZero(state, tileIndex, previous, next);

    if (plane < this.densePlaneLimit && state.nonZero >= this.denseThreshold) {
      this.materialize(plane);
    }
  }

  /** The four color planes share one tile address. Accumulate in Float32
   * order, using set for allocation and for planes eligible for densification. */
  addColor(index: number, r: number, g: number, b: number, weight: number): void {
    this.checkIndex(index);
    this.checkPlane(4);
    const row = (index / this.width) | 0;
    const col = index - row * this.width;
    const tileCol = col >> 6;
    const key = (row >> 6) * this.tileCols + tileCol;
    const local = (row & 63) * this.tileWidth(tileCol) + (col & 63);
    for (let plane = 1; plane <= 4; plane++) {
      const delta = plane === 1 ? r : plane === 2 ? g : plane === 3 ? b : weight;
      if (delta === 0) continue;
      const state = this.planes[plane];
      if (state instanceof Float32Array) state[index] += delta;
      else {
        const tile = state?.tiles[key];
        if (tile && state && plane >= this.densePlaneLimit) {
          const previous = tile[local];
          tile[local] += delta;
          updateNonZero(state, key, previous, tile[local]);
        } else this.set(index, (tile?.[local] ?? 0) + delta, plane);
      }
    }
  }

  /** Snapshot engine-written coverage once, before handing out the mutable plane. */
  exposeExpected(): TiledCoverageBuffer {
    if (this.exposedExpected) return this.exposedExpected;
    const expected = new TiledCoverageBuffer(this.width, this.height, { tiled: true });
    this.forEachCoverageBlock((data, x, y, w, h) => {
      for (let k = 0; k < w * h; k++) {
        if (data[k] !== 0) expected.set((y + Math.floor(k / w)) * this.width + x + (k % w), data[k]);
      }
    });
    this.exposedExpected = expected;
    return expected;
  }

  getExposedExpected(): TiledCoverageBuffer | undefined {
    return this.exposedExpected;
  }

  /** Expose the writable plane through the same storage used by get and set. */
  materialize(plane = 0): Float32Array {
    this.checkPlane(plane);
    const state = this.planes[plane];
    if (state instanceof Float32Array) return state;
    const dense = new Float32Array(this.length);
    if (state) {
      const tiles = state.tiles;
      for (let tileIndex = 0; tileIndex < tiles.length; tileIndex += 1) {
        const tile = tiles[tileIndex];
        if (!tile) continue;

        const tileRow = (tileIndex / this.tileCols) | 0;
        const tileCol = tileIndex - tileRow * this.tileCols;
        const copyWidth = this.tileWidth(tileCol);
        const copyHeight = this.tileHeight(tileRow);
        let offset = TILE_SIZE * (tileRow * this.width + tileCol);
        for (let row = 0; row < copyHeight; row += 1, offset += this.width) {
          const source = row * copyWidth;
          dense.set(tile.subarray(source, source + copyWidth), offset);
        }
        tiles[tileIndex] = undefined;
      }
    }
    this.planes[plane] = dense;
    return dense;
  }

  /**
   * Replace one plane's contents with another buffer's plane. If this plane is
   * already dense, its Float32Array identity is retained and overwritten in
   * place. Otherwise a sparse source is transferred without densifying.
   */
  adoptPlane(source: TiledCoverageBuffer, plane = 0): void {
    this.checkPlane(plane);
    source.checkPlane(plane);
    if (this.width !== source.width || this.height !== source.height) {
      throw new RangeError('TiledCoverageBuffer: dimensions do not match');
    }

    const target = this.planes[plane];
    const incoming = source.planes[plane];
    if (target instanceof Float32Array) {
      if (incoming instanceof Float32Array) {
        target.set(incoming);
      } else if (incoming) {
        target.fill(0);
        this.copySparseInto(incoming, target);
      } else {
        target.fill(0);
      }
      source.planes[plane] = null;
      return;
    }

    this.planes[plane] = incoming;
    source.planes[plane] = null;
  }

  private copySparseInto(source: SparsePlane, target: Float32Array): void {
    const tiles = source.tiles;
    for (let tileIndex = 0; tileIndex < tiles.length; tileIndex += 1) {
      const tile = tiles[tileIndex];
      if (!tile) continue;

      const tileRow = (tileIndex / this.tileCols) | 0;
      const tileCol = tileIndex - tileRow * this.tileCols;
      const copyWidth = this.tileWidth(tileCol);
      const copyHeight = this.tileHeight(tileRow);
      let offset = TILE_SIZE * (tileRow * this.width + tileCol);
      for (let row = 0; row < copyHeight; row += 1, offset += this.width) {
        const start = row * copyWidth;
        target.set(tile.subarray(start, start + copyWidth), offset);
      }
    }
  }

  hasVisibleCoverage(opacity: number): boolean {
    const state = this.planes[0];
    const visible = (value: number) => value * opacity * 255 > 0.5;
    return state instanceof Float32Array ? state.some(visible) : state?.tiles.some(tile => tile?.some(visible)) ?? false;
  }

  /** Visit allocated coverage tiles, or one contiguous block for dense coverage. */
  forEachCoverageBlock(visit: (data: ArrayLike<number>, x: number, y: number, width: number, height: number) => void): void {
    const state = this.planes[0];
    if (state instanceof Float32Array) {
      visit(state, 0, 0, this.width, this.height);
    } else if (state) {
      state.tiles.forEach((tile, index) => {
        if (!tile) return;
        const row = Math.floor(index / this.tileCols);
        const col = index % this.tileCols;
        visit(tile, col * TILE_SIZE, row * TILE_SIZE, this.tileWidth(col), this.tileHeight(row));
      });
    }
  }

  /** Merge exposed coverage in replay tiles unless the merge would erase all visible ink. */
  tryApplyReplayedCoverage(previous: TiledCoverageBuffer, corrected: TiledCoverageBuffer, opacity: number): boolean {
    const before = previous.planes[0];
    const after = corrected.planes[0];
    if (before instanceof Float32Array || after instanceof Float32Array) {
      throw new Error('Stroke replay coverage must remain tiled');
    }
    const target = this.planes[0];
    if (!(target instanceof Float32Array)) {
      throw new Error('Stroke replay merge requires exposed coverage');
    }
    const tileCount = Math.max(before?.tiles.length ?? 0, after?.tiles.length ?? 0);
    const someMergedPixel = (visit: (index: number, live: number, merged: number, unmodified: boolean) => boolean): boolean => {
      for (let tileIndex = 0; tileIndex < tileCount; tileIndex += 1) {
        const oldTile = before?.tiles[tileIndex];
        const newTile = after?.tiles[tileIndex];
        if (!oldTile && !newTile) continue;
        const row = (tileIndex / this.tileCols) | 0;
        const col = tileIndex - row * this.tileCols;
        const width = this.tileWidth(col);
        const height = this.tileHeight(row);
        let offset = TILE_SIZE * (row * this.width + col);
        for (let y = 0; y < height; y += 1, offset += this.width) {
          for (let x = 0; x < width; x += 1) {
            const local = y * width + x;
            const index = offset + x;
            const live = target[index];
            const old = oldTile?.[local] ?? 0;
            const unmodified = !Number.isNaN(old) && Object.is(live, old);
            const merged = unmodified ? newTile?.[local] ?? 0 : live;
            if (visit(index, live, merged, unmodified)) return true;
          }
        }
      }
      return false;
    };

    const visible = (value: number) => value * opacity * 255 > 0.5;
    let removedVisible = 0;
    const mergedVisible = someMergedPixel((_index, live, merged) => {
      if (visible(merged)) return true;
      if (visible(live)) removedVisible += 1;
      return false;
    });
    if (!mergedVisible && removedVisible > 0) return false;

    someMergedPixel((index, live, merged, unmodified) => {
      if (!unmodified) {
        previous.set(index, NaN);
      } else if (!Object.is(live, merged)) {
        target[index] = merged;
        previous.set(index, merged);
      }
      return false;
    });
    return true;
  }

  isDense(plane = 0): boolean {
    this.checkPlane(plane);
    return this.planes[plane] instanceof Float32Array;
  }

  retainedBytes(plane?: number): number {
    if (plane !== undefined) {
      this.checkPlane(plane);
      return this.stateBytes(this.planes[plane]);
    }

    let total = 0;
    for (const state of this.planes) total += this.stateBytes(state);
    return total;
  }

  private stateBytes(state: PlaneState | null): number {
    if (!state) return 0;
    if (state instanceof Float32Array) return state.byteLength;
    let bytes = 0;
    for (const tile of state.tiles) if (tile) bytes += tile.byteLength;
    return bytes;
  }

  private tileWidth(col: number): number {
    return col === this.tileCols - 1 ? this.edgeWidth : TILE_SIZE;
  }

  private tileHeight(row: number): number {
    return (row + 1) * TILE_SIZE >= this.height ? this.edgeHeight : TILE_SIZE;
  }

  private checkIndex(index: number): void {
    if (index < 0 || index >= this.length || (index | 0) !== index) {
      throw new RangeError(`TiledCoverageBuffer: index ${index} out of range`);
    }
  }

  private checkPlane(plane: number): void {
    if (!Number.isInteger(plane) || plane < 0 || plane >= this.planeCount) {
      throw new RangeError(`TiledCoverageBuffer: plane ${plane} out of range`);
    }
  }
}
