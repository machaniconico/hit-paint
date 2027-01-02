// @vitest-environment node
import { expect, it } from 'vitest';
import type { AudioClipSpec } from '../src/domain/anim/audio-sync';
import { extractWaveformPeaks as peaks, waveformSteps } from '../src/domain/anim/audio-waveform';
import {
  buildLipSheetRows, estimateLipTrack, extractLipFrameFeatures as features, formatLipSheetCsv,
  formatLipSheetText, normalizeLipSyncSettings as settings, resolveLipFrame,
} from '../src/domain/anim/lip-sync';

const timeline = { totalFrames: 4, rate: { num: 4, den: 1 } };
const ntsc = { num: 24000, den: 1001 };
const clip: AudioClipSpec = { id: 'a', pcm: Float32Array.of(1, -1, .5, -.5), sampleRate: 4, offsetSec: 0 };
const flat = (v: number) => ({ min: v, max: v, rms: Math.abs(v) });

it('M42-01 extracts signed peaks and RMS on the trimmed rational timeline', () => {
  const trimmed = { ...clip, trimStartSec: .25, trimEndSec: .75, offsetSec: .25 };
  expect(peaks(trimmed, timeline, 4)).toEqual([0, -1, .5, 0].map(flat));
  expect(peaks({ ...trimmed, offsetSec: -.25 }, timeline, 4)).toEqual([.5, 0, 0, 0].map(flat));
  expect(peaks({ ...clip, trimStartSec: .125, trimEndSec: .25 }, timeline, 4)[0])
    .toEqual({ min: 0, max: 1, rms: Math.sqrt(.5) });
  const pcm = new Float32Array(20020);
  pcm[2002] = 1;
  const args = [{ ...clip, pcm, sampleRate: 48000 }, { totalFrames: 10, rate: ntsc }, 10] as const;
  const sync = peaks(...args);
  expect(sync.map(p => p.max)).toEqual([0,1,0,0,0,0,0,0,0,0]);
  expect(sync[1].rms).toBeCloseTo(Math.sqrt(1 / 2002), 12);
  const steps = waveformSteps(...args);
  expect(steps.next().done).toBe(false);
  expect(steps.next().done).toBe(false);
  expect(steps.next()).toEqual({ done: true, value: sync });
});

it('M42-02 handles empty invalid and non-finite waveform inputs', () => {
  for (const n of [0, -1, .5, NaN, Infinity, 2 ** 53]) {
    expect(peaks(clip, timeline, n)).toEqual([]);
    expect(features(clip, { ...timeline, totalFrames: n })).toEqual([]);
    expect(peaks(clip, { ...timeline, rate: { num: n, den: 1 } }, 1)).toEqual([]);
    expect(peaks({ ...clip, sampleRate: n }, timeline, 1)).toEqual([flat(0)]);
  }
  expect(peaks(clip, timeline, 2 ** 32)).toEqual([]);
  expect(features(clip, { ...timeline, rate: { num: 1, den: 0 } })).toEqual([]);
  expect(peaks(undefined, timeline, 2)).toEqual([flat(0), flat(0)]);
  for (const patch of [{ pcm: new Float32Array() }, { trimStartSec: 1 }, { trimEndSec: -1 },
    { trimStartSec: .75, trimEndSec: .5 }, { offsetSec: 1 }, { offsetSec: -1 }, { offsetSec: NaN }, { gain: 0 }]) {
    expect(peaks({ ...clip, ...patch }, timeline, 2)).toEqual([flat(0), flat(0)]);
  }
  const pcm = Float32Array.of(NaN, Infinity, -Infinity, -.75);
  expect(peaks({ ...clip, pcm, gain: 2 }, timeline, 4)).toEqual([0,0,0,-1].map(flat));
  expect(pcm).toEqual(Float32Array.of(NaN, Infinity, -Infinity, -.75));
  expect(peaks({ ...clip, gain: Infinity, trimStartSec: NaN, trimEndSec: Infinity }, timeline, 8))
    .toEqual([1,1,-1,-1,.5,.5,-.5,-.5].map(flat));
});

