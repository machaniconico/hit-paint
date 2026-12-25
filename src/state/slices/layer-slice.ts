import type { AdjustmentSpec, Layer, LayerId, PaintDocument } from '../../types';
import {
  activeLayer,
  createAdjustmentLayer,
  createGroupLayer,
  createLayerMask,
  findLayer,
  layerIndex,
} from '../../core/document';
import { addToGroup, removeFromGroup } from '../../core/group-ops';
import { alignOffset, opaqueBounds, translatePixels, type AlignMode } from '../../core/layer-bounds';
import { blendBuffer } from '../../core/compositor';
import { pixelsEqual, withLayerPatch } from '../layer-snapshots';
import { flipHorizontal, flipVertical, rotate180, rotate90CCW, rotate90CW } from '../../tools/layer-transform';
import type { HistorySlice } from './history-slice';

export function editableRasterLayer(doc: PaintDocument): (Layer & { pixels: Uint8ClampedArray }) | undefined {
  const layer = activeLayer(doc);
  if (!layer?.pixels || layer.kind !== 'raster' || layer.locked) return;
  return layer as Layer & { pixels: Uint8ClampedArray };
}

function adjustmentLayerName(type: AdjustmentSpec['type']): string {
  switch (type) {
    case 'brightness-contrast': return '明るさ・コントラスト';
    case 'invert': return '階調反転';
    case 'grayscale': return 'グレースケール';
    case 'hue-saturation': return '色相・彩度';
    case 'levels': return 'レベル';
    case 'tone-curve': return 'トーンカーブ';
    case 'gradient-map': return 'グラデーションマップ';
  }
}

function fitRotatedPixels(
  rotated: { pixels: Uint8ClampedArray; width: number; height: number },
  width: number,
  height: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  const offsetX = Math.floor((width - rotated.width) / 2);
  const offsetY = Math.floor((height - rotated.height) / 2);

  for (let y = 0; y < rotated.height; y += 1) {
    const dstY = y + offsetY;
    if (dstY < 0 || dstY >= height) continue;

    for (let x = 0; x < rotated.width; x += 1) {
      const dstX = x + offsetX;
      if (dstX < 0 || dstX >= width) continue;

      const source = (y * rotated.width + x) * 4;
      const target = (dstY * width + dstX) * 4;
      out[target] = rotated.pixels[source];
      out[target + 1] = rotated.pixels[source + 1];
      out[target + 2] = rotated.pixels[source + 2];
      out[target + 3] = rotated.pixels[source + 3];
    }
  }

  return out;
}

export interface LayerSlice {
  maskEditMode: boolean;

  // layers
  addAdjustmentLayer: (type: AdjustmentSpec['type'], opts?: Record<string, number>) => void;
  selectLayer: (id: LayerId) => void;
  moveLayer: (id: LayerId, dir: -1 | 1) => void;
  flipActiveLayer: (axis: 'h' | 'v') => void;
  rotateActiveLayer: (dir: 'cw' | 'ccw' | '180') => void;
  alignActiveLayer: (mode: AlignMode) => void;
  setMaskEditMode: (on: boolean) => void;
  addGroup: () => void;
  moveLayerToGroupAction: (layerId: LayerId, groupId: LayerId) => void;
  removeLayerFromGroupAction: (layerId: LayerId, groupId: LayerId) => void;
  mergeDown: (id: LayerId) => void;
  addLayerMask: (id: LayerId) => void;
}

type LayerState = LayerSlice & {
  doc: PaintDocument;
  rev: number;
  commitEdit: HistorySlice['commitEdit'];
};
type LayerSet = (
  update:
    | Partial<LayerState>
    | ((state: LayerState) => Partial<LayerState>),
) => void;
type LayerGet = () => LayerState;

function commitRasterTransform(
  set: LayerSet,
  get: LayerGet,
  layer: Layer & { pixels: Uint8ClampedArray },
  pixels: Uint8ClampedArray,
  label: string,
): void {
  const before = layer.pixels.slice();
  const { balloonData } = layer;
  if (balloonData) {
    set({ doc: withLayerPatch(get().doc, layer, { pixels, balloonData: undefined }) });
  } else {
    layer.pixels.set(pixels);
  }
  get().commitEdit(label, layer.id, before, undefined, balloonData && { balloonData });
}

