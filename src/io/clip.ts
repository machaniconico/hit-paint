/**
 * CLIP STUDIO (.clip) import / export.
 *
 * A genuine .clip file wraps a SQLite 3 database with a large, proprietary,
 * undocumented internal layout (tiled bitmaps, an offscreen image bank, vector
 * objects, etc.). Authoring a genuine .clip that CLIP STUDIO PAINT can re-open
 * is far out of scope for this app.
 *
 * Instead we take a pragmatic, honest approach:
 *
 *   - exportCLIP() writes OUR OWN simple, fully round-trippable schema into a
 *     real SQLite database (so the produced file is still a valid `.clip`
 *     SQLite container that HIT Paint can re-open losslessly). See the comment
 *     on exportCLIP for the important caveat.
 *
 *   - importCLIP() first checks for our own schema and, if present, restores the
 *     document exactly. Otherwise it treats the file as a genuine CSP .clip and
 *     does a best-effort read (raster layers or a flattened preview), surfacing clear
 *     warnings about what could not be recovered.
 *
 * sql.js (SQLite compiled to WASM) does the heavy lifting and works in both the
 * browser and node (vitest) environments.
 */

import type { Database, SqlValue } from 'sql.js';

import { createDocument, createRasterLayer, uid } from '../core/document';
import type {
  AdjustmentSpec,
  BlendMode,
  ImportResult,
  Layer,
  PaintDocument,
  RGBA,
} from '../types';
import type { TextLayerData } from '../text/text-layer';
import type { ShapeData } from '../vector/shape';
import type {
  VectorLayerData,
  VectorPath,
  VectorStroke,
  VectorSubpath,
} from '../vector/vector-layer';
import { BLEND_MODES } from '../types';

import { validStrokeStyle } from './book';
import { readCspLayers } from './csp-layers';
import { validBalloonData } from './project';
import { decodePreviewPng } from './hitbook-codecs';
import { getSQL } from './sqlite';
import { checkLayerTextOptions, validTextOptions } from './text-data';

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/**
 * Write the document into a real SQLite database using HIT Paint's own schema.
 *
 * IMPORTANT: the resulting container round-trips perfectly within HIT Paint, but
 * it is NOT openable by real CLIP STUDIO PAINT. Producing a fully compatible
 * `.clip` (with CSP's tiled/offscreen bitmap layout, vector layers, etc.) is out
 * of scope; we only guarantee a valid SQLite file that we can read back.
 */
