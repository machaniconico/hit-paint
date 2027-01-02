import type { RGBA } from './rgba';
export type CmykPrintProfileId =
  | 'JapanColor2001Coated'
  | 'JapanColor2002Newspaper'
  | 'SWOPv2'
  | 'FOGRA39';
export type IccRenderingIntent = 'perceptual' | 'relative-colorimetric' | 'saturation' | 'absolute-colorimetric';
export interface SoftProofSettings {
  readonly profileId: CmykPrintProfileId
  readonly intent: IccRenderingIntent
  readonly simulatePaperWhite: boolean
  readonly simulateBlackPoint: boolean
  readonly gamutThreshold: number
  readonly warningColor: Readonly<RGBA>
}

export interface SoftProofFlags {
  readonly enabled: boolean
  readonly gamutWarning: boolean
  readonly tacWarning: boolean
}

export interface SoftProofSummary {
  readonly outOfGamutPixels: number
  readonly tacExceedingPixels: number
  readonly totalOpaquePixels: number
  readonly maxObservedTac: number
  readonly outOfGamutRatio: number
}

export type SoftProofTarget = 'builtin' | 'icc-rgb' | 'icc-cmyk' | 'builtin-fallback'
