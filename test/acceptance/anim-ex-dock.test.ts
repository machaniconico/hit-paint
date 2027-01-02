// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioSampleSource, canEncodeAudio, Output } from 'mediabunny';
import { createDocument, createGroupLayer } from '../../src/core/document';
import { decodePcm16Wav, encodePcm16Wav, synthesizeCueAudioTrack } from '../../src/io/audio-wav';
import { downloadBlob, pickFile } from '../../src/io/files';
import { readZip64 } from '../../src/io/hitbook';
import { decodeTilePng } from '../../src/io/hitbook-codecs';
import { exportAnimationVideo, exportSyncedMovieBundle } from '../../src/io/video';
import { useStore } from '../../src/state/store';
import { evaluateCamera2D } from '../../src/domain/anim/camera2d';
import SelectionTransformOverlay from '../../src/ui/SelectionTransformOverlay';
import { FileMenus } from '../../src/ui/FileMenus';
import { applyCameraPoseToRgba, getAnimSession } from '../../src/ui/palettes/AnimExControls';
import { editableVectorLayer, VectorCorrectionOverlay } from '../../src/ui/VectorCorrectionOverlay';
import { sanitizeVectorDensity } from '../../src/vector/pressure-vector';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';
import { createWebCodecsAdapter, recordBrowserVideo } from '../../src/ui/palettes/anim-ex-browser-video';

vi.mock('../../src/io/files', async (original) => ({
  ...(await original<typeof import('../../src/io/files')>()),
  downloadBlob: vi.fn(),
  pickFile: vi.fn(),
}));

vi.mock('../../src/io/video', async (original) => {
  const video = await original<typeof import('../../src/io/video')>();
  return {
    ...video,
    exportAnimationVideo: vi.fn(video.exportAnimationVideo),
    exportSyncedMovieBundle: vi.fn(video.exportSyncedMovieBundle),
  };
});

vi.mock('../../src/ui/palettes/anim-ex-browser-video', () => ({
  createWebCodecsAdapter: vi.fn(),
  recordBrowserVideo: vi.fn(),
}));

vi.mock('mediabunny', () => ({
  AudioSample: class {},
  AudioSampleSource: vi.fn(),
  BufferTarget: class {},
  Output: class {
    target = { buffer: new ArrayBuffer(3) };
    state = 'pending';
    addVideoTrack() {}
    addAudioTrack() {}
    async start() { this.state = 'started'; }
    async finalize() { this.state = 'finalized'; }
  },
  VideoSample: class { close() {} },
  VideoSampleSource: class { async add() {} },
  WebMOutputFormat: class {},
  canEncodeAudio: vi.fn(async () => false),
  canEncodeVideo: vi.fn(async () => true),
}));

describe('PCM16 WAV decoding', () => {
  it('round-trips signed mono samples and averages stereo into one sample per frame', () => {
    const samples = new Float32Array([-1, -0.75, 0, 0.25, 0.75, 1]);
    const encoded = encodePcm16Wav(samples, 44100);
    const decoded = decodePcm16Wav(encoded);
    expect(decoded).toMatchObject({ sampleRate: 44100, channels: 1 });
    decoded.samples.forEach((value, i) => expect(value).toBeCloseTo(samples[i], 4));
    expect(encodePcm16Wav(decoded.samples, decoded.sampleRate)).toEqual(encoded);

    const stereo = encodePcm16Wav(new Float32Array([1, -1, 1, 0, -1, -1, 1, 1]), 48000, 2);
    expect(decodePcm16Wav(stereo)).toEqual({
      samples: new Float32Array([0, 0.5, -1, 1]), sampleRate: 48000, channels: 2,
    });
  });

  it('walks padded unknown chunks, permits data before fmt, and honors the view byte offset', () => {
    const original = encodePcm16Wav(new Float32Array([1, -1]));
    const backing = new Uint8Array(original.length + 15);
    const wav = backing.subarray(5);
    wav.set(original.subarray(0, 12));
    wav.set([74, 85, 78, 75, 1, 0, 0, 0, 255, 0], 12); // JUNK + odd payload + pad
    wav.set(original.subarray(36), 22);
    wav.set(original.subarray(12, 36), 34);
    new DataView(backing.buffer, wav.byteOffset).setUint32(4, wav.length - 8, true);
    expect(decodePcm16Wav(wav).samples).toEqual(new Float32Array([1, -1]));
  });

  it.each([
    [0, 0, /RIFF\/WAVE/],
    [8, 0, /RIFF\/WAVE/],
    [20, 3, /PCM WAV/],
    [22, 3, /channels/],
    [24, 0, /sample rate/],
    [32, 4, /alignment/],
    [34, 8, /16-bit/],
    [40, 255, /Truncated WAVE chunk/],
  ])('rejects an invalid header word at byte %i', (offset, value, message) => {
    const wav = encodePcm16Wav(new Float32Array([1]));
    new DataView(wav.buffer).setUint16(offset, value, true);
    expect(() => decodePcm16Wav(wav)).toThrow(message);
  });

  it('rejects a truncated RIFF file and incomplete fmt or data chunks', () => {
    const wav = encodePcm16Wav(new Float32Array([1]));
    expect(() => decodePcm16Wav(wav.subarray(0, 10))).toThrow(/Truncated/);
    expect(() => decodePcm16Wav(wav.subarray(0, -1))).toThrow(/truncated RIFF/);
    wav[36] = 0;
    expect(() => decodePcm16Wav(wav)).toThrow(/Missing WAVE fmt or data/);
  });
});

describe('camera frame resampling', () => {
  const identity = { x: 0, y: 0, zoom: 1, rotationDeg: 0 };
  const src = new Uint8ClampedArray([1, 0, 0, 255, 2, 0, 0, 255, 3, 0, 0, 255, 4, 0, 0, 255]);
  const reds = (rgba: Uint8ClampedArray) => Array.from(rgba).filter((_, i) => i % 4 === 0);

  it('short-circuits identity and inverse-maps translation, rotation and zoom around the image center', () => {
    expect(applyCameraPoseToRgba(src, 2, 2, identity)).toBe(src);
    expect(applyCameraPoseToRgba(src, 2, 2, { ...identity, x: 1 })).toEqual(
      new Uint8ClampedArray([2, 0, 0, 255, 0, 0, 0, 0, 4, 0, 0, 255, 0, 0, 0, 0]),
    );
    expect(reds(applyCameraPoseToRgba(src, 2, 2, { ...identity, rotationDeg: 90 }))).toEqual([2, 4, 1, 3]);
    const strip = new Uint8ClampedArray([1, 0, 0, 255, 2, 0, 0, 255, 3, 0, 0, 255]);
    expect(reds(applyCameraPoseToRgba(strip, 3, 1, { ...identity, zoom: 2 }))).toEqual([2, 2, 3]);
    expect(reds(src)).toEqual([1, 2, 3, 4]);
  });
});

const BROWSER_EXPORT = 'ブラウザ動画書出';
const BUNDLE_EXPORT = '音声同期WAV+動画書出';
const SEQUENCE_EXPORT = '連番ZIP64書出';
const CAMERA_PREVIEW = 'カメラプレビュー';
const CUE_AUDIO = 'WAV未読込時にガイド音(キュー)を挿入';
const OFFSET = '開始オフセット (秒)';
const TRIM_START = 'トリム開始 (秒)';
const TRIM_END = 'トリム終了 (秒)';
const testPcm = (length = 48000) => Float32Array.from({ length }, (_, i) => i < 4800 ? -1 : 0.5);

