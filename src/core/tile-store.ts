/**
 * L2 256×256 content-addressed SHA-256 tile store and Pool A (<= 128 MiB) LRU
 * page-stub cache. Strictly headless (zero DOM or Node built-in dependencies).
 *
 * 4×4 L1 (64×64) tiles map cleanly to 1 L2 (256×256) tile with zero boundary error.
 */

export const L2_TILE_SIZE = 256;
export const L2_TILE_BYTES = L2_TILE_SIZE * L2_TILE_SIZE * 4; // 262,144 bytes
export const POOL_A_DEFAULT_LIMIT_BYTES = 128 * 1024 * 1024; // 128 MiB

// FIPS 180-4 SHA-256 round constants
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const W_SCRATCH = new Uint32Array(64);

/** Pure-JS FIPS 180-4 SHA-256 returning lowercase 64-char hex digest. */
export function sha256Hex(data: Uint8Array | Uint8ClampedArray): string {
  const len = data.byteLength;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const totalLen = ((len + 9 + 63) & ~63);
  const padded = new Uint8Array(totalLen);
  padded.set(data);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, bitLenHi, false);
  view.setUint32(totalLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  for (let off = 0; off < totalLen; off += 64) {
    for (let i = 0; i < 16; i += 1) {
      W_SCRATCH[i] = view.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = W_SCRATCH[i - 15];
      const w2 = W_SCRATCH[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      W_SCRATCH[i] = (W_SCRATCH[i - 16] + s0 + W_SCRATCH[i - 7] + s1) >>> 0;
    }

    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + W_SCRATCH[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((x) => x.toString(16).padStart(8, '0'))
    .join('');
}

export interface TileRef {
  readonly tx: number;
  readonly ty: number;
  readonly hash: string;
}

export interface TiledLayerImage {
  readonly width: number;
  readonly height: number;
  readonly tileSize: number;
  readonly channels: 1 | 4;
  readonly tiles: readonly TileRef[];
}

export class ContentAddressedTileStore {
  private readonly chunks = new Map<string, Uint8Array>();

  get size(): number {
    return this.chunks.size;
  }

  get totalBytes(): number {
    let total = 0;
    for (const buf of this.chunks.values()) total += buf.byteLength;
    return total;
  }

  has(hash: string): boolean {
    return this.chunks.has(hash);
  }

  get(hash: string): Uint8Array | undefined {
    return this.chunks.get(hash);
  }

  put(data: Uint8Array): string {
    const hash = sha256Hex(data);
    if (!this.chunks.has(hash)) {
      this.chunks.set(hash, data.slice());
    }
    return hash;
  }

  putVerified(hash: string, data: Uint8Array): boolean {
    if (sha256Hex(data) !== hash) return false;
    if (!this.chunks.has(hash)) {
      this.chunks.set(hash, data.slice());
    }
    return true;
  }

  entries(): IterableIterator<[string, Uint8Array]> {
    return this.chunks.entries();
  }

  /** Split a full RGBA or 8-bit mask buffer into deduplicated 256×256 tiles. */
  ingestImage(
    pixels: Uint8Array | Uint8ClampedArray,
    width: number,
    height: number,
    channels: 1 | 4 = 4,
    tileSize = L2_TILE_SIZE,
  ): TiledLayerImage {
    const cols = Math.ceil(width / tileSize);
    const rows = Math.ceil(height / tileSize);
    const tiles: TileRef[] = [];

    for (let ty = 0; ty < rows; ty += 1) {
      const y0 = ty * tileSize;
      const th = Math.min(tileSize, height - y0);
      for (let tx = 0; tx < cols; tx += 1) {
        const x0 = tx * tileSize;
        const tw = Math.min(tileSize, width - x0);
        const buf = new Uint8Array(tw * th * channels);
        let nonZero = false;
        for (let row = 0; row < th; row += 1) {
          const srcStart = ((y0 + row) * width + x0) * channels;
          const srcEnd = srcStart + tw * channels;
          const dstStart = row * tw * channels;
          const slice = pixels.subarray(srcStart, srcEnd);
          buf.set(slice, dstStart);
          if (!nonZero) {
            for (let i = 0; i < slice.length; i += 1) {
              if (slice[i] !== 0) {
                nonZero = true;
                break;
              }
            }
          }
        }
        // Sparse optimization: omit completely zero tiles
        if (!nonZero) continue;
        const hash = this.put(buf);
        tiles.push({ tx, ty, hash });
      }
    }

    return { width, height, tileSize, channels, tiles };
  }

  /** Reassemble a tiled image into a flat Uint8ClampedArray. Returns missing hashes if any. */
  reassembleImage(tiled: TiledLayerImage): { pixels: Uint8ClampedArray; missingHashes: string[] } {
    const { width, height, tileSize, channels, tiles } = tiled;
    const pixels = new Uint8ClampedArray(width * height * channels);
    const missingHashes: string[] = [];

    for (const ref of tiles) {
      const chunk = this.chunks.get(ref.hash);
      if (!chunk) {
        missingHashes.push(ref.hash);
        continue;
      }
      const x0 = ref.tx * tileSize;
      const y0 = ref.ty * tileSize;
      const tw = Math.min(tileSize, width - x0);
      const th = Math.min(tileSize, height - y0);
      if (chunk.byteLength !== tw * th * channels) {
        missingHashes.push(ref.hash);
        continue;
      }
      for (let row = 0; row < th; row += 1) {
        const srcStart = row * tw * channels;
        const dstStart = ((y0 + row) * width + x0) * channels;
        pixels.set(chunk.subarray(srcStart, srcStart + tw * channels), dstStart);
      }
    }

    return { pixels, missingHashes };
  }
}

/**
 * Pool A LRU Page Stub Cache (<= 128 MiB default budget).
 * Keeps inactive pages resident only up to maxBytes, evicting LRU pages to stub form.
 */
export interface PageStubEntry<T> {
  readonly pageId: string;
  readonly byteSize: number;
  data: T | null;
}

export class PoolALruCache<T> {
  private readonly maxBytes: number;
  private readonly entries = new Map<string, PageStubEntry<T>>();
  private currentBytes = 0;
  private pinnedPageId: string | null = null;

  constructor(maxBytes = POOL_A_DEFAULT_LIMIT_BYTES) {
    this.maxBytes = maxBytes;
  }

  get residentBytes(): number {
    return this.currentBytes;
  }

  get budgetBytes(): number {
    return this.maxBytes;
  }

  pinActivePage(pageId: string | null): void {
    this.pinnedPageId = pageId;
    this.evictIfNeeded();
  }

  registerStub(pageId: string, byteSize: number): void {
    if (!this.entries.has(pageId)) {
      this.entries.set(pageId, { pageId, byteSize, data: null });
    }
  }

  setResident(pageId: string, data: T, byteSize: number): void {
    const existing = this.entries.get(pageId);
    if (existing && existing.data !== null) {
      this.currentBytes -= existing.byteSize;
    }
    this.entries.delete(pageId);
    this.entries.set(pageId, { pageId, byteSize, data });
    if (pageId !== this.pinnedPageId) {
      this.currentBytes += byteSize;
    }
    this.evictIfNeeded();
  }

  getResident(pageId: string): T | null {
    const entry = this.entries.get(pageId);
    if (!entry || entry.data === null) return null;
    // Touch LRU order
    this.entries.delete(pageId);
    this.entries.set(pageId, entry);
    return entry.data;
  }

  isResident(pageId: string): boolean {
    const entry = this.entries.get(pageId);
    return entry !== undefined && entry.data !== null;
  }

  evictPage(pageId: string): boolean {
    const entry = this.entries.get(pageId);
    if (!entry || entry.data === null) return false;
    entry.data = null;
    if (pageId !== this.pinnedPageId) {
      this.currentBytes = Math.max(0, this.currentBytes - entry.byteSize);
    }
    return true;
  }

  private evictIfNeeded(): void {
    if (this.currentBytes <= this.maxBytes) return;
    for (const [id, entry] of this.entries) {
      if (this.currentBytes <= this.maxBytes) break;
      if (id === this.pinnedPageId || entry.data === null) continue;
      entry.data = null;
      this.currentBytes = Math.max(0, this.currentBytes - entry.byteSize);
    }
  }
}
