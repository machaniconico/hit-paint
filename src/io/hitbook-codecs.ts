import { Inflate, deflate, deflateRaw } from 'pako';
import { L2_TILE_SIZE } from '../core/tile-store';

export interface TileLayout {
  width: number;
  height: number;
  channels: 1 | 4;
}

export const MAX_TILE_BYTES = L2_TILE_SIZE * L2_TILE_SIZE * 4;
export { deflateRaw };

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function inflateExact(
  bytes: Uint8Array, expected: number, raw: boolean, limit = MAX_TILE_BYTES + L2_TILE_SIZE,
): Uint8Array {
  return inflateBounded(bytes, expected, raw, limit);
}

function inflateBounded(bytes: Uint8Array, expected: number, raw: boolean, limit: number): Uint8Array {
  if (!Number.isSafeInteger(expected) || expected < 0 || expected > limit) {
    throw new Error('Invalid compressed tile size');
  }
  const out = new Uint8Array(expected);
  const inflater = new Inflate({ raw, windowBits: 15, chunkSize: 8192 });
  let offset = 0;
  let complete = false;
  inflater.onData = (chunk) => {
    if (!(chunk instanceof Uint8Array) || offset + chunk.length > expected) {
      throw new Error('Inflated tile exceeds its declared size');
    }
    out.set(chunk, offset);
    offset += chunk.length;
  };
  const finish = inflater.onEnd.bind(inflater);
  inflater.onEnd = (status) => {
    complete = status === 0;
    finish(status);
  };
  if (!inflater.push(bytes, true) || !complete || offset !== expected) throw new Error('Invalid compressed tile');
  return out;
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const IHDR = 0x49484452;
const PLTE = 0x504c5445;
const IDAT = 0x49444154;
const IEND = 0x49454e44;
const TRNS = 0x74524e53;
const MAX_PREVIEW_SIDE = 4096;
const MAX_PREVIEW_PIXELS = 8 * 1024 * 1024;
const MAX_PREVIEW_SCANLINES = MAX_PREVIEW_PIXELS * 4 + MAX_PREVIEW_SIDE;
const PNG_CHANNELS = [1, 0, 3, 1, 2, 0, 4];

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function pngChunk(type: number, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(data.length + 12);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  view.setUint32(4, type);
  chunk.set(data, 8);
  view.setUint32(chunk.length - 4, crc32(chunk.subarray(4, chunk.length - 4)));
  return chunk;
}

export function encodeTilePng(bytes: Uint8Array, layout: TileLayout): Uint8Array {
  const { width, height, channels } = layout;
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = channels === 1 ? 0 : 6;
  const stride = width * channels;
  const scanlines = new Uint8Array((stride + 1) * height);
  for (let row = 0; row < height; row++) {
    scanlines.set(bytes.subarray(row * stride, (row + 1) * stride), row * (stride + 1) + 1);
  }
  return concat([PNG_SIGNATURE, pngChunk(IHDR, header), pngChunk(IDAT, deflate(scanlines)), pngChunk(IEND, new Uint8Array())]);
}

function paeth(left: number, up: number, upperLeft: number): number {
  const p = left + up - upperLeft;
  const a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - upperLeft);
  if (a <= b && a <= c) return left;
  return b <= c ? up : upperLeft;
}

export function decodeTilePng(bytes: Uint8Array): Uint8Array {
  return decodePng(bytes, true).samples;
}

