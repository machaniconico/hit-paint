import type { BrushSettings, Layer, LayerId, PaintDocument, RGBA } from '../../types';
import { activeLayer } from '../../core/document';
import { editableRasterLayer } from './layer-slice';
import type { HistorySlice } from './history-slice';
import type { LiquifyMode } from './tool-slice';
import { bloatDab, pinchDab, pushDab } from '../../tools/liquify';
import { markPixelsChanged } from '../../core/pixel-revisions';
import { cloneStampDab, type CloneStampOptions } from '../../tools/clone-stamp';
import { moveLayerPixels } from '../../tools/transform';
import { worleyField, worleyToGrayscale } from '../../engine/cellular';
import { generateNoiseField, noiseToGrayscale } from '../../engine/perlin';
import { kaleidoscope, type KaleidoscopeOptions } from '../../tools/kaleidoscope';
import { fillLinearGradient } from '../../tools/gradient';
import { generateGradient, type GradientSpec } from '../../engine/gradient';
import { meshWarp, type MeshGrid } from '../../tools/mesh-warp';
import { perspectiveWarp, type Quad } from '../../tools/perspective';
import { rasterizeFill, rasterizeStroke, type VectorPath } from '../../vector/path';
import { floodFill } from '../../tools/fill';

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
  applyGradient: (x0: number, y0: number, x1: number, y1: number) => void;
  addPenPoint: (x: number, y: number) => void;
  closePenPath: () => void;
  commitPenPath: (mode: 'fill' | 'stroke', width?: number) => void;
  cancelPenPath: () => void;

  // warps
  applyPerspective: (dst: Quad) => void;
  applyMeshWarp: (grid: MeshGrid) => void;

  // filters
  fillWithGradient: (spec?: Partial<GradientSpec>) => void;
  fillWithNoise: (opts?: { scale?: number; seed?: number }) => void;
  fillWithCellular: (opts?: { cellSize?: number; seed?: number }) => void;
  applyKaleidoscope: (opts?: Partial<KaleidoscopeOptions>) => void;
}

type RasterState = RasterSlice & {
  doc: PaintDocument;
  primary: RGBA;
  secondary: RGBA;
  penPath: VectorPath | null;
  rev: number;
  commitEdit: HistorySlice['commitEdit'];
};
type RasterSet = (
  update:
    | Partial<RasterState>
    | ((state: RasterState) => Partial<RasterState>),
) => void;
type RasterGet = () => RasterState;

export interface RasterSliceDeps {
  pixelsEqual: (a: Uint8ClampedArray | undefined, b: Uint8ClampedArray | undefined) => boolean;
  withLayerPatch: (doc: PaintDocument, layer: Layer | undefined, patch: Partial<Layer>) => PaintDocument;
}

function warpActiveRaster<T>(
  get: RasterGet,
  set: RasterSet,
  deps: RasterSliceDeps,
  label: string,
  warp: (pixels: Uint8ClampedArray, width: number, height: number, target: T) => Uint8ClampedArray,
  target: T,
): void {
  const { doc } = get();
  const layer = editableRasterLayer(doc);
  if (!layer) return;

  const before = layer.pixels.slice();
  const pixels = warp(layer.pixels, doc.width, doc.height, target);
  if (pixels.length !== before.length) return;

  const layerId = layer.id;
  set({ doc: deps.withLayerPatch(doc, layer, { pixels }) });

  if (!deps.pixelsEqual(before, pixels)) {
    get().commitEdit(label, layerId, before);
  } else {
    set({ rev: get().rev + 1 });
  }
}

export function floodFillRaster(
  { doc, primary, fillTolerance }: Pick<RasterState, 'doc' | 'primary' | 'fillTolerance'>,
  x: number,
  y: number,
  recordEdit: (layer: Layer, pixels: Uint8ClampedArray) => void,
): void {
  const layer = activeLayer(doc);
  if (!layer?.pixels || layer.locked) return;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const ix = Math.floor(x), iy = Math.floor(y);
  if (ix < 0 || iy < 0 || ix >= doc.width || iy >= doc.height) return;
  const pixels = layer.pixels.slice();
  if (floodFill(pixels, doc.width, doc.height, ix, iy, primary, fillTolerance, doc.selection?.mask ?? null)) {
    recordEdit(layer, pixels);
  }
}

type LiquifyDabState = {
  doc: PaintDocument;
  brush: BrushSettings;
  liquifyMode: LiquifyMode;
  previewRev: number;
  rev: number;
};
type LiquifyDabPatch = {
  isStroking?: boolean;
  previewRev?: number;
  rev?: number;
};
type LiquifyDabSet = (
  update: LiquifyDabPatch,
  replace?: boolean,
  stage?: { mask?: null },
) => void;
type LiquifyDabGet = () => LiquifyDabState;

export function paintLiquifyDab(
  get: LiquifyDabGet, set: LiquifyDabSet, x: number, y: number, dx = 0, dy = 0, begin = false,
): void {
  const { doc, brush, liquifyMode, previewRev, rev } = get();
  const layer = editableRasterLayer(doc);
  const preview = begin ? { isStroking: true, previewRev: previewRev + 1 } : undefined;
  if (!layer?.visible) {
    if (preview) set(preview, undefined, { mask: null });
    return;
  }

  const before = layer.pixels.slice();
  const radius = Math.max(0.5, brush.size / 2);
  const strength = Math.max(0, Math.min(1, brush.opacity * brush.flow));

  switch (liquifyMode) {
    case 'push':
      pushDab(layer.pixels, doc.width, doc.height, {
        x,
        y,
        radius,
        dx,
        dy,
        strength,
      });
      break;
    case 'bloat':
      bloatDab(layer.pixels, doc.width, doc.height, { x, y, radius, strength });
      break;
    case 'pinch':
      pinchDab(layer.pixels, doc.width, doc.height, { x, y, radius, strength });
      break;
  }

  if (doc.selection) {
    for (let pi = 0; pi < doc.selection.mask.length; pi += 1) {
      const coverage = doc.selection.mask[pi] / 255;
      if (coverage >= 1) continue;
      const start = pi * 4;
      for (let i = start; i < start + 4; i += 1) {
        layer.pixels[i] = before[i] + (layer.pixels[i] - before[i]) * coverage;
      }
    }
  }

  markPixelsChanged(layer.pixels);
  set({ ...preview, rev: rev + 1 }, undefined, begin ? { mask: null } : undefined);
}