export const createLayerSlice = (set: LayerSet, get: LayerGet): LayerSlice => ({
  maskEditMode: false,

  addAdjustmentLayer: (type, opts) => {
    const { doc } = get();
    const layer = createAdjustmentLayer(type, opts, adjustmentLayerName(type));
    const idx = doc.activeLayerId ? layerIndex(doc, doc.activeLayerId) + 1 : doc.layers.length;
    const layers = [...doc.layers];
    layers.splice(idx, 0, layer);
    set({ doc: { ...doc, layers, activeLayerId: layer.id }, rev: get().rev + 1 });
  },
  selectLayer: (id) => set({ doc: { ...get().doc, activeLayerId: id } }),
  moveLayer: (id, dir) => {
    const { doc } = get();
    const i = layerIndex(doc, id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= doc.layers.length) return;
    const layers = [...doc.layers];
    [layers[i], layers[j]] = [layers[j], layers[i]];
    set({ doc: { ...doc, layers }, rev: get().rev + 1 });
  },
  flipActiveLayer: (axis) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const next = axis === 'h'
      ? flipHorizontal(layer.pixels, doc.width, doc.height)
      : flipVertical(layer.pixels, doc.width, doc.height);
    commitRasterTransform(set, get, layer, next, axis === 'h' ? '左右反転' : '上下反転');
  },
  rotateActiveLayer: (dir) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const next = dir === '180'
      ? rotate180(layer.pixels, doc.width, doc.height).pixels
      : fitRotatedPixels(
        dir === 'cw'
          ? rotate90CW(layer.pixels, doc.width, doc.height)
          : rotate90CCW(layer.pixels, doc.width, doc.height),
        doc.width,
        doc.height,
      );
    commitRasterTransform(set, get, layer, next, dir === 'cw' ? '時計回りに回転' : dir === 'ccw' ? '反時計回りに回転' : '180度回転');
  },
  alignActiveLayer: (mode) => {
    const { doc } = get();
    const layer = editableRasterLayer(doc);
    if (!layer) return;

    const bounds = opaqueBounds(layer.pixels, doc.width, doc.height);
    if (!bounds) return;

    const offset = alignOffset(bounds, { w: doc.width, h: doc.height }, mode);
    if (offset.dx === 0 && offset.dy === 0) return;

    const pixels = translatePixels(layer.pixels, doc.width, doc.height, offset.dx, offset.dy);
    commitRasterTransform(set, get, layer, pixels, 'レイヤー整列');
  },
  setMaskEditMode: (on) => set({ maskEditMode: on }),
  addGroup: () => {
    const { doc } = get();
    const activeId = doc.activeLayerId;
    const group = createGroupLayer(`グループ ${doc.layers.filter((l) => l.kind === 'group').length + 1}`, activeId ? [activeId] : []);
    const insertAt = activeId ? layerIndex(doc, activeId) + 1 : doc.layers.length;
    const layers = [...doc.layers];
    layers.splice(insertAt, 0, group);
    set({ doc: { ...doc, layers, activeLayerId: group.id }, rev: get().rev + 1 });
  },
  moveLayerToGroupAction: (layerId, groupId) => {
    const { doc } = get();
    const groups = new Map(doc.layers
      .filter((layer) => layer.kind === 'group')
      .map((layer) => [layer.id, layer.children ?? []]));
    const descendants = new Set([layerId]);
    for (const id of descendants) {
      if (id === groupId) return;
      for (const childId of groups.get(id) ?? []) descendants.add(childId);
    }
    set({ doc: addToGroup(doc, layerId, groupId), rev: get().rev + 1 });
  },
  removeLayerFromGroupAction: (layerId, groupId) => {
    const { doc } = get();
    set({ doc: removeFromGroup(doc, layerId, groupId), rev: get().rev + 1 });
  },
  mergeDown: (id) => {
    const { doc } = get();
    const i = layerIndex(doc, id);
    if (i <= 0) return;
    const top = doc.layers[i];
    const bottom = doc.layers[i - 1];
    if (!top.pixels || !bottom.pixels) return;
    blendBuffer(bottom.pixels, top.pixels, top.opacity, top.blendMode, top.mask);
    const layers = doc.layers.filter((l) => l.id !== id);
    set({ doc: { ...doc, layers, activeLayerId: bottom.id }, rev: get().rev + 1 });
  },
  addLayerMask: (id) => {
    const { doc } = get();
    const layer = findLayer(doc, id);
    if (!layer) return;
    const mask = createLayerMask(doc.width, doc.height, 255);
    if (pixelsEqual(layer.mask, mask)) return;
    set({ doc: withLayerPatch(doc, layer, { mask }), rev: get().rev + 1 });
  },
});
