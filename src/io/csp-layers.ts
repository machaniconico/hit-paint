import type { Database, SqlValue } from 'sql.js';

import { createGroupLayer, createRasterLayer } from '../core/document';
import type { BlendMode, Layer, RGBA } from '../types';

import { inflateExact } from './hitbook-codecs';

const TILE_SIDE = 256;
const TILE_PIXELS = TILE_SIDE ** 2;
const MAX_LAYERS = 10_000;
const MAX_FOLDER_DEPTH = 128;
const MAX_TILE_RECORDS = 65_536;
const MAX_RASTER_BYTES = 512 * 1024 * 1024;
const MAX_ATTEMPTED_RASTER_BYTES = MAX_RASTER_BYTES * 2;
const textDecoder = new TextDecoder();

type Row = Record<string, SqlValue | undefined>;

interface CanvasSize {
  sourceWidth: number;
  sourceHeight: number;
  width: number;
  height: number;
}

// CSP's stored IDs differ from the order in the layer blend menu.
const BLEND_MODES: Readonly<Partial<Record<number, BlendMode>>> = {
  0: 'normal', 1: 'darken', 2: 'multiply', 3: 'color-burn', 4: 'linear-burn',
  5: 'subtract', 6: 'darker-color', 7: 'lighten', 8: 'screen', 9: 'color-dodge',
  10: 'glow-dodge', 11: 'add', 12: 'add-glow', 13: 'lighter-color', 14: 'overlay',
  15: 'soft-light', 16: 'hard-light', 17: 'vivid-light', 18: 'linear-light',
  19: 'pin-light', 20: 'hard-mix', 21: 'difference', 22: 'exclusion',
  23: 'hue', 24: 'saturation', 25: 'color', 26: 'luminosity', 30: 'pass-through', 36: 'divide',
};

function readRows(db: Database, table: string, columns: string[], limit: number): Row[] {
  const available = new Set(db.exec(`PRAGMA table_info(${table})`)[0]?.values
    .map((row) => String(row[1]).toLowerCase()));
  const selected = columns.filter((column) => available.has(column.toLowerCase()));
  const id = available.has('mainid') ? 'MainId' : 'rowid';
  const result = db.exec(`SELECT ${[id, ...selected].join(', ')} FROM ${table} ORDER BY ${id} LIMIT ${limit + 1}`)[0];
  if (!result) return [];
  if (result.values.length > limit) throw new Error('Too many CSP rows');
  return result.values.map(([id, ...values]) => {
    const row: Row = { id };
    selected.forEach((column, index) => { row[column] = values[index]; });
    return row;
  });
}

function integer(value: SqlValue | undefined, fallback = 0): number {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : fallback;
}

function indexRows(rows: Row[]): Map<number, Row> {
  const result = new Map<number, Row>();
  for (const row of rows) {
    const id = integer(row.id);
    if (id <= 0 || result.has(id)) throw new Error('Invalid CSP row ID');
    result.set(id, row);
  }
  return result;
}

interface LayerNode {
  row: Row;
  children: LayerNode[];
}

function layerTree(layers: Map<number, Row>, rootId: number): LayerNode[] {
  const incoming = new Set<number>();
  for (const row of layers.values()) {
    for (const link of [integer(row.LayerFirstChildIndex), integer(row.LayerNextIndex)]) {
      if (link === 0) continue;
      if (link === rootId || !layers.has(link) || incoming.has(link)) throw new Error('Invalid CSP layer link');
      incoming.add(link);
    }
  }

  const visited = new Set<number>();
  function visit(first: number, depth: number): LayerNode[] {
    if (depth > MAX_FOLDER_DEPTH) throw new Error('CSP layer nesting limit');
    const nodes: LayerNode[] = [];
    for (let id = first; id !== 0;) {
      const row = layers.get(id);
      if (!row || visited.has(id)) throw new Error('Invalid CSP layer chain');
      visited.add(id);
      const child = integer(row.LayerFirstChildIndex);
      const children = child ? visit(child, depth + 1) : [];
      if (id === rootId) nodes.push(...children);
      else nodes.push({ row, children });
      id = integer(row.LayerNextIndex);
    }
    return nodes;
  }

  // CSP's child and sibling chains start at the bottom. Unlinked rows retain
  // MainId (or rowid) order, including files with no layer link columns.
  const roots: LayerNode[] = [];
  if (rootId) roots.push(...visit(rootId, 0));
  for (const id of layers.keys()) {
    if (!incoming.has(id) && !visited.has(id)) roots.push(...visit(id, 0));
  }
  if (visited.size !== layers.size) throw new Error('Cyclic CSP layer chain');
  return roots;
}

