import { expect, it } from 'vitest';
import { parseIccProfile } from '../src/color/icc-profile';
import { importSoftProofIcc, MAX_SOFT_PROOF_ICC_BYTES } from '../src/color/soft-proof-icc';

function mlucProfile(payloadBytes: number, records: number, tags = 1) {
  const tag = 132 + tags * 12;
  const data = 16 + records * 12;
  const size = data + payloadBytes;
  const bytes = new Uint8Array(Math.ceil((tag + size) / 4) * 4);
  const view = new DataView(bytes.buffer);
  const signature = (at: number, value: string) => bytes.set(new TextEncoder().encode(value), at);
  view.setUint32(0, bytes.length);
  bytes[8] = 4;
  signature(12, 'mntrRGB XYZ ');
  signature(36, 'acsp');
  view.setUint32(128, tags);
  for (let i = 0; i < tags; i++) {
    const entry = 132 + i * 12;
    signature(entry, 'desc');
    view.setUint32(entry + 4, tag);
    view.setUint32(entry + 8, size);
  }
  signature(tag, 'mluc');
  view.setUint32(tag + 8, records);
  view.setUint32(tag + 12, 12);
  function record(i: number, start: number, length: number) {
    const entry = tag + 16 + i * 12;
    signature(entry, 'enUS');
    view.setUint32(entry + 4, length);
    view.setUint32(entry + 8, data + start);
  }
  return { bytes, record, payload: new DataView(bytes.buffer, tag + data, payloadBytes) };
}

function checkProfile(bytes: Uint8Array, description: string | undefined, name: string) {
  expect(bytes.length).toBeLessThanOrEqual(MAX_SOFT_PROOF_ICC_BYTES);
  const start = performance.now();
  const parsed = parseIccProfile(bytes);
  const imported = importSoftProofIcc(bytes);
  expect(performance.now() - start).toBeLessThan(500);
  expect(parsed).not.toBeNull();
  expect(parsed?.description).toBe(description);
  expect(imported).toEqual({ ok: true, profile: { colorSpace: 'RGB', name } });
}

it('preserves a long internal NUL run before the final character', () => {
  const { bytes, record, payload } = mlucProfile(3_000_002, 1);
  record(0, 0, payload.byteLength);
  payload.setUint16(3_000_000, 65);
  checkProfile(bytes, '\0'.repeat(1_500_000) + 'A', 'A');
});

it('skips a shared 2 MiB NUL span across 500 records and duplicate desc tags', () => {
  const { bytes, record, payload } = mlucProfile(2 ** 21, 500, 500);
  for (let i = 0; i < 500; i++) record(i, 0, payload.byteLength);
  checkProfile(bytes, undefined, 'Custom ICC');
});

it('finds later text after distinct overlapping empty records and trims whitespace before NUL padding', () => {
  const { bytes, record, payload } = mlucProfile(4096, 501);
  payload.setUint16(0, 0x2003);
  for (let i = 0; i < 500; i++) record(i, 0, 4000 - 2 * i);
  record(500, 4000, 8);
  payload.setUint16(4000, 32);
  payload.setUint16(4002, 65);
  payload.setUint16(4004, 0x2003);
  checkProfile(bytes, 'A', 'A');
});
