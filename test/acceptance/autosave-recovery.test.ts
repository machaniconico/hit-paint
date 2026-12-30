// R3 S7: spec-approved.md, with Part 1 amendments taking precedence.
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { act, createElement, StrictMode, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../src/App';
import * as bookIO from '../../src/io/book';
import { deserializePaintBook } from '../../src/io/book';
import { exportCLIP } from '../../src/io/clip';
import { downloadBlob } from '../../src/io/files';
import { exportPNG } from '../../src/io/png';
import { exportPSD } from '../../src/io/psd';
import {
  AUTOSAVE_DB_NAME, AUTOSAVE_DB_VERSION, AutosaveStorageError, openAutosaveStore,
  type AutosaveMetadata, type AutosaveRef, type AutosaveScan, type AutosaveSnapshot, type AutosaveStore,
} from '../../src/platform/browser/autosave-store';
import { useStore } from '../../src/state/store';
import {
  AUTOSAVE_DEBOUNCE_MS, startAutosaveController, type RecoveryView,
} from '../../src/ui/autosave-controller';
import {
  clearCurrentFile, getCurrentFilePath, getRecentFiles, resetDesktopSessionForTest,
  saveCurrentDocumentOverwrite, setCurrentFile,
} from '../../src/ui/desktop-session';
import {
  commitDocumentSave, documentSaveSnapshot, isDocumentDirty, markDocumentSaved,
  restoreDocumentDirty, setSavedSnapshot, subscribeDocumentSaved,
} from '../../src/ui/document-dirty';
import { FileMenus } from '../../src/ui/FileMenus';
import RecoveryBanner from '../../src/ui/RecoveryBanner';
import { StudioShell } from '../../src/ui/StudioShell';
import { getActiveTabId, openNewTab, resetWorkspaceTabsForTest, switchToTab } from '../../src/ui/workspace-tabs';

vi.mock('../../src/io/files', async (original) => ({
  ...(await original<typeof import('../../src/io/files')>()),
  downloadBlob: vi.fn(),
}));

vi.mock('../../src/io/clip', async (original) => ({
  ...(await original<typeof import('../../src/io/clip')>()),
  exportCLIP: vi.fn(),
}));

vi.mock('../../src/io/png', async (original) => ({
  ...(await original<typeof import('../../src/io/png')>()),
  exportPNG: vi.fn(),
}));

vi.mock('../../src/io/psd', async (original) => ({
  ...(await original<typeof import('../../src/io/psd')>()),
  exportPSD: vi.fn(),
}));

const DB_NAME = 'hitpaint-autosave-v1';
const SNAPSHOTS = 'snapshots';
const QUARANTINE = 'quarantine';
const NOW = Date.UTC(2026, 11, 30, 3);
const DAY = 86_400_000;
const st = useStore.getState;
type State = ReturnType<typeof st>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function observe<T>(promise: Promise<T>) {
  const settled = vi.fn();
  void promise.then(settled, settled);
  return settled;
}

const idbError = (name: string) => new DOMException(name, name);

type Handler = ((event: Event) => unknown) | null;
type Operation = { kind: 'get' | 'put' | 'delete' | 'cursor'; store: string; key?: string };
type Table = { keyPath: string | null; rows: Map<string, unknown> };
type Database = { version: number; tables: Map<string, Table> };

function dispatch<T extends object>(target: T, handler: Handler, type: string, fields: object = {}) {
  const event = new Event(type, { cancelable: type === 'error' });
  Object.defineProperties(event, {
    target: { value: target },
    currentTarget: { value: target },
  });
  Object.assign(event, fields);
  handler?.call(target, event);
  return event;
}

class Request<T> {
  result!: T;
  error: DOMException | null = null;
  readyState: IDBRequestReadyState = 'pending';
  onsuccess: Handler = null;
  onerror: Handler = null;

  succeed(result: T) {
    this.result = result;
    this.readyState = 'done';
    dispatch(this, this.onsuccess, 'success');
  }

  fail(error: DOMException) {
    this.error = error;
    this.readyState = 'done';
    return dispatch(this, this.onerror, 'error');
  }
}

class OpenRequest extends Request<Connection> {
  onblocked: Handler = null;
  onupgradeneeded: Handler = null;
  transaction: Transaction | null = null;
}

class Connection {
  closed = false;
  onclose: Handler = null;
  onversionchange: Handler = null;

  constructor(readonly harness: ControlledIDB, readonly name: string, readonly db: Database) {}

  get version() { return this.db.version; }

  createObjectStore(name: string, params?: IDBObjectStoreParameters) {
    if (!this.harness.upgrade) throw idbError('InvalidStateError');
    if (this.db.tables.has(name)) throw idbError('ConstraintError');
    this.db.tables.set(name, { keyPath: params?.keyPath as string | undefined ?? null, rows: new Map() });
    return this.harness.upgrade.objectStore(name);
  }

  transaction(names: string | string[], mode: IDBTransactionMode = 'readonly', options?: IDBTransactionOptions) {
    if (this.closed) throw idbError('InvalidStateError');
    if (options && this.harness.rejectTransactionOptions) throw new TypeError('transaction options unsupported');
    const scope = typeof names === 'string' ? [names] : [...names];
    if (scope.some((name) => !this.db.tables.has(name))) throw idbError('NotFoundError');
    const tx = new Transaction(this, scope, mode, options?.durability);
    this.harness.transactions.push(tx);
    return tx;
  }

  close() { this.closed = true; }
}

class Transaction {
  oncomplete: Handler = null;
  onabort: Handler = null;
  onerror: Handler = null;
  error: DOMException | null = null;
  readonly operations: Operation[] = [];
  readonly completed: Operation[] = [];
  private readonly pending: (() => void)[] = [];
  private working: Map<string, Map<string, unknown>> | null = null;
  private active = true;
  done = false;

  constructor(
    readonly connection: Connection,
    readonly scope: string[],
    readonly mode: IDBTransactionMode,
    readonly durability?: IDBTransactionDurability,
  ) {
    queueMicrotask(() => { this.active = false; });
  }

  overlaps(other: Transaction) {
    return this.connection.db === other.connection.db
      && (this.mode !== 'readonly' || other.mode !== 'readonly')
      && this.scope.some((name) => other.scope.includes(name));
  }

  private enqueue<T>(operation: Operation, work: () => T, request = new Request<T>()) {
    if (!this.active || this.done || this.error) throw idbError('TransactionInactiveError');
    if (this.mode === 'readonly' && (operation.kind === 'put' || operation.kind === 'delete')) {
      throw idbError('ReadOnlyError');
    }
    request.readyState = 'pending';
    this.operations.push(operation);
    this.pending.push(() => {
      const failure = this.connection.harness.failRequest?.(this, operation);
      if (failure) {
        const event = request.fail(failure);
        if (!event.defaultPrevented) this.error = failure;
        dispatch(this, this.onerror, 'error');
        return;
      }
      const result = work();
      this.completed.push(operation);
      request.succeed(result);
    });
    return request;
  }

  objectStore(name: string) {
    if (this.done) throw idbError('InvalidStateError');
    const table = this.connection.db.tables.get(name);
    if (!table || (this.mode !== 'versionchange' && !this.scope.includes(name))) throw idbError('NotFoundError');
    const rows = () => this.working?.get(name) ?? table.rows;
    const copy = (value: unknown) => structuredClone(value);
    return {
      get: (key: string) => this.enqueue({ kind: 'get', store: name, key }, () => copy(rows().get(key))),
      put: (value: unknown, explicitKey?: string) => {
        const key = table.keyPath ? (value as Record<string, unknown>)[table.keyPath] : explicitKey;
        if (typeof key !== 'string' || (table.keyPath && explicitKey !== undefined)) throw idbError('DataError');
        const record = copy(value);
        return this.enqueue({ kind: 'put', store: name, key }, () => { rows().set(key, record); return key; });
      },
      delete: (key: string) => this.enqueue({ kind: 'delete', store: name, key }, () => { rows().delete(key); }),
      openCursor: () => {
        const request = new Request<Cursor | null>();
        type Cursor = { key: string; primaryKey: string; value: unknown; continue(): void };
        const next = (after?: string): void => {
          this.enqueue({ kind: 'cursor', store: name }, () => {
            const key = [...rows().keys()].sort().find((key) => after === undefined || key > after);
            return key === undefined ? null : {
              key, primaryKey: key, value: copy(rows().get(key)), continue: () => next(key),
            };
          }, request);
        };
        next();
        return request;
      },
    };
  }

  abort() {
    if (this.done) throw idbError('InvalidStateError');
    this.error = idbError('AbortError');
  }

  step(holdCommit: (tx: Transaction) => boolean) {
    if (!this.error && !this.pending.length && holdCommit(this)) return false;
    if (this.error) {
      this.done = true;
      this.pending.length = 0;
      dispatch(this, this.onabort, 'abort');
      return true;
    }
    this.working ??= new Map(this.scope.map((name) => [
      name, new Map(this.connection.db.tables.get(name)!.rows),
    ]));
    const run = this.pending.shift();
    if (run) {
      this.active = true;
      try { run(); } finally { queueMicrotask(() => { this.active = false; }); }
      return true;
    }
    this.done = true;
    if (this.mode === 'readwrite') {
      for (const [name, rows] of this.working) this.connection.db.tables.get(name)!.rows = rows;
    }
    dispatch(this, this.oncomplete, 'complete');
    return true;
  }
}

/**
 * A task-driven subset of IndexedDB. Only the factory façade is given to the
 * application. A get/put/delete success is separate from a commit, and overlapping
 * read-write transactions from different connections cannot share tentative state.
 */
class ControlledIDB {
  readonly transactions: Transaction[] = [];
  readonly connections: Connection[] = [];
  readonly requests: { name: string; version: number; request: OpenRequest }[] = [];
  private readonly tasks: (() => void)[] = [];
  private readonly databases = new Map<string, Database>();
  upgrade: Transaction | null = null;
  blockNextOpen = false;
  rejectTransactionOptions = false;
  failRequest?: (tx: Transaction, operation: Operation) => DOMException | undefined;
  beforeTransaction?: (tx: Transaction) => void;
  private readonly started = new WeakSet<Transaction>();

  readonly open = vi.fn((name: string, version = 1) => {
    const request = new OpenRequest();
    this.requests.push({ name, version, request });
    if (this.blockNextOpen) {
      this.blockNextOpen = false;
      this.tasks.push(() => { dispatch(request, request.onblocked, 'blocked', { oldVersion: 0, newVersion: version }); });
    } else {
      this.releaseOpen(request);
    }
    return request;
  });

  readonly factory = { open: this.open } as unknown as IDBFactory;

  releaseOpen(request = this.requests[this.requests.length - 1]!.request) {
    const { name, version } = this.requests.find((entry) => entry.request === request)!;
    this.tasks.push(() => {
      const db = this.databases.get(name) ?? { version: 0, tables: new Map<string, Table>() };
      if (version < db.version) {
        request.fail(idbError('VersionError'));
        return;
      }
      const connection = new Connection(this, name, db);
      this.connections.push(connection);
      if (version === db.version) {
        request.succeed(connection);
        return;
      }
      const oldVersion = db.version;
      db.version = version;
      request.result = connection;
      const upgrade = new Transaction(connection, [], 'versionchange');
      request.transaction = upgrade;
      this.upgrade = upgrade;
      try {
        dispatch(request, request.onupgradeneeded, 'upgradeneeded', { oldVersion, newVersion: version });
      } finally {
        this.upgrade = null;
      }
      this.tasks.push(() => {
        request.transaction = null;
        if (upgrade.error) {
          connection.close();
          request.fail(upgrade.error);
        } else {
          upgrade.step(() => false);
          this.databases.set(name, db);
          request.succeed(connection);
        }
      });
    });
  }

  seed(version = 1) {
    this.databases.set(DB_NAME, { version, tables: new Map([
      [SNAPSHOTS, { keyPath: 'slotId', rows: new Map() }],
      [QUARANTINE, { keyPath: null, rows: new Map() }],
    ]) });
    return this;
  }

  tables() { return this.databases.get(DB_NAME)!.tables; }
  rows(name = SNAPSHOTS) { return this.tables().get(name)!.rows; }

  disconnect(connection: Connection, type: 'versionchange' | 'close') {
    this.tasks.push(() => {
      if (type === 'versionchange') {
        dispatch(connection, connection.onversionchange, type, { oldVersion: connection.version, newVersion: null });
      } else {
        connection.closed = true;
        dispatch(connection, connection.onclose, type);
      }
    });
  }

  private step(holdCommit: (tx: Transaction) => boolean) {
    const task = this.tasks.shift();
    if (task) { task(); return true; }
    for (const [index, tx] of this.transactions.entries()) {
      if (tx.done || this.transactions.slice(0, index).some((other) => !other.done && tx.overlaps(other))) continue;
      if (!this.started.has(tx)) {
        this.started.add(tx);
        this.beforeTransaction?.(tx);
      }
      if (tx.step(holdCommit)) return true;
    }
    return false;
  }

  async drain(holdCommit: (tx: Transaction) => boolean = () => false) {
    for (let count = 0; count < 2000; count += 1) {
      // Flush application microtasks between IDB events, without advancing Vitest's clock.
      await setImmediate();
      if (!this.step(holdCommit)) return;
    }
    throw new Error('IndexedDB did not become idle');
  }

  async run<T>(promise: Promise<T>): Promise<T> {
    const completed = observe(promise);
    await this.drain();
    expect(completed, 'operation must settle after the queued IDB events').toHaveBeenCalledTimes(1);
    return promise;
  }
}

function snapshot(overrides: Partial<AutosaveSnapshot> = {}): AutosaveSnapshot {
  const { project, rev, saveBookJson } = st();
  return {
    schemaVersion: 1, slotId: 'saved-slot', snapshotId: 'saved-generation',
    projectId: project.id, documentName: project.name, activePageId: project.activePageId,
    pageCount: project.pages.length, savedAt: Date.now(), revision: rev, bookJson: saveBookJson(),
    ...overrides,
  };
}

function metadata(snapshot: AutosaveSnapshot): AutosaveMetadata {
  const { bookJson: _, ...result } = snapshot;
  return result;
}

const ref = ({ slotId, snapshotId }: AutosaveRef) => ({ slotId, snapshotId });

function isMutation(tx: Transaction, kind: 'put' | 'delete', table = SNAPSHOTS) {
  return tx.completed.some((operation) => operation.kind === kind && operation.store === table);
}

function paint(y = 4) {
  st().beginStroke({ x: 3, y, pressure: 1, t: 0 });
  st().extendStroke({ x: 12, y, pressure: 1, t: 16 });
  st().endStroke();
}

function pixels(bookJson: string) {
  return deserializePaintBook(bookJson).pages.map((page) =>
    page.layers.map((layer) => layer.pixels));
}

const stashed: (() => void | Promise<void>)[] = [];

function override<K extends keyof State>(key: K, value: State[K]) {
  const previous = st()[key];
  useStore.setState({ [key]: value } as Partial<State>);
  stashed.push(() => { useStore.setState({ [key]: previous } as Partial<State>); });
}

function resetDocument(name = '現在の作品') {
  resetDesktopSessionForTest();
  resetWorkspaceTabsForTest();
  st().newDocument(32, 32, name);
  st().setTool('brush');
  st().setBrush({ size: 4, opacity: 1, pressureSize: false, pressureOpacity: false });
  st().setPrimary({ r: 25, g: 70, b: 160, a: 255 });
  st().resetViewport();
  clearCurrentFile();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(downloadBlob).mockReset();
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  localStorage.clear();
  resetDocument();
});