function utf16Tag(view: DataView, offset: number, tag: string): boolean {
  if (offset + 4 + tag.length * 2 > view.byteLength || view.getUint32(offset) !== tag.length) return false;
  for (let i = 0; i < tag.length; i++) {
    if (view.getUint16(offset + 4 + i * 2) !== tag.charCodeAt(i)) return false;
  }
  return true;
}

function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

type PixelFormat = 'bgra' | 'rgba' | 'alpha' | 'grayscale';
type TileLayout = PixelFormat | 'planar-bgra' | 'planar-gray';

interface OffscreenLayout {
  width: number;
  height: number;
  cols: number;
  rows: number;
  fill?: RGBA;
  format?: PixelFormat;
}

function readOffscreen(row: Row, size: CanvasSize): OffscreenLayout {
  let width = integer(row.Width, size.sourceWidth);
  let height = integer(row.Height, size.sourceHeight);
  let cols = Math.ceil(width / TILE_SIDE);
  let rows = Math.ceil(height / TILE_SIDE);
  let fill: RGBA | undefined;
  const format = typeof row.PixelFormat === 'string' ? row.PixelFormat.toLowerCase() || undefined : undefined;
  if (format !== undefined && format !== 'bgra' && format !== 'rgba' && format !== 'alpha' && format !== 'grayscale') {
    throw new Error('Unsupported CSP pixel format');
  }

  if (row.Attribute instanceof Uint8Array && row.Attribute.length) {
    const view = dataView(row.Attribute);
    // The Parameter section describes the offscreen, which may be smaller
    // than the canvas, and determines the stride of the row-major tile grid.
    if (view.byteLength < 118 || view.getUint32(0) !== 16 || view.getUint32(4) !== 102
      || !utf16Tag(view, 16, 'Parameter')) throw new Error('Invalid CSP offscreen attributes');
    width = view.getUint32(38);
    height = view.getUint32(42);
    cols = view.getUint32(46);
    rows = view.getUint32(50);
    if (view.getUint32(54) === 17 && view.getUint32(66) === 1) throw new Error('Unsupported packed CSP pixels');
    if (view.byteLength >= 152 && utf16Tag(view, 118, 'InitColor') && view.getUint32(144) === 1) {
      const color = view.getUint32(148);
      fill = { r: color >>> 24, g: (color >>> 16) & 255, b: (color >>> 8) & 255, a: color & 255 };
    }
  }

  if (width <= 0 || height <= 0 || cols < Math.ceil(width / TILE_SIDE) || rows < Math.ceil(height / TILE_SIDE)
    || !Number.isSafeInteger(cols * rows)) throw new Error('Invalid CSP offscreen dimensions');
  return { width, height, cols, rows, fill, format };
}

function tileLayout(length: number, format: PixelFormat | undefined): TileLayout {
  switch (length) {
    case TILE_PIXELS * 5: return 'planar-bgra';
    case TILE_PIXELS * 4: return format === 'rgba' ? 'rgba' : 'bgra';
    case TILE_PIXELS * 2: return 'planar-gray';
    case TILE_PIXELS: return format === 'grayscale' ? 'grayscale' : 'alpha';
    default: throw new Error('Unsupported CSP tile size');
  }
}

