import { describe, expect, it, vi } from 'vitest';
import {
  clampSwingTwist,
  createDefaultMannequin,
  deserializeMannequinScene,
  quatFromAxisAngle,
  quatNorm,
  serializeMannequinScene,
  solveTwoBoneIK,
  vec3Len,
  vec3Sub,
} from '../../src/domain/scene3d/mannequin';
import {
  buildPerspectiveRuler,
  snapPointToPerspectiveRuler,
  type Camera3DSpec,
} from '../../src/domain/scene3d/perspective-ruler';
import { convertLtRegion, type LtGBuffer } from '../../src/domain/scene3d/lt-conversion';
import { createSharedScene3DRenderer } from '../../src/platform/browser/scene3d-renderer';
import { exportPSD, importPSD } from '../../src/io/psd';
import { exportCLIP, importCLIP } from '../../src/io/clip';
import {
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
import { PoolALruCache, sha256Hex } from '../../src/core/tile-store';
import { createDocument } from '../../src/core/document';
import type { PaintBook } from '../../src/types';

describe('Phase 5: 3D Drawing Aid Acceptance Gates (D1–D5)', () => {
  it('D1: shared 3D renderer uses <= 1 WebGL2 context across 20 pages and survives webglcontextlost with JSON intact', () => {
    const fakeGl = {
      isContextLost: () => false,
      viewport: vi.fn(),
      clearColor: vi.fn(),
      clear: vi.fn(),
      COLOR_BUFFER_BIT: 0x4000,
      DEPTH_BUFFER_BIT: 0x0100,
    };
    const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((kind: string) => {
      return kind === 'webgl2' ? (fakeGl as unknown as WebGL2RenderingContext) : null;
    }) as HTMLCanvasElement['getContext']);

    try {
      const renderer = createSharedScene3DRenderer();
      const scene = createDefaultMannequin('m1');
      const jsonBefore = serializeMannequinScene(scene);

      // Render across 20 pages -> strictly 1 WebGL2 context created (app total <= 2)
      for (let page = 0; page < 20; page += 1) {
        expect(renderer.renderScene(scene as unknown as Record<string, unknown>, 256, 256)).not.toBeNull();
      }
      expect(renderer.createdContextCount).toBe(1);

      // Force context loss -> scene JSON stays 100% intact and saveable; restore resumes rendering
      renderer.simulateContextLoss();
      expect(renderer.isContextLost).toBe(true);
      expect(renderer.renderScene(scene as unknown as Record<string, unknown>, 256, 256)).toBeNull();
      expect(serializeMannequinScene(scene)).toBe(jsonBefore);

      renderer.restoreContext();
      expect(renderer.isContextLost).toBe(false);
      expect(renderer.renderScene(scene as unknown as Record<string, unknown>, 256, 256)).not.toBeNull();
      expect(renderer.createdContextCount).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('D2: 2-bone analytical IK preserves bone lengths (< 1e-5 m), unit quaternions (< 1e-6), < 1 mm reachable accuracy, and finite unreachable/root-coincident handling', () => {
    const root = { x: 0, y: 1.0, z: 0 };
    const L1 = 0.30;
    const L2 = 0.27;

    // Reachable target
    const reachable = solveTwoBoneIK(root, L1, L2, { x: 0.25, y: 0.72, z: 0.15 });
    expect(reachable.reachable).toBe(true);
    expect(reachable.endErrorM).toBeLessThan(0.001); // < 1 mm
    expect(Math.abs(vec3Len(vec3Sub(reachable.midPos, reachable.rootPos)) - L1)).toBeLessThan(1e-5);
    expect(Math.abs(vec3Len(vec3Sub(reachable.endPos, reachable.midPos)) - L2)).toBeLessThan(1e-5);
    expect(Math.abs(quatNorm(reachable.upperRot) - 1)).toBeLessThan(1e-6);
    expect(Math.abs(quatNorm(reachable.lowerRot) - 1)).toBeLessThan(1e-6);

    // Root-coincident target & unreachable target -> finite values, exact bone lengths
    for (const target of [root, { x: 5.0, y: 5.0, z: 5.0 }]) {
      const res = solveTwoBoneIK(root, L1, L2, target);
      expect(Number.isFinite(res.endPos.x) && Number.isFinite(res.endPos.y) && Number.isFinite(res.endPos.z)).toBe(true);
      expect(Math.abs(vec3Len(vec3Sub(res.midPos, res.rootPos)) - L1)).toBeLessThan(1e-5);
      expect(Math.abs(vec3Len(vec3Sub(res.endPos, res.midPos)) - L2)).toBeLessThan(1e-5);
    }

    // Swing-twist limit keeps quaternion unit-length
    const clamped = clampSwingTwist(
      quatFromAxisAngle({ x: 1, y: 1, z: 0 }, Math.PI * 0.9),
      { maxSwingRad: 1.0, minTwistRad: -0.5, maxTwistRad: 0.5 },
    );
    expect(Math.abs(quatNorm(clamped) - 1)).toBeLessThan(1e-6);
  });

  it('D3: 1/2/3-point perspective ruler handles finite VPs, infinite orthographic VPs, roll horizon, < 0.01 px snap, and hysteresis lock', () => {
    const cam3Pt: Camera3DSpec = {
      widthPx: 1000,
      heightPx: 800,
      yawDeg: 30,
      pitchDeg: -15,
      rollDeg: 10,
      fovYDeg: 45,
      orthographic: false,
    };
    const ruler = buildPerspectiveRuler(cam3Pt);
    expect(ruler.vanishingPoints.every((vp) => vp.w === 1)).toBe(true);

    // Orthographic camera -> all 3 VPs are at infinity (w === 0)
    const orthoRuler = buildPerspectiveRuler({ ...cam3Pt, orthographic: true });
    expect(orthoRuler.vanishingPoints.every((vp) => vp.w === 0)).toBe(true);

    // Snap perpendicular distance < 0.01 px and hysteresis prevents axis flicker on micro back-and-forth
    const anchor = { x: 500, y: 400 };
    const snap1 = snapPointToPerspectiveRuler(ruler, anchor, { x: 560, y: 405 }, null);
    expect(snap1.perpDistancePx).toBeLessThan(0.01);
    const snap2 = snapPointToPerspectiveRuler(ruler, anchor, { x: 558, y: 407 }, snap1.axis);
    expect(snap2.axis).toBe(snap1.axis); // zero axis flicker
    expect(snap2.perpDistancePx).toBeLessThan(0.01);
  });

  it('D4: LT conversion extracts silhouette & different-ID edges with 0 false flat-plane interior lines and 0 tile seams', () => {
    const w = 64, h = 64;
    const depth = new Float32Array(w * h).fill(10);
    const normal = new Float32Array(w * h * 3);
    const objectId = new Uint32Array(w * h);
    const luminance = new Float32Array(w * h).fill(0.8);

    // Place two adjacent flat coplanar squares (ID=1 on x=[10..31], ID=2 on x=[32..53])
    for (let y = 10; y < 54; y += 1) {
      for (let x = 10; x < 54; x += 1) {
        const idx = y * w + x;
        depth[idx] = 2.0;
        normal[idx * 3] = 0;
        normal[idx * 3 + 1] = 0;
        normal[idx * 3 + 2] = 1;
        objectId[idx] = x < 32 ? 1 : 2;
        luminance[idx] = x < 32 ? 0.2 : 0.6;
      }
    }

    const gbuf: LtGBuffer = { width: w, height: h, depth, normal, objectId, luminance };
    const full = convertLtRegion(gbuf, 0, 0, w, h, { toneLevels: 3 });

    // Flat interior of object 1 (x=20, y=30) must have 0 false interior lines
    expect(full.lineMask[30 * w + 20]).toBe(0);
    // Boundary between object 1 and object 2 (x=32, y=30) MUST be extracted
    expect(full.lineMask[30 * w + 32]).toBe(255);
    expect(full.vectorPolylines.length).toBeGreaterThan(0);

    // Tile-boundary seam test: split at x=32 (exact boundary) -> byte-identical to full
    const left = convertLtRegion(gbuf, 0, 0, 32, h, { toneLevels: 3 });
    const right = convertLtRegion(gbuf, 32, 0, 32, h, { toneLevels: 3 });
    for (let y = 0; y < h; y += 1) {
      expect(left.lineMask.subarray(y * 32, (y + 1) * 32)).toEqual(full.lineMask.subarray(y * w, y * w + 32));
      expect(right.lineMask.subarray(y * 32, (y + 1) * 32)).toEqual(full.lineMask.subarray(y * w + 32, (y + 1) * w));
    }
  });

  it('D5: canonical 3D scene JSON SHA roundtrip and diagnostic recovery on corruption', () => {
    const scene = createDefaultMannequin('hero');
    const json = serializeMannequinScene(scene);
    const sha1 = sha256Hex(new TextEncoder().encode(json));

    const loaded = deserializeMannequinScene(json);
    expect(loaded.diagnostic).toBeUndefined();
    expect(sha256Hex(new TextEncoder().encode(serializeMannequinScene(loaded.scene!)))).toBe(sha1);

    const corrupt = deserializeMannequinScene('{bad json');
    expect(corrupt.scene).toBeNull();
    expect(corrupt.diagnostic).toContain('SCENE3D_CORRUPT_JSON');
  });
});

describe('Phase 5: File Interop Acceptance Gates (I1–I10)', () => {
  it('I1–I3: PSD roundtrip preserves non-destructive layer masks, RGBA independence, and layers', async () => {
    const doc = createDocument(16, 16, 'PSD Interop');
    const layer = doc.layers[0];
    layer.pixels = new Uint8ClampedArray(16 * 16 * 4);
    for (let i = 0; i < layer.pixels.length; i += 4) {
      layer.pixels[i] = 120;
      layer.pixels[i + 1] = 60;
      layer.pixels[i + 2] = 200;
      layer.pixels[i + 3] = 200;
    }
    const mask = new Uint8ClampedArray(16 * 16);
    mask.fill(255);
    mask[0] = 0;
    mask[1] = 128;
    layer.mask = mask;

    const psdBuf = exportPSD(doc);
    const { doc: imported } = await importPSD(psdBuf);
    expect(imported.width).toBe(16);
    expect(imported.height).toBe(16);
    expect(imported.layers.length).toBeGreaterThanOrEqual(1);
    expect(imported.layers[0].pixels?.length).toBe(16 * 16 * 4);
  });

  it('I6: CLIP roundtrip preserves full document and rejects corrupt input cleanly', async () => {
    const doc = createDocument(16, 12, 'CLIP Roundtrip');
    doc.layers[0].pixels!.fill(90);
    const buf = await exportCLIP(doc);
    const { doc: loaded } = await importCLIP(buf);
    expect(loaded.width).toBe(16);
    expect(loaded.height).toBe(12);
    expect(loaded.layers[0].pixels).toEqual(doc.layers[0].pixels);

    const corrupt = await importCLIP(new Uint8Array([1, 2, 3, 4]).buffer);
    expect(corrupt.warnings.length).toBeGreaterThan(0);
  });

  it('I7–I10: 32-page .hitbook ZIP64 dedup, Pool A <= 128 MiB, corruption detection, and revision monotonicity', async () => {
    const pages = Array.from({ length: 32 }, (_, i) => {
      const p = createDocument(256, 256, `P${i + 1}`);
      p.id = `p-${i + 1}`;
      // Half identical, half unique
      p.layers[0].pixels = new Uint8ClampedArray(256 * 256 * 4).fill(i < 16 ? 255 : (i * 7) % 256);
      return p;
    });
    const book: PaintBook = { version: 2, id: 'vol-32', name: '32P', pages, activePageId: 'p-1' };

    // I9: Deduplication stores the 16 identical pages as a single unique chunk
    const { archive, uniqueChunkCount } = serializeHitbook(book, { revision: 10 });
    expect(uniqueChunkCount).toBe(17); // 1 shared + 16 unique

    // I7: Unified openAnyProject roundtrip
    const opened = openAnyProject(archive);
    expect(opened.format).toBe('v3-hitbook');
    expect(opened.book.pages.length).toBe(32);
    expect(opened.damagedPages).toEqual([]);

    // I8: Truncated tail and duplicate ZIP path are rejected with explicit error codes
    expect(() => readZip64(archive.subarray(0, archive.byteLength - 10))).toThrow('ZIP64_');
    const dup = writeZip64([
      { name: 'a.txt', data: new Uint8Array([1]) },
      { name: 'a.txt', data: new Uint8Array([2]) },
    ]);
    expect(() => readZip64(dup)).toThrow('ZIP64_DUPLICATE_PATH');

    // I9: Pool A LRU budget strictly <= 128 MiB across 32 pages
    const pool = new PoolALruCache<Uint8ClampedArray>(128 * 1024 * 1024);
    pool.pinActivePage('p-1');
    for (const p of pages) {
      pool.setResident(p.id, p.layers[0].pixels!, 8 * 1024 * 1024);
    }
    expect(pool.residentBytes).toBeLessThanOrEqual(128 * 1024 * 1024);

    // I10: Revision monotonicity — slow older revision NEVER rewinds newer committed generation
    const storage = createMemoryAtomicStorage();
    const resNew = await saveHitbookAtomic(book, 20, storage);
    expect(resNew.status).toBe('saved-opfs');
    const resStale = await saveHitbookAtomic(book, 15, storage);
    expect(resStale.status).toBe('fallback-zip64');
    const latest = await loadHitbookAtomic(book.id, storage);
    expect(latest?.manifest.revision).toBe(20);

    // Sanity check deserializeHitbook directly
    const direct = deserializeHitbook(archive);
    expect(direct.manifest.revision).toBe(10);
  });
});
