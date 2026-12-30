import { expect, it, vi } from 'vitest';
import * as bookIO from '../src/io/book';
import { openAutosaveStore, type AutosaveSnapshot } from '../src/platform/browser/autosave-store';
import { useStore } from '../src/state/store';

// Minimal IndexedDB requests for scan(), including the quarantine cleanup cursor.
function seededDatabase(rows: AutosaveSnapshot[]) {
  const snapshots = new Map(rows.map(row => [row.slotId, row]));
  const quarantine = new Map<string, unknown>();
  const db = {
    transaction() {
      const tx = {
        oncomplete: () => {},
        objectStore(name: string) {
          const table: Map<string, unknown> = name === 'snapshots' ? snapshots : quarantine;
          function request(next: () => unknown) {
            const req = { result: undefined as unknown, onsuccess: () => {} };
            queueMicrotask(() => {
              req.result = next();
              req.onsuccess();
              tx.oncomplete();
            });
            return req;
          }
          return {
            get: (key: string) => request(() => table.get(key)),
            put: (value: unknown, key: string) => table.set(key, value),
            delete: (key: string) => table.delete(key),
            openCursor() {
              const keys = table.keys();
              function next(): unknown {
                const key = keys.next().value;
                if (key === undefined) return null;
                return { primaryKey: key, value: table.get(key), continue() {
                  cursor.result = next();
                  cursor.onsuccess();
                } };
              }
              const cursor = request(next);
              return cursor;
            },
          };
        },
      };
      return tx;
    },
    close() {},
  };
  const factory = {
    open() {
      const req = { result: db, onsuccess: () => {} };
      queueMicrotask(() => req.onsuccess());
      return req;
    },
  } as unknown as IDBFactory;
  return { factory, snapshots, quarantine };
}

it('keeps a snapshot on RangeError without quarantining it and returns the next valid candidate', async () => {
  const { project, rev, saveBookJson } = useStore.getState();
  const metadata = {
    schemaVersion: 1, slotId: 'b', snapshotId: 'second', projectId: project.id,
    documentName: project.name, activePageId: project.activePageId,
    pageCount: project.pages.length, savedAt: Date.now(), revision: rev,
  } as const;
  const good = { ...metadata, bookJson: saveBookJson() };
  const first = { ...good, slotId: 'a', snapshotId: 'first', bookJson: good.bookJson + ' ' };
  const db = seededDatabase([first, good]);
  const store = await openAutosaveStore(db.factory);
  const decode = vi.spyOn(bookIO, 'deserializePaintBook')
    .mockImplementationOnce(() => { throw new RangeError('Array buffer allocation failed'); });
  try {
    expect(await store.scan()).toEqual({ candidates: [metadata], invalidCount: 0, quarantineFailed: false });
    expect(decode).toHaveBeenNthCalledWith(1, first.bookJson);
    expect(db.snapshots.get(first.slotId)).toEqual(first);
    expect(db.quarantine.size).toBe(0);
  } finally {
    decode.mockRestore();
    store.close();
  }
});
