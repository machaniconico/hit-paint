import type { SoftProofFlags, SoftProofSettings, SoftProofSummary, SoftProofTarget } from '../types';
import { CMYK_PRINT_PROFILES, separateInk, proofInk } from './cmyk';
import { normalizeSoftProofSettings } from './soft-proof-settings';
import { prepareIcc, type SoftProofIccProfile } from './soft-proof-icc';

export interface SoftProofTransform extends Pick<SoftProofSettings, 'profileId' | 'intent'> {
  readonly target: SoftProofTarget;
}
export interface SoftProofFrame {
  readonly displayRgba: Uint8ClampedArray<ArrayBuffer>;
  readonly warningMask: Uint8Array;
  readonly summary: SoftProofSummary;
}

const media = {
  JapanColor2001Coated: [[248,245,236], [12,11,10]],
  JapanColor2002Newspaper: [[233,226,208], [28,26,23]],
  SWOPv2: [[246,243,233], [14,13,12]],
  FOGRA39: [[250,247,239], [10,9,8]],
};
const littleEndian = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;
// In opaque sRGB the largest byte determines K. Each raw channel is
// therefore a function of just this byte and its own source byte.
const separations = new Map<number, Float64Array>();
function opaqueInk(gcr: number) {
  let table = separations.get(gcr);
  if (!table) {
    table = new Float64Array(257*256);
    const ink = { c: 0, m: 0, y: 0, k: 0 };
    for (let max = 0; max <= 255; max++) {
      for (let channel = 0; channel <= max; channel++) {
        separateInk(channel, max, max, gcr, ink);
        table[max*257 + channel] = ink.c;
      }
      table[max*257 + 256] = ink.k;
    }
    separations.set(gcr, table);
  }
  return table;
}

function tacSafeBits(inks: Float64Array, maxTac: number): number {
  // At each row, the most ink is used when the other two source bytes
  // are zero. Account for both distinct orders of the floating-point sum.
  for (let max = 255; max >= 0; max--) {
    const row = max * 257;
    const dark = inks[row], light = inks[row+max], k = inks[row+256];
    if (Math.max((dark+dark)+light, (dark+light)+dark) + k > maxTac) {
      // Round the first safe value up to a power of two so one mask
      // detects whether any of the three source bytes reaches it.
      const safeByte = 1 << (32 - Math.clz32(max));
      return (256 - safeByte) * 0x010101;
    }
  }
  return 0xffffff;
}

const transforms = new WeakMap<SoftProofTransform, {
  settings: SoftProofSettings; evaluate: ReturnType<typeof prepareIcc>;
  tintR: Uint8Array; tintG: Uint8Array; tintB: Uint8Array;
}>();

function warningTint(channel: number, alpha: number): Uint8Array {
  return Uint8Array.from({ length: 256 }, (_, value) => Math.round(value + (channel-value)*alpha));
}

function limitedProof(ink: { c: number; m: number; y: number; k: number }, maxTac: number, tac: number,
  proof: { r: number; g: number; b: number; a: number }) {
  if (tac > maxTac) {
    const scale = (maxTac - ink.k) / (ink.c + ink.m + ink.y);
    ink.c *= scale; ink.m *= scale; ink.y *= scale;
  }
  proofInk(ink, proof);
}

interface ProofCounts {
  totalOpaquePixels: number;
  outOfGamutPixels: number;
  tacExceedingPixels: number;
  maxObservedTac: number;
}

