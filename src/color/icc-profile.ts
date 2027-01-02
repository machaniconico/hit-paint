/**
 * Phase D: ICC v2/v4 Color Profile Parser & Color-Managed Space Conversion.
 * - Binary ICC profile header & tag table parser (zero external deps, headless-safe)
 * - Calibrated RGB/CMYK profiles (sRGB, Display P3, Adobe RGB, Japan Color 2001 Coated)
 * - Matrix-TRC color space conversion & soft-proofing with Perceptual / Relative Colorimetric intent.
 */
import type { RGBA } from '../types';
import { cmykToSoftProofRgb, rgbToCmyk } from './cmyk';

import type { IccRenderingIntent } from '../types';
export type { IccRenderingIntent } from '../types';

export interface IccTagEntry {
  readonly signature: string;
  readonly offset: number;
  readonly size: number;
}

export interface ParsedIccProfile {
  readonly profileSize: number;
  readonly versionMajor: number;
  readonly versionMinor: number;
  readonly deviceClass: string;
  readonly colorSpace: string;
  readonly pcs: string;
  readonly renderingIntent: IccRenderingIntent;
  readonly description?: string;
  readonly tags: readonly IccTagEntry[];
}

export type BuiltinIccProfileId = 'srgb' | 'display-p3' | 'adobe-rgb' | 'japan-color-2001-coated';

export interface Matrix3x3 {
  readonly m: readonly [
    number, number, number,
    number, number, number,
    number, number, number,
  ];
}

export interface CalibratedRgbProfile {
  readonly id: Exclude<BuiltinIccProfileId, 'japan-color-2001-coated'>;
  readonly name: string;
  /** Transfer curve: sRGB / Display P3 は IEC 61966-2-1 区分関数、Adobe RGB は固有ガンマ。 */
  readonly trc: 'srgb-piecewise' | 'gamma';
  readonly gamma: number;
  readonly toXyzD65: Matrix3x3;
  readonly fromXyzD65: Matrix3x3;
}

const INTENTS: readonly IccRenderingIntent[] = [
  'perceptual',
  'relative-colorimetric',
  'saturation',
  'absolute-colorimetric',
];

function readAscii(bytes: Uint8Array, offset: number, len: number): string {
  let out = '';
  for (let i = 0; i < len && offset + i < bytes.length; i += 1) {
    const c = bytes[offset + i];
    if (c >= 32 && c <= 126) out += String.fromCharCode(c);
  }
  return out;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>> 0
  );
}

const ICC_HEADER_SIZE = 128;
const ICC_TAG_ENTRY_SIZE = 12;

function readUtf16BE(bytes: Uint8Array, start: number, byteLen: number): string {
  let end = start + byteLen;
  while (end > start && bytes[end - 2] === 0 && bytes[end - 1] === 0) end -= 2;

  // Preserve individual code units (including unpaired surrogates) in bounded chunks.
  const chunks: string[] = [];
  const units = new Uint16Array(Math.min(4096, (end - start) / 2));
  while (start < end) {
    const count = Math.min(units.length, (end - start) / 2);
    for (let i = 0; i < count; i++, start += 2) {
      units[i] = (bytes[start] << 8) | bytes[start + 1];
    }
    chunks.push(String.fromCharCode(...units.subarray(0, count)));
  }
  return chunks.join('').trim();
}

interface DescriptionWork {
  remainingTableBytes: number;
  remainingTextBytes: number;
  emptySuffix?: Uint32Array;
}

// Once overlapping records exhaust the direct scan budget, answer emptiness
// queries in O(1). A trimmed-empty suffix is whitespace followed by NULs.
// Track both byte alignments since record offsets need not be even.
function indexEmptySuffixes(bytes: Uint8Array): Uint32Array {
  const lengths = new Uint32Array(bytes.length + 1);
  for (let end = 2; end <= bytes.length; end++) {
    const unit = (bytes[end - 2] << 8) | bytes[end - 1];
    if (unit === 0) {
      lengths[end] = lengths[end - 2] + 2;
    } else if (!String.fromCharCode(unit).trim()) {
      const afterNul = end >= 4 && bytes[end - 4] === 0 && bytes[end - 3] === 0;
      lengths[end] = afterNul ? 2 : lengths[end - 2] + 2;
    }
  }
  return lengths;
}

