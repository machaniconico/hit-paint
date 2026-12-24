import {
  blendChannel,
  clamp01,
  clampByte as clamp255,
  maskCoverageUnchecked as maskCoverage,
} from './pixel-utils';

export interface BrightnessContrastOptions {
  brightness: number;
  contrast: number;
}

export interface HueSaturationOptions {
  hue: number;
  saturation: number;
}

export interface LevelsOptions {
  inBlack: number;
  inWhite: number;
  gamma: number;
  outBlack: number;
  outWhite: number;
}

type Mask = Uint8ClampedArray | null | undefined;

function wrapHue(value: number): number {
  return ((value % 360) + 360) % 360;
}

export function resolveNoOptionsMask(
  optsOrMask?: Mask | Record<string, never>,
  mask?: Mask,
): Mask {
  return optsOrMask instanceof Uint8ClampedArray ? optsOrMask : mask;
}

function rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;

  let h = 0;
  if (delta !== 0) {
    if (max === rn) {
      h = 60 * (((gn - bn) / delta) % 6);
    } else if (max === gn) {
      h = 60 * ((bn - rn) / delta + 2);
    } else {
      h = 60 * ((rn - gn) / delta + 4);
    }
  }

  return {
    h: wrapHue(h),
    s: max === 0 ? 0 : delta / max,
    v: max,
  };
}

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const chroma = v * s;
  const segment = wrapHue(h) / 60;
  const x = chroma * (1 - Math.abs((segment % 2) - 1));
  const m = v - chroma;
  let r = 0;
  let g = 0;
  let b = 0;

  if (segment < 1) {
    r = chroma;
    g = x;
  } else if (segment < 2) {
    r = x;
    g = chroma;
  } else if (segment < 3) {
    g = chroma;
    b = x;
  } else if (segment < 4) {
    g = x;
    b = chroma;
  } else if (segment < 5) {
    r = x;
    b = chroma;
  } else {
    r = chroma;
    b = x;
  }

  return [
    clamp255((r + m) * 255),
    clamp255((g + m) * 255),
    clamp255((b + m) * 255),
  ];
}

export function adjustBrightnessContrast(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  opts: BrightnessContrastOptions,
  mask?: Mask,
): Uint8ClampedArray {
  const brightness = Math.max(-100, Math.min(100, opts.brightness)) * 2.55;
  const contrast = Math.max(-100, Math.min(100, opts.contrast)) * 2.55;
  const factor = (259 * (contrast + 255)) / (255 * (259 - contrast));

  for (let pixel = 0; pixel < width * height; pixel++) {
    const coverage = maskCoverage(mask, pixel);
    if (coverage <= 0) continue;

    const i = pixel * 4;
    for (let channel = 0; channel < 3; channel++) {
      const original = pixels[i + channel];
      const filtered = factor * (original - 128) + 128 + brightness;
      pixels[i + channel] = blendChannel(original, filtered, coverage);
    }
  }

  return pixels;
}

export function invertColors(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  optsOrMask?: Mask | Record<string, never>,
  mask?: Mask,
): Uint8ClampedArray {
  const resolvedMask = resolveNoOptionsMask(optsOrMask, mask);

  for (let pixel = 0; pixel < width * height; pixel++) {
    const coverage = maskCoverage(resolvedMask, pixel);
    if (coverage <= 0) continue;

    const i = pixel * 4;
    for (let channel = 0; channel < 3; channel++) {
      const original = pixels[i + channel];
      pixels[i + channel] = blendChannel(original, 255 - original, coverage);
    }
  }

  return pixels;
}

export function grayscale(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  optsOrMask?: Mask | Record<string, never>,
  mask?: Mask,
): Uint8ClampedArray {
  const resolvedMask = resolveNoOptionsMask(optsOrMask, mask);

  for (let pixel = 0; pixel < width * height; pixel++) {
    const coverage = maskCoverage(resolvedMask, pixel);
    if (coverage <= 0) continue;

    const i = pixel * 4;
    const originalR = pixels[i];
    const originalG = pixels[i + 1];
    const originalB = pixels[i + 2];
    const luminance = 0.299 * originalR + 0.587 * originalG + 0.114 * originalB;

    pixels[i] = blendChannel(originalR, luminance, coverage);
    pixels[i + 1] = blendChannel(originalG, luminance, coverage);
    pixels[i + 2] = blendChannel(originalB, luminance, coverage);
  }

  return pixels;
}

export function adjustHueSaturation(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  opts: HueSaturationOptions,
  mask?: Mask,
): Uint8ClampedArray {
  const hue = Math.max(-180, Math.min(180, opts.hue));
  const saturation = Math.max(-100, Math.min(100, opts.saturation));

  for (let pixel = 0; pixel < width * height; pixel++) {
    const coverage = maskCoverage(mask, pixel);
    if (coverage <= 0) continue;

    const i = pixel * 4;
    const originalR = pixels[i];
    const originalG = pixels[i + 1];
    const originalB = pixels[i + 2];
    const hsv = rgbToHsv(originalR, originalG, originalB);
    const adjustedS = saturation < 0
      ? hsv.s * (1 + saturation / 100)
      : hsv.s + (1 - hsv.s) * (saturation / 100);
    const [filteredR, filteredG, filteredB] = hsvToRgb(hsv.h + hue, clamp01(adjustedS), hsv.v);

    pixels[i] = blendChannel(originalR, filteredR, coverage);
    pixels[i + 1] = blendChannel(originalG, filteredG, coverage);
    pixels[i + 2] = blendChannel(originalB, filteredB, coverage);
  }

  return pixels;
}

export function adjustLevels(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  opts: LevelsOptions,
  mask?: Mask,
): Uint8ClampedArray {
  const inBlack = Math.max(0, Math.min(255, opts.inBlack));
  const inWhite = Math.max(0, Math.min(255, opts.inWhite));
  const gamma = Math.max(0.01, opts.gamma);
  const outBlack = Math.max(0, Math.min(255, opts.outBlack));
  const outWhite = Math.max(0, Math.min(255, opts.outWhite));
  const inputRange = Math.max(1, inWhite - inBlack);

  for (let pixel = 0; pixel < width * height; pixel++) {
    const coverage = maskCoverage(mask, pixel);
    if (coverage <= 0) continue;

    const i = pixel * 4;
    for (let channel = 0; channel < 3; channel++) {
      const original = pixels[i + channel];
      const normalized = clamp01((original - inBlack) / inputRange);
      const corrected = Math.pow(normalized, 1 / gamma);
      const filtered = outBlack + corrected * (outWhite - outBlack);
      pixels[i + channel] = blendChannel(original, filtered, coverage);
    }
  }

  return pixels;
}
