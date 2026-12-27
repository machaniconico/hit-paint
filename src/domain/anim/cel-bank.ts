/**
 * Phase 4 (A1, A2): timeline-v3 CelBank (256×256 immutable shared tiles, CoW),
 * sparse CelTrack exposure sheet, rational FPS Rate, and legacy durationMs migration.
 */
import { ContentAddressedTileStore, L2_TILE_SIZE, type TileRef } from '../../core/tile-store';
import type { Timeline } from '../../types';

export interface RationalRate {
  readonly num: number; // e.g., 24000 or 24
  readonly den: number; // e.g., 1001 or 1
}

export interface CelEntry {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  /** Map from `${tx},${ty}` to content-addressed SHA-256 hash. Missing keys are transparent. */
  readonly tileHashes: ReadonlyMap<string, string>;
}

/** Sparse timesheet exposure: frameIndex -> celId (or null for blank cel). */
export interface CelTrack {
  readonly id: string;
  readonly name: string;
  readonly exposures: ReadonlyMap<number, string | null>;
}

export interface TimelineV3 {
  readonly version: 3;
  readonly rate: RationalRate;
  readonly totalFrames: number;
  readonly tracks: readonly CelTrack[];
}

export function frameToSeconds(frameIndex: number, rate: RationalRate): number {
  return (frameIndex * rate.den) / rate.num;
}

export function secondsToFrame(seconds: number, rate: RationalRate): number {
  if (seconds <= 0) return 0;
  return Math.floor((seconds * rate.num) / rate.den + 1e-9);
}

/**
 * Resolve which celId is exposed at `frameIndex` on a sparse CelTrack.
 * Holds the most recent exposure at or before `frameIndex` (or null if blank/none).
 */
export function resolveCelAtFrame(track: CelTrack, frameIndex: number): string | null {
  let bestFrame = -1;
  let result: string | null = null;
  for (const [f, celId] of track.exposures) {
    if (f <= frameIndex && f > bestFrame) {
      bestFrame = f;
      result = celId;
    }
  }
  return result;
}

export class CelBank {
  readonly tileStore = new ContentAddressedTileStore();
  private readonly cels = new Map<string, CelEntry>();

  get uniquePixelBytes(): number {
    return this.tileStore.totalBytes;
  }

  getCel(celId: string): CelEntry | undefined {
    return this.cels.get(celId);
  }

  createCelFromPixels(celId: string, pixels: Uint8ClampedArray, width: number, height: number): CelEntry {
    const tiled = this.tileStore.ingestImage(pixels, width, height, 4, L2_TILE_SIZE);
    const map = new Map<string, string>();
    for (const t of tiled.tiles) {
      map.set(`${t.tx},${t.ty}`, t.hash);
    }
    const entry: CelEntry = { id: celId, width, height, tileHashes: map };
    this.cels.set(celId, entry);
    return entry;
  }

  /**
   * Duplicate a cel with ZERO new tile allocations (Copy-on-Write structural sharing).
   */
  duplicateCel(sourceCelId: string, newCelId: string): CelEntry {
    const src = this.cels.get(sourceCelId);
    if (!src) throw new Error(`CEL_NOT_FOUND: ${sourceCelId}`);
    const entry: CelEntry = {
      id: newCelId,
      width: src.width,
      height: src.height,
      tileHashes: new Map(src.tileHashes),
    };
    this.cels.set(newCelId, entry);
    return entry;
  }