function packedReferenceProof(sr: number, sg: number, sb: number, sa: number, table: Float64Array,
  gcr: number, maxTac: number, gamutThreshold: number, gamutCutoff: number, summary: ProofCounts,
  ink: Parameters<typeof separateInk>[4], proof: Parameters<typeof proofInk>[1]): number {
  let r = sr, g = sg, b = sb;
  if (sa === 255) {
    const row = Math.max(sr, sg, sb)*257;
    ink.c = table[row+sr]; ink.m = table[row+sg]; ink.y = table[row+sb]; ink.k = table[row+256];
  } else {
    const alpha = sa / 255;
    const matte = 255 * (1-alpha);
    r = sr*alpha + matte;
    g = sg*alpha + matte;
    b = sb*alpha + matte;
    separateInk(r, g, b, gcr, ink);
  }
  const tac = ink.c + ink.m + ink.y + ink.k;
  if (tac > summary.maxObservedTac) summary.maxObservedTac = tac;
  limitedProof(ink, maxTac, tac, proof);
  const dr = r-proof.r, dg = g-proof.g, db = b-proof.b;
  const gamut = sa === 255 ? dr*dr + dg*dg + db*db > gamutCutoff
    : Math.sqrt(dr**2 + dg**2 + db**2) > gamutThreshold;
  const mask = +gamut | (+(tac > maxTac + 1e-9) << 1);
  return (mask << 24) | (proof.b << 16) | (proof.g << 8) | proof.r;
}

function renderBuiltinSpan(source: Uint32Array, display: Uint32Array, warningMask: Uint8Array,
  start: number, end: number, table: Float64Array, safeBits: number,
  gcr: number, maxTac: number, gamutThreshold: number, gamutCutoff: number, visible: number,
  summary: ProofCounts, tintR: Uint8Array, tintG: Uint8Array, tintB: Uint8Array) {
  const ink = { c: 0, m: 0, y: 0, k: 0 };
  const proof = { r: 0, g: 0, b: 0, a: 255 };
  let { totalOpaquePixels, outOfGamutPixels, tacExceedingPixels } = summary;
  totalOpaquePixels += end - start;
  const observeAllTac = summary.maxObservedTac < maxTac;
  for (let p = start; p < end; p++) {
    const pixel = source[p];
    const sa = pixel >>> 24;
    if (sa === 0) {
      display[p] = 0xffffffff;
      totalOpaquePixels--;
      continue;
    }
    const sr = pixel & 255, sg = (pixel >>> 8) & 255, sb = (pixel >>> 16) & 255;
    const weighted = 47*sg + 2*sr + sb;
    const green = ((weighted + 25)/50) | 0;
    let result: number, mask: number;
    // A safe high bit rules out TAC limiting. Exact TAC still matters
    // until the running maximum reaches the cap, or on green ties.
    if (sa === 255 && !observeAllTac && (pixel & safeBits) !== 0 &&
        weighted !== 50*green - 25) {
      const red = ((24*sr + sg + 12)/25) | 0;
      const blue = ((23*sb + 2*sg + 12)/25) | 0;
      const dr = sr-red, dg = sg-green, db = sb-blue;
      mask = +(dr*dr + dg*dg + db*db > gamutCutoff);
      result = (blue << 16) | (green << 8) | red;
    } else {
      result = packedReferenceProof(sr, sg, sb, sa, table, gcr, maxTac, gamutThreshold, gamutCutoff, summary, ink, proof);
      mask = result >>> 24;
    }
    outOfGamutPixels += mask & 1;
    tacExceedingPixels += mask >>> 1;
    warningMask[p] = mask;
    if (mask & visible) {
      result = tintR[result & 255] | (tintG[(result >>> 8) & 255] << 8) | (tintB[(result >>> 16) & 255] << 16);
    }
    display[p] = 0xff000000 | result;
  }
  summary.totalOpaquePixels = totalOpaquePixels;
  summary.outOfGamutPixels = outOfGamutPixels;
  summary.tacExceedingPixels = tacExceedingPixels;
}

export function createSoftProofTransform(input: SoftProofSettings, custom?: SoftProofIccProfile | null): SoftProofTransform {
  const settings = normalizeSoftProofSettings(input);
  const { profileId, intent } = settings;
  const evaluate = custom == null ? undefined : prepareIcc(custom, intent, CMYK_PRINT_PROFILES[profileId].maxTac);
  const target = custom == null ? 'builtin' : !evaluate ? 'builtin-fallback'
    : custom.colorSpace === 'RGB' ? 'icc-rgb' : 'icc-cmyk';
  const transform = Object.freeze({ profileId, intent, target });
  const { r, g, b, a } = settings.warningColor;
  const alpha = a / 255;
  transforms.set(transform, {
    settings, evaluate, tintR: warningTint(r, alpha), tintG: warningTint(g, alpha), tintB: warningTint(b, alpha),
  });
  return transform;
}

