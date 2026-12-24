import type { TipAlpha } from '../types';

/**
 * ストレート RGBA(length=width*height*4)を tip アルファへ変換する。
 *
 * - source 既定 'auto': rgba 内に alpha<255 の画素が1つでもあれば 'alpha'、
 *   無ければ 'luminance' を採用。
 * - 'alpha': data[i] = a/255。
 * - 'luminance': 輝度 L=(0.299r+0.587g+0.114b)/255。CLIP の tip は
 *   「黒=インク」慣習なので data[i] = 1 - L(黒→1, 白→0)。
 * - invert:true なら最終 data を 1-data に反転。
 */
export function pngRgbaToTipAlpha(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  opts?: { source?: 'alpha' | 'luminance' | 'auto'; invert?: boolean },
): TipAlpha {
  const count = width * height;
  const data = new Float32Array(count);

  // 'auto' は半透明画素の有無で alpha / luminance を切り替える。
  let source = opts?.source ?? 'auto';
  if (source === 'auto') {
    let hasTransparency = false;
    for (let i = 0; i < count; i += 1) {
      if (rgba[i * 4 + 3] < 255) {
        hasTransparency = true;
        break;
      }
    }
    source = hasTransparency ? 'alpha' : 'luminance';
  }

  if (source === 'alpha') {
    for (let i = 0; i < count; i += 1) {
      data[i] = rgba[i * 4 + 3] / 255;
    }
  } else {
    for (let i = 0; i < count; i += 1) {
      const r = rgba[i * 4];
      const g = rgba[i * 4 + 1];
      const b = rgba[i * 4 + 2];
      const l = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      // 黒(L=0)→1, 白(L=1)→0。
      data[i] = 1 - l;
    }
  }

  if (opts?.invert) {
    for (let i = 0; i < count; i += 1) {
      data[i] = 1 - data[i];
    }
  }

  return { width, height, data };
}
