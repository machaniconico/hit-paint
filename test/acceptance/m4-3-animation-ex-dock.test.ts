// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import * as React from 'react';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { PaintDocument } from '../../src/types';

const prefetchPath = '../../src/ui/palettes/anim-ex-prefetch';
const schedulerPath = '../../src/domain/anim/frame-prefetch-cache';
const filePath = '../../src/io/files';
const xdtsPath = '../../src/io/xdts';
const checkLabel = 'XDTS検証・読込チェック';
const reportLabel = 'XDTS読込レポート';
const cameraLabel = 'カメラプレビュー';
const maxXdtsBytes = 4_194_304;

interface FileHandle {
  name: string;
  size: number;
  read(maxBytes: number): Promise<ArrayBuffer>;
}
type PickHandle = (accept: string) => Promise<FileHandle | null>;

const fileMocks = vi.hoisted(() => ({
  pickFileHandle: vi.fn<PickHandle>(),
  pickFile: vi.fn<typeof import('../../src/io/files').pickFile>(),
  downloadBlob: vi.fn<typeof import('../../src/io/files').downloadBlob>(),
  downloadBytes: vi.fn<typeof import('../../src/io/files').downloadBytes>(),
  downloadText: vi.fn<typeof import('../../src/io/files').downloadText>(),
}));

vi.mock('../../src/io/files', async original => ({
  ...await original<typeof import('../../src/io/files')>(),
  ...fileMocks,
}));

interface Request {
  frame: number;
  generation: number;
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  isCancelled(): boolean;
}
type StepResult = 'yield' | 'done';
type Step = (budget: { deadlineMs: number; canContinue(): boolean }) => StepResult | Promise<StepResult>;
interface PlaybackJobApi {
  createPlaybackFrameJob(request: Request, doc: PaintDocument): { step: Step } | undefined;
}
interface Scheduler {
  getForDisplay(frame: number): { rgba: Uint8ClampedArray } | undefined;
  getStats(): {
    generation: number;
    residentBytes: number;
    residentFrames: number;
    reservedBytes: number;
    inFlight: number;
    pendingFrames: number[];
  };
}
interface SchedulerApi { FramePrefetchScheduler: { prototype: Scheduler } }

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function last<T>(items: readonly T[]): T | undefined {
  return items[items.length - 1];
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.doUnmock('react');
  vi.doUnmock(prefetchPath);
  vi.doUnmock(xdtsPath);
  vi.resetModules();
});

async function requirePlayback() {
  // Resolve the new integration seam in the test body, leaving the dock's graph fresh.
  const api = await vi.importActual<Partial<PlaybackJobApi>>(prefetchPath);
  if (typeof api.createPlaybackFrameJob !== 'function') {
    throw new Error('Missing export createPlaybackFrameJob in src/ui/palettes/anim-ex-prefetch.ts');
  }
}

function audioClock(waitForResume?: Promise<void>) {
  const contexts: Context[] = [];
  class Context {
    currentTime = 5;
    state = waitForResume ? 'suspended' : 'running';
    destination = {};
    close = vi.fn(async () => { this.state = 'closed'; });
    resume = vi.fn(async () => { await waitForResume; this.state = 'running'; });
    source = { start: vi.fn(), stop: vi.fn(), connect: vi.fn(), disconnect: vi.fn() };
    createBuffer = vi.fn((_channels: number, length: number) => {
      const channel = new Float32Array(length);
      return { getChannelData: () => channel };
    });
    createBufferSource = vi.fn(() => this.source);
    constructor() { contexts.push(this); }
  }
  vi.stubGlobal('AudioContext', Context);
  return contexts;
}

function instrumentStage(stage: HTMLElement, currentIndex: () => number) {
  interface Upload { rgba: number[]; full: boolean }
  const uploads = new WeakMap<object, Upload>();
  const shown = new WeakSet<Upload>();
  const output: { index: number; rgba: number[]; full: boolean }[] = [];
  const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, kind: string) {
    if (kind !== '2d') return null;
    let context = contexts.get(this);
    if (context) return context;
    const noop = () => {};
    context = {
      canvas: this, clearRect: noop, fillRect: noop, strokeRect: noop,
      save: noop, restore: noop, translate: noop, scale: noop, rotate: noop,
      resetTransform: noop, beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop,
      arc: noop, stroke: noop, fill: noop, setLineDash: noop,
      createImageData: (w: number, h: number) => new ImageData(w, h),
      setTransform: noop,
      putImageData: (image: ImageData, x: number, y: number, ...dirty: number[]) => {
        if (image.width !== 2 || image.height !== 1) return;
        const full = !dirty.length || dirty.join(',') === '0,0,2,1';
        if (x === 0 && y === 0) uploads.set(this, { rgba: Array.from(image.data), full });
      },
      drawImage: (source: CanvasImageSource) => {
        if (!stage.contains(this)) return;
        const upload = uploads.get(source);
        if (!upload || shown.has(upload)) return;
        shown.add(upload);
        output.push({ index: currentIndex(), ...upload });
      },
    } as unknown as CanvasRenderingContext2D;
    contexts.set(this, context);
    return context;
  });
  return output;
}

