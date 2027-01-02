import type { AudioClipSpec } from './audio-sync';
import { complete, scanAudio, WORK_LIMIT, type Analysis, type AudioTimelineRange } from './audio-waveform';
import { frameToSeconds, type RationalRate } from './cel-bank';

export type MouthShape = 'closed' | 'small' | 'medium' | 'large';
export const mouthLabels = { closed: '閉', small: '小', medium: '中', large: '大' } as const;
export interface LipFrameFeature {
  readonly rms: number;
  readonly zcr: number;
  readonly hasAudio: boolean;
}
export interface LipSyncSettings {
  readonly silenceGate: number;
  readonly sensitivity: number;
  readonly minHoldFrames: number;
}
export type LipPins = ReadonlyMap<number, MouthShape>;
export interface LipSheetRow {
  readonly frame: number;
  readonly startSec: number;
  readonly endSec: number;
  readonly shape: MouthShape;
  readonly source: 'auto' | 'manual';
}

export const lipLimits = {
  silenceGate: { min: .001, max: .2, step: .001, digits: 3, initial: .02 },
  sensitivity: { min: .25, max: 4, step: .05, digits: 2, initial: 1 },
  minHoldFrames: { min: 1, max: 12, step: 1, digits: 0, initial: 2 },
} as const;

export function normalizeLipSyncSettings(input?: Partial<LipSyncSettings>): LipSyncSettings {
  function normalize(key: keyof LipSyncSettings) {
    const { min, max, step, digits, initial } = lipLimits[key];
    const n = input?.[key];
    if (n === undefined || !Number.isFinite(n)) return initial;
    const ticks = (Math.max(min, Math.min(max, n)) - min) / step;
    return Number((min + Math.round(ticks + Number.EPSILON * 8 * Math.max(1, ticks)) * step).toFixed(digits));
  }
  return { silenceGate: normalize('silenceGate'), sensitivity: normalize('sensitivity'), minHoldFrames: normalize('minHoldFrames') };
}

export function featureSteps(clip: AudioClipSpec | undefined, timeline: AudioTimelineRange): Analysis<LipFrameFeature> {
  return scanAudio(clip, timeline, timeline.totalFrames, (_, __, rms, zcr, hasAudio) => ({ rms, zcr, hasAudio }));
}

export function extractLipFrameFeatures(clip: AudioClipSpec | undefined, timeline: AudioTimelineRange) {
  return complete(featureSteps(clip, timeline));
}

function opening(score: number, previous: MouthShape): MouthShape {
  if (score >= (previous === 'large' ? .22 : .24)) return 'large';
  if (score >= (previous === 'large' || previous === 'medium' ? .08 : .1)) return 'medium';
  return 'small';
}

export function* estimateSteps(features: readonly LipFrameFeature[], settings: LipSyncSettings): Analysis<MouthShape> {
  const { silenceGate, sensitivity, minHoldFrames } = normalizeLipSyncSettings(settings);
  const shapes: MouthShape[] = [];
  let open = false, lastChange = -minHoldFrames;
  let shape: MouthShape = 'closed';
  for (let i = 0; i < features.length; i++) {
    if (i && i % WORK_LIMIT === 0) yield;
    const { hasAudio, rms, zcr } = features[i];
    if (!hasAudio) {
      open = false;
      shape = 'closed';
      lastChange = -minHoldFrames;
    } else {
      open = rms >= silenceGate * (open ? .75 : 1);
      const score = Math.min(1, Math.max(0, rms * sensitivity * (1 - .65 * Math.min(1, zcr / .2))));
      const next: MouthShape = open ? opening(score, shape) : 'closed';
      if (next !== shape && i - lastChange >= minHoldFrames) {
        shape = next;
        lastChange = i;
      }
    }
    shapes.push(shape);
  }
  return shapes;
}

export function estimateLipTrack(features: readonly LipFrameFeature[], settings: LipSyncSettings) {
  return complete(estimateSteps(features, settings));
}

export function resolveLipFrame(auto: readonly MouthShape[], pins: LipPins, index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= auto.length) return;
  const shape = pins.get(index);
  return shape && Object.prototype.hasOwnProperty.call(mouthLabels, shape)
    ? { shape, source: 'manual' } as const : { shape: auto[index], source: 'auto' } as const;
}

export function buildLipSheetRows(auto: readonly MouthShape[], pins: LipPins, rate: RationalRate): readonly LipSheetRow[] {
  return auto.map((_, i) => ({
    frame: i + 1, startSec: frameToSeconds(i, rate), endSec: frameToSeconds(i + 1, rate),
    ...resolveLipFrame(auto, pins, i)!,
  }));
}

export function formatLipSheetCsv(rows: readonly LipSheetRow[], rate: RationalRate): string {
  return ['Frame,StartSec,EndSec,RateNum,RateDen,Mouth,Source', ...rows.map(row =>
    [row.frame, row.startSec.toFixed(6), row.endSec.toFixed(6), rate.num, rate.den, mouthLabels[row.shape], row.source].join(','))].join('\r\n');
}

export function formatLipSheetText(rows: readonly LipSheetRow[]): string {
  return ['コマ\t口形状\t出所', ...rows.map(row =>
    [row.frame, mouthLabels[row.shape], row.source === 'manual' ? '手動' : '自動'].join('\t'))].join('\n');
}