afterEach(async () => {
  for (const cleanup of stashed.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});

describe('autosave store', () => {
  it('commits exact book JSON and metadata only on transaction completion', async () => {
    const db = new ControlledIDB();
    const store = await db.run(openAutosaveStore(db.factory));
    expect(AUTOSAVE_DB_NAME).toBe(DB_NAME);
    expect(AUTOSAVE_DB_VERSION).toBe(1);
    expect(db.open).toHaveBeenCalledWith(DB_NAME, 1);
    expect([...db.tables().keys()].sort()).toEqual([QUARANTINE, SNAPSHOTS]);
    expect(db.tables().get(SNAPSHOTS)!.keyPath).toBe('slotId');
    expect(db.tables().get(QUARANTINE)!.keyPath).toBeNull();

    const row = snapshot({ slotId: 'opaque slot', bookJson: `\n ${st().saveBookJson()}\n` });
    const writing = store.write(row, null);
    const settled = observe(writing);
    await db.drain((tx) => isMutation(tx, 'put'));
    expect(db.transactions.some((tx) => isMutation(tx, 'put') && tx.durability === 'strict')).toBe(true);
    expect(settled).not.toHaveBeenCalled();
    expect(db.rows().size).toBe(0);
    expect(await db.run(writing)).toBe(true);
    store.close();
    store.close();
    const reopened = await db.run(openAutosaveStore(db.factory));
    expect(await db.run(reopened.read(ref(row)))).toEqual(row);
    expect(await db.run(reopened.scan())).toEqual({
      candidates: [metadata(row)], invalidCount: 0, quarantineFailed: false,
    });
    reopened.close();
  });

  it('quarantines malformed envelopes and books while returning valid candidates', async () => {
    const db = new ControlledIDB().seed();
    const malformed = [
      ['bad-envelope', snapshot({ slotId: 'key-mismatch', snapshotId: ' ', pageCount: 0 })],
      ['bad-json', snapshot({ slotId: 'bad-json', bookJson: '{' })],
      ['bad-page', snapshot({ slotId: 'bad-page', activePageId: 'missing-page' })],
      ['bad-meta', snapshot({ slotId: 'bad-meta', documentName: '別の作品', pageCount: 2 })],
    ] as const;
    const earlierQuarantine = { raw: {}, reason: 'invalid-envelope', quarantinedAt: NOW - 31 * DAY };
    db.rows(QUARANTINE).set('expired', earlierQuarantine);
    db.rows(QUARANTINE).set('fourth-or-older', { ...earlierQuarantine, quarantinedAt: NOW - DAY });
    const older = snapshot({ slotId: 'older', savedAt: 0, revision: Number.MAX_SAFE_INTEGER });
    const newestA = snapshot({ slotId: 'tie-a', savedAt: NOW });
    const newestB = snapshot({ slotId: 'tie-b', savedAt: NOW });
    const future = { ...snapshot({ slotId: 'future' }), schemaVersion: 2, bookJson: '{' };
    for (const row of [newestB, older, future, newestA]) db.rows().set(row.slotId, row);
    for (const [key, raw] of malformed) db.rows().set(key, raw);
    const store = await db.run(openAutosaveStore(db.factory));
    expect(await db.run(store.read({ slotId: 'bad-envelope', snapshotId: ' ' }))).toBeNull();
    expect(await db.run(store.scan())).toEqual({
      candidates: [newestA, newestB, older].map(metadata), invalidCount: 4, quarantineFailed: false,
    });
    expect(db.rows().get('future')).toEqual(future);
    expect([...db.rows().keys()].sort()).toEqual(['future', 'older', 'tie-a', 'tie-b']);
    expect(db.rows(QUARANTINE).size).toBe(3);
    expect(db.rows(QUARANTINE).has('expired')).toBe(false);
    expect(db.rows(QUARANTINE).has('fourth-or-older')).toBe(false);
    for (const [key, value] of db.rows(QUARANTINE)) {
      expect(value).toEqual({
        raw: malformed.find(([id]) => id === key)?.[1],
        reason: key === 'bad-envelope' ? 'invalid-envelope' : 'invalid-book',
        quarantinedAt: NOW,
      });
    }

    const raw = snapshot({ slotId: 'abort-this', bookJson: 'null' });
    db.rows().set(raw.slotId, raw);
    const scanning = store.scan();
    await db.drain((tx) => isMutation(tx, 'put', QUARANTINE));
    const quarantine = db.transactions.find((tx) => !tx.done && isMutation(tx, 'put', QUARANTINE))!;
    expect(quarantine.completed).toContainEqual({ kind: 'delete', store: SNAPSHOTS, key: raw.slotId });
    quarantine.abort();
    expect(await db.run(scanning)).toEqual({
      candidates: [newestA, newestB, older].map(metadata), invalidCount: 1, quarantineFailed: true,
    });
    expect(db.rows().get(raw.slotId)).toEqual(raw);
    expect(db.rows(QUARANTINE).has(raw.slotId)).toBe(false);
  });

  it.each([
    ['envelope', { pageCount: 0 }],
    ['book', { bookJson: '{' }],
  ] as const)('rechecks a corrupt %s before quarantine and preserves a concurrent replacement', async (_kind, damage) => {
    const db = new ControlledIDB().seed();
    const old = snapshot(damage);
    const replacement = snapshot({ snapshotId: 'replacement' });
    db.rows().set(old.slotId, old);
    db.beforeTransaction = (tx) => {
      if (tx.mode === 'readwrite' && tx.scope.includes(SNAPSHOTS)) db.rows().set(old.slotId, replacement);
    };
    const store = await db.run(openAutosaveStore(db.factory));
    await db.run(store.scan());
    expect(await db.run(store.read(ref(replacement)))).toEqual(replacement);
    expect(db.rows(QUARANTINE).has(old.slotId)).toBe(false);
  });

  it('does not quarantine a valid book when decoding runs out of resources', async () => {
    const db = new ControlledIDB().seed();
    const row = snapshot();
    db.rows().set(row.slotId, row);
    const decode = vi.spyOn(bookIO, 'deserializePaintBook')
      .mockImplementationOnce(() => { throw new RangeError('Array buffer allocation failed'); });
    const store = await db.run(openAutosaveStore(db.factory));
    const scanning = store.scan();
    const settled = observe(scanning);
    await db.drain();
    expect(settled).toHaveBeenCalledTimes(1);
    expect(decode).toHaveBeenCalledWith(row.bookJson);
    expect(db.rows().get(row.slotId)).toEqual(row);
    expect(db.rows(QUARANTINE).size).toBe(0);
  });

  it('removes expired quarantine records even when the count is already below three', async () => {
    const db = new ControlledIDB().seed();
    const record = { raw: {}, reason: 'invalid-book', quarantinedAt: NOW - 30 * DAY };
    db.rows(QUARANTINE).set('exactly-30-days', record);
    db.rows(QUARANTINE).set('expired', { ...record, quarantinedAt: record.quarantinedAt - 1 });
    const store = await db.run(openAutosaveStore(db.factory));
    await db.run(store.scan());
    expect([...db.rows(QUARANTINE).entries()]).toEqual([['exactly-30-days', record]]);
  });

  it('preserves newer generations when a stale writer or discard races', async () => {
    const db = new ControlledIDB().seed();
    const old = snapshot();
    const other = snapshot({ slotId: 'other-work', projectId: 'other-project' });
    db.rows().set(old.slotId, old);
    db.rows().set(other.slotId, other);
    const a = await db.run(openAutosaveStore(db.factory));
    const b = await db.run(openAutosaveStore(db.factory));
    expect(await db.run(a.read(ref(old)))).toEqual(old);
    expect(await db.run(b.read(ref(old)))).toEqual(old);
    const next = { ...old, snapshotId: 'next' };
    const pending = a.write(next, old.snapshotId);
    await db.drain((tx) => isMutation(tx, 'put'));
    const staleWrite = b.write({ ...old, snapshotId: 'stale-writer' }, old.snapshotId);
    const staleDiscard = b.remove(ref(old));
    const settled = observe(staleDiscard);
    await db.drain((tx) => isMutation(tx, 'put'));
    expect(settled).not.toHaveBeenCalled();
    expect(await db.run(Promise.all([pending, staleWrite, staleDiscard]))).toEqual([true, false, 'changed']);
    expect(await db.run(b.read(ref(old)))).toBeNull();
    expect(await db.run(b.read(ref(next)))).toEqual(next);
    expect(await db.run(b.read(ref(other)))).toEqual(other);
    expect(await db.run(b.write({ ...next, revision: 8 }, next.snapshotId))).toBe(false);
    expect(await db.run(b.write({ ...next, snapshotId: 'collision' }, null))).toBe(false);
    expect(await db.run(b.read(ref(next)))).toEqual(next);
    expect(await db.run(b.remove(ref(next)))).toBe('removed');
    expect(await db.run(b.remove(ref(next)))).toBe('missing');
    expect(await db.run(b.write({ ...next, snapshotId: 'resurrection' }, next.snapshotId))).toBe(false);
    expect(db.rows().has(next.slotId)).toBe(false);
  });

  it('preserves the last committed snapshot after a quota abort', async () => {
    const db = new ControlledIDB().seed();
    const old = snapshot();
    db.rows().set(old.slotId, old);
    const store = await db.run(openAutosaveStore(db.factory));
    const later = { ...old, snapshotId: 'quota-failure' };
    const writing = store.write(later, old.snapshotId);
    const rejected = expect(writing).rejects.toMatchObject({ code: 'quota' });
    await db.drain((tx) => isMutation(tx, 'put'));
    const tx = db.transactions.find((tx) => !tx.done && isMutation(tx, 'put'))!;
    tx.error = idbError('QuotaExceededError');
    await db.drain();
    await rejected;
    store.close();
    const reopened = await db.run(openAutosaveStore(db.factory));
    expect(await db.run(reopened.read(ref(old)))).toEqual(old);
    expect(await db.run(reopened.read(ref(later)))).toBeNull();
  });

  it('handles unavailable blocked and versionchanged databases', async () => {
    vi.stubGlobal('indexedDB', undefined);
    await expect(openAutosaveStore()).rejects.toMatchObject({ code: 'unavailable' });
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')!;
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true, get() { throw idbError('SecurityError'); },
    });
    try {
      const opening = openAutosaveStore();
      await expect(opening).rejects.toMatchObject({ code: 'unavailable' });
      const denied = { open() { throw idbError('SecurityError'); } } as unknown as IDBFactory;
      await expect(openAutosaveStore(denied)).rejects.toMatchObject({ code: 'unavailable' });
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', descriptor);
    }

    const future = new ControlledIDB().seed(2);
    const row = snapshot();
    future.rows().set(row.slotId, row);
    const downgrade = expect(openAutosaveStore(future.factory)).rejects.toMatchObject({ code: 'unavailable' });
    await future.drain();
    await downgrade;
    expect(future.transactions).toHaveLength(0);
    expect(future.rows().get(row.slotId)).toEqual(row);

    const db = new ControlledIDB().seed();
    db.rows().set(row.slotId, row);
    db.blockNextOpen = true;
    const blocked = openAutosaveStore(db.factory);
    const blockedResult = observe(blocked);
    const rejection = expect(blocked).rejects.toMatchObject({ code: 'blocked' });
    await db.drain();
    expect(blockedResult).toHaveBeenCalledTimes(1);
    await rejection;
    expect(db.connections).toHaveLength(0);
    db.releaseOpen();
    await db.drain();
    expect(db.connections[0]!.closed).toBe(true);
    expect(db.transactions).toHaveLength(0);

    const store = await db.run(openAutosaveStore(db.factory));
    db.disconnect(db.connections[1]!, 'versionchange');
    await db.drain();
    expect(db.connections[1]!.closed).toBe(true);
    await expect(store.scan()).rejects.toMatchObject({ code: 'versionchange' });
    await expect(store.read(row)).rejects.toMatchObject({ code: 'versionchange' });
    await expect(store.write(row, null)).rejects.toMatchObject({ code: 'versionchange' });
    await expect(store.remove(row)).rejects.toMatchObject({ code: 'versionchange' });
    const reopened = await db.run(openAutosaveStore(db.factory));
    expect(await db.run(reopened.read(row))).toEqual(row);
  });

  it('reports abnormal onclose as storage and preserves data across reopening', async () => {
    const db = new ControlledIDB().seed();
    const row = snapshot();
    db.rows().set(row.slotId, row);
    const store = await db.run(openAutosaveStore(db.factory));
    db.disconnect(db.connections[0]!, 'close');
    await db.drain();
    await expect(store.scan()).rejects.toMatchObject({ code: 'storage' });
    const reopened = await db.run(openAutosaveStore(db.factory));
    expect(await db.run(reopened.read(row))).toEqual(row);
  });

  it('commits when the browser rejects the durability options overload', async () => {
    const db = new ControlledIDB().seed();
    db.rejectTransactionOptions = true;
    const store = await db.run(openAutosaveStore(db.factory));
    const row = snapshot();
    expect(await db.run(store.write(row, null))).toBe(true);
    expect(await db.run(store.read(row))).toEqual(row);
  });
});