export function renderSoftProofRgba(source: Uint8ClampedArray, transform: SoftProofTransform, flags: SoftProofFlags): SoftProofFrame {
  const compiled = transforms.get(transform);
  if (!compiled) throw new TypeError('Invalid proof transform');
  if (source.length % 4) throw new RangeError('Incomplete RGBA pixel');
  const { settings, evaluate, tintR, tintG, tintB } = compiled;
  const { profileId, intent, gamutThreshold, simulateBlackPoint } = settings;
  const { gcr, maxTac } = CMYK_PRINT_PROFILES[profileId];
  const enabled = flags.enabled === true;
  const visible = (flags.gamutWarning === true ? 1 : 0) | (flags.tacWarning === true ? 2 : 0);
  const simulate = settings.simulatePaperWhite || intent === 'absolute-colorimetric';
  const [hiR, hiG, hiB] = simulate && enabled ? media[profileId][0] : [255,255,255];
  const [loR, loG, loB] = simulateBlackPoint ? media[profileId][1] : [0,0,0];
  // Integer proof bytes mapped through a denominator of 255 cannot land
  // on a half-integer, so hoisting the division preserves byte rounding.
  const scaleR = (hiR-loR)/255, scaleG = (hiG-loG)/255, scaleB = (hiB-loB)/255;
  const simulateMedia = enabled && (simulate || simulateBlackPoint);
  const factor = intent === 'perceptual' ? 0.92 : intent === 'saturation' ? 1.08 : 1;
  // Opaque pixels have integer squared distances. Check the nearest integer
  // with the original comparison to preserve rounding at sqrt boundaries.
  const nearestSq = Math.round(gamutThreshold * gamutThreshold);
  const gamutCutoff = Math.sqrt(nearestSq) > gamutThreshold ? nearestSq - 1 : nearestSq;
  // Packed reads and writes use the same byte order on aligned,
  // little-endian buffers with no concurrent writers.
  if (enabled && !evaluate && factor === 1 && !simulateMedia && source.length >= 4096 &&
      littleEndian && source.byteOffset % 4 === 0 && source.buffer instanceof ArrayBuffer) {
    const pixels = new Uint32Array(source.buffer, source.byteOffset, source.length / 4);
    const displayRgba = new Uint8ClampedArray(source.length);
    const display = new Uint32Array(displayRgba.buffer);
    const warningMask = new Uint8Array(pixels.length);
    const table = opaqueInk(gcr);
    const safeBits = tacSafeBits(table, maxTac);
    const summary = { totalOpaquePixels: 0, outOfGamutPixels: 0, tacExceedingPixels: 0, maxObservedTac: 0 };
    // Repeated span calls let the hot loop optimize during the first frame.
    const spanSize = 1024;
    for (let start = 0; start < pixels.length; start += spanSize) {
      const end = Math.min(start + spanSize, pixels.length);
      renderBuiltinSpan(pixels, display, warningMask, start, end, table, safeBits, gcr, maxTac,
        gamutThreshold, gamutCutoff, visible, summary, tintR, tintG, tintB);
    }
    return { displayRgba, warningMask, summary: {
      ...summary,
      outOfGamutRatio: summary.totalOpaquePixels ? summary.outOfGamutPixels / summary.totalOpaquePixels : 0,
    } };
  }
  const tacThreshold = maxTac + 1e-9;
  const iccCmyk = transform.target === 'icc-cmyk';
  const displayRgba = new Uint8ClampedArray(source.length);
  const warningMask = new Uint8Array(source.length / 4);
  const table = !evaluate && source.length >= 4096 ? opaqueInk(gcr) : undefined;
  const ink = { c: 0, m: 0, y: 0, k: 0 };
  const proof = { r: 0, g: 0, b: 0, a: 255 };
  const icc = [0,0,0,0];
  let totalOpaquePixels = 0, outOfGamutPixels = 0, tacExceedingPixels = 0, maxObservedTac = 0;
  for (let i = 0, p = 0; i < source.length; i += 4, p++) {
    displayRgba[i+3] = 255;
    const sa = source[i+3];
    if (sa === 0) {
      displayRgba[i] = hiR;
      displayRgba[i+1] = hiG;
      displayRgba[i+2] = hiB;
      continue;
    }
    const sr = source[i], sg = source[i+1], sb = source[i+2];
    const opaque = sa === 255;
    let r = sr, g = sg, b = sb;
    if (!opaque) {
      const alpha = sa / 255;
      const matte = 255 * (1-alpha);
      r = r*alpha + matte;
      g = g*alpha + matte;
      b = b*alpha + matte;
    }
    let tac = 0, red: number, green: number, blue: number;
    // Without limiting, cancelling (1-K) gives weighted sums of the
    // source bytes. Only green can land on a half-integer. Evaluate ties
    // through the reference path to preserve floating-point rounding.
    const weighted = 47*sg + 2*sr + sb;
    if (opaque && table) {
      const row = Math.max(sr, sg, sb)*257;
      tac = table[row+sr] + table[row+sg] + table[row+sb] + table[row+256];
    }
    if (opaque && table && tac <= maxTac && weighted % 50 !== 25) {
      red = ((24*sr + sg + 12)/25) | 0;
      green = ((weighted + 25)/50) | 0;
      blue = ((23*sb + 2*sg + 12)/25) | 0;
    } else if (evaluate) {
      evaluate(r, g, b, icc);
      red = icc[0]; green = icc[1]; blue = icc[2];
      if (iccCmyk) tac = icc[3];
      else {
        separateInk(r, g, b, gcr, ink);
        tac = ink.c + ink.m + ink.y + ink.k;
      }
    } else {
      separateInk(r, g, b, gcr, ink);
      tac = ink.c + ink.m + ink.y + ink.k;
      limitedProof(ink, maxTac, tac, proof);
      red = proof.r; green = proof.g; blue = proof.b;
    }
    if (!evaluate && factor !== 1) {
      const l = 0.2126*red + 0.7152*green + 0.0722*blue;
      red = Math.max(0, Math.min(255, Math.round(l + factor*(red-l))));
      green = Math.max(0, Math.min(255, Math.round(l + factor*(green-l))));
      blue = Math.max(0, Math.min(255, Math.round(l + factor*(blue-l))));
    }
    const dr = r-red, dg = g-green, db = b-blue;
    const gamut = opaque ? dr*dr + dg*dg + db*db > gamutCutoff
      : Math.sqrt(dr**2 + dg**2 + db**2) > gamutThreshold;
    if (iccCmyk && !Number.isFinite(tac)) tac = 0;
    const over = tac > tacThreshold;
    totalOpaquePixels++;
    outOfGamutPixels += +gamut;
    tacExceedingPixels += +over;
    if (tac > maxObservedTac) maxObservedTac = tac;
    const mask = +gamut | (+over << 1);
    warningMask[p] = mask;
    if (!enabled) {
      red = Math.round(r); green = Math.round(g); blue = Math.round(b);
    } else if (simulateMedia) {
      red = Math.round(loR + red*scaleR);
      green = Math.round(loG + green*scaleG);
      blue = Math.round(loB + blue*scaleB);
    }
    if (mask & visible) {
      red = tintR[red];
      green = tintG[green];
      blue = tintB[blue];
    }
    displayRgba[i] = red;
    displayRgba[i+1] = green;
    displayRgba[i+2] = blue;
  }
  return { displayRgba, warningMask, summary: {
    outOfGamutPixels, tacExceedingPixels, totalOpaquePixels, maxObservedTac,
    outOfGamutRatio: totalOpaquePixels ? outOfGamutPixels / totalOpaquePixels : 0,
  } };
}
