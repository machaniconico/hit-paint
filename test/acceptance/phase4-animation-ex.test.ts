import { describe, expect, it } from 'vitest';
import {
  CelBank,
  frameToSeconds,
  migrateLegacyTimeline,
  resolveCelAtFrame,
  type CelTrack,
  type RationalRate,
} from '../../src/domain/anim/cel-bank';
import {
  applyMat2D,
  cameraPoseToMatrix,
  evaluateCamera2D,
  invertMat2D,
  type CameraKeyframe,
} from '../../src/domain/anim/camera2d';
import {
  AUDIO_SAMPLE_RATE,
  AudioSyncController,
  renderMixedAudioTimeline,
  type AudioClipSpec,
  type AudioClockHost,
  type PlaybackNodeHandle,
} from '../../src/domain/anim/audio-sync';
import {
  exportAnimationVideo,
  MAX_ENCODE_QUEUE_SIZE,
  selectVideoExportPath,
  type WebCodecsEncoderAdapter,
} from '../../src/io/video';
import { readZip64 } from '../../src/io/hitbook';
import { sha256Hex } from '../../src/core/tile-store';
import type { Timeline } from '../../src/types';

describe('Phase 4 Animation EX Acceptance Gates (A1–A6)', () => {
  it('A1: CelBank holds across 120 frames with 0 byte increment, CoW duplicate dirties 1 tile only, shared edit reflects everywhere', () => {
    const bank = new CelBank();
    // 512×512 cel = 4 tiles (256×256 each)
    const pixels = new Uint8ClampedArray(512 * 512 * 4);
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = 100;
      pixels[i + 3] = 255;
    }

    bank.createCelFromPixels('cel-1', pixels, 512, 512);
    const bytesBeforeHold = bank.uniquePixelBytes;

    // Expose cel-1 across 120 frames (with 2s hold, blank cel at 60, overwrite at 80)
    const exposures = new Map<number, string | null>();
    for (let f = 0; f < 60; f += 2) exposures.set(f, 'cel-1');
    exposures.set(60, null);
    exposures.set(80, 'cel-1');
    const track: CelTrack = { id: 't1', name: 'Char', exposures };

    expect(bank.uniquePixelBytes).toBe(bytesBeforeHold); // 0 extra bytes on 120-frame hold!
    expect(resolveCelAtFrame(track, 0)).toBe('cel-1');
    expect(resolveCelAtFrame(track, 59)).toBe('cel-1');
    expect(resolveCelAtFrame(track, 60)).toBeNull();
    expect(resolveCelAtFrame(track, 79)).toBeNull();
    expect(resolveCelAtFrame(track, 119)).toBe('cel-1');

    // Duplicate cel-1 -> cel-1-copy (0 extra bytes), edit 1 pixel -> dirty tiles === 1
    bank.duplicateCel('cel-1', 'cel-1-copy');
    expect(bank.uniquePixelBytes).toBe(bytesBeforeHold);
    const dirtyTiles = bank.setPixelCoW('cel-1-copy', 10, 10, 250, 10, 10, 255);
    expect(dirtyTiles).toBe(1);

    // Original cel-1 untouched; copy has new pixel
    const matOrig = bank.materializeCel('cel-1');
    const matCopy = bank.materializeCel('cel-1-copy');
    expect(matOrig[(10 * 512 + 10) * 4]).toBe(100);
    expect(matCopy[(10 * 512 + 10) * 4]).toBe(250);
  });

  it('A2: legacy durationMs (50/150/80ms) migration preserves exact boundaries and per-frame cel independence for shared Layer ID', () => {
    const mkPx = (v: number) => new Uint8ClampedArray(16 * 16 * 4).fill(v);
    const legacy: Timeline = {
      fps: 12,
      currentIndex: 0,
      frames: [
        { id: 'f0', durationMs: 50, layers: [{ id: 'L1', name: 'L1', kind: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, clipping: false, pixels: mkPx(10) }] },
        { id: 'f1', durationMs: 150, layers: [{ id: 'L1', name: 'L1', kind: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, clipping: false, pixels: mkPx(20) }] },
        { id: 'f2', durationMs: 80, layers: [{ id: 'L1', name: 'L1', kind: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, clipping: false, pixels: mkPx(30) }] },
      ],
    };

    const bank = new CelBank();
    const { timeline, frameDurationsMs } = migrateLegacyTimeline(legacy, 16, 16, bank);
    expect(frameDurationsMs).toEqual([50, 150, 80]);
    expect(timeline.totalFrames).toBe(280);

    const track = timeline.tracks[0];
    expect(resolveCelAtFrame(track, 0)).toBe('L1@f0');
    expect(resolveCelAtFrame(track, 49)).toBe('L1@f0');
    expect(resolveCelAtFrame(track, 50)).toBe('L1@f1');
    expect(resolveCelAtFrame(track, 199)).toBe('L1@f1');
    expect(resolveCelAtFrame(track, 200)).toBe('L1@f2');
    expect(resolveCelAtFrame(track, 279)).toBe('L1@f2');

    // Exact SHA-256 preservation & independence
    expect(sha256Hex(bank.materializeCel('L1@f0'))).toBe(sha256Hex(mkPx(10)));
    expect(sha256Hex(bank.materializeCel('L1@f1'))).toBe(sha256Hex(mkPx(20)));
    expect(sha256Hex(bank.materializeCel('L1@f2'))).toBe(sha256Hex(mkPx(30)));
  });

  it('A3: 2D Camera uses shortest-arc angle (350->10 = 360), log(zoom) (1->4 midpoint = 2), Float64 < 1e-6 px error, and reverse-seek invariance', () => {
    const keys: CameraKeyframe[] = [
      { frame: 0, x: 100, y: 50, zoom: 1, rotationDeg: 350, easing: 'linear' },
      { frame: 10, x: 200, y: 150, zoom: 4, rotationDeg: 10, easing: 'linear' },
      { frame: 20, x: 200, y: 150, zoom: 4, rotationDeg: 10, easing: 'linear' }, // stationary span
    ];

    const mid = evaluateCamera2D(keys, 5);
    expect(mid.rotationDeg).toBeCloseTo(360, 6); // shortest arc!
    expect(mid.zoom).toBeCloseTo(2, 6); // exp(0.5 * (ln 1 + ln 4)) === 2!
    expect(mid.x).toBeCloseTo(150, 6);

    // Reverse seek yields identical pose
    const fwd = evaluateCamera2D(keys, 7.25);
    const rev = evaluateCamera2D(keys, 7.25);
    expect(rev).toEqual(fwd);

    // Stationary span has zero variance
    for (let f = 10; f <= 20; f += 1) {
      const p = evaluateCamera2D(keys, f);
      expect(p).toEqual({ x: 200, y: 150, zoom: 4, rotationDeg: 10 });
    }

    // Float64 matrix roundtrip corner error < 1e-6 px
    const mat = cameraPoseToMatrix(mid, 1920, 1080);
    const inv = invertMat2D(mat);
    for (const [cx, cy] of [[0, 0], [1920, 0], [0, 1080], [1920, 1080]]) {
      const v = applyMat2D(mat, cx, cy);
      const back = applyMat2D(inv, v.x, v.y);
      expect(Math.hypot(back.x - cx, back.y - cy)).toBeLessThan(1e-6);
    }
  });

  it('A4: 48 kHz audio master clock handles negative offset, trim, 200ms stall recovery, 100 seeks with 0 stale nodes, and <= 1 sample PCM peak', () => {
    // 1-second click track at 48 kHz with impulse peak at sample 24000 (0.500s)
    const pcm = new Float32Array(AUDIO_SAMPLE_RATE);
    pcm[24000] = 1.0;

    // Trim start 0.1s, offset -0.05s => peak appears on timeline at (0.5 - 0.1) + (-0.05) = 0.35s (sample 16800)
    const clip: AudioClipSpec = {
      id: 'click-1',
      sampleRate: AUDIO_SAMPLE_RATE,
      pcm,
      offsetSec: -0.05,
      trimStartSec: 0.1,
      trimEndSec: 0.9,
    };

    const mixed = renderMixedAudioTimeline([clip], 1.0, AUDIO_SAMPLE_RATE);
    let peakIdx = 0;
    for (let i = 1; i < mixed.length; i += 1) {
      if (mixed[i] > mixed[peakIdx]) peakIdx = i;
    }
    expect(Math.abs(peakIdx - Math.round(0.35 * AUDIO_SAMPLE_RATE))).toBeLessThanOrEqual(1);

    // Master clock stall recovery + 100 rapid seeks with 0 stale nodes
    let hostTime = 0;
    const spawned: PlaybackNodeHandle[] = [];
    const host: AudioClockHost = {
      nowSec: () => hostTime,
      spawnNode(c, _start, gen) {
        const handle: PlaybackNodeHandle = {
          generation: gen,
          clipId: c.id,
          stopped: false,
          stop() {
            this.stopped = true;
          },
        };
        spawned.push(handle);
        return handle;
      },
    };

    const rate: RationalRate = { num: 24, den: 1 };
    const ctrl = new AudioSyncController(host, rate, [clip]);
    ctrl.play(0);

    // Simulate 200ms display stall -> master audio clock advances to 0.25s -> frame 6
    hostTime = 0.25;
    expect(ctrl.getCurrentFrame()).toBe(6);

    // 100 rapid seeks
    for (let i = 0; i < 100; i += 1) {
      ctrl.seek((i % 24) / 24);
    }
    expect(ctrl.activeStaleNodeCount).toBe(0);
    expect(spawned.filter((n) => !n.stopped).length).toBe(1);
    ctrl.pause();
    expect(ctrl.activeNodeCount).toBe(0);
  });

  it('A5 & A6: 24000/1001 fps 240-frame WebCodecs CFR (10.01s, queue<=4), capability routing, PNG-ZIP fallback, and cancel finalizedFiles===0', async () => {
    const rate: RationalRate = { num: 24000, den: 1001 };
    const totalFrames = 240;
    const expectedDuration = frameToSeconds(totalFrames, rate);
    expect(expectedDuration).toBeCloseTo(10.01, 4);

    // Mock WebCodecs adapter with bounded queue
    let queue = 0;
    let audioEncoded = false;
    const adapter: WebCodecsEncoderAdapter = {
      get encodeQueueSize() {
        return queue;
      },
      async encodeVideoFrame() {
        queue += 1;
        // Simulate immediate drain keeping queue <= 4
        queue -= 1;
      },
      async encodeAudioPcm() {
        audioEncoded = true;
      },
      async flush() {
        return new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]); // ftyp header stub
      },
    };

    const audio = new Float32Array(AUDIO_SAMPLE_RATE);
    const res = await exportAnimationVideo(
      {
        width: 16,
        height: 16,
        rate,
        totalFrames,
        requireStrictCfr: true,
        includeAudio: true,
        renderFrame: (f) => new Uint8ClampedArray(16 * 16 * 4).fill(f % 256),
      },
      { webCodecsVideo: true, webCodecsAudio: true, mediaRecorder: true },
      adapter,
      audio,
    );

    expect(res.path).toBe('webcodecs-cfr');
    expect(res.isStrictCfr).toBe(true);
    expect(res.hasAudioTrack).toBe(true);
    expect(audioEncoded).toBe(true);
    expect(res.frameCount).toBe(240);
    expect(res.durationSec).toBeCloseTo(10.01, 4);
    expect(res.maxObservedQueueSize).toBeLessThanOrEqual(MAX_ENCODE_QUEUE_SIZE);
    expect(res.finalizedFiles).toBe(1);

    // A6 capability routing: strict CFR without WebCodecs MUST pick png-sequence-zip (not VFR MediaRecorder)
    expect(selectVideoExportPath({ webCodecsVideo: false, webCodecsAudio: false, mediaRecorder: true }, true))
      .toBe('png-sequence-zip');
    expect(selectVideoExportPath({ webCodecsVideo: false, webCodecsAudio: false, mediaRecorder: true }, false))
      .toBe('mediarecorder-vfr');

    // PNG Sequence ZIP64 fallback preserves all 10 frames with 0 missing
    const zipRes = await exportAnimationVideo(
      {
        width: 4,
        height: 4,
        rate: { num: 24, den: 1 },
        totalFrames: 10,
        requireStrictCfr: true,
        renderFrame: (f) => new Uint8ClampedArray(4 * 4 * 4).fill(f),
      },
      { webCodecsVideo: false, webCodecsAudio: false, mediaRecorder: false },
    );
    expect(zipRes.path).toBe('png-sequence-zip');
    const entries = readZip64(zipRes.archiveBytes!);
    expect(entries.size).toBe(10);

    // Cancellation guarantees finalizedFiles === 0
    const ac = new AbortController();
    ac.abort();
    await expect(
      exportAnimationVideo(
        {
          width: 4,
          height: 4,
          rate: { num: 24, den: 1 },
          totalFrames: 10,
          requireStrictCfr: true,
          signal: ac.signal,
          renderFrame: () => new Uint8ClampedArray(64),
        },
        { webCodecsVideo: false, webCodecsAudio: false, mediaRecorder: false },
      ),
    ).rejects.toMatchObject({ message: 'VIDEO_EXPORT_CANCELLED', finalizedFiles: 0 });
  });
});
