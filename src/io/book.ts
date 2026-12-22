import { uid } from '../core/document';
import { BLEND_MODES } from '../types';
import type { Layer, PaintBook, PaintDocument } from '../types';
import { fitsShapeVertexBudget } from '../vector/shape';
import { decodeProjectValue, encodeProjectValue, repairLegacyShapeSides, type ShapeSideRepair } from './project';

// Chromium CanvasRenderingContextHost::IsValidImageSize bounds.
const MAX_CANVAS_DIMENSION = 65535;
const MAX_CANVAS_AREA = 32768 * 8192;

export function createPaintBook(page: PaintDocument): PaintBook {
  return {
    version: 2,
    id: uid('book'),
    name: page.name,
    pages: [page],
    activePageId: page.id,
  };
}

export function isValidPageSize(width: number, height: number): boolean {
  return Number.isInteger(width) && width > 0 && width <= MAX_CANVAS_DIMENSION
    && Number.isInteger(height) && height > 0 && height <= MAX_CANVAS_DIMENSION
    && width * height <= MAX_CANVAS_AREA;
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value);
}

function validColor(value: unknown): boolean {
  return isRecord(value) && ['r', 'g', 'b', 'a'].every((channel) => finite(value[channel]));
}

export function validStrokeStyle(v: Record<string, unknown>): boolean {
  return [undefined, 'round', 'butt', 'square'].includes(v.lineCap as string)
    && [undefined, 'round', 'miter', 'bevel'].includes(v.lineJoin as string)
    && [undefined, 'round', 'flat', 'calligraphy', 'chalk', 'ink'].includes(v.brushTip as string);
}

function validStroke(value: unknown): boolean {
  return isRecord(value) && validColor(value.color) && finite(value.width)
    && validStrokeStyle(value)
    && (value.dashOffset === undefined || finite(value.dashOffset))
    && ['dash', 'dashArray'].every((key) => {
      const dash = value[key];
      return dash === undefined || (Array.isArray(dash) && dash.every(finite));
    });
}

function validPathPoints(value: unknown): boolean {
  return Array.isArray(value) && value.every((point) =>
    isRecord(point) && finite(point.x) && finite(point.y)
    && ['inX', 'inY', 'outX', 'outY'].every((key) => point[key] === undefined || finite(point[key])),
  );
}

function validPath(value: unknown): boolean {
  return isRecord(value) && typeof value.closed === 'boolean' && validPathPoints(value.points);
}

function validateEditableLayer(layer: Layer, isExtendedAdjustment?: (value: Layer['adjustment']) => boolean): void {
  const { textData, shapeData, vectorData, adjustment } = layer;
  if (textData !== undefined && (
    !isRecord(textData) || typeof textData.text !== 'string' || !finite(textData.x) || !finite(textData.y) || !validColor(textData.color)
    || [textData.scale, textData.letterSpacing, textData.maxWidth].some((value) => value !== undefined && !finite(value))
    || (textData.vertical !== undefined && typeof textData.vertical !== 'boolean')
    || (textData.align !== undefined && !['left', 'center', 'right', 'justify'].includes(textData.align))
    || (textData.pathPoints !== undefined && !validPathPoints(textData.pathPoints) && !validPath(textData.pathPoints))
  )) {
    throw new Error('Invalid book: malformed text layer data');
  }
  if (shapeData !== undefined && (
    !isRecord(shapeData) || !['rect', 'rounded-rect', 'ellipse', 'polygon', 'star', 'line'].includes(shapeData.shape)
    || ![shapeData.x, shapeData.y, shapeData.width, shapeData.height].every(finite)
    || [shapeData.cornerRadius, shapeData.sides, shapeData.innerRatio].some((value) => value !== undefined && !finite(value))
    || !isRecord(shapeData.style)
    || (shapeData.style.fill != null && !validColor(shapeData.style.fill))
    || (shapeData.style.stroke != null && !validStroke(shapeData.style.stroke))
  )) {
    throw new Error('Invalid book: malformed shape layer data');
  }
  if (vectorData !== undefined && (
    !isRecord(vectorData) || !Array.isArray(vectorData.subpaths) || !vectorData.subpaths.every((subpath) =>
      isRecord(subpath) && validPath(subpath.path)
      && (subpath.fill == null || validColor(subpath.fill))
      && (subpath.stroke == null || validStroke(subpath.stroke)),
    )
  )) {
    throw new Error('Invalid book: malformed vector layer data');
  }
  if (adjustment !== undefined && (
    !isRecord(adjustment) || (!['brightness-contrast', 'invert', 'grayscale', 'hue-saturation', 'levels'].includes(adjustment.type)
      && !isExtendedAdjustment?.(adjustment))
    || (adjustment.opts !== undefined && (!isRecord(adjustment.opts) || !Object.values(adjustment.opts).every(finite)))
  )) {
    throw new Error('Invalid book: malformed adjustment layer data');
  }
}

