import type { AudioClipSpec } from './audio-sync';
import { frameToSeconds, type RationalRate } from './cel-bank';

export interface AudioTimelineRange {
  readonly totalFrames: number;
  readonly rate: RationalRate;
}
export interface WaveformPeak {
  readonly min: number;
  readonly max: number;
  readonly rms: number;
}

export const WORK_LIMIT = 8192;
export type Analysis<T> = Generator<void, readonly T[], void>;

export function complete<T>(steps: Analysis<T>): readonly T[] {
  for (;;) {
    const result = steps.next();
    if (result.done) return result.value;
  }
}

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const validCount = (n: number) => positive(n) && n <= 0xffffffff;

function prepareAudioWindow(clip?: AudioClipSpec) {
  if (!clip || !positive(clip.sampleRate) || !clip.pcm.length || !Number.isFinite(clip.offsetSec)) return;
  const { pcm, sampleRate, offsetSec } = clip;
  const duration = pcm.length / sampleRate;
  const trim = (n: number | undefined, fallback: number) =>
    n !== undefined && Number.isFinite(n) ? Math.max(0, Math.min(duration, n)) : fallback;
  const start = trim(clip.trimStartSec, 0);
  const end = trim(clip.trimEndSec, duration);
  if (end <= start) return;
  const stop = offsetSec + (end - start);
  const gain = Number.isFinite(clip.gain) ? clip.gain! : 1;
  // Snap the same shared edge on both sides, including cancellation near an offset.
  const position = (time: number) => {
    const local = time <= offsetSec ? start : time >= stop ? end : start + (time - offsetSec);
    const x = Math.max(0, Math.min(pcm.length, local * sampleRate));
    const tolerance = Math.min(1e-7, 8 * Number.EPSILON * Math.max(1, x, Math.abs(offsetSec) * sampleRate));
    return Math.abs(x - Math.round(x)) <= tolerance ? Math.round(x) : x;
  };
  return { pcm, sampleRate, offsetSec, stop, gain, position };
}

// Accumulate in sample units. Only the projected output survives each window.
export function* scanAudio<T>(clip: AudioClipSpec | undefined, { totalFrames, rate }: AudioTimelineRange,
  count: number, project: (min: number, max: number, rms: number, zcr: number, hasAudio: boolean) => T,
): Analysis<T> {
  if (!validCount(totalFrames) || !validCount(count) || !positive(rate.num) || !positive(rate.den)) return [];
  const duration = frameToSeconds(totalFrames, rate);
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const edge = (i: number) => count === totalFrames ? frameToSeconds(i, rate) : duration * i / count;
  const audio = prepareAudioWindow(clip);
  const output: T[] = [];
  let work = 0;
  for (let b = 0; b < count; b++) {
    if (++work === WORK_LIMIT) { work = 0; yield; }
    const left = edge(b), right = edge(b + 1);
    if (!audio || right <= audio.offsetSec || left >= audio.stop) {
      output.push(project(0, 0, 0, 0, false));
      continue;
    }
    const from = audio.position(left), to = audio.position(right);
    if (to <= from) {
      output.push(project(0, 0, 0, 0, false));
      continue;
    }
    const width = (right - left) * audio.sampleRate;
    const tolerance = Math.min(1e-7, 8 * Number.EPSILON * Math.max(1, to, right * audio.sampleRate));
    const padded = width - (to - from) > tolerance;
    let min = padded ? 0 : 1, max = padded ? 0 : -1;
    let energy = 0, previous = 0, flips = 0;
    const first = Math.floor(from);
    for (let i = first; i < to; i++) {
      if (++work === WORK_LIMIT) { work = 0; yield; }
      const raw = audio.pcm[i];
      const value = Number.isFinite(raw) && audio.gain !== 0 ? Math.max(-1, Math.min(1, raw * audio.gain)) : 0;
      min = Math.min(min, value);
      max = Math.max(max, value);
      energy += value * value * (Math.min(i + 1, to) - Math.max(i, from));
      if (previous * value < 0 && Math.abs(previous) >= .0001 && Math.abs(value) >= .0001) flips++;
      previous = value;
    }
    const pairs = Math.ceil(to) - first - 1;
    output.push(project(min, max, Math.sqrt(energy / (padded ? width : to - from)), pairs ? flips / pairs : 0, true));
  }
  return output;
}

export function waveformSteps(clip: AudioClipSpec | undefined, timeline: AudioTimelineRange, binCount: number): Analysis<WaveformPeak> {
  return scanAudio(clip, timeline, binCount, (min, max, rms) => ({ min, max, rms }));
}

export function extractWaveformPeaks(clip: AudioClipSpec | undefined, timeline: AudioTimelineRange, binCount: number) {
  return complete(waveformSteps(clip, timeline, binCount));
}
