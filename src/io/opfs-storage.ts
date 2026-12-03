/**
 * Atomic OPFS generation persistence with IndexedDB-style single-transaction pointer swap
 * and automatic fallback to direct ZIP64 export when OPFS is unavailable or hits quota.
 */
import { deserializeHitbook, serializeHitbook, type HitbookDeserializeResult } from './hitbook';
import type { PaintBook } from '../types';

export interface AtomicFileBackend {
  writeTemp(name: string, data: Uint8Array): Promise<void>;
  readFile(name: string): Promise<Uint8Array | null>;
  deleteFile(name: string): Promise<void>;
}

export interface GenerationPointerStore {
  getPointer(bookId: string): Promise<{ generation: number; fileName: string; revision: number } | null>;
  setPointerAtomic(
    bookId: string,
    pointer: { generation: number; fileName: string; revision: number },
  ): Promise<void>;
}

export interface AtomicSaveResult {
  readonly status: 'saved-opfs' | 'fallback-zip64';
  readonly revision: number;
  readonly generation: number;
  readonly archive: Uint8Array;
  readonly fallbackReason?: string;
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
  const ptrs = new Map<string, { generation: number; fileName: string; revision: number }>();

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
        return ptrs.get(bookId) ?? null;
      },
      async setPointerAtomic(bookId, pointer) {
        ptrs.set(bookId, { ...pointer });
      },
    },
  };
}

/**
 * Atomic generation save:
 * 1. Serialize immutable snapshot of `book` at `revision`.
 * 2. Write to a new generation file (`<bookId>.gen-<N>.hitbook`).
 * 3. Re-read and verify ZIP64 + manifest + zero damaged pages BEFORE swapping pointer.
 * 4. Swap active generation pointer atomically; reject stale revisions so slow saves
 *    never rewind a newer committed generation.
 * 5. On OPFS failure / quota exceeded, fall back cleanly to returning the ZIP64 archive
 *    while leaving the previous committed generation untouched.
 */
export async function saveHitbookAtomic(
  book: PaintBook,
  revision: number,
  backend: { files: AtomicFileBackend; pointers: GenerationPointerStore } | null,
): Promise<AtomicSaveResult> {
  const { archive } = serializeHitbook(book, { revision });

  if (!backend) {
    return {
      status: 'fallback-zip64',
      revision,
      generation: 0,
      archive,
      fallbackReason: 'OPFS unavailable',
    };
  }

  const current = await backend.pointers.getPointer(book.id);
  if (current && revision < current.revision) {
    return {
      status: 'fallback-zip64',
      revision,
      generation: current.generation,
      archive,
      fallbackReason: `stale revision ${revision} < committed ${current.revision}`,
    };
  }

  const nextGen = (current?.generation ?? 0) + 1;
  const tempName = `${book.id}.gen-${nextGen}.hitbook`;

  try {
    await backend.files.writeTemp(tempName, archive);
    const readBack = await backend.files.readFile(tempName);
    if (!readBack) {
      throw new Error('OPFS_READBACK_MISSING');
    }
    const verified = deserializeHitbook(readBack);
    if (verified.damagedPages.length > 0 || verified.manifest.revision !== revision) {
      throw new Error('OPFS_VERIFY_FAILED');
    }

    // Re-check latest pointer to prevent race with a newer concurrent save
    const latest = await backend.pointers.getPointer(book.id);
    if (latest && revision < latest.revision) {
      await backend.files.deleteFile(tempName).catch(() => {});
      return {
        status: 'fallback-zip64',
        revision,
        generation: latest.generation,
        archive,
        fallbackReason: `superseded by revision ${latest.revision}`,
      };
    }

    await backend.pointers.setPointerAtomic(book.id, {
      generation: nextGen,
      fileName: tempName,
      revision,
    });

    if (current && current.fileName !== tempName) {
      await backend.files.deleteFile(current.fileName).catch(() => {});
    }

    return {
      status: 'saved-opfs',
      revision,
      generation: nextGen,
      archive,
    };
  } catch (err) {
    await backend.files.deleteFile(tempName).catch(() => {});
    return {
      status: 'fallback-zip64',
      revision,
      generation: current?.generation ?? 0,
      archive,
      fallbackReason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function loadHitbookAtomic(
  bookId: string,
  backend: { files: AtomicFileBackend; pointers: GenerationPointerStore },
): Promise<HitbookDeserializeResult | null> {
  const ptr = await backend.pointers.getPointer(bookId);
  if (!ptr) return null;
  const data = await backend.files.readFile(ptr.fileName);
  if (!data) return null;
  return deserializeHitbook(data);
}
