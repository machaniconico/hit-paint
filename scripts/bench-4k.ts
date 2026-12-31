import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { activeLayer } from '../src/core/document';
import { createScratchPrimer } from '../src/platform/browser/stroke-destination';
import { createZeroReadbackPresenter } from '../src/platform/browser/viewport-presenter';
import { getDirtyRectHint } from '../src/state/dirty-rect-hint';
import { registerStrokeDestination } from '../src/state/snapshot-timer';
import { useStore } from '../src/state/store';
import type { PointerSample } from '../src/types';

export interface Bench4kOptions {
  width: number;
  height: number;
  layers: number;
  iterations: number;
  warmup: number;
  samplesPerStroke: number;
  json: boolean;
}

export interface TimingStats {
  p50: number;
  p95: number;
  max: number;
}

export interface SparseWorkload {
  beginStroke: TimingStats;
  extendStrokePerSample: TimingStats;
  endStroke: TimingStats;
  undo: TimingStats;
  redo: TimingStats;
  dirtyRectAreaRatio: number;
}

export interface DenseWorkload {
  beginStroke: TimingStats;
  extendStrokePerSample: TimingStats;
  endStroke: TimingStats;
}

export interface PresenterMetrics {
  initialTexImage2D: number;
  commitTexImage2D: number;
  commitTexSubImage2D: number;
  readPixelsCalls: number;
  commitSetDocumentMs: number;
}

export interface MemoryMetrics {
  rss: number;
  heapUsed: number;
  arrayBuffers: number;
}

export interface Bench4kReport {
  width: number;
  height: number;
  layers: number;
  iterations: number;
  warmup: number;
  samplesPerStroke: number;
  sparse: SparseWorkload;
  prewarmedSparse: { endStroke: TimingStats; undo: TimingStats; redo: TimingStats };
  dense: DenseWorkload;
  presenter: PresenterMetrics;
  memoryMiB: MemoryMetrics;
  targetsMs: {
    beginStroke: number;
    extendStrokePerSample: number;
    endStrokeSparse: number;
  };
}

const DEFAULTS: Bench4kOptions = {
  width: 4096,
  height: 3072,
  layers: 20,
  iterations: 5,
  warmup: 1,
  samplesPerStroke: 12,
  json: false,
};

const NUMERIC_FLAGS = {
  '--width': 'width',
  '--height': 'height',
  '--layers': 'layers',
  '--iterations': 'iterations',
  '--warmup': 'warmup',
} as const;

type NumericFlag = keyof typeof NUMERIC_FLAGS;
type NumericKey = typeof NUMERIC_FLAGS[NumericFlag];

export function parseBench4kArgs(argv: readonly string[]): Bench4kOptions & { json: boolean } {
  const options: Bench4kOptions = { ...DEFAULTS };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('--')) {
      throw new Error(`Unexpected argument: ${raw}`);
    }

    const equals = raw.indexOf('=');
    const flag = equals >= 0 ? raw.slice(0, equals) : raw;
    const inlineValue = equals >= 0 ? raw.slice(equals + 1) : undefined;

    if (flag === '--json') {
      if (inlineValue !== undefined) throw new Error('--json does not take a value');
      options.json = true;
      continue;
    }

    if (!(flag in NUMERIC_FLAGS)) {
      throw new Error(`Unknown option: ${flag}`);
    }

    let value = inlineValue;
    if (value === undefined) {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      value = argv[i];
    }

    if (!/^\d+$/.test(value)) {
      throw new Error(`Invalid value for ${flag}: ${value}`);
    }
    const parsed = Number(value);
    const allowZero = flag === '--warmup';
    if (!Number.isSafeInteger(parsed) || (!allowZero && parsed === 0)) {
      throw new Error(`Invalid value for ${flag}: ${value}`);
    }

    options[NUMERIC_FLAGS[flag as NumericFlag] as NumericKey] = parsed;
  }

  return options;
}

function validateOptions(options: Bench4kOptions): void {
  const positive = ['width', 'height', 'layers', 'iterations', 'samplesPerStroke'] as const;
  for (const key of positive) {
    const value = options[key];
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`Invalid ${key}: ${value}`);
    }
  }
  if (!Number.isInteger(options.warmup) || options.warmup < 0) {
    throw new Error(`Invalid warmup: ${options.warmup}`);
  }
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index];
}