function validateGroupGraph(layers: Layer[]): void {
  const groupChildren = new Map<string, string[]>();
  for (const layer of layers) {
    if (layer.kind === 'group') groupChildren.set(layer.id, layer.children ?? []);
  }
  const incoming = new Map([...groupChildren.keys()].map((id) => [id, 0]));
  for (const children of groupChildren.values()) {
    const childIds = new Set<string>();
    for (const id of children) {
      if (!isId(id) || childIds.has(id)) throw new Error('Invalid book: invalid group child ID');
      childIds.add(id);
      // The existing editor skips child references left behind by layer removal.
      const count = incoming.get(id);
      if (count !== undefined) incoming.set(id, count + 1);
    }
  }
  const queue = [...incoming.entries()].filter(([, count]) => count === 0).map(([id]) => id);
  for (let i = 0; i < queue.length; i++) {
    for (const child of groupChildren.get(queue[i]) ?? []) {
      const count = incoming.get(child);
      if (count === undefined) continue;
      incoming.set(child, count - 1);
      if (count === 1) queue.push(child);
    }
  }
  if (queue.length !== groupChildren.size) throw new Error('Invalid book: cyclic layer groups');
}

export function validatePage(
  page: PaintDocument,
  mode: 'v1' | 'v2' | 'serialize',
  isExtendedAdjustment?: (value: Layer['adjustment']) => boolean,
): void {
  if (!isId(page.id) || typeof page.name !== 'string') throw new Error('Invalid book: missing page ID or name');
  if (!isValidPageSize(page.width, page.height) || !Number.isFinite(page.dpi) || page.dpi <= 0) {
    throw new Error('Invalid book: invalid page dimensions');
  }
  const pixelCount = page.width * page.height;
  const layerIds = new Set<string>();
  for (const layer of page.layers) {
    if (!isId(layer.id) || layerIds.has(layer.id)) {
      throw new Error('Invalid book: missing or duplicate layer ID');
    }
    if (
      typeof layer.name !== 'string' || typeof layer.visible !== 'boolean' || typeof layer.locked !== 'boolean'
      || typeof layer.clipping !== 'boolean' || !BLEND_MODES.includes(layer.blendMode)
      || !['raster', 'group', 'adjustment'].includes(layer.kind) || !finite(layer.opacity)
      || (layer.children !== undefined && (!Array.isArray(layer.children) || !layer.children.every((id) => typeof id === 'string')))
    ) {
      throw new Error('Invalid book: invalid layer properties');
    }
    layerIds.add(layer.id);
    if (mode === 'v2' && layer.kind === 'raster' && layer.pixels === undefined) {
      throw new Error('Invalid book: missing raster layer pixels');
    }
    if (layer.pixels !== undefined && (!(layer.pixels instanceof Uint8ClampedArray) || layer.pixels.length !== pixelCount * 4)) {
      throw new Error('Invalid book: incorrect layer pixel length');
    }
    if (layer.mask !== undefined && (!(layer.mask instanceof Uint8ClampedArray) || layer.mask.length !== pixelCount)) {
      throw new Error('Invalid book: incorrect layer mask length');
    }
    validateEditableLayer(layer, isExtendedAdjustment);
    if (mode !== 'v1' && layer.shapeData && !fitsShapeVertexBudget(layer.shapeData, page.height)) {
      throw new Error('Invalid book: too many shape vertices for the page');
    }
  }
  validateGroupGraph(page.layers);
  if (page.activeLayerId !== null && (
    typeof page.activeLayerId !== 'string' || (mode === 'v2' && !layerIds.has(page.activeLayerId))
  )) {
    throw new Error('Invalid book: unknown active layer ID');
  }
  const selection = page.selection;
  if (selection !== null && (
    !isRecord(selection) || selection.width !== page.width || selection.height !== page.height
    || !(selection.mask instanceof Uint8ClampedArray) || selection.mask.length !== pixelCount
  )) {
    throw new Error('Invalid book: incorrect selection dimensions');
  }
}

