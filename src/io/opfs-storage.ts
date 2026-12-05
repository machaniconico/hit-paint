/**
 * Atomic OPFS generation persistence with IndexedDB-style single-transaction pointer swap
 * and automatic fallback to direct ZIP64 export when OPFS is unavailable or hits quota.
 */
import { deserializeHitbook, serializeHitbook, type HitbookDeserializeResult } from './hitbook';
import type { PaintBook } from '../types';
import { sameHitbookGeneration, type HitbookGenerationPointer as GenerationPointer } from '../core/hitbook-generation';

export interface AtomicFileBackend {
  /** Write without mutating the supplied bytes. */
  writeTemp(name: string, data: Uint8Array): Promise<void>;
  readFile(name: string): Promise<Uint8Array | null>;
  deleteFile(name: string): Promise<void>;
}

export interface GenerationPointerStore {
  getPointer(bookId: string): Promise<GenerationPointer | null>;
  /** Compare and replace as a single transaction. Rejection leaves the pointer unchanged. */
  publishIf(bookId: string, expected: GenerationPointer | null, next: GenerationPointer): Promise<boolean>;
}

export interface AtomicSaveResult {
  readonly status: 'saved-opfs' | 'fallback-zip64';
  readonly revision: number;
  readonly generation: number;
  readonly archive: Uint8Array;
  readonly fallbackReason?: string;
  readonly superseded?: true;
}

/**
 * In-memory backend useful for headless tests and power-loss fault injection.
 */
export function createMemoryAtomicStorage(): {
  files: AtomicFileBackend;
  pointers: GenerationPointerStore;
  rawFiles: Map<string, Uint8Array>;
} {
  const rawFiles = new Map<string, Uint8Array>();
  const ptrs = new Map<string, GenerationPointer>();

  return {
    rawFiles,
    files: {
      async writeTemp(name, data) {
        rawFiles.set(name, data.slice());
      },
      async readFile(name) {
        return rawFiles.get(name) ?? null;
      },
      async deleteFile(name) {
        rawFiles.delete(name);
      },
    },
    pointers: {
      async getPointer(bookId) {
        const pointer = ptrs.get(bookId);
        return pointer ? { ...pointer } : null;
      },
      async publishIf(bookId, expected, next) {
        const current = ptrs.get(bookId) ?? null;
        if (!sameHitbookGeneration(current, expected) || (current && next.revision <= current.revision)) return false;
        ptrs.set(bookId, { ...next });
        return true;
      },
    },
  };
}

interface PreparedHitbookSave {
  readonly bookId: string;
  readonly bookName: string;
  readonly revision: number;
  readonly archive: Uint8Array;
}

export function prepareHitbookSave(book: PaintBook, revision: number): PreparedHitbookSave {
  const { archive } = serializeHitbook(book, { revision });
  return { bookId: book.id, bookName: book.name, revision, archive };
}

export async function saveHitbookAtomic(
  book: PaintBook,
  revision: number,
  backend: { files: AtomicFileBackend; pointers: GenerationPointerStore } | null,
): Promise<AtomicSaveResult> {
  return savePreparedHitbookAtomic(prepareHitbookSave(book, revision), backend);
}

/** Verify a uniquely named file, then compare and publish its pointer atomically. */
export async function savePreparedHitbookAtomic(
  { bookId, bookName, revision, archive }: PreparedHitbookSave,
  backend: { files: AtomicFileBackend; pointers: GenerationPointerStore } | null,
): Promise<AtomicSaveResult> {
  let current: GenerationPointer | null = null;
  const fallback = (fallbackReason: string): AtomicSaveResult => ({
    status: 'fallback-zip64', revision, generation: current?.generation ?? 0, archive, fallbackReason,
  });
  const superseded = (): AtomicSaveResult => ({
    ...fallback('superseded by revision ' + current?.revision), superseded: true,
  });
  if (!backend) return fallback('OPFS unavailable');
  const { files, pointers } = backend;
  const remove = async (name: string) => {
    try { await files.deleteFile(name); } catch { /* A cleanup failure must not undo publication. */ }
  };

  let fileName: string | undefined;
  try {
    current = await pointers.getPointer(bookId);
    if (current && revision <= current.revision) return superseded();

    fileName = 'hitbook-' + crypto.randomUUID() + '.hitbook';
    await files.writeTemp(fileName, archive);
    const readBack = await files.readFile(fileName);
    if (!readBack) throw new Error('OPFS_READBACK_MISSING');
    if (readBack.length !== archive.length || readBack.some((byte, index) => byte !== archive[index])) {
      throw new Error('OPFS_VERIFY_FAILED');
    }
    const verified = deserializeHitbook(readBack);
    if (verified.damagedPages.length > 0 || verified.manifest.id !== bookId
      || verified.manifest.revision !== revision) {
      throw new Error('OPFS_VERIFY_FAILED');
    }

    while (!current || revision > current.revision) {
      const generation = (current?.generation ?? 0) + 1;
      if (await pointers.publishIf(bookId, current, { generation, fileName, revision, bookName })) {
        if (current) await remove(current.fileName);
        return { status: 'saved-opfs', revision, generation, archive };
      }
      const latest = await pointers.getPointer(bookId);
      if (sameHitbookGeneration(current, latest)) throw new Error('OPFS_POINTER_CONFLICT');
      current = latest;
      if (current && revision <= current.revision) break;
    }

    await remove(fileName);
    return superseded();
  } catch (err) {
    if (fileName) await remove(fileName);
    return fallback(err instanceof Error ? err.message : String(err));
  }
}

export async function loadHitbookAtomic(
  bookId: string,
  backend: { files: AtomicFileBackend; pointers: GenerationPointerStore },
): Promise<HitbookDeserializeResult | null> {
  let pointer = await backend.pointers.getPointer(bookId);
  while (pointer) {
    let data: Uint8Array | null;
    let readFailure: { error: unknown } | undefined;
    try {
      data = await backend.files.readFile(pointer.fileName);
    } catch (error) {
      readFailure = { error };
      data = null;
    }
    if (data) return deserializeHitbook(data);
    const latest = await backend.pointers.getPointer(bookId);
    if (sameHitbookGeneration(latest, pointer)) {
      if (readFailure) throw readFailure.error;
      return null;
    }
    pointer = latest;
  }
  return null;
}