export async function exportCLIP(doc: PaintDocument): Promise<ArrayBuffer> {
  checkLayerTextOptions(doc);
  const SQL = await getSQL();
  const db: Database = new SQL.Database();

  try {
    // Schema -------------------------------------------------------------
    db.run(
      'CREATE TABLE hitpaint_meta (width INT, height INT, dpi REAL, name TEXT, colorProfile TEXT, mannequinData TEXT);',
    );
    db.run(
      'CREATE TABLE hitpaint_layers (' +
        'idx INT, id TEXT, name TEXT, kind TEXT, visible INT, opacity REAL, blend TEXT, ' +
        'clipping INT, locked INT, w INT, h INT, rgba BLOB, mask BLOB, children TEXT, adjustment TEXT, ' +
        'textData TEXT, vectorData TEXT, shapeData TEXT, balloonData TEXT, mannequinData TEXT, metadata TEXT);',
    );

    const dpi = typeof doc.dpi === 'number' && Number.isFinite(doc.dpi) && doc.dpi > 0 ? doc.dpi : 300;
    const colorProfile = typeof doc.colorProfile === 'string' && doc.colorProfile.trim()
      ? doc.colorProfile : null;
    const docMannequin = doc.mannequinData === undefined ? null : JSON.stringify(doc.mannequinData);

    // Meta (single row) --------------------------------------------------
    db.run(
      'INSERT INTO hitpaint_meta (width, height, dpi, name, colorProfile, mannequinData) VALUES (?, ?, ?, ?, ?, ?);',
      [doc.width, doc.height, dpi, doc.name, colorProfile, docMannequin],
    );

    // Layers (in document order, bottom -> top) --------------------------
    const insertLayer = db.prepare(
      'INSERT INTO hitpaint_layers ' +
        '(idx, id, name, kind, visible, opacity, blend, clipping, locked, w, h, rgba, mask, children, adjustment, textData, vectorData, shapeData, balloonData, mannequinData, metadata) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);',
    );
    try {
      doc.layers.forEach((layer, index) => {
        // Groups have no pixel buffer; store an empty blob so the row still
        // round-trips structurally. `kind` is persisted explicitly so import
        // never has to infer group-vs-raster from blob size.
        const px = layer.pixels;
        const blob = px
          ? // Copy into a plain Uint8Array view (sql.js stores raw bytes).
            new Uint8Array(px.buffer.slice(px.byteOffset, px.byteOffset + px.byteLength))
          : new Uint8Array(0);
        const mask = layer.mask
          ? new Uint8Array(
              layer.mask.buffer.slice(layer.mask.byteOffset, layer.mask.byteOffset + layer.mask.byteLength),
            )
          : new Uint8Array(0);
        const { borderEffect, expressionColor, isReference, role } = layer;
        insertLayer.run([
          index,
          layer.id,
          layer.name,
          layer.kind,
          layer.visible ? 1 : 0,
          layer.opacity,
          layer.blendMode,
          layer.clipping ? 1 : 0,
          layer.locked ? 1 : 0,
          doc.width,
          doc.height,
          blob,
          mask,
          layer.children ? JSON.stringify(layer.children) : null,
          layer.kind === 'adjustment' && layer.adjustment ? JSON.stringify(layer.adjustment) : null,
          layer.textData ? JSON.stringify(layer.textData) : null,
          layer.vectorData ? JSON.stringify(layer.vectorData) : null,
          layer.shapeData ? JSON.stringify(layer.shapeData) : null,
          layer.balloonData ? JSON.stringify(layer.balloonData) : null,
          layer.mannequinData === undefined ? null : JSON.stringify(layer.mannequinData),
          JSON.stringify({ borderEffect, expressionColor, isReference, role }),
        ]);
      });
    } finally {
      insertLayer.free();
    }

    const bytes = db.export();
    // Return a tight ArrayBuffer slice covering exactly the exported bytes.
    // sql.js always yields a plain ArrayBuffer; the cast keeps tsc happy since
    // Uint8Array.prototype.buffer is typed as the wider ArrayBufferLike.
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/** Coerce a sql.js BLOB value into a Uint8ClampedArray of pixels. */
function blobToPixels(value: SqlValue): Uint8ClampedArray {
  if (value instanceof Uint8Array) {
    return new Uint8ClampedArray(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  return new Uint8ClampedArray(0);
}

/** Coerce a sql.js BLOB value into a Uint8ClampedArray of mask coverage bytes. */
function blobToMask(value: SqlValue): Uint8ClampedArray {
  if (value instanceof Uint8Array) {
    return new Uint8ClampedArray(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  return new Uint8ClampedArray(0);
}

function parseBlendMode(value: SqlValue): BlendMode | undefined {
  return BLEND_MODES.find((mode) => mode === value);
}

function parseChildren(value: SqlValue): string[] | undefined {
  const parsed = parseJsonValue(value);
  if (Array.isArray(parsed) && parsed.every((child) => typeof child === 'string')) return parsed;
}

const layerRoles = [
  'standard', 'panel-folder', 'balloon', 'screentone', 'scene3d', 'cel-folder', 'camera-folder',
] satisfies Layer['role'][];

function restoreMetadata(layer: Layer, value: SqlValue, warn: (field: string) => void): void {
  const data = parseJsonValue(value);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return warn('metadata');
  const { borderEffect, expressionColor, isReference, role } = data as Record<string, unknown>;
  if (role !== undefined) {
    const valid = layerRoles.find((item) => item === role);
    if (valid) layer.role = valid;
    else warn('role');
  }
  if (expressionColor === 'color' || expressionColor === 'gray' || expressionColor === 'monochrome') {
    layer.expressionColor = expressionColor;
  } else if (expressionColor !== undefined) warn('expressionColor');
  if (typeof isReference === 'boolean') layer.isReference = isReference;
  else if (isReference !== undefined) warn('isReference');
  if (borderEffect !== undefined) {
    if (!borderEffect || typeof borderEffect !== 'object') return warn('borderEffect');
    const { enabled, width, color } = borderEffect as Record<string, unknown>;
    const rgba = parseRgba(color);
    if (typeof enabled !== 'boolean' || !isFiniteNumber(width) || width < 0 ||
        !rgba || Object.values(rgba).some((channel) => channel < 0 || channel > 255)) {
      return warn('borderEffect');
    }
    layer.borderEffect = { enabled, width, color: rgba };
  }
}

function parseAdjustment(value: SqlValue): AdjustmentSpec | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object') return null;
    const { type, opts } = parsed as { type?: unknown; opts?: unknown };
    if (
      type !== 'brightness-contrast' &&
      type !== 'invert' &&
      type !== 'grayscale' &&
      type !== 'hue-saturation' &&
      type !== 'levels'
    ) {
      return null;
    }
    if (opts === undefined) return { type };
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) return null;
    const cleanOpts: Record<string, number> = {};
    for (const [key, optValue] of Object.entries(opts)) {
      if (typeof optValue !== 'number' || !Number.isFinite(optValue)) return null;
      cleanOpts[key] = optValue;
    }
    return { type, opts: cleanOpts };
  } catch {
    return null;
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseRgba(value: unknown): RGBA | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { r, g, b, a } = value as { r?: unknown; g?: unknown; b?: unknown; a?: unknown };
  if (!isFiniteNumber(r) || !isFiniteNumber(g) || !isFiniteNumber(b) || !isFiniteNumber(a)) {
    return null;
  }
  return { r, g, b, a };
}

function parseTextData(value: SqlValue): TextLayerData | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    if (!validTextOptions(parsed as Record<string, unknown>)) return undefined;
    const { text, x, y, color, pathPoints, ...options } = parsed as Record<string, unknown>;
    const parsedColor = parseRgba(color);
    if (typeof text !== 'string' || !isFiniteNumber(x) || !isFiniteNumber(y) || !parsedColor) {
      return undefined;
    }
    const textData: TextLayerData = { ...options, text, x, y, color: parsedColor };
    if (pathPoints !== undefined) {
      const isPointArray = Array.isArray(pathPoints);
      const path = parseVectorPath(isPointArray ? { points: pathPoints, closed: false } : pathPoints);
      if (!path) return undefined;
      textData.pathPoints = isPointArray ? path.points : path;
    }
    return textData;
  } catch {
    return undefined;
  }
}

function parseBalloonData(value: SqlValue): Layer['balloonData'] | undefined {
  const parsed = parseJsonValue(value);
  return validBalloonData(parsed) ? parsed as Layer['balloonData'] : undefined;
}

function parseJsonValue(value: SqlValue): unknown {
  if (typeof value !== 'string') return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function parseShapeKind(value: unknown): ShapeData['shape'] | null {
  if (
    value === 'rect' ||
    value === 'rounded-rect' ||
    value === 'ellipse' ||
    value === 'polygon' ||
    value === 'star' ||
    value === 'line'
  ) {
    return value;
  }
  return null;
}

function parseShapeData(value: SqlValue): ShapeData | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const {
      shape,
      x,
      y,
      width,
      height,
      cornerRadius,
      sides,
      innerRatio,
      style,
    } = parsed as {
      shape?: unknown;
      x?: unknown;
      y?: unknown;
      width?: unknown;
      height?: unknown;
      cornerRadius?: unknown;
      sides?: unknown;
      innerRatio?: unknown;
      style?: unknown;
    };
    const shapeKind = parseShapeKind(shape);
    if (
      !shapeKind ||
      !isFiniteNumber(x) ||
      !isFiniteNumber(y) ||
      !isFiniteNumber(width) ||
      !isFiniteNumber(height) ||
      !style ||
      typeof style !== 'object' ||
      Array.isArray(style)
    ) {
      return undefined;
    }

    const { fill, stroke } = style as { fill?: unknown; stroke?: unknown };
    const shapeData: ShapeData = {
      shape: shapeKind,
      x,
      y,
      width,
      height,
      style: {},
    };

    if (fill !== undefined) {
      if (fill === null) {
        shapeData.style.fill = null;
      } else {
        const parsedFill = parseRgba(fill);
        if (!parsedFill) return undefined;
        shapeData.style.fill = parsedFill;
      }
    }

    if (stroke !== undefined) {
      if (stroke === null) {
        shapeData.style.stroke = null;
      } else {
        if (!stroke || typeof stroke !== 'object' || Array.isArray(stroke)) return undefined;
        const { color, width: strokeWidth } = stroke as { color?: unknown; width?: unknown };
        const parsedStrokeColor = parseRgba(color);
        if (!parsedStrokeColor || !isFiniteNumber(strokeWidth)) return undefined;
        shapeData.style.stroke = { color: parsedStrokeColor, width: strokeWidth };
      }
    }

    if (cornerRadius !== undefined) {
      if (!isFiniteNumber(cornerRadius)) return undefined;
      shapeData.cornerRadius = cornerRadius;
    }
    if (sides !== undefined) {
      if (!isFiniteNumber(sides)) return undefined;
      shapeData.sides = sides;
    }
    if (innerRatio !== undefined) {
      if (!isFiniteNumber(innerRatio)) return undefined;
      shapeData.innerRatio = innerRatio;
    }

    return shapeData;
  } catch {
    return undefined;
  }
}

function parseVectorPath(value: unknown): VectorPath | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { closed, points } = value as { closed?: unknown; points?: unknown };
  if (typeof closed !== 'boolean' || !Array.isArray(points)) return null;
  const parsedPoints = points.map((point) => {
    if (!point || typeof point !== 'object' || Array.isArray(point)) return null;
    const { x, y } = point as { x?: unknown; y?: unknown };
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) return null;
    const parsed: VectorPath['points'][number] = { x, y };
    for (const key of ['inX', 'inY', 'outX', 'outY', 'pressure', 'opacity'] as const) {
      const attr = (point as Record<string, unknown>)[key];
      if (isFiniteNumber(attr)) parsed[key] = attr;
    }
    return parsed;
  });
  if (parsedPoints.some((point) => point === null)) return null;
  return { closed, points: parsedPoints as { x: number; y: number }[] };
}

