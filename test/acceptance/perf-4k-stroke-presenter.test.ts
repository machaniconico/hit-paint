import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeLayer, createDocument, createRasterLayer } from '../../src/core/document';
import { pixelDiffCommand } from '../../src/core/history';
import { createZeroReadbackPresenter } from '../../src/platform/browser/viewport-presenter';
import { getActiveStroke, useStore } from '../../src/state/store';

afterEach(() => { vi.restoreAllMocks(); });

const pixels = () => activeLayer(useStore.getState().doc)!.pixels!;
const equal = (expected: Uint8ClampedArray) => {
  const actual = pixels();
  expect(actual.length).toBe(expected.length);
  expect(actual.every((v, i) => v === expected[i])).toBe(true);
};
const sample = { x: 256, y: 256, pressure: 1, t: 0 };

function setup(size = 8) {
  const store = useStore.getState();
  store.newDocument(512, 512, '1 MiB');
  store.setTool('brush');
  store.setPrimary({ r: 255, g: 40, b: 20, a: 255 });
  store.setBrush({ size, pressureSize: false, hardness: 1, opacity: 1, flow: 1 });
  return store;
}

describe('Large stroke history', () => {
  it('borrows at begin and copies only the destination and bounded diff on commit', () => {
    const store = setup();
    const original = pixels().slice();
    const slice = vi.spyOn(pixels(), 'slice');
    const set = vi.spyOn(Uint8ClampedArray.prototype, 'set');
    store.beginStroke(sample);
    expect(slice).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    set.mockRestore();
    store.endStroke();
    expect(slice.mock.calls.filter(args => !args.length)).toHaveLength(1);
    expect(slice.mock.calls.some(([a, b]) => a! > 0 && b! < original.length)).toBe(true);
    const painted = pixels().slice();
    expect(painted.some(Boolean)).toBe(true);
    store.undo();
    equal(original);
    store.redo();
    equal(painted);
  });

  it('owns both snapshots even if the original and published arrays are overwritten', () => {
    const store = setup(1024);
    const source = pixels();
    const original = source.slice();
    store.beginStroke(sample);
    store.endStroke();
    const painted = pixels().slice();
    expect(painted[0]).toBe(255);
    expect(painted[painted.length - 1]).toBe(255);
    source.fill(99);
    pixels().fill(77);
    store.undo();
    equal(original);
    store.redo();
    equal(painted);
  });

  it('undoes brush and dodge separately against the latest layer', () => {
    const store = setup();
    const original = pixels().fill(120).slice();
    store.beginStroke(sample);
    store.effectBrushDab('dodge', 48, 48);
    const dodged = pixels().slice();
    expect(dodged.some(v => v !== 120)).toBe(true);
    store.endStroke();
    store.undo();
    equal(dodged);
    store.undo();
    equal(original);
  });

  it('detaches the write guard when a borrowed stroke ends or gets replaced', () => {
    const store = setup();
    const source = pixels();
    store.beginStroke(sample);
    store.beginStroke(sample);
    source.fill(42, 0, 8);
    store.endStroke();
    expect(source.fill).toBe(Uint8ClampedArray.prototype.fill);
    expect(source.set).toBe(Uint8ClampedArray.prototype.set);
    store.undo();
    equal(new Uint8ClampedArray(source.length));
  });

  it('materializes on exposure and includes external changes beyond the stamps', () => {
    const store = setup();
    const original = pixels().slice();
    store.beginStroke(sample);
    const live = getActiveStroke()!;
    expect(live.before).not.toBe(pixels());
    pixels()[0] = 11;
    live.engine.coverage[512 * 512 - 1] = 1;
    store.endStroke();
    expect(pixels()[pixels().length - 1]).toBe(255);
    store.undo();
    equal(original);
  });

  it('restricts the diff to the requested byte interval, including the last word', () => {
    const before = new Uint8ClampedArray(64);
    const target = before.slice().fill(1);
    const cmd = pixelDiffCommand('range', () => target, before, target, undefined, { start: 16, end: 32 }, true);
    cmd.undo();
    expect(target).toEqual(new Uint8ClampedArray(64).fill(1).fill(0, 16, 32));
    cmd.redo();
    expect(target.every(v => v === 1)).toBe(true);
  });
});

function scene() {
  const calls = {
    texImage2D: vi.fn(), texSubImage2D: vi.fn(), scissor: vi.fn(), drawArrays: vi.fn(),
    pixelStorei: vi.fn(), deleteTexture: vi.fn(),
  };
  const gl = new Proxy<Record<string, unknown>>({
    ...calls, getParameter: () => null, getError: () => 'NO_ERROR', isContextLost: () => false,
  }, {
    get: (obj, key: string) => obj[key] ?? (/^[A-Z_0-9]+$/.test(key) ? key : () => ({})),
  });
  const presenter = createZeroReadbackPresenter({
    getContext: () => gl, addEventListener() {}, removeEventListener() {},
  } as unknown as HTMLCanvasElement)!;
  const layers = Array.from({ length: 5 }, () => createRasterLayer(32, 16));
  const active = layers[2];
  const doc = { ...createDocument(32, 16), layers, activeLayerId: active.id };
  expect(presenter.setDocument(doc, active.id)).toBe(true);
  vi.clearAllMocks();
  const next = { ...doc, layers: layers.map(l => l === active ? { ...l, pixels: l.pixels!.slice() } : l) };
  return { presenter, doc, next, calls };
}

