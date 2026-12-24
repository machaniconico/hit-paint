import { activeLayer, createRasterLayer } from '../core/document';
import { compositeAuto } from '../core/gpu-compositor';
import { isEmpty } from '../tools/selection-core';
import type { AppState } from './app-state';
import { pixelsEqual } from './layer-snapshots';
import type { Clip, ClipboardSlice, InsertSelection } from './selection-contract';
import { editableRasterLayer } from './slices/layer-slice';

export function edit(
  name: keyof ClipboardSlice, state: AppState, insert: InsertSelection,
  clipboard: Clip | undefined, save: (layer: Clip) => void,
) {
  const { doc } = state;
  const { width, height, selection } = doc;
  if (name === 'pasteSelection') {
    if (!clipboard?.pixels) return;
    const layer = createRasterLayer(width, height, 'ペースト');
    const stride = clipboard.width * 4;
    for (let y = 0; y < Math.min(height, clipboard.height); y++) {
      const start = y * stride;
      layer.pixels!.set(clipboard.pixels.subarray(start, start + Math.min(width * 4, stride)), y * width * 4);
    }
    insert('ペースト', layer);
    return;
  }

  const erase = name === 'deleteSelectionPixels' || name === 'cutSelection' || name === 'cutSelectionToLayer';
  if (erase && state.quickMaskMode) {
    if (name === 'deleteSelectionPixels') state.clearSelection();
    return;
  }
  if (name === 'deleteSelectionPixels' && state.maskEditMode) return;
  if ((!selection && name === 'deleteSelectionPixels') || (selection && isEmpty(selection))) return;
  const layer = erase ? editableRasterLayer(doc) : activeLayer(doc);
  const source = name === 'copyMergedSelection' ? compositeAuto(doc).data : layer?.pixels;
  if (!source) return;
  const copy = name === 'deleteSelectionPixels' ? undefined : createRasterLayer(width, height, '選択範囲のコピー');
  const after = erase ? source.slice() : undefined;
  for (let i = 0; i < width * height; i++) {
    const coverage = selection ? (selection.mask[i] ?? 0) / 255 : 1;
    if (!coverage) continue;
    const p = i * 4;
    if (copy?.pixels) {
      copy.pixels[p] = source[p];
      copy.pixels[p+1] = source[p+1];
      copy.pixels[p+2] = source[p+2];
      copy.pixels[p+3] = source[p+3] * coverage;
    }
    if (after) {
      after[p+3] = source[p+3] * (1 - coverage);
      if (!after[p+3]) after.fill(0, p, p+3);
    }
  }
  if (copy && (name === 'duplicateSelectionToLayer' || name === 'cutSelectionToLayer')) {
    insert(after ? '選択範囲を切り取ってレイヤーを作成' : copy.name, copy,
      after ? { before: source.slice(), after } : undefined);
    return;
  }
  if (copy?.pixels) save({ pixels: copy.pixels, width, height });
  if (after && layer && !pixelsEqual(source, after)) {
    const before = source.slice();
    source.set(after);
    state.commitEdit(copy ? '切り取り' : '消去', layer.id, before);
  }
}
