// @vitest-environment node
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import { parseBench4kArgs, runBench4k, type TimingStats } from '../../scripts/bench-4k';

const execFileAsync = promisify(execFile);
const nodeRequire = createRequire(import.meta.url);

function expectStats(value: TimingStats) {
  for (const key of ['p50', 'p95', 'max'] as const) {
    expect(Number.isFinite(value[key]), key).toBe(true);
    expect(value[key], key).toBeGreaterThanOrEqual(0);
  }
  expect(value.p50).toBeLessThanOrEqual(value.p95);
  expect(value.p95).toBeLessThanOrEqual(value.max);
}

describe('bench-4k', () => {
  it('parses defaults and valid overrides', () => {
    expect(parseBench4kArgs([])).toEqual({
      width: 4096,
      height: 3072,
      layers: 20,
      iterations: 5,
      warmup: 1,
      samplesPerStroke: 12,
      json: false,
    });

    expect(parseBench4kArgs([
      '--width', '512',
      '--height', '384',
      '--layers', '4',
      '--iterations', '2',
      '--warmup', '0',
      '--json',
    ])).toEqual({
      width: 512,
      height: 384,
      layers: 4,
      iterations: 2,
      warmup: 0,
      samplesPerStroke: 12,
      json: true,
    });
  });

  it('rejects invalid numeric flags', () => {
    for (const args of [
      ['--width', '0'],
      ['--height', '-1'],
      ['--layers', '2.5'],
      ['--iterations', 'NaN'],
      ['--iterations', 'Infinity'],
      ['--warmup', '-1'],
      ['--warmup', '1e-999'],
      ['--width', '1.00000000000000001'],
      ['--width', '9007199254740992'],
      ['--width', 'abc'],
      ['--width'],
      ['--unknown', '1'],
      ['positional'],
    ]) {
      expect(() => parseBench4kArgs(args), args.join(' ')).toThrow(Error);
    }
  });

  it('produces finite timings and Zero-Readback presenter metrics', () => {
    const report = runBench4k({ width: 512, height: 512, layers: 4, iterations: 2, warmup: 1 });
    expect(report.width).toBe(512);
    expect(report.height).toBe(512);
    expect(report.layers).toBe(4);
    expect(report.iterations).toBe(2);
    expect(report.warmup).toBe(1);
    expect(report.targetsMs).toEqual({ beginStroke: 0.5, extendStrokePerSample: 8, endStrokeSparse: 12 });

    for (const value of [
      report.sparse.beginStroke,
      report.sparse.extendStrokePerSample,
      report.sparse.endStroke,
      report.sparse.undo,
      report.sparse.redo,
      report.prewarmedSparse.endStroke,
      report.prewarmedSparse.undo,
      report.prewarmedSparse.redo,
      report.dense.beginStroke,
      report.dense.extendStrokePerSample,
      report.dense.endStroke,
    ]) {
      expectStats(value);
    }

    expect(report.sparse.dirtyRectAreaRatio).toBeGreaterThan(0);
    expect(report.sparse.dirtyRectAreaRatio).toBeLessThan(1);

    expect(report.presenter.readPixelsCalls).toBe(0);
    expect(report.presenter.initialTexImage2D).toBeGreaterThan(0);
    expect(report.presenter.commitTexImage2D).toBe(0);
    expect(report.presenter.commitTexSubImage2D).toBeGreaterThan(0);
    expect(Number.isFinite(report.presenter.commitSetDocumentMs)).toBe(true);
    expect(report.presenter.commitSetDocumentMs).toBeGreaterThanOrEqual(0);

    for (const value of [report.memoryMiB.rss, report.memoryMiB.heapUsed, report.memoryMiB.arrayBuffers]) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
  }, 30_000);

  it('runs as a CLI and emits a JSON report', async () => {
    const script = fileURLToPath(new URL('../../scripts/bench-4k.ts', import.meta.url));
    const { stdout } = await execFileAsync(process.execPath, [
      nodeRequire.resolve('vite-node/vite-node.mjs'),
      '--script',
      script,
      '--width', '128',
      '--height', '128',
      '--layers', '3',
      '--iterations', '1',
      '--warmup', '0',
      '--json',
    ], { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 });

    const report = JSON.parse(stdout);
    expect(report.width).toBe(128);
    expect(report.height).toBe(128);
    expect(report.layers).toBe(3);
    expect(report.presenter.readPixelsCalls).toBe(0);
    for (const operation of ['endStroke', 'undo', 'redo'] as const) {
      expectStats(report.prewarmedSparse[operation]);
    }
  }, 60_000);
});
