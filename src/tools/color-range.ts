import type { RGBA } from '../types';
import { rgbToHsv } from '../color/color';

const hues = { reds: 0, yellows: 60, greens: 120, cyans: 180, blues: 240, magentas: 300 };
export type ColorRangePreset = keyof typeof hues | 'sampled' | 'highlights' | 'midtones' | 'shadows' | 'opacity';
export interface ColorRangeOptions {
  preset: ColorRangePreset;
  samples?: RGBA[];
  excludedSamples?: RGBA[];
  fuzziness: number;
  invert?: boolean;
}

function smooth(t: number) {
  return t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t);
}

// Red-mean weighted RGB distance, normalized to the scale of a single channel.
function match(r: number, g: number, b: number, samples: RGBA[], radius: number) {
  let best = Infinity;
  for (const s of samples) {
    const red = (r + s.r) / 512;
    const d = (2 + red) * (r - s.r) ** 2 + 4 * (g - s.g) ** 2 + (3 - red) * (b - s.b) ** 2;
    if (!d) return 1;
    best = Math.min(best, d);
  }
  return radius ? 1 - smooth(Math.sqrt(best / 3) / radius) : 0;
}

export function computeColorRangeMask(pixels: Uint8ClampedArray, width: number, height: number,
  { preset, samples = [], excludedSamples = [], fuzziness, invert }: ColorRangeOptions) {
  const mask = new Uint8ClampedArray(width > 0 && height > 0 ? width * height : 0);
  const radius = Math.max(0, Math.min(200, fuzziness));
  for (let i = 0; i < mask.length && i * 4 + 3 < pixels.length; i++) {
    const j = i * 4, r = pixels[j], g = pixels[j+1], b = pixels[j+2], a = pixels[j+3];
    let weight = 1;
    if (preset === 'sampled') {
      weight = match(r, g, b, samples, radius) * (1 - match(r, g, b, excludedSamples, radius));
    } else if (preset === 'highlights' || preset === 'midtones' || preset === 'shadows') {
      const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      const distance = Math.abs(luma - (preset === 'highlights' ? 1 : preset === 'shadows' ? 0 : 0.5));
      weight = 1 - smooth((distance - 0.06) / (0.26 + radius / 1000));
    } else if (preset !== 'opacity') {
      const { h, s, v } = rgbToHsv({ r, g, b });
      const delta = Math.abs(h - hues[preset]);
      weight = smooth(s * v * 3) * (1 - smooth(Math.min(delta, 360 - delta) / (40 + radius / 4)));
    }
    mask[i] = Math.round(a * weight);
    if (invert) mask[i] = 255 - mask[i];
  }
  return mask;
}
