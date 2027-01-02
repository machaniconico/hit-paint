import type { SoftProofSettings } from '../types';

const profiles = ['JapanColor2001Coated', 'JapanColor2002Newspaper', 'SWOPv2', 'FOGRA39'] as const;
export const proofIntents = ['perceptual', 'relative-colorimetric', 'saturation', 'absolute-colorimetric'] as const;

export const DEFAULT_SOFT_PROOF_SETTINGS: Readonly<SoftProofSettings> = Object.freeze({
  profileId: profiles[0], intent: proofIntents[1],
  simulatePaperWhite: false, simulateBlackPoint: false, gamutThreshold: 12,
  warningColor: Object.freeze({ r: 255, g: 0, b: 255, a: 192 }),
});

export function ownValue(value: unknown, key: string): unknown {
  try {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.getOwnPropertyDescriptor(value, key)?.value;
    }
  } catch { /* A revoked proxy has no usable fields. */ }
}

export function patchProofSettings(base: SoftProofSettings, value: unknown): SoftProofSettings {
  const read = (key: string) => ownValue(value, key);
  const paper = read('simulatePaperWhite'), black = read('simulateBlackPoint');
  const threshold = read('gamutThreshold');
  const color = read('warningColor');
  const channels = ['r', 'g', 'b', 'a'].map(k => ownValue(color, k));
  const [r, g, b, a] = channels as number[];
  return {
    profileId: profiles.find(id => id === read('profileId')) ?? base.profileId,
    intent: proofIntents.find(id => id === read('intent')) ?? base.intent,
    simulatePaperWhite: typeof paper === 'boolean' ? paper : base.simulatePaperWhite,
    simulateBlackPoint: typeof black === 'boolean' ? black : base.simulateBlackPoint,
    gamutThreshold: typeof threshold === 'number' && threshold >= 0 && threshold <= 442 ? threshold || 0 : base.gamutThreshold,
    warningColor: channels.every(c => typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= 255)
      ? { r: r || 0, g: g || 0, b: b || 0, a: a || 0 } : { ...base.warningColor },
  };
}

export function normalizeSoftProofSettings(value: unknown): SoftProofSettings {
  return patchProofSettings(DEFAULT_SOFT_PROOF_SETTINGS, value);
}

export function proofMetadata(value: unknown) {
  if (value === undefined) return {};
  const softProofSettings = normalizeSoftProofSettings(value);
  return JSON.stringify(softProofSettings) === JSON.stringify(DEFAULT_SOFT_PROOF_SETTINGS) ? {} : { softProofSettings };
}
