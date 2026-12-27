/**
 * PR #16: Real timelapse export encoders (GIF89a, PNG-sequence ZIP64).
 * Pure/headless-safe: no DOM or platform APIs are used, so the same code runs
 * in Node/Vitest and in the browser (lazy-loaded by the EX Studio dock).
 */
import { deflate } from 'pako';
import type { TimelapseFrame } from '../domain/workflow/timelapse';
import { encodeGif } from './gif';
import { writeZip64, type ZipEntryInput } from './hitbook';
import { crc32 } from './hitbook-codecs';

export type TimelapseExportFormat = 'gif' | 'png-zip' | 'video';
export type TimelapseFps = 6 | 12 | 24 | 30;

export interface ValidatedTimelapse {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_IHDR = 0x49484452;
const PNG_IDAT = 0x49444154;
const PNG_IEND = 0x49454e44;

const encoder = new TextEncoder();

function normalizeFps(fps: number): number {
  if (typeof fps !== 'number' || !Number.isFinite(fps) || fps <= 0) {
    throw new Error(`TIMELAPSE_INVALID_FPS: fps must be a finite positive number (got ${String(fps)})`);
  }
  return Math.min(60, Math.max(1, fps));
}

type ExportFrame = Omit<TimelapseFrame, 'pixels'> & { readonly pixels: Uint8ClampedArray | Uint8Array };

/** Validate each RGBA frame and find the smallest canvas that fits them all. */
export function validateTimelapseFrames(frames: ReadonlyArray<ExportFrame>): ValidatedTimelapse {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('TIMELAPSE_EMPTY_FRAMES: at least one timelapse frame is required');
  }
  let width = 0;
  let height = 0;
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i];
    if (!frame || typeof frame !== 'object') {
      throw new Error(`TIMELAPSE_INVALID_FRAME: frame ${i} is not an object`);
    }
    const { width: w, height: h, pixels } = frame;
    if (!Number.isInteger(w) || w <= 0 || !Number.isInteger(h) || h <= 0) {
      throw new Error(
        `TIMELAPSE_INVALID_DIMENSIONS: frame ${i} has invalid dimensions ${String(w)}x${String(h)}`,
      );
    }
    if (!(pixels instanceof Uint8ClampedArray || pixels instanceof Uint8Array)) {
      throw new Error(`TIMELAPSE_INVALID_PIXELS: frame ${i} requires a Uint8ClampedArray or Uint8Array`);
    }
    const expected = w * h * 4;
    if (pixels.byteLength !== expected) {
      throw new Error(
        `TIMELAPSE_PIXEL_LENGTH_MISMATCH: frame ${i} has ${pixels.byteLength} bytes, expected ${expected}`,
      );
    }
    width = Math.max(width, w);
    height = Math.max(height, h);
  }
  return { width, height, frameCount: frames.length };
}

/** Center without scaling. Odd padding leaves the extra pixel on the right or bottom. */
export function normalizeTimelapseFrames(frames: ReadonlyArray<ExportFrame>) {
  const { width, height } = validateTimelapseFrames(frames);
  const normalized = frames.map(({ width: w, height: h, pixels }) => {
    if (w === width && h === height) {
      return pixels instanceof Uint8ClampedArray
        ? pixels
        : new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    }
    const padded = new Uint8ClampedArray(width * height * 4);
    const left = Math.floor((width - w) / 2);
    const top = Math.floor((height - h) / 2);
    const stride = w * 4;
    for (let y = 0; y < h; y += 1) {
      padded.set(pixels.subarray(y * stride, (y + 1) * stride), ((top + y) * width + left) * 4);
    }
    return padded;
  });
  return { width, height, frames: normalized };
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

/** Pure PNG (RGBA 8-bit) encoder using pako deflate; browser-independent. */
export function encodePngRgba(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number): Uint8Array {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`PNG_INVALID_DIMENSIONS: invalid dimensions ${String(width)}x${String(height)}`);
  }
  const expected = width * height * 4;
  if (rgba.length !== expected) {
    throw new Error(`PNG_PIXEL_LENGTH_MISMATCH: got ${rgba.length} bytes, expected ${expected}`);
  }

  const header = new Uint8Array(13);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  header[8] = 8; // bit depth
  header[9] = 6; // color type RGBA
  header[10] = 0; // compression
  header[11] = 0; // filter method
  header[12] = 0; // interlace

  const stride = width * 4;
  const scanlines = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const dst = y * (stride + 1);
    scanlines[dst] = 0; // filter type: None
    scanlines.set(rgba.subarray(y * stride, (y + 1) * stride), dst + 1);
  }

  const ihdr = pngChunk(PNG_IHDR, header);
  const idat = pngChunk(PNG_IDAT, deflate(scanlines));
  const iend = pngChunk(PNG_IEND, new Uint8Array(0));
  const out = new Uint8Array(PNG_SIGNATURE.length + ihdr.length + idat.length + iend.length);
  let offset = 0;
  for (const part of [PNG_SIGNATURE, ihdr, idat, iend]) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Encode timelapse frames as an animated GIF89a. */
export function encodeTimelapseGif(frames: ReadonlyArray<ExportFrame>, fps: number): Uint8Array {
  const normalizedFps = normalizeFps(fps);
  const { width, height } = validateTimelapseFrames(frames);
  // Reject oversized screens before allocating any padded frames.
  if (width > 65535 || height > 65535) {
    throw new Error(`TIMELAPSE_GIF_DIMENSIONS: ${width}x${height} exceeds the GIF limit of 65535 per dimension`);
  }
  const normalized = normalizeTimelapseFrames(frames);
  return encodeGif({
    width,
    height,
    loop: 0,
    frames: normalized.frames.map((rgba, index) => {
      const start = Math.round((index * 100) / normalizedFps);
      const end = Math.round(((index + 1) * 100) / normalizedFps);
      return { rgba, delayMs: Math.max(1, end - start) * 10 };
    }),
  });
}

/** Encode timelapse frames as PNG files + manifest.json inside a ZIP64 archive. */
export function encodeTimelapsePngZip(frames: ReadonlyArray<ExportFrame>, fps: number): Uint8Array {
  const normalizedFps = normalizeFps(fps);
  const { width, height } = validateTimelapseFrames(frames);
  const entries: ZipEntryInput[] = frames.map((frame, index) => ({
    name: `timelapse_${String(index + 1).padStart(4, '0')}.png`,
    data: encodePngRgba(frame.pixels, frame.width, frame.height),
  }));
  const variableDimensions = frames.some((frame) => frame.width !== width || frame.height !== height);
  const manifest = {
    fps: normalizedFps,
    frameCount: frames.length,
    width,
    height,
    ...(variableDimensions && { variableDimensions }),
  };
  entries.push({
    name: 'manifest.json',
    data: encoder.encode(JSON.stringify(manifest)),
  });
  return writeZip64(entries);
}
