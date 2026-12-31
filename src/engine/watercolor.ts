import type { BrushSettings } from '../types';
import { clamp01 } from '../core/pixel-utils';

export function normalizeWatercolor(raw: {
  waterColor?: unknown; waterColorMixMode?: unknown; watercolorEdge?: unknown;
}): Pick<BrushSettings, 'waterColorMixMode' | 'watercolorEdge'> {
  const mode = raw.waterColorMixMode;
  const edge = raw.watercolorEdge;
  const finite = (v: unknown, fallback: number) => typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  const value = edge && typeof edge === 'object' &&
    (Object.getPrototypeOf(edge) === Object.prototype || Object.getPrototypeOf(edge) === null)
    ? edge as Record<string, unknown> : undefined;
  return {
    waterColorMixMode: raw.waterColor === true && (mode === 'linear' || mode === 'subtractive') ? mode : undefined,
    watercolorEdge: value ? {
      rangePx: Math.max(1, Math.min(10, Math.round(finite(value.rangePx, 2)))),
      darkness: clamp01(finite(value.darkness, 0.35)),
      opacityBoost: clamp01(finite(value.opacityBoost, 0.2)),
    } : edge === null ? null : undefined,
  };
}
