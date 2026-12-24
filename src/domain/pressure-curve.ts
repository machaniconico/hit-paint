import type { PressureCurve } from '../types';

/**
 * input(筆圧 0..1, 範囲外はクランプ)を、points を 0..1 等間隔の制御点とみなして
 * 線形補間した値(0..1)を返す。
 * - points 空なら input をそのまま返す。
 * - points 1個ならその値。
 */
export function samplePressureCurve(curve: PressureCurve, input: number): number {
  const pts = curve.points;
  if (pts.length === 0) return input;
  if (pts.length === 1) return pts[0];

  // 入力を 0..1 にクランプ。
  const t = input < 0 ? 0 : input > 1 ? 1 : input;

  // points[0] が t=0, points[last] が t=1 に対応する等間隔配置。
  const last = pts.length - 1;
  const scaled = t * last;
  const i0 = Math.floor(scaled);
  if (i0 >= last) return pts[last];
  const i1 = i0 + 1;
  const frac = scaled - i0;
  return pts[i0] + (pts[i1] - pts[i0]) * frac;
}