/** 'desc'(v2 textDescription) / 'mluc'(v4 multiLocalizedUnicode) を [offset, offset+size) 内だけで復号。 */
function decodeDescription(bytes: Uint8Array, offset: number, size: number, work: DescriptionWork): string | undefined {
  if (size < 12) return undefined;
  const type = readAscii(bytes, offset, 4);
  if (type === 'desc') {
    // 12 byte ヘッダの後ろに ASCII（NUL 終端を含む件数）。タグ内の残り長を超えて読まない。
    const count = readU32BE(bytes, offset + 8);
    const avail = size - 12;
    const len = Math.min(count, avail);
    if (len <= 0) return undefined;
    return readAscii(bytes, offset + 12, Math.max(0, len - 1)).trim();
  }
  if (type === 'mluc') {
    if (size < 16) return undefined;
    const recordCount = readU32BE(bytes, offset + 8);
    const recordSize = readU32BE(bytes, offset + 12);
    if (recordCount === 0 || recordSize !== 12) return undefined;
    const tableBytes = recordCount * recordSize;
    if (16 + tableBytes > size || tableBytes > work.remainingTableBytes) return undefined;
    work.remainingTableBytes -= tableBytes;
    for (let r = 0; r < recordCount; r += 1) {
      const rec = offset + 16 + r * recordSize;
      const len = readU32BE(bytes, rec + 4);
      const off = readU32BE(bytes, rec + 8);
      if (len % 2 !== 0 || off < 16 + tableBytes) continue;
      if (off + len > size) continue;
      const start = offset + off;
      if (len <= work.remainingTextBytes) {
        work.remainingTextBytes -= len;
      } else {
        work.emptySuffix ??= indexEmptySuffixes(bytes);
        if (work.emptySuffix[start + len] >= len) continue;
        // Only the first nonempty description needs one final decode.
      }
      const text = readUtf16BE(bytes, start, len);
      if (text) return text;
    }
  }
  return undefined;
}

/**
 * Parse a binary ICC v2/v4 profile buffer (minimum 128-byte header + tag table).
 * 宣言サイズ(profileSize)を実境界として扱い、ヘッダ・タグ表・各タグがその内側に収まらない場合は null。
 */
export function parseIccProfile(bytes: Uint8Array): ParsedIccProfile | null {
  if (bytes.length < ICC_HEADER_SIZE + 4) return null;
  // ICC magic signature 'acsp' at bytes 36..39
  if (readAscii(bytes, 36, 4) !== 'acsp') return null;

  const profileSize = readU32BE(bytes, 0);
  if (profileSize < ICC_HEADER_SIZE + 4 || profileSize > bytes.length) return null;

  const intentRaw = readU32BE(bytes, 64);
  if (intentRaw > 3) return null;
  const renderingIntent = INTENTS[intentRaw];

  const versionMajor = bytes[8];
  const versionMinor = bytes[9] >> 4;
  const deviceClass = readAscii(bytes, 12, 4);
  const colorSpace = readAscii(bytes, 16, 4).trim();
  const pcs = readAscii(bytes, 20, 4).trim();

  const tagCount = readU32BE(bytes, ICC_HEADER_SIZE);
  const tableEnd = ICC_HEADER_SIZE + 4 + tagCount * ICC_TAG_ENTRY_SIZE;
  if (tableEnd > profileSize) return null;

  const tags: IccTagEntry[] = [];
  let description: string | undefined;
  const checkedTags = new Set<string>();
  const work: DescriptionWork = { remainingTableBytes: profileSize, remainingTextBytes: profileSize };

  for (let i = 0; i < tagCount; i += 1) {
    const base = ICC_HEADER_SIZE + 4 + i * ICC_TAG_ENTRY_SIZE;
    const signature = readAscii(bytes, base, 4);
    const offset = readU32BE(bytes, base + 4);
    const size = readU32BE(bytes, base + 8);
    if (offset < tableEnd || offset + size > profileSize) return null;
    tags.push({ signature, offset, size });

    if (signature === 'desc' && description === undefined) {
      const key = `${offset}:${size}`;
      if (checkedTags.has(key)) continue;
      checkedTags.add(key);
      description = decodeDescription(bytes.subarray(0, profileSize), offset, size, work);
    }
  }

  return {
    profileSize,
    versionMajor,
    versionMinor,
    deviceClass,
    colorSpace,
    pcs,
    renderingIntent,
    description,
    tags,
  };
}