function controlledStore(...candidates: AutosaveSnapshot[]) {
  const rows = new Map(candidates.map((row) => [row.slotId, row]));
  const store = {
    scan: vi.fn<AutosaveStore['scan']>(async () => ({
      candidates: candidates.map(metadata), invalidCount: 0, quarantineFailed: false,
    })),
    read: vi.fn<AutosaveStore['read']>(async (candidate) => {
      const row = rows.get(candidate.slotId);
      return row?.snapshotId === candidate.snapshotId ? row : null;
    }),
    write: vi.fn<AutosaveStore['write']>(async (row, expected) => {
      if ((rows.get(row.slotId)?.snapshotId ?? null) !== expected) return false;
      rows.set(row.slotId, row);
      return true;
    }),
    remove: vi.fn<AutosaveStore['remove']>(async (candidate) => {
      const row = rows.get(candidate.slotId);
      if (!row) return 'missing';
      if (row.snapshotId !== candidate.snapshotId) return 'changed';
      rows.delete(candidate.slotId);
      return 'removed';
    }),
    close: vi.fn(),
  };
  return { store, rows };
}

function controller(openStore: () => Promise<AutosaveStore>) {
  const views: (RecoveryView | null)[] = [];
  const onNotice = vi.fn<(message: string, tone: 'info' | 'warn' | 'error') => void>();
  const handle = startAutosaveController({ openStore, onNotice, onRecoveryChange: (view) => views.push(view) });
  stashed.push(() => handle.dispose());
  return { handle, views, onNotice };
}

async function start(store: AutosaveStore) {
  const session = controller(async () => store);
  await session.handle.ready;
  return session;
}

const tick = (ms = 2000) => vi.advanceTimersByTimeAsync(ms);
const flushPromises = () => setImmediate();

function nativeSave(write: () => Promise<unknown>) {
  const invoke = vi.fn(async (command: string) => {
    if (command === 'save_binary_file') return write();
    return null;
  });
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
  setCurrentFile('/tmp/current.hitpaint-book.json');
  return invoke;
}

function mounted(element: ReactElement) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  let active = true;
  const unmount = async () => {
    if (!active) return;
    active = false;
    await act(async () => { root.unmount(); });
    container.remove();
  };
  stashed.push(unmount);
  return {
    container, unmount,
    async render() { await act(async () => { root.render(element); }); },
  };
}

function button(container: ParentNode, text: string) {
  const match = [...container.querySelectorAll('button')].find((node) => node.textContent?.trim() === text);
  expect(match, text).toBeDefined();
  return match!;
}

const click = (node: HTMLElement) => act(async () => { node.click(); });

