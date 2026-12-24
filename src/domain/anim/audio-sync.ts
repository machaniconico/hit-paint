/**
 * Phase 4 (A4): 48 kHz Web Audio Master Clock Synchronization Engine.
 * Supports negative clip offsets, trim windows, stall recovery (master audio clock dictates frame),
 * generation-tracked playback nodes (0 stale audio nodes across 100 rapid seeks), and <= 1 sample PCM alignment.
 */
import { secondsToFrame, type RationalRate } from './cel-bank';

export const AUDIO_SAMPLE_RATE = 48_000;

export interface AudioClipSpec {
  readonly id: string;
  readonly sampleRate: number;
  readonly pcm: Float32Array;
  /** Timeline start time in seconds (may be negative for pre-roll). */
  readonly offsetSec: number;
  readonly trimStartSec?: number;
  readonly trimEndSec?: number;
  readonly gain?: number;
}

export interface PlaybackNodeHandle {
  readonly generation: number;
  readonly clipId: string;
  stopped: boolean;
  stop(): void;
}

export interface AudioClockHost {
  nowSec(): number;
  spawnNode(clip: AudioClipSpec, startTimelineSec: number, generation: number): PlaybackNodeHandle;
}

/**
 * Sample a clip's mono PCM at exact timeline time `timelineSec` (<= 1 sample precision).
 * Returns 0 outside the trimmed active region.
 */
export function sampleClipAtTime(clip: AudioClipSpec, timelineSec: number): number {
  const trimStart = clip.trimStartSec ?? 0;
  const clipDur = clip.pcm.length / clip.sampleRate;
  const trimEnd = clip.trimEndSec ?? clipDur;
  const localSec = timelineSec - clip.offsetSec + trimStart;
  if (localSec < trimStart || localSec >= trimEnd) return 0;
  const sampleIdx = Math.round(localSec * clip.sampleRate);
  if (sampleIdx < 0 || sampleIdx >= clip.pcm.length) return 0;
  return clip.pcm[sampleIdx] * (clip.gain ?? 1);
}

/**
 * Mix all clips onto a 48 kHz mono timeline buffer for exact offline export / peak verification.
 */
export function renderMixedAudioTimeline(
  clips: readonly AudioClipSpec[],
  durationSec: number,
  sampleRate = AUDIO_SAMPLE_RATE,
): Float32Array {
  const totalSamples = Math.max(0, Math.round(durationSec * sampleRate));
  const out = new Float32Array(totalSamples);

  for (const clip of clips) {
    const trimStart = clip.trimStartSec ?? 0;
    const clipDur = clip.pcm.length / clip.sampleRate;
    const trimEnd = Math.min(clipDur, clip.trimEndSec ?? clipDur);
    if (trimEnd <= trimStart) continue;

    const gain = clip.gain ?? 1;
    const playDur = trimEnd - trimStart;
    const startSample = Math.max(0, Math.round(clip.offsetSec * sampleRate));
    const endSample = Math.min(totalSamples, Math.round((clip.offsetSec + playDur) * sampleRate));

    for (let i = startSample; i < endSample; i += 1) {
      const t = i / sampleRate;
      const localSec = (t - clip.offsetSec) + trimStart;
      const srcIdx = Math.round(localSec * clip.sampleRate);
      if (srcIdx >= 0 && srcIdx < clip.pcm.length) {
        out[i] += clip.pcm[srcIdx] * gain;
      }
    }
  }

  return out;
}

/**
 * Master-clock playback controller guaranteeing:
 * - Current cel frame always follows the 48 kHz audio master clock even after a 200ms UI stall.
 * - Every seek/stop increments `generation` and immediately stops all prior generation nodes (0 stale nodes).
 */
export class AudioSyncController {
  private generation = 0;
  private activeNodes: PlaybackNodeHandle[] = [];
  private anchorHostSec = 0;
  private anchorTimelineSec = 0;
  private playing = false;

  constructor(
    private readonly host: AudioClockHost,
    private readonly rate: RationalRate,
    private readonly clips: readonly AudioClipSpec[],
  ) {}

  get currentGeneration(): number {
    return this.generation;
  }

  get activeStaleNodeCount(): number {
    return this.activeNodes.filter((n) => !n.stopped && n.generation !== this.generation).length;
  }

  get activeNodeCount(): number {
    return this.activeNodes.filter((n) => !n.stopped).length;
  }

  play(fromTimelineSec = this.anchorTimelineSec): void {
    this.stopAllNodes();
    this.generation += 1;
    this.anchorTimelineSec = fromTimelineSec;
    this.anchorHostSec = this.host.nowSec();
    this.playing = true;
    for (const clip of this.clips) {
      const node = this.host.spawnNode(clip, fromTimelineSec, this.generation);
      this.activeNodes.push(node);
    }
  }

  seek(timelineSec: number): number {
    if (this.playing) {
      this.play(timelineSec);
    } else {
      this.stopAllNodes();
      this.generation += 1;
      this.anchorTimelineSec = timelineSec;
      this.anchorHostSec = this.host.nowSec();
    }
    return this.getCurrentFrame();
  }

  pause(): void {
    this.anchorTimelineSec = this.getTimelineSeconds();
    this.playing = false;
    this.stopAllNodes();
    this.generation += 1;
  }

  getTimelineSeconds(): number {
    if (!this.playing) return this.anchorTimelineSec;
    return this.anchorTimelineSec + Math.max(0, this.host.nowSec() - this.anchorHostSec);
  }

  getCurrentFrame(): number {
    return secondsToFrame(this.getTimelineSeconds(), this.rate);
  }

  private stopAllNodes(): void {
    for (const node of this.activeNodes) {
      if (!node.stopped) node.stop();
    }
    this.activeNodes = [];
  }
}