function parseNumberArray(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const numbers: number[] = [];
  for (const item of value) {
    if (!isFiniteNumber(item)) return null;
    numbers.push(item);
  }
  return numbers;
}

function parseVectorStroke(value: unknown): VectorStroke | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { color, width, dash, dashArray, dashOffset } = value as {
    color?: unknown;
    width?: unknown;
    dash?: unknown;
    dashArray?: unknown;
    dashOffset?: unknown;
  };
  const parsedColor = parseRgba(color);
  if (!parsedColor || !isFiniteNumber(width)) return null;
  if (!validStrokeStyle(value as Record<string, unknown>)) return null;
  const stroke: VectorStroke = { color: parsedColor, width };
  const { lineCap, lineJoin, brushTip } = value as VectorStroke;
  if (lineCap) stroke.lineCap = lineCap;
  if (lineJoin) stroke.lineJoin = lineJoin;
  if (brushTip) stroke.brushTip = brushTip;
  if (dash !== undefined) {
    const parsedDash = parseNumberArray(dash);
    if (!parsedDash) return null;
    stroke.dash = parsedDash;
  }
  if (dashArray !== undefined) {
    const parsedDashArray = parseNumberArray(dashArray);
    if (!parsedDashArray) return null;
    stroke.dashArray = parsedDashArray;
  }
  if (dashOffset !== undefined) {
    if (!isFiniteNumber(dashOffset)) return null;
    stroke.dashOffset = dashOffset;
  }
  return stroke;
}

