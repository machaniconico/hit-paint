import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { useStore } from '../../src/state/store';
import { createPresetLibrary } from '../../src/engine/brush-presets';

type StoreState = ReturnType<typeof useStore.getState>;
type Doc = StoreState['doc'];

const PUBLICATION_KEYS = ['rev', 'previewRev', 'selectionRev', 'structureRev'] as const satisfies readonly (keyof StoreState)[];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function recordEmissionsAsync<T>(fn: () => Promise<T> | T): Promise<{ deltas: number[][]; value: T }> {
  const deltas: number[][] = [];
  const unsubscribe = useStore.subscribe((after, before) => {
    deltas.push(PUBLICATION_KEYS.map((key) => (after[key] as number) - (before[key] as number)));
  });
  try {
    const value = await fn();
    return { deltas, value };
  } finally {
    unsubscribe();
  }
}

let SQL: Awaited<ReturnType<typeof initSqlJs>>;

function sutBrushFixture(name: string, size: number): Uint8Array {
  const db = new SQL.Database();
  try {
    db.run('CREATE TABLE Manager (ToolType INTEGER, Version INTEGER); INSERT INTO Manager VALUES(0,145);');
    db.run('CREATE TABLE Node (NodeName TEXT);');
    db.run('INSERT INTO Node VALUES (?)', [name]);
    db.run(
      'CREATE TABLE Variant (Opacity INT, BrushSize REAL, BrushFlow INT, BrushHardness INT, BrushInterval REAL, AntiAlias INT);'
    );
    db.run('INSERT INTO Variant VALUES (80,?,90,50,20,3)', [size]);
    db.run('CREATE TABLE MaterialFile (MaterialName TEXT, MaterialData BLOB);');
    db.run('INSERT INTO MaterialFile VALUES (?,?)', [
      'tip',
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7pkAAAAASUVORK5CYII=',
        'base64'
      ),
    ]);
    return db.export();
  } finally {
    db.close();
  }
}

