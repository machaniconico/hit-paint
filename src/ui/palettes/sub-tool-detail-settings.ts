import type { BrushSettings } from '../../types';

export type DetailCategory = 'watercolor' | 'ribbon' | 'paper' | 'multi-tip' | 'correction' | 'guides';

export function detailResetPatch(category: Exclude<DetailCategory, 'guides'>): Partial<BrushSettings> {
  switch (category) {
    case 'watercolor': return {
      waterColor: undefined, waterColorMixMode: undefined, waterColorAmount: undefined,
      waterColorDensity: undefined, waterColorStretch: undefined, watercolorEdge: undefined,
    };
    case 'ribbon': return { ribbon: undefined };
    case 'paper': return { paperTexture: undefined };
    case 'multi-tip': return { multiTip: undefined };
    case 'correction': return { taper: undefined, stabilizer: undefined, postCorrection: undefined };
  }
}