function parseVectorSubpath(value: unknown): VectorSubpath | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { path, fill, stroke } = value as { path?: unknown; fill?: unknown; stroke?: unknown };
  const parsedPath = parseVectorPath(path);
  if (!parsedPath) return null;
  const subpath: VectorSubpath = { path: parsedPath };
  if (fill !== undefined) {
    if (fill === null) {
      subpath.fill = null;
    } else {
      const parsedFill = parseRgba(fill);
      if (!parsedFill) return null;
      subpath.fill = parsedFill;
    }
  }
  if (stroke !== undefined) {
    if (stroke === null) {
      subpath.stroke = null;
    } else {
      const parsedStroke = parseVectorStroke(stroke);
      if (!parsedStroke) return null;
      subpath.stroke = parsedStroke;
    }
  }
  return subpath;
}

function parseVectorData(value: SqlValue): VectorLayerData | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const { subpaths } = parsed as { subpaths?: unknown };
    if (!Array.isArray(subpaths)) return undefined;
    const parsedSubpaths = subpaths.map(parseVectorSubpath);
    if (parsedSubpaths.some((subpath) => subpath === null)) return undefined;
    return { subpaths: parsedSubpaths as VectorSubpath[] };
  } catch {
    return undefined;
  }
}

/** Read the names of all user tables in the database. */
function listTables(db: Database): Set<string> {
  const names = new Set<string>();
  const res = db.exec("SELECT name FROM sqlite_master WHERE type='table';");
  if (res.length > 0) {
    for (const row of res[0].values) {
      const n = row[0];
      if (typeof n === 'string') names.add(n);
    }
  }
  return names;
}

/** True when a table has a named column. Missing tables/columns return false. */
function tableHasColumn(db: Database, table: string, column: string): boolean {
  try {
    const res = db.exec(`PRAGMA table_info(${table});`);
    if (res.length === 0) return false;
    return res[0].values.some((row) => row[1] === column);
  } catch {
    return false;
  }
}

