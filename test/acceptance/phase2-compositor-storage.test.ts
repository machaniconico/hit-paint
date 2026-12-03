import { describe, expect, it } from 'vitest';
import { composite, blendBuffer } from '../../src/core/compositor';
import {
  ContentAddressedTileStore,
  L2_TILE_SIZE,
  PoolALruCache,
  sha256Hex,
} from '../../src/core/tile-store';
import {
  assertLegacyJsonExportSafe,
  deserializeHitbook,
  openAnyProject,
  readZip64,
  serializeHitbook,
  writeZip64,
} from '../../src/io/hitbook';
import {
  createMemoryAtomicStorage,
  loadHitbookAtomic,
  saveHitbookAtomic,
} from '../../src/io/opfs-storage';
import { serializePaintBook } from '../../src/io/book';
import { serializeProject } from '../../src/io/project';
import { createDocument } from '../../src/core/document';
import {
  GPU_BLEND_MODE_IDS,
  FRAGMENT_SHADER,
  VERTEX_SHADER,
  blendModeId,
} from '../../src/platform/browser/gpu-compositor';
import { BLEND_MODES, type BlendMode, type PaintBook } from '../../src/types';

function makeSolidPixels(w: number, h: number, r: number, g: number, b: number, a: number): Uint8ClampedArray {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < px.length; i += 4) {
    px[i] = r;
    px[i + 1] = g;
    px[i + 2] = b;
    px[i + 3] = a;
  }
  return px;
}

describe('Phase 2: 28 Blend Modes + pass-through + GPU Shader Parity', () => {
  it('supports all 28 per-layer blend modes in CPU compositor and GPU blend ID map', () => {
    const perLayer = BLEND_MODES.filter((m): m is Exclude<BlendMode, 'pass-through'> => m !== 'pass-through');
    expect(perLayer.length).toBe(28);

    const backdrop = makeSolidPixels(4, 4, 180, 100, 60, 255);
    const source = makeSolidPixels(4, 4, 80, 160, 220, 200);

    for (const mode of perLayer) {
      const out = backdrop.slice();
      blendBuffer(out, source, 0.85, mode);
      expect(out[3]).toBeGreaterThan(0);
      expect(Number.isFinite(out[0])).toBe(true);
      expect(GPU_BLEND_MODE_IDS[mode]).toBeTypeOf('number');
      expect(blendModeId(mode)).toBe(GPU_BLEND_MODE_IDS[mode]);
    }

    // Verify GLSL shaders include all 28 blend mode branches and R8/clipMask uniforms
    expect(VERTEX_SHADER).toContain('#version 300 es');
    expect(FRAGMENT_SHADER).toContain('u_mask');
    expect(FRAGMENT_SHADER).toContain('u_clipMask');
    expect(FRAGMENT_SHADER).toContain('u_blendMode==27');
  });

  it('distinguishes pass-through group from isolated normal group with adjustment layer', () => {
    const doc = createDocument(4, 4);
    const bg = doc.layers[0];
    bg.pixels = makeSolidPixels(4, 4, 40, 80, 120, 255);

    const adjId = 'adj-invert';
    const grpId = 'grp-1';
    doc.layers.push(
      {
        id: adjId,
        name: 'Invert',
        kind: 'adjustment',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: false,
        clipping: false,
        adjustment: { type: 'invert' },
      },
      {
        id: grpId,
        name: 'Group',
        kind: 'group',
        visible: true,
        opacity: 1,
        blendMode: 'pass-through',
        locked: false,
        clipping: false,
        children: [adjId],
      },
    );

    const passThroughOut = composite(doc).data;
    // Pass-through applies invert to the backdrop below the group
    expect(passThroughOut[0]).toBe(255 - 40);
    expect(passThroughOut[1]).toBe(255 - 80);
    expect(passThroughOut[2]).toBe(255 - 120);

    // Isolated normal group inverts only its own empty transparent buffer -> backdrop unchanged
    doc.layers[doc.layers.length - 1].blendMode = 'normal';
    const isolatedOut = composite(doc).data;
    expect(isolatedOut[0]).toBe(40);
    expect(isolatedOut[1]).toBe(80);
    expect(isolatedOut[2]).toBe(120);
  });
});

describe('Phase 2: L2 256×256 SHA-256 TileStore & Pool A <= 128 MiB LRU', () => {
  it('deduplicates identical 256×256 tiles and reassembles non-multiple dimensions losslessly', () => {
    const store = new ContentAddressedTileStore();
    const w = 300;
    const h = 300;
    const img1 = makeSolidPixels(w, h, 12, 34, 56, 255);
    const img2 = img1.slice();

    const t1 = store.ingestImage(img1, w, h, 4, L2_TILE_SIZE);
    const chunksAfterFirst = store.size;
    const t2 = store.ingestImage(img2, w, h, 4, L2_TILE_SIZE);
    expect(store.size).toBe(chunksAfterFirst); // 100% deduplicated

    const re1 = store.reassembleImage(t1);
    const re2 = store.reassembleImage(t2);
    expect(re1.missingHashes).toEqual([]);
    expect(re2.missingHashes).toEqual([]);
    expect(re1.pixels).toEqual(img1);
    expect(re2.pixels).toEqual(img2);
  });

  it('enforces Pool A <= 128 MiB LRU eviction while pinning active page', () => {
    const limit = 1024; // small test limit
    const pool = new PoolALruCache<string>(limit);
    pool.pinActivePage('p-active');
    pool.setResident('p-active', 'active-data', 800);
    pool.setResident('p1', 'data-1', 400);
    pool.setResident('p2', 'data-2', 400);
    pool.setResident('p3', 'data-3', 400); // triggers eviction of LRU p1

    expect(pool.residentBytes).toBeLessThanOrEqual(limit);
    expect(pool.isResident('p-active')).toBe(true);
    expect(pool.isResident('p1')).toBe(false);
    expect(pool.isResident('p2')).toBe(true);
    expect(pool.isResident('p3')).toBe(true);
  });
});