function writeTile(
  pixels: Uint8ClampedArray, data: Uint8Array, layout: TileLayout,
  x: number, y: number, tileWidth: number, tileHeight: number, size: CanvasSize, color: number,
) {
  const scaleX = size.sourceWidth / size.width;
  const scaleY = size.sourceHeight / size.height;
  // Sample at pixel centers in canvas coordinates, so adjacent tiles agree
  // on their boundaries even when dimensions round to different scales.
  const left = Math.max(0, Math.ceil(x / scaleX - 0.5));
  const right = Math.min(size.width, Math.ceil((x + tileWidth) / scaleX - 0.5));
  const top = Math.max(0, Math.ceil(y / scaleY - 0.5));
  const bottom = Math.min(size.height, Math.ceil((y + tileHeight) / scaleY - 0.5));

  for (let dy = top; dy < bottom; dy++) {
    const row = (Math.floor((dy + 0.5) * scaleY) - y) * TILE_SIDE;
    for (let dx = left; dx < right; dx++) {
      const i = row + Math.floor((dx + 0.5) * scaleX) - x;
      const dest = (dy * size.width + dx) * 4;
      if (layout === 'alpha') {
        pixels[dest] = (color >>> 16) & 255;
        pixels[dest + 1] = (color >>> 8) & 255;
        pixels[dest + 2] = color & 255;
        pixels[dest + 3] = data[i];
      } else if (layout === 'grayscale' || layout === 'planar-gray') {
        const gray = data[layout === 'grayscale' ? i : TILE_PIXELS + i];
        pixels[dest] = pixels[dest + 1] = pixels[dest + 2] = gray;
        pixels[dest + 3] = layout === 'grayscale' ? 255 : data[i];
      } else {
        const src = i * 4 + (layout === 'planar-bgra' ? TILE_PIXELS : 0);
        pixels[dest] = data[src + (layout === 'rgba' ? 0 : 2)];
        pixels[dest + 1] = data[src + 1];
        pixels[dest + 2] = data[src + (layout === 'rgba' ? 2 : 0)];
        pixels[dest + 3] = data[layout === 'planar-bgra' ? i : src + 3];
      }
    }
  }
}