/** Reconstruct a PaintDocument from HIT Paint's own round-trip schema. */
function importHitPaint(db: Database): ImportResult {
  const warnings: string[] = [];

  // Meta ----------------------------------------------------------------
  let width = 1280;
  let height = 720;
  let dpi = 72;
  let name = '無題';
  let colorProfile: string | undefined;
  let mannequinData: unknown;
  const hasColorProfileColumn = tableHasColumn(db, 'hitpaint_meta', 'colorProfile');
  const hasMetaMannequinColumn = tableHasColumn(db, 'hitpaint_meta', 'mannequinData');
  const metaRes = db.exec(
    'SELECT width, height, dpi, name, ' +
      (hasColorProfileColumn ? 'colorProfile' : 'NULL AS colorProfile') +
      ', ' +
      (hasMetaMannequinColumn ? 'mannequinData' : 'NULL AS mannequinData') +
      ' FROM hitpaint_meta LIMIT 1;',
  );
  if (metaRes.length > 0 && metaRes[0].values.length > 0) {
    const [w, h, d, n, cp, mq] = metaRes[0].values[0];
    if (typeof w === 'number') width = w;
    if (typeof h === 'number') height = h;
    if (typeof d === 'number' && Number.isFinite(d) && d > 0) dpi = d;
    else if (d !== null && d !== undefined) warnings.push('メタ情報の解像度が不正なため、既定値を使用します。');
    if (typeof n === 'string') name = n;
    if (typeof cp === 'string' && cp.trim()) colorProfile = cp;
    if (typeof mq === 'string') {
      const parsed = parseJsonValue(mq);
      if (parsed !== undefined) mannequinData = parsed;
      else warnings.push('メタ情報の3D人形データが不正なため無視しました。');
    }
  } else {
    warnings.push('メタ情報が見つからなかったため、既定のキャンバスサイズを使用します。');
  }

  // Layers (ordered by idx) --------------------------------------------
  const layers: Layer[] = [];
  const hasKindColumn = tableHasColumn(db, 'hitpaint_layers', 'kind');
  const hasMaskColumn = tableHasColumn(db, 'hitpaint_layers', 'mask');
  const hasChildrenColumn = tableHasColumn(db, 'hitpaint_layers', 'children');
  const hasAdjustmentColumn = tableHasColumn(db, 'hitpaint_layers', 'adjustment');
  const hasTextDataColumn = tableHasColumn(db, 'hitpaint_layers', 'textData');
  const hasVectorDataColumn = tableHasColumn(db, 'hitpaint_layers', 'vectorData');
  const hasShapeDataColumn = tableHasColumn(db, 'hitpaint_layers', 'shapeData');
  const hasBalloonDataColumn = tableHasColumn(db, 'hitpaint_layers', 'balloonData');
  const hasMetadataColumn = tableHasColumn(db, 'hitpaint_layers', 'metadata');
  const hasLayerMannequinColumn = tableHasColumn(db, 'hitpaint_layers', 'mannequinData');
  const layerRes = db.exec(
    'SELECT id, name, ' +
      (hasKindColumn ? 'kind' : "'raster' AS kind") +
      ', visible, opacity, blend, clipping, locked, rgba, ' +
      (hasMaskColumn ? 'mask' : 'NULL AS mask') +
      ', ' +
      (hasChildrenColumn ? 'children' : 'NULL AS children') +
      ', ' +
      (hasAdjustmentColumn ? 'adjustment' : 'NULL AS adjustment') +
      ', ' +
      (hasTextDataColumn ? 'textData' : 'NULL AS textData') +
      ', ' +
      (hasVectorDataColumn ? 'vectorData' : 'NULL AS vectorData') +
      ', ' +
      (hasShapeDataColumn ? 'shapeData' : 'NULL AS shapeData') +
      ', ' +
      (hasBalloonDataColumn ? 'balloonData' : 'NULL AS balloonData') +
      ', ' +
      (hasLayerMannequinColumn ? 'mannequinData' : 'NULL AS mannequinData') +
      (hasMetadataColumn ? ', metadata' : ", '{}' AS metadata") +
      ' FROM hitpaint_layers ORDER BY idx ASC;',
  );
  if (layerRes.length > 0) {
    const expected = width * height * 4;
    const expectedMask = width * height;
    for (const row of layerRes[0].values) {
      const [
        lId,
        lName,
        lKind,
        lVisible,
        lOpacity,
        lBlend,
        lClipping,
        lLocked,
        lRgba,
        lMask,
        lChildren,
        lAdjustment,
        lTextData,
        lVectorData,
        lShapeData,
        lBalloonData,
        lMannequinData,
        lMetadata,
      ] = row;
      const adjustment = parseAdjustment(lAdjustment);
      const kind = lKind === 'group' ? 'group' : lKind === 'adjustment' && adjustment ? 'adjustment' : 'raster';
      const blend = parseBlendMode(lBlend);
      const validOpacity = isFiniteNumber(lOpacity) && lOpacity >= 0 && lOpacity <= 1;
      const layer: Layer = {
        id: typeof lId === 'string' && lId ? lId : uid('layer'),
        name: typeof lName === 'string' ? lName : 'レイヤー',
        kind,
        visible: lVisible !== 0,
        opacity: validOpacity ? lOpacity : 1,
        blendMode: blend ?? 'normal',
        locked: lLocked !== 0,
        clipping: lClipping !== 0,
      };
      const warn = (field: string) => {
        warnings.push(`レイヤー「${layer.name}」の ${field} が不正なため無視しました。`);
      };
      if (!blend) warn('blend');
      if (!validOpacity) warn('opacity');
      const children = parseChildren(lChildren);
      if (!children && (lChildren !== null || (kind === 'group' && hasChildrenColumn))) warn('children');
      restoreMetadata(layer, lMetadata, warn);
      if (kind === 'raster') {
        const pixels = blobToPixels(lRgba);
        // Guard against a size mismatch (e.g. corrupt/legacy file).
        layer.pixels = pixels.length === expected ? pixels : new Uint8ClampedArray(expected);
        if (pixels.length !== expected) {
          warnings.push(`レイヤー「${layer.name}」の画素データが不正なため、空のレイヤーに置き換えました。`);
        }
        if (lKind === 'adjustment' && !adjustment) {
          warnings.push(`調整レイヤー「${layer.name}」の設定が不正なため、通常レイヤーとして読み込みました。`);
        }
        const textData = parseTextData(lTextData);
        const vectorData = parseVectorData(lVectorData);
        const shapeData = parseShapeData(lShapeData);
        const balloonData = parseBalloonData(lBalloonData);
        if (textData) layer.textData = textData;
        if (vectorData) layer.vectorData = vectorData;
        if (shapeData) layer.shapeData = shapeData;
        if (balloonData) layer.balloonData = balloonData;
        if ((lTextData !== null && !textData)
          || (lVectorData !== null && !vectorData)
          || (lShapeData !== null && !shapeData)
          || (lBalloonData !== null && !balloonData)) {
          warnings.push(`レイヤー「${layer.name}」の編集用データが不正なため一部を無視しました。`);
        }
      } else if (kind === 'group') {
        layer.children = children ?? [];
      } else {
        layer.adjustment = adjustment ?? undefined;
      }
      if (typeof lMannequinData === 'string') {
        const parsed = parseJsonValue(lMannequinData);
        if (parsed !== undefined) layer.mannequinData = parsed;
        else warnings.push(`レイヤー「${layer.name}」の3D人形データが不正なため無視しました。`);
      }
      const mask = blobToMask(lMask);
      if (mask.length === expectedMask) {
        layer.mask = mask;
      } else if (lMask !== null && (!(lMask instanceof Uint8Array) || mask.length > 0)) {
        warnings.push(`レイヤー「${layer.name}」のマスクデータが不正なため無視しました。`);
      }
      layers.push(layer);
    }
  }

  if (layers.length === 0) {
    // Degenerate file: hand back a blank document rather than an empty one.
    warnings.push('レイヤーが見つからなかったため、空のドキュメントを生成しました。');
    const doc = createDocument(width, height, name, dpi);
    return { doc, warnings, fidelity: 'partial' };
  }

  const doc: PaintDocument = {
    id: uid('doc'),
    name,
    width,
    height,
    dpi,
    layers,
    // Activate the topmost layer.
    activeLayerId: layers[layers.length - 1].id,
    selection: null,
    ...(colorProfile !== undefined ? { colorProfile } : {}),
    ...(mannequinData !== undefined ? { mannequinData } : {}),
  };
  return { doc, warnings, fidelity: warnings.length > 0 ? 'partial' : 'exact' };
}

