import { sameHitbookGeneration, type HitbookGenerationPointer } from '../../core/hitbook-generation';

const DATABASE = 'hitpaint-hitbook';
const POINTERS = 'generations';
const DIRECTORY = 'hitpaint-hitbooks';

export interface BrowserSavedHitbook {
  id: string;
  name: string;
  revision: number;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    let blocked = false;
    request.onupgradeneeded = () => { request.result.createObjectStore(POINTERS); };
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Saved works database is busy'));
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

function transaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  perform: (store: IDBObjectStore, emit: (value: T) => void) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = mode === 'readwrite'
      ? db.transaction(POINTERS, mode, { durability: 'strict' })
      : db.transaction(POINTERS, mode);
    let result: T;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error ?? new Error('Saved works transaction aborted'));
    try {
      perform(tx.objectStore(POINTERS), (value) => { result = value; });
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

function storageFor(root: FileSystemDirectoryHandle, database: IDBDatabase) {
  return {
    files: {
      async writeTemp(name: string, bytes: Uint8Array): Promise<void> {
        const file = await root.getFileHandle(name, { create: true });
        const stream = await file.createWritable();
        try {
          await stream.write(bytes as Uint8Array<ArrayBuffer>);
          await stream.close();
        } catch (error) {
          await stream.abort().catch(() => {});
          throw error;
        }
      },
      async readFile(name: string): Promise<Uint8Array | null> {
        try {
          const handle = await root.getFileHandle(name);
          return new Uint8Array(await (await handle.getFile()).arrayBuffer());
        } catch (error) {
          if (error instanceof DOMException && error.name === 'NotFoundError') return null;
          throw error;
        }
      },
      deleteFile(name: string): Promise<void> {
        return root.removeEntry(name);
      },
    },
    pointers: {
      getPointer(id: string): Promise<HitbookGenerationPointer | null> {
        return transaction(database, 'readonly', (store, emit) => {
          const request = store.get(id);
          request.onsuccess = () => emit(request.result ?? null);
        });
      },
      publishIf(id: string, expected: HitbookGenerationPointer | null, next: HitbookGenerationPointer): Promise<boolean> {
        return transaction(database, 'readwrite', (store, emit) => {
          const read = store.get(id);
          read.onsuccess = () => {
            const current: HitbookGenerationPointer | null = read.result ?? null;
            if (!sameHitbookGeneration(current, expected) || (current && next.revision <= current.revision)) {
              emit(false);
              return;
            }
            try {
              store.put(next, id);
              emit(true);
            } catch {
              store.transaction.abort();
            }
          };
        });
      },
    },
    list(): Promise<BrowserSavedHitbook[]> {
      return transaction(database, 'readonly', (store, emit) => {
        const books: BrowserSavedHitbook[] = [];
        const request = store.openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            emit(books.sort((a, b) => b.revision - a.revision || a.id.localeCompare(b.id)));
            return;
          }
          const pointer: HitbookGenerationPointer = cursor.value;
          const id = String(cursor.primaryKey);
          books.push({ id, name: pointer.bookName || id, revision: pointer.revision });
          cursor.continue();
        };
      });
    },
  };
}

let connecting: Promise<ReturnType<typeof storageFor> | null> | undefined;

export function openBrowserHitbookStorage(): Promise<ReturnType<typeof storageFor> | null> {
  connecting ??= (async () => {
    try {
      if (typeof indexedDB === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') return null;
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle(DIRECTORY, { create: true });
      const database = await openDatabase();
      database.onversionchange = () => {
        database.close();
        connecting = undefined;
      };
      return storageFor(directory, database);
    } catch {
      return null;
    }
  })().then((storage) => {
    if (!storage) connecting = undefined;
    return storage;
  });
  return connecting;
}
