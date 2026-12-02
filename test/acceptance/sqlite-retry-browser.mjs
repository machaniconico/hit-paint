#!/usr/bin/env node
/**
 * R3 acceptance (transport-fault recovery for .sut / .clip import, sql.js wasm fetch).
 *
 * Production Chromium harness. Serves a built `dist/` over plain HTTP, injects
 * transport faults ONLY by intercepting `**\/sql-wasm.wasm` requests (Playwright
 * `page.route`), and drives the operator-provided `window.sqliteRetryProbe`
 * (added via a temporary Vite entry, not by this file). No app code is mocked.
 *
 * Usage:
 *   node test/acceptance/sqlite-retry-browser.mjs --dist <dist-dir> \
 *     [--playwright <path-to-playwright/index.mjs>] [--port <port>] [--expect-baseline]
 *
 * Args fall back to env: SQLITE_RETRY_DIST, SQLITE_RETRY_PLAYWRIGHT,
 * SQLITE_RETRY_PORT, SQLITE_RETRY_EXPECT_BASELINE. --playwright defaults to
 * the bare specifier "playwright" (resolved by this file's own node_modules)
 * when neither is given.
 *
 * Default mode: exit 0 only if all eight scenarios (six RED + two GUARD) pass
 * -- i.e. the fix is in place. --expect-baseline mode instead asserts the
 * pre-fix baseline: all six RED scenarios must FAIL and both GUARD scenarios
 * must PASS; exit 0 only then. Either way, exit 1 on any mismatch, after
 * printing the full RED/GUARD table.
 *
 * Probe interface (appended temporarily by the operator via a Vite entry,
 * not by this file): window.sqliteRetryProbe = {
 *   sut: (bytes: number[]) => Promise<void>,
 *   clipWrite: () => Promise<number[]>,
 *   clipRead: (bytes: number[]) => Promise<{ width: number; height: number }>,
 *   prepare: () => Promise<void>,               // loads sut/clip JS chunks only, no WASM
 *   snapshot: () => { brush, brushPresets: number, documentIdentity, emissions, width, height },
 * }
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

function parseArgs() {
  const args = process.argv.slice(2);
  const out = {
    dist: process.env.SQLITE_RETRY_DIST,
    playwright: process.env.SQLITE_RETRY_PLAYWRIGHT ?? 'playwright',
    port: process.env.SQLITE_RETRY_PORT ? Number(process.env.SQLITE_RETRY_PORT) : 0,
    expectBaseline: process.env.SQLITE_RETRY_EXPECT_BASELINE === '1',
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dist') out.dist = args[++i];
    else if (args[i] === '--playwright') out.playwright = args[++i];
    else if (args[i] === '--port') out.port = Number(args[++i]);
    else if (args[i] === '--expect-baseline') out.expectBaseline = true;
  }
  if (!out.dist) {
    throw new Error('Missing --dist <dist-dir> (or SQLITE_RETRY_DIST)');
  }
  out.dist = path.resolve(out.dist);
  return out;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function serveDist(distDir, port) {
  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        let rel = decodeURIComponent(url.pathname);
        if (rel.endsWith('/')) rel += 'index.html';
        const filePath = path.join(distDir, rel);
        if (!filePath.startsWith(distDir)) {
          res.writeHead(403).end();
          return;
        }
        const body = await readFile(filePath);
        const ext = path.extname(filePath);
        res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' });
        res.end(body);
      } catch {
        res.writeHead(404).end();
      }
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

/** Build the .sut fixture bytes (sqlite DB + trailing PNG) using this worktree's own sql.js. */
async function makeSutFixtureBytes() {
  const require = createRequire(import.meta.url);
  const sqlWasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
  const initSqlJs = (await import('sql.js')).default;
  const SQL = await initSqlJs({ locateFile: () => sqlWasmPath });
  const db = new SQL.Database();
  db.run(
    'CREATE TABLE Manager(ToolType INTEGER, Version INTEGER); INSERT INTO Manager VALUES(0,145);' +
      "CREATE TABLE Node(NodeName TEXT); INSERT INTO Node VALUES('mip-ingress');" +
      'CREATE TABLE Variant(Opacity INT, BrushSize REAL, BrushFlow INT, BrushHardness INT, BrushInterval REAL, AntiAlias INT);' +
      'INSERT INTO Variant VALUES(100,8,100,100,20,3)',
  );
  const base = db.export();
  db.close();
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=',
    'base64',
  );
  const bytes = new Uint8Array(base.length + png.length);
  bytes.set(base);
  bytes.set(png, base.length);
  return Array.from(bytes);
}

