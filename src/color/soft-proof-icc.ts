import { clamp01, clampFiniteByte } from '../core/pixel-utils';
import type { IccRenderingIntent } from '../types';
import { parseIccProfile, CALIBRATED_RGB_PROFILES, decodeTrc, encodeTrc, mulMat3, type ParsedIccProfile } from './icc-profile';

export const MAX_SOFT_PROOF_ICC_BYTES = 4_194_304;
export interface SoftProofIccProfile {
  readonly name: string;
  readonly colorSpace: 'CMYK' | 'RGB';
}
export type SoftProofIccError = 'too-large' | 'invalid-profile' | 'unsupported-color-space';
export type SoftProofIccImportResult =
  | { readonly ok: true; readonly profile: SoftProofIccProfile }
  | { readonly ok: false; readonly reason: SoftProofIccError };

interface ProfileData { bytes: Uint8Array; parsed: ParsedIccProfile }
const profiles = new WeakMap<SoftProofIccProfile, ProfileData>();
const signature = (bytes: Uint8Array, start: number) => String.fromCharCode(...bytes.subarray(start, start + 4));

function sanitize(text = '') {
  const clean = text.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069<>]/g, '')
    .replace(/[\ud800-\udfff]/gu, '').replace(/\s+/g, ' ').trim();
  return Array.from(clean).slice(0, 80).join('').trim();
}

export function importSoftProofIcc(input: Uint8Array, fileName = ''): SoftProofIccImportResult {
  const invalid = { ok: false, reason: 'invalid-profile' } as const;
  try {
    if (!(input instanceof Uint8Array)) return invalid;
    if (input.byteLength > MAX_SOFT_PROOF_ICC_BYTES) return { ok: false, reason: 'too-large' };
    const bytes = new Uint8Array(input);
    if (bytes.length < 132 || ![2, 4].includes(bytes[8]) || new DataView(bytes.buffer).getUint32(128) > 4096) return invalid;
    const parsed = parseIccProfile(bytes);
    if (!parsed) return invalid;
    const space = signature(bytes, 16);
    if (space !== 'CMYK' && space !== 'RGB ') return { ok: false, reason: 'unsupported-color-space' };
    const name = sanitize(parsed.description) || sanitize(fileName.split(/[\\/]/).pop()).replace(/\.ic[cm]$/i, '').trim() || 'Custom ICC';
    const profile: SoftProofIccProfile = Object.freeze({ name, colorSpace: space === 'CMYK' ? 'CMYK' : 'RGB' });
    profiles.set(profile, { parsed, bytes: bytes.slice(0, parsed.profileSize) });
    return { ok: true, profile };
  } catch { return invalid; }
}

function tag(data: ProfileData, id: string, type: string, min: number) {
  const matches = data.parsed.tags.filter(t => t.signature === id);
  if (matches.length !== 1) return;
  const { offset, size } = matches[0];
  if (size < min || signature(data.bytes, offset) !== type) return;
  return new DataView(data.bytes.buffer, offset, size);
}

function inverse([a,b,c,d,e,f,g,h,i]: number[]) {
  const cofactors = [e*i-f*h,c*h-b*i,b*f-c*e, f*g-d*i,a*i-c*g,c*d-a*f, d*h-e*g,b*g-a*h,a*e-b*d];
  const det = a*cofactors[0] + b*cofactors[3] + c*cofactors[6];
  if (Math.abs(det) >= 1e-8) return cofactors.map(x => x / det);
}
const toD50 = [0.4360747,0.3850649,0.1430804, 0.2225045,0.7168786,0.0606169, 0.0139322,0.0971045,0.7141733];
const fromD50 = inverse(toD50)!;
const srgb = CALIBRATED_RGB_PROFILES.srgb;
const linear = (x: number) => decodeTrc(srgb, x / 255);
const encoded = (x: number) => clampFiniteByte(255 * encodeTrc(srgb, x));
type Triple = [number, number, number];
type RoundTrip = (xyz: Triple, result: number[]) => Triple;

function matrixPath(data: ProfileData): RoundTrip | undefined {
  const matrix: number[] = [], gamma: number[] = [];
  for (const channel of ['r','g','b']) {
    const xyz = tag(data, channel + 'XYZ', 'XYZ ', 20);
    const curve = tag(data, channel + 'TRC', 'curv', 12);
    if (!xyz || !curve) return;
    const count = curve.getUint32(8);
    if (count > 1 || (count && (curve.byteLength < 14 || !curve.getUint16(12)))) return;
    for (let row = 0; row < 3; row++) matrix[3 * row + gamma.length] = xyz.getInt32(8 + row * 4) / 65536;
    gamma.push(count ? curve.getUint16(12) / 256 : 1);
  }
  const inv = inverse(matrix);
  if (!inv) return;
  return xyz => {
    const rgb = mulMat3(inv, ...xyz);
    for (let i = 0; i < 3; i++) rgb[i] = (clamp01(rgb[i]) ** (1 / gamma[i])) ** gamma[i];
    return mulMat3(matrix, ...rgb);
  };
}