function withLegacyDefaults(page: PaintDocument): PaintDocument {
  const missingPixels = (layer: Layer) => layer.kind === 'raster' && layer.pixels === undefined;
  const missingActiveLayer = page.activeLayerId !== null && !page.layers.some((layer) => layer.id === page.activeLayerId);
  const layers = page.layers.some(missingPixels)
    ? page.layers.map((layer) => missingPixels(layer)
      ? { ...layer, pixels: new Uint8ClampedArray(page.width * page.height * 4) }
      : layer)
    : page.layers;
  if (layers === page.layers && !missingActiveLayer) return page;
  return { ...page, layers, activeLayerId: missingActiveLayer ? layers[layers.length - 1]?.id ?? null : page.activeLayerId };
}

function validatePageIds(pages: PaintDocument[], activePageId: string): void {
  const pageIds = new Set<string>();
  for (const page of pages) {
    if (pageIds.has(page.id)) throw new Error('Invalid book: duplicate page ID');
    pageIds.add(page.id);
  }
  if (!pageIds.has(activePageId)) throw new Error('Invalid book: unknown active page ID');
}

export function serializePaintBook(book: PaintBook): string {
  if (book.version !== 2 || !isId(book.id) || typeof book.name !== 'string' || !isId(book.activePageId)) {
    throw new Error('Invalid book: expected an ID, name, pages, and active page');
  }
  validatePageIds(book.pages, book.activePageId);
  const pages = book.pages.map((page) => {
    validatePage(page, 'serialize');
    return encodeProjectValue(withLegacyDefaults(page));
  });
  return JSON.stringify({
    version: book.version,
    id: book.id,
    name: book.name,
    pages,
    activePageId: book.activePageId,
  });
}

export function deserializePaintBook(json: string, onRepair?: (repair: ShapeSideRepair) => void): PaintBook {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error('Invalid book JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invalid book: root must be an object');
  }
  const { version, id, name, pages, activePageId } = value as Record<string, unknown>;
  if (version === 1) {
    const page = decodeProjectValue(value);
    validatePage(page, 'v1');
    const repairs = repairLegacyShapeSides(page);
    const book = createPaintBook(withLegacyDefaults(page));
    if (onRepair) repairs.forEach(onRepair);
    return book;
  }
  if (version !== 2) throw new Error('Unsupported book version');
  if (!isId(id) || typeof name !== 'string' || !isId(activePageId) || !Array.isArray(pages) || !pages.length) {
    throw new Error('Invalid book: expected an ID, name, pages, and active page');
  }

  const documents = pages.map((rawPage) => {
    const page = decodeProjectValue(rawPage);
    validatePage(page, 'v2');
    return page;
  });
  validatePageIds(documents, activePageId);
  return { version, id, name, pages: documents, activePageId };
}