async function mountDock(options: { frames: number; gpu?: boolean; canvas?: boolean }) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('AudioContext', undefined);
  vi.stubGlobal('OffscreenCanvas', undefined);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  localStorage.clear();
  let now = 0;
  let sequence = 0;
  const raf = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    raf.set(++sequence, callback);
    return sequence;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { raf.delete(id); });

  // Reinstall the file services in the fresh module graph created by resetModules.
  const files = await vi.importActual<typeof import('../../src/io/files')>(filePath);
  files.registerFilePicker(fileMocks);
  files.registerFileServices(fileMocks);
  const [{ useStore }, { createDocument, createRasterLayer, createGroupLayer }, { ExStudioDock }] = await Promise.all([
    import('../../src/state/store'), import('../../src/core/document'),
    import('../../src/ui/palettes/ExStudioDock'),
  ]);
  const state = useStore.getState;
  const index = () => state().timeline.currentIndex;
  const page = (red = 20, name = 'Animation', id?: string) => {
    const doc = createDocument(2, 1, name);
    const layer = createRasterLayer(2, 1, 'Cel');
    layer.pixels!.set([red, 0, 0, 255]);
    return { ...doc, id: id ?? doc.id, layers: [layer], activeLayerId: layer.id };
  };
  const load = (doc: PaintDocument, count: number, red = 20) => {
    state().loadDocument(doc);
    const { timeline } = state();
    for (let i = timeline.frames.length; i < count; i++) state().addAnimFrame();
    if (count) state().gotoAnimFrame(0);
    useStore.setState({
      timeline: {
        ...state().timeline, currentIndex: 0, fps: 24,
        frames: state().timeline.frames.slice(0, count).map((frame, i) => ({
          ...frame, durationMs: 1000 / 24,
          layers: doc.layers.map(layer => {
            const pixels = layer.pixels!.slice();
            pixels[0] = red + i;
            return { ...layer, pixels };
          }),
        })),
      },
    });
  };
  load(page(), options.frames);
  state().setOnionSkin(false);
  const host = document.body.appendChild(document.createElement('div'));
  const stage = host.appendChild(document.createElement('div'));
  stage.className = 'stage';
  Object.defineProperties(stage, { clientWidth: { value: 400 }, clientHeight: { value: 200 } });
  const dock = host.appendChild(document.createElement('div'));
  const output = instrumentStage(stage, index);
  const presenter = {
    canvas: document.createElement('canvas'), readbackCount: 0,
    setDocument: vi.fn<(doc: PaintDocument, layer: string | null, dirty?: unknown) => boolean>(() => true),
    updateActivePreview: vi.fn(() => true), dispose: vi.fn(),
  };
  const [overlays, cpu, gpu] = await Promise.all([
    import('../../src/ui/canvas-overlays'), import('../../src/core/compositor'),
    import('../../src/core/gpu-compositor'),
  ]);
  vi.spyOn(overlays, 'createBrowserZeroReadbackPresenter').mockReturnValue(options.gpu ? presenter : null);
  const originalComposite = cpu.composite;
  const composite = vi.spyOn(cpu, 'composite');
  const compositeAuto = vi.spyOn(gpu, 'compositeAuto');
  const root = createRoot(dock);
  const stageRoot = options.canvas === false ? undefined : createRoot(stage);
  let mounted = true;
  const close = () => {
    if (!mounted) return;
    mounted = false;
    act(() => {
      root.unmount();
      stageRoot?.unmount();
    });
    host.remove();
  };
  const button = (label: string) => {
    const match = [...dock.querySelectorAll('button')].find(item =>
      item.textContent?.trim() === label || item.getAttribute('aria-label') === label);
    if (!match) throw new Error(`Missing dock button ${label}`);
    return match;
  };
  const click = async (label: string) => {
    await act(async () => { button(label).click(); await vi.dynamicImportSettled(); await flush(); });
  };
  const input = <T extends HTMLInputElement | HTMLSelectElement>(label: string) => {
    const match = dock.querySelector<T>(`input[aria-label="${label}"], select[aria-label="${label}"]`)
      ?? [...dock.querySelectorAll<T>('input, select')].find(item =>
        [...(item.labels ?? [])].some(el => el.textContent?.trim() === label));
    if (!match) throw new Error(`Missing dock input ${label}`);
    return match;
  };
  const change = (label: string, value: string) => act(() => {
    const control = input(label);
    const proto = control instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(control, value);
    control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
  const tick = async (milliseconds: number) => {
    await act(async () => {
      now = milliseconds;
      const callbacks = [...raf.values()];
      raf.clear();
      for (const callback of callbacks) callback(now);
      await flush();
    });
  };
  const background = async () => {
    await act(async () => { await vi.runOnlyPendingTimersAsync(); await flush(); });
  };
  const play = async () => click('再生');
  const stop = async () => click('停止');
  const audio = async () => {
    const { encodePcm16Wav } = await import('../../src/io/audio-wav');
    fileMocks.pickFile.mockResolvedValueOnce({
      name: 'clock.wav',
      buffer: new Uint8Array(encodePcm16Wav(new Float32Array(48_000).fill(0.25))).buffer,
    });
    await click('WAV読込');
  };
  const stats = () => dock.querySelector('[aria-label="再生キャッシュ統計"]')?.textContent?.trim();
  const bytes = () => last(output)?.rgba;
  try {
    const Canvas = stageRoot ? (await import('../../src/ui/Canvas')).Canvas : undefined;
    await act(async () => {
      if (Canvas) stageRoot?.render(createElement(Canvas));
      root.render(createElement(ExStudioDock));
    });
    await click('アニメ');
  } catch (error) {
    close();
    throw error;
  }
  return {
    state, useStore, index, page, load, createRasterLayer, createGroupLayer, dock, close, button, click, tick, background, raf,
    input, change, play, stop, audio, output, bytes, presenter, compositeAuto, composite, originalComposite, stats,
  };
}

type Dock = Awaited<ReturnType<typeof mountDock>>;

function mockFiles() {
  for (const mock of Object.values(fileMocks)) mock.mockReset();
  return fileMocks;
}

async function playbackFixture(options: Parameters<typeof mountDock>[0] & { loadPrefetch?: () => Promise<void> }) {
  vi.resetModules();
  vi.doMock('react', () => React);
  mockFiles();
  const blocked = new Set<number>();
  const calls: { request: Request; doc: PaintDocument; started?: boolean; release?: () => void }[] = [];
  const moduleLoaded = vi.fn(async () => {
    await options.loadPrefetch?.();
    const actual = await vi.importActual<PlaybackJobApi>(prefetchPath);
    return {
      ...actual,
      createPlaybackFrameJob(request: Request, doc: PaintDocument) {
        const call: typeof calls[number] = { request, doc };
        calls.push(call);
        const job = actual.createPlaybackFrameJob(request, doc);
        if (!job) return undefined;
        return { step: (budget: Parameters<Step>[0]) => {
          call.started = true;
          const result = job.step(budget);
          if (!blocked.has(request.frame)) return result;
          const hold = (value: StepResult) => {
            if (value !== 'done') return value;
            const gate = deferred<StepResult>();
            call.release = () => gate.resolve('done');
            return gate.promise;
          };
          return typeof result === 'string' ? hold(result) : result.then(hold);
        } };
      },
    };
  });
  vi.doMock(prefetchPath, moduleLoaded);
  const { FramePrefetchScheduler } = await vi.importActual<SchedulerApi>(schedulerPath);
  const pull = vi.spyOn(FramePrefetchScheduler.prototype, 'getForDisplay');
  const inspect = vi.spyOn(FramePrefetchScheduler.prototype, 'getStats');
  const ui = await mountDock(options);
  const scheduler = () => (last(inspect.mock.contexts) ?? last(pull.mock.contexts)) as Scheduler;
  const reset = () => {
    ui.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.doUnmock(prefetchPath);
  };
  return { ...ui, blocked, calls, pull, scheduler, moduleLoaded, reset };
}

type PlaybackDock = Awaited<ReturnType<typeof playbackFixture>>;
const red = (n: number) => [n, 0, 0, 255, 0, 0, 0, 0];
const clearCache = 'キャッシュをクリア';

async function prime(ui: PlaybackDock) {
  ui.blocked.add(2);
  await ui.play();
  await ui.tick(0);
  expect(ui.calls).toHaveLength(0);
  await ui.background();
  await ui.tick(0);
  await ui.background();
  expect(ui.calls.map(call => call.request.frame)).toEqual([1, 2]);
  expect(ui.scheduler().getStats()).toMatchObject({ residentFrames: 1, inFlight: 1, reservedBytes: 8 });
  const old = ui.calls[1];
  expect(old.release).toBeTypeOf('function');
  return old;
}

function publishLayers(ui: Dock, layers: PaintDocument['layers']) {
  const { doc, rev } = ui.state();
  ui.useStore.setState({ doc: { ...doc, layers }, rev: rev + 1 });
}

function greenLayer(ui: Dock) {
  const green = ui.createRasterLayer(2, 1, 'Green');
  green.pixels!.set([0, 255, 0, 255]);
  return green;
}

it('M43-06 invalidates every composite-changing edit before the stage can display stale pixels', async () => {
  await requirePlayback();
  type Edit = { name: string; prepare?(ui: PlaybackDock): void | Promise<void>; edit(ui: PlaybackDock): void; stops?: boolean; expected?: number[] };
  const addGreen = (ui: PlaybackDock) => publishLayers(ui, [...ui.state().doc.layers, greenLayer(ui)]);
  const paint = (ui: PlaybackDock) => {
    ui.state().setPrimary({ r: 93, g: 0, b: 0, a: 255 });
    ui.state().floodFillAt(0, 0);
  };
  const prepareCamera = async (ui: PlaybackDock) => {
    ui.change('パン X', '1');
    await ui.click('キー追加/更新');
  };
  const cases: Edit[] = [
    { name: 'paint', edit: paint, expected: red(93) },
    { name: 'undo', prepare: paint, edit: ui => { ui.state().undo(); }, expected: red(20) },
    { name: 'redo', prepare: ui => { paint(ui); ui.state().undo(); }, edit: ui => { ui.state().redo(); }, expected: red(93) },
    { name: 'add layer', edit: addGreen, expected: [0, 255, 0, 255, 0, 0, 0, 0] },
    { name: 'hide layer', prepare: addGreen, edit: ui => ui.state().setLayerProps(ui.state().doc.layers[1].id, { visible: false }) },
    { name: 'show layer', prepare: ui => {
      addGreen(ui);
      ui.state().setLayerProps(ui.state().doc.layers[1].id, { visible: false });
    }, edit: ui => ui.state().setLayerProps(ui.state().doc.layers[1].id, { visible: true }) },
    { name: 'opacity', prepare: addGreen, edit: ui => ui.state().setLayerProps(ui.state().doc.layers[1].id, { opacity: 0.5 }) },
    { name: 'layer order', prepare: addGreen, edit: ui => ui.state().moveLayer(ui.state().doc.layers[1].id, -1) },
    { name: 'add camera key', edit: ui => ui.button('キー追加/更新').click(), stops: true },
    { name: 'update camera key', prepare: async ui => {
      await prepareCamera(ui);
      ui.change('パン X', '2');
    }, edit: ui => ui.button('キー追加/更新').click(), stops: true },
    { name: 'delete camera key', prepare: prepareCamera, edit: ui => ui.button('キー削除').click(), stops: true },
    { name: 'toggle camera preview', prepare: prepareCamera, edit: ui => ui.input(cameraLabel).click(), expected: red(20) },
    { name: 'add frame', edit: ui => ui.state().addAnimFrame(), stops: true },
    { name: 'delete frame', edit: ui => ui.state().removeAnimFrame(1), stops: true },
    { name: 'reorder frames', edit: ui => {
      const { timeline } = ui.state();
      const [head, a, b, ...rest] = timeline.frames;
      ui.useStore.setState({ timeline: { ...timeline, frames: [head, b, a, ...rest] } });
    }, stops: true },
    { name: 'clear', edit: ui => ui.button(clearCache).click(), expected: red(20) },
  ];
  for (const entry of cases) {
    const ui = await playbackFixture({ frames: 5 });
    try {
      expect(ui.moduleLoaded).not.toHaveBeenCalled();
      await act(async () => { await entry.prepare?.(ui); });
      const held = await prime(ui);
      const scheduler = ui.scheduler();
      const before = scheduler.getStats();
      const viewport = ui.state().viewport;
      const hitText = ui.stats()?.match(/ヒット \d+/)?.[0];
      const misses = Number(ui.stats()?.match(/ミス (\d+)/)?.[1]);
      expect(hitText).toBeDefined();
      const draws = ui.compositeAuto.mock.calls.length;
      const pulls = ui.pull.mock.calls.length;
      act(() => {
        entry.edit(ui);
        expect(held.request.isCancelled(), entry.name).toBe(true);
        expect(scheduler.getStats().generation, entry.name).toBeGreaterThan(before.generation);
        expect(scheduler.getStats(), entry.name).toMatchObject({ residentBytes: 0, residentFrames: 0, inFlight: 1 });
      });
      await act(async () => { held.release!(); await flush(); });
      expect(scheduler.getStats(), entry.name).toMatchObject({ residentFrames: 0, reservedBytes: 0, inFlight: 0 });
      expect(ui.stats(), entry.name).toContain(hitText!);
      // A miss may pull a new key. It must never pull either obsolete candidate here.
      expect(ui.pull.mock.calls.slice(pulls).flat(), entry.name).not.toContain(1);
      expect(ui.pull.mock.calls.slice(pulls).flat(), entry.name).not.toContain(2);
      if (entry.stops) {
        expect(ui.button('停止').disabled, entry.name).toBe(true);
        expect(ui.raf.size, entry.name).toBe(0);
        const current = ui.index() === ui.state().timeline.frames.length - 1 ? 0 : ui.index();
        await ui.play();
        await ui.tick(0);
        expect(ui.index(), entry.name).toBe(current);
      } else {
        expect(ui.button('停止').disabled, entry.name).toBe(false);
        expect(ui.compositeAuto.mock.calls.length - draws, entry.name).toBe(1);
        expect(Number(ui.stats()?.match(/ミス (\d+)/)?.[1]), entry.name).toBe(misses + 1);
      }
      const expectedPixels = entry.expected ?? Array.from(ui.originalComposite(ui.state().doc).data);
      expect(ui.bytes(), entry.name).toEqual(expectedPixels);
      if (entry.name === 'toggle camera preview') {
        // The base surface stays in document coordinates. The viewport applies pan X once.
        expect(ui.state().viewport.panX).toBeCloseTo(viewport.panX - viewport.zoom);
      }
      const hitsBeforeTransition = ui.stats()?.match(/ヒット \d+/)?.[0];
      const syncBeforeTransition = ui.compositeAuto.mock.calls.length;
      const beforeTransition = ui.index();
      await ui.tick(1000 / 24);
      const next = ui.index();
      expect(ui.bytes(), entry.name).toEqual(Array.from(ui.originalComposite(ui.state().doc).data));
      expect(last(ui.output)?.index).toBe(next);
      if (next !== beforeTransition) {
        expect(ui.stats(), entry.name).toContain(hitsBeforeTransition!);
        expect(ui.compositeAuto.mock.calls.length, entry.name).toBe(syncBeforeTransition + 1);
      }
      if (['paint', 'undo', 'redo'].includes(entry.name)) {
        expect(ui.state().timeline.frames[0].layers[0].pixels?.[0]).toBe(entry.expected?.[0]);
      }
    } finally {
      ui.reset();
    }
  }

  const ui = await playbackFixture({ frames: 5 });
  try {
    act(() => {
      const transparent = ui.createRasterLayer(2, 1, 'Select me');
      publishLayers(ui, [...ui.state().doc.layers, transparent]);
    });
    const held = await prime(ui);
    const before = ui.scheduler().getStats().generation;
    act(() => ui.state().selectLayer(ui.state().doc.layers[1].id));
    expect(held.request.isCancelled()).toBe(false);
    expect(ui.scheduler().getStats().generation).toBe(before);
    await ui.tick(1000 / 24);
    expect(ui.index()).toBe(1);
    expect(ui.bytes()).toEqual(red(21));
    expect(ui.stats()).toContain('ヒット 1');
    expect(ui.scheduler().getStats().generation).toBe(before);
    await act(async () => { held.release!(); await flush(); });
    await ui.tick(2000 / 24);
    expect(ui.bytes()).toEqual(red(22));
    expect(ui.stats()).toContain('ヒット 2');
  } finally {
    ui.reset();
  }
}, 30_000);

it('M43-07 presents cache hits and falls back at the audio clock after a stall', async () => {
  await requirePlayback();
  for (const gpu of [false, true]) {
    const ui = await playbackFixture({ frames: 8, gpu });
    try {
      const contexts = audioClock();
      await ui.audio();
      expect(ui.input<HTMLSelectElement>('再生モード').value).toBe('once');
      expect(ui.input<HTMLSelectElement>('再生モード').disabled).toBe(true);
      ui.output.length = 0;
      ui.composite.mockClear();
      ui.compositeAuto.mockClear();
      ui.presenter.setDocument.mockClear();
      await ui.play();
      await ui.tick(0);
      expect(ui.moduleLoaded).toHaveBeenCalledTimes(1);
      expect(ui.calls).toHaveLength(0);
      await ui.background();
      await ui.tick(0);
      await ui.background();
      expect(ui.calls.map(x => x.request.frame)).toEqual([1, 2]);
      expect(ui.pull.mock.calls.flat()).not.toContain(1);
      expect(ui.pull.mock.calls.flat()).not.toContain(2);

      const pcm = contexts[0];
      for (const frame of [1, 2]) {
        const before = [ui.composite.mock.calls.length, ui.compositeAuto.mock.calls.length, ui.presenter.setDocument.mock.calls.length];
        const draws = ui.output.length;
        const pulls = ui.pull.mock.calls.length;
        pcm.currentTime = 5 + frame / 24;
        await ui.tick(frame * 1000 / 24);
        expect(ui.index()).toBe(frame);
        expect(ui.output.slice(draws)).toEqual([{ index: frame, rgba: red(20 + frame), full: true }]);
        expect(ui.pull.mock.calls.slice(pulls)).toEqual([[frame]]);
        expect([ui.composite.mock.calls.length, ui.compositeAuto.mock.calls.length, ui.presenter.setDocument.mock.calls.length]).toEqual(before);
        expect(ui.state().doc.layers[0].pixels?.[0]).toBe(20 + frame);
        if (gpu) expect(ui.presenter.canvas.isConnected && ui.presenter.canvas.style.display !== 'none').toBe(false);
      }
      const stationary = ui.output.length;
      const stationaryPulls = ui.pull.mock.calls.length;
      await ui.tick(400 + 2000 / 24);
      expect(ui.index()).toBe(2);
      expect(ui.output).toHaveLength(stationary);
      expect(ui.pull).toHaveBeenCalledTimes(stationaryPulls);

      ui.blocked.add(3);
      await ui.background();
      const held = ui.calls.find(item => item.request.frame === 3);
      expect(held?.release).toBeTypeOf('function');
      pcm.currentTime = 5.25;
      await ui.tick(500);
      expect(ui.index()).toBe(6);
      expect(ui.stats()).toBe('ヒット 2 / ミス 2 / 50%');
      if (gpu) {
        expect(ui.output.map(draw => [draw.index, draw.rgba[0]])).toEqual([[1, 21], [2, 22]]);
        const sync = ui.presenter.setDocument.mock.calls;
        expect(sync.map(([doc]) => doc.layers[0].pixels?.[0])).toEqual([20, 26]);
        expect(last(sync)?.[2]).toBeNull();
      } else {
        expect(ui.output.map(draw => [draw.index, draw.rgba[0]])).toEqual([[0, 20], [1, 21], [2, 22], [6, 26]]);
        expect(ui.compositeAuto.mock.calls.map(([doc]) => doc.layers[0].pixels?.[0])).toEqual([20, 26]);
      }
      expect(pcm.source.start).toHaveBeenCalledTimes(1);
      expect(contexts).toHaveLength(1);
      await act(async () => { held!.release!(); await flush(); });
      expect(ui.stats()).toBe('ヒット 2 / ミス 2 / 50%');
    } finally {
      ui.reset();
    }
  }

  const silent = await playbackFixture({ frames: 8 });
  try {
    silent.change('アニメFPS', '23.976');
    await silent.play();
    await silent.tick(0);
    await silent.tick(125.05);
    expect(silent.index()).toBe(2);
    expect(silent.bytes()).toEqual(red(22));
  } finally {
    silent.reset();
  }

  const layered = await playbackFixture({ frames: 5 });
  try {
    act(() => {
      const { timeline } = layered.state();
      const frames = timeline.frames.map((frame, index) => {
        if (index === 0) return frame;
        const top = layered.createRasterLayer(2, 1, 'Tint');
        top.pixels!.set([0, 100, 200, 128, 40, 80, 60, 127]);
        const layers = [...frame.layers, top];
        if (index === 2) layers.push(layered.createGroupLayer('Grouped tint', [top.id]));
        return { ...frame, layers };
      });
      layered.useStore.setState({ timeline: { ...timeline, frames } });
    });
    await layered.play();
    await layered.tick(0);
    await layered.background();
    await layered.tick(0);
    await layered.background();
    expect(layered.calls.map(({ request }) => request.frame)).toContain(1);
    expect(layered.calls.map(({ request }) => request.frame)).not.toContain(2);

    const before = layered.compositeAuto.mock.calls.length;
    await layered.tick(1000 / 24);
    expect(layered.bytes()).toEqual(Array.from(layered.originalComposite(layered.state().doc).data));
    expect(layered.compositeAuto).toHaveBeenCalledTimes(before);
    expect(layered.stats()).toContain('ヒット 1');
    await layered.tick(2000 / 24);
    expect(layered.bytes()).toEqual(Array.from(layered.originalComposite(layered.state().doc).data));
    expect(layered.compositeAuto).toHaveBeenCalledTimes(before + 1);
  } finally {
    layered.reset();
  }

  const pendingImport = deferred<void>();
  const missing = await playbackFixture({ frames: 5, loadPrefetch: async () => {
    await pendingImport.promise;
    throw new Error('prefetch module offline');
  } });
  try {
    await act(async () => { missing.button('再生').click(); await flush(); });
    await missing.tick(0);
    await missing.tick(1000 / 24);
    expect(missing.bytes()).toEqual(red(21));
    expect(missing.stats()).toBe('ヒット 0 / ミス 2 / 0%');
    await act(async () => { pendingImport.resolve(); await vi.dynamicImportSettled(); });
    expect(missing.moduleLoaded).toHaveBeenCalledTimes(1);
    await missing.tick(2000 / 24);
    expect(missing.bytes()).toEqual(red(22));
    expect(missing.stats()).toBe('ヒット 0 / ミス 3 / 0%');
    expect(missing.button('停止').disabled).toBe(false);
  } finally {
    pendingImport.resolve();
    missing.reset();
  }
}, 20_000);

it('M43-08 stops playback and releases resources across wraps stop and unmount', async () => {
  await requirePlayback();
  for (const [mode, expected] of [
    ['loop', [0, 1, 2, 3, 0, 1]],
    ['pingpong', [0, 1, 2, 3, 3, 2, 1, 0, 0]],
  ] as const) {
    const ui = await playbackFixture({ frames: 4 });
    try {
      expect(ui.input<HTMLSelectElement>('再生モード').value).toBe('once');
      ui.change('再生モード', mode);
      await ui.play();
      const displayed = [];
      for (let t = 0; t < expected.length; t++) {
        await ui.tick(t * 1000 / 24);
        displayed.push(ui.index());
        expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
        await ui.background();
      }
      expect(displayed).toEqual(expected);
    } finally {
      ui.reset();
    }
  }

  const ui = await playbackFixture({ frames: 6 });
  try {
    const contexts = audioClock();
    ui.change('再生モード', 'loop');
    await ui.audio();
    expect(ui.input<HTMLSelectElement>('再生モード')).toMatchObject({ value: 'once', disabled: true });
    const firstJob = await prime(ui);
    const firstScheduler = ui.scheduler();
    await ui.stop();
    expect(ui.raf.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(firstScheduler.getStats()).toMatchObject({ residentFrames: 0, pendingFrames: [], reservedBytes: 8 });
    expect(firstJob.request.isCancelled()).toBe(true);
    await act(async () => { firstJob.release!(); await flush(); });
    expect(firstScheduler.getStats()).toMatchObject({ reservedBytes: 0, inFlight: 0 });
    expect(ui.raf.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    await ui.play();
    await ui.tick(0);
    await ui.background();
    const secondScheduler = ui.scheduler();
    await ui.click('作品/コマ');
    expect(ui.raf.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(secondScheduler.getStats()).toMatchObject({ residentFrames: 0, reservedBytes: 0, inFlight: 0, pendingFrames: [] });
    expect(contexts).toHaveLength(2);
    for (const audio of contexts) {
      expect(audio.source.start).toHaveBeenCalledTimes(1);
      expect(audio.source.stop).toHaveBeenCalledTimes(1);
      expect(audio.source.disconnect).toHaveBeenCalledTimes(1);
      expect(audio.close).toHaveBeenCalledTimes(1);
    }
  } finally {
    ui.reset();
  }

  const swapped = await playbackFixture({ frames: 6 });
  try {
    const oldJob = await prime(swapped);
    const before = swapped.state();
    const oldScheduler = swapped.scheduler();
    act(() => swapped.load(swapped.page(60, before.doc.name, before.doc.id), 6, 60));
    expect(swapped.state().doc.id).toBe(before.doc.id);
    expect(swapped.state().pageSession).not.toBe(before.pageSession);
    expect(oldJob.request.isCancelled()).toBe(true);
    expect(swapped.raf.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(oldScheduler.getStats()).toMatchObject({ residentFrames: 0, pendingFrames: [], reservedBytes: 8 });
    const starts = swapped.calls.length;
    await swapped.play();
    await swapped.tick(0);
    await swapped.background();
    expect(swapped.calls).toHaveLength(starts);
    expect(swapped.index()).toBe(0);
    expect(swapped.bytes()).toEqual(red(60));
    expect(swapped.stats()).toBe('ヒット 0 / ミス 1 / 0%');
    await act(async () => { oldJob.release!(); await flush(); });
    expect(swapped.index()).toBe(0);
    expect(swapped.stats()).toBe('ヒット 0 / ミス 1 / 0%');
    expect(oldScheduler.getStats()).toMatchObject({ reservedBytes: 0, inFlight: 0 });
    await swapped.tick(0);
    await swapped.background();
    expect(swapped.calls).toHaveLength(starts + 1);
    expect(last(swapped.calls)?.doc.layers[0].pixels?.[0]).toBe(61);
  } finally {
    swapped.reset();
  }

  const suspended = await playbackFixture({ frames: 6 });
  try {
    const resume = deferred<void>();
    const contexts = audioClock(resume.promise);
    await suspended.audio();
    await act(async () => { suspended.button('再生').click(); await flush(); });
    expect(contexts[0].resume).toHaveBeenCalledTimes(1);
    suspended.close();
    await act(async () => { resume.resolve(); await flush(); await vi.dynamicImportSettled(); });
    expect(contexts[0].createBufferSource).not.toHaveBeenCalled();
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    expect(suspended.raf.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    suspended.reset();
  }
}, 20_000);

function xdtsInput(frames = [ { frame: 0, data: [{ id: 0, values: ['1'] }] }, { frame: 2, data: [{ id: 0, values: ['2a'] }] } ]) {
  const sheet = {
    version: 5, header: { scene: '01', cut: '02' }, timeTables: [{
      name: '主表', duration: 4, timeTableHeaders: [{ fieldId: 0, names: ['A'] }],
      fields: [{ fieldId: 0, tracks: [{ trackNo: 0, frames }] }],
    }],
  };
  return '\uFEFFexchangeDigitalTimeSheet Save Data\r\n' + JSON.stringify(sheet, null, 2).replaceAll('\n', '\r\n');
}

function handle(name: string, input: string | Uint8Array<ArrayBuffer>, declaredSize?: number) {
  const bytes = typeof input === 'string' ? new Uint8Array(new TextEncoder().encode(input)) : input;
  return { name, size: declaredSize ?? bytes.byteLength, read: vi.fn(async () => bytes.buffer) };
}

function evaluatedReportModules() {
  // The report's file name is not a public contract. Look for its accessible name
  // or use of the result's diagnostics in Vitest's evaluated UI modules.
  const worker = (globalThis as typeof globalThis & {
    __vitest_worker__?: { moduleCache: Map<string, { evaluated?: boolean }> };
  }).__vitest_worker__;
  if (!worker) throw new Error('Vitest module evaluation state unavailable');
  return [...worker.moduleCache].filter(([id, entry]) => {
    if (!entry.evaluated || !/\/src\/ui\/.*\.[jt]sx?$/.test(id)) return false;
    const source = readFileSync(id, 'utf8');
    return source.includes(reportLabel) || (/\.errors\b/.test(source) && /\.warnings\b/.test(source) && /\.summary\b/.test(source));
  }).map(([id]) => id);
}

const report = (ui: Dock) => ui.dock.querySelector<HTMLElement>(`[role="region"][aria-label="${reportLabel}"]`);

function reportText(ui: Dock) {
  const region = report(ui);
  expect(region).not.toBeNull();
  return region!.textContent!.replace(/\s+/g, ' ');
}

function counts(text: string, errors: number, warnings: number) {
  expect(text).toMatch(new RegExp(`(?:エラー|errors?)\\s*[:：]?\\s*${errors}\\s*件`, 'i'));
  expect(text).toMatch(new RegExp(`(?:警告|warnings?)\\s*[:：]?\\s*${warnings}\\s*件`, 'i'));
}

function stableStore(ui: Dock) {
  const { doc, timeline, canUndo, canRedo, historyNotice, pageSession, playbackMode } = ui.state();
  return { doc, timeline, canUndo, canRedo, historyNotice, pageSession, playbackMode };
}

async function downloadText(payload: Parameters<typeof import('../../src/io/files').downloadBlob>[0]) {
  if (!(payload instanceof Blob)) throw new Error('Expected a Blob export');
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(payload);
  });
}

it('M43-16 loads an isolated XDTS check report lazily and preserves the export buttons', async () => {
  const actualFiles = await vi.importActual<{ pickFileHandle?: PickHandle }>(filePath);
  if (typeof actualFiles.pickFileHandle !== 'function') throw new Error('Missing export pickFileHandle in src/io/files.ts');

  vi.resetModules();
  vi.doMock('react', () => React);
  const files = mockFiles();
  const validatorEvaluated = vi.fn();
  const validated = vi.fn<(input: unknown, ...options: unknown[]) => unknown>();
  vi.doMock(xdtsPath, async () => {
    validatorEvaluated();
    const actual = await vi.importActual<typeof import('../../src/io/xdts') & {
      validateXdts?: (input: unknown, ...options: unknown[]) => unknown;
    }>(xdtsPath);
    if (!actual.validateXdts) throw new Error('Missing export validateXdts in src/io/xdts.ts');
    validated.mockImplementation(actual.validateXdts);
    return { ...actual, validateXdts: validated };
  });
  const ui = await mountDock({ frames: 2, canvas: false });
  const fetch = vi.fn(() => { throw new Error('Unexpected network access'); });
  vi.stubGlobal('fetch', fetch);
  try {
    expect(validatorEvaluated).not.toHaveBeenCalled();
    expect(evaluatedReportModules()).toEqual([]);
    expect(report(ui)).toBeNull();
    const snapshot = stableStore(ui);
    const original = structuredClone(snapshot);
    const safe = '<img src=x onerror=alert(1)>.xdts';
    const valid = handle(safe, xdtsInput());
    const choice = deferred<FileHandle | null>();
    files.pickFileHandle.mockReturnValueOnce(choice.promise);
    await act(async () => {
      const control = ui.button(checkLabel);
      control.click();
      control.click();
      await flush();
    });
    expect(files.pickFileHandle.mock.calls).toEqual([['.xdts']]);
    expect(ui.button(checkLabel).disabled).toBe(true);
    expect(ui.dock.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(ui.dock.querySelector('[role="status"]:not([aria-live="assertive"]), [aria-live="polite"]')).not.toBeNull();
    expect(valid.read).not.toHaveBeenCalled();
    await act(async () => { choice.resolve(valid); await vi.dynamicImportSettled(); await flush(); });
    const ok = reportText(ui);
    expect(ok).toContain(safe);
    expect(report(ui)?.querySelector('img')).toBeNull();
    expect(ok).toContain('検証OK');
    counts(ok, 0, 0);
    for (const value of ['01', '02', '主表', '4']) expect(ok).toContain(value);
    const reportValues = ok.match(/\d+/g) ?? [];
    expect(reportValues).toContain('1');
    expect(reportValues.filter(value => Number(value) === 2).length).toBeGreaterThanOrEqual(2);
    expect(valid.read.mock.calls).toEqual([[maxXdtsBytes + 1]]);
    expect(validatorEvaluated).toHaveBeenCalledTimes(1);
    expect(evaluatedReportModules().length).toBeGreaterThan(0);
    expect(validated.mock.calls).toEqual([[xdtsInput()]]);
    expect(ui.button(checkLabel).disabled).toBe(false);

    const select = async (file: FileHandle | null) => {
      files.pickFileHandle.mockResolvedValueOnce(file);
      await ui.click(checkLabel);
      expect(ui.button(checkLabel).disabled).toBe(false);
      expect(ui.dock.querySelector('[aria-busy="true"]')).toBeNull();
      return reportText(ui);
    };
    const warned = await select(handle('terminal.xdts', xdtsInput([
      { frame: 0, data: [{ id: 0, values: ['1'] }] }, { frame: 4, data: [{ id: 0, values: ['SYMBOL_NULL_CELL'] }] },
    ])));
    expect(warned).toContain('警告あり');
    expect(warned).toContain('FRAME_OUT_OF_RANGE');
    expect(warned).toContain('$.timeTables[0].fields[0].tracks[0].frames[1].frame');
    counts(warned, 0, 1);
    expect(last(validated.mock.calls)).toHaveLength(1);

    const malformed = await select(handle('broken.xdts', 'exchangeDigitalTimeSheet Save Data\n{]'));
    expect(malformed).toContain('検証エラー');
    expect(malformed).toContain('INVALID_JSON');
    expect(malformed).toContain('$');
    counts(malformed, 1, 0);

    const huge = handle('huge.xdts', '', maxXdtsBytes + 1);
    const grown = handle('grown.xdts', new Uint8Array(maxXdtsBytes + 1), 10);
    const unreadable = handle('unreadable.xdts', '');
    unreadable.read.mockRejectedValueOnce(new Error('private filesystem error'));
    const callsBeforeIoErrors = validated.mock.calls.length;
    for (const [file, code] of [
      [huge, 'LIMIT_BYTES'], [grown, 'LIMIT_BYTES'],
      [handle('encoding.xdts', new Uint8Array([0xc3, 0x28])), 'INVALID_ENCODING'],
      [unreadable, 'READ_FAILED'],
    ] as const) {
      const text = await select(file);
      expect(text).toContain(file.name);
      expect(text).toContain('検証エラー');
      expect(text).toContain(code);
      expect(text).toContain('$');
      expect(text).toContain('—');
      expect(text).not.toContain('private filesystem error');
      counts(text, 1, 0);
    }
    expect(huge.read).not.toHaveBeenCalled();
    expect(grown.read.mock.calls).toEqual([[maxXdtsBytes + 1]]);
    expect(validated).toHaveBeenCalledTimes(callsBeforeIoErrors);
    const doubleBom = await select(handle('two-bom.xdts', '\uFEFF' + xdtsInput()));
    expect(doubleBom).toContain('INVALID_SIGNATURE');
    expect(doubleBom).toContain('検証エラー');
    expect(await select(null)).toBe(doubleBom);
    expect(stableStore(ui)).toEqual(original);
    expect(ui.state().doc).toBe(snapshot.doc);
    expect(ui.state().timeline).toBe(snapshot.timeline);
    expect(files.pickFile).not.toHaveBeenCalled();
    expect(files.downloadBlob).not.toHaveBeenCalled();
    expect(files.downloadText).not.toHaveBeenCalled();
    expect(files.downloadBytes).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    const late = deferred<ArrayBuffer>();
    const stale = handle('previous-page.xdts', xdtsInput());
    stale.read.mockReturnValueOnce(late.promise);
    files.pickFileHandle.mockResolvedValueOnce(stale);
    await ui.click(checkLabel);
    expect(stale.read).toHaveBeenCalledTimes(1);
    act(() => ui.load(ui.page(30, 'Next page', ui.state().doc.id), 2, 30));
    const next = stableStore(ui);
    expect(next.pageSession).not.toBe(snapshot.pageSession);
    expect(report(ui)).toBeNull();
    await act(async () => { late.resolve(new TextEncoder().encode(xdtsInput()).buffer as ArrayBuffer); await flush(); });
    expect(report(ui)).toBeNull();
    expect(ui.dock.textContent).not.toContain(stale.name);
    expect(stableStore(ui)).toEqual(next);
    expect(await select(handle('retry.xdts', xdtsInput()))).toContain('検証OK');

    act(() => {
      ui.state().gotoAnimFrame(1);
      const unsaved = ui.createRasterLayer(2, 1, 'Unsaved');
      unsaved.pixels!.set([93, 0, 0, 255]);
      publishLayers(ui, [...ui.state().doc.layers, unsaved]);
    });
    const { doc, timeline } = ui.state();
    const shared = doc.layers[0];
    const live = doc.layers[1];
    expect(timeline.frames[0].layers[0].id).toBe(shared.id);
    expect(timeline.frames[1].layers.map(layer => layer.id)).not.toContain(live.id);
    expect(ui.button('XDTS書出').disabled).toBe(false);
    expect(ui.button('CSVシート').disabled).toBe(false);
    await ui.click('XDTS書出');
    await ui.click('CSVシート');
    expect(files.downloadBlob.mock.calls.map(([, name]) => name)).toEqual(['Next page.xdts', 'Next page.csv']);
    const { parseXdts } = await import('../../src/io/xdts');
    const parsed = parseXdts(await downloadText(files.downloadBlob.mock.calls[0][0]));
    expect(parsed).toMatchObject({ duration: 2, tracks: [
      { trackNo: 0, exposures: [{ frame: 0, label: `${shared.id}@f0` }, { frame: 1, label: `${shared.id}@f1` }] },
      { trackNo: 1, exposures: [{ frame: 1, label: `${live.id}@f1` }] },
    ] });
    expect(await downloadText(files.downloadBlob.mock.calls[1][0])).toBe(
      [`Frame,${shared.name},${live.name}`, `1,${shared.id}@f0,`, `2,${shared.id}@f1,${live.id}@f1`].join('\r\n'),
    );

    expect(ui.state().timeline).toBe(timeline);
  } finally {
    ui.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }

  const empty = await mountDock({ frames: 0, canvas: false });
  try {
    expect(empty.state().timeline.frames).toHaveLength(0);
    expect(empty.button('XDTS書出').disabled).toBe(true);
    expect(empty.button('CSVシート').disabled).toBe(true);
    expect(empty.button(checkLabel).disabled).toBe(false);
    files.pickFileHandle.mockResolvedValueOnce(handle('empty-project.xdts', xdtsInput()));
    await empty.click(checkLabel);
    expect(reportText(empty)).toContain('検証OK');

    const pending = deferred<FileHandle | null>();
    const discarded = handle('after-unmount.xdts', xdtsInput());
    files.pickFileHandle.mockReturnValueOnce(pending.promise);
    await empty.click(checkLabel);
    expect(empty.button(checkLabel).disabled).toBe(true);
    empty.close();
    await act(async () => { pending.resolve(discarded); await vi.dynamicImportSettled(); await flush(); });
    expect(discarded.read).not.toHaveBeenCalled();
    expect(report(empty)).toBeNull();
  } finally {
    empty.close();
  }
}, 20_000);
