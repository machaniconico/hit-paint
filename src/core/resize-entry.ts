import type { Layer, LayerId, PaintDocument, PathPoint, Selection, Timeline } from '../types';
import { fitsShapeVertexBudget } from './shape-budget';
import { copyMappedBuffer, mappedOverlap, type CropRect } from './doc-ops';
import { SOURCE_DIMS_DECLINED } from './history';

interface CanvasSize {
  width: number;
  height: number;
}

type BandBytes = Uint8ClampedArray[];

type CoordinateRounding = Map<string, { translated: number; original: number }>;

interface OutsideLayer {
  pixels?: BandBytes;
  mask?: BandBytes;
  rounding?: CoordinateRounding;
}

interface OutsideCanvas {
  frames: Map<string, Map<LayerId, OutsideLayer>>;
  selections?: Map<symbol, BandBytes>;
}

// Resizes preserve mask identity. Replacing a saved channel starts a new identity
// even when the channel ID stays the same.
const selectionIdentities = new WeakMap<Selection, symbol>();

// A deep clone preserves selection order but creates new WeakMap keys.
export function copyDocumentSelectionIdentities(from: PaintDocument, to: PaintDocument): void {
  const copy = (source: Selection, target: Selection) => {
    const identity = selectionIdentities.get(source);
    if (identity) selectionIdentities.set(target, identity);
  };
  if (from.selection && to.selection) copy(from.selection, to.selection);
  from.savedSelections?.forEach((selection, index) => copy(selection, to.savedSelections![index]));
}

interface ResizeEntry {
  from: CanvasSize;
  to: CanvasSize;
  dx: number;
  dy: number;
  outsideFrom: OutsideCanvas;
  outsideTo: OutsideCanvas;
}

export function createResizeEntry(from: CanvasSize, to: CanvasSize, dx: number, dy: number): ResizeEntry {
  return {
    from: { width: from.width, height: from.height },
    to,
    dx,
    dy,
    outsideFrom: { frames: new Map() },
    outsideTo: { frames: new Map() },
  };
}

function outsideRects(source: CanvasSize, target: CanvasSize, dx: number, dy: number): CropRect[] {
  const { width, height } = source;
  const overlap = mappedOverlap(width, height, target.width, target.height, dx, dy);
  if (!overlap) return [{ x: 0, y: 0, w: width, h: height }];

  const { x, y, w, h } = overlap;
  return [
    { x: 0, y: 0, w: width, h: y },
    { x: 0, y: y + h, w: width, h: height - y - h },
    { x: 0, y, w: x, h },
    { x: x + w, y, w: width - x - w, h },
  ].filter((rect) => rect.w > 0 && rect.h > 0);
}

function captureOutside(
  buffer: Uint8ClampedArray | undefined,
  size: CanvasSize,
  channels: number,
  rects: CropRect[],
): BandBytes | undefined {
  if (!buffer || rects.length === 0) return undefined;
  return rects.map(({ x, y, w, h }) =>
    copyMappedBuffer(buffer, size.width, size.height, w, h, channels, -x, -y),
  );
}

function restoreOutside(
  buffer: Uint8ClampedArray,
  width: number,
  channels: number,
  rects: CropRect[],
  bands: BandBytes,
): void {
  rects.forEach(({ x, y, w, h }, index) => {
    const band = bands[index];
    const stride = w * channels;
    for (let row = 0; row < h; row += 1) {
      buffer.set(band.subarray(row * stride, (row + 1) * stride), ((y + row) * width + x) * channels);
    }
  });
}

function translateLayer(
  layer: Layer,
  dx: number,
  dy: number,
  previous?: CoordinateRounding,
): { layer: Layer; rounding?: CoordinateRounding } {
  if (dx === 0 && dy === 0) return { layer };
  let rounding: CoordinateRounding | undefined;
  const translate = (position: number, delta: number, key: string): number => {
    if (delta === 0) return position;
    const saved = previous?.get(key);
    const translated = saved && Object.is(position, saved.translated) ? saved.original : position + delta;
    // Integer translation can round fractional values. Retain only the original
    // values that the inverse cannot reconstruct, and only reuse them if untouched.
    if (!Object.is(translated - delta, position)) {
      rounding ??= new Map();
      rounding.set(key, { translated, original: position });
    }
    return translated;
  };
  const translatePoint = (point: PathPoint, key: string): PathPoint => {
    const next = { ...point, x: translate(point.x, dx, key + '.x'), y: translate(point.y, dy, key + '.y') };
    for (const field of ['inX', 'outX'] as const) {
      if (point[field] !== undefined) next[field] = translate(point[field], dx, key + '.' + field);
    }
    for (const field of ['inY', 'outY'] as const) {
      if (point[field] !== undefined) next[field] = translate(point[field], dy, key + '.' + field);
    }
    return next;
  };

  const { textData, shapeData, vectorData, balloonData } = layer;
  const translated: Layer = {
    ...layer,
    // Text path points are relative to the text origin.
    textData: textData && {
      ...textData,
      x: translate(textData.x, dx, 'text.x'),
      y: translate(textData.y, dy, 'text.y'),
    },
    shapeData: shapeData && {
      ...shapeData,
      x: translate(shapeData.x, dx, 'shape.x'),
      y: translate(shapeData.y, dy, 'shape.y'),
    },
    balloonData: balloonData && {
      ...balloonData,
      cx: translate(balloonData.cx, dx, 'balloon.cx'),
      cy: translate(balloonData.cy, dy, 'balloon.cy'),
      tails: balloonData.tails.map((tail, index) => ({
        ...tail,
        tipX: translate(tail.tipX, dx, 'balloon.' + index + '.tipX'),
        tipY: translate(tail.tipY, dy, 'balloon.' + index + '.tipY'),
      })),
    },
    vectorData: vectorData && {
      ...vectorData,
      subpaths: vectorData.subpaths.map((subpath, subpathIndex) => ({
        ...subpath,
        path: {
          ...subpath.path,
          points: subpath.path.points.map((point, pointIndex) => translatePoint(point, 'vector.' + subpathIndex + '.' + pointIndex)),
        },
      })),
    },
  };
  return { layer: translated, rounding };
}