function decodePng(bytes: Uint8Array, tile: boolean) {
  const maxBytes = tile ? 2 * MAX_TILE_BYTES : 40 * 1024 * 1024;
  if (bytes.length < 45 || bytes.length > maxBytes
    || !PNG_SIGNATURE.every((value, index) => bytes[index] === value)) throw new Error('Invalid PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16), height = view.getUint32(20);
  const depth = bytes[24], colorType = bytes[25];
  const channels = PNG_CHANNELS[colorType];
  const maxSide = tile ? L2_TILE_SIZE : MAX_PREVIEW_SIDE;
  const packed = !tile && (colorType === 0 || colorType === 3) && (depth === 1 || depth === 2 || depth === 4);
  if (view.getUint32(8) !== 13 || view.getUint32(12) !== IHDR
    || width === 0 || height === 0 || width > maxSide || height > maxSide
    || (!tile && width * height > MAX_PREVIEW_PIXELS) || (tile && colorType !== 0 && colorType !== 6)
    || (depth !== 8 && !packed) || !channels || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] !== 0) {
    throw new Error('Unsupported PNG layout');
  }

  const compressed: Uint8Array[] = [];
  let palette: Uint8Array | undefined;
  let transparency: Uint8Array | undefined;
  let endFound = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = view.getUint32(offset), type = view.getUint32(offset + 4);
    const end = offset + 8 + length;
    if (end > bytes.length - 4 || crc32(bytes.subarray(offset + 4, end)) !== view.getUint32(end)) {
      throw new Error('Invalid PNG chunk');
    }
    if (type === IDAT) compressed.push(bytes.subarray(offset + 8, end));
    else if (type === IEND && length === 0 && end + 4 === bytes.length) {
      endFound = true;
      break;
    } else if (!tile && type === PLTE) {
      const entries = length / 3;
      if (palette || transparency || compressed.length || colorType === 0 || colorType === 4
        || length % 3 !== 0 || entries === 0 || entries > (colorType === 3 ? 2 ** depth : 256)) {
        throw new Error('Invalid PNG palette');
      }
      palette = bytes.subarray(offset + 8, end);
    } else if (!tile && type === TRNS) {
      const expected = colorType === 0 ? 2 : colorType === 2 ? 6 : 0;
      if (transparency || compressed.length || (colorType === 3
        ? !palette || length === 0 || length > palette.length / 3
        : !expected || length !== expected)) throw new Error('Invalid PNG transparency');
      transparency = bytes.subarray(offset + 8, end);
    } else if (offset !== 8 && (bytes[offset + 4] & 32) === 0) {
      throw new Error('Unsupported PNG chunk');
    }
    offset = end + 4;
  }
  if (!endFound || !compressed.length || (colorType === 3 && !palette)) throw new Error('Incomplete PNG');

  const stride = Math.ceil(width * channels * depth / 8);
  const scanlines = inflateBounded(concat(compressed), (stride + 1) * height, false,
    tile ? MAX_TILE_BYTES + L2_TILE_SIZE : MAX_PREVIEW_SCANLINES);
  const out = new Uint8Array(stride * height);
  for (let row = 0; row < height; row++) {
    const start = row * stride, source = row * (stride + 1);
    const filter = scanlines[source];
    if (filter > 4) throw new Error('Invalid PNG filter');
    for (let column = 0; column < stride; column++) {
      const index = start + column;
      const left = column >= channels ? out[index - channels] : 0;
      const up = row ? out[index - stride] : 0;
      const upperLeft = row && column >= channels ? out[index - stride - channels] : 0;
      const prediction = filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1
        : filter === 4 ? paeth(left, up, upperLeft) : 0;
      out[index] = scanlines[source + 1 + column] + prediction;
    }
  }
  return { width, height, depth, colorType, channels, stride, samples: out, palette, transparency };
}

/** Decode a bounded, non-interlaced preview into 8-bit RGBA. */
export function decodePreviewPng(bytes: Uint8Array): { width: number; height: number; pixels: Uint8Array } {
  const { width, height, depth, colorType, channels, stride, samples, palette, transparency } = decodePng(bytes, false);
  if (colorType === 6) return { width, height, pixels: samples };

  const pixels = new Uint8Array(width * height * 4);
  const maxSample = (1 << depth) - 1;
  const transparent = transparency && new DataView(transparency.buffer, transparency.byteOffset, transparency.byteLength);
  const transparentRed = colorType !== 3 ? transparent?.getUint16(0) : undefined;
  const transparentGreen = colorType === 2 ? transparent?.getUint16(2) : undefined;
  const transparentBlue = colorType === 2 ? transparent?.getUint16(4) : undefined;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const source = y * stride + Math.floor(x * depth / 8) * channels;
      const dest = (y * width + x) * 4;
      const sample = (samples[source] >> (8 - depth - (x * depth) % 8)) & maxSample;
      if (palette && colorType === 3) {
        const index = sample * 3;
        if (index >= palette.length) throw new Error('Invalid PNG palette index');
        pixels[dest] = palette[index];
        pixels[dest + 1] = palette[index + 1];
        pixels[dest + 2] = palette[index + 2];
        pixels[dest + 3] = transparency?.[sample] ?? 255;
      } else if (colorType === 2) {
        const green = samples[source + 1], blue = samples[source + 2];
        pixels[dest] = sample;
        pixels[dest + 1] = green;
        pixels[dest + 2] = blue;
        pixels[dest + 3] = sample === transparentRed && green === transparentGreen && blue === transparentBlue ? 0 : 255;
      } else {
        const gray = sample * 255 / maxSample;
        pixels[dest] = pixels[dest + 1] = pixels[dest + 2] = gray;
        pixels[dest + 3] = colorType === 4 ? samples[source + 1] : sample === transparentRed ? 0 : 255;
      }
    }
  }
  return { width, height, pixels };
}