describe('command async baseline (M1a)', () => {
  beforeAll(async () => {
    const wasmPath = path.join(process.cwd(), 'node_modules/sql.js/dist/sql-wasm.wasm');
    SQL = await initSqlJs({ locateFile: () => wasmPath });
  });

  beforeEach(() => {
    useStore.getState().newDocument(8, 8, 'before');
    useStore.setState({ brushPresets: createPresetLibrary() });
  });

  it('publishes once for a valid fresh book with no selection', async () => {
    const book = useStore.getState().saveBookJson();
    const { deltas, value } = await recordEmissionsAsync(() =>
      useStore.getState().loadBookJsonAsync(Promise.resolve(book))
    );

    expect(deltas).toEqual([[1, 0, 0, 1]]);
    expect(value).toBe(true);
    expect(useStore.getState().doc.name).toBe('before');
  });

  it('rejects malformed book JSON without publishing', async () => {
    const { deltas } = await recordEmissionsAsync(async () => {
      const commandPromise = useStore.getState().loadBookJsonAsync(Promise.resolve('not valid json'));
      await expect(commandPromise).rejects.toThrow(/Invalid book JSON/);
    });

    expect(deltas).toEqual([]);
  });

  it('resolves to false when loadDocumentAsync resolves to null, publishing nothing', async () => {
    const { deltas, value } = await recordEmissionsAsync(() =>
      useStore.getState().loadDocumentAsync(Promise.resolve(null))
    );

    expect(value).toBe(false);
    expect(deltas).toEqual([]);
  });

  it('propagates a fresh rejected promise without publishing', async () => {
    const boom = new Error('boom');
    const inputRejected = Promise.reject(boom);

    const { deltas } = await recordEmissionsAsync(async () => {
      const commandPromise = useStore.getState().loadDocumentAsync(inputRejected);
      await expect(commandPromise).rejects.toBe(boom);
    });

    expect(deltas).toEqual([]);
  });

  it('lets a newer book publication win over an earlier in-flight document load', async () => {
    const olderDocument = deferred<Doc | null>();
    const newerBook = deferred<string>();
    let slow: Promise<boolean> | undefined;
    let fast: Promise<boolean> | undefined;

    try {
      const { deltas, value } = await recordEmissionsAsync(async () => {
        slow = useStore.getState().loadDocumentAsync(olderDocument.promise);
        fast = useStore.getState().loadBookJsonAsync(newerBook.promise);

        newerBook.resolve(useStore.getState().saveBookJson());
        const fastResult = await fast;

        olderDocument.resolve({ ...useStore.getState().doc, name: 'older' });
        const slowResult = await slow;

        return [fastResult, slowResult];
      });

      expect(deltas).toEqual([[1, 0, 0, 1]]);
      expect(value).toEqual([true, false]);
      expect(useStore.getState().doc.name).toBe('before');
    } finally {
      olderDocument.resolve(null);
      newerBook.resolve(useStore.getState().saveBookJson());
      await Promise.allSettled([slow, fast]);
    }
  });

  it('lets a newer document publication win over an earlier in-flight book load that later rejects', async () => {
    const olderBook = deferred<string>();
    const newerDocument = deferred<Doc | null>();
    let slow: Promise<boolean> | undefined;
    let fast: Promise<boolean> | undefined;

    try {
      const { deltas, value } = await recordEmissionsAsync(async () => {
        slow = useStore.getState().loadBookJsonAsync(olderBook.promise);
        fast = useStore.getState().loadDocumentAsync(newerDocument.promise);

        newerDocument.resolve({ ...useStore.getState().doc, name: 'winning document' });
        const fastResult = await fast;

        olderBook.reject(new Error('retired'));
        const slowResult = await slow;

        return [fastResult, slowResult];
      });

      expect(deltas).toEqual([[1, 0, 0, 1]]);
      expect(value).toEqual([true, false]);
      expect(useStore.getState().doc.name).toBe('winning document');
    } finally {
      newerDocument.resolve(null);
      olderBook.resolve(useStore.getState().saveBookJson());
      await Promise.allSettled([slow, fast]);
    }
  });

  it('does not impose latest-wins ordering on SUT brush imports', async () => {
    const decodeEntered = deferred<boolean>();
    const releaseOlderDecode = deferred<null>();
    let slow: Promise<unknown> | undefined;

    try {
      const { deltas } = await recordEmissionsAsync(async () => {
        slow = useStore.getState().importSutBrush(sutBrushFixture('older preset', 11), {
          decodeTip() {
            decodeEntered.resolve(true);
            return releaseOlderDecode.promise;
          },
        });

        const entered = await Promise.race([decodeEntered.promise, slow.then(() => false)]);
        if (!entered) {
          throw new Error('decode callback missing');
        }

        await useStore.getState().importSutBrush(sutBrushFixture('newer preset', 29));
        expect(useStore.getState().brush.size).toBe(29);
        expect(useStore.getState().brushPresets.presets.map((preset) => preset.name)).toEqual(['newer preset']);

        releaseOlderDecode.resolve(null);
        await slow;
        expect(useStore.getState().brush.size).toBe(11);
        expect(useStore.getState().brushPresets.presets.map((preset) => preset.name)).toEqual([
          'newer preset',
          'older preset',
        ]);
      });

      expect(deltas).toEqual([
        [0, 0, 0, 0],
        [0, 0, 0, 0],
      ]);
      expect(useStore.getState().doc.name).toBe('before');
    } finally {
      decodeEntered.resolve(true);
      releaseOlderDecode.resolve(null);
      await Promise.allSettled([slow]);
    }
  });

  it('older document resolves before latest book publishes', async () => {
    const older = deferred<Doc>()
    const latest = deferred<string>()

    const { deltas, value } = await recordEmissionsAsync(async () => {
      const document = { ...useStore.getState().doc, name: 'new document' }
      const book = useStore.getState().saveBookJson()
      const originalPromise = useStore.getState().loadDocumentAsync(older.promise)
      const latestPromise = useStore.getState().loadBookJsonAsync(latest.promise)
      const originalState = useStore.getState()
      try {
        older.resolve({ ...document, name: 'older document' })
        const early = await originalPromise
        const same = useStore.getState() === originalState
        latest.resolve(book)
        return [early, same, await latestPromise] as const
      } finally {
        await Promise.allSettled([originalPromise, latestPromise])
      }
    })

    const [early, same, latestResolved] = value
    expect(early).toBe(false)
    expect(same).toBe(true)
    expect(latestResolved).toBe(true)
    expect(deltas).toEqual([[1, 0, 0, 1]])
  })

  it('older book resolves before latest document publishes', async () => {
    const older = deferred<string>()
    const latest = deferred<Doc>()

    const { deltas, value } = await recordEmissionsAsync(async () => {
      const document = { ...useStore.getState().doc, name: 'new document' }
      const book = useStore.getState().saveBookJson()
      const originalPromise = useStore.getState().loadBookJsonAsync(older.promise)
      const latestPromise = useStore.getState().loadDocumentAsync(latest.promise)
      const originalState = useStore.getState()
      try {
        older.resolve(book)
        const early = await originalPromise
        const same = useStore.getState() === originalState
        latest.resolve(document)
        return [early, same, await latestPromise] as const
      } finally {
        await Promise.allSettled([originalPromise, latestPromise])
      }
    })

    const [early, same, latestResolved] = value
    expect(early).toBe(false)
    expect(same).toBe(true)
    expect(latestResolved).toBe(true)
    expect(deltas).toEqual([[1, 0, 0, 1]])
  })

  it('a failed latest book still supersedes earlier document', async () => {
    const older = deferred<Doc>()
    const fresh = deferred<string>()

    const { deltas, value } = await recordEmissionsAsync(async () => {
      const before = useStore.getState()
      const originalPromise = useStore.getState().loadDocumentAsync(older.promise)
      const latestPromise = useStore.getState().loadBookJsonAsync(fresh.promise)
      try {
        fresh.reject(new Error('fresh book failed'))
        const rejected = await latestPromise.catch((error: Error) => error.message)
        older.resolve({ ...useStore.getState().doc, name: 'older' })
        return [rejected, await originalPromise, before === useStore.getState()] as const
      } finally {
        await Promise.allSettled([originalPromise, latestPromise.catch(() => undefined)])
      }
    })

    const [rejectedMessage, originalResult, sameState] = value
    expect(rejectedMessage).toBe('fresh book failed')
    expect(originalResult).toBe(false)
    expect(sameState).toBe(true)
    expect(deltas).toEqual([])
  })
});