async function readRealWasmBytes(distDir) {
  const buf = await readFile(path.join(distDir, 'sql-wasm.wasm'));
  return new Uint8Array(buf);
}

/** Open a fresh, unfaulted context+page, wait for the probe, and return {context, page}. */
async function openCleanPage(browser, baseURL) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const requests = { count: 0 };
  page.on('request', (req) => {
    if (req.url().endsWith('/sql-wasm.wasm')) requests.count += 1;
  });
  await page.goto(baseURL, { waitUntil: 'load' });
  await page.waitForFunction(() => Boolean(globalThis.sqliteRetryProbe), { timeout: 15_000 });
  return { context, page, requests };
}

// Route the sql-wasm.wasm request through `handler`; call the returned fn to remove the route.
async function faultWasm(page, handler) {
  await page.route('**/sql-wasm.wasm', handler);
  return () => page.unroute('**/sql-wasm.wasm');
}

const results = { red: [], guard: [] };

function record(bucket, name, passed, detail) {
  bucket.push({ name, passed, detail });
  const tag = passed ? 'PASS' : 'FAIL';
  console.log(`[${bucket === results.red ? 'RED' : 'GUARD'}] ${tag} ${name}${detail ? ` -- ${detail}` : ''}`);
}

async function runRed(name, fn) {
  try {
    await fn();
    record(results.red, name, true);
  } catch (error) {
    record(results.red, name, false, error instanceof Error ? error.message : String(error));
  }
}

async function runGuard(name, fn) {
  try {
    await fn();
    record(results.guard, name, true);
  } catch (error) {
    record(results.guard, name, false, error instanceof Error ? error.message : String(error));
  }
}

