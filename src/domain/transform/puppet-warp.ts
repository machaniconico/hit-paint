export interface PuppetPin {
  id: string;
  srcX: number;
  srcY: number;
  dstX: number;
  dstY: number;
}

export interface PuppetWarpOptions {
  stiffness?: number;
  alpha?: number;
}

export class DuplicatePinDestinationError extends Error {}

const EPS = 1e-4;

function resolveAlpha(alpha: number | undefined): number {
  return typeof alpha === 'number' && Number.isFinite(alpha) && alpha > 0 ? alpha : 2;
}

function resolveEps(stiffness: number | undefined): number {
  const scale = typeof stiffness === 'number' && Number.isFinite(stiffness) && stiffness > 0
    ? stiffness
    : 1;
  return EPS * scale;
}

function assertValidPins(pins: readonly PuppetPin[]): void {
  if (!Array.isArray(pins)) throw new Error('pins must be an array.');
  for (let i = 0; i < pins.length; i += 1) {
    const pin = pins[i];
    if (!pin || ![pin.srcX, pin.srcY, pin.dstX, pin.dstY].every(Number.isFinite)) {
      throw new Error(`Invalid puppet pin at index ${i}: coordinates must be finite numbers.`);
    }
    for (let j = 0; j < i; j += 1) {
      const previous = pins[j];
      if (pin.srcX === previous.srcX && pin.srcY === previous.srcY) continue;
      if (Math.hypot(pin.dstX - previous.dstX, pin.dstY - previous.dstY) <= 1e-6) {
        throw new DuplicatePinDestinationError('Conflicting duplicate pin destination');
      }
    }
  }
}

function isZeroDisplacement(pin: PuppetPin): boolean {
  return pin.srcX === pin.dstX && pin.srcY === pin.dstY;
}

function sampleInverse(
  x: number,
  y: number,
  pins: readonly PuppetPin[],
  alpha: number,
  eps: number,
): { sx: number; sy: number } {
  if (pins.length === 0) return { sx: x, sy: y };

  let weightSum = 0;
  let sourceOffsetX = 0;
  let sourceOffsetY = 0;

  for (let i = 0; i < pins.length; i += 1) {
    const pin = pins[i];
    const dx = x - pin.dstX;
    const dy = y - pin.dstY;
    const distanceSquared = dx * dx + dy * dy;
    if (distanceSquared === 0) return { sx: pin.srcX, sy: pin.srcY };

    const weight = 1 / (Math.pow(distanceSquared, alpha / 2) + eps);
    weightSum += weight;
    sourceOffsetX += weight * (pin.srcX - pin.dstX);
    sourceOffsetY += weight * (pin.srcY - pin.dstY);
  }

  if (!(weightSum > 0) || !Number.isFinite(weightSum)) return { sx: x, sy: y };
  return {
    sx: x + sourceOffsetX / weightSum,
    sy: y + sourceOffsetY / weightSum,
  };
}

export function sampleInverseDisplacement(
  x: number,
  y: number,
  pins: readonly PuppetPin[],
  alpha = 2,
): { sx: number; sy: number } {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error('Sample coordinates must be finite numbers.');
  }
  assertValidPins(pins);
  return sampleInverse(x, y, pins, resolveAlpha(alpha), EPS);
}

function sampleBilinear(
  src: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  sx: number,
  sy: number,
  out: Uint8ClampedArray,
  outIndex: number,
): void {
  const clampedX = Math.min(width - 1, Math.max(0, sx));
  const clampedY = Math.min(height - 1, Math.max(0, sy));
  const x0 = Math.floor(clampedX);
  const y0 = Math.floor(clampedY);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = clampedX - x0;
  const fy = clampedY - y0;
  const i00 = (y0 * width + x0) * 4;
  const i10 = (y0 * width + x1) * 4;
  const i01 = (y1 * width + x0) * 4;
  const i11 = (y1 * width + x1) * 4;

  const a00 = (1 - fx) * (1 - fy) * src[i00 + 3];
  const a10 = fx * (1 - fy) * src[i10 + 3];
  const a01 = (1 - fx) * fy * src[i01 + 3];
  const a11 = fx * fy * src[i11 + 3];
  const aSum = a00 + a10 + a01 + a11;
  if (aSum === 0) {
    out.fill(0, outIndex, outIndex + 4);
    return;
  }

  for (let channel = 0; channel < 3; channel += 1) {
    const sum = a00 * src[i00 + channel] + a10 * src[i10 + channel]
      + a01 * src[i01 + channel] + a11 * src[i11 + channel];
    out[outIndex + channel] = Math.round(sum / aSum);
  }
  out[outIndex + 3] = Math.round(aSum);
}

export function warpPixelsWithPins(
  src: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  pins: readonly PuppetPin[],
  opts?: PuppetWarpOptions,
): Uint8ClampedArray {
  if (!(src instanceof Uint8ClampedArray || src instanceof Uint8Array)) {
    throw new TypeError('Source pixels must be a Uint8ClampedArray or Uint8Array.');
  }
  if (!Number.isInteger(width) || width <= 0) {
    throw new Error(`Invalid width: ${width}. Width must be a positive integer.`);
  }
  if (!Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid height: ${height}. Height must be a positive integer.`);
  }
  const expectedLength = width * height * 4;
  if (src.length !== expectedLength) {
    throw new Error(`Invalid source pixel length: expected ${expectedLength}, received ${src.length}.`);
  }
  assertValidPins(pins);
  if (pins.length === 0 || pins.every(isZeroDisplacement)) {
    return new Uint8ClampedArray(src);
  }

  const alpha = resolveAlpha(opts?.alpha);
  const eps = resolveEps(opts?.stiffness);
  const out = new Uint8ClampedArray(src.length);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const { sx, sy } = sampleInverse(x, y, pins, alpha, eps);
      sampleBilinear(src, width, height, sx, sy, out, (y * width + x) * 4);
    }
  }

  return out;
}
