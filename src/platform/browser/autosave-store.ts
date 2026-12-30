import { decodeBook } from '../../core/document';

export const AUTOSAVE_DB_NAME = 'hitpaint-autosave-v1';
export const AUTOSAVE_DB_VERSION = 1;

export interface AutosaveRef {
  readonly slotId: string
  readonly snapshotId: string
}

export interface AutosaveMetadata extends AutosaveRef {
  readonly schemaVersion: 1
  readonly projectId: string
  readonly documentName: string
  readonly pageCount: number
  readonly activePageId: string
  readonly savedAt: number
  readonly revision: number
}

export interface AutosaveSnapshot extends AutosaveMetadata {
  readonly bookJson: string
}

export interface AutosaveScan {
  readonly candidates: readonly AutosaveMetadata[]
  readonly invalidCount: number
  readonly quarantineFailed: boolean
}

export type AutosaveStorageErrorCode =
  | 'unavailable'
  | 'quota'
  | 'blocked'
  | 'versionchange'
  | 'storage'

export class AutosaveStorageError extends Error {
  constructor(readonly code: AutosaveStorageErrorCode, readonly cause?: unknown) {
    super(code);
    this.name = 'AutosaveStorageError';
  }
}

export interface AutosaveStore {
  scan(): Promise<AutosaveScan>
  read(ref: AutosaveRef): Promise<AutosaveSnapshot | null>
  write(
    snapshot: AutosaveSnapshot,
    expectedSnapshotId: string | null,
  ): Promise<boolean>
  remove(ref: AutosaveRef): Promise<'removed' | 'missing' | 'changed'>
  close(): void
}

const snapshots = 'snapshots';
const quarantine = 'quarantine';
const maxAge = 30 * 86400000;

function storageError(error: unknown, fallback: AutosaveStorageErrorCode = 'storage') {
  if (error instanceof AutosaveStorageError) return error;
  const name = (error as Error | null)?.name;
  return new AutosaveStorageError(name === 'QuotaExceededError' ? 'quota' :
    name === 'SecurityError' || name === 'VersionError' ? 'unavailable' : fallback, error);
}

export function openAutosaveStore(factory?: IDBFactory): Promise<AutosaveStore> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = (factory ?? globalThis.indexedDB).open(AUTOSAVE_DB_NAME, AUTOSAVE_DB_VERSION);
    } catch (error) {
      reject(storageError(error, 'unavailable'));
      return;
    }
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new AutosaveStorageError('blocked'));
    };
    request.onerror = () => reject(storageError(request.error, 'unavailable'));
    request.onupgradeneeded = () => {
      if (blocked) return request.transaction?.abort();
      request.result.createObjectStore(snapshots, { keyPath: 'slotId' });
      request.result.createObjectStore(quarantine);
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(connectedStore(request.result));
    };
  });
}

function valid(value: unknown, key: IDBValidKey): value is AutosaveSnapshot {
  const row = value as AutosaveSnapshot;
  return row?.schemaVersion === 1 && row.slotId === key &&
    [row.slotId, row.snapshotId, row.projectId, row.activePageId].every(id => typeof id === 'string' && id.trim()) &&
    typeof row.documentName === 'string' && typeof row.bookJson === 'string' &&
    [row.savedAt, row.revision, row.pageCount].every(n => Number.isSafeInteger(n) && n >= 0) && row.pageCount > 0;
}

function matchesBook(row: AutosaveSnapshot) {
  if (!decodeBook) throw new AutosaveStorageError('storage');
  try {
    const book = decodeBook(row.bookJson);
    return book.id === row.projectId && book.name === row.documentName && book.pages.length === row.pageCount &&
      book.activePageId === row.activePageId && JSON.parse(row.bookJson).version === 2;
  } catch (error) {
    if (error instanceof RangeError || /out of memory|allocation failed/i.test(String(error))) return 'resource-error';
    return false;
  }
}

