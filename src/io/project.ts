import { proofMetadata } from '../color/soft-proof-settings';
import { BLEND_MODES, type PaintDocument, type Layer } from '../types';
import { fitsShapeVertexBudget, Smax } from '../vector/shape';
import { checkLayerTextOptions, validTextOptions } from './text-data';

export interface ShapeSideRepair {
  pageId: string;
  layerId: string;
  originalSides: number;
  repairedSides: number;
}

export interface ProjectJSON {
  version: number;
  [k: string]: unknown;
}

const PROJECT_VERSION = 1;
const INVALID_BASE64_CHAR = /[^A-Za-z0-9+/]/;
const LAYER_KINDS = ['raster', 'group', 'adjustment'] as const;
const BALLOON_SHAPES = ['ellipse', 'rounded-rect', 'cloud', 'flash'];
const BALLOON_TAIL_STYLES = ['straight', 'curved', 'thought'];
// A multiple of 3 keeps padding confined to the final encoding chunk.
const BASE64_BYTE_CHUNK = 8190;
const BASE64_TEXT_CHUNK = BASE64_BYTE_CHUNK / 3 * 4;
const base64Runtime = globalThis as typeof globalThis & {
  btoa(binary: string): string;
  atob(base64: string): string;
};

type BufferLike = Uint8Array & { toString(encoding?: string): string };

interface BufferConstructorLike {
  from(data: Uint8Array | Uint8ClampedArray | readonly number[]): BufferLike;
  from(data: string, encoding: 'base64'): Uint8Array;
}

function getBuffer(): BufferConstructorLike | undefined {
  const maybe = (globalThis as { Buffer?: BufferConstructorLike }).Buffer;
  return maybe && typeof maybe.from === 'function' ? maybe : undefined;
}

type Base64Uint8Array = Uint8Array & { toBase64(): string };

interface Base64Uint8ArrayConstructorLike {
  fromBase64(value: string): Uint8Array;
}

function hasNativeToBase64(): boolean {
  return typeof (Uint8Array.prototype as unknown as { toBase64?: unknown }).toBase64 === 'function';
}

function getNativeFromBase64(): Base64Uint8ArrayConstructorLike | undefined {
  const maybe = Uint8Array as unknown as Base64Uint8ArrayConstructorLike;
  return typeof maybe.fromBase64 === 'function' ? maybe : undefined;
}

function encodeBase64(bytes: Uint8ClampedArray): string {
  const buffer = getBuffer();
  if (buffer) return buffer.from(bytes).toString('base64');

  if (hasNativeToBase64()) {
    const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length) as Base64Uint8Array;
    return view.toBase64();
  }

  let output = '';
  for (let i = 0; i < bytes.length; i += BASE64_BYTE_CHUNK) {
    output += base64Runtime.btoa(String.fromCharCode(...bytes.subarray(i, i + BASE64_BYTE_CHUNK)));
  }
  return output;
}

function decodeBase64(value: string): Uint8ClampedArray {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  if (value.length % 4 !== 0 || INVALID_BASE64_CHAR.test(value.slice(0, value.length - padding))) {
    throw new Error('Invalid project base64 data');
  }

  const buffer = getBuffer();
  if (buffer) return new Uint8ClampedArray(buffer.from(value, 'base64'));

  const fromBase64 = getNativeFromBase64();
  if (fromBase64) {
    const decoded = fromBase64.fromBase64(value);
    return new Uint8ClampedArray(decoded.buffer, decoded.byteOffset, decoded.length);
  }

  const bytes = new Uint8ClampedArray((value.length / 4) * 3 - padding);
  let offset = 0;

  for (let i = 0; i < value.length; i += BASE64_TEXT_CHUNK) {
    const binary = base64Runtime.atob(value.slice(i, i + BASE64_TEXT_CHUNK));
    for (let j = 0; j < binary.length; j++) bytes[offset++] = binary.charCodeAt(j);
  }

  return bytes;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

// structuredClone may return pixel buffers from another realm when restoring tabs.
export function isPixelBuffer(value: unknown): value is Uint8ClampedArray {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8ClampedArray]';
}

function toJSONValue(value: unknown): unknown {
  if (isPixelBuffer(value)) return encodeBase64(value);
  if (Array.isArray(value)) return value.map((item) => toJSONValue(item));
  if (!isRecord(value)) return value;

  const entries: [string, unknown][] = [];
  for (const childKey of Object.keys(value).sort()) {
    const child = value[childKey];
    if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
    entries.push([childKey, toJSONValue(child)]);
  }
  return Object.fromEntries(entries);
}

