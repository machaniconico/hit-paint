import { frameToSeconds } from '../../domain/anim/cel-bank';
import type { VideoExportRequest, WebCodecsEncoderAdapter } from '../../io/video';

function assertNotAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('VIDEO_EXPORT_CANCELLED');
}

export async function createWebCodecsAdapter(
  req: VideoExportRequest,
  sampleRate: number,
): Promise<(WebCodecsEncoderAdapter & { dispose(): Promise<void> }) | undefined> {
  const {
    AudioSample, AudioSampleSource, BufferTarget, Output, VideoSample, VideoSampleSource, WebMOutputFormat,
    canEncodeAudio, canEncodeVideo,
  } = await import('mediabunny');
  const { width, height, rate, includeAudio, signal } = req;
  const frameRate = rate.num / rate.den;
  const videoConfig = { codec: 'vp8', bitrate: 4_000_000 } as const;
  const audioConfig = { codec: 'opus', bitrate: 96_000 } as const;
  if (!await canEncodeVideo(videoConfig.codec, { width, height, frameRate })
    || (includeAudio && !await canEncodeAudio(audioConfig.codec, { numberOfChannels: 1, sampleRate }))) return;
  assertNotAborted(signal);
  const output = new Output({ format: new WebMOutputFormat(), target: new BufferTarget() });
  const video = new VideoSampleSource(videoConfig);
  const audio = includeAudio ? new AudioSampleSource(audioConfig) : undefined;
  output.addVideoTrack(video, { frameRate });
  if (audio) output.addAudioTrack(audio);
  try {
    await output.start();
  } catch (error) {
    await output.cancel();
    throw error;
  }
  return {
    // MediaBunny's awaited add() enforces backpressure on its internal WebCodecs queue.
    encodeQueueSize: 0,
    async encodeVideoFrame(rgba, ptsUs, durationUs) {
      const sample = new VideoSample(rgba, {
        format: 'RGBA', codedWidth: width, codedHeight: height,
        timestamp: ptsUs / 1_000_000, duration: durationUs / 1_000_000,
      });
      try { await video.add(sample); } finally { sample.close(); }
    },
    encodeAudioPcm: audio ? async (pcm, rateHz) => {
      const chunkSize = rateHz;
      for (let offset = 0; offset < pcm.length; offset += chunkSize) {
        assertNotAborted(signal);
        const sample = new AudioSample({
          data: pcm.subarray(offset, offset + chunkSize),
          format: 'f32', numberOfChannels: 1, sampleRate: rateHz, timestamp: offset / rateHz,
        });
        try { await audio.add(sample); } finally { sample.close(); }
      }
    } : undefined,
    async flush() {
      await output.finalize();
      if (!output.target.buffer?.byteLength) throw new Error('WebCodecsの動画データが空です');
      return new Uint8Array(output.target.buffer);
    },
    async dispose() {
      if (output.state !== 'finalized') await output.cancel();
    },
  };
}

async function resumeRecordingAudio(context: AudioContext, signal?: AbortSignal): Promise<boolean> {
  if (context.state === 'running') return true;
  let timer: number | undefined;
  let abort: (() => void) | undefined;
  try {
    assertNotAborted(signal);
    // Autoplay restrictions can keep resume() pending indefinitely.
    return await Promise.race([
      context.resume().then(() => context.state === 'running', () => false),
      new Promise<boolean>((resolve) => {
        abort = () => resolve(false);
        signal?.addEventListener('abort', abort, { once: true });
        timer = window.setTimeout(abort, 2000);
      }),
    ]);
  } finally {
    window.clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

export async function recordBrowserVideo(
  req: VideoExportRequest,
  audio: Float32Array | undefined,
  sampleRate: number,
): Promise<{ bytes: Uint8Array; mimeType: string } | undefined> {
  const canvas = document.createElement('canvas');
  if (typeof canvas.captureStream !== 'function' || (audio && typeof AudioContext !== 'function')) return;
  canvas.width = req.width;
  canvas.height = req.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const stream = canvas.captureStream(0);
  const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined;
  let context: AudioContext | undefined;
  let source: AudioBufferSourceNode | undefined;
  let recorder: MediaRecorder | undefined;
  let timer: number | undefined;
  let abort: (() => void) | undefined;

  try {
    if (typeof track?.requestFrame !== 'function') return;
    if (audio) {
      context = new AudioContext();
      if (!await resumeRecordingAudio(context, req.signal)) return;
      assertNotAborted(req.signal);
      const destination = context.createMediaStreamDestination();
      for (const audioTrack of destination.stream.getAudioTracks()) stream.addTrack(audioTrack);
      const buffer = context.createBuffer(1, audio.length, sampleRate);
      buffer.getChannelData(0).set(audio);
      source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(destination);
    }
    const options = ['video/webm', 'video/mp4'].find((type) => MediaRecorder.isTypeSupported(type));
    if (!options) return;
    const activeRecorder = new MediaRecorder(stream, { mimeType: options });
    recorder = activeRecorder;
    const chunks: Blob[] = [];
    const imageData = ctx.createImageData(req.width, req.height);
    const paint = (frame: number) => {
      imageData.data.set(req.renderFrame(frame));
      ctx.putImageData(imageData, 0, 0);
    };
    paint(0);
    const blob = await new Promise<Blob>((resolve, reject) => {
      assertNotAborted(req.signal);
      abort = () => reject(new Error('VIDEO_EXPORT_CANCELLED'));
      req.signal?.addEventListener('abort', abort, { once: true });
      activeRecorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      activeRecorder.onerror = () => reject(new Error('MediaRecorderの録画に失敗しました'));
      activeRecorder.onstop = () => resolve(new Blob(chunks, { type: activeRecorder.mimeType || options }));
      activeRecorder.start();
      const start = performance.now();
      source?.start();
      let frame = 0;
      const tick = () => {
        try {
          if (frame === req.totalFrames) {
            activeRecorder.stop();
            return;
          }
          if (frame > 0) paint(frame);
          track.requestFrame();
          frame += 1;
          const deadline = start + frameToSeconds(frame, req.rate) * 1000;
          timer = window.setTimeout(tick, Math.max(0, deadline - performance.now()));
        } catch (error) {
          reject(error);
        }
      };
      tick();
    });
    if (!blob.size) throw new Error('MediaRecorderの動画データが空です');
    return { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type };
  } finally {
    if (abort) req.signal?.removeEventListener('abort', abort);
    window.clearTimeout(timer);
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    for (const mediaTrack of stream.getTracks()) mediaTrack.stop();
    source?.disconnect();
    if (context && context.state !== 'closed') await context.close();
  }
}