function decodeRaster(
  block: Uint8Array, offscreen: OffscreenLayout, row: Row, size: CanvasSize, name: string,
): { layer: Layer; hasTileData: boolean } {
  const view = dataView(block);
  // Native CHNKExta data has a second u64 length after the external ID.
  let offset = block.length >= 8 && view.getBigUint64(0) === BigInt(block.length - 8) ? 8 : 0;
  const tiles = new Set<number>();
  const bakedOffset = row.DrawToRenderOffscreenType != null;
  const originX = integer(row.LayerOffsetX) + (bakedOffset ? 0 : integer(row.LayerRenderOffscrOffsetX));
  const originY = integer(row.LayerOffsetY) + (bakedOffset ? 0 : integer(row.LayerRenderOffscrOffsetY));
  const color = integer(row.LayerMainColor);
  let layer: Layer | undefined;
  let trailers = false;
  while (offset < block.length) {
    const trailer = utf16Tag(view, offset, 'BlockStatus') ? 'BlockStatus'
      : utf16Tag(view, offset, 'BlockCheckSum') ? 'BlockCheckSum' : undefined;
    if (trailer) {
      const start = offset + 4 + trailer.length * 2;
      const end = start + 12 + tiles.size * 4;
      if (end > block.length || view.getUint32(start) !== 12
        || view.getUint32(start + 4) !== tiles.size || view.getUint32(start + 8) !== 4) {
        throw new Error('Invalid CSP block trailer');
      }
      trailers = true;
      offset = end;
      continue;
    }
    if (trailers || tiles.size >= MAX_TILE_RECORDS || block.length - offset < 104
      || !utf16Tag(view, offset + 4, 'BlockDataBeginChunk')) throw new Error('Invalid CSP tile header');
    const end = offset + view.getUint32(offset);
    const footer = end - 38;
    const header = offset + 46;
    if (end < offset + 104 || end > block.length || !utf16Tag(view, footer, 'BlockDataEndChunk')) {
      throw new Error('Invalid CSP tile boundary');
    }
    const index = view.getUint32(header);
    if (index >= offscreen.cols * offscreen.rows || tiles.has(index)) throw new Error('Invalid CSP tile index');
    tiles.add(index);

    const hasData = view.getUint32(header + 16);
    if (hasData === 0 && footer === header + 20) {
      offset = end;
      continue;
    }
    const compressedLength = footer - header - 28;
    if (hasData !== 1 || compressedLength <= 0 || view.getUint32(header + 8) !== TILE_SIDE
      || view.getUint32(header + 12) !== TILE_SIDE || view.getUint32(header + 20) !== compressedLength + 4
      || view.getUint32(header + 24, true) !== compressedLength) throw new Error('Invalid CSP tile payload');

    const length = view.getUint32(header + 4);
    const layout = tileLayout(length, offscreen.format);
    const data = inflateExact(block.subarray(header + 28, footer), length, false, TILE_PIXELS * 5);
    const x = (index % offscreen.cols) * TILE_SIDE;
    const y = Math.floor(index / offscreen.cols) * TILE_SIDE;
    layer ??= createRasterLayer(size.width, size.height, name, offscreen.fill);
    writeTile(layer.pixels!, data, layout, x + originX, y + originY,
      Math.min(TILE_SIDE, offscreen.width - x), Math.min(TILE_SIDE, offscreen.height - y), size, color);
    offset = end;
  }
  if (!tiles.size) throw new Error('Empty CSP block stream');
  return {
    hasTileData: layer !== undefined,
    layer: layer ?? createRasterLayer(size.width, size.height, name, offscreen.fill),
  };
}

function blockId(value: SqlValue | undefined): string | undefined {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (value instanceof Uint8Array && value.every((byte) => byte > 0 && byte < 128)) return textDecoder.decode(value);
  return undefined;
}