async function main() {
  const { dist, playwright, port, expectBaseline } = parseArgs();
  let server;
  let browser;
  try {
    server = await serveDist(dist, port || 0);
    const actualPort = server.address().port;
    const baseURL = `http://127.0.0.1:${actualPort}/`;
    const { chromium } = await import(playwright);
    browser = await chromium.launch();

    const sutBytes = await makeSutFixtureBytes();
    const realWasm = await readRealWasmBytes(dist);

    // Clean fixture pass: produce valid CLIP bytes + its document dims for
    // later read/dimension checks.
    const fixtureCtx = await openCleanPage(browser, baseURL);
    const clipBytes = await fixtureCtx.page.evaluate(() => globalThis.sqliteRetryProbe.clipWrite());
    const fixtureDims = await fixtureCtx.page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
    await fixtureCtx.context.close();

    // --- A1: HTTP 503 ----------------------------------------------------
    await runRed('A1 http-503', async () => {
      const { context, page, requests } = await openCleanPage(browser, baseURL);
      try {
        assert.equal(requests.count, 0, 'wasm requested before first operation');
        const unroute = await faultWasm(page, (route) =>
          route.fulfill({ status: 503, body: 'service unavailable' }),
        );
        const before = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
        const rejected = await page.evaluate(async (bytes) => {
          try {
            await globalThis.sqliteRetryProbe.sut(bytes);
            return false;
          } catch {
            return true;
          }
        }, sutBytes);
        assert.ok(rejected, 'importSutBrush did not reject under 503');
        const afterFail = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
        assert.deepEqual(afterFail, before, 'store/document mutated on failed import');
        assert.equal(requests.count, 1, 'expected exactly one wasm request on failure (no auto-retry)');

        await unroute();
        await page.evaluate(async (bytes) => {
          await globalThis.sqliteRetryProbe.sut(bytes);
        }, sutBytes);
        const afterRecover = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
        assert.equal(afterRecover.brushPresets, before.brushPresets + 1, 'preset count did not increment on recovery');
        assert.equal(requests.count, 2, 'expected exactly one additional wasm request on successful recovery');
      } finally {
        await context.close();
      }
    });

    // --- A2: connection refused -------------------------------------------
    await runRed('A2 connection-refused', async () => {
      const { context, page, requests } = await openCleanPage(browser, baseURL);
      try {
        const unroute = await faultWasm(page, (route) => route.abort('connectionrefused'));
        const before = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
        const rejected = await page.evaluate(async (bytes) => {
          try {
            await globalThis.sqliteRetryProbe.sut(bytes);
            return false;
          } catch {
            return true;
          }
        }, sutBytes);
        assert.ok(rejected, 'importSutBrush did not reject under connection refused');
        assert.deepEqual(await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot()), before);
        assert.equal(requests.count, 1);

        await unroute();
        await page.evaluate(async (bytes) => {
          await globalThis.sqliteRetryProbe.sut(bytes);
        }, sutBytes);
        const afterRecover = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
        assert.equal(afterRecover.brushPresets, before.brushPresets + 1, 'preset count did not increment on recovery');
        assert.equal(requests.count, 2, 'expected exactly one additional wasm request on successful recovery');
      } finally {
        await context.close();
      }
    });

    // --- A3a: malformed 200 (text/html body) -------------------------------
    await runRed('A3a malformed-200-html', async () => {
      const { context, page, requests } = await openCleanPage(browser, baseURL);
      try {
        const unroute = await faultWasm(page, (route) =>
          route.fulfill({ status: 200, contentType: 'text/html', body: '<html>not wasm</html>' }),
        );
        const before = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
        const rejected = await page.evaluate(async (bytes) => {
          try {
            await globalThis.sqliteRetryProbe.sut(bytes);
            return false;
          } catch {
            return true;
          }
        }, sutBytes);
        assert.ok(rejected, 'importSutBrush did not reject on text/html body');
        assert.deepEqual(await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot()), before);
        assert.equal(requests.count, 1);

        await unroute();
        await page.evaluate(async (bytes) => {
          await globalThis.sqliteRetryProbe.sut(bytes);
        }, sutBytes);
        const afterRecover = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
        assert.equal(afterRecover.brushPresets, before.brushPresets + 1, 'preset count did not increment on recovery');
        assert.equal(requests.count, 2);
      } finally {
        await context.close();
      }
    });

    // --- A3b: malformed 200 (truncated real wasm) --------------------------
    await runRed('A3b malformed-200-truncated-wasm', async () => {
      const { context, page, requests } = await openCleanPage(browser, baseURL);
      try {
        const truncated = Array.from(realWasm.slice(0, 1024));
        const unroute = await faultWasm(page, (route) =>
          route.fulfill({ status: 200, contentType: 'application/wasm', body: Buffer.from(truncated) }),
        );
        const before = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
        const rejected = await page.evaluate(async (bytes) => {
          try {
            await globalThis.sqliteRetryProbe.sut(bytes);
            return false;
          } catch {
            return true;
          }
        }, sutBytes);
        assert.ok(rejected, 'importSutBrush did not reject on truncated wasm body');
        assert.deepEqual(await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot()), before);
        assert.equal(requests.count, 1);

        await unroute();
        await page.evaluate(async (bytes) => {
          await globalThis.sqliteRetryProbe.sut(bytes);
        }, sutBytes);
        const afterRecover = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
        assert.equal(afterRecover.brushPresets, before.brushPresets + 1, 'preset count did not increment on recovery');
        assert.equal(requests.count, 2);
      } finally {
        await context.close();
      }
    });

    // --- A4: mixed .sut/.clip under and around a single fault window ------
    await runRed('A4 mixed-sut-clip-concurrent-reject', async () => {
      const { context, page, requests } = await openCleanPage(browser, baseURL);
      try {
        // Load both the .sut and .clip JS chunks (no WASM) first, so the
        // concurrent exercise below contends on exactly one resource (the
        // faulted wasm fetch) and the one-request witness stays stable.
        await page.evaluate(() => globalThis.sqliteRetryProbe.prepare());
        const unroute = await faultWasm(page, (route) => route.abort('connectionrefused'));
        const before = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
        const [sutOk, clipOk] = await page.evaluate(async (args) => {
          const settle = (p) => p.then(() => true).catch(() => false);
          return Promise.all([
            settle(globalThis.sqliteRetryProbe.sut(args.bytes)),
            settle(globalThis.sqliteRetryProbe.clipRead(args.clipBytes)),
          ]);
        }, { bytes: sutBytes, clipBytes });
        assert.equal(sutOk, false, 'concurrent .sut import unexpectedly succeeded under fault');
        assert.equal(clipOk, false, 'concurrent .clip read unexpectedly succeeded under fault');
        assert.deepEqual(await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot()), before);
        assert.equal(requests.count, 1, 'concurrent faulted imports should share a single wasm request');

        await unroute();
        await page.evaluate(async (args) => {
          await globalThis.sqliteRetryProbe.sut(args.bytes);
          await globalThis.sqliteRetryProbe.clipRead(args.clipBytes);
        }, { bytes: sutBytes, clipBytes });
        const afterRecover = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
        assert.equal(afterRecover.brushPresets, before.brushPresets + 1, 'preset count did not increment on recovery');
        assert.equal(requests.count, 2, 'expected exactly one additional wasm request once the fault clears');
      } finally {
        await context.close();
      }
    });

    await runRed('A4 mixed-clip-alone-fails-then-sut-recovers', async () => {
      const { context, page, requests } = await openCleanPage(browser, baseURL);
      try {
        const unroute = await faultWasm(page, (route) => route.abort('connectionrefused'));
        const before = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
        const clipRejected = await page.evaluate(async () => {
          try {
            await globalThis.sqliteRetryProbe.clipWrite();
            return false;
          } catch {
            return true;
          }
        });
        assert.ok(clipRejected, '.clip export did not reject under fault');
        assert.equal(requests.count, 1);

        await unroute();
        await page.evaluate(async (bytes) => {
          await globalThis.sqliteRetryProbe.sut(bytes);
        }, sutBytes);
        const afterRecover = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());
        assert.equal(
          afterRecover.brushPresets,
          before.brushPresets + 1,
          'a prior unrelated .clip failure must not poison .sut recovery\'s preset increment',
        );
        assert.equal(requests.count, 2, 'a prior unrelated .clip failure must not poison .sut recovery');
      } finally {
        await context.close();
      }
    });

    // --- A5: warm guard (clean page, success first, fault only after) -----
    await runGuard('A5 warm-after-success-ignores-later-faults', async () => {
      const { context, page, requests } = await openCleanPage(browser, baseURL);
      try {
        await page.evaluate(async (bytes) => {
          await globalThis.sqliteRetryProbe.sut(bytes);
        }, sutBytes);
        assert.equal(requests.count, 1, 'expected exactly one wasm request to warm the engine');
        const warmSnapshot = await page.evaluate(() => globalThis.sqliteRetryProbe.snapshot());

        await faultWasm(page, (route) => route.abort('connectionrefused'));

        const dims = await page.evaluate(async (bytes) => {
          await globalThis.sqliteRetryProbe.sut(bytes);
          return globalThis.sqliteRetryProbe.clipRead(await globalThis.sqliteRetryProbe.clipWrite());
        }, sutBytes);
        assert.equal(dims.width, warmSnapshot.width, 'CLIP round-trip width must match the live document');
        assert.equal(dims.height, warmSnapshot.height, 'CLIP round-trip height must match the live document');
        assert.equal(requests.count, 1, 'warm engine must not issue further wasm requests even while faulted');
      } finally {
        await context.close();
      }
    });

    await runGuard('A5 warm-clip-read-of-fixture-bytes', async () => {
      const { context, page, requests } = await openCleanPage(browser, baseURL);
      try {
        await page.evaluate(async (bytes) => {
          await globalThis.sqliteRetryProbe.sut(bytes);
        }, sutBytes);
        const dims = await page.evaluate((bytes) => globalThis.sqliteRetryProbe.clipRead(bytes), clipBytes);
        assert.equal(dims.width, fixtureDims.width, 'CLIP fixture width must match the document it was written from');
        assert.equal(dims.height, fixtureDims.height, 'CLIP fixture height must match the document it was written from');
        assert.equal(requests.count, 1);
      } finally {
        await context.close();
      }
    });

    console.log('\n--- RED ---');
    for (const r of results.red) console.log(`${r.passed ? 'PASS' : 'FAIL'} ${r.name}`);
    console.log('\n--- GUARD ---');
    for (const r of results.guard) console.log(`${r.passed ? 'PASS' : 'FAIL'} ${r.name}`);

    const guardBroken = results.guard.filter((r) => !r.passed);
    if (expectBaseline) {
      const redStillGreen = results.red.filter((r) => r.passed);
      const ok = guardBroken.length === 0 && redStillGreen.length === 0;
      console.log(
        ok
          ? '\n--expect-baseline: all six RED scenarios fail and both GUARD scenarios pass, as expected pre-fix.'
          : `\n--expect-baseline: mismatch -- ${redStillGreen.length} RED scenario(s) already pass and/or ${guardBroken.length} GUARD scenario(s) failed.`,
      );
      process.exitCode = ok ? 0 : 1;
    } else {
      const redBroken = results.red.filter((r) => !r.passed);
      const ok = redBroken.length === 0 && guardBroken.length === 0;
      console.log(
        ok
          ? '\nAll eight scenarios pass.'
          : `\n${redBroken.length} RED scenario(s) and ${guardBroken.length} GUARD scenario(s) failed.`,
      );
      process.exitCode = ok ? 0 : 1;
    }
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