function stats(values: readonly number[]): TimingStats {
  if (values.length === 0) return { p50: 0, p95: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted[sorted.length - 1],
  };
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function sparseSamples(width: number, height: number, count: number): PointerSample[] {
  const span = Math.min(120, Math.max(1, width - 8));
  const startX = Math.max(2, Math.round((width - span) / 2));
  const startY = Math.max(2, Math.min(height - 3, height / 2));
  const samples: PointerSample[] = [];
  for (let i = 0; i < count; i += 1) {
    const f = count <= 1 ? 0 : i / (count - 1);
    samples.push({
      x: startX + span * f,
      y: startY,
      pressure: 1,
      t: i * 10,
    });
  }
  return samples;
}

function denseSamples(width: number, height: number, count: number): PointerSample[] {
  const samples: PointerSample[] = [];
  for (let i = 0; i < count; i += 1) {
    const f = count <= 1 ? 0 : i / (count - 1);
    samples.push({
      x: width * (0.1 + 0.8 * f),
      y: height * (0.2 + 0.6 * f),
      pressure: 1,
      t: i * 10,
    });
  }
  return samples;
}

interface MockGlCounter {
  texImage2D: number;
  texSubImage2D: number;
  readPixels: number;
}

function createMockGl(): { gl: WebGL2RenderingContext; counters: MockGlCounter } {
  const counters: MockGlCounter = { texImage2D: 0, texSubImage2D: 0, readPixels: 0 };
  const methods: Record<string, unknown> = {
    readPixels: () => { counters.readPixels += 1; },
    texImage2D: () => { counters.texImage2D += 1; },
    texSubImage2D: () => { counters.texSubImage2D += 1; },
    getParameter: (name: string) => name === 'MAX_TEXTURE_SIZE' ? 16384 : [16384, 16384],
    getError: () => 'NO_ERROR',
    isContextLost: () => false,
  };
  const gl = new Proxy(methods, {
    get: (target, name) => {
      if (typeof name !== 'string') return undefined;
      if (name in target) return target[name];
      if (/^[A-Z_0-9]+$/.test(name)) return name;
      return () => ({});
    },
  }) as unknown as WebGL2RenderingContext;
  return { gl, counters };
}

function createMockCanvas(gl: WebGL2RenderingContext): HTMLCanvasElement {
  return {
    width: 0,
    height: 0,
    style: {},
    getContext: (type: string) => type === 'webgl2' ? gl : null,
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;
}

interface StrokeRecord {
  begin: number;
  extend: number[];
  end: number;
  undo?: number;
  redo?: number;
  ratio?: number;
}

export function runBench4k(options: Partial<Bench4kOptions> = {}): Bench4kReport {
  const opts: Bench4kOptions = { ...DEFAULTS, ...options };
  validateOptions(opts);
  const { width, height, layers, iterations, warmup, samplesPerStroke } = opts;

  const store = useStore.getState();
  store.newDocument(width, height, 'bench-4k');
  store.setTool('brush');
  store.setBrush({
    size: 24,
    hardness: 1,
    opacity: 1,
    flow: 1,
    pressureSize: false,
    pressureOpacity: false,
  });

  while (useStore.getState().doc.layers.length < layers) useStore.getState().addLayer();
  while (useStore.getState().doc.layers.length > layers) {
    const current = useStore.getState().doc.layers;
    useStore.getState().removeLayer(current[current.length - 1].id);
  }

  let strokeColor = 0;
  const setNextColor = () => {
    strokeColor += 1;
    useStore.getState().setPrimary({
      r: 255,
      g: 20 + ((strokeColor * 37) % 200),
      b: 40 + ((strokeColor * 53) % 180),
      a: 255,
    });
  };

  const sparsePoints = sparseSamples(width, height, samplesPerStroke);
  const densePoints = denseSamples(width, height, samplesPerStroke);
  const denseSize = Math.max(1, Math.min(256, Math.floor(Math.min(width, height) / 2)));

  const runSparse = (): StrokeRecord => {
    setNextColor();
    const actions = useStore.getState();
    let t0 = nowMs();
    actions.beginStroke(sparsePoints[0]);
    const begin = nowMs() - t0;

    const extend: number[] = [];
    for (let i = 1; i < sparsePoints.length; i += 1) {
      t0 = nowMs();
      actions.extendStroke(sparsePoints[i]);
      extend.push(nowMs() - t0);
    }

    t0 = nowMs();
    actions.endStroke();
    const end = nowMs() - t0;

    const afterEnd = useStore.getState();
    const rect = getDirtyRectHint(afterEnd.rev, afterEnd.doc);
    const ratio = rect ? (rect.width * rect.height) / (width * height) : 0;

    t0 = nowMs();
    afterEnd.undo();
    const undo = nowMs() - t0;

    t0 = nowMs();
    useStore.getState().redo();
    const redo = nowMs() - t0;

    return { begin, extend, end, undo, redo, ratio };
  };

  const runDense = (): StrokeRecord => {
    setNextColor();
    const actions = useStore.getState();
    let t0 = nowMs();
    actions.beginStroke(densePoints[0]);
    const begin = nowMs() - t0;

    const extend: number[] = [];
    for (let i = 1; i < densePoints.length; i += 1) {
      t0 = nowMs();
      actions.extendStroke(densePoints[i]);
      extend.push(nowMs() - t0);
    }

    t0 = nowMs();
    actions.endStroke();
    const end = nowMs() - t0;

    useStore.getState().undo();
    return { begin, extend, end };
  };

  const sparseSamplesTimings: StrokeRecord[] = [];
  for (let i = 0; i < warmup; i += 1) runSparse();
  for (let i = 0; i < iterations; i += 1) sparseSamplesTimings.push(runSparse());

  const denseTimings: StrokeRecord[] = [];
  useStore.getState().setBrush({ size: denseSize });
  for (let i = 0; i < warmup; i += 1) runDense();
  for (let i = 0; i < iterations; i += 1) denseTimings.push(runDense());

  useStore.getState().setBrush({ size: 24 });

  const sparse: SparseWorkload = {
    beginStroke: stats(sparseSamplesTimings.map((entry) => entry.begin)),
    extendStrokePerSample: stats(sparseSamplesTimings.flatMap((entry) => entry.extend)),
    endStroke: stats(sparseSamplesTimings.map((entry) => entry.end)),
    undo: stats(sparseSamplesTimings.map((entry) => entry.undo ?? 0)),
    redo: stats(sparseSamplesTimings.map((entry) => entry.redo ?? 0)),
    dirtyRectAreaRatio: sparseSamplesTimings.reduce((sum, entry) => sum + (entry.ratio ?? 0), 0)
      / sparseSamplesTimings.length,
  };

  const dense: DenseWorkload = {
    beginStroke: stats(denseTimings.map((entry) => entry.begin)),
    extendStrokePerSample: stats(denseTimings.flatMap((entry) => entry.extend)),
    endStroke: stats(denseTimings.map((entry) => entry.end)),
  };

  const { gl, counters } = createMockGl();
  const presenter = createZeroReadbackPresenter(createMockCanvas(gl));
  if (!presenter) throw new Error('createZeroReadbackPresenter returned null');

  const initialDoc = useStore.getState().doc;
  if (!presenter.setDocument(initialDoc, initialDoc.activeLayerId, null)) {
    throw new Error('Presenter initial setDocument failed');
  }
  const initialTexImage2D = counters.texImage2D;
  const initialTexSubImage2D = counters.texSubImage2D;

  setNextColor();
  const presenterActions = useStore.getState();
  presenterActions.beginStroke(sparsePoints[0]);
  for (let i = 1; i < sparsePoints.length; i += 1) presenterActions.extendStroke(sparsePoints[i]);
  presenterActions.endStroke();

  const committed = useStore.getState();
  const commitRect = getDirtyRectHint(committed.rev, committed.doc) ?? null;
  const commitStart = nowMs();
  const committedOk = presenter.setDocument(committed.doc, committed.doc.activeLayerId, commitRect);
  const commitSetDocumentMs = nowMs() - commitStart;
  if (!committedOk) throw new Error('Presenter commit setDocument failed');

  const presenterMetrics: PresenterMetrics = {
    initialTexImage2D,
    commitTexImage2D: counters.texImage2D - initialTexImage2D,
    commitTexSubImage2D: counters.texSubImage2D - initialTexSubImage2D,
    readPixelsCalls: counters.readPixels,
    commitSetDocumentMs,
  };
  presenter.dispose();

  if (presenterMetrics.readPixelsCalls > 0) {
    throw new Error(`Zero-Readback invariant failed: readPixelsCalls=${presenterMetrics.readPixelsCalls}`);
  }

  const usage = process.memoryUsage();
  const toMiB = (bytes: number) => bytes / (1024 * 1024);

  const prewarmedTimings: StrokeRecord[] = [];
  const maxBytes = 128 * 1024 * 1024;
  const poolSize = 2;
  const buffers: ArrayBuffer[] = [];
  const primer = createScratchPrimer({
    minBytes: 1,
    maxBytes,
    poolSize,
    workerFactory: () => ({
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      postMessage(this: Worker, { gen, byteLength }: { gen: number; byteLength: number }) {
        const buffer = buffers.shift();
        if (buffer?.byteLength !== byteLength) throw new Error('Missing page-touched scratch buffer');
        this.onmessage?.(new MessageEvent('message', { data: { gen, buffer } }));
      },
      terminate() {},
    }),
  });
  try {
    registerStrokeDestination(primer.takeIfReady, primer.invalidateCopy);
    for (let i = 0; i < warmup + iterations; i += 1) {
      const source = activeLayer(useStore.getState().doc)!.pixels!;
      const byteLength = source.byteLength;
      if (byteLength <= maxBytes) {
        // Stage the initial pool and one refill per operation outside the timed calls.
        const allocations = (i === 0 ? poolSize : 0) + 3;
        for (let slot = 0; slot < allocations; slot += 1) {
          const buffer = new ArrayBuffer(byteLength);
          const bytes = new Uint8Array(buffer);
          for (let offset = 0; offset < byteLength; offset += 4096) bytes[offset] = 1;
          buffers.push(buffer);
        }
        primer.prime(byteLength);
        while (primer.precopy(source)) { /* Complete the idle copy before timing. */ }
      }
      const record = runSparse();
      if (buffers.length) throw new Error('Prewarmed sparse workload did not consume all expected destinations');
      if (i >= warmup) prewarmedTimings.push(record);
    }
  } finally {
    registerStrokeDestination(undefined, undefined);
    primer.dispose();
  }
  const prewarmedSparse: Bench4kReport['prewarmedSparse'] = {
    endStroke: stats(prewarmedTimings.map((entry) => entry.end)),
    undo: stats(prewarmedTimings.map((entry) => entry.undo ?? 0)),
    redo: stats(prewarmedTimings.map((entry) => entry.redo ?? 0)),
  };

  return {
    width,
    height,
    layers,
    iterations,
    warmup,
    samplesPerStroke,
    sparse,
    prewarmedSparse,
    dense,
    presenter: presenterMetrics,
    memoryMiB: {
      rss: toMiB(usage.rss),
      heapUsed: toMiB(usage.heapUsed),
      arrayBuffers: toMiB(usage.arrayBuffers),
    },
    targetsMs: {
      beginStroke: 0.5,
      extendStrokePerSample: 8,
      endStrokeSparse: 12,
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseBench4kArgs(process.argv.slice(2));
    const report = runBench4k(options);
    if (options.json) {
      console.log(JSON.stringify(report));
    } else {
      console.log(`bench-4k ${report.width}x${report.height}, ${report.layers} layers`);
      console.log(`sparse beginStroke p50/p95/max: ${report.sparse.beginStroke.p50.toFixed(3)} / ${report.sparse.beginStroke.p95.toFixed(3)} / ${report.sparse.beginStroke.max.toFixed(3)} ms`);
      console.log(`sparse extendStrokePerSample p50/p95/max: ${report.sparse.extendStrokePerSample.p50.toFixed(3)} / ${report.sparse.extendStrokePerSample.p95.toFixed(3)} / ${report.sparse.extendStrokePerSample.max.toFixed(3)} ms`);
      console.log(`sparse endStroke p50/p95/max: ${report.sparse.endStroke.p50.toFixed(3)} / ${report.sparse.endStroke.p95.toFixed(3)} / ${report.sparse.endStroke.max.toFixed(3)} ms`);
      for (const [operation, timing] of Object.entries(report.prewarmedSparse)) {
        console.log(`prewarmed sparse ${operation} p50/p95/max: ${timing.p50.toFixed(3)} / ${timing.p95.toFixed(3)} / ${timing.max.toFixed(3)} ms`);
      }
      console.log(`presenter: initialTexImage2D=${report.presenter.initialTexImage2D}, commitTexImage2D=${report.presenter.commitTexImage2D}, commitTexSubImage2D=${report.presenter.commitTexSubImage2D}, readPixelsCalls=${report.presenter.readPixelsCalls}, commitSetDocumentMs=${report.presenter.commitSetDocumentMs.toFixed(3)}`);
      console.log(`memory MiB: rss=${report.memoryMiB.rss.toFixed(1)}, heapUsed=${report.memoryMiB.heapUsed.toFixed(1)}, arrayBuffers=${report.memoryMiB.arrayBuffers.toFixed(1)}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