function lut(data: ProfileData, id: string, inputs: number, outputs: number) {
  const view = tag(data, id, 'mft1', 48);
  if (!view || view.getUint8(8) !== inputs || view.getUint8(9) !== outputs) return;
  const grid = view.getUint8(10);
  if (grid < 2 || grid > 17) return;
  for (let i = 0; i < 9; i++) if (view.getInt32(12 + i * 4) !== (i % 4 ? 0 : 65536)) return;
  const start = 48 + 256 * inputs;
  const end = start + grid ** inputs * outputs;
  if (view.byteLength < end + 256 * outputs) return;
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  function table(base: number, x: number) {
    const pos = clamp01(x) * 255, i = Math.min(254, Math.floor(pos));
    return (bytes[base+i] + (pos-i) * (bytes[base+i+1]-bytes[base+i])) / 255;
  }
  const indices = new Int32Array(1 << inputs);
  const weights = new Float64Array(indices.length);
  const result = new Array<number>(outputs);
  // Expand the corners one axis at a time, last channel varying fastest.
  const sample = (values: number[]) => {
    weights[0] = 1;
    indices[0] = 0;
    for (let i = 0; i < inputs; i++) {
      const x = table(48 + i*256, values[i]) * (grid-1);
      const low = Math.min(grid-2, Math.floor(x)), t = x-low;
      const n = 1 << i;
      for (let j = 0; j < n; j++) {
        indices[j] = indices[j]*grid + low;
        indices[j+n] = indices[j]+1;
        weights[j+n] = weights[j]*t;
        weights[j] *= 1-t;
      }
    }
    for (let i = 0; i < outputs; i++) {
      let sum = 0;
      for (let j = 0; j < weights.length; j++) sum += weights[j]*bytes[start + indices[j]*outputs + i];
      result[i] = table(end + 256*i, sum / 255);
    }
    return result;
  };
  // A constant CLUT is independent of the input curves and coordinates.
  const constant = bytes.subarray(start + outputs, end).every((v, i) => v === bytes[start + i % outputs]);
  return Object.assign(sample, { constant });
}

const delta = 6/29;
const lab = (x: number) => x > delta ** 3 ? Math.cbrt(x) : x / (3*delta*delta) + 4/29;
const xyz = (x: number) => x > delta ? x ** 3 : 3*delta*delta*(x-4/29);
function inkPath(data: ProfileData, intent: IccRenderingIntent, cap: number): RoundTrip | undefined {
  const separate = lut(data, intent === 'perceptual' ? 'B2A0' : intent === 'saturation' ? 'B2A2' : 'B2A1', 3, 4);
  const proof = lut(data, 'A2B1', 4, 3);
  if (!separate || !proof) return;
  const roundTrip: RoundTrip = ([x,y,z], result) => {
    const fy = lab(y);
    const ink = separate([(116*fy-16)/100, (500*(lab(x/0.96422)-fy)+128)/255, (200*(fy-lab(z/0.82521))+128)/255]);
    const cmy = ink[0]+ink[1]+ink[2];
    result[3] = cmy+ink[3];
    if (result[3] > cap) {
      // All builtin caps exceed one, so K alone never exceeds the cap.
      const scale = (cap-ink[3])/cmy;
      for (let i = 0; i < 3; i++) ink[i] *= scale;
    }
    const [l,a,b] = proof(ink);
    const f = (100*l+16)/116;
    return [0.96422*xyz(f+(255*a-128)/500), xyz(f), 0.82521*xyz(f-(255*b-128)/200)];
  };
  return Object.assign(roundTrip, { constant: separate.constant });
}

export function prepareIcc(profile: SoftProofIccProfile, intent: IccRenderingIntent, cap: number) {
  const data = profiles.get(profile);
  if (!data) return;
  const pcs = signature(data.bytes, 20);
  const path = profile.colorSpace === 'RGB' && pcs === 'XYZ ' ? matrixPath(data)
    : profile.colorSpace === 'CMYK' && pcs === 'Lab ' ? inkPath(data, intent, cap) : undefined;
  if (!path) return;
  const evaluate = (r: number, g: number, b: number, result: number[]) => {
    const source = mulMat3(toD50, linear(r), linear(g), linear(b));
    const rgb = mulMat3(fromD50, ...path(source, result));
    for (let i = 0; i < 3; i++) result[i] = encoded(rgb[i]);
  };
  if ('constant' in path && path.constant) {
    const color: number[] = [];
    evaluate(0, 0, 0, color);
    return (_r: number, _g: number, _b: number, result: number[]) => {
      for (let i = 0; i < 4; i++) result[i] = color[i];
    };
  }
  return evaluate;
}