describe('autosave controller', () => {
  it('debounces committed edits for 2000 ms and ignores view changes', async () => {
    const { store } = controlledStore();
    await start(store);
    expect(AUTOSAVE_DEBOUNCE_MS).toBe(2000);
    paint();
    await tick(1200);
    paint(9);
    const current = snapshot();
    await tick(1200);
    st().setViewport({ zoom: 2, panX: 10, panY: 21 });
    st().setTool('eraser');
    useStore.setState({ previewRev: st().previewRev + 1 });
    await tick(799);
    expect(store.write).not.toHaveBeenCalled();
    await tick(1);
    expect(store.write).toHaveBeenCalledTimes(1);
    const [saved, expected] = store.write.mock.calls[0]!;
    expect(saved).toMatchObject({
      schemaVersion: 1, projectId: current.projectId, documentName: current.documentName,
      pageCount: 1, activePageId: current.activePageId, revision: current.revision,
      savedAt: NOW + 3200, bookJson: current.bookJson,
    });
    expect(JSON.parse(saved.slotId)).toEqual([expect.any(String), current.projectId]);
    expect(saved.snapshotId).toMatch(/\S/);
    expect(expected).toBeNull();
    const dirty = isDocumentDirty();
    const path = getCurrentFilePath();
    const recent = getRecentFiles();
    st().setViewport({ zoom: 3, panX: 20, panY: 42 });
    await tick(8000);
    expect(store.write).toHaveBeenCalledTimes(1);
    expect(dirty).toBe(true);
    expect(isDocumentDirty()).toBe(dirty);
    expect(getCurrentFilePath()).toBe(path);
    expect(getRecentFiles()).toEqual(recent);
  });

  it('waits for a stroke to end and saves the committed pixels once', async () => {
    const { store } = controlledStore();
    const serialize = vi.fn(st().saveBookJson);
    override('saveBookJson', serialize);
    await start(store);
    paint();
    await tick(1500);
    st().beginStroke({ x: 3, y: 14, pressure: 1, t: 17 });
    st().extendStroke({ x: 13, y: 14, pressure: 1, t: 33 });
    expect(st().isStroking).toBe(true);
    serialize.mockClear();
    await tick(8500);
    expect(serialize).not.toHaveBeenCalled();
    expect(store.write).not.toHaveBeenCalled();
    st().endStroke();
    const expectedPixels = pixels(serialize());
    serialize.mockClear();
    await tick(1999);
    expect(serialize).not.toHaveBeenCalled();
    await tick(1);
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(store.write).toHaveBeenCalledTimes(1);
    expect(pixels(store.write.mock.calls[0]![0].bookJson)).toEqual(expectedPixels);
    expect(expectedPixels[0].some((layer) => layer?.some(Boolean))).toBe(true);
  });

  it('skips a pristine blank book and saves a changed blank book', async () => {
    const { store } = controlledStore();
    const beginStroke = vi.fn(st().beginStroke);
    override('beginStroke', beginStroke);
    await start(store);
    await tick(10000);
    expect(store.write).not.toHaveBeenCalled();
    const first = st().doc.id;
    const second = st().addPage();
    expect(st().movePage(0, 1)).toBe(true);
    const expectedPixels = pixels(st().saveBookJson());
    await tick();
    expect(store.write).toHaveBeenCalledTimes(1);
    const saved = store.write.mock.calls[0]![0];
    expect(saved.pageCount).toBe(2);
    expect(deserializePaintBook(saved.bookJson).pages.map((page) => page.id)).toEqual([second, first]);
    expect(pixels(saved.bookJson)).toEqual(expectedPixels);
    expect(beginStroke).not.toHaveBeenCalled();
  });

  it('captures order active page and saved selections without relying only on rev', async () => {
    const { store } = controlledStore();
    const first = st().doc.id;
    const second = st().addPage({ name: '二枚目' });
    const deleted = st().addPage({ name: '削除するページ' });
    st().selectPage(second);
    markDocumentSaved();
    await start(store);
    const before = st().rev;
    expect(st().movePage(1, 0)).toBe(true);
    expect(st().removePage(deleted)).toBe(true);
    expect(st().rev).toBe(before);
    await tick();
    expect(store.write).toHaveBeenCalledTimes(1);
    expect(st().selectPage(first)).toBe(true);
    st().selectAllArea();
    st().saveSelection('保存した範囲');
    await tick();
    expect(store.write).toHaveBeenCalledTimes(2);
    const [saved, expectedId] = store.write.mock.calls[1]!;
    expect(expectedId).toBe(store.write.mock.calls[0]![0].snapshotId);
    const book = deserializePaintBook(saved.bookJson);
    expect(book.activePageId).toBe(first);
    expect(book.pages.map(({ id }) => id)).toEqual([second, first]);
    expect(book.pages[1].savedSelections).toEqual([expect.objectContaining({
      name: '保存した範囲', mask: new Uint8ClampedArray(32 * 32).fill(255),
    })]);
  });

  it('cancels pending autosave and removes committed data after a clean explicit save', async () => {
    const other = snapshot({ slotId: 'other-window', snapshotId: 'untouched' });
    const { store, rows } = controlledStore(other);
    const { handle } = await start(store);
    paint();
    await tick();
    const [committed] = store.write.mock.calls[0]!;
    const commit = deferred<void>();
    const normalWrite = store.write.getMockImplementation()!;
    store.write.mockImplementationOnce(async (...args) => {
      await commit.promise;
      return normalWrite(...args);
    });
    paint(10);
    await tick();
    const [inFlight] = store.write.mock.calls[1]!;
    expect(rows.get(committed.slotId)).toEqual(committed);
    paint(15);
    markDocumentSaved();
    expect(isDocumentDirty()).toBe(false);
    await tick();
    expect(store.remove).not.toHaveBeenCalled();
    commit.resolve();
    await flushPromises();
    expect(store.remove).toHaveBeenCalledTimes(1);
    expect(store.remove).toHaveBeenCalledWith(expect.objectContaining(ref(inFlight)));
    expect([...rows.values()]).toEqual([other]);
    await tick(10000);
    expect(store.write).toHaveBeenCalledTimes(2);
    handle.dispose();
  });

  it('preserves recovery data when edits continue during an explicit save', async () => {
    const save = deferred<number>();
    const invoke = nativeSave(() => save.promise);
    const { store, rows } = controlledStore();
    await start(store);
    paint();
    await tick();
    const [first] = store.write.mock.calls[0]!;
    const saving = saveCurrentDocumentOverwrite();
    await flushPromises();
    expect(invoke.mock.calls.map(([command]) => command)).toContain('save_binary_file');
    paint(11);
    save.resolve(1);
    expect(await saving).toBe(true);
    expect(isDocumentDirty()).toBe(true);
    expect(rows.get(first.slotId)).toEqual(first);
    expect(store.remove).not.toHaveBeenCalled();
    await tick();
    expect(store.write).toHaveBeenCalledTimes(2);
    const [latest] = store.write.mock.calls[1]!;
    expect(latest.bookJson).toBe(st().saveBookJson());
    expect(latest.bookJson).not.toBe(first.bookJson);
    expect(await saveCurrentDocumentOverwrite()).toBe(true);
    await flushPromises();
    expect(isDocumentDirty()).toBe(false);
    expect(store.remove.mock.calls).toEqual([[expect.objectContaining(ref(latest))]]);
  });

  it('does not clear snapshots on a baseline reset or unsuccessful save', async () => {
    const { store, rows } = controlledStore();
    const notices = vi.fn();
    stashed.push(subscribeDocumentSaved(notices));
    nativeSave(async () => { throw new Error('write failed'); });
    await start(store);
    paint();
    await tick();
    const [saved] = store.write.mock.calls[0]!;
    expect(await saveCurrentDocumentOverwrite()).toBe(false);
    expect(isDocumentDirty()).toBe(true);
    setSavedSnapshot(documentSaveSnapshot(st()));
    expect(isDocumentDirty()).toBe(false);
    restoreDocumentDirty(true);
    expect(isDocumentDirty()).toBe(true);
    expect(notices).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    const first = getActiveTabId()!;
    expect(openNewTab({ width: 32, height: 32 })).toBeTruthy();
    expect(switchToTab(first)).toBe(true);
    clearCurrentFile();
    expect(await st().loadBookJsonAsync(Promise.resolve(saved.bookJson))).toBe(true);
    setCurrentFile('/tmp/opened.hitpaint-book.json');
    expect(notices).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(rows.get(saved.slotId)).toEqual(saved);

    const menu = mounted(createElement(FileMenus));
    await menu.render();
    const order: string[] = [];
    vi.mocked(downloadBlob).mockImplementationOnce(() => { throw new Error('download failed'); });
    await click(button(menu.container, '作品保存'));
    expect(notices).not.toHaveBeenCalled();
    vi.mocked(downloadBlob).mockImplementation(() => { order.push('download'); });
    notices.mockImplementation(() => { order.push('notify'); });
    await click(button(menu.container, '作品保存'));
    expect(order).toEqual(['download', 'notify']);
    expect(notices.mock.calls).toEqual([[expect.objectContaining({ projectId: st().project.id })]]);
  });

  it('keeps book autosaves for single-page exports and native PSD or CLIP overwrites', async () => {
    vi.mocked(exportPSD).mockReturnValue(new ArrayBuffer(8));
    vi.mocked(exportCLIP).mockResolvedValue(new ArrayBuffer(8));
    vi.mocked(exportPNG).mockResolvedValue(new Blob(['test pixels'], { type: 'image/png' }));
    const notified = vi.fn();
    stashed.push(subscribeDocumentSaved(notified));
    const { store, rows } = controlledStore();
    await start(store);
    paint();
    await tick();
    const [row] = store.write.mock.calls[0]!;
    const menu = mounted(createElement(FileMenus));
    await menu.render();
    for (const label of ['プロジェクト保存(JSON)', 'PSD保存', 'CLIP保存', 'PNG書き出し']) {
      vi.mocked(downloadBlob).mockClear();
      await click(button(menu.container, label));
      await flushPromises();
      expect(downloadBlob).toHaveBeenCalledTimes(1);
      expect(notified).not.toHaveBeenCalled();
      expect(store.remove).not.toHaveBeenCalled();
      expect(rows.get(row.slotId)).toEqual(row);
    }

    const invoke = nativeSave(async () => 8);
    for (const extension of ['psd', 'clip']) {
      setCurrentFile(`/tmp/overwrite.${extension}`);
      paint(extension === 'psd' ? 8 : 13);
      expect(isDocumentDirty()).toBe(true);
      expect(await saveCurrentDocumentOverwrite()).toBe(true);
      expect(isDocumentDirty()).toBe(false);
      expect(notified).not.toHaveBeenCalled();
      expect(store.remove).not.toHaveBeenCalled();
      expect(rows.get(row.slotId)).toEqual(row);
    }
    expect(invoke.mock.calls.filter(([command]) => command === 'save_binary_file')).toHaveLength(2);
  });

  it('updates the dirty baseline before synchronous, isolated save notifications', () => {
    paint();
    const expected = documentSaveSnapshot(st());
    expect(expected.projectId).toBe(st().project.id);
    const received = vi.fn();
    const late = vi.fn();
    const dirtyAtNotification: boolean[] = [];
    let removeSecond = () => {};
    const removeFirst = subscribeDocumentSaved(() => {
      dirtyAtNotification.push(isDocumentDirty());
      removeSecond();
      stashed.push(subscribeDocumentSaved(late));
      throw new Error('listener failure');
    });
    stashed.push(removeFirst);
    removeSecond = subscribeDocumentSaved(received);
    stashed.push(removeSecond);
    expect(() => commitDocumentSave(expected)).not.toThrow();
    expect(dirtyAtNotification).toEqual([false]);
    expect(received.mock.calls).toEqual([[expected]]);
    expect(late).not.toHaveBeenCalled();
    removeFirst();
    removeFirst();
    markDocumentSaved(expected.rev);
    expect(received).toHaveBeenCalledTimes(1);
    expect(late.mock.calls).toEqual([[expected]]);
  });

  it('keeps editing and manual save usable after autosave fails', async () => {
    const unavailable = vi.fn(async () => { throw new AutosaveStorageError('unavailable'); });
    const unsupported = controller(unavailable);
    await unsupported.handle.ready;
    expect(unsupported.onNotice).not.toHaveBeenCalled();
    paint();
    await tick();
    paint(8);
    await tick();
    expect(unsupported.onNotice).toHaveBeenCalledTimes(1);
    expect(unsupported.onNotice.mock.calls[0]![0]).toBe('自動保存を利用できません。作品を保存してください');
    expect(isDocumentDirty()).toBe(true);
    expect(await saveCurrentDocumentOverwrite()).toBe(true);
    unsupported.handle.dispose();

    const { store, rows } = controlledStore();
    const session = await start(store);
    paint(11);
    await tick();
    const [old] = store.write.mock.calls[0]!;
    const quota = new AutosaveStorageError('quota');
    const quotaMessage = '空き容量が不足しているため、自動保存できません。作品を保存してください';
    store.write.mockRejectedValueOnce(quota).mockRejectedValueOnce(quota);
    paint(14);
    await tick();
    expect(rows.get(old.slotId)).toEqual(old);
    expect(isDocumentDirty()).toBe(true);
    const attempts = store.write.mock.calls.length;
    await tick(12000);
    expect(store.write).toHaveBeenCalledTimes(attempts);
    paint(17);
    await tick();
    expect(session.onNotice.mock.calls.filter(([message]) => message === quotaMessage)).toHaveLength(1);

    const serialize = vi.fn(st().saveBookJson);
    override('saveBookJson', serialize);
    serialize.mockImplementationOnce(() => { throw new Error('serialize failed'); });
    serialize.mockImplementationOnce(() => { throw new Error('serialize failed again'); });
    paint(20);
    await tick();
    paint(23);
    await tick();
    expect(rows.get(old.slotId)).toEqual(old);
    expect(store.write).toHaveBeenCalledTimes(attempts + 1);
    expect(session.onNotice.mock.calls.filter(([message]) => message !== quotaMessage)).toHaveLength(1);
    expect(isDocumentDirty()).toBe(true);

    paint(26);
    await tick();
    const latest = rows.get(old.slotId)!;
    expect(latest.snapshotId).not.toBe(old.snapshotId);
    expect(latest.bookJson).toBe(st().saveBookJson());
    store.write.mockRejectedValueOnce(quota);
    paint(29);
    await tick();
    expect(session.onNotice.mock.calls.filter(([message]) => message === quotaMessage)).toHaveLength(2);
    expect(rows.get(old.slotId)).toEqual(latest);
    expect(await saveCurrentDocumentOverwrite()).toBe(true);
    expect(downloadBlob).toHaveBeenCalledTimes(2);
    expect(isDocumentDirty()).toBe(false);
  });

  it('ignores late work after dispose and waits for the startup scan before writing', async () => {
    const scanning = deferred<AutosaveScan>();
    const { store } = controlledStore();
    store.scan.mockReturnValueOnce(scanning.promise);
    const live = controller(async () => store);
    paint();
    await tick(8000);
    expect(store.scan).toHaveBeenCalledTimes(1);
    expect(store.write).not.toHaveBeenCalled();
    scanning.resolve({ candidates: [], invalidCount: 0, quarantineFailed: false });
    await live.handle.ready;
    await tick();
    expect(store.write).toHaveBeenCalledTimes(1);
    live.handle.dispose();

    const delayedOpen = deferred<AutosaveStore>();
    const opening = controller(() => delayedOpen.promise);
    const unopened = controlledStore();
    opening.handle.dispose();
    const openingViews = opening.views.length;
    delayedOpen.resolve(unopened.store);
    await flushPromises();
    expect(unopened.store.close).toHaveBeenCalledTimes(1);
    expect(unopened.store.scan).not.toHaveBeenCalled();
    expect(opening.views).toHaveLength(openingViews);
    expect(opening.onNotice).not.toHaveBeenCalled();

    const delayedScan = deferred<AutosaveScan>();
    const pending = controlledStore();
    pending.store.scan.mockReturnValueOnce(delayedScan.promise);
    const abandoned = controller(async () => pending.store);
    await flushPromises();
    abandoned.handle.dispose();
    const abandonedViews = abandoned.views.length;
    delayedScan.resolve({ candidates: [metadata(snapshot())], invalidCount: 1, quarantineFailed: false });
    await flushPromises();
    await tick();
    expect(abandoned.views).toHaveLength(abandonedViews);
    expect(abandoned.onNotice).not.toHaveBeenCalled();
    expect(pending.store.write).not.toHaveBeenCalled();
    expect(pending.store.close).toHaveBeenCalledTimes(1);

    resetDocument('復元する候補');
    const row = snapshot();
    resetDocument();
    const recovering = controlledStore(row);
    const reading = deferred<AutosaveSnapshot | null>();
    recovering.store.read.mockReturnValueOnce(reading.promise);
    const restore = await start(recovering.store);
    const original = st().saveBookJson();
    const restorePromise = restore.handle.restore(ref(row));
    await flushPromises();
    expect(recovering.store.read).toHaveBeenCalledTimes(1);
    restore.handle.dispose();
    const restoreViews = restore.views.length;
    reading.resolve(row);
    expect(await restorePromise).toBe(false);
    expect(restore.views).toHaveLength(restoreViews);
    expect(restore.onNotice).not.toHaveBeenCalled();
    expect(st().saveBookJson()).toBe(original);
  });

  it('rotates to a fresh slot when its own slot was taken or removed by another window', async () => {
    const { store, rows } = controlledStore();
    await start(store);
    const project = st().project.id;
    paint();
    await tick();
    const [first] = store.write.mock.calls[0]!;
    const foreign = { ...first, snapshotId: 'other-windows-generation' };
    rows.set(first.slotId, foreign);
    paint(9);
    await tick();
    expect(store.write).toHaveBeenCalledTimes(3);
    const [stale, expected] = store.write.mock.calls[1]!;
    const [fresh, create] = store.write.mock.calls[2]!;
    expect(stale.slotId).toBe(first.slotId);
    expect(expected).toBe(first.snapshotId);
    expect(create).toBeNull();
    expect(fresh.slotId).not.toBe(first.slotId);
    expect(JSON.parse(fresh.slotId)).toEqual([expect.any(String), project]);
    expect(fresh.bookJson).toBe(st().saveBookJson());
    expect(rows.get(first.slotId)).toEqual(foreign);

    rows.delete(fresh.slotId);
    paint(14);
    await tick();
    expect(store.write).toHaveBeenCalledTimes(5);
    expect(store.write.mock.calls[3]).toEqual([expect.objectContaining({ slotId: fresh.slotId }), fresh.snapshotId]);
    const [rotated] = store.write.mock.calls[4]!;
    expect(store.write.mock.calls[4]![1]).toBeNull();
    expect(rotated.slotId).not.toBe(fresh.slotId);
    expect(rows.has(fresh.slotId)).toBe(false);
    expect(new Set(store.write.mock.calls.map(([row]) => row.snapshotId)).size).toBe(5);

    store.write.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    paint(19);
    await tick();
    expect(store.write).toHaveBeenCalledTimes(7);
    expect(store.write.mock.calls[6]![1]).toBeNull();
    await tick(10000);
    expect(store.write).toHaveBeenCalledTimes(7);
    paint(24);
    await tick();
    expect(store.write.mock.calls.length).toBeGreaterThan(7);
    expect([...rows.values()].some((row) => row.bookJson === st().saveBookJson())).toBe(true);
  });

  it('uses getRandomValues when randomUUID is unavailable', async () => {
    const original = globalThis.crypto;
    const bytes = vi.fn(original.getRandomValues.bind(original));
    vi.stubGlobal('crypto', { getRandomValues: bytes });
    const first = controlledStore();
    const a = await start(first.store);
    paint();
    await tick();
    a.handle.dispose();
    const second = controlledStore();
    await start(second.store);
    paint(12);
    await tick();
    expect(bytes).toHaveBeenCalled();
    const [left] = first.store.write.mock.calls[0]!;
    const [right] = second.store.write.mock.calls[0]!;
    expect(left.slotId).not.toBe(right.slotId);
    expect(left.snapshotId).not.toBe(right.snapshotId);
  });

  it.each(['versionchange', 'close'] as const)('reconnects after %s on the next target edit', async (type) => {
    const db = new ControlledIDB().seed();
    vi.stubGlobal('indexedDB', db.factory);
    const { handle } = controller(() => openAutosaveStore());
    await db.run(handle.ready);
    paint();
    await tick();
    await db.drain();
    const [prior] = db.rows().values() as IterableIterator<AutosaveSnapshot>;
    expect(prior).toBeDefined();
    db.disconnect(db.connections[0]!, type);
    await db.drain();
    await tick(10000);
    expect(db.open).toHaveBeenCalledTimes(1);
    paint(13);
    await tick();
    await db.drain();
    expect(db.open).toHaveBeenCalledTimes(2);
    expect([...db.rows().values()]).toContainEqual(expect.objectContaining({
      projectId: prior.projectId, bookJson: st().saveBookJson(),
    }));
  });

  it('cancels old tab timers, reschedules a dirty tab, and serializes overlapping edits', async () => {
    const { store, rows } = controlledStore();
    await start(store);
    const firstTab = getActiveTabId()!;
    paint();
    await tick();
    const [firstSaved] = store.write.mock.calls[0]!;
    paint(9);
    const secondTab = openNewTab({ width: 32, height: 32 })!;
    await tick();
    expect(store.write).toHaveBeenCalledTimes(1);
    expect(rows.get(firstSaved.slotId)).toEqual(firstSaved);
    paint(14);
    await tick();
    const [secondSaved] = store.write.mock.calls[1]!;
    expect(secondSaved.projectId).not.toBe(firstSaved.projectId);
    expect(JSON.parse(secondSaved.slotId)[0]).toBe(JSON.parse(firstSaved.slotId)[0]);

    const gate = deferred<void>();
    const normal = store.write.getMockImplementation()!;
    store.write.mockImplementationOnce(async (...args) => { await gate.promise; return normal(...args); });
    expect(switchToTab(firstTab)).toBe(true);
    await tick();
    expect(store.write.mock.calls[2]).toEqual([expect.objectContaining({ slotId: firstSaved.slotId }), firstSaved.snapshotId]);
    paint(20);
    await tick(1000);
    paint(24);
    await tick(1999);
    expect(store.write).toHaveBeenCalledTimes(3);
    await tick(1);
    expect(store.write).toHaveBeenCalledTimes(3);
    gate.resolve();
    await tick(0);
    expect(store.write).toHaveBeenCalledTimes(4);
    expect(store.write.mock.calls[3]).toEqual([
      expect.objectContaining({ slotId: firstSaved.slotId, bookJson: st().saveBookJson() }),
      store.write.mock.calls[2]![0].snapshotId,
    ]);
    expect(rows.get(secondSaved.slotId)).toEqual(secondSaved);
    expect(switchToTab(secondTab)).toBe(true);
  });

  it('keeps a failed cleanup for the next explicit save without repeating the warning', async () => {
    const { store, rows } = controlledStore();
    const { onNotice } = await start(store);
    paint();
    await tick();
    const [saved] = store.write.mock.calls[0]!;
    const error = new AutosaveStorageError('storage');
    store.remove.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      markDocumentSaved();
      await flushPromises();
      expect(rows.get(saved.slotId)).toEqual(saved);
    }
    expect(onNotice).toHaveBeenCalledTimes(1);
    markDocumentSaved();
    await flushPromises();
    expect(store.remove.mock.calls).toEqual(Array.from({ length: 3 }, () => [expect.objectContaining(ref(saved))]));
    expect(rows.has(saved.slotId)).toBe(false);
  });

  it('guards a pending restore against a page session change even after a baseline reset', async () => {
    const row = snapshot();
    resetDocument('別の複数ページ作品');
    const first = st().doc.id;
    st().addPage({ name: '作業中のページ' });
    setSavedSnapshot(documentSaveSnapshot(st()));
    const { store, rows } = controlledStore(row);
    const reading = deferred<AutosaveSnapshot | null>();
    store.read.mockReturnValueOnce(reading.promise);
    const { handle, views } = await start(store);
    const restoring = handle.restore(ref(row));
    await flushPromises();
    expect(await handle.restore(ref(row))).toBe(false);
    expect(await handle.discard(ref(row))).toBe(false);
    expect(store.read).toHaveBeenCalledTimes(1);
    expect(store.remove).not.toHaveBeenCalled();
    st().selectPage(first);
    setSavedSnapshot(documentSaveSnapshot(st()));
    const current = st().saveBookJson();
    expect(isDocumentDirty()).toBe(false);
    reading.resolve(row);
    expect(await restoring).toBe(false);
    expect(st().saveBookJson()).toBe(current);
    expect(views[views.length - 1]?.candidate).toEqual(metadata(row));
    expect(rows.get(row.slotId)).toEqual(row);
  });

  it('drops a changed discard candidate once while preserving its replacement', async () => {
    const old = snapshot();
    const next = snapshot({ slotId: 'next', snapshotId: 'next-generation', savedAt: 0 });
    const { store, rows } = controlledStore(old, next);
    const { handle, views, onNotice } = await start(store);
    const replacement = { ...old, snapshotId: 'newer-generation' };
    rows.set(old.slotId, replacement);
    expect(await handle.discard(ref(next))).toBe(false);
    expect(store.remove).not.toHaveBeenCalled();
    expect(await handle.discard(ref(old))).toBe(false);
    expect(views[views.length - 1]?.candidate).toEqual(metadata(next));
    expect(rows.get(old.slotId)).toEqual(replacement);
    expect(await handle.discard(ref(old))).toBe(false);
    expect(onNotice).toHaveBeenCalledTimes(1);
    rows.delete(next.slotId);
    expect(await handle.discard(ref(next))).toBe(true);
    expect(views[views.length - 1]).toBeNull();
  });

  it('notifies about corrupt candidates once during a launch', async () => {
    const { store } = controlledStore();
    store.scan.mockResolvedValue({ candidates: [], invalidCount: 3, quarantineFailed: false });
    const { onNotice } = await start(store);
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onNotice.mock.calls[0]![0]).toMatch(/[ぁ-んァ-ヶ一-龯]/);
    paint();
    await tick();
    paint(11);
    await tick();
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(store.scan).toHaveBeenCalledTimes(1);
  });
});

