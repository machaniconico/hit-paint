import { clamp01 } from '../core/pixel-utils';
import type { PaperTextureSettings } from '../types';

export type ContributionMapper = (x: number, y: number, alpha: number) => number;
export function preparePaperTexture(
  paper?: Required<PaperTextureSettings> | null,
): ContributionMapper | undefined {
  if (!paper?.strength) return;
  const { scale, strength, width, height, data, mode, invert } = paper;
  const wrap = (p: number, n: number) => ((Math.floor((p + 0.5) / scale) % n) + n) % n;
  return (x, y, alpha) => {
    if (!Number.isFinite(alpha) || alpha <= 0) return 0;
    const value = data[wrap(y, height) * width + wrap(x, width)];
    const g = invert ? 1 - value : value;
    const c = clamp01(alpha);
    const effect = mode === 'multiply' ? c * g : Math.max(0, c + g - 1);
    return c + (effect - c) * strength;
  };
}