function connectedStore(db: IDBDatabase): AutosaveStore & { readonly closed: boolean } {
  let closed: AutosaveStorageErrorCode | undefined;
  function invalidate(code: AutosaveStorageErrorCode) {
    if (closed) return;
    closed = code;
    db.close();
  }
  db.onversionchange = () => invalidate('versionchange');
  db.onclose = () => invalidate('storage');

  // Run request continuations synchronously while the transaction is active.
  function transaction<T>(names: string[], mode: 'readonly' | 'readwrite',
    run: (tx: IDBTransaction, emit: (result: T) => void, guard: (fn: () => void) => () => void) => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (closed) throw new AutosaveStorageError(closed);
      let tx: IDBTransaction;
      try {
        tx = mode === 'readwrite' ? db.transaction(names, mode, { durability: 'strict' }) : db.transaction(names, mode);
      } catch (error) {
        if (mode !== 'readwrite' || !(error instanceof TypeError)) throw error;
        tx = db.transaction(names, mode);
      }
      let result: T;
      let failure: unknown;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(storageError(failure ?? tx.error, closed));
      const guard = (fn: () => void) => () => {
        try { fn(); } catch (error) {
          failure = error;
          tx.abort();
        }
      };
      guard(() => run(tx, value => { result = value; }, guard))();
    }).catch(error => { throw storageError(error); });
  }

  function access<T>(key: IDBValidKey, mode: 'readonly' | 'readwrite',
    apply: (row: unknown, store: IDBObjectStore, tx: IDBTransaction) => T, names = [snapshots]) {
    return transaction<T>(names, mode, (tx, emit, guard) => {
      const store = tx.objectStore(snapshots);
      const request = store.get(key);
      request.onsuccess = guard(() => emit(apply(request.result, store, tx)));
    });
  }

  function prune() {
    return transaction<void>([quarantine], 'readwrite', (tx, emit, guard) => {
      const store = tx.objectStore(quarantine);
      const request = store.openCursor();
      const keep: { key: IDBValidKey; time: number }[] = [];
      request.onsuccess = guard(() => {
        const cursor = request.result;
        if (!cursor) return emit();
        const time = cursor.value?.quarantinedAt;
        if (!Number.isSafeInteger(time) || time < Date.now() - maxAge) store.delete(cursor.primaryKey);
        else {
          keep.push({ key: cursor.primaryKey, time });
          keep.sort((a, b) => b.time - a.time);
          if (keep.length > 3) store.delete(keep.pop()!.key);
        }
        cursor.continue();
      });
    });
  }

  return {
    get closed() { return !!closed; },
    close: () => invalidate('storage'),
    read: ({ slotId, snapshotId }) => access(slotId, 'readonly', row =>
      valid(row, slotId) && row.snapshotId === snapshotId ? row : null),
    write: (snapshot, expected) => access(snapshot.slotId, 'readwrite', (row, store) => {
      if (!valid(snapshot, snapshot.slotId) || snapshot.snapshotId === expected) return false;
      if (expected === null ? row !== undefined : !valid(row, snapshot.slotId) || row.snapshotId !== expected) return false;
      store.put(snapshot);
      return true;
    }),
    remove: ({ slotId, snapshotId }) => access(slotId, 'readwrite', (row, store) => {
      if (row === undefined) return 'missing';
      if (!valid(row, slotId) || row.snapshotId !== snapshotId) return 'changed';
      store.delete(slotId);
      return 'removed';
    }),
    async scan() {
      // Keep only keys between transactions. Decode one book at a time outside IDB.
      const keys = await transaction<IDBValidKey[]>([snapshots], 'readonly', (tx, emit, guard) => {
        const result: IDBValidKey[] = [];
        const request = tx.objectStore(snapshots).openCursor();
        request.onsuccess = guard(() => {
          const cursor = request.result;
          if (!cursor) return emit(result);
          result.push(cursor.primaryKey);
          cursor.continue();
        });
      });
      const candidates: AutosaveMetadata[] = [];
      let invalidCount = 0;
      let quarantineFailed = false;
      for (const key of keys) {
        const row = await access(key, 'readonly', value => value);
        if (row === undefined || (row as AutosaveSnapshot)?.schemaVersion > 1) continue;
        const envelope = valid(row, key);
        if (envelope) {
          const match = matchesBook(row);
          if (match === 'resource-error') continue;
          if (match) {
            const { bookJson, ...metadata } = row;
            candidates.push(metadata);
            continue;
          }
        }
        invalidCount++;
        try {
          await access(key, 'readwrite', (raw, store, tx) => {
            if (raw === undefined || (raw as AutosaveSnapshot)?.schemaVersion > 1) return;
            if (envelope ? (raw as AutosaveSnapshot)?.snapshotId !== row.snapshotId : valid(raw, key)) return;
            const reason = envelope ? 'invalid-book' : 'invalid-envelope';
            tx.objectStore(quarantine).put({ raw, reason, quarantinedAt: Date.now() }, key);
            store.delete(key);
          }, [snapshots, quarantine]);
        } catch { quarantineFailed = true; }
      }
      try { await prune(); } catch { quarantineFailed = true; }
      candidates.sort((a, b) => b.savedAt - a.savedAt || (a.slotId < b.slotId ? -1 : 1));
      return { candidates, invalidCount, quarantineFailed };
    },
  };
}