export const CALIBRATED_RGB_PROFILES: Readonly<Record<CalibratedRgbProfile['id'], CalibratedRgbProfile>> = {
  srgb: {
    id: 'srgb',
    name: 'sRGB IEC61966-2.1',
    trc: 'srgb-piecewise',
    gamma: 2.4,
    toXyzD65: {
      m: [
        0.4124564, 0.3575761, 0.1804375,
        0.2126729, 0.7151522, 0.0721750,
        0.0193339, 0.1191920, 0.9503041,
      ],
    },
    fromXyzD65: {
      m: [
        3.2404542, -1.5371385, -0.4985314,
        -0.9692660, 1.8760108, 0.0415560,
        0.0556434, -0.2040259, 1.0572252,
      ],
    },
  },
  'display-p3': {
    id: 'display-p3',
    name: 'Display P3',
    trc: 'srgb-piecewise',
    gamma: 2.4,
    toXyzD65: {
      m: [
        0.4865709, 0.2656677, 0.1982173,
        0.2289746, 0.6917385, 0.0792869,
        0.0000000, 0.0451134, 1.0439444,
      ],
    },
    fromXyzD65: {
      m: [
        2.4934969, -0.9313836, -0.4027108,
        -0.8294890, 1.7626641, 0.0236247,
        0.0358458, -0.0761724, 0.9568845,
      ],
    },
  },
  'adobe-rgb': {
    id: 'adobe-rgb',
    name: 'Adobe RGB (1998)',
    trc: 'gamma',
    gamma: 563 / 256, // 2.19921875
    toXyzD65: {
      m: [
        0.5767309, 0.1855540, 0.1881852,
        0.2973769, 0.6273491, 0.0752741,
        0.0270343, 0.0706872, 0.9911085,
      ],
    },
    fromXyzD65: {
      m: [
        2.0413690, -0.5649464, -0.3446944,
        -0.9692660, 1.8760108, 0.0415560,
        0.0134474, -0.1183897, 1.0154096,
      ],
    },
  },
};

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

export function mulMat3(m: readonly number[], x: number, y: number, z: number): [number, number, number] {
  return [
    m[0] * x + m[1] * y + m[2] * z,
    m[3] * x + m[4] * y + m[5] * z,
    m[6] * x + m[7] * y + m[8] * z,
  ];
}

/** 符号化値 [0,1] → 線形光。 */
export function decodeTrc(profile: CalibratedRgbProfile, v: number): number {
  const x = clamp01(v);
  if (profile.trc === 'srgb-piecewise') {
    return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  }
  return Math.pow(x, profile.gamma);
}

/** 線形光 → 符号化値 [0,1]（ガマット外はクリップ）。 */
export function encodeTrc(profile: CalibratedRgbProfile, l: number): number {
  const x = clamp01(l);
  if (profile.trc === 'srgb-piecewise') {
    return x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
  }
  return Math.pow(x, 1 / profile.gamma);
}