interface ResizeResult {
  doc: PaintDocument;
  timeline: Timeline;
  entry: ResizeEntry;
}

export function applyResizeEntry(
  entry: ResizeEntry,
  doc: PaintDocument,
  timeline: Timeline,
  currentIndex: number,
  undo: boolean,
): ResizeResult | typeof SOURCE_DIMS_DECLINED | null {
  const source = undo ? entry.to : entry.from;
  const target = undo ? entry.from : entry.to;
  const dx = undo ? -entry.dx : entry.dx;
  const dy = undo ? -entry.dy : entry.dy;
  if (doc.width !== source.width || doc.height !== source.height) return SOURCE_DIMS_DECLINED;

  // The document is authoritative for the current frame, including unsnapshotted edits.
  const layersAt = (index: number) => index === currentIndex ? doc.layers : timeline.frames[index].layers;
  if (timeline.frames.some((_, index) => layersAt(index).some((layer) =>
    layer.shapeData && !fitsShapeVertexBudget(layer.shapeData, target.height),
  ))) return null;

  const sourceRects = outsideRects(source, target, dx, dy);
  const targetRects = outsideRects(target, source, -dx, -dy);
  const saved = undo ? entry.outsideFrom : entry.outsideTo;
  const captured: OutsideCanvas = { frames: new Map() };

  const move = (buffer: Uint8ClampedArray, channels: number, outside?: BandBytes) => {
    const moved = copyMappedBuffer(buffer, source.width, source.height, target.width, target.height, channels, dx, dy);
    if (outside) restoreOutside(moved, target.width, channels, targetRects, outside);
    return moved;
  };

  const frames = timeline.frames.map((frame, index) => {
    const savedLayers = saved.frames.get(frame.id);
    const capturedLayers = new Map<LayerId, OutsideLayer>();
    const layers = layersAt(index).map((layer) => {
      const previous = savedLayers?.get(layer.id);
      const pixels = captureOutside(layer.pixels, source, 4, sourceRects);
      const mask = captureOutside(layer.mask, source, 1, sourceRects);
      const translated = translateLayer(layer, dx, dy, previous?.rounding);
      if (pixels || mask || translated.rounding) capturedLayers.set(layer.id, { pixels, mask, rounding: translated.rounding });
      return {
        ...translated.layer,
        pixels: layer.pixels && move(layer.pixels, 4, previous?.pixels),
        mask: layer.mask && move(layer.mask, 1, previous?.mask),
      };
    });
    if (capturedLayers.size) captured.frames.set(frame.id, capturedLayers);
    return { ...frame, layers };
  });

  const moveSelection = <T extends Selection>(selection: T): T => {
    const identity = selectionIdentities.get(selection) ?? Symbol();
    const bands = captureOutside(selection.mask, source, 1, sourceRects);
    if (bands) (captured.selections ??= new Map()).set(identity, bands);
    const moved = { ...selection, ...target, mask: move(selection.mask, 1, saved.selections?.get(identity)) };
    selectionIdentities.set(moved, identity);
    return moved;
  };

  return {
    doc: {
      ...doc,
      ...target,
      layers: frames[currentIndex].layers,
      selection: doc.selection && moveSelection(doc.selection),
      savedSelections: doc.savedSelections?.map(moveSelection),
    },
    timeline: { ...timeline, frames, currentIndex },
    // Once applied, only the side that just became hidden needs storage.
    entry: {
      ...entry,
      outsideFrom: undo ? { frames: new Map() } : captured,
      outsideTo: undo ? captured : { frames: new Map() },
    },
  };
}