const HEADING = '未保存の作品を復元できます';
const RESTORE = '復元する';
const DISCARD = '破棄する';
const DISMISS = '閉じる';

function banner(container: ParentNode) {
  return container.querySelector<HTMLElement>('.recovery-banner');
}

function mainColumn(container: ParentNode) {
  const column = container.querySelector('.studio-shell')?.firstElementChild;
  expect(column).toBeInstanceOf(HTMLDivElement);
  return column as HTMLDivElement;
}

async function settleUI(db?: ControlledIDB, hold?: (tx: Transaction) => boolean) {
  await act(async () => { await vi.dynamicImportSettled(); });
  if (db) await act(async () => { await db.drain(hold); });
  await act(async () => { await vi.dynamicImportSettled(); });
}

async function shell(db?: ControlledIDB, element: ReactElement = createElement(StudioShell, {
  children: createElement('button', { id: 'workspace-focus', type: 'button' }, '作業領域'),
})) {
  vi.stubGlobal('indexedDB', db?.factory);
  const ui = mounted(element);
  await ui.render();
  return ui;
}

function seedCandidate(name = '復元候補の作品') {
  resetDocument(name);
  paint();
  const row = snapshot();
  resetDocument();
  const db = new ControlledIDB().seed();
  db.rows().set(row.slotId, row);
  return { row, db };
}

