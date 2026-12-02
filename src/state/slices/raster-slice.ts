import type { LayerId, PaintDocument, RGBA } from '../../types';
import { activeLayer } from '../../core/document';
import { editableRasterLayer } from './layer-slice';
import { cloneStampDab, type CloneStampOptions } from '../../tools/clone-stamp';
import { moveLayerPixels } from '../../tools/transform';
import { worleyField, worleyToGrayscale } from '../../engine/cellular';
import { generateNoiseField, noiseToGrayscale } from '../../engine/perlin';
import { kaleidoscope, type KaleidoscopeOptions } from '../../tools/kaleidoscope';

export interface RasterSlice {
  /** 0..255 color match tolerance for the fill tool */
  fillTolerance: number;
  cloneSourceX: number | null;
  cloneSourceY: number | null;

  // painting
  pickColorAt: (x: number, y: number) => void;
  setFillTolerance: (n: number) => void;
  setCloneSource: (x: number, y: number) => void;
  applyCloneStamp: (dstX: number, dstY: number, radius?: number) => void;
  moveActiveLayer: (dx: number, dy: number) => void;

  // filters
  fillWithNoise: (opts?: { scale?: number; seed?: number }) => void;
  fillWithCellular: (opts?: { cellSize?: number; seed?: number }) => void;
  applyKaleidoscope: (opts?: Partial<KaleidoscopeOptions>) => void;
}

type RasterState = RasterSlice & {
  doc: PaintDocument;
  primary: RGBA;
  commitEdit: (label: string, layerId: LayerId, before: Uint8ClampedArray) => void;
};
type RasterSet = (
  update:
    | Partial<RasterState>
    | ((state: RasterState) => Partial<RasterState>),
) => void;
type RasterGet = () => RasterState;

export interface RasterSliceDeps {
  pixelsEqual: (a: Uint8ClampedArray | undefined, b: Uint8ClampedArray | undefined) => boolean;
}

export const createRasterSlice = (
  set: RasterSet,
  get: RasterGet,
  deps: RasterSliceDeps,
): RasterSlice => ({
  fillTolerance: 32,
  cloneSourceX: null,
  cloneSourceY: null,

  pickColorAt: (x, y) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels) return;
    const ix = Math.floor(x), iy = Math.floor(y);
    if (ix < 0 || iy < 0 || ix >= doc.width || iy >= doc.height) return;
    const o = (iy * doc.width + ix) * 4;
    const p = layer.pixels;
    set({ primary: { r: p[o], g: p[o + 1], b: p[o + 2], a: 255 } });
  },
  setFillTolerance: (n) => set({ fillTolerance: Math.max(0, Math.min(255, n)) }),
  setCloneSource: (x, y) => {
    set({ cloneSourceX: x, cloneSourceY: y });
  },
  applyCloneStamp: (dstX, dstY, radius) => {
    const { doc, cloneSourceX, cloneSourceY } = get();
    if (cloneSourceX === null || cloneSourceY === null) return;

    const layer = editableRasterLayer(doc);
    if (!layer?.visible) return;

    const before = layer.pixels.slice();
    const opts: CloneStampOptions = {
      srcX: cloneSourceX,
      srcY: cloneSourceY,
      dstX,
      dstY,
      radius: radius ?? 20,
    };
    cloneStampDab(layer.pixels, doc.width, doc.height, opts);

    if (!deps.pixelsEqual(before, layer.pixels)) {
      get().commitEdit('クローン', layer.id, before);
    }
  },
  moveActiveLayer: (dx, dy) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || layer.locked) return;
    const before = layer.pixels.slice();
    const moved = moveLayerPixels(layer.pixels, doc.width, doc.height, Math.round(dx), Math.round(dy));
    layer.pixels.set(moved);
    get().commitEdit('レイヤー移動', layer.id, before);
  },
  fillWithNoise: (opts) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    const next = noiseToGrayscale(generateNoiseField({
      width: doc.width,
      height: doc.height,
      scale: opts?.scale ?? 24,
      seed: opts?.seed ?? 1,
    }), doc.width, doc.height);
    layer.pixels.set(next);

    if (!deps.pixelsEqual(before, layer.pixels)) {
      get().commitEdit('ノイズ生成', layer.id, before);
    }
  },
  fillWithCellular: (opts) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    const next = worleyToGrayscale(worleyField({
      width: doc.width,
      height: doc.height,
      cellSize: opts?.cellSize ?? 32,
      seed: opts?.seed ?? 1,
    }), doc.width, doc.height);
    layer.pixels.set(next);

    if (!deps.pixelsEqual(before, layer.pixels)) {
      get().commitEdit('セルラーノイズ生成', layer.id, before);
    }
  },
  applyKaleidoscope: (opts) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    const next = kaleidoscope(layer.pixels, doc.width, doc.height, { segments: 6, ...opts });
    layer.pixels.set(next);
    get().commitEdit('万華鏡', layer.id, before);
  },
});