export function readCspLayers(
  db: Database, tables: Set<string>, blocks: ReadonlyMap<string, Uint8Array>, size: CanvasSize, canvasRootId: number | null,
): { layers: Layer[]; warnings: string[] } | null {
  const storingTable = tables.has('mipmapstoring') ? 'MipmapStoring' : 'MipmapInfo';
  if (!blocks.size || !['layer', 'mipmap', storingTable.toLowerCase(), 'offscreen'].every((table) => tables.has(table))) {
    return null;
  }

  try {
    const rows = indexRows(readRows(db, 'Layer', [
      'LayerName', 'Name', 'LayerType', 'LayerFolder', 'LayerFirstChildIndex', 'LayerNextIndex',
      'LayerVisibility', 'LayerOpacity', 'LayerComposite', 'LayerClip', 'LayerLock', 'LayerMainColor',
      'LayerRenderMipmap', 'LayerMipmap', 'LayerLayerMaskMipmap', 'LayerOffsetX', 'LayerOffsetY',
      'LayerRenderOffscrOffsetX', 'LayerRenderOffscrOffsetY', 'DrawToRenderOffscreenType',
      'LayerVectorObjectList', 'LayerTone',
    ], MAX_LAYERS));
    const rootId = integer(canvasRootId) || integer([...rows.values()].find((row) => row.LayerType === 256)?.id);
    const tree = layerTree(rows, rootId);
    const mipmaps = indexRows(readRows(db, 'Mipmap', [
      'BaseMipmapInfo', 'BaseMipmapStoring', 'MipmapStoring', 'Offscreen',
    ], MAX_LAYERS * 2));
    const levels = indexRows(readRows(db, storingTable, ['Offscreen', 'OffscreenId'], MAX_LAYERS * 16));
    const offscreens = indexRows(readRows(db, 'Offscreen', [
      'BlockData', 'Attribute', 'Width', 'Height', 'PixelFormat',
    ], MAX_LAYERS * 16));

    const layers: Layer[] = [];
    const warnings: string[] = [];
    let skipped = 0;
    let skippedMasks = 0;
    let decodedPixelLayers = 0;
    let paperLayers = 0;
    let rasterBytes = 0;
    let attemptedRasterBytes = 0;
    const layerBytes = size.width * size.height * 4;

    function restore(nodes: LayerNode[]): string[] {
      const ids: string[] = [];
      for (const { row, children } of nodes) {
        const type = integer(row.LayerType);
        const isGroup = children.length > 0 || integer(row.LayerFolder) !== 0;
        const layerName = row.LayerName ?? row.Name;
        const name = typeof layerName === 'string' ? layerName : isGroup ? 'グループ' : 'レイヤー';
        let layer: Layer;
        if (isGroup) {
          layer = createGroupLayer(name, restore(children));
        } else {
          try {
            if (![0, 1, 3, 1584].includes(type) || integer(row.LayerVectorObjectList) || integer(row.LayerTone)
              || rasterBytes + layerBytes > MAX_RASTER_BYTES
              || attemptedRasterBytes + layerBytes > MAX_ATTEMPTED_RASTER_BYTES) throw new Error('Unsupported CSP layer');
            const mipmap = mipmaps.get(integer(row.LayerRenderMipmap ?? row.LayerMipmap));
            const level = levels.get(integer(mipmap?.BaseMipmapInfo ?? mipmap?.BaseMipmapStoring ?? mipmap?.MipmapStoring));
            const offscreen = offscreens.get(integer(level?.Offscreen ?? level?.OffscreenId ?? mipmap?.Offscreen));
            if (!offscreen) throw new Error('Missing CSP offscreen');
            const attributes = readOffscreen(offscreen, size);
            const block = blocks.get(blockId(offscreen.BlockData) ?? '');
            const paperFill = type === 1584 ? attributes.fill : undefined;
            if (!block && !paperFill) throw new Error('Missing CSP external block');
            // A stream can fail after allocating and writing to its raster.
            attemptedRasterBytes += layerBytes;
            if (block) {
              const decoded = decodeRaster(block, attributes, row, size, name);
              layer = decoded.layer;
              if (decoded.hasTileData) decodedPixelLayers++;
              else if (paperFill) paperLayers++;
            } else {
              // CSP paper is commonly stored as an initial color with no tiles.
              layer = createRasterLayer(size.width, size.height, name, paperFill);
              paperLayers++;
            }
            rasterBytes += layerBytes;
          } catch {
            skipped++;
            if (skipped <= 5) warnings.push(`CSPレイヤー「${name.slice(0, 60)}」は形式が未対応か画素データが不正なため復元できませんでした。`);
            continue;
          }
        }
        if (integer(row.LayerLayerMaskMipmap) > 0) skippedMasks++;
        layer.visible = integer(row.LayerVisibility, 1) !== 0;
        layer.opacity = Math.min(256, Math.max(0, integer(row.LayerOpacity, 256))) / 256;
        const blendMode = BLEND_MODES[integer(row.LayerComposite)] ?? 'normal';
        layer.blendMode = blendMode === 'pass-through' && !isGroup ? 'normal' : blendMode;
        layer.clipping = integer(row.LayerClip) !== 0;
        layer.locked = integer(row.LayerLock) !== 0;
        layers.push(layer);
        ids.push(layer.id);
      }
      return ids;
    }

    restore(tree);
    if (!decodedPixelLayers && (skipped || !paperLayers)) return null;
    if (skipped > 5) warnings.push(`ほか ${skipped - 5} 件のCSPレイヤーを復元できませんでした。`);
    if (skippedMasks) warnings.push(`CSPのレイヤーマスク ${skippedMasks} 件は復元できませんでした。`);
    return { layers, warnings };
  } catch {
    // An incompatible SQLite schema or invalid layer tree leaves the preview usable.
    return null;
  }
}