function canvasContext() {
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (values, key) => (values[key] ??= vi.fn()),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  for (const name of ['setPointerCapture', 'releasePointerCapture'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, name);
    Object.defineProperty(Element.prototype, name, { value: vi.fn(), configurable: true });
    stashed.push(() => {
      if (descriptor) Object.defineProperty(Element.prototype, name, descriptor);
      else Reflect.deleteProperty(Element.prototype, name);
    });
  }
}

async function pointer(canvas: HTMLCanvasElement, type: string, x: number, y: number) {
  await act(async () => {
    const event = new MouseEvent(type, {
      bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
    });
    Object.assign(event, { pointerId: 1, pointerType: 'mouse', isPrimary: true, pressure: 1 });
    canvas.dispatchEvent(event);
  });
}

function toasts() {
  const seen: { message: string; tone: string }[] = [];
  const listener = (event: Event) => { seen.push((event as CustomEvent<typeof seen[number]>).detail); };
  window.addEventListener('hit:toast', listener);
  stashed.push(() => { window.removeEventListener('hit:toast', listener); });
  return seen;
}

function escape(target: Element, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...options });
  target.dispatchEvent(event);
  return event;
}

describe('StudioShell crash recovery', () => {
  it('offers recovery after drawing and restarting with the same database', async () => {
    const db = new ControlledIDB();
    canvasContext();
    resetDocument('終了前の作品');
    const ui = await shell(db, createElement(App));
    await settleUI(db);
    const column = mainColumn(ui.container);
    const canvas = column.querySelector<HTMLCanvasElement>('.paint-canvas');
    expect(canvas).not.toBeNull();
    expect(banner(ui.container)).toBeNull();
    expect(column.hasAttribute('tabindex')).toBe(false);
    const blank = pixels(st().saveBookJson());
    await pointer(canvas!, 'pointerdown', 5, 5);
    await pointer(canvas!, 'pointermove', 18, 11);
    await pointer(canvas!, 'pointerup', 18, 11);
    const drawn = st().saveBookJson();
    expect(pixels(drawn)).not.toEqual(blank);
    expect(isDocumentDirty()).toBe(true);
    await act(() => tick(1999));
    await settleUI(db);
    expect(db.rows().size).toBe(0);
    await act(() => tick(1));
    await settleUI(db);
    expect([...db.rows().values()]).toEqual([expect.objectContaining({ bookJson: drawn })]);
    await ui.unmount();

    resetDocument('次の起動の新規作品');
    const pristine = st().saveBookJson();
    const restarted = await shell(db);
    await settleUI(db);
    const region = banner(restarted.container)!;
    expect(region.parentElement).toBe(mainColumn(restarted.container));
    expect(region.parentElement!.firstElementChild).toBe(region);
    expect(region.textContent).toContain(HEADING);
    expect(region.textContent).toContain('終了前の作品');
    expect(st().saveBookJson()).toBe(pristine);
    expect(isDocumentDirty()).toBe(false);
  }, 15000);

  it('restores a Japanese multipage book as dirty without binding its old file', async () => {
    resetDocument('雨の物語・原稿');
    setCurrentFile('/tmp/old.hitpaint-book.json');
    st().setBrush({ size: 4, opacity: 1, pressureSize: false, pressureOpacity: false });
    st().setPrimary({ r: 210, g: 30, b: 20, a: 255 });
    paint(6);
    const first = st().doc.id;
    const second = st().addPage({ name: '二頁目・夜の雨' });
    st().setPrimary({ r: 20, g: 30, b: 210, a: 255 });
    paint(16);
    expect(st().movePage(0, 1)).toBe(true);
    expect(st().selectPage(first)).toBe(true);
    const row = snapshot();
    const expected = deserializePaintBook(row.bookJson);
    const expectedPixels = pixels(row.bookJson);
    expect(expectedPixels[0]).not.toEqual(expectedPixels[1]);

    resetDocument('復元先');
    setCurrentFile('/tmp/current-clean.hitpaint-book.json');
    const notices = toasts();
    const db = new ControlledIDB().seed();
    db.rows().set(row.slotId, row);
    const ui = await shell(db);
    await settleUI(db);
    const load = st().loadBookJsonAsync;
    const afterLoader = vi.fn();
    await act(async () => {
      override('loadBookJsonAsync', (...args) => {
        const gate = deferred<boolean>();
        void load(...args).then((applied) => {
          gate.resolve(applied);
          queueMicrotask(() => afterLoader(getCurrentFilePath(), isDocumentDirty()));
        }, gate.reject);
        return gate.promise;
      });
    });
    await click(button(banner(ui.container)!, RESTORE));
    await settleUI(db);
    expect(afterLoader.mock.calls).toEqual([[null, true]]);
    expect(banner(ui.container)).toBeNull();
    expect(st().project).toMatchObject({ id: expected.id, name: expected.name, activePageId: first });
    expect(st().project.pages.map(({ id }) => id)).toEqual([second, first]);
    expect(st().project.pages.map(({ name }) => name)).toEqual(expected.pages.map(({ name }) => name));
    expect(pixels(st().saveBookJson())).toEqual(expectedPixels);
    expect(getCurrentFilePath()).toBeNull();
    expect(isDocumentDirty()).toBe(true);
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    expect(notices).toEqual(expect.arrayContaining([expect.objectContaining({
      message: '作品を復元しました。変更を残すには作品を保存してください',
    })]));
    expect(db.rows().get(row.slotId)).toEqual(row);
    await act(() => tick(12000));
    await settleUI(db);
    expect(db.transactions.flatMap((tx) => tx.operations).filter(({ kind }) => kind === 'put')).toEqual([]);

    await act(async () => { paint(24); });
    await act(() => tick());
    await settleUI(db);
    expect([...db.rows().keys()]).toEqual([row.slotId]);
    expect(db.rows().get(row.slotId)).toMatchObject({ bookJson: st().saveBookJson() });
    expect(db.rows().get(row.slotId)).not.toEqual(row);
    await act(async () => { expect(await saveCurrentDocumentOverwrite()).toBe(true); });
    await settleUI(db);
    expect(db.rows().has(row.slotId)).toBe(false);
  });

  it('discards only the selected generation after commit', async () => {
    const { row, db } = seedCandidate();
    const laterCandidate = { ...row, slotId: 'another-window', snapshotId: 'another-version', savedAt: NOW - 1 };
    db.rows().set(laterCandidate.slotId, laterCandidate);
    const ui = await shell(db);
    await settleUI(db);
    const original = st().saveBookJson();
    const region = banner(ui.container)!;
    expect(region.textContent).toContain('破棄すると、この自動保存データは削除されます');
    const discard = button(region, DISCARD);
    discard.focus();
    await click(discard);
    await settleUI(db, (tx) => isMutation(tx, 'delete'));
    expect(region.querySelector('.recovery-banner-actions')?.getAttribute('aria-busy')).toBe('true');
    expect(region.querySelector('[role="status"]')?.textContent).toContain('破棄中');
    for (const action of [...region.querySelectorAll('button')]) {
      expect(action.disabled).toBe(true);
      await click(action);
    }
    await act(async () => { escape(discard); });
    expect(db.rows().get(row.slotId)).toEqual(row);
    expect(db.rows().get(laterCandidate.slotId)).toEqual(laterCandidate);
    expect(db.transactions.filter((tx) => isMutation(tx, 'delete'))).toHaveLength(1);
    await settleUI(db);
    const next = banner(ui.container)!;
    const nextHeading = next.querySelector('h1, h2, h3, h4, h5, h6');
    expect(next.querySelector('time')?.dateTime).toBe(new Date(laterCandidate.savedAt).toISOString());
    expect(nextHeading?.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(nextHeading);
    expect([...db.rows().values()]).toEqual([laterCandidate]);
    expect(st().saveBookJson()).toBe(original);
    expect(isDocumentDirty()).toBe(false);
  });

  it('leaves a failed discard candidate available for retry', async () => {
    const { row, db } = seedCandidate();
    const ui = await shell(db);
    await settleUI(db);
    let fail = true;
    db.failRequest = (_tx, op) => {
      if (fail && op.kind === 'delete' && op.key === row.slotId) {
        fail = false;
        return idbError('UnknownError');
      }
    };
    await click(button(banner(ui.container)!, DISCARD));
    await settleUI(db);
    expect(db.rows().get(row.slotId)).toEqual(row);
    const region = banner(ui.container)!;
    expect(region.querySelector('[role="alert"]')?.textContent).toMatch(/[ぁ-んァ-ヶ一-龯]/);
    expect(button(region, DISCARD).disabled).toBe(false);
    expect(button(region, DISMISS).disabled).toBe(false);
    await click(button(region, DISCARD));
    await settleUI(db);
    expect(db.rows().has(row.slotId)).toBe(false);
    expect(banner(ui.container)).toBeNull();
  });

  it('dismisses for this launch and shows the same snapshot on the next launch', async () => {
    const { row, db } = seedCandidate();
    const ui = await shell(db);
    await settleUI(db);
    const region = banner(ui.container)!;
    expect(region.querySelector('time')?.dateTime).toBe(new Date(row.savedAt).toISOString());
    await click(button(region, DISMISS));
    expect(banner(ui.container)).toBeNull();
    await act(async () => { st().setViewport({ zoom: 2 }); });
    await act(() => tick(10000));
    await settleUI(db);
    expect(banner(ui.container)).toBeNull();
    expect(db.rows().get(row.slotId)).toEqual(row);
    expect(db.transactions.some((tx) => tx.mode === 'readwrite' && tx.scope.includes(SNAPSHOTS)
      && tx.operations.some(({ kind }) => kind === 'put' || kind === 'delete'))).toBe(false);
    await ui.unmount();

    resetDocument('再起動後');
    const next = await shell(db);
    await settleUI(db);
    expect(banner(next.container)?.textContent).toContain(row.documentName);
    expect(banner(next.container)?.querySelector('time')?.dateTime).toBe(new Date(row.savedAt).toISOString());
  });

  it('does not replace a dirty or newly edited workspace', async () => {
    const { row, db } = seedCandidate();
    const ui = await shell(db);
    await settleUI(db);
    await act(async () => { paint(); });
    expect(button(banner(ui.container)!, RESTORE).disabled).toBe(true);
    expect(button(banner(ui.container)!, DISCARD).disabled).toBe(false);
    expect(button(banner(ui.container)!, DISMISS).disabled).toBe(false);
    expect(banner(ui.container)?.textContent).toContain('現在の作品を保存してから復元してください');
    await act(async () => { markDocumentSaved(); });
    const before = db.transactions.length;
    await click(button(banner(ui.container)!, RESTORE));
    expect(banner(ui.container)?.querySelector('[role="status"]')?.textContent).toContain('復元中');
    expect(banner(ui.container)?.querySelector('.recovery-banner-actions')?.getAttribute('aria-busy')).toBe('true');
    expect(db.transactions.slice(before).some((tx) => tx.operations.some(({ kind }) => kind === 'get'))).toBe(true);
    await act(async () => { paint(15); });
    const edited = st().saveBookJson();
    await settleUI(db);
    expect(st().saveBookJson()).toBe(edited);
    expect(isDocumentDirty()).toBe(true);
    expect(banner(ui.container)?.textContent).toContain(row.documentName);
    expect(db.rows().get(row.slotId)).toEqual(row);
  });

  it('does not apply a pending restore after a clean file is opened', async () => {
    const { row, db } = seedCandidate();
    const ui = await shell(db);
    await settleUI(db);
    await click(button(banner(ui.container)!, RESTORE));
    await act(async () => {
      st().newDocument(16, 16, '別ファイルから開いた作品');
      setCurrentFile('/tmp/new-file.hitpaint-book.json');
    });
    const opened = st().saveBookJson();
    await settleUI(db);
    expect(st().saveBookJson()).toBe(opened);
    expect(getCurrentFilePath()).toBe('/tmp/new-file.hitpaint-book.json');
    expect(isDocumentDirty()).toBe(false);
    expect(banner(ui.container)?.textContent).toContain(row.documentName);
    expect(db.rows().get(row.slotId)).toEqual(row);
  });

  it('keeps the current book and snapshot when restore fails', async () => {
    const { row, db } = seedCandidate();
    const ui = await shell(db);
    await settleUI(db);
    setCurrentFile('/tmp/current.hitpaint-book.json');
    const original = st().saveBookJson();
    const originalPixels = pixels(original);
    const state = st();
    let fail = true;
    db.failRequest = (_tx, op) => {
      if (fail && op.kind === 'get' && op.key === row.slotId) {
        fail = false;
        return idbError('UnknownError');
      }
    };
    await click(button(banner(ui.container)!, RESTORE));
    await settleUI(db);
    const region = banner(ui.container)!;
    expect(region.querySelector('[role="alert"]')?.textContent).toMatch(/[ぁ-んァ-ヶ一-龯]/);
    expect(region.textContent).not.toContain('UnknownError');
    expect(button(region, RESTORE).disabled).toBe(false);
    expect(button(region, DISCARD).disabled).toBe(false);
    expect(button(region, DISMISS).disabled).toBe(false);
    expect(db.rows().get(row.slotId)).toEqual(row);
    expect(st().project).toBe(state.project);
    expect(st().doc.id).toBe(state.doc.id);
    expect(st().saveBookJson()).toBe(original);
    expect(pixels(st().saveBookJson())).toEqual(originalPixels);
    expect(getCurrentFilePath()).toBe('/tmp/current.hitpaint-book.json');
    expect(isDocumentDirty()).toBe(false);

    const loader = vi.fn(st().loadBookJsonAsync).mockResolvedValueOnce(false);
    await act(async () => { override('loadBookJsonAsync', loader); });
    await click(button(region, RESTORE));
    await settleUI(db);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(region.querySelector('[role="alert"]')?.textContent).toMatch(/[ぁ-んァ-ヶ一-龯]/);
    expect(button(region, RESTORE).disabled).toBe(false);
    expect(st().saveBookJson()).toBe(original);
    await click(button(region, RESTORE));
    await settleUI(db);
    expect(banner(ui.container)).toBeNull();
    expect(st().project.id).toBe(row.projectId);
    expect(db.rows().get(row.slotId)).toEqual(row);
  });

  it.each(['missing', 'changed', 'invalid book'] as const)(
    'keeps discard and dismiss enabled after a non-retryable restore failure (%s)', async (damage) => {
      const { row, db } = seedCandidate();
      const ui = await shell(db);
      await settleUI(db);
      const original = st().saveBookJson();
      if (damage === 'missing') db.rows().delete(row.slotId);
      else db.rows().set(row.slotId, damage === 'changed'
        ? { ...row, snapshotId: 'concurrent-generation' }
        : { ...row, bookJson: '{' });
      const stored = db.rows().get(row.slotId);
      await click(button(banner(ui.container)!, RESTORE));
      await settleUI(db);
      const region = banner(ui.container)!;
      expect(region.querySelector('[role="alert"]')?.textContent).toMatch(/[ぁ-んァ-ヶ一-龯]/);
      expect(button(region, RESTORE).disabled).toBe(true);
      expect(button(region, DISCARD).disabled).toBe(false);
      expect(button(region, DISMISS).disabled).toBe(false);
      expect(st().saveBookJson()).toBe(original);
      expect(getCurrentFilePath()).toBeNull();
      expect(isDocumentDirty()).toBe(false);
      expect(db.rows().get(row.slotId)).toEqual(stored);
    },
  );

  it('blocks restore during a stroke, quick mask, or uncommitted canvas text', async () => {
    const { db } = seedCandidate();
    canvasContext();
    const ui = await shell(db, createElement(App));
    await settleUI(db);
    const region = banner(ui.container)!;
    const restoreEnabled = () => !button(region, RESTORE).disabled;
    expect(restoreEnabled()).toBe(true);
    await act(async () => { st().beginStroke({ x: 5, y: 5, pressure: 1, t: 0 }); });
    expect(restoreEnabled()).toBe(false);
    expect(region.textContent).toContain('編集中の操作を終えてから復元してください');
    await act(async () => { st().endStroke(); markDocumentSaved(); });
    await act(async () => { st().toggleQuickMaskMode(); });
    expect(restoreEnabled()).toBe(false);
    await act(async () => { st().toggleQuickMaskMode(); markDocumentSaved(); st().setTool('text'); });
    expect(restoreEnabled()).toBe(true);
    const canvas = ui.container.querySelector<HTMLCanvasElement>('.paint-canvas')!;
    await pointer(canvas, 'pointerdown', 8, 8);
    await pointer(canvas, 'pointerup', 8, 8);
    expect(ui.container.querySelector('.canvas-text-popover')).not.toBeNull();
    expect(restoreEnabled()).toBe(false);
    expect(button(region, DISCARD).disabled).toBe(false);
    expect(button(region, DISMISS).disabled).toBe(false);
  }, 15000);

  it('supports keyboard focus and respects existing Escape handling', async () => {
    const { row, db } = seedCandidate();
    canvasContext();
    const ui = await shell(db, createElement(StudioShell, {
      children: createElement('button', { id: 'previous-focus', type: 'button' }, '元のフォーカス'),
    }));
    const previous = ui.container.querySelector<HTMLButtonElement>('#previous-focus')!;
    previous.focus();
    await settleUI(db);
    expect(document.activeElement).toBe(previous);
    const region = banner(ui.container)!;
    expect(region.tagName).toBe('SECTION');
    expect(region.getAttribute('role')).toBe('region');
    const label = region.getAttribute('aria-labelledby')!;
    expect(document.getElementById(label)?.textContent).toBe(HEADING);
    const descriptions = region.getAttribute('aria-describedby')!.split(/\s+/);
    expect(descriptions.map((id) => document.getElementById(id)?.textContent).join(' '))
      .toContain('破棄すると、この自動保存データは削除されます');
    expect(region.querySelector('[role="status"]')).not.toBeNull();
    const actions = [...region.querySelectorAll('button')];
    expect(actions.map((action) => action.textContent?.trim())).toEqual([RESTORE, DISCARD, DISMISS]);
    for (const action of actions) {
      expect(action.type).toBe('button');
      expect(action.tabIndex).toBe(0);
    }
    const dismiss = button(region, DISMISS);
    await act(async () => { escape(previous); });
    expect(banner(ui.container)).toBe(region);
    dismiss.focus();
    await act(async () => { escape(dismiss, { isComposing: true }); });
    expect(banner(ui.container)).toBe(region);
    await act(async () => { expect(escape(dismiss).defaultPrevented).toBe(true); });
    expect(banner(ui.container)).toBeNull();
    expect(document.activeElement).toBe(previous);
    expect(db.rows().get(row.slotId)).toEqual(row);
  });

  it('lets the existing menu, modal, and narrow EX dock handle Escape before recovery', async () => {
    const { row, db } = seedCandidate();
    vi.stubGlobal('innerWidth', 600);
    vi.stubGlobal('matchMedia', vi.fn((media: string) => ({
      media, matches: /max-width/.test(media), onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    canvasContext();
    const ui = await shell(db, createElement(App));
    await settleUI(db);
    const region = banner(ui.container)!;
    const dismiss = button(region, DISMISS);
    const menu = ui.container.querySelector<HTMLDetailsElement>('.menu-popover')!;
    await act(async () => { menu.open = true; });
    dismiss.focus();
    await act(async () => { escape(dismiss); });
    expect(menu.open).toBe(false);
    expect(banner(ui.container)).toBe(region);

    await act(async () => { menu.open = true; });
    await click(button(menu, '新規'));
    await settleUI(db);
    expect(document.querySelector('.new-doc-dialog[aria-modal="true"]')).not.toBeNull();
    await act(async () => { escape(dismiss); });
    expect(banner(ui.container)).toBe(region);
    const dialog = document.querySelector('.new-doc-dialog');
    if (dialog) await act(async () => { escape(document.activeElement ?? dialog); });
    await settleUI(db);
    expect(document.querySelector('.new-doc-dialog')).toBeNull();

    const toggle = ui.container.querySelector<HTMLButtonElement>('[aria-label="EX Studio パレット切替"]')!;
    await click(toggle);
    await settleUI(db);
    expect(mainColumn(ui.container).hasAttribute('inert')).toBe(true);
    expect(region.closest('[inert]')).toBe(mainColumn(ui.container));
    const dock = document.querySelector('.ex-dock')!;
    expect(dock.closest('[inert]')).toBeNull();
    await act(async () => { escape(dock); });
    expect(mainColumn(ui.container).hasAttribute('inert')).toBe(false);
    expect(banner(ui.container)).toBe(region);
    expect(db.rows().get(row.slotId)).toEqual(row);
  }, 15000);

  it.each(['disconnected', 'inert', 'external focus'] as const)(
    'does not move focus to an unusable or abandoned return target (%s)', async (mode) => {
      const { row, db } = seedCandidate();
      const ui = await shell(db);
      const outside = document.body.appendChild(document.createElement('button'));
      const previous = document.body.appendChild(document.createElement('button'));
      stashed.push(() => { outside.remove(); previous.remove(); });
      previous.focus();
      await settleUI(db);
      const dismiss = button(banner(ui.container)!, DISMISS);
      dismiss.focus();
      if (mode === 'external focus') outside.focus();
      if (mode === 'inert') previous.setAttribute('inert', '');
      if (mode === 'disconnected') previous.remove();
      const focus = vi.spyOn(previous, 'focus');
      await click(dismiss);
      expect(banner(ui.container)).toBeNull();
      expect(focus).not.toHaveBeenCalled();
      if (mode === 'external focus') expect(document.activeElement).toBe(outside);
      expect(db.rows().get(row.slotId)).toEqual(row);
    },
  );

  it('adds no layout node while opening or scanning an empty DB and starts in Tauri too', async () => {
    const baseline = await shell();
    const children = () => [...mainColumn(baseline.container).childNodes].map((node) => node.nodeName);
    const expected = children();
    await baseline.unmount();
    const db = new ControlledIDB().seed();
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn(async () => null) });
    const ui = await shell(db);
    const column = mainColumn(ui.container);
    const originalChildren = [...column.childNodes];
    expect(originalChildren.map((node) => node.nodeName)).toEqual(expected);
    expect(column.hasAttribute('tabindex')).toBe(false);
    expect(banner(ui.container)).toBeNull();
    await settleUI(db);
    expect(db.open).toHaveBeenCalledWith(DB_NAME, 1);
    expect(db.transactions.some((tx) => tx.operations.some((op) => op.kind === 'cursor' && op.store === SNAPSHOTS))).toBe(true);
    expect([...column.childNodes]).toEqual(originalChildren);
    expect(banner(ui.container)).toBeNull();
  });

  it('does not resurrect an unmounted StrictMode host after a late IndexedDB response', async () => {
    const { db } = seedCandidate();
    const notices = toasts();
    const ui = await shell(db, createElement(StrictMode, null, createElement(StudioShell, { children: null })));
    await settleUI();
    expect(db.open).toHaveBeenCalled();
    await ui.unmount();
    await db.drain();
    expect(db.connections.length).toBeGreaterThan(0);
    expect(db.connections.every((connection) => connection.closed)).toBe(true);
    expect(notices).toEqual([]);
    expect(document.querySelector('.recovery-banner')).toBeNull();
  });

  it('specifies accessible recovery styling at narrow widths and reduced motion', async () => {
    resetDocument('   ');
    const unnamed = snapshot();
    const longName = '雨の物語と長い日本語の作品名'.repeat(12);
    resetDocument(longName);
    const named = snapshot();
    const onRestore = vi.fn();
    const onDiscard = vi.fn();
    const onDismiss = vi.fn();
    const renderCandidate = async (row: AutosaveSnapshot, error: string | null) => {
      const ui = mounted(createElement(RecoveryBanner, {
        view: { candidate: metadata(row), busy: null, restoreBlockedReason: null, error },
        onRestore, onDiscard, onDismiss,
      }));
      await ui.render();
      return ui;
    };
    const first = await renderCandidate(unnamed, null);
    expect(banner(first.container)?.textContent).toContain('無題');
    await first.unmount();
    const ui = await renderCandidate(named, '作品を読み込めませんでした');
    const region = banner(ui.container)!;
    expect(region.textContent).toContain(longName);
    expect(region.textContent).toMatch(/1\s*ページ/);
    expect(region.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(region.querySelector('[role="alert"]')?.textContent).toBe('作品を読み込めませんでした');
    expect(region.textContent).not.toMatch(/—|invalid-book|versionchange|unavailable|quota|blocked|storage/);
    expect(region.querySelector('time')?.dateTime).toBe(new Date(named.savedAt).toISOString());
    const actions = region.querySelector('.recovery-banner-actions')!;
    expect(actions).not.toBeNull();
    const buttons = [...actions.querySelectorAll('button')];
    expect(buttons).toHaveLength(3);
    expect(buttons.every((node) => node.matches('.recovery-banner-button'))).toBe(true);
    // Browser keyboard activation delivers a click with detail 0. jsdom doesn't synthesize it.
    for (const [label, action] of [[RESTORE, onRestore], [DISCARD, onDiscard], [DISMISS, onDismiss]] as const) {
      const node = button(region, label);
      node.focus();
      await act(async () => { node.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 })); });
      expect(action.mock.calls).toEqual([[expect.objectContaining(ref(named))]]);
    }

    const css = readFileSync(new URL('../../src/styles/recovery-banner.css', import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).not.toMatch(/(?:^|[;{])\s*(?:-\w+-)?(?:transition|animation)(?:-[\w-]+)?\s*:/m);
    for (const token of ['panel', 'text', 'border', 'warn', 'accent', 'control-border']) {
      expect(css).toMatch(new RegExp(`var\\(\\s*--studio-${token}\\s*[,)]`));
    }
    expect(css).toMatch(/\.recovery-banner-button[^{}]*:focus-visible[^{}]*\{[^}]*(?:outline|box-shadow)\s*:/);

    const style = document.head.appendChild(document.createElement('style'));
    stashed.push(() => style.remove());
    style.textContent = css;
    ui.container.style.width = '320px';
    expect(getComputedStyle(region).flex.replace(/\s+/g, ' ')).toBe('0 0 auto');
    expect(getComputedStyle(actions).flexWrap).toBe('wrap');
    expect(Number.parseFloat(getComputedStyle(actions).gap || getComputedStyle(actions).rowGap)).toBeGreaterThanOrEqual(8);
    for (const node of buttons) {
      const computed = getComputedStyle(node);
      // CSS logical properties are exposed independently in jsdom.
      const pixelSize = (...values: string[]) => Math.max(...values.map((value) =>
        value.endsWith('px') ? Number.parseFloat(value) : 0));
      expect(pixelSize(computed.minWidth, computed.minInlineSize, computed.width, computed.inlineSize)).toBeGreaterThanOrEqual(44);
      expect(pixelSize(computed.minHeight, computed.minBlockSize, computed.height, computed.blockSize)).toBeGreaterThanOrEqual(44);
    }
    expect(css).toMatch(/(?:overflow-wrap\s*:\s*(?:anywhere|break-word)|word-break\s*:\s*break-(?:all|word))/);
  });

  it('does not start autosave when indexedDB is undefined', async () => {
    const notices = toasts();
    // A fresh module graph lets this check observe a lazy import even if other
    // cases already loaded the recovery host. The host must never be evaluated.
    vi.resetModules();
    const loadHost = vi.fn(() => ({ default: () => null }));
    vi.doMock('../../src/ui/AutosaveRecoveryHost', loadHost);
    stashed.push(() => { vi.doUnmock('../../src/ui/AutosaveRecoveryHost'); });
    const [{ StudioShell: IsolatedShell }, { useStore: isolatedStore }, isolatedDirty] = await Promise.all([
      import('../../src/ui/StudioShell'), import('../../src/state/store'), import('../../src/ui/document-dirty'),
    ]);
    const state = isolatedStore.getState;
    state().newDocument(32, 32, 'IndexedDB 非対応');
    isolatedDirty.markDocumentSaved();
    const ui = await shell(undefined, createElement(IsolatedShell, {
      children: createElement('button', { id: 'workspace-focus', type: 'button' }, '作業領域'),
    }));
    const column = mainColumn(ui.container);
    const originalChildren = [...column.childNodes];
    expect(originalChildren).toContain(ui.container.querySelector('#workspace-focus'));
    const added: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) added.push(...record.addedNodes);
    });
    observer.observe(column, { childList: true });
    stashed.push(() => observer.disconnect());
    await settleUI();
    await act(async () => {
      state().beginStroke({ x: 4, y: 4, pressure: 1, t: 0 });
      state().extendStroke({ x: 12, y: 8, pressure: 1, t: 16 });
      state().endStroke();
    });
    await act(() => tick(15000));
    await settleUI();
    expect([...column.childNodes]).toEqual(originalChildren);
    expect(added).toEqual([]);
    expect(mainColumn(ui.container)).toBe(column);
    expect(column.hasAttribute('tabindex')).toBe(false);
    expect(banner(ui.container)).toBeNull();
    expect(notices).toEqual([]);
    expect(window.alert).not.toHaveBeenCalled();
    expect(loadHost).not.toHaveBeenCalled();
    expect(isolatedDirty.isDocumentDirty()).toBe(true);
  });
});

