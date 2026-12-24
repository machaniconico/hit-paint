/**
 * R3 acceptance (OPFS-first browser save, prepare/save split) -- headless backend-seam slice.
 * Independent author; no production edits. Full exhaustive-schedule (G8-G12) and UI (G3-G6)
 * acceptance live in follow-up additions to this same file. Real-Chromium (G14) is a
 * separate operator-run harness, not here.
 */
import { describe, expect, it } from 'vitest';
import { createDocument } from '../../src/core/document';
import type { PaintBook } from '../../src/types';
import { createMemoryAtomicStorage, saveHitbookAtomic } from '../../src/io/opfs-storage';

function book(id: string, name: string): PaintBook {
  const p = createDocument(8, 8, 'P1');
  p.id = 'p-1';
  return { version: 2, id, name, pages: [p], activePageId: 'p-1' };
}

describe('G11b/e: equal-revision committed pointer is never replaced', () => {
  it('a later attempt at the SAME revision but DIFFERENT content never overwrites the first committed winner', async () => {
    const backend = createMemoryAtomicStorage();
    const id = 'eq-rev-book';

    const first = await saveHitbookAtomic(book(id, 'first-content'), 5, backend);
    expect(first.status).toBe('saved-opfs');

    // Strict pending order: the second attempt's pointer snapshot is taken only
    // AFTER the first has already committed, so it legitimately observes `current`
    // at revision 5 before deciding to (wrongly, if buggy) replace it.
    const pointerAfterFirst = await backend.pointers.getPointer(id);
    expect(pointerAfterFirst?.revision).toBe(5);

    const second = await saveHitbookAtomic(book(id, 'second-content-DIFFERENT'), 5, backend);

    const finalPointer = await backend.pointers.getPointer(id);
    expect(finalPointer?.revision).toBe(5);
    // The stored bytes at the pointer must still decode to the FIRST winner's content,
    // not the second (equal-revision) attempt's, regardless of what saveHitbookAtomic
    // reported for `second`.
    const storedBytes = await backend.files.readFile(finalPointer!.fileName);
    expect(storedBytes).not.toBeNull();
    const text = Buffer.from(storedBytes!).toString('latin1');
    expect(text.includes('first-content')).toBe(true);
    expect(text.includes('second-content-DIFFERENT')).toBe(false);

    // This is the G11e split the brief calls out: on adb6c47 the CAS loop's
    // `while (!current || revision >= current.revision)` treats an EQUAL revision
    // as still eligible to retry-publish, so an equal-revision loser can win the
    // race against a first committed winner if it reads the pointer before the
    // first commits. This assertion intentionally fails against that semantics
    // until the equal-revision case is excluded by strict `>`.
    expect(second.status).toBe('fallback-zip64');
  });
});

describe('prepare/save split: capture-then-mutate must not affect the stored bytes', () => {
  it('mutating a prepared save\'s underlying byte/name after prepare() does not change what gets stored', async () => {
    const mod = await import('../../src/io/opfs-storage');
    const prepareHitbookSave = Reflect.get(mod, 'prepareHitbookSave') as
      | ((b: PaintBook, revision: number) => unknown)
      | undefined;
    const savePreparedHitbookAtomic = Reflect.get(mod, 'savePreparedHitbookAtomic') as
      | ((prepared: unknown, backend: unknown) => Promise<{ status: string; archive: Uint8Array }>)
      | undefined;

    // Baseline RED: neither export exists yet on adb6c47 / this worktree's
    // preserved saveHitbookAtomic-only module.
    expect(typeof prepareHitbookSave).toBe('function');
    expect(typeof savePreparedHitbookAtomic).toBe('function');
    if (typeof prepareHitbookSave !== 'function' || typeof savePreparedHitbookAtomic !== 'function') {
      return;
    }

    const backend = createMemoryAtomicStorage();
    const b = book('prep-book', 'original-bytes');
    const prepared = prepareHitbookSave(b, 3) as Record<string, unknown>;

    // Snapshot what prepare captured, independent of any later mutation.
    const capturedArchive = Reflect.get(prepared, 'archive') as Uint8Array | undefined;
    const originalSnapshot = capturedArchive ? Uint8Array.from(capturedArchive) : null;

    // Mutate the book's page name AFTER prepare -- a buggy lazy-capture
    // implementation would pick this up when it later re-serializes.
    b.pages[0].name = 'MUTATED-AFTER-PREPARE';
    // Also try to tamper with the prepared file name field directly, if present.
    if ('fileName' in prepared && typeof prepared.fileName === 'string') {
      Reflect.set(prepared, 'fileName', prepared.fileName + '-tampered');
    }

    const result = await savePreparedHitbookAtomic(prepared, backend);
    expect(result.status).toBe('saved-opfs');

    if (originalSnapshot) {
      expect(result.archive.length).toBe(originalSnapshot.length);
      expect(Array.from(result.archive)).toEqual(Array.from(originalSnapshot));
    }
    const storedText = Buffer.from(result.archive).toString('latin1');
    expect(storedText.includes('MUTATED-AFTER-PREPARE')).toBe(false);
  });
});
