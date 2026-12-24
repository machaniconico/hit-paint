import type { RGBA } from '../types';

export interface Swatch {
  color: RGBA;
  weight: number;
}

const BUCKET_COUNT = 4096;
const BUCKET_STRIDE = 4;
const BUCKET_COUNT_OFFSET = 0;
const BUCKET_R_OFFSET = 1;
const BUCKET_G_OFFSET = 2;
const BUCKET_B_OFFSET = 3;

function clamp255(value: number): number {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return Math.round(value);
}

function bucketKey(r: number, g: number, b: number): number {
  return ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
}

function luma(color: RGBA): number {
  return 0.299 * color.r + 0.587 * color.g + 0.114 * color.b;
}

export function extractPalette(px: Uint8ClampedArray, w: number, h: number, count: number): Swatch[] {
  const requested = Math.floor(count);
  if (requested <= 0 || w <= 0 || h <= 0) return [];

  const pixelCount = Math.min(Math.floor(w) * Math.floor(h), Math.floor(px.length / 4));
  if (pixelCount <= 0) return [];

  let scratch: Float64Array | null = null;
  const occupied: number[] = [];
  let opaquePixels = 0;

  for (let pixel = 0; pixel < pixelCount; pixel++) {
    const index = pixel * 4;
    if (px[index + 3] === 0) continue;

    const r = px[index];
    const g = px[index + 1];
    const b = px[index + 2];
    const key = bucketKey(r, g, b);

    if (scratch === null) scratch = new Float64Array(BUCKET_COUNT * BUCKET_STRIDE);
    const offset = key * BUCKET_STRIDE;

    if (scratch[offset + BUCKET_COUNT_OFFSET] === 0) {
      occupied.push(key);
      scratch[offset + BUCKET_COUNT_OFFSET] = 1;
      scratch[offset + BUCKET_R_OFFSET] = r;
      scratch[offset + BUCKET_G_OFFSET] = g;
      scratch[offset + BUCKET_B_OFFSET] = b;
    } else {
      scratch[offset + BUCKET_COUNT_OFFSET]++;
      scratch[offset + BUCKET_R_OFFSET] += r;
      scratch[offset + BUCKET_G_OFFSET] += g;
      scratch[offset + BUCKET_B_OFFSET] += b;
    }

    opaquePixels++;
  }

  if (opaquePixels === 0 || scratch === null) return [];
  const data = scratch;

  // Stable sorting keeps the encounter order when counts tie.
  occupied.sort((leftKey, rightKey) => (
    data[rightKey * BUCKET_STRIDE + BUCKET_COUNT_OFFSET]
    - data[leftKey * BUCKET_STRIDE + BUCKET_COUNT_OFFSET]
  ));

  const limit = Math.min(occupied.length, requested);
  const result: Swatch[] = [];

  for (let position = 0; position < limit; position++) {
    const offset = occupied[position] * BUCKET_STRIDE;
    const pixelTotal = data[offset + BUCKET_COUNT_OFFSET];

    result.push({
      color: {
        r: clamp255(data[offset + BUCKET_R_OFFSET] / pixelTotal),
        g: clamp255(data[offset + BUCKET_G_OFFSET] / pixelTotal),
        b: clamp255(data[offset + BUCKET_B_OFFSET] / pixelTotal),
        a: 255,
      },
      weight: pixelTotal / opaquePixels,
    });
  }

  return result;
}

export function sortByLuma(swatches: Swatch[]): Swatch[] {
  return [...swatches].sort((left, right) => luma(left.color) - luma(right.color));
}

export function toHex(color: RGBA): string {
  const hex = (value: number): string => clamp255(value).toString(16).padStart(2, '0');
  return `#${hex(color.r)}${hex(color.g)}${hex(color.b)}`;
}
