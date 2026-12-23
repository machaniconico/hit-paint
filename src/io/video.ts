/**
 * Phase 4 (A5, A6): Animation Video & PNG-Sequence Export Pipeline.
 * Capability-driven router:
 *   1. WebCodecs offline CFR (encodeQueueSize <= 4 backpressure, rational FPS PTS, audio track)
 *   2. MediaRecorder fallback (explicitly flagged isStrictCfr: false)
 *   3. PNG Sequence + ZIP64 fallback (strict CFR lossless frame preservation)
 * Guarantees finalizedFiles === 0 on abort/failure.
 */
import { frameToSeconds, type RationalRate } from '../domain/anim/cel-bank';
import { encodePcm16Wav } from './audio-wav';
import { writeZip64, type ZipEntryInput } from './hitbook';

export type VideoExportPath = 'webcodecs-cfr' | 'mediarecorder-vfr' | 'png-sequence-zip';

export interface VideoCapabilities {
  readonly webCodecsVideo: boolean;
  readonly webCodecsAudio: boolean;
  readonly mediaRecorder: boolean;
}

export interface VideoExportRequest {
  readonly width: number;
  readonly height: number;
  readonly rate: RationalRate;
  readonly totalFrames: number;
  readonly requireStrictCfr: boolean;
  readonly includeAudio?: boolean;
  readonly signal?: AbortSignal;
  readonly renderFrame: (frameIndex: number) => Uint8ClampedArray;
  readonly encodeFramePng?: (rgba: Uint8ClampedArray, w: number, h: number) => Uint8Array;
  readonly recordMedia?: (request: VideoExportRequest, audio: Float32Array | undefined, sampleRate: number) =>
    Promise<{ bytes: Uint8Array; mimeType: string } | undefined>;
}

export interface EncodedFrameRecord {
  readonly frameIndex: number;
  readonly ptsUs: number;
  readonly durationUs: number;
}

export interface VideoExportResult {
  readonly path: VideoExportPath;
  readonly isStrictCfr: boolean;
  readonly hasAudioTrack: boolean;
  readonly frameCount: number;
  readonly durationSec: number;
  readonly maxObservedQueueSize: number;
  readonly finalizedFiles: number;
  readonly frames?: readonly EncodedFrameRecord[];
  readonly archiveBytes?: Uint8Array;
  readonly mimeType?: string;
  readonly warning?: string;
}

export interface WebCodecsEncoderAdapter {
  readonly encodeQueueSize: number;
  encodeVideoFrame(rgba: Uint8ClampedArray, ptsUs: number, durationUs: number): Promise<void>;
  encodeAudioPcm?(pcm: Float32Array, sampleRate: number): Promise<void>;
  flush(): Promise<Uint8Array>;
}

/**
 * Capability decision table (A6):
 * - If strict CFR is required and WebCodecs video is unavailable, NEVER silently fall back to
 *   VFR MediaRecorder — select PNG Sequence + ZIP64 to preserve every frame cleanly!
 */
export function selectVideoExportPath(
  caps: VideoCapabilities,
  requireStrictCfr: boolean,
): VideoExportPath {
  if (caps.webCodecsVideo) return 'webcodecs-cfr';
  if (!requireStrictCfr && caps.mediaRecorder) return 'mediarecorder-vfr';
  return 'png-sequence-zip';
}

export const MAX_ENCODE_QUEUE_SIZE = 4;

/**
 * Execute video or PNG-sequence export with strict queue backpressure (<= 4) and atomic abort.
 */
