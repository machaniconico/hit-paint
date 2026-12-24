/**
 * Zero-dependency 16-bit PCM RIFF/WAVE audio I/O (headless-safe).
 * Produces standard `.wav` audio tracks synchronized to rational animation FPS
 * for both browser playback/export and Rust FFmpeg MP4/MOV muxing.
 */

export function encodePcm16Wav(
  samples: Float32Array,
  sampleRate = 48_000,
  channels = 1,
): Uint8Array {
  const numChannels = Math.max(1, Math.min(2, Math.floor(channels)));
  const sr = Math.max(8_000, Math.floor(sampleRate));
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);

  const writeAscii = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) u8[off + i] = str.charCodeAt(i);
  };

  writeAscii(0, 'RIFF');
  dv.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  dv.setUint32(16, 16, true); // PCM chunk size
  dv.setUint16(20, 1, true); // PCM format
  dv.setUint16(22, numChannels, true);
  dv.setUint32(24, sr, true);
  dv.setUint32(28, sr * numChannels * 2, true); // byte rate
  dv.setUint16(32, numChannels * 2, true); // block align
  dv.setUint16(34, 16, true); // bits per sample
  writeAscii(36, 'data');
  dv.setUint32(40, dataBytes, true);

  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    dv.setInt16(off, int16, true);
    off += 2;
  }

  return u8;
}

/** Decode mono PCM or downmix interleaved stereo. Channels reports the source layout. */
export function decodePcm16Wav(bytes: Uint8Array): {
  samples: Float32Array;
  sampleRate: number;
  channels: number;
} {
  if (bytes.length < 12) throw new Error('Truncated RIFF/WAVE header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645) {
    throw new Error('Expected a RIFF/WAVE file');
  }
  const riffEnd = 8 + view.getUint32(4, true);
  if (riffEnd < 12 || riffEnd > bytes.length) throw new Error('Invalid or truncated RIFF size');

  let formatOffset = -1;
  let dataOffset = -1;
  let dataSize = 0;
  for (let offset = 12; offset < riffEnd;) {
    if (riffEnd - offset < 8) throw new Error('Truncated WAVE chunk header');
    const id = view.getUint32(offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    offset = start + size + (size % 2); // RIFF word alignment
    if (offset > riffEnd) throw new Error('Truncated WAVE chunk');
    if (id === 0x666d7420 && formatOffset === -1) { // fmt chunk
      if (size < 16) throw new Error('Truncated WAVE fmt chunk');
      formatOffset = start;
    }
    if (id === 0x64617461 && dataOffset === -1) { // data
      dataOffset = start;
      dataSize = size;
    }
  }
  if (formatOffset === -1 || dataOffset === -1) throw new Error('Missing WAVE fmt or data chunk');
  if (view.getUint16(formatOffset, true) !== 1) throw new Error('Only PCM WAV (format 1) is supported');
  if (view.getUint16(formatOffset + 14, true) !== 16) throw new Error('Only 16-bit PCM WAV is supported');
  const channels = view.getUint16(formatOffset + 2, true);
  if (channels !== 1 && channels !== 2) throw new Error('WAV channels must be mono or stereo');
  const sampleRate = view.getUint32(formatOffset + 4, true);
  const blockSize = channels * 2;
  if (sampleRate === 0 || view.getUint32(formatOffset + 8, true) !== sampleRate * blockSize) {
    throw new Error('Invalid WAV sample rate or byte rate');
  }
  if (view.getUint16(formatOffset + 12, true) !== blockSize || dataSize % blockSize !== 0) {
    throw new Error('Invalid WAV block alignment or truncated sample frame');
  }

  const samples = new Float32Array(dataSize / blockSize);
  const normalized = (value: number) => value / (value < 0 ? 0x8000 : 0x7fff);
  for (let i = 0, offset = dataOffset; i < samples.length; i += 1, offset += blockSize) {
    const left = normalized(view.getInt16(offset, true));
    samples[i] = channels === 1 ? left : (left + normalized(view.getInt16(offset + 2, true))) * 0.5;
  }
  return { samples, sampleRate, channels };
}

/** Generate a clean mono reference click/cue audio track synchronized to frame cues. */
export function synthesizeCueAudioTrack(
  durationSec: number,
  sampleRate = 48_000,
  cueTimesSec: readonly number[] = [0],
): Float32Array {
  const totalSamples = Math.max(1, Math.ceil(durationSec * sampleRate));
  const out = new Float32Array(totalSamples);
  const beepLen = Math.floor(sampleRate * 0.04); // 40ms cue tone
  for (const t of cueTimesSec) {
    const start = Math.floor(t * sampleRate);
    if (start < 0 || start >= totalSamples) continue;
    for (let k = 0; k < beepLen && start + k < totalSamples; k++) {
      const env = 1 - k / beepLen;
      out[start + k] = Math.max(-1, Math.min(1, out[start + k] + Math.sin((2 * Math.PI * 880 * k) / sampleRate) * 0.25 * env));
    }
  }
  return out;
}