/** Read a numeric value from the first row of a single-column query, if any. */
function firstNumber(db: Database, sql: string): number | null {
  try {
    const res = db.exec(sql);
    if (res.length > 0 && res[0].values.length > 0) {
      const v = res[0].values[0][0];
      if (typeof v === 'number') return v;
    }
  } catch {
    // Missing table/column — caller falls back.
  }
  return null;
}

/** Read a BLOB value from the first row of a single-column query, if any. */
function firstBlob(db: Database, sql: string): Uint8Array | null {
  try {
    const res = db.exec(sql);
    if (res.length > 0 && res[0].values.length > 0) {
      const v = res[0].values[0][0];
      if (v instanceof Uint8Array) return v;
    }
  } catch {
    // Missing table/column — caller falls back.
  }
  return null;
}

function readCanvasDpi(db: Database): number {
  for (const column of ['CanvasResolution', 'Resolution', 'Dpi']) {
    const dpi = firstNumber(db, `SELECT ${column} FROM Canvas LIMIT 1;`);
    if (dpi !== null && Number.isFinite(dpi) && dpi > 0) return Math.min(2400, Math.max(1, dpi));
  }
  return 72;
}

function readCspLayerWarning(db: Database): string | null {
  const count = firstNumber(db, 'SELECT COUNT(*) FROM Layer;');
  if (count === null) return null;

  // Bound both the number and length of names shown in the import warning.
  let names: string[] = [];
  for (const column of ['LayerName', 'Name']) {
    try {
      const rows = db.exec(`SELECT substr(${column}, 1, 60) FROM Layer
        WHERE typeof(${column}) = 'text' AND trim(${column}) <> '' LIMIT 5;`)[0]?.values ?? [];
      names = rows.flatMap(([value]) => typeof value === 'string' && value.trim()
        ? [value.trim().replace(/\s+/g, ' ')] : []);
      if (names.length) break;
    } catch {
      // This CSP version may use a different name column.
    }
  }
  const details = names.length ? `（${names.join('、')}${count > names.length ? ' ほか' : ''}）` : '';
  return `元のCSPファイルでレイヤーを ${count} 件検出しました${details}。`;
}