describe('Animation EX dock', () => {
  let container: HTMLDivElement;
  let root: Root | undefined;
  let pendingFrames: Map<number, FrameRequestCallback>;
  let frameRequestId: number;
  let now: number;

  const button = (label: string) => {
    const match = [...container.querySelectorAll('button')].find((item) => item.textContent === label);
    if (!match) throw new Error(`Button missing: ${label}`);
    return match;
  };
  const control = (label: string) => {
    const match = container.querySelector<HTMLInputElement | HTMLSelectElement>(`input[aria-label="${label}"], select[aria-label="${label}"]`);
    if (!match) throw new Error(`Control missing: ${label}`);
    return match;
  };
  const status = () => container.querySelector('[role="status"]')?.textContent;
  const readout = () => container.querySelector('[aria-label="カメラ補間姿勢"]')?.textContent;
  const currentFrame = () => useStore.getState().timeline.currentIndex;
  const viewport = () => useStore.getState().viewport;
  const checkbox = (label: string) => {
    const match = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((item) =>
      (item.getAttribute('aria-label') ?? [...(item.labels ?? [])].map((element) => element.textContent?.trim()).join(' ')) === label,
    );
    if (!match) throw new Error(`Checkbox missing: ${label}`);
    return match;
  };
  const toggle = (label: string) => act(() => checkbox(label).click());
  const click = async (label: string) => {
    await act(async () => { button(label).click(); await vi.dynamicImportSettled(); });
  };
  const change = (label: string, value: string) => act(() => {
    const element = control(label);
    const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLSelectElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLInputElement ? 'input' : 'change', { bubbles: true }));
  });
  const blur = (label: string) => act(() => { control(label).focus(); control(label).blur(); });
  const mount = async () => {
    root = createRoot(container);
    await act(async () => { root!.render(createElement(ExStudioDock)); });
    await click('アニメ');
  };
  const unmount = () => {
    if (root) act(() => root?.unmount());
    root = undefined;
  };
  const armAudio = (samples = testPcm(), name = 'guide.wav') => {
    const buffer = new Uint8Array(encodePcm16Wav(samples)).buffer;
    vi.mocked(pickFile).mockResolvedValueOnce({ name, buffer });
  };
  const tick = (milliseconds: number) => act(() => {
    now = milliseconds;
    const scheduled = [...pendingFrames.values()];
    pendingFrames.clear();
    scheduled.forEach((callback) => callback(now));
  });
  const addFrames = (count: number) => act(() => {
    for (let i = 0; i < count; i += 1) useStore.getState().addAnimFrame();
    useStore.getState().gotoAnimFrame(0);
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    for (const feature of ['AudioContext', 'VideoEncoder', 'AudioEncoder', 'MediaRecorder', 'VideoFrame']) {
      vi.stubGlobal(feature, undefined);
    }
    pendingFrames = new Map();
    frameRequestId = 0;
    now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      pendingFrames.set(++frameRequestId, callback);
      return frameRequestId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => pendingFrames.delete(id));
    const doc = createDocument(2, 1, 'Animation');
    doc.layers[0].pixels!.set([220, 20, 30, 255, 10, 40, 240, 255]);
    useStore.getState().loadDocument(doc);
    container = document.createElement('div');
    document.body.appendChild(container);
    await mount();
  });

  afterEach(() => {
    unmount();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('adds, revisits, updates, interpolates and deletes keys, with keyed sessions across dock mounts', async () => {
    addFrames(2);
    expect(button('キー削除').disabled).toBe(true);
    change('ズーム', '0.1');
    expect(control('ズーム').value).toBe('0.1');
    blur('ズーム');
    expect(control('ズーム').value).toBe('0.25');
    change('ズーム', '1');
    change('パン Y', '-2.5');
    await click('キー追加/更新');

    await click('次のコマ');
    await click('次のコマ');
    change('パン X', '20');
    change('ズーム', '4');
    change('回転 (°)', '40');
    await click('キー追加/更新');
    await click('前のコマ');
    expect(readout()).toContain('X 10.00 / Y -2.50 / 2.00× / 20.00°');
    expect(button('キー削除').disabled).toBe(true);

    await click('1コマ');
    expect(currentFrame()).toBe(0);
    change('パン X', '4');
    change('イージング', 'hold');
    await click('キー追加/更新');
    await click('次のコマ');
    expect(readout()).toContain('X 4.00 / Y -2.50 / 1.00× / 0.00°');

    unmount();
    await mount();
    expect(readout()).toContain('X 4.00');
    await click('1コマ');
    expect(control('イージング').value).toBe('hold');
    await click('キー削除');
    expect(button('キー削除').disabled).toBe(true);
    expect(container.querySelector('[aria-label="カメラキーフレーム"]')?.textContent).toBe('3コマ');
    await click('3コマ');
    expect(control('パン X').value).toBe('20');
    await click('キー削除');
    expect(readout()).toBeUndefined();

    change('パン X', '9');
    await click('キー追加/更新');
    act(() => useStore.getState().loadDocument(createDocument(2, 1, 'Other document')));
    expect(readout()).toBeUndefined();
  });

  it('previews the camera at the stage center during playback and restores the viewport on toggle off and unmount', async () => {
    addFrames(2);
    const stage = document.createElement('div');
    stage.className = 'stage';
    Object.defineProperties(stage, { clientWidth: { value: 400 }, clientHeight: { value: 200 } });
    container.appendChild(stage);
    const base = { panX: 15, panY: -5, zoom: 2, rotation: Math.PI / 2 };
    act(() => useStore.getState().setViewport(base));
    await click('キー追加/更新');
    await click('次のコマ');
    await click('次のコマ');
    change('パン X', '4');
    change('パン Y', '2');
    change('ズーム', '4');
    change('回転 (°)', '180');
    await click('キー追加/更新');
    await click('1コマ');

    expect(checkbox(CAMERA_PREVIEW).checked).toBe(false);
    expect(viewport()).toEqual(base);
    toggle(CAMERA_PREVIEW);
    expect(viewport()).toEqual({ panX: 201, panY: 98, zoom: 2, rotation: Math.PI / 2 });

    await click('再生');
    tick(50);
    expect(currentFrame()).toBe(1);
    expect(viewport()).toEqual({ panX: 188, panY: 94, zoom: 4, rotation: 0 });
    await click('停止');
    change('パン X', '1');
    change('ズーム', '3');
    await click('キー追加/更新');
    expect(viewport()).toEqual({ panX: 188, panY: 91, zoom: expect.closeTo(6), rotation: 0 });

    toggle(CAMERA_PREVIEW);
    expect(viewport()).toEqual(base);
    const nextBase = { ...base, zoom: 16 };
    act(() => useStore.getState().setViewport(nextBase));
    toggle(CAMERA_PREVIEW);
    expect(viewport().zoom).toBe(32);
    unmount();
    expect(viewport()).toEqual(nextBase);
  });

  it('anchors preview at the original document center without a sized stage and restores it on key removal and document switch', async () => {
    const base = { panX: 15, panY: -5, zoom: 2, rotation: Math.PI / 2 };
    act(() => useStore.getState().setViewport(base));
    toggle(CAMERA_PREVIEW);
    expect(viewport()).toEqual(base);
    change('パン X', '1');
    await click('キー追加/更新');
    expect(viewport()).toEqual({ ...base, panY: -7 });
    await click('キー削除');
    expect(viewport()).toEqual(base);

    change('パン X', '1');
    await click('キー追加/更新');
    expect(viewport()).toEqual({ ...base, panY: -7 });
    act(() => useStore.getState().loadDocument(createDocument(2, 1, 'Other document')));
    expect(viewport()).toEqual(base);
    expect(checkbox(CAMERA_PREVIEW).checked).toBe(false);
  });

  it('reports invalid WAVs, preserves a valid clip through remount, and clamps offset and trim on blur', async () => {
    vi.mocked(pickFile).mockResolvedValueOnce({ name: 'bad.wav', buffer: new ArrayBuffer(7) });
    await click('WAV読込');
    expect(pickFile).toHaveBeenCalledWith('.wav,audio/wav');
    expect(status()).toContain('WAV読込失敗');
    expect(button('音声解除').disabled).toBe(true);
    armAudio();
    await click('WAV読込');
    expect(status()).toContain('guide.wav');
    change(OFFSET, '-15');
    change(TRIM_START, '3');
    expect(control(OFFSET).value).toBe('-15');
    expect(control(TRIM_START).value).toBe('3');
    blur(OFFSET);
    expect(control(OFFSET).value).toBe('-10');
    expect(control(TRIM_START).value).toBe('1');
    change(TRIM_START, '0.2');
    change(TRIM_END, '0.1');
    expect(control(TRIM_END).value).toBe('0.1');
    blur(TRIM_END);
    expect(control(TRIM_END).value).toBe('0.2');

    unmount();
    await mount();
    expect(control(OFFSET).value).toBe('-10');
    expect(control(TRIM_START).value).toBe('0.2');
    expect(container.textContent).toContain('guide.wav');
    await click('音声解除');
    expect(button('音声解除').disabled).toBe(true);
    expect(container.textContent).not.toContain('guide.wav');
  });

  it.each([
    ['24', 100, 2],
    ['23.976', 125.05, 2],
    ['12', 100, 1],
  ])('advances at %s FPS from the fallback clock and stops at the last frame', async (fps, milliseconds, expected) => {
    addFrames(3);
    change('アニメFPS', fps);
    await click('再生');
    expect(pendingFrames.size).toBe(1);
    tick(milliseconds);
    expect(currentFrame()).toBe(expected);
    tick(400);
    expect(currentFrame()).toBe(3);
    expect(pendingFrames.size).toBe(0);
    expect(button('停止').disabled).toBe(true);
  });

  function mockAudioClock() {
    const contexts: MockAudioContext[] = [];
    class MockAudioContext {
      currentTime = 5;
      state = 'running';
      destination = {};
      close = vi.fn(async () => { this.state = 'closed'; });
      source = { start: vi.fn(), stop: vi.fn(), connect: vi.fn(), disconnect: vi.fn() };
      constructor() { contexts.push(this); }
      createBuffer(_channels: number, length: number) {
        const pcm = new Float32Array(length);
        return { getChannelData: () => pcm };
      }
      createBufferSource() { return this.source; }
    }
    vi.stubGlobal('AudioContext', MockAudioContext);
    return contexts;
  }

  it('uses Web Audio time and stops the scheduled source and rAF on stop, seek and unmount', async () => {
    addFrames(5);
    const contexts = mockAudioClock();
    armAudio();
    await click('WAV読込');
    change(OFFSET, '-0.05');
    change(TRIM_START, '0.1');
    change(TRIM_END, '0.5');

    await click('再生');
    expect(contexts[0].source.start).toHaveBeenCalledWith(5, expect.closeTo(0.15), expect.closeTo(0.25));
    tick(400);
    expect(currentFrame()).toBe(0); // wall clock is irrelevant while Web Audio drives playback
    contexts[0].currentTime += 0.09;
    tick(425);
    expect(currentFrame()).toBe(2);
    await click('停止');
    expect(pendingFrames.size).toBe(0);

    await click('再生');
    await click('前のコマ');
    expect(currentFrame()).toBe(1);
    expect(pendingFrames.size).toBe(0);
    await click('再生');
    expect(pendingFrames.size).toBe(1);
    unmount();
    expect(pendingFrames.size).toBe(0);
    expect(contexts).toHaveLength(3);
    for (const context of contexts) {
      expect(context.source.stop).toHaveBeenCalledTimes(1);
      expect(context.source.disconnect).toHaveBeenCalledTimes(1);
      expect(context.close).toHaveBeenCalledTimes(1);
    }
  });

  it('ignores a file picker that completes after closing the dock', async () => {
    let resolve!: (file: Awaited<ReturnType<typeof pickFile>>) => void;
    vi.mocked(pickFile).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    act(() => button('WAV読込').click());
    expect(button('WAV読込中…').disabled).toBe(true);
    unmount();
    await act(async () => resolve({ name: 'late.wav', buffer: new Uint8Array(encodePcm16Wav(testPcm())).buffer }));
    await mount();
    expect(button('音声解除').disabled).toBe(true);
  });

  it('cannot restart playback when a suspended AudioContext resumes after leaving the tab', async () => {
    let resume!: () => void;
    const close = vi.fn(async () => {});
    const createBuffer = vi.fn();
    vi.stubGlobal('AudioContext', class {
      state = 'suspended';
      close = close;
      createBuffer = createBuffer;
      resume = () => new Promise<void>((resolve) => { resume = resolve; });
    });
    addFrames(2);
    armAudio();
    await click('WAV読込');
    act(() => button('再生').click());
    expect(button('停止').disabled).toBe(false);
    expect(pendingFrames.size).toBe(0);

    await click('作品/コマ');
    expect(close).toHaveBeenCalledTimes(1);
    await act(async () => resume());
    expect(createBuffer).not.toHaveBeenCalled();
    expect(pendingFrames.size).toBe(0);
    await click('アニメ');
    expect(button('再生').disabled).toBe(false);
  });

  it('exports transformed PNG frames, live cel edits and a trimmed/offset WAV in both ZIP modes', async () => {
    addFrames(2);
    change('アニメFPS', '23.976');
    change('パン X', '1');
    await click('キー追加/更新');
    await click('次のコマ');
    // The active document has live changes that have not been captured into its timeline cel.
    useStore.getState().doc.layers[0].pixels!.set([20, 30, 40, 255, 3, 4, 5, 255]);
    armAudio();
    await click('WAV読込');
    change(OFFSET, '0.025');
    change(TRIM_START, '0.1');
    change(TRIM_END, '0.15');

    await click(BUNDLE_EXPORT);
    expect(status()).toContain('音声同期動画バンドル書出');
    toggle(CUE_AUDIO);
    await click(SEQUENCE_EXPORT);
    expect(status()).toContain('png-sequence-zip');

    const bundle = vi.mocked(exportSyncedMovieBundle);
    const sequence = vi.mocked(exportAnimationVideo);
    const [bundleRequest, bundleAudio, sampleRate] = bundle.mock.calls[0];
    const [sequenceRequest, caps, , sequenceAudio] = sequence.mock.calls[0];
    expect(bundleRequest.rate).toEqual({ num: 24000, den: 1001 });
    expect(bundleRequest.includeAudio).toBe(true);
    expect(sequenceRequest.requireStrictCfr).toBe(true);
    expect(sequenceRequest.includeAudio).toBe(true);
    expect(caps).toEqual({ webCodecsVideo: false, webCodecsAudio: false, mediaRecorder: false });
    expect(sequenceAudio).toEqual(bundleAudio);
    expect(sampleRate).toBe(48000);
    expect(bundleAudio).toHaveLength(6006);
    expect(bundleAudio[1199]).toBe(0);
    expect(bundleAudio[1200]).toBeCloseTo(0.5);
    expect(bundleAudio[3599]).toBeCloseTo(0.5);
    expect(bundleAudio[3600]).toBe(0);

    const bundleResult = bundle.mock.results[0].value;
    const sequenceResult = await sequence.mock.results[0].value;
    for (const result of [bundleResult, sequenceResult]) {
      const entries = readZip64(result.archiveBytes!);
      expect([...decodeTilePng(entries.get('frame_0001.png')!.data)]).toEqual([10, 40, 240, 255, 0, 0, 0, 0]);
      expect([...decodeTilePng(entries.get('frame_0002.png')!.data)]).toEqual([3, 4, 5, 255, 0, 0, 0, 0]);
      const wav = decodePcm16Wav(entries.get('audio.wav')!.data);
      expect(wav.samples[1200]).toBeCloseTo(0.5);
      expect(wav.samples[3600]).toBe(0);
    }
    expect(readZip64(bundleResult.archiveBytes).has('encode_mp4.sh')).toBe(true);
    expect(downloadBlob).toHaveBeenNthCalledWith(1, expect.objectContaining({ type: 'application/zip' }), 'Animation-synced-bundle.zip');
    expect(downloadBlob).toHaveBeenNthCalledWith(2, expect.objectContaining({ type: 'application/zip' }), 'Animation-sequence.zip');
  });

  it('reports the ZIP64 fallback and resets the busy guard after failure', async () => {
    const exporter = vi.mocked(exportAnimationVideo);
    exporter.mockRejectedValueOnce(new Error('encoder disconnected'));
    await act(async () => {
      button(BROWSER_EXPORT).click();
      button(BROWSER_EXPORT).click();
      await vi.dynamicImportSettled();
    });
    expect(exporter).toHaveBeenCalledTimes(1);
    expect(status()).toContain('encoder disconnected');
    expect(downloadBlob).not.toHaveBeenCalled();
    expect(button(BROWSER_EXPORT).disabled).toBe(false);

    await click(BROWSER_EXPORT);
    const [req, caps, , pcm] = exporter.mock.calls[1];
    expect(req.requireStrictCfr).toBe(false);
    expect(caps).toEqual({ webCodecsVideo: false, webCodecsAudio: false, mediaRecorder: false });
    expect(req.includeAudio).toBe(false);
    expect(pcm).toBeUndefined();
    expect(status()).toContain('png-sequence-zip');
    expect(downloadBlob).toHaveBeenCalledWith(expect.objectContaining({ type: 'application/zip' }), 'Animation.zip');
  });

  it('exports silence by default and includes synthesized cues only when enabled without a WAV', async () => {
    expect(checkbox(CUE_AUDIO).checked).toBe(false);
    expect(checkbox(CUE_AUDIO).hasAttribute('aria-label')).toBe(false);
    await click(SEQUENCE_EXPORT);
    await click(BUNDLE_EXPORT);
    toggle(CUE_AUDIO);
    await click(SEQUENCE_EXPORT);
    await click(BUNDLE_EXPORT);

    const sequence = vi.mocked(exportAnimationVideo);
    const bundle = vi.mocked(exportSyncedMovieBundle);
    const cue = synthesizeCueAudioTrack(1 / 24, 48000, [0, 1 / 48]);
    expect(sequence.mock.calls.map(([request]) => request.includeAudio)).toEqual([false, true]);
    expect(sequence.mock.calls[0][3]).toBeUndefined();
    expect(sequence.mock.calls[1][3]).toEqual(cue);
    expect(bundle.mock.calls.map(([request]) => request.includeAudio)).toEqual([false, true]);
    expect(bundle.mock.calls[1][1]).toEqual(cue);

    const silentSequence = await sequence.mock.results[0].value;
    expect(readZip64(silentSequence.archiveBytes!).has('audio.wav')).toBe(false);
    const silentBundle = readZip64(bundle.mock.results[0].value.archiveBytes);
    expect(decodePcm16Wav(silentBundle.get('audio.wav')!.data).samples).toEqual(new Float32Array(2000));
    expect(silentBundle.has('encode_mp4.sh')).toBe(true);
    const cueSequence = readZip64((await sequence.mock.results[1].value).archiveBytes!);
    const cueBundle = readZip64(bundle.mock.results[1].value.archiveBytes);
    expect(cueSequence.get('audio.wav')!.data).toEqual(cueBundle.get('audio.wav')!.data);
  });

  it('snapshots live cel group membership and pixels at export start', async () => {
    const doc = createDocument(1, 1, 'Group animation');
    const child = doc.layers[1];
    const group = createGroupLayer('Group', [child.id]);
    group.opacity = 0.5;
    child.pixels!.set([255, 0, 0, 255]);
    doc.layers = [child, group];
    act(() => useStore.getState().loadDocument(doc));
    addFrames(1);
    const liveLayers = useStore.getState().doc.layers;
    liveLayers[0].pixels!.set([0, 0, 255, 255]);

    await act(async () => {
      button(SEQUENCE_EXPORT).click();
      liveLayers[1].children!.pop();
      liveLayers[0].pixels!.set([0, 255, 0, 255]);
      await vi.dynamicImportSettled();
    });

    const result = await vi.mocked(exportAnimationVideo).mock.results[0].value;
    const entries = readZip64(result.archiveBytes!);
    expect([...decodeTilePng(entries.get('frame_0001.png')!.data)]).toEqual([0, 0, 255, 128]);
    expect([...decodeTilePng(entries.get('frame_0002.png')!.data)]).toEqual([255, 0, 0, 128]);
  });

  it('probes all browser features and downloads the muxed WebCodecs file', async () => {
    for (const feature of ['VideoEncoder', 'AudioEncoder', 'MediaRecorder', 'VideoFrame']) vi.stubGlobal(feature, class {});
    const adapter = {
      encodeQueueSize: 0, encodeVideoFrame: vi.fn(async () => {}), encodeAudioPcm: vi.fn(async () => {}),
      flush: vi.fn(async () => new Uint8Array([1, 2, 3])), dispose: vi.fn(async () => {}),
    };
    vi.mocked(createWebCodecsAdapter).mockResolvedValueOnce(adapter);
    toggle(CUE_AUDIO);
    await click(BROWSER_EXPORT);
    expect(vi.mocked(exportAnimationVideo).mock.calls[0][1]).toEqual({
      webCodecsVideo: true, webCodecsAudio: true, mediaRecorder: true,
    });
    expect(adapter.encodeVideoFrame).toHaveBeenCalledTimes(1);
    expect(adapter.encodeAudioPcm).toHaveBeenCalledTimes(1);
    expect(adapter.dispose).toHaveBeenCalledTimes(1);
    expect(recordBrowserVideo).not.toHaveBeenCalled();
    expect(status()).toContain('webcodecs-cfr');
    expect(downloadBlob).toHaveBeenCalledWith(expect.objectContaining({ type: 'video/webm' }), 'Animation.webm');
  });

  it('exports silent WebCodecs video without an AudioEncoder or audio track', async () => {
    vi.stubGlobal('VideoEncoder', class {});
    vi.stubGlobal('VideoFrame', class {});
    const addVideoTrack = vi.spyOn(Output.prototype, 'addVideoTrack');
    const addAudioTrack = vi.spyOn(Output.prototype, 'addAudioTrack');
    const { createWebCodecsAdapter: createAdapter } = await vi.importActual<
      typeof import('../../src/ui/palettes/anim-ex-browser-video')
    >('../../src/ui/palettes/anim-ex-browser-video');
    vi.mocked(createWebCodecsAdapter).mockImplementationOnce(createAdapter);

    await click(BROWSER_EXPORT);

    expect(createWebCodecsAdapter).toHaveBeenCalledWith(expect.objectContaining({ includeAudio: false }), 48000);
    expect(addVideoTrack).toHaveBeenCalledTimes(1);
    expect(canEncodeAudio).not.toHaveBeenCalled();
    expect(AudioSampleSource).not.toHaveBeenCalled();
    expect(addAudioTrack).not.toHaveBeenCalled();
    const result = await vi.mocked(exportAnimationVideo).mock.results[0].value;
    expect(result).toMatchObject({ path: 'webcodecs-cfr', hasAudioTrack: false });
    expect(downloadBlob).toHaveBeenCalledWith(expect.objectContaining({ type: 'video/webm' }), 'Animation.webm');
  });

  it('downloads the recorder’s container and reports variable-frame-rate routing', async () => {
    vi.stubGlobal('MediaRecorder', class {});
    vi.mocked(recordBrowserVideo).mockResolvedValueOnce({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'video/mp4' });
    await click(BROWSER_EXPORT);
    expect(recordBrowserVideo).toHaveBeenCalledTimes(1);
    expect(recordBrowserVideo).toHaveBeenCalledWith(expect.objectContaining({ includeAudio: false }), undefined, 48000);
    expect(status()).toContain('mediarecorder-vfr');
    expect(status()).toContain('variable frame rate');
    expect(downloadBlob).toHaveBeenCalledWith(expect.objectContaining({ type: 'video/mp4' }), 'Animation.mp4');
  });

  const graph = () => container.querySelector<HTMLElement>('.keyframe-graph-editor')!;
  const plot = () => graph().querySelector('svg')!;
  const marker = (frame: number) => graph().querySelector<SVGGElement>(`[data-frame="${frame}"]`)!;
  const sessionKeys = () => getAnimSession(useStore.getState().doc.id).keyframes;
  const press = (element: Element, key: string, shiftKey = false) => act(() => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
  });
  const pointer = (element: Element, type: string, clientX = 14, clientY = 118) => act(() => {
    const svg = element instanceof SVGSVGElement ? element : element.closest('svg')!;
    Object.assign(svg, {
      getBoundingClientRect: () => ({ width: 200, height: 150 }),
      getScreenCTM: () => ({ inverse: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) }),
      setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn(),
    });
    element.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX, clientY }), { pointerId: 7 }));
  });
  const openGraph = async () => {
    await click('グラフエディタ');
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(graph()).toBeTruthy();
  };

  it('keeps graph shortcuts out of the drawing selection with FileMenus mounted', async () => {
    const doc = createDocument(2, 2, 'Graph shortcuts');
    doc.layers[0].pixels!.set([220, 20, 30, 255], 8);
    const { tool } = useStore.getState();
    const menuHost = container.appendChild(document.createElement('div'));
    const menus = createRoot(menuHost);
    try {
      act(() => {
        const state = useStore.getState();
        state.loadDocument(doc);
        state.setTool('select-rect');
        state.selectRect({ x: 0, y: 1, w: 1, h: 1 }, 'replace');
        menus.render(createElement(FileMenus));
      });
      await openGraph();
      await click('現在コマにキーを追加');
      const velocityMode = [...graph().querySelectorAll<HTMLInputElement>('input[type="radio"]')]
        .find(input => input.labels?.[0]?.textContent === '速度グラフ')!;
      act(() => velocityMode.click());
      expect(plot().getAttribute('aria-label')).toContain('速度グラフ');

      const selection = () => useStore.getState().doc.selection;
      const pixels = () => useStore.getState().doc.layers[0].pixels!;
      const keyMarker = marker(currentFrame());
      act(() => keyMarker.focus());
      expect(document.activeElement).toBe(keyMarker);
      const beforeArrow = selection();
      expect(beforeArrow?.mask).toEqual(new Uint8ClampedArray([0, 0, 255, 0]));
      press(keyMarker, 'ArrowUp');
      expect(selection()).toBe(beforeArrow);

      const graphTab = button('パンX');
      act(() => graphTab.focus());
      expect(document.activeElement).toBe(graphTab);
      const beforeDelete = pixels().slice();
      expect(beforeDelete[11]).toBe(255);
      press(graphTab, 'Delete');
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(pixels()).toEqual(beforeDelete);

      const outside = menuHost.querySelector('summary')!;
      act(() => outside.focus());
      expect(document.activeElement).toBe(outside);
      press(outside, 'ArrowUp');
      expect(selection()?.mask).toEqual(new Uint8ClampedArray([255, 0, 0, 0]));
    } finally {
      act(() => {
        menus.unmount();
        useStore.getState().setTool(tool);
      });
      menuHost.remove();
    }
  });

  it('M41-05 seeks and edits the camera graph with pointer and keyboard from the Animation dock', async () => {
    addFrames(4);
    await openGraph();
    press(button('パンX'), 'End');
    expect(document.activeElement).toBe(button('回転'));
    press(button('回転'), 'ArrowRight');
    expect(button('パンX').tabIndex).toBe(0);
    await click('現在コマにキーを追加');
    pointer(plot(), 'click', 100);
    expect(currentFrame()).toBe(2);
    change('パン X', '20');
    await click('キー追加/更新');
    change('移動先コマ', '1');
    await click('移動');
    expect(currentFrame()).toBe(0);
    const before = sessionKeys();
    const sampler = vi.spyOn(await import('../../src/domain/anim/graph-editor'), 'sampleCameraCurve');
    await click('次のコマ');
    await click('前のコマ');
    expect(sampler).not.toHaveBeenCalled();
    pointer(marker(0), 'pointerdown');
    pointer(plot(), 'pointerup', 100, 66);
    expect(graph().textContent).toContain('occupied');
    expect(sessionKeys()).toBe(before);
    pointer(marker(0), 'pointerdown');
    pointer(plot(), 'pointermove', 100);
    tick(12);
    expect(currentFrame()).toBe(0);
    pointer(plot(), 'pointerup', 57, 66);
    expect(currentFrame()).toBe(1);
    expect(marker(1).getAttribute('aria-label')).toContain('2 コマ 10');
    expect(document.activeElement).toBe(marker(1));
    expect(control('パン X').value).toBe('10');
    press(plot(), 'ArrowUp', true);
    expect(control('パン X').value).toBe('20');
    press(marker(1), 'ArrowLeft');
    expect(currentFrame()).toBe(0);
    change('キーのコマ', '4');
    press(control('キーのコマ'), 'Enter');
    expect(currentFrame()).toBe(3);
    press(control('パンXの値'), 'Delete');
    press(control('パンXの値'), 'ArrowRight');
    expect(currentFrame()).toBe(3);
    change('パンXの値', '');
    expect(control('パンXの値').getAttribute('aria-invalid')).toBe('true');
    press(control('パンXの値'), 'Escape');
    expect(control('パンXの値').value).toBe('20');
    act(() => graph().querySelectorAll<HTMLInputElement>('[type="radio"]')[1].click());
    expect(graph().textContent).toContain('px/コマ');
    expect(graph().querySelector('[aria-label="パンXの値"]')).toBeNull();
    await click('選択キーを複製');
    expect(currentFrame()).toBe(4);
    press(marker(4), 'Delete');
    expect(sessionKeys().map(k => k.frame)).toEqual([2, 3]);
    expect(document.activeElement).toBe(plot());
  });

  it.each([
    { field: 'パンXの値', value: '24', frames: [0, 2], savedValue: 24 },
    { field: 'キーのコマ', value: '2', frames: [1, 2], savedValue: 0 },
  ])('keeps graph controls enabled after clicking another marker with an unconfirmed $field', async ({
    field, value, frames, savedValue,
  }) => {
    addFrames(2);
    await click('キー追加/更新');
    act(() => useStore.getState().gotoAnimFrame(2));
    await click('キー追加/更新');
    await click('1コマ');
    await openGraph();
    act(() => control(field).focus());
    change(field, value);
    expect(sessionKeys().map(k => k.frame)).toEqual([0, 2]);
    expect(sessionKeys()[0].x).toBe(0);

    pointer(marker(2), 'pointerdown', 186, 66);
    pointer(plot(), 'pointerup', 186, 66);

    expect(graph().textContent).not.toContain('取消');
    expect(control('パンXの値').disabled).toBe(false);
    expect(control('キーのコマ').disabled).toBe(false);
    expect(sessionKeys().map(k => k.frame)).toEqual(frames);
    expect(sessionKeys()[0].x).toBe(savedValue);
  });

  it('keeps Bezier controls enabled after grabbing a handle with an unconfirmed input', async () => {
    addFrames(2);
    await click('キー追加/更新');
    act(() => useStore.getState().gotoAnimFrame(2));
    await click('キー追加/更新');
    await click('1コマ');
    await openGraph();
    change('ベジェプリセット', 'easeInOut');
    act(() => control('y1').focus());
    change('y1', '0.25');
    expect(sessionKeys()[0].bezier?.[1]).toBe(0);

    const handle = graph().querySelector('[aria-label="ハンドル1"]')!;
    pointer(handle, 'pointerdown', 86, 102);
    pointer(handle.closest('svg')!, 'pointerup', 86, 102);

    expect(graph().textContent).not.toContain('取消');
    expect(control('y1').disabled).toBe(false);
    expect(control('ベジェプリセット').disabled).toBe(false);
    expect(sessionKeys()[0].bezier?.[1]).toBe(0.25);
  });

  it.each(['ArrowUp', 'Delete'])('routes %s to the focused marker with a vector subpath selected', async key => {
    act(() => {
      useStore.getState().addVectorLayer({ subpaths: [{
        path: { closed: false, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }] },
        stroke: { width: 1, color: { r: 0, g: 0, b: 0, a: 255 } },
      }] });
    });
    await click('キー追加/更新');
    await openGraph();
    const vector = () => editableVectorLayer(useStore.getState().doc)!.vectorData!;
    const before = structuredClone(vector().subpaths);
    const stage = document.body.appendChild(document.createElement('div'));
    stage.className = 'stage';
    const overlay = createRoot(stage);
    try {
      act(() => overlay.render(createElement(VectorCorrectionOverlay, {
        mode: 'object-select', radius: 10, data: vector(), density: sanitizeVectorDensity({}),
        onCommit: next => useStore.getState().updateActiveVectorLayer(next), onExit: vi.fn(),
      })));
      press(document.body, 'PageDown');
      expect(stage.querySelector('[aria-live="polite"]')?.textContent).toContain('線 1/1');
      act(() => marker(0).focus());
      expect(document.activeElement).toBe(marker(0));
      const x = sessionKeys()[0].x;
      press(marker(0), key);
      expect(vector().subpaths).toEqual(before);
      if (key === 'ArrowUp') expect(sessionKeys()[0].x).toBe(x + 1);
      else expect(sessionKeys()).toHaveLength(0);
    } finally {
      act(() => overlay.unmount());
      stage.remove();
    }
  });

  it('keeps Delete and Backspace in the graph during a drag or while a marker has focus', async () => {
    addFrames(2);
    await click('キー追加/更新');
    act(() => useStore.getState().gotoAnimFrame(2));
    await click('キー追加/更新');
    await click('1コマ');
    await openGraph();
    const outsideGraph = vi.fn();
    window.addEventListener('keydown', outsideGraph);
    const sendKey = (key: string) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      act(() => document.activeElement!.dispatchEvent(event));
      return event.defaultPrevented;
    };
    try {
      act(() => marker(2).focus());
      expect(sendKey('Backspace')).toBe(true);
      expect(sendKey('Delete')).toBe(true);
      expect(sessionKeys().map(k => k.frame)).toEqual([0, 2]);

      pointer(marker(0), 'pointerdown', 14, 66);
      expect(graph().textContent).toContain('取消');
      expect(sendKey('Backspace')).toBe(true);
      expect(sendKey('Delete')).toBe(true);
      expect(outsideGraph).not.toHaveBeenCalled();
      pointer(plot(), 'pointerup', 14, 66);
      expect(sessionKeys().map(k => k.frame)).toEqual([0, 2]);

      act(() => control('パンXの値').focus());
      expect(sendKey('Delete')).toBe(false);
      expect(outsideGraph).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', outsideGraph);
    }
  });

  it('M41-06 synchronizes Bezier handles, camera fields, preview and committed export', async () => {
    addFrames(2);
    change('イージング', 'cubic-bezier');
    await click('キー追加/更新');
    act(() => useStore.getState().gotoAnimFrame(2));
    change('パン X', '1');
    await click('キー追加/更新');
    await click('1コマ');
    await openGraph();
    change('ベジェプリセット', 'easeInOut');
    const handle = () => graph().querySelector<SVGGElement>('[aria-label="ハンドル1"]')!;
    const path = () => plot().querySelector('.kg-curve')!.getAttribute('d');
    const original = path();
    for (const [name, value] of Object.entries({ x1: '0.4', y1: '-0.1', x2: '0.6', y2: '0.9' })) {
      change(name, value);
      press(control(name), 'Enter');
    }
    expect(Number(handle().querySelector('circle')!.getAttribute('cx'))).toBeCloseTo(82.8);
    expect(path()).not.toBe(original);
    const tuple = sessionKeys()[0].bezier;
    change('パン X', '0.1');
    await click('キー追加/更新');
    expect(sessionKeys()[0].bezier).toEqual(tuple);
    expect(marker(0).getAttribute('aria-label')).toContain('0.1');
    change('パン Y', '11');
    press(marker(0), 'ArrowUp');
    expect(control('パン Y').value).toBe('11');
    press(marker(0), 'ArrowDown');
    await click('次のコマ');
    const base = { zoom: 1, rotation: 0, panX: 0, panY: 0 };
    act(() => useStore.getState().setViewport(base));
    toggle(CAMERA_PREVIEW);
    const before = sessionKeys();
    const exported = async () => {
      await click(SEQUENCE_EXPORT);
      const result = await vi.mocked(exportAnimationVideo).mock.results.slice(-1)[0].value;
      return [...decodeTilePng(readZip64(result.archiveBytes!).get('frame_0002.png')!.data)];
    };
    const pixels = await exported();
    pointer(handle(), 'pointerdown', 83, 102);
    const svg = handle().closest('svg')!;
    pointer(svg, 'pointermove', 83, 22);
    tick(30);
    expect(currentFrame()).toBe(1);
    expect(Number(control('y1').value)).toBeCloseTo(0.9);
    expect(sessionKeys()).toBe(before);
    expect(viewport().panX).toBeCloseTo(-evaluateCamera2D([{ ...before[0], bezier: [0.4, 0.9, 0.6, 0.9] }, before[1]], 1).x);
    expect(await exported()).toEqual(pixels);
    pointer(svg, 'pointerup', 83, 22);
    expect(sessionKeys()[0].bezier![1]).toBeCloseTo(0.9);
    expect(viewport().panX).toBeCloseTo(-evaluateCamera2D(sessionKeys(), 1).x);
    expect(await exported()).not.toEqual(pixels);
  });

  it('M41-07 cancels graph drafts and restores focus, viewport and per-document state', async () => {
    addFrames(3);
    change('パン X', '2');
    await click('キー追加/更新');
    await click('次のコマ');
    await click('キー追加/更新');
    await click('1コマ');
    await openGraph();
    change('ベジェプリセット', 'ease');
    const old = useStore.getState().doc;
    const keys = sessionKeys();
    const base = viewport();
    toggle(CAMERA_PREVIEW);
    const saved = viewport();
    const drag = () => {
      pointer(marker(0), 'pointerdown', 14, 66);
      pointer(plot(), 'pointermove', 186, 40);
      tick(20);
      expect(viewport()).not.toEqual(saved);
      pointer(plot(), 'pointermove', 185, 38);
    };
    for (const kind of ['pointercancel', 'lostpointercapture', 'Escape', '取消']) {
      drag();
      if (kind === 'Escape') press(document.activeElement!, kind);
      else if (kind === '取消') await click(kind);
      else pointer(plot(), kind);
      expect(viewport()).toEqual(saved);
      expect(pendingFrames.size).toBe(0);
      expect(sessionKeys()).toBe(keys);
    }
    drag();
    await click('再生');
    expect(viewport()).toEqual(saved);
    expect(pendingFrames.size).toBe(1);
    drag();
    expect(button('停止').disabled).toBe(true);
    act(() => useStore.setState({ isStroking: true }));
    pointer(plot(), 'pointerup', 186, 30);
    expect(sessionKeys()).toBe(keys);
    act(() => useStore.setState({ isStroking: false }));
    drag();
    await click('グラフエディタ');
    expect(document.activeElement).toBe(button('グラフエディタ'));
    expect(viewport()).toEqual(saved);
    await openGraph();
    drag();
    act(() => useStore.setState(s => ({ timeline: { ...s.timeline, frames: s.timeline.frames.slice(0, 2) } })));
    expect(pendingFrames.size).toBe(0);
    expect(sessionKeys()).toBe(keys);
    pointer(marker(0), 'pointerdown', 14, 66);
    pointer(plot(), 'pointermove', 14, 40);
    unmount();
    expect(viewport()).toEqual(base);
    expect(pendingFrames.size).toBe(0);
    await mount();
    expect(sessionKeys()).toBe(keys);
    await openGraph();
    expect(control('ベジェプリセット').value).toBe('ease');
    pointer(marker(0), 'pointerdown', 14, 66);
    pointer(plot(), 'pointermove', 14, 40);
    act(() => useStore.getState().loadDocument(createDocument(2, 1, 'Other')));
    expect(sessionKeys()).toHaveLength(0);
    expect(pendingFrames.size).toBe(0);
    expect(getAnimSession(old.id).keyframes).toBe(keys);
    await openGraph();
    await click('現在コマにキーを追加');
    expect(control('キーのコマ').disabled).toBe(true);
    expect(button('選択キーを複製').disabled).toBe(true);
    press(marker(0), 'ArrowUp');
    const otherBase = viewport();
    toggle(CAMERA_PREVIEW);
    expect(viewport()).not.toEqual(otherBase);
    await click('選択キーを削除');
    expect(viewport()).toEqual(otherBase);
  });

  const audioToggle = '波形・リップシンク';
  const wave = () => container.querySelector<HTMLElement>('.audio-waveform-lip-sync [role="slider"]')!;
  const cell = () => container.querySelector<HTMLButtonElement>('.aw-strip button[tabindex="0"]')!;
  const openAudio = async () => {
    await click(audioToggle);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(wave()).toBeTruthy();
  };

  it('M42-05 seeks and follows the audio clock without leaking drawing shortcuts', async () => {
    const contexts = mockAudioClock();
    armAudio();
    await click('WAV読込');
    await openAudio();
    expect(wave().getAttribute('aria-disabled')).toBe('true');
    const original = useStore.getState().timeline;
    act(() => useStore.setState({ timeline: { ...original, frames: [] } }));
    expect(container.textContent).toContain('コマがありません');
    expect(wave().querySelector('.aw-head')).toBeNull();
    act(() => useStore.setState({ timeline: original }));
    addFrames(12);
    const scan = vi.spyOn(await import('../../src/domain/anim/audio-waveform'), 'waveformSteps');
    const hit = (clientX: number, width = 200) => act(() => {
      Object.assign(wave(), { getBoundingClientRect: () => ({ left: 10, width }) });
      wave().dispatchEvent(new MouseEvent('click', { bubbles: true, clientX }));
    });
    hit(210);
    expect(currentFrame()).toBe(12);
    hit(10, 0);
    hit(10, NaN);
    expect(currentFrame()).toBe(12);
    hit(10);
    expect(currentFrame()).toBe(0);
    press(wave(), 'ArrowUp', true);
    expect(currentFrame()).toBe(10);
    press(wave(), 'ArrowLeft');
    expect(currentFrame()).toBe(9);
    press(wave(), 'End');
    expect(currentFrame()).toBe(12);
    act(() => useStore.setState({ isStroking: true }));
    press(wave(), 'Home');
    expect(wave().getAttribute('aria-valuenow')).toBe('13');
    act(() => useStore.setState({ isStroking: false }));
    press(wave(), 'Home');
    await click('再生');
    const first = cell();
    act(() => first.focus());
    contexts[0].currentTime += .09;
    tick(450);
    expect(wave().getAttribute('aria-valuenow')).toBe('3');
    expect(Number(wave().querySelector('line')!.getAttribute('x1'))).toBeCloseTo(2.5 * 1024 / 13);
    expect(document.activeElement).toBe(first);
    act(() => wave().focus());
    expect(cell().getAttribute('aria-label')).toContain('3コマ');
    press(wave(), 'ArrowRight');
    expect(contexts[0].source.stop).toHaveBeenCalledTimes(1);
    expect(pendingFrames.size).toBe(0);
    expect(scan).not.toHaveBeenCalled();
    await openGraph();
    await click('現在コマにキーを追加');
    pointer(marker(3), 'pointerdown');
    expect(graph().textContent).toContain('取消');
    hit(60);
    expect(graph().textContent).not.toContain('取消');
    expect(pendingFrames.size).toBe(0);
    const input = control('感度（倍率）');
    act(() => input.focus());
    change('感度（倍率）', '');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true })); });
    expect(input.value).toBe('');
    press(input, 'Escape');
    expect(input.value).toBe('1.00');
    const host = document.body.appendChild(document.createElement('div'));
    const overlay = createRoot(host);
    const { tool } = useStore.getState();
    const close = vi.fn();
    try {
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
      act(() => {
        const store = useStore.getState();
        store.setTool('select-rect');
        store.selectRect({ x: 1, y: 0, w: 1, h: 1 }, 'replace');
        overlay.render(createElement('div', {}, createElement(FileMenus), createElement(SelectionTransformOverlay, { close })));
      });
      const before = useStore.getState().doc;
      const pixels = before.layers[0].pixels!.slice();
      act(() => wave().focus());
      press(wave(), 'ArrowLeft');
      expect(currentFrame()).toBe(2);
      for (const target of [wave(), button(audioToggle), cell(), input]) {
        act(() => target.focus());
        for (const key of ['Delete','Backspace',' ']) press(target, key);
      }
      expect(useStore.getState().doc.selection).toEqual(before.selection);
      expect(useStore.getState().doc.layers[0].pixels).toEqual(pixels);
      expect(useStore.getState().tool).toBe('select-rect');
      expect(close).not.toHaveBeenCalled();
      act(() => overlay.render(createElement(FileMenus)));
      const outside = host.querySelector('summary')!;
      act(() => outside.focus());
      press(outside, 'ArrowLeft');
      expect(useStore.getState().doc.selection?.mask).toEqual(Uint8ClampedArray.of(255, 0));
    } finally {
      act(() => { overlay.unmount(); useStore.getState().setTool(tool); });
      host.remove();
    }
    await click(audioToggle);
    expect(document.activeElement).toBe(button(audioToggle));
  });

  it('M42-06 updates timing live and keeps only the current document and clip analysis', async () => {
    addFrames(9);
    armAudio();
    await click('WAV読込');
    await openAudio();
    const path = () => wave().querySelector('.aw-peak')?.getAttribute('d');
    const original = path();
    const shape = '現在コマの口形状';
    expect(control(shape).value).toBe('large');
    change(OFFSET, '.1');
    expect(path()).not.toBe(original);
    expect(control(shape).value).toBe('closed');
    change(OFFSET, '0');
    change(TRIM_END, '0');
    expect(control(shape).value).toBe('closed');
    change(TRIM_END, '1');
    expect(path()).toBe(original);
    const scan = vi.spyOn(await import('../../src/domain/anim/lip-sync'), 'featureSteps');
    act(() => cell().click());
    expect(cell().getAttribute('aria-label')).toBe('1コマ、閉、手動');
    act(() => cell().focus());
    press(cell(), 'ArrowRight');
    expect(document.activeElement).toBe(cell());
    press(cell(), 'Enter');
    press(cell(), ' ');
    expect(cell().getAttribute('aria-label')).toBe('2コマ、小、手動');
    await click('このコマを自動に戻す');
    expect(cell().getAttribute('aria-label')).toBe('2コマ、大、自動');
    change(shape, 'medium');
    change('感度（倍率）', '9');
    blur('感度（倍率）');
    change('最小ホールド（コマ）', '-1');
    press(control('最小ホールド（コマ）'), 'Enter');
    expect(control('最小ホールド（コマ）').value).toBe('1');
    expect(scan).not.toHaveBeenCalled();
    change('アニメFPS', '12');
    expect(scan).toHaveBeenCalledTimes(1);
    expect(control(shape).value).toBe('medium');
    scan.mockImplementationOnce(() => { throw new Error('analysis'); });
    change(OFFSET, '.01');
    expect(container.querySelector('.audio-waveform-lip-sync [role="alert"]')?.textContent).toContain('解析に失敗');
    expect(control(shape).disabled).toBe(true);
    change(OFFSET, '0');
    expect(control(shape).value).toBe('medium');
    await click(audioToggle);
    await openAudio();
    expect(control('感度（倍率）').value).toBe('4.00');
    await click('手動指定をすべて解除（2件）');
    expect(cell().getAttribute('aria-label')).toContain('自動');
    press(wave(), 'Home');
    change(shape, 'small');
    const { doc, timeline } = useStore.getState();
    press(wave(), 'End');
    change(shape, 'pin');
    expect(cell().getAttribute('aria-label')).toBe('10コマ、大、手動');
    press(wave(), 'Home');
    act(() => useStore.setState({ timeline: { ...timeline, frames: timeline.frames.slice(0, 1) } }));
    expect(wave().getAttribute('aria-valuemax')).toBe('1');
    act(() => useStore.setState({ timeline }));
    press(wave(), 'End');
    expect(cell().getAttribute('aria-label')).toBe('10コマ、大、手動');
    press(wave(), 'Home');
    act(() => useStore.getState().loadDocument(createDocument(2, 1, 'B')));
    await openAudio();
    expect(control(shape).disabled).toBe(true);
    expect(control('感度（倍率）').value).toBe('1.00');
    act(() => useStore.getState().loadDocument(doc));
    unmount();
    await mount();
    await openAudio();
    expect(control(shape).value).toBe('small');
    expect(control('感度（倍率）').value).toBe('4.00');
    vi.mocked(pickFile).mockResolvedValueOnce({ name: 'bad.wav', buffer: new ArrayBuffer(2) });
    await click('WAV読込');
    expect(control(shape).value).toBe('small');
    armAudio();
    await click('WAV読込');
    expect(cell().getAttribute('aria-label')).toBe('1コマ、大、自動');
    addFrames(10);
    vi.useFakeTimers({ toFake: ['setTimeout','clearTimeout'] });
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now += 5);
    try {
      change(OFFSET, '.01');
      expect(container.textContent).toContain('解析中…');
      expect(button('CSVを保存').disabled).toBe(true);
      expect(control(shape).disabled).toBe(true);
      change(OFFSET, '.02');
      change(OFFSET, '1');
      act(() => { vi.runAllTimers(); });
      expect(control(shape).value).toBe('closed');
      expect(button('CSVを保存').disabled).toBe(false);
      change(OFFSET, '0');
      act(() => { vi.runAllTimers(); });
      act(() => { vi.runAllTimers(); });
      expect(control(shape).value).toBe('large');
    } finally { clock.mockRestore(); vi.useRealTimers(); }
    change(shape, 'medium');
    await click('音声解除');
    expect(getAnimSession(doc.id).lipPins).toBeUndefined();
    expect(control('感度（倍率）').value).toBe('4.00');
  });

  it('M42-07 exports full one-based lip sheets with manual and auto sources', async () => {
    addFrames(2);
    await openAudio();
    const copy = 'タイムシートをコピー';
    expect(button(copy).disabled).toBe(true);
    expect(button('CSVを保存').disabled).toBe(true);
    armAudio();
    await click('WAV読込');
    await click('次のコマ');
    change('現在コマの口形状', 'small');
    const text = 'コマ\t口形状\t出所\n1\t大\t自動\n2\t小\t手動\n3\t大\t自動';
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await click(copy);
    expect(writeText).toHaveBeenCalledWith(text);
    await click(copy);
    const fallback = container.querySelector('textarea[readonly]') as HTMLTextAreaElement;
    expect(fallback.value).toBe(text);
    await click('CSVを保存');
    expect(downloadBlob).toHaveBeenCalledWith(expect.objectContaining({ type: 'text/csv;charset=utf-8' }), 'lip-sync.csv');
    const reader = new FileReader();
    const bytes = await new Promise<Uint8Array>(resolve => {
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.readAsArrayBuffer(vi.mocked(downloadBlob).mock.calls[0][0] as Blob);
    });
    expect([...bytes.slice(0, 3)]).toEqual([239,187,191]);
    expect(new TextDecoder().decode(bytes).split('\r\n').slice(1)).toEqual([
      '1,0.000000,0.041667,24,1,大,auto', '2,0.041667,0.083333,24,1,小,manual', '3,0.083333,0.125000,24,1,大,auto',
    ]);
    vi.mocked(downloadBlob).mockImplementationOnce(() => { throw new Error('offline'); });
    await click('CSVを保存');
    expect(container.textContent).toContain('CSVを保存できませんでした');
    let reject!: () => void;
    writeText.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    act(() => button(copy).click());
    armAudio();
    await click('WAV読込');
    await act(async () => reject());
    expect(container.querySelector('textarea[readonly]')).toBeNull();
  });
});