  /**
   * Edit a single pixel in a cel via Copy-on-Write: only the single 256×256 tile
   * containing (x, y) is copied and hashed; all other tiles stay shared.
   * Returns the number of newly dirtied tiles (1 for a single-pixel edit).
   */
  setPixelCoW(celId: string, x: number, y: number, r: number, g: number, b: number, a: number): number {
    const cel = this.cels.get(celId);
    if (!cel) throw new Error(`CEL_NOT_FOUND: ${celId}`);
    if (x < 0 || x >= cel.width || y < 0 || y >= cel.height) return 0;

    const tx = Math.floor(x / L2_TILE_SIZE);
    const ty = Math.floor(y / L2_TILE_SIZE);
    const tw = Math.min(L2_TILE_SIZE, cel.width - tx * L2_TILE_SIZE);
    const th = Math.min(L2_TILE_SIZE, cel.height - ty * L2_TILE_SIZE);
    const key = `${tx},${ty}`;
    const existingHash = cel.tileHashes.get(key);
    const tileBytes = existingHash
      ? this.tileStore.get(existingHash)!.slice()
      : new Uint8Array(tw * th * 4);

    const lx = x - tx * L2_TILE_SIZE;
    const ly = y - ty * L2_TILE_SIZE;
    const idx = (ly * tw + lx) * 4;
    if (
      tileBytes[idx] === r &&
      tileBytes[idx + 1] === g &&
      tileBytes[idx + 2] === b &&
      tileBytes[idx + 3] === a
    ) {
      return 0;
    }

    tileBytes[idx] = r;
    tileBytes[idx + 1] = g;
    tileBytes[idx + 2] = b;
    tileBytes[idx + 3] = a;

    const newHash = this.tileStore.put(tileBytes);
    const nextMap = new Map(cel.tileHashes);
    nextMap.set(key, newHash);
    this.cels.set(celId, { ...cel, tileHashes: nextMap });
    return 1;
  }

  materializeCel(celId: string): Uint8ClampedArray {
    const cel = this.cels.get(celId);
    if (!cel) throw new Error(`CEL_NOT_FOUND: ${celId}`);
    const tiles: TileRef[] = [];
    for (const [k, hash] of cel.tileHashes) {
      const [tx, ty] = k.split(',').map(Number);
      tiles.push({ tx, ty, hash });
    }
    return this.tileStore.reassembleImage({
      width: cel.width,
      height: cel.height,
      tileSize: L2_TILE_SIZE,
      channels: 4,
      tiles,
    }).pixels;
  }
}

/**
 * A2: Migrate a legacy durationMs Timeline into timeline-v3 CelBank + sparse CelTracks,
 * preserving exact frame boundaries, durations, and per-frame cel independence even when
 * legacy frames reuse the same Layer ID with different pixels.
 * A caller that only needs the exposure sheet can omit the pixel bank.
 */
export function migrateLegacyTimeline(
  legacy: Timeline,
  width: number,
  height: number,
  bank?: CelBank,
): { timeline: TimelineV3; frameDurationsMs: number[] } {
  // Choose 1000 fps rational grid (1 ms tick) when frame durations are heterogeneous so
  // every legacy millisecond boundary is preserved with zero rounding error!
  const rate: RationalRate = { num: 1000, den: 1 };
  const trackMap = new Map<string, Map<number, string | null>>();
  const frameDurationsMs: number[] = [];

  let cursorMs = 0;
  for (let fi = 0; fi < legacy.frames.length; fi += 1) {
    const frame = legacy.frames[fi];
    const dur = Math.max(1, Math.round(frame.durationMs));
    frameDurationsMs.push(dur);

    for (const layer of frame.layers) {
      if (!layer.pixels) continue;
      let exposures = trackMap.get(layer.id);
      if (!exposures) {
        exposures = new Map<number, string | null>();
        trackMap.set(layer.id, exposures);
      }
      const celId = `${layer.id}@f${fi}`;
      bank?.createCelFromPixels(celId, layer.pixels, width, height);
      exposures.set(cursorMs, celId);
    }

    cursorMs += dur;
  }

  const tracks: CelTrack[] = [];
  for (const [layerId, exposures] of trackMap) {
    tracks.push({ id: layerId, name: layerId, exposures });
  }

  return {
    timeline: {
      version: 3,
      rate,
      totalFrames: cursorMs,
      tracks,
    },
    frameDurationsMs,
  };
}