export async function exportAnimationVideo(
  req: VideoExportRequest,
  caps: VideoCapabilities,
  adapter?: WebCodecsEncoderAdapter,
  audioPcm?: Float32Array,
  audioSampleRate = 48_000,
): Promise<VideoExportResult> {
  const path = selectVideoExportPath(caps, req.requireStrictCfr);
  const durationSec = frameToSeconds(req.totalFrames, req.rate);
  const frameDurUs = Math.round((1_000_000 * req.rate.den) / req.rate.num);

  if (path === 'webcodecs-cfr' && adapter) {
    const records: EncodedFrameRecord[] = [];
    let maxQueue = 0;

    for (let f = 0; f < req.totalFrames; f += 1) {
      if (req.signal?.aborted) {
        throw Object.assign(new Error('VIDEO_EXPORT_CANCELLED'), { finalizedFiles: 0 });
      }
      // Enforce backpressure: encodeQueueSize <= 4
      if (adapter.encodeQueueSize > MAX_ENCODE_QUEUE_SIZE) {
        throw Object.assign(new Error('VIDEO_ENCODE_QUEUE_OVERFLOW'), { finalizedFiles: 0 });
      }
      maxQueue = Math.max(maxQueue, adapter.encodeQueueSize);
      const ptsUs = Math.round(frameToSeconds(f, req.rate) * 1_000_000);
      const rgba = req.renderFrame(f);
      await adapter.encodeVideoFrame(rgba, ptsUs, frameDurUs);
      maxQueue = Math.max(maxQueue, adapter.encodeQueueSize);
      records.push({ frameIndex: f, ptsUs, durationUs: frameDurUs });
    }

    const wantAudio = Boolean(req.includeAudio && audioPcm && caps.webCodecsAudio && adapter.encodeAudioPcm);
    if (wantAudio && audioPcm && adapter.encodeAudioPcm) {
      await adapter.encodeAudioPcm(audioPcm, audioSampleRate);
    }

    if (req.signal?.aborted) {
      throw Object.assign(new Error('VIDEO_EXPORT_CANCELLED'), { finalizedFiles: 0 });
    }

    const bytes = await adapter.flush();
    return {
      path: 'webcodecs-cfr',
      isStrictCfr: true,
      hasAudioTrack: wantAudio,
      frameCount: records.length,
      durationSec,
      maxObservedQueueSize: maxQueue,
      finalizedFiles: 1,
      frames: records,
      archiveBytes: bytes,
      ...(req.includeAudio && !wantAudio ? { warning: 'Audio encoder unavailable; exported video-only CFR' } : {}),
    };
  }

  if (!req.requireStrictCfr && caps.mediaRecorder && req.recordMedia) {
    if (req.signal?.aborted) {
      throw Object.assign(new Error('VIDEO_EXPORT_CANCELLED'), { finalizedFiles: 0 });
    }
    const recording = await req.recordMedia(req, req.includeAudio ? audioPcm : undefined, audioSampleRate);
    if (recording) return {
      path: 'mediarecorder-vfr',
      isStrictCfr: false,
      hasAudioTrack: Boolean(req.includeAudio && audioPcm),
      frameCount: req.totalFrames,
      durationSec,
      maxObservedQueueSize: 0,
      finalizedFiles: 1,
      archiveBytes: recording.bytes,
      mimeType: recording.mimeType,
      warning: 'MediaRecorder produces variable frame rate (non-CFR)',
    };
  }

  // Fallback: lossless PNG sequence packed into ZIP64 (guarantees all frames, 0 dropped)
  const entries: ZipEntryInput[] = [];
  const pad = String(req.totalFrames).length;
  for (let f = 0; f < req.totalFrames; f += 1) {
    if (req.signal?.aborted) {
      throw Object.assign(new Error('VIDEO_EXPORT_CANCELLED'), { finalizedFiles: 0 });
    }
    const rgba = req.renderFrame(f);
    const frameBytes = req.encodeFramePng
      ? req.encodeFramePng(rgba, req.width, req.height)
      : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    entries.push({
      name: `frame_${String(f + 1).padStart(Math.max(4, pad), '0')}.png`,
      data: frameBytes,
    });
  }

  if (req.includeAudio && audioPcm) {
    entries.push({ name: 'audio.wav', data: encodePcm16Wav(audioPcm, audioSampleRate) });
  }
  const zipBytes = writeZip64(entries);
  return {
    path: 'png-sequence-zip',
    isStrictCfr: true,
    hasAudioTrack: false,
    frameCount: req.totalFrames,
    durationSec,
    maxObservedQueueSize: 0,
    finalizedFiles: 1,
    archiveBytes: zipBytes,
  };
}

/**
 * Gap 4: Export an audio-synchronized movie bundle (ZIP64) containing:
 * - Lossless numbered frames
 * - `audio.wav` (16-bit PCM RIFF/WAVE matched to rational FPS duration)
 * - `manifest.json` (rational FPS, resolution, duration, sampleRate)
 * - `encode_mp4.sh` (strict CFR H.264 + AAC FFmpeg muxing script)
 */
export function exportSyncedMovieBundle(
  req: VideoExportRequest,
  audioPcm: Float32Array,
  sampleRate = 48_000,
): { archiveBytes: Uint8Array; frameCount: number; durationSec: number; wavBytes: number } {
  const entries: ZipEntryInput[] = [];
  const pad = Math.max(4, String(req.totalFrames).length);
  const durationSec = frameToSeconds(req.totalFrames, req.rate);

  for (let f = 0; f < req.totalFrames; f += 1) {
    const rgba = req.renderFrame(f);
    const data = req.encodeFramePng
      ? req.encodeFramePng(rgba, req.width, req.height)
      : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    entries.push({
      name: `frame_${String(f + 1).padStart(pad, '0')}.${req.encodeFramePng ? 'png' : 'rgba'}`,
      data,
    });
  }

  const wav = encodePcm16Wav(audioPcm, sampleRate, 1);
  entries.push({ name: 'audio.wav', data: wav });

  const fpsExpr = `${req.rate.num}/${req.rate.den}`;
  const manifestJson = JSON.stringify(
    {
      width: req.width,
      height: req.height,
      fps: req.rate,
      fpsExpr,
      frameCount: req.totalFrames,
      durationSec,
      audioSampleRate: sampleRate,
      audioFile: 'audio.wav',
    },
    null,
    2,
  );
  const enc = new TextEncoder();
  entries.push({ name: 'manifest.json', data: enc.encode(manifestJson) });

  const script = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `ffmpeg -y -framerate ${fpsExpr} -i frame_%0${pad}d.png -i audio.wav -c:v libx264 -pix_fmt yuv420p -r ${fpsExpr} -c:a aac -shortest output.mp4`,
    '',
  ].join('\n');
  entries.push({ name: 'encode_mp4.sh', data: enc.encode(script) });

  return {
    archiveBytes: writeZip64(entries),
    frameCount: req.totalFrames,
    durationSec,
    wavBytes: wav.byteLength,
  };
}
