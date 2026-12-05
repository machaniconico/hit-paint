import { describe, expect, it } from 'vitest';
import { useStore, getActiveStroke } from '../../src/state/store';
import { activeLayer, createDocument } from '../../src/core/document';
import { createPaintBook } from '../../src/io/book';
import { createMemoryAtomicStorage, saveHitbookAtomic, loadHitbookAtomic } from '../../src/io/opfs-storage';
import { serializeHitbook, readZip64 } from '../../src/io/hitbook';

describe('O3: history snapshot ownership', () => {
  it('undo restores the start pixels if a published buffer is edited during a large stroke (raw mutation during the stroke)', () => {
    const get = useStore.getState;
    get().newDocument(512, 512, 'snapshot alias');
    get().setTool('brush');
    get().setBrush({ size: 8, hardness: 1, opacity: 1, flow: 1, pressureSize: false, pressureOpacity: false, tip: undefined });
    get().setPrimary({ r: 240, g: 40, b: 20, a: 255 });
    const layer = () => activeLayer(get().doc)!;
    const offset = (8 * 512 + 8) * 4;
    const pixels = layer().pixels!;
    const start = Array.from(pixels.subarray(offset, offset + 4));

    get().beginStroke({ x: 8.5, y: 8.5, pressure: 1, t: 0 });
    // Raw mutation of the buffer that was live at stroke-begin time, applied
    // mid-stroke (before endStroke commits the real brush result).
    pixels.set([77, 77, 77, 255], offset);
    get().endStroke();

    // The committed stroke result must win over the raw mid-stroke mutation.
    expect(Array.from(layer().pixels!.subarray(offset, offset + 4))).toEqual([240, 40, 20, 255]);

    get().undo();
    // And after undo, the pre-stroke pixels must be restored byte-exact -
    // the raw mutation on the retired alias must not leak into the restored buffer.
    const undo = Array.from(layer().pixels!.subarray(offset, offset + 4));
    expect(undo).toEqual(start);
  });

  it('a retired pixel alias cannot rewrite a full-snapshot undo', () => {
    const get = useStore.getState;
    get().newDocument(512, 512, 'retired alias');
    get().setTool('brush');
    get().setBrush({ size: 8, hardness: 1, opacity: 1, flow: 1, pressureSize: false, pressureOpacity: false, tip: undefined });
    get().setPrimary({ r: 240, g: 40, b: 20, a: 255 });
    const layer = () => activeLayer(get().doc)!;
    const retired = layer().pixels!;

    get().beginStroke({ x: 8.5, y: 8.5, pressure: 1, t: 0 });
    const coverage = getActiveStroke()!.engine.coverage;
    coverage[512 * 511 + 511] = 1;
    get().endStroke();

    expect(layer().pixels).not.toBe(retired);
    const committed = layer().pixels!;
    expect(committed[committed.length - 1]).toBe(255);

    const before = Array.from(retired.subarray(0, 4));
    // Mutate the now-retired alias after commit; it must be inert.
    retired.set([21, 22, 23, 255], 0);
    get().undo();
    const after = Array.from(layer().pixels!.subarray(0, 4));
    expect(after).toEqual(before);
  });
});