function compositeMaskWithColor(
  target: Uint8ClampedArray,
  color: RGBA,
  mask: Uint8ClampedArray,
  selection?: Uint8ClampedArray | null,
): void {
  const sourceAlpha = color.a / 255;
  if (sourceAlpha <= 0) return;

  for (let i = 0; i < mask.length; i += 1) {
    let alpha = (mask[i] / 255) * sourceAlpha;
    if (selection) alpha *= selection[i] / 255;
    if (alpha <= 0) continue;

    const offset = i * 4;
    const destAlpha = target[offset + 3] / 255;
    const outAlpha = alpha + destAlpha * (1 - alpha);
    if (outAlpha <= 0) continue;

    target[offset] = (color.r * alpha + target[offset] * destAlpha * (1 - alpha)) / outAlpha;
    target[offset + 1] = (color.g * alpha + target[offset + 1] * destAlpha * (1 - alpha)) / outAlpha;
    target[offset + 2] = (color.b * alpha + target[offset + 2] * destAlpha * (1 - alpha)) / outAlpha;
    target[offset + 3] = outAlpha * 255;
  }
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
    const x = Math.round(dx);
    const y = Math.round(dy);
    const pixels = moveLayerPixels(layer.pixels, doc.width, doc.height, x, y);
    const { balloonData } = layer;
    if (balloonData) {
      set({ doc: deps.withLayerPatch(doc, layer, {
        pixels,
        balloonData: {
          ...balloonData,
          cx: balloonData.cx + x,
          cy: balloonData.cy + y,
          tails: balloonData.tails.map((tail) => ({ ...tail, tipX: tail.tipX + x, tipY: tail.tipY + y })),
        },
      }) });
    } else {
      layer.pixels.set(pixels);
    }
    get().commitEdit('レイヤー移動', layer.id, before, undefined, balloonData && { balloonData });
  },
  applyGradient: (x0, y0, x1, y1) => {
    const { doc, primary, secondary } = get();
    const layer = editableRasterLayer(doc);
    if (!layer?.visible) return;

    const before = layer.pixels.slice();
    const endColor = secondary.a > 0 ? secondary : { ...primary, a: 0 };
    fillLinearGradient(layer.pixels, doc.width, doc.height, {
      x0,
      y0,
      x1,
      y1,
      stops: [
        { t: 0, color: primary },
        { t: 1, color: endColor },
      ],
      mask: doc.selection?.mask ?? null,
    });

    if (!deps.pixelsEqual(before, layer.pixels)) {
      get().commitEdit('グラデーション', layer.id, before);
    }
  },
  addPenPoint: (x, y) => {
    const point = { x, y };
    const path = get().penPath;
    set({
      penPath: path
        ? { ...path, points: [...path.points, point] }
        : { closed: false, points: [point] },
    });
  },
  closePenPath: () => {
    const path = get().penPath;
    if (!path) return;
    set({ penPath: { ...path, closed: true } });
  },
  commitPenPath: (mode, width = 2) => {
    const { doc, penPath, primary } = get();
    if (!penPath) return;

    const layer = editableRasterLayer(doc);
    if (!layer?.visible) {
      set({ penPath: null });
      return;
    }

    const mask = mode === 'fill'
      ? rasterizeFill(penPath, doc.width, doc.height)
      : rasterizeStroke(penPath, doc.width, doc.height, width);
    const before = layer.pixels.slice();
    compositeMaskWithColor(layer.pixels, primary, mask, doc.selection?.mask ?? null);
    set({ penPath: null });

    if (!deps.pixelsEqual(before, layer.pixels)) {
      get().commitEdit(mode === 'fill' ? 'ペン塗り' : 'ペン線', layer.id, before);
    } else {
      set({ rev: get().rev + 1 });
    }
  },
  cancelPenPath: () => set({ penPath: null }),
  applyPerspective: (dst) => warpActiveRaster(get, set, deps, 'パース変形', perspectiveWarp, dst),
  applyMeshWarp: (grid) => warpActiveRaster(get, set, deps, 'メッシュワープ', meshWarp, grid),
  fillWithGradient: (spec) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const before = layer.pixels.slice();
    const defaultSpec: GradientSpec = {
      kind: 'linear',
      x0: 0,
      y0: 0,
      x1: doc.width,
      y1: 0,
      stops: [
        { offset: 0, color: { r: 0, g: 0, b: 0, a: 255 } },
        { offset: 1, color: { r: 255, g: 255, b: 255, a: 255 } },
      ],
    };
    const mergedSpec: GradientSpec = {
      ...defaultSpec,
      ...spec,
      stops: spec?.stops ?? defaultSpec.stops,
    };

    layer.pixels.set(generateGradient(doc.width, doc.height, mergedSpec));

    if (!deps.pixelsEqual(before, layer.pixels)) {
      get().commitEdit('グラデーション', layer.id, before);
    }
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
