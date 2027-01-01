import type { BrushSettings, MultiTipSettings, TipAlpha } from '../types';
import { clamp01 } from '../core/pixel-utils';
import { applyDualBrush } from './dual-brush';
import { hash01 } from './stroke-random';
import { normalizeDual } from './normalize-brush-textures';

export type Multi = Required<MultiTipSettings>;
export function selectTipIndex({ tips, mode, seed }: Multi, step: number, pressure: number): number {
  const n = tips.length;
  if (n === 1) return 0;
  if (mode === 'cycle') return step % n;
  if (mode === 'random') return Math.floor(hash01((seed ^ 0x9e3779b9) >>> 0, step) * n);
  return Math.min(n - 1, Math.floor((Number.isFinite(pressure) ? clamp01(pressure) : 0) * n));
}

export function prepareTips(list: Multi, raw: BrushSettings['dualBrush']): Multi {
  const dual = normalizeDual(raw);
  if (!dual) return list;
  const cache = new Map<TipAlpha, TipAlpha>();
  const tips = list.tips.map((tip) => {
    const prior = cache.get(tip);
    if (prior) return prior;
    const { width, height, data } = tip;
    const result = {
      width,
      height,
      data: applyDualBrush(
        data,
        width,
        height,
        dual.secondary,
        dual.secondaryWidth,
        dual.secondaryHeight,
        dual.mode,
        dual.strength,
      ),
    };
    cache.set(tip, result);
    return result;
  });
  return { ...list, tips };
}
