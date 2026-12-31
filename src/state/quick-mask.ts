import { isValidStrokeCoord } from '../domain/stroke-coord';
import type { AppState } from './app-state';
import type { SetAppState } from './state-publication';
import { pixelsEqual } from './layer-snapshots';
import { isEmpty, combineSelection, type SelectionCombineMode } from '../tools/selection-core';
import type { PointerSample, RGBA, Selection } from '../types';
import { paintMaskDab } from '../tools/mask-paint';
import { floodFill } from '../tools/fill';

const luminance = ({ r, g, b }: RGBA) => Math.round(.2126 * r + .7152 * g + .0722 * b);

const qmPast: Uint8ClampedArray[] = [];
const qmFuture: Uint8ClampedArray[] = [];
let strokeBefore: Uint8ClampedArray | undefined;

export function captureDraft() {
  const past = qmPast.slice(), future = qmFuture.slice(), before = strokeBefore;
  return () => {
    qmPast.splice(0, qmPast.length, ...past);
    qmFuture.splice(0, qmFuture.length, ...future);
    strokeBefore = before;
  };
}

export function reset() {
  qmPast.length = qmFuture.length = 0;
  strokeBefore = undefined;
}

export function flags() {
  return { canUndo: !!qmPast.length, canRedo: !!qmFuture.length };
}

function record(before: Uint8ClampedArray, after: Uint8ClampedArray) {
  if (pixelsEqual(before, after)) return;
  qmFuture.length = 0;
  qmPast.push(before);
  // Limit retained coverage to 32 MiB, keeping at least one undo on large canvases.
  if (qmPast.length > Math.max(1, Math.min(60, 32 * 1024 ** 2 / before.length))) qmPast.shift();
}

export function replay(state: AppState, set: SetAppState, redo: boolean) {
  if (state.isStroking) return;
  const mask = (redo ? qmFuture : qmPast).pop();
  if (!mask) return;
  (redo ? qmPast : qmFuture).push(state.quickMaskBuffer!);
  set({ quickMaskBuffer: mask, previewRev: state.previewRev + 1 });
}

export function toggle({ doc, quickMaskBuffer, setSelection }: AppState, set: SetAppState) {
  const { width, height } = doc;
  if (!quickMaskBuffer) {
    set({ quickMaskMode: true, quickMaskBuffer: doc.selection?.mask.slice() ?? new Uint8ClampedArray(width * height) });
    return;
  }
  set({ quickMaskMode: false, quickMaskBuffer: null });
  const draft = { width, height, mask: quickMaskBuffer };
  if (doc.selection ? pixelsEqual(doc.selection.mask, quickMaskBuffer) : isEmpty(draft)) return;
  setSelection({ width, height, mask: quickMaskBuffer.slice() });
}

// Selection gestures in Quick Mask edit the same draft and share its single undo step.
export function combine(state: AppState, set: SetAppState, selection: Selection | null, mode: SelectionCombineMode) {
  const { width, height } = state.doc;
  const mask = state.quickMaskBuffer!;
  if (!selection && mode !== 'replace') return;
  const next = selection ? combineSelection({ width, height, mask }, selection, mode).mask : new Uint8ClampedArray(mask.length);
  record(mask, next);
  set({ quickMaskBuffer: next });
}

let previous: PointerSample | undefined;
export function paint(state: AppState, set: SetAppState, point: PointerSample, begin = false) {
  if (begin) {
    previous = undefined;
    strokeBefore = state.quickMaskBuffer!.slice();
  }
  paintPoints(state, [point]);
  set({ isStroking: true, previewRev: state.previewRev + 1 });
}

export function paintBatch(state: AppState, set: SetAppState, points: readonly PointerSample[]) {
  paintPoints(state, points);
  set({ previewRev: state.previewRev + 1 });
}

function paintPoints(state: AppState, points: readonly PointerSample[]) {
  const { doc, brush, tool, primary, quickMaskBuffer } = state;
  const dab = {
    radius: Math.max(.5, brush.size / 2), hardness: brush.hardness,
    flow: brush.flow * brush.opacity, value: tool === 'eraser' ? 0 : luminance(primary),
  };
  const spacing = Math.max(1, dab.radius / 4);
  // Start after the last emitted dab so a move never re-applies its opacity.
  for (const point of points) {
    if (!isValidStrokeCoord(point.x, point.y)) continue;
    const isFirst = !previous;
    const start = isFirst ? point : previous!;
    const dx = point.x - start.x, dy = point.y - start.y;
    const dist = Math.hypot(dx, dy);
    const steps = isFirst ? 1 : Math.ceil(dist / spacing);
    if (!Number.isFinite(dist) || !Number.isFinite(steps) || steps > 1e6) continue;
    for (let i = 1; i <= steps; i++) {
      paintMaskDab(quickMaskBuffer!, doc.width, doc.height, {
        ...dab, x: start.x + dx * i / steps, y: start.y + dy * i / steps,
      });
    }
    previous = point;
  }
}

export function finish(state: AppState, set: SetAppState) {
  previous = undefined;
  if (strokeBefore) record(strokeBefore, state.quickMaskBuffer!);
  strokeBefore = undefined;
  set({ isStroking: false });
}

export function fill(state: AppState, set: SetAppState, x?: number, y?: number) {
  const { primary, doc, fillTolerance, previewRev } = state;
  const mask = state.quickMaskBuffer!;
  const before = mask.slice();
  const value = luminance(primary);
  if (x === undefined || y === undefined) mask.fill(value);
  else {
    // Store coverage in the red channel to reuse the scanline fill and its tolerance rules.
    const pixels = new Uint8ClampedArray(mask.length * 4);
    for (let i = 0; i < mask.length; i++) pixels[i * 4] = mask[i];
    floodFill(pixels, doc.width, doc.height, Math.floor(x), Math.floor(y),
      { r: value, g: 0, b: 0, a: 0 }, fillTolerance);
    for (let i = 0; i < mask.length; i++) mask[i] = pixels[i * 4];
  }
  record(before, mask);
  set({ previewRev: previewRev + 1 });
}