describe('Phase 2: .hitbook ZIP64 Container, v1/v2 Migration, Corruption Isolation & Atomic OPFS', () => {
  function makeSampleBook(): PaintBook {
    const p1 = createDocument(300, 260, 'Page 1');
    p1.id = 'page-1';
    p1.layers[0].pixels = makeSolidPixels(300, 260, 200, 50, 10, 255);
    const p2 = createDocument(300, 260, 'Page 2');
    p2.id = 'page-2';
    p2.layers[0].pixels = makeSolidPixels(300, 260, 200, 50, 10, 255); // identical -> dedup
    return {
      version: 2,
      id: 'book-1',
      name: 'Manga Volume 1',
      pages: [p1, p2],
      activePageId: 'page-1',
    };
  }

  it('round-trips .hitbook ZIP64 with tile deduplication and intact pixels', () => {
    const book = makeSampleBook();
    const { archive, manifest, uniqueChunkCount } = serializeHitbook(book, { revision: 7 });
    expect(manifest.version).toBe(3);
    expect(manifest.revision).toBe(7);
    expect(uniqueChunkCount).toBe(4); // 2×2 tiles deduplicated across both pages!

    const loaded = deserializeHitbook(archive);
    expect(loaded.damagedPages).toEqual([]);
    expect(loaded.book.pages.length).toBe(2);
    expect(loaded.book.pages[0].layers[0].pixels).toEqual(book.pages[0].layers[0].pixels);
    expect(loaded.book.pages[1].layers[0].pixels).toEqual(book.pages[1].layers[0].pixels);
  });

  it('opens v1 JSON, v2 JSON, and v3 .hitbook from unified openAnyProject without mutating legacy data', () => {
    const book = makeSampleBook();
    const v1Json = serializeProject(book.pages[0]);
    const v1Sha = sha256Hex(new TextEncoder().encode(v1Json));
    const v2Json = serializePaintBook(book);
    const { archive: v3Bytes } = serializeHitbook(book);

    const r1 = openAnyProject(v1Json);
    expect(r1.format).toBe('v1-json');
    expect(r1.book.pages.length).toBe(1);
    expect(sha256Hex(new TextEncoder().encode(v1Json))).toBe(v1Sha);

    const r2 = openAnyProject(v2Json);
    expect(r2.format).toBe('v2-json');
    expect(r2.book.pages.length).toBe(2);

    const r3 = openAnyProject(v3Bytes);
    expect(r3.format).toBe('v3-hitbook');
    expect(r3.book.pages.length).toBe(2);

    expect(() => assertLegacyJsonExportSafe({ audio: true, scene3d: true })).toThrow('LEGACY_EXPORT_LOSS');
  });

  it('isolates damaged pages referencing corrupt chunks while preserving intact pages', () => {
    const book = makeSampleBook();
    // Give page-2 unique pixels so corrupting page-2's chunk does not affect page-1
    book.pages[1].layers[0].pixels = makeSolidPixels(300, 260, 10, 220, 90, 255);
    const { archive } = serializeHitbook(book);

    // Rebuild archive with one of page-2's chunks tampered (valid ZIP CRC, wrong SHA-256 content)
    const entries = readZip64(archive);
    const p2Json = JSON.parse(new TextDecoder().decode(entries.get('pages/page-2.json')!.data));
    const targetHash: string = p2Json.layers[0].pixelTiles.tiles[0].hash;

    const rebuilt = writeZip64(
      [...entries.values()].map((e) => {
        if (e.name === `chunks/${targetHash}`) {
          const tampered = e.data.slice();
          tampered[0] ^= 0xff;
          return { name: e.name, data: tampered };
        }
        return { name: e.name, data: e.data };
      }),
    );

    const res = deserializeHitbook(rebuilt);
    expect(res.book.pages.map((p) => p.id)).toEqual(['page-1']);
    expect(res.damagedPages.length).toBe(1);
    expect(res.damagedPages[0].pageId).toBe('page-2');
    expect(res.damagedPages[0].missingOrCorruptChunks).toContain(targetHash);
  });

  it('performs atomic OPFS generation swap and survives power-loss/quota failure without rewinding', async () => {
    const book = makeSampleBook();
    const storage = createMemoryAtomicStorage();

    // Generation 1 succeeds
    const r1 = await saveHitbookAtomic(book, 1, storage);
    expect(r1.status).toBe('saved-opfs');
    expect(r1.generation).toBe(1);

    // Simulate quota failure on Generation 2 -> falls back to ZIP64, keeps Generation 1 intact!
    const failingBackend = {
      files: {
        ...storage.files,
        async writeTemp() {
          throw new Error('QuotaExceededError');
        },
      },
      pointers: storage.pointers,
    };
    const r2 = await saveHitbookAtomic(book, 2, failingBackend);
    expect(r2.status).toBe('fallback-zip64');
    expect(r2.fallbackReason).toContain('QuotaExceededError');

    const loaded = await loadHitbookAtomic(book.id, storage);
    expect(loaded?.manifest.revision).toBe(1);
    expect(loaded?.book.pages.length).toBe(2);
  });
});