const signal = (...values: number[]) => values.map(rms => ({ rms, zcr: 0, hasAudio: rms >= 0 }));
it('M42-03 estimates mouth openings with ZCR hysteresis and hold', () => {
  const quick = settings({ minHoldFrames: 1 });
  expect(settings({ silenceGate: -2, sensitivity: .326, minHoldFrames: 99 }))
    .toEqual({ silenceGate: .001, sensitivity: .35, minHoldFrames: 12 });
  expect(settings({ silenceGate: NaN, sensitivity: Infinity, minHoldFrames: -Infinity })).toEqual(settings());
  for (const sampleRate of [44100, 48000]) for (const rate of [ntsc, { num: 24, den: 1 }, { num: 12, den: 1 }]) {
    for (const [a, b, shape] of [[0,0,'closed'], [.25,.25,'large'], [.25,-.25,'small']] as const) {
      const pcm = Float32Array.from({ length: sampleRate }, (_, i) => i % 2 ? b : a);
      const list = features({ ...clip, sampleRate, pcm }, { totalFrames: 2, rate });
      expect(estimateLipTrack(list, settings())).toEqual([shape, shape]);
    }
  }
  expect(features(clip, timeline).map(f => f.zcr)).toEqual([0,0,0,0]);
  expect(features({ ...clip, pcm: Float32Array.of(1, -1, 0, 1) }, { ...timeline, totalFrames: 1, rate: { num: 1, den: 1 } })[0].zcr).toBe(1/3);
  expect(estimateLipTrack(signal(.019,.02,.015,.014), quick)).toEqual(['closed','small','small','closed']);
  expect(estimateLipTrack(signal(.24,.23,.21,.08,.079), quick)).toEqual(['large','large','medium','medium','small']);
  expect(estimateLipTrack(signal(.3,.01,.01,.3), settings())).toEqual(['large','large','closed','closed']);
  expect(estimateLipTrack(signal(.3,-1,.3), settings())).toEqual(['large','closed','large']);
});

it('M42-04 resolves manual pins and restores the latest auto shape', () => {
  const pins = new Map([[0, 'large'], [1, 'small']] as const);
  const auto = estimateLipTrack(signal(.3), settings());
  expect(resolveLipFrame(auto, pins, 0)).toEqual({ shape: 'large', source: 'manual' });
  const next = estimateLipTrack(signal(.3), settings({ sensitivity: .25 }));
  expect(resolveLipFrame(next, pins, 0)?.shape).toBe('large');
  for (const i of [-1, .5, 1, NaN]) expect(resolveLipFrame(next, pins, i)).toBeUndefined();
  expect(resolveLipFrame(next, new Map(), 0)).toEqual({ shape: 'small', source: 'auto' });
  expect(auto).toEqual(['large']);
  expect(pins.size).toBe(2);
});

it('M42-07 exports full one-based lip sheets with manual and auto sources', () => {
  const rows = buildLipSheetRows(['closed','large','medium'], new Map([[1,'small'],[3,'closed']]), ntsc);
  expect(rows[1]).toEqual({ frame: 2, startSec: 1001/24000, endSec: 2002/24000, shape: 'small', source: 'manual' });
  const header = 'Frame,StartSec,EndSec,RateNum,RateDen,Mouth,Source';
  expect(formatLipSheetCsv(rows, ntsc)).toBe([header, '1,0.000000,0.041708,24000,1001,閉,auto',
    '2,0.041708,0.083417,24000,1001,小,manual', '3,0.083417,0.125125,24000,1001,中,auto'].join('\r\n'));
  expect(formatLipSheetCsv([], ntsc)).toBe(header);
  expect(formatLipSheetText([])).toBe('コマ\t口形状\t出所');
  expect(formatLipSheetText(rows)).toBe('コマ\t口形状\t出所\n1\t閉\t自動\n2\t小\t手動\n3\t中\t自動');
});