function writeCspPreview(
  preview: ReturnType<typeof decodePreviewPng>, target: Uint8ClampedArray, width: number, height: number,
): void {
  const { width: sourceWidth, height: sourceHeight, pixels } = preview;
  if (sourceWidth === width && sourceHeight === height) {
    target.set(pixels);
    return;
  }
  const scaleX = sourceWidth / width, scaleY = sourceHeight / height;
  for (let y = 0; y < height; y++) {
    const sy = Math.max(0, Math.min(sourceHeight - 1, (y + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(sy), y1 = Math.min(y0 + 1, sourceHeight - 1);
    const ty = sy - y0;
    const top = y0 * sourceWidth, bottom = y1 * sourceWidth;
    for (let x = 0; x < width; x++) {
      const sx = Math.max(0, Math.min(sourceWidth - 1, (x + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(sx), x1 = Math.min(x0 + 1, sourceWidth - 1);
      const tx = sx - x0;
      const topLeft = (top + x0) * 4, topRight = (top + x1) * 4;
      const bottomLeft = (bottom + x0) * 4, bottomRight = (bottom + x1) * 4;
      // Weight RGB by alpha so transparent pixels do not leave color fringes.
      const topLeftWeight = (1 - tx) * (1 - ty) * pixels[topLeft + 3];
      const topRightWeight = tx * (1 - ty) * pixels[topRight + 3];
      const bottomLeftWeight = (1 - tx) * ty * pixels[bottomLeft + 3];
      const bottomRightWeight = tx * ty * pixels[bottomRight + 3];
      const alpha = topLeftWeight + topRightWeight + bottomLeftWeight + bottomRightWeight;
      const dest = (y * width + x) * 4;
      target[dest + 3] = alpha;
      if (target[dest + 3] === 0) continue;
      for (let channel = 0; channel < 3; channel++) {
        target[dest + channel] = (pixels[topLeft + channel] * topLeftWeight
          + pixels[topRight + channel] * topRightWeight
          + pixels[bottomLeft + channel] * bottomLeftWeight
          + pixels[bottomRight + channel] * bottomRightWeight) / alpha;
      }
    }
  }
}

// Match the new-document side limit and cap a single RGBA raster at 256 MiB.
const MAX_CSP_CANVAS_SIDE = 8192;
const CSP_UNITS_PER_INCH: Partial<Record<number, number>> = {
  1: 2.54, // cm
  2: 25.4, // mm
  3: 1, // in
  5: 72, // pt
};

/**
 * Best-effort read of a genuine CLIP STUDIO PAINT .clip file.
 *
 * Recover the original raster layers when their external tiles are available.
 * The flattened preview remains usable with older or unsupported layouts.
 */
function importGenuineCsp(
  db: Database, tables: Set<string>, externalBlocks: ReadonlyMap<string, Uint8Array>,
): ImportResult {
  const warnings: string[] = [];

  // Canvas size: column names vary between CSP versions.
  let width = 0;
  let height = 0;
  let dpi = 72;
  const cspTables = new Set([...tables].map((table) => table.toLowerCase()));
  if (cspTables.has('canvas')) {
    width =
      firstNumber(db, 'SELECT CanvasWidth FROM Canvas LIMIT 1;') ??
      firstNumber(db, 'SELECT Width FROM Canvas LIMIT 1;') ??
      0;
    height =
      firstNumber(db, 'SELECT CanvasHeight FROM Canvas LIMIT 1;') ??
      firstNumber(db, 'SELECT Height FROM Canvas LIMIT 1;') ??
      0;
    dpi = readCanvasDpi(db);
    const unit = firstNumber(db, 'SELECT CanvasUnit FROM Canvas LIMIT 1;') ?? 0;
    const unitsPerInch = CSP_UNITS_PER_INCH[unit];
    if (unitsPerInch !== undefined) {
      width = Math.round(width * dpi / unitsPerInch);
      height = Math.round(height * dpi / unitsPerInch);
    }
  }
  const previewWarnings: string[] = [];
  function readPreview() {
    const preview = cspTables.has('canvaspreview') && (
      firstBlob(db, 'SELECT ImageData FROM CanvasPreview LIMIT 1;') ??
      firstBlob(db, 'SELECT image FROM CanvasPreview LIMIT 1;')
    );
    if (preview) {
      try {
        return decodePreviewPng(preview);
      } catch {
        previewWarnings.push('プレビューPNGが破損しているか、対応していない形式のため読み込めませんでした。');
      }
    } else {
      previewWarnings.push('読み込み可能なプレビュー画像が見つかりませんでした。');
    }
    return undefined;
  }
  let decoded: ReturnType<typeof decodePreviewPng> | undefined;
  const needsPreviewSize = !Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0;
  if (needsPreviewSize) {
    decoded = readPreview();
    width = decoded?.width ?? 1280;
    height = decoded?.height ?? 720;
    warnings.push(decoded
      ? 'キャンバスサイズが不明または無効なため、プレビュー画像のサイズを使用しました。'
      : 'キャンバスサイズが不明または無効なため、既定のサイズを使用しました。');
  }
  const sourceWidth = width, sourceHeight = height;
  const longestSide = Math.max(width, height);
  if (longestSide > MAX_CSP_CANVAS_SIDE) {
    const originalSize = `${width}×${height}`;
    // Divide first so even huge metadata values cannot overflow the calculation.
    width = Math.max(1, Math.round((width / longestSide) * MAX_CSP_CANVAS_SIDE));
    height = Math.max(1, Math.round((height / longestSide) * MAX_CSP_CANVAS_SIDE));
    warnings.push(`キャンバスサイズ（${originalSize}）が上限を超えているため、${width}×${height} に縮小しました。`);
  }

  const recovered = readCspLayers(db, cspTables, externalBlocks, { sourceWidth, sourceHeight, width, height },
    externalBlocks.size ? firstNumber(db, 'SELECT CanvasRootFolder FROM Canvas LIMIT 1;') : null);
  const doc: PaintDocument = {
    id: uid('doc'),
    name: 'CLIP STUDIO 読み込み',
    width, height, dpi,
    layers: [],
    activeLayerId: null,
    selection: null,
  };
  if (recovered) {
    doc.layers = recovered.layers;
    doc.activeLayerId = doc.layers[doc.layers.length - 1].id;
    return { doc, warnings: [...warnings, ...recovered.warnings], fidelity: 'partial' };
  }

  if (!needsPreviewSize) decoded = readPreview();
  warnings.unshift(...previewWarnings);
  warnings.push('CSPのレイヤー構造は復元できません。');
  if (cspTables.has('layer')) {
    const layerWarning = readCspLayerWarning(db);
    if (layerWarning) warnings.push(layerWarning);
  }

  const layer = createRasterLayer(width, height, '統合プレビュー');
  if (decoded) {
    writeCspPreview(decoded, layer.pixels!, width, height);
    warnings.push(decoded.width === width && decoded.height === height
      ? '統合プレビュー画像を読み込みました。'
      : `統合プレビュー画像（${decoded.width}×${decoded.height}）をキャンバスサイズに拡縮して読み込みました。`);
  }

  doc.layers.push(layer);
  doc.activeLayerId = layer.id;
  return { doc, warnings, fidelity: decoded ? 'preview-only' : 'partial' };
}

const SQLITE_MAGIC = 'SQLite format 3\0';
const CSP_HEADER_SIZE = 24;
const CSP_CHUNK_HEADER_SIZE = 16;
const CSP_SQLITE_TAG = 'CHNKSQLi';
const CSP_EXTERNAL_TAG = 'CHNKExta';

function hasAscii(bytes: Uint8Array, offset: number, value: string): boolean {
  if (offset > bytes.length - value.length) return false;
  for (let i = 0; i < value.length; i++) {
    if (bytes[offset + i] !== value.charCodeAt(i)) return false;
  }
  return true;
}

function extractClipContainer(buffer: ArrayBuffer): { database: Uint8Array; externalBlocks: Map<string, Uint8Array> } {
  const bytes = new Uint8Array(buffer);
  const externalBlocks = new Map<string, Uint8Array>();
  if (hasAscii(bytes, 0, SQLITE_MAGIC)) return { database: bytes, externalBlocks };
  if (bytes.length < CSP_HEADER_SIZE || !hasAscii(bytes, 0, 'CSFCHUNK')) {
    throw new Error('Invalid .clip header');
  }

  const header = new DataView(buffer);
  const totalSize = header.getBigUint64(8);
  if (totalSize < BigInt(CSP_HEADER_SIZE) || totalSize > BigInt(bytes.length)) {
    throw new Error('Invalid CSFCHUNK size');
  }
  const end = Number(totalSize);
  const lastChunkOffset = end - CSP_CHUNK_HEADER_SIZE;
  let database: Uint8Array | null = null;

  // Compare 64-bit fields against the available bytes before converting to numbers.
  function payloadEnd(chunkOffset: number): number | null {
    const start = chunkOffset + CSP_CHUNK_HEADER_SIZE;
    const length = header.getBigUint64(chunkOffset + 8);
    return length <= BigInt(end - start) ? start + Number(length) : null;
  }

  function sqlitePayload(chunkOffset: number, finish: number): Uint8Array | null {
    const start = chunkOffset + CSP_CHUNK_HEADER_SIZE;
    if (finish - start < SQLITE_MAGIC.length || !hasAscii(bytes, start, SQLITE_MAGIC)) return null;
    return bytes.subarray(start, finish);
  }

  function readExternal(start: number, finish: number): void {
    if (finish - start < 8) return;
    const length = header.getBigUint64(start);
    if (length === 0n || length > BigInt(finish - start - 8)) return;
    const dataStart = start + 8 + Number(length);
    const nameBytes = bytes.subarray(start + 8, dataStart);
    if (!nameBytes.every((byte) => byte > 0 && byte < 128)) return;
    const name = new TextDecoder().decode(nameBytes);
    externalBlocks.set(name, bytes.subarray(dataStart, finish));
  }

  let offset = CSP_HEADER_SIZE;
  while (offset <= lastChunkOffset && hasAscii(bytes, offset, 'CHNK')) {
    const finish = payloadEnd(offset);
    if (finish === null) break;
    if (hasAscii(bytes, offset, CSP_SQLITE_TAG)) database ??= sqlitePayload(offset, finish);
    if (hasAscii(bytes, offset, CSP_EXTERNAL_TAG)) readExternal(offset + CSP_CHUNK_HEADER_SIZE, finish);
    offset = finish;
  }
  if (offset === end && database) return { database, externalBlocks };

  // Recover chunks after a damaged chunk header or an unusual header offset.
  const container = bytes.subarray(0, end);
  const tagStart = CSP_SQLITE_TAG.charCodeAt(0);
  while (offset <= lastChunkOffset) {
    offset = container.indexOf(tagStart, offset);
    if (offset < 0 || offset > lastChunkOffset) break;
    const isSqlite = hasAscii(bytes, offset, CSP_SQLITE_TAG);
    const isExternal = hasAscii(bytes, offset, CSP_EXTERNAL_TAG);
    const finish = isSqlite || isExternal ? payloadEnd(offset) : null;
    if (finish !== null) {
      if (isSqlite) {
        const sqlite = sqlitePayload(offset, finish);
        if (sqlite) {
          database ??= sqlite;
          offset = finish;
          continue;
        }
      } else {
        readExternal(offset + CSP_CHUNK_HEADER_SIZE, finish);
        offset = finish;
        continue;
      }
    }
    offset++;
  }
  if (database) return { database, externalBlocks };

  // Keep the legacy SQLite recovery scan for containers with unreliable chunk lengths.
  for (let candidate = container.indexOf(tagStart, CSP_HEADER_SIZE);
    candidate !== -1 && candidate <= lastChunkOffset;
    candidate = container.indexOf(tagStart, candidate + 1)) {
    if (!hasAscii(bytes, candidate, CSP_SQLITE_TAG)) continue;
    const finish = payloadEnd(candidate);
    if (finish === null) continue;
    const sqlite = sqlitePayload(candidate, finish);
    if (sqlite) return { database: sqlite, externalBlocks };
  }
  throw new Error('CSFCHUNK has no valid CHNKSQLi payload');
}

/**
 * Import a bare SQLite or CSFCHUNK .clip file.
 *
 * - If it carries HIT Paint's own schema, restore the document losslessly.
 * - Otherwise recover genuine CSP raster layers or use the flattened preview.
 * - If nothing is decodable, return a blank document plus a warning.
 */
export async function importCLIP(buffer: ArrayBuffer): Promise<ImportResult> {
  const SQL = await getSQL();
  let db: Database | undefined;

  try {
    const { database, externalBlocks } = extractClipContainer(buffer);
    db = new SQL.Database(database);
    const tables = listTables(db);
    if (tables.has('hitpaint_layers')) {
      return importHitPaint(db);
    }
    return importGenuineCsp(db, tables, externalBlocks);
  } catch (err) {
    // Unreadable / corrupt file: hand back a blank document so the app stays usable.
    const message = err instanceof Error ? err.message : String(err);
    return {
      doc: createDocument(),
      warnings: [`.clipファイルを読み込めませんでした（${message}）。空のドキュメントを生成しました。`],
      fidelity: 'partial',
    };
  } finally {
    db?.close();
  }
}