// After npm run build and npm run check:initial-js, run with HITPAINT_AUTOSAVE_BUILD=1.
// Chromium and Tauri manual checks for the implemented build:
// - Draw, wait for the committed IDB transaction, force quit, and verify restore and discard on restart.
// - At 320 CSS px, verify no horizontal scrolling, actual touch areas, Tab/Enter/Space, visible focus,
//   text contrast >= 4.5:1 and controls/focus contrast >= 3:1, and no movement with reduced motion.
// - Opening the banner may cause one shrink-to-fit; closing it must not zoom the stage back in.
describe('autosave production build', () => {
  it.runIf(process.env.HITPAINT_AUTOSAVE_BUILD === '1')('keeps autosave bodies out of initial JavaScript', async () => {
    const { gzipSync } = await import('node:zlib');
    const dist = new URL('../../dist/', import.meta.url);
    type Chunk = { file: string; src?: string; imports?: string[]; dynamicImports?: string[] };
    const manifest = JSON.parse(readFileSync(new URL('.vite/manifest.json', dist), 'utf8')) as Record<string, Chunk>;
    const initial = new Set<string>();
    const visit = (key: string) => {
      if (initial.has(key)) return;
      expect(manifest[key], key).toBeDefined();
      initial.add(key);
      for (const dependency of manifest[key].imports ?? []) visit(dependency);
    };
    visit('index.html');
    const dynamicEntries = [
      'src/ui/AutosaveRecoveryHost.tsx', 'src/ui/autosave-controller.ts',
      'src/platform/browser/autosave-store.ts', 'src/ui/RecoveryBanner.tsx',
    ];
    for (const module of dynamicEntries) {
      const entry = Object.entries(manifest).find(([key, chunk]) => key === module || chunk.src === module);
      expect(entry, module).toBeDefined();
      expect(initial.has(entry![0]), module).toBe(false);
    }
    const initialFiles = new Set([...initial].map((key) => manifest[key].file).filter((file) => file.endsWith('.js')));
    expect(initialFiles.size).toBeGreaterThan(0);
    const bytes = [...initialFiles].reduce((sum, file) =>
      sum + gzipSync(readFileSync(new URL(file, dist))).length, 0);
    console.info(`[autosave initial JS] ${bytes} bytes gzip, delta ${bytes - 124187} bytes`);
    expect(bytes).toBeLessThanOrEqual(125000);
    if (bytes > 124687) console.warn('[autosave initial JS] exceeds the +500-byte target');
  });
});
