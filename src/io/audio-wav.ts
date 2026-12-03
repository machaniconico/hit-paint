/**
 * Gap 4: Zero-Dependency 16-bit PCM RIFF/WAVE Audio Encoder (Headless-Safe).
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
