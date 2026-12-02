/**
 * R3 acceptance guard (N1): the Node/Vitest sql.js path never depends on
 * `fetch`. It resolves the wasm binary straight from node_modules via
 * `locateFile`, so transport faults injected in the browser (see
 * sqlite-retry-browser.mjs, driven through an operator-appended temporary
 * probe: window.sqliteRetryProbe = { sut, clipWrite, clipRead, prepare,
 * snapshot }) cannot apply here -- this only has to prove the Node path
 * keeps working even when `fetch` is unusable, and that existing sut/clip
 * tests remain unaffected.
 *
 * To avoid a false green: the fixture DB below is built with sql.js's
 * asm.js entry point (`sql-asm.js`), a separate loader with its own cached
 * initializer, independent of the product's wasm-based loader in
 * src/io/sut.ts / src/io/clip.ts (`sql.js` -> `sql-wasm.js`). That keeps the
 * product initializer genuinely cold until each test's first product call.
 * `fetch` is stubbed before every product call -- including exportCLIP, so
 * a prior unstubbed export can't pre-warm clip.ts's cache and let the later
 * import pass without ever running cold under the stub -- and the stub is a
 * `vi.fn`, so each test additionally asserts it was never invoked, which
 * holds regardless of any caching this file cannot observe or clear.
 */
import { createRequire } from 'node:module';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const originalFetch = globalThis.fetch;

// Product modules are imported dynamically only after vi.resetModules() and
// after the throwing fetch stub is installed, so every test starts with a
// cold product-side sql.js initializer cache.
beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function installThrowingFetch() {
  const stub = vi.fn(() => {
    throw new Error('fetch is unavailable in this scenario (transport fault scope: browser only)');
  });
  globalThis.fetch = stub as unknown as typeof fetch;
  return stub;
}

/** Real sqlite bytes from sql.js's asm.js entry -- a loader the product code never imports. */
async function sutFixtureBytes(): Promise<Uint8Array> {
  const require = createRequire(import.meta.url);
  const initSqlJsAsm = require('sql.js/dist/sql-asm.js') as () => Promise<{
    Database: new () => { run(sql: string): void; export(): Uint8Array; close(): void };
  }>;
  const SQL = await initSqlJsAsm();
  const db = new SQL.Database();
  db.run(
    'CREATE TABLE Manager(ToolType INTEGER, Version INTEGER); INSERT INTO Manager VALUES(0,145);' +
      "CREATE TABLE Node(NodeName TEXT); INSERT INTO Node VALUES('fetch-guard');" +
      'CREATE TABLE Variant(Opacity INT, BrushSize REAL, BrushFlow INT, BrushHardness INT, BrushInterval REAL, AntiAlias INT);' +
      'INSERT INTO Variant VALUES(100,8,100,100,20,3)',
  );
  const bytes = db.export();
  db.close();
  return bytes;
}

describe('N1: Node sql.js path does not require fetch', () => {
  it('parses a .sut fixture via readSutBrushSettings while global fetch throws', async () => {
    const bytes = await sutFixtureBytes();
    const fetchStub = installThrowingFetch();
    const { readSutBrushSettings } = await import('../../src/io/sut');
    const { settings, name } = await readSutBrushSettings(bytes);
    expect(name).toBe('fetch-guard');
    expect(settings.size).toBe(8);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('round-trips a .clip export/import via importCLIP while global fetch throws', async () => {
    const fetchStub = installThrowingFetch();
    const { createDocument } = await import('../../src/core/document');
    const { exportCLIP, importCLIP } = await import('../../src/io/clip');
    const doc = createDocument(4, 4, 'fetch-guard-doc', 72);
    const exported = await exportCLIP(doc);
    const { doc: imported, warnings } = await importCLIP(exported);
    expect(warnings).toEqual([]);
    expect(imported.width).toBe(4);
    expect(imported.height).toBe(4);
    expect(fetchStub).not.toHaveBeenCalled();
  });
});