export function encodeProjectValue(doc: PaintDocument): ProjectJSON {
  checkLayerTextOptions(doc);
  const input = doc as unknown as Record<string, unknown>;
  const entries: [string, unknown][] = [['version', PROJECT_VERSION]];

  for (const key of Object.keys(input).sort()) {
    if (key === 'version' || key === 'softProofSettings') continue;

    const value = input[key];
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue;
    entries.push([key, toJSONValue(value)]);
  }

  return { ...Object.fromEntries(entries), ...proofMetadata(doc.softProofSettings) } as ProjectJSON;
}

function fromJSONValue(value: unknown, key = ''): unknown {
  if ((key === 'pixels' || key === 'mask') && typeof value === 'string') {
    return decodeBase64(value);
  }
  if (Array.isArray(value)) return value.map((item) => fromJSONValue(item));
  if (!isRecord(value)) return value;

  return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, fromJSONValue(child, childKey)]));
}

function fail(message: string): never {
  throw new Error(message);
}

function requireString(record: Record<string, unknown>, key: string, subject: string): void {
  if (typeof record[key] !== 'string') fail(`Invalid project: ${subject}.${key} is required`);
}

function requireNumber(record: Record<string, unknown>, key: string, subject: string): void {
  if (typeof record[key] !== 'number') fail(`Invalid project: ${subject}.${key} is required`);
}

function requireBoolean(record: Record<string, unknown>, key: string, subject: string): void {
  if (typeof record[key] !== 'boolean') fail(`Invalid project: ${subject}.${key} is required`);
}