/** RGB プロファイル間の浮動小数変換（入出力とも符号化値 0..1。出力は [0,1] にクリップ済み）。 */
function convertUnitRgb(
  r: number,
  g: number,
  b: number,
  src: CalibratedRgbProfile,
  dst: CalibratedRgbProfile,
  intent: IccRenderingIntent,
): [number, number, number] {
  const [x, y, z] = mulMat3(src.toXyzD65.m, decodeTrc(src, r), decodeTrc(src, g), decodeTrc(src, b));
  let [dr, dg, db] = mulMat3(dst.fromXyzD65.m, x, y, z);

  // Perceptual soft gamut compression for out-of-gamut values
  if (intent === 'perceptual') {
    const minC = Math.min(dr, dg, db);
    if (minC < 0) {
      const l = 0.2126 * dr + 0.7152 * dg + 0.0722 * db;
      const t = l / (l - minC + 1e-6);
      dr = l + (dr - l) * t;
      dg = l + (dg - l) * t;
      db = l + (db - l) * t;
    }
  }
  return [encodeTrc(dst, dr), encodeTrc(dst, dg), encodeTrc(dst, db)];
}

/**
 * Convert an RGBA pixel from `srcProfile` to `dstProfile` via CIE XYZ D65 PCS.
 */
export function convertColorWithIcc(
  color: RGBA,
  srcProfile: BuiltinIccProfileId,
  dstProfile: BuiltinIccProfileId,
  intent: IccRenderingIntent = 'relative-colorimetric',
): RGBA {
  if (srcProfile === dstProfile) return { ...color };

  if (dstProfile === 'japan-color-2001-coated') {
    const srgb = srcProfile === 'srgb' ? color : convertColorWithIcc(color, srcProfile, 'srgb', intent);
    const cmyk = rgbToCmyk(srgb.r, srgb.g, srgb.b, { gcr: 0.78, maxTac: 3.0 });
    const proof = cmykToSoftProofRgb(cmyk);
    return { ...proof, a: color.a };
  }

  const src = CALIBRATED_RGB_PROFILES[srcProfile === 'japan-color-2001-coated' ? 'srgb' : srcProfile];
  const dst = CALIBRATED_RGB_PROFILES[dstProfile];
  const [dr, dg, db] = convertUnitRgb(color.r / 255, color.g / 255, color.b / 255, src, dst, intent);
  return {
    r: Math.round(dr * 255),
    g: Math.round(dg * 255),
    b: Math.round(db * 255),
    a: color.a,
  };
}

/**
 * ソフト校正（表示色空間 = sRGB）。
 * RGB ターゲット: sRGB → ターゲット → [0,1] クリップ（ガマット制限）→ sRGB へ戻す。
 * ターゲットのガマット内の色は変化せず、ガマット外の色だけが制限される。
 * Japan Color は CMYK 分解 → sRGB 近似表示。
 */
export function softProofRGBA(
  color: RGBA,
  targetProfile: BuiltinIccProfileId,
  intent: IccRenderingIntent = 'perceptual',
): RGBA {
  if (targetProfile === 'srgb') return { ...color };
  if (targetProfile === 'japan-color-2001-coated') {
    return convertColorWithIcc(color, 'srgb', targetProfile, intent);
  }
  const srgb = CALIBRATED_RGB_PROFILES.srgb;
  const target = CALIBRATED_RGB_PROFILES[targetProfile];
  const [tr, tg, tb] = convertUnitRgb(color.r / 255, color.g / 255, color.b / 255, srgb, target, intent);
  const [r, g, b] = convertUnitRgb(tr, tg, tb, target, srgb, 'relative-colorimetric');
  return {
    r: Math.round(r * 255),
    g: Math.round(g * 255),
    b: Math.round(b * 255),
    a: color.a,
  };
}

/**
 * Non-destructive ICC soft-proof across an RGBA buffer.
 */
export function softProofWithIccBuffer(
  src: Uint8ClampedArray,
  targetProfile: BuiltinIccProfileId,
  intent: IccRenderingIntent = 'perceptual',
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(src.length);
  for (let i = 0; i + 3 < src.length; i += 4) {
    const a = src[i + 3];
    if (a === 0) continue;
    const c = softProofRGBA({ r: src[i], g: src[i + 1], b: src[i + 2], a }, targetProfile, intent);
    out[i] = c.r;
    out[i + 1] = c.g;
    out[i + 2] = c.b;
    out[i + 3] = a;
  }
  return out;
}

export const softProofBuffer = softProofWithIccBuffer;