describe('O2: saveHitbookAtomic ownership and compare-and-publish', () => {
  it('an older concurrent save cannot delete a newer verified generation (slower write race)', async () => {
    const book = createPaintBook(createDocument(8, 8, 'concurrent save'));
    const backend = createMemoryAtomicStorage();
    const originalWrite = backend.files.writeTemp.bind(backend.files);
    let didEnter!: () => void;
    let allowOlder!: () => void;
    const entered = new Promise<void>((r) => (didEnter = r));
    const gate = new Promise<void>((r) => (allowOlder = r));
    let writes = 0;
    backend.files.writeTemp = async (name, data) => {
      if (++writes === 1) {
        didEnter();
        await gate;
      }
      await originalWrite(name, data);
    };

    const older = saveHitbookAtomic(book, 1, backend);
    await entered;
    const newer = await saveHitbookAtomic(book, 2, backend);
    expect(newer.status).toBe('saved-opfs');
    expect((await loadHitbookAtomic(book.id, backend))?.manifest.revision).toBe(2);

    allowOlder();
    const old = await older;
    expect(old.status).toBe('fallback-zip64');

    const latest = await loadHitbookAtomic(book.id, backend);
    expect(latest?.manifest.revision).toBe(2);
  });

  it('a stale compare/write cannot publish an older revision pointer after a newer commit', async () => {
    const book = createPaintBook(createDocument(8, 8, 'pointer race'));
    const backend = createMemoryAtomicStorage();

    // The spec proposes pointers.publishIf(bookId, expectedPointer|null, nextPointer) as the
    // single compare-and-publish operation (O2.2). If a candidate implementation exposes it,
    // exercise that CAS contract directly. Otherwise fall back to exercising base's current
    // getPointer/setPointerAtomic pair (no CAS today), which this test documents as racy: the
    // required outcome (pointer stays on the newer revision) must still hold once O2 is fixed.
    // `setPointerAtomic` is not part of the documented candidate type, so the legacy fallback
    // below reaches it only through Reflect with explicit argument types, never a static cast.
    type PointerRecord = { generation: number; fileName: string; revision: number };
    const pointers = backend.pointers as unknown as {
      getPointer: (bookId: string) => Promise<PointerRecord | null>;
      publishIf?: (
        bookId: string,
        expected: PointerRecord | null,
        next: PointerRecord,
      ) => Promise<boolean>;
    };

    if (typeof pointers.publishIf === 'function') {
      const publishIf = pointers.publishIf.bind(pointers);
      const bookId = book.id;
      const first = await publishIf(bookId, null, { generation: 1, fileName: 'a', revision: 1 });
      expect(first).toBe(true);
      const second = await publishIf(bookId, { generation: 1, fileName: 'a', revision: 1 }, {
        generation: 2,
        fileName: 'b',
        revision: 2,
      });
      expect(second).toBe(true);
      // A stale compare against the now-superseded (gen 1) expected pointer must fail and
      // must not touch the pointer that is already on revision 2.
      const stalePublish = await publishIf(bookId, { generation: 1, fileName: 'a', revision: 1 }, {
        generation: 3,
        fileName: 'c',
        revision: 1,
      });
      expect(stalePublish).toBe(false);
      const finalPointer = await pointers.getPointer(bookId);
      expect(finalPointer?.revision).toBe(2);
      return;
    }

    let didEnter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (didEnter = r));
    const gate = new Promise<void>((r) => (release = r));
    type SetPointerAtomic = (id: string, pointer: PointerRecord) => Promise<void>;
    const rawPointers: object = backend.pointers;
    const set = (Reflect.get(rawPointers, 'setPointerAtomic') as SetPointerAtomic).bind(rawPointers);
    const patched: SetPointerAtomic = async (id, pointer) => {
      if (pointer.revision === 1) {
        didEnter();
        await gate;
      }
      await set(id, pointer);
    };
    Reflect.set(rawPointers, 'setPointerAtomic', patched);

    const old = saveHitbookAtomic(book, 1, backend);
    await entered;
    const fresh = await saveHitbookAtomic(book, 2, backend);
    expect(fresh.status).toBe('saved-opfs');
    release();
    await old;

    const pointer = await pointers.getPointer(book.id);
    const latest = await loadHitbookAtomic(book.id, backend);
    // O2.2 requires the pointer to always reference the newer, already-verified revision -
    // a stale in-flight write for revision 1 must never clobber it after the fact.
    expect(pointer?.revision).toBe(2);
    expect(latest?.manifest.revision).toBe(2);
  });
});

describe('O4: tile codecs encode the declared format', () => {
  it('the declared codecs encode the corresponding ZIP method and file format', () => {
    const book = createPaintBook(createDocument(8, 8, 'codec'));
    const raw = serializeHitbook(book, { codec: 'raw/STORE' });
    const def = serializeHitbook(book, { codec: 'raw/Deflate' });
    const png = serializeHitbook(book, { codec: 'png/STORE' });
    const method = (a: Uint8Array) => new DataView(a.buffer, a.byteOffset, a.byteLength).getUint16(8, true);
    const chunk = (a: Uint8Array) => [...readZip64(a)].find(([k]) => k.startsWith('chunks/'))![1].data;
    const c = chunk(png.archive);

    // raw/STORE must stay method 0 (uncompressed).
    expect(method(raw.archive)).toBe(0);
    // raw/Deflate must actually be ZIP method 8, not a mislabeled STORE entry.
    expect(method(def.archive)).toBe(8);
    // png/STORE must contain a real PNG (signature + IHDR), not raw pixel bytes under a PNG label.
    expect(Array.from(c.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  });
});
