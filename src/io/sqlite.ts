import initSqlJs from 'sql.js';
import type { SqlJsStatic } from 'sql.js';

const WASM_URL = '/sql-wasm.wasm';
let sqlPromise: Promise<SqlJsStatic> | undefined;
let reloadWasm = false;

// Keep browser dependencies structural so the headless store also type-checks.
const runtime = globalThis as typeof globalThis & {
  process?: { versions?: { node?: string }; cwd(): string };
  fetch(url: string, options?: { cache: 'reload' }): Promise<{
    ok: boolean;
    status: number;
    arrayBuffer(): Promise<ArrayBuffer>;
  }>;
  WebAssembly: { validate(bytes: ArrayBuffer): boolean };
};

async function fetchWasm(): Promise<ArrayBuffer> {
  const response = await runtime.fetch(WASM_URL, reloadWasm ? { cache: 'reload' } : undefined);
  if (!response.ok) {
    throw new Error(`SQLite WASM request failed (HTTP ${response.status})`);
  }
  const bytes = await response.arrayBuffer();
  if (!runtime.WebAssembly.validate(bytes)) {
    throw new Error('Invalid SQLite WASM binary');
  }
  return bytes;
}

export function getSQL(): Promise<SqlJsStatic> {
  if (!sqlPromise) {
    const { process } = runtime;
    // Vitest's jsdom also exposes window. Use Node's local WASM in that runtime.
    sqlPromise = process?.versions?.node
      ? initSqlJs({ locateFile: () => `${process.cwd()}/node_modules/sql.js/dist/sql-wasm.wasm` })
      : fetchWasm()
          .catch((error) => {
            // A bad HTTP 200 may have been cached. Retry only on the next call.
            reloadWasm = true;
            sqlPromise = undefined;
            throw error;
          })
          // sql.js retains its first initialization promise, even after rejection.
          .then((wasmBinary) => initSqlJs({ wasmBinary }));
  }
  return sqlPromise;
}
