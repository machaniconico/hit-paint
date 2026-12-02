import {
  blendChannel,
  maskCoverage,
  rgbaIndex,
  sampleBilinear,
} from './pixel-utils';

export interface LensDistortOptions {
  amount: number;
  cx?: number;
  cy?: number;
}

type Mask = Uint8ClampedArray | null | undefined;

function clamp(value: number, min: number, max: number): number {
  if (value <= min) return min;
  if (value >= max) return max;
  return value;
}

export function lensDistort(
  px: Uint8ClampedArray,
  w: number,
  h: number,
  opts: LensDistortOptions,
  mask?: Mask,
): void {
  const amount = clamp(opts.amount, -1, 1);
  if (w <= 0 || h <= 0 || amount === 0 || !Number.isFinite(amount)) return;

  const cx = opts.cx ?? (w - 1) / 2;
  const cy = opts.cy ?? (h - 1) / 2;
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return;

  const radiusScale = Math.max(
    Math.hypot(cx, cy),
    Math.hypot(w - 1 - cx, cy),
    Math.hypot(cx, h - 1 - cy),
    Math.hypot(w - 1 - cx, h - 1 - cy),
    1,
  );
  const source = new Uint8ClampedArray(px);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const pixel = y * w + x;
      const coverage = maskCoverage(mask, pixel);
      if (coverage <= 0) continue;

      const dx = x - cx;
      const dy = y - cy;
      const radius = Math.hypot(dx, dy) / radiusScale;
      // 宛先半径 r に対し source 係数 1 - amount*r^2 で直接サンプル(順写像 r*(1+amount*r^2) の一次逆近似)。
      // amount>0=樽型: factor<1 で中心寄りからサンプル→中心拡大。amount<0=糸巻き: factor>1 で外寄り。
      // 係数は amount∈[-1,1],r∈[0,1] で [0,2] に収まり単調・端クランプ安全(負方向の潰れなし)。
      const factor = 1 - amount * radius * radius;
      const sx = cx + dx * factor;
      const sy = cy + dy * factor;
      const dst = rgbaIndex(x, y, w);

      const sampled = sampleBilinear(source, w, h, sx, sy);
      px[dst] = blendChannel(source[dst], sampled.r, coverage);
      px[dst + 1] = blendChannel(source[dst + 1], sampled.g, coverage);
      px[dst + 2] = blendChannel(source[dst + 2], sampled.b, coverage);
      px[dst + 3] = blendChannel(source[dst + 3], sampled.a, coverage);
    }
  }
}
