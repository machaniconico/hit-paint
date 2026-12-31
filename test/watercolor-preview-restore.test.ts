import { afterEach, expect, it, vi } from 'vitest';
import { activeLayer } from '../src/core/document';
import type { WatercolorSession } from '../src/platform/browser/gpu-watercolor';
import { getDirtyRectHint } from '../src/state/dirty-rect-hint';
import { getActiveStrokeForPreview, useStore } from '../src/state/store';
import { DEFAULT_BRUSH } from '../src/types';
import type { PaintRect } from '../src/types/watercolor';
import { WatercolorPreview } from '../src/ui/watercolor-preview';

const get = useStore.getState;
afterEach(() => get().endStroke());

function begin(mode: 'CPU' | 'GPU' | 'async') {
  get().newDocument(256, 64, 'Taper');
  const pixels = new Uint8ClampedArray(256 * 64 * 4);
  const layer = { ...activeLayer(get().doc)!, pixels };
  useStore.setState({ doc: { ...get().doc, layers: [layer] } });
  get().setTool('brush');
  get().setBrush({
    ...DEFAULT_BRUSH, size: 40, shape: 'round', pressureSize: false,
    watercolorEdge: { rangePx: 2, darkness: 0.4, opacityBoost: 0.15 },
    taper: { inLength: 200, outLength: 0 },
  });
  get().beginStroke({ x: 70, y: 32, pressure: 1, t: 0 });

  const preview = new WatercolorPreview();
  const presenter = {
    gl: mode === 'CPU' ? undefined : {} as WebGL2RenderingContext,
    canvas: {} as HTMLCanvasElement, readbackCount: 0, dispose: vi.fn(), setDocument: vi.fn(),
    updateActivePreview: vi.fn((_data: Uint8ClampedArray, _rect?: PaintRect) => true),
    updateActiveTextures: vi.fn((_tiles: PaintRect[]) => true),
  };
  const session: WatercolorSession = {
    dispose: vi.fn(),
    render({ tiles, ...identity }) {
      const textures = tiles.map(({ x, y, width, height }) =>
        ({ x, y, width, height, texture: {} as WebGLTexture }));
      const reply = { ...identity, ok: true as const, textures };
      return mode === 'async' ? Promise.resolve(reply) : reply;
    },
  };
  // Start with the lazy module already loaded, so frame one can use the GPU.
  Object.assign(preview, { factory: () => session });
  const frame = () => preview.present(getActiveStrokeForPreview()!, presenter, get().doc);
  return { preview, presenter, pixels, frame, session };
}

it.each(['CPU', 'GPU', 'async'] as const)('%s restores the tile lost to the entry taper', async mode => {
  const { preview, presenter, pixels, frame } = begin(mode);
  const { updateActivePreview: upload, updateActiveTextures: textures } = presenter;
  expect(frame()).toBe(true);
  await Promise.resolve();
  const first = mode === 'CPU' ? upload.mock.calls.map(([, r]) => r!) : textures.mock.calls[0][0];
  const old = first.find(r => r.x < 64)!;
  expect(old).toBeDefined();
  const { x, y, width, height } = old;
  upload.mockClear();

  get().extendStroke({ x: 200, y: 32, pressure: 1, t: 16 });
  expect(frame()).toBe(true);
  await Promise.resolve();
  if (mode !== 'CPU') expect(textures).toHaveBeenCalledTimes(2);
  expect(upload.mock.calls.some(([data, r]) => data === pixels && r?.x === x && r.y === y
    && r.width === width && r.height === height)).toBe(true);

  get().endStroke();
  const { doc, rev } = get();
  const tiles = getDirtyRectHint(rev, doc)!.tiles!;
  expect(tiles.some(r => r.x < 64)).toBe(false);
  preview.committed(tiles);
  expect(preview.restore(presenter, doc)).toBe(true);
});

it('restores the CPU tile omitted by a delayed GPU patch', async () => {
  const { session, presenter, frame, pixels } = begin('async');
  session.render = async ({ tiles, ...identity }) => {
    const { x, y, width, height, ink } = tiles.find(r => r.x >= 64)!;
    return { ...identity, ok: true, patch: { x, y, width, height, data: ink } };
  };
  expect(frame()).toBe(true);
  const upload = presenter.updateActivePreview;
  const old = upload.mock.calls.find(([, r]) => r!.x < 64)![1];
  upload.mockClear();
  await Promise.resolve();
  expect(upload.mock.calls[0][0]).toBe(pixels);
  expect(upload.mock.calls[0][1]).toEqual(old);
  expect(upload.mock.calls[upload.mock.calls.length - 1][1]!.x).toBeGreaterThanOrEqual(64);
});

it('restores the last visible tile when the stroke ends before the next frame', () => {
  const { preview, presenter, frame } = begin('CPU');
  expect(frame()).toBe(true);
  const upload = presenter.updateActivePreview;
  const old = upload.mock.calls.find(([, r]) => r!.x < 64)![1];
  upload.mockClear();
  get().extendStroke({ x: 200, y: 32, pressure: 1, t: 16 });
  get().endStroke();
  const { doc, rev } = get();
  preview.committed(getDirtyRectHint(rev, doc)!.tiles!);
  const layer = activeLayer(doc)!;
  const other = { ...layer, id: 'other', pixels: layer.pixels!.slice() };
  expect(preview.restore(presenter, { ...doc, layers: [layer, other], activeLayerId: other.id })).toBe(true);
  expect(upload.mock.calls.find(([, r]) => r!.x === old!.x)?.[0]).toBe(layer.pixels);
});

it('skips restoration if the stroke layer was removed', () => {
  const { preview, presenter, frame } = begin('CPU');
  expect(frame()).toBe(true);
  presenter.updateActivePreview.mockClear();
  expect(preview.restore(presenter, { ...get().doc, layers: [] })).toBe(true);
  expect(presenter.updateActivePreview).not.toHaveBeenCalled();
});