function validateOptionalData(record: Record<string, unknown>, key: string, subject: string): void {
  if (hasOwn(record, key) && !isRecord(record[key])) {
    fail(`Invalid project: ${subject}.${key} must be an object`);
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validBalloonColor(value: unknown): boolean {
  return isRecord(value) && [value.r, value.g, value.b, value.a].every((channel) =>
    isFiniteNumber(channel) && Number.isInteger(channel) && channel >= 0 && channel <= 255,
  );
}

function validBalloonTail(value: unknown): boolean {
  return isRecord(value)
    && typeof value.style === 'string' && BALLOON_TAIL_STYLES.includes(value.style)
    && [value.tipX, value.tipY, value.baseAngleRad].every(isFiniteNumber)
    && isFiniteNumber(value.baseWidthPx) && value.baseWidthPx > 0
    && (!hasOwn(value, 'curveOffset') || isFiniteNumber(value.curveOffset));
}

export function validBalloonData(value: unknown): boolean {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.shape === 'string' && BALLOON_SHAPES.includes(value.shape)
    && [value.cx, value.cy].every(isFiniteNumber)
    && isFiniteNumber(value.rx) && value.rx > 0
    && isFiniteNumber(value.ry) && value.ry > 0
    && isFiniteNumber(value.strokeWidth) && value.strokeWidth >= 0
    && validBalloonColor(value.fillColor) && validBalloonColor(value.strokeColor)
    && Array.isArray(value.tails) && value.tails.every(validBalloonTail)
    && typeof value.text === 'string' && typeof value.fontFamily === 'string'
    && typeof value.vertical === 'boolean';
}

function validateLayer(value: unknown, index: number): Layer {
  if (!isRecord(value)) fail(`Invalid project: layers[${index}] must be an object`);

  const subject = `layers[${index}]`;
  requireString(value, 'id', subject);
  requireString(value, 'name', subject);
  requireBoolean(value, 'visible', subject);
  requireNumber(value, 'opacity', subject);
  requireBoolean(value, 'locked', subject);
  requireBoolean(value, 'clipping', subject);

  if (!LAYER_KINDS.includes(value.kind as (typeof LAYER_KINDS)[number])) {
    fail(`Invalid project: ${subject}.kind is required`);
  }
  if (!BLEND_MODES.includes(value.blendMode as (typeof BLEND_MODES)[number])) {
    fail(`Invalid project: ${subject}.blendMode is required`);
  }
  if (hasOwn(value, 'pixels') && !(value.pixels instanceof Uint8ClampedArray)) {
    fail(`Invalid project: ${subject}.pixels must be base64`);
  }
  if (hasOwn(value, 'mask') && !(value.mask instanceof Uint8ClampedArray)) {
    fail(`Invalid project: ${subject}.mask must be base64`);
  }
  if (hasOwn(value, 'children') && (!Array.isArray(value.children) || !value.children.every((id) => typeof id === 'string'))) {
    fail(`Invalid project: ${subject}.children must be an array of strings`);
  }

  validateOptionalData(value, 'textData', subject);
  if (isRecord(value.textData) && !validTextOptions(value.textData)) {
    fail(`Invalid project: ${subject}.textData has malformed text options`);
  }
  if (hasOwn(value, 'balloonData') && !validBalloonData(value.balloonData)) {
    fail(`Invalid project: ${subject}.balloonData is malformed`);
  }
  validateOptionalData(value, 'vectorData', subject);
  validateOptionalData(value, 'shapeData', subject);
  validateOptionalData(value, 'adjustment', subject);

  return value as unknown as Layer;
}

function validateSelection(value: unknown): PaintDocument['selection'] {
  if (value === null) return null;
  if (!isRecord(value)) fail('Invalid project: selection must be null or an object');
  if (!(value.mask instanceof Uint8ClampedArray)) fail('Invalid project: selection.mask must be base64');
  requireNumber(value, 'width', 'selection');
  requireNumber(value, 'height', 'selection');
  return value as unknown as PaintDocument['selection'];
}

function validateProject(value: unknown): PaintDocument {
  if (!isRecord(value)) fail('Invalid project: root must be an object');
  if (typeof value.version !== 'number') fail('Invalid project: version is required');
  if (value.version !== PROJECT_VERSION) fail(`Unsupported project version: ${value.version}`);

  requireString(value, 'id', 'document');
  requireString(value, 'name', 'document');
  requireNumber(value, 'width', 'document');
  requireNumber(value, 'height', 'document');
  requireNumber(value, 'dpi', 'document');

  if (!Array.isArray(value.layers)) fail('Invalid project: document.layers is required');
  value.layers = value.layers.map((layer, index) => validateLayer(layer, index));

  if (value.activeLayerId !== null && typeof value.activeLayerId !== 'string') {
    fail('Invalid project: document.activeLayerId is required');
  }
  value.selection = validateSelection(value.selection);
  // Nested masks already use the same recursive base64 codec as selection.mask.
  if (hasOwn(value, 'savedSelections')) {
    if (!Array.isArray(value.savedSelections)) fail('Invalid project: savedSelections must be an array');
    const ids = new Set<string>();
    for (const channel of value.savedSelections) {
      const sel = validateSelection(channel);
      if (!sel || !isRecord(channel) || sel.mask.length !== sel.width * sel.height) fail('Invalid saved selection');
      requireString(channel, 'name', 'savedSelection');
      requireString(channel, 'id', 'savedSelection');
      if (!channel.id || ids.has(channel.id as string)) fail('Invalid saved selection id');
      ids.add(channel.id as string);
    }
  }

  return value as unknown as PaintDocument;
}

export function serializeProject(doc: PaintDocument): string {
  return JSON.stringify(encodeProjectValue(doc));
}

export function decodeProjectValue(value: unknown): PaintDocument {
  if (value && typeof value === 'object' && !Array.isArray(value) && 'softProofSettings' in value) {
    const { softProofSettings, ...page } = value;
    value = { ...page, ...proofMetadata(softProofSettings) };
  }
  checkLayerTextOptions(value);
  return validateProject(fromJSONValue(value));
}

/** Migrate a decoded v1 page in place without changing its raster caches. */
export function repairLegacyShapeSides(page: PaintDocument): ShapeSideRepair[] {
  const repairs: ShapeSideRepair[] = [];
  for (const layer of page.layers) {
    const shape = layer.shapeData;
    if (!shape || (shape.shape !== 'polygon' && shape.shape !== 'star')) continue;

    const originalSides = shape.sides;
    const repairedSides = Smax(page.height, shape.shape === 'star');
    if (originalSides !== undefined && Number.isFinite(originalSides) && Math.floor(originalSides) > repairedSides) {
      shape.sides = repairedSides;
      repairs.push({ pageId: page.id, layerId: layer.id, originalSides, repairedSides });
    }
    if (!fitsShapeVertexBudget(shape, page.height)) fail('Invalid project: invalid shape sides for the page');
  }
  return repairs;
}

export function deserializeProject(json: string, onRepair?: (repair: ShapeSideRepair) => void): PaintDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('Invalid project JSON');
  }

  const page = decodeProjectValue(parsed);
  const repairs = repairLegacyShapeSides(page);
  if (onRepair) repairs.forEach(onRepair);
  return page;
}