describe('Cached WebGL2 chain', () => {
  it('uploads one clamped subregion and redraws only active and upper passes', () => {
    const { presenter, next, calls } = scene();
    expect(presenter.setDocument(next, next.activeLayerId, { x: 3, y: 5, width: 7, height: 20 })).toBe(true);
    expect(calls.texImage2D).not.toHaveBeenCalled();
    expect(calls.texSubImage2D).toHaveBeenCalledTimes(1);
    expect(calls.texSubImage2D.mock.calls[0].slice(2, 6)).toEqual([3, 5, 7, 11]);
    expect(calls.texSubImage2D.mock.calls[0][8]).toBe(next.layers[2].pixels);
    expect(calls.scissor).toHaveBeenCalledWith(3, 5, 7, 11);
    expect(calls.drawArrays).toHaveBeenCalledTimes(3);
    expect(calls.pixelStorei.mock.calls.slice(-3)).toEqual([
      ['UNPACK_ROW_LENGTH', 0], ['UNPACK_SKIP_PIXELS', 0], ['UNPACK_SKIP_ROWS', 0],
    ]);
    presenter.dispose();
    expect(calls.deleteTexture).toHaveBeenCalledTimes(9);
  });

  it.each([1, 4])('rebuilds after an in-place edit to layer %i without a dirty rect', index => {
    const { presenter, doc, calls } = scene();
    const edited = doc.layers[index].pixels!.fill(255);
    expect(presenter.setDocument(doc, doc.activeLayerId)).toBe(true);
    expect(calls.texImage2D.mock.calls.some(args => args[8] === edited)).toBe(true);
    expect(calls.drawArrays).toHaveBeenCalledTimes(5);
    expect(calls.texSubImage2D).not.toHaveBeenCalled();
    expect(calls.scissor).not.toHaveBeenCalled();
    presenter.dispose();
  });

  it.each([null, { x: 32, y: 0, width: 2, height: 2 }])('uploads every layer with dirty rect %j', rect => {
    const { presenter, next, calls } = scene();
    expect(presenter.setDocument(next, next.activeLayerId, rect)).toBe(true);
    const uploaded = calls.texImage2D.mock.calls.map(args => args[8]);
    for (const layer of next.layers) expect(uploaded.some(data => data === layer.pixels)).toBe(true);
    expect(calls.drawArrays).toHaveBeenCalledTimes(5);
    expect(calls.texSubImage2D).not.toHaveBeenCalled();
    expect(calls.scissor).not.toHaveBeenCalled();
    presenter.dispose();
  });

  it('keeps masks and clipping sources resident during partial updates', () => {
    const { presenter, next, calls } = scene();
    next.layers = next.layers.map((layer, i) => ({
      ...layer, clipping: i === 3, mask: new Uint8ClampedArray(32 * 16).fill(127),
    }));
    expect(presenter.setDocument(next, next.activeLayerId)).toBe(true);
    vi.clearAllMocks();
    const layers = next.layers.map((l, i) => i === 2 ? { ...l, pixels: l.pixels!.slice() } : l);
    expect(presenter.setDocument({ ...next, layers }, next.activeLayerId, { x: 2, y: 3, width: 4, height: 5 })).toBe(true);
    expect(calls.texImage2D).not.toHaveBeenCalled();
    expect(calls.texSubImage2D).toHaveBeenCalledTimes(1);
    presenter.dispose();
  });

  it('releases the chain on subimage failure and rebuilds on retry', () => {
    const { presenter, next, calls } = scene();
    calls.texSubImage2D.mockImplementationOnce(() => { throw new Error('upload failed'); });
    expect(presenter.setDocument(next, next.activeLayerId, { x: 0, y: 0, width: 2, height: 2 })).toBe(false);
    expect(calls.deleteTexture).toHaveBeenCalledTimes(9);
    expect(presenter.setDocument(next, next.activeLayerId)).toBe(true);
    expect(calls.drawArrays).toHaveBeenCalledTimes(5);
    presenter.dispose();
  });

  it.each(['opacity', 'pixels'])('rebuilds for another layer’s %s change', key => {
    const { presenter, next, calls } = scene();
    if (key === 'opacity') next.layers[1] = { ...next.layers[1], opacity: 0.5 };
    else next.layers[4] = { ...next.layers[4], pixels: next.layers[4].pixels!.slice() };
    expect(presenter.setDocument(next, next.activeLayerId, { x: 0, y: 0, width: 2, height: 2 })).toBe(true);
    expect(calls.texImage2D).toHaveBeenCalled();
    expect(calls.drawArrays).toHaveBeenCalledTimes(5);
    expect(calls.texSubImage2D).not.toHaveBeenCalled();
    presenter.dispose();
  });
});
