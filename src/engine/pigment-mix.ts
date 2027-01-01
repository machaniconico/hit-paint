/**
 * Phase C: Advanced Brush Physics
 * 1. Perceptual Subtractive Pigment Mixing (Kubelka-Munk / RYB-inspired: Blue + Yellow -> Green)
 * 2. Non-Destructive Watercolor Edge Effect (水彩境界)
 * 3. Continuous Ribbon Brush Renderer (リボンブラシ: arc-length + normal warped pattern strip)
 * Zero DOM dependencies (headless-safe).
 */
import { clamp01 } from '../core/pixel-utils';
import type { PointerSample, RGBA, RibbonTexture } from '../types';

export interface PigmentMixOptions {
  /** Paint load 0..1 (higher = stronger foreground color). */
  readonly amountOfPaint?: number;
  /** Pigment density 0..1. */
  readonly densityOfPaint?: number;
  /** How much underlying canvas color stretches along stroke 0..1. */
  readonly colorStretch?: number;
}

function srgbToLinear(c: number): number {
  const n = clamp01(c / 255);
  return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
}

function linearToSrgbByte(l: number): number {
  const n = clamp01(l);
  const s = n <= 0.0031308 ? 12.92 * n : 1.055 * Math.pow(n, 1 / 2.4) - 0.055;
  return Math.round(clamp01(s) * 255);
}

/** sRGB バイトから HSV の色相(度)・彩度・明度を求める。 */
function hsv(c: RGBA): { h: number; s: number; v: number } {
  const r = clamp01(c.r / 255);
  const g = clamp01(c.g / 255);
  const b = clamp01(c.b / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d > 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
    if (h < 0) h += 360;
  }
  return { h, s: max > 0 ? d / max : 0, v: max };
}

/** 青系(色相 190..260°)かつ十分な彩度・明度か。 */
function isBluePigment(c: { h: number; s: number; v: number }): boolean {
  return c.h >= 190 && c.h <= 260 && c.s >= 0.35 && c.v >= 0.2;
}

/** 黄系(色相 40..75°)かつ十分な彩度・明度か。 */
function isYellowPigment(c: { h: number; s: number; v: number }): boolean {
  return c.h >= 40 && c.h <= 75 && c.s >= 0.35 && c.v >= 0.2;
}

/**
 * 前景絵具の混合重み(0..1)。t × 絵具量 × 絵具濃度 × (1 - 色延び × 0.5)。
 * 既定(量 1・濃度 1・色延び 0)では重み = t となり、t=0 で背景・t=1 で前景そのものになる。
 */
export function pigmentWeight(t: number, opts: PigmentMixOptions = {}): number {
  const finite = (v: number | undefined, d: number) => (v === undefined || !Number.isFinite(v) ? d : clamp01(v));
  return clamp01(
    finite(t, 0)
      * finite(opts.amountOfPaint, 1)
      * finite(opts.densityOfPaint, 1)
      * (1 - finite(opts.colorStretch, 0) * 0.5),
  );
}

/**
 * Perceptual subtractive pigment mixing (Kubelka-Munk reflectance approximation).
 * 反射率の幾何平均で減法混色し、青×黄(彩度・色相条件を満たす場合のみ)は緑方向へ補正する。
 * - 重み 0 では背景色、重み 1 では前景色をそのまま返す(端点の恒等性)。
 * - 同色同士の混合は元の色を保つ(白+白は白)。
 * - amountOfPaint / densityOfPaint が 0 なら背景を保持する。
 */
export function mixPigmentRgb(
  fg: RGBA,
  bg: RGBA,
  t: number,
  opts: PigmentMixOptions = {},
): RGBA {
  const wFg = pigmentWeight(t, opts);
  const wBg = 1 - wFg;
  const alpha = Math.round(fg.a * wFg + bg.a * wBg);
  if (wFg <= 0) return { r: bg.r, g: bg.g, b: bg.b, a: bg.a };
  if (wFg >= 1) return { r: fg.r, g: fg.g, b: fg.b, a: fg.a };
  if (fg.r === bg.r && fg.g === bg.g && fg.b === bg.b) return { r: fg.r, g: fg.g, b: fg.b, a: alpha };

  const eps = 0.002;
  const r1 = Math.max(eps, srgbToLinear(fg.r));
  const g1 = Math.max(eps, srgbToLinear(fg.g));
  const b1 = Math.max(eps, srgbToLinear(fg.b));

  const r2 = Math.max(eps, srgbToLinear(bg.r));
  const g2 = Math.max(eps, srgbToLinear(bg.g));
  const b2 = Math.max(eps, srgbToLinear(bg.b));

  // 反射率の幾何ブレンド(減法混色近似)
  const mixChannel = (c1: number, c2: number) => Math.pow(c1, wFg) * Math.pow(c2, wBg);
  let r = mixChannel(r1, r2);
  let g = mixChannel(g1, g2);
  let b = mixChannel(b1, b2);

  // 青×黄の分光重なり補正: 一方が青系・他方が黄系で、どちらも十分に鮮やかな時だけ緑を持ち上げる。
  const hf = hsv(fg);
  const hb = hsv(bg);
  if ((isBluePigment(hf) && isYellowPigment(hb)) || (isYellowPigment(hf) && isBluePigment(hb))) {
    const lift = 4 * wFg * wBg * 0.45 * Math.min(hf.s, hb.s);
    g = clamp01(g + lift);
    r = clamp01(r * (1 - lift * 0.35));
    b = clamp01(b * (1 - lift * 0.25));
  }

  return {
    r: linearToSrgbByte(r),
    g: linearToSrgbByte(g),
    b: linearToSrgbByte(b),
    a: alpha,
  };
}

export interface WatercolorEdgeOptions {
  /** Rim detection radius in px (1..10, default 2). */
  readonly rangePx?: number;
  /** Edge darkening strength 0..1 (default 0.35). */
  readonly darkness?: number;
  /** Alpha opacity boost on the rim 0..1 (default 0.2). */
  readonly opacityBoost?: number;
}

/**
 * CSP-style Watercolor Edge (水彩境界):
 * Darkens and subtly saturates pixels near transparent/semi-transparent boundaries
 * while leaving interior solid pixels untouched.
 */
export function applyWatercolorEdge(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  opts: WatercolorEdgeOptions = {},
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(src);
  // 寸法は有限な正の整数、配列長は width*height*4 と一致する時だけ処理する(不正なら無変更のコピー)。
  if (
    !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0
    || src.length !== width * height * 4
  ) return out;
  const range = Math.max(1, Math.min(10, Math.round(opts.rangePx ?? 2)));
  const darkness = clamp01(opts.darkness ?? 0.35);
  const opacityBoost = clamp01(opts.opacityBoost ?? 0.2);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const a = src[idx + 3];
      if (a === 0) continue;

      let minNeighborA = a;
      for (let dy = -range; dy <= range; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) {
          minNeighborA = 0;
          break;
        }
        for (let dx = -range; dx <= range; dx += 1) {
          if (dx * dx + dy * dy > range * range) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= width) {
            minNeighborA = 0;
            break;
          }
          const na = src[(ny * width + nx) * 4 + 3];
          if (na < minNeighborA) minNeighborA = na;
        }
        if (minNeighborA === 0) break;
      }

      const edgeFactor = (a - minNeighborA) / 255;
      if (edgeFactor <= 0.01) continue;

      const darken = 1 - darkness * edgeFactor;
      out[idx] = Math.round(src[idx] * darken);
      out[idx + 1] = Math.round(src[idx + 1] * darken);
      out[idx + 2] = Math.round(src[idx + 2] * darken);
      out[idx + 3] = Math.min(255, Math.round(a + 255 * opacityBoost * edgeFactor));
    }
  }
  return out;
}

export type { RibbonTexture } from '../types';

type Point = { x: number; y: number };
interface RibbonSegment {
  a: Point;
  b: Point;
  length: number;
  arc: number;
  start: number;
  end: number;
  repeat: number;
  flip?: boolean;
  legacyWidth?: number;
  canonical?: { a: Point; b: Point; toCanonical: (px: number, py: number) => Point };
}

export function ribbonOffset(texture: RibbonTexture, s: number, repeat: number,
  v: number, half: number, legacyWidth?: number) {
  if (legacyWidth) {
    const x = Math.floor((s / repeat) * texture.width) % texture.width;
    const normal = (v + half) / legacyWidth;
    return (Math.min(texture.height - 1, Math.floor(normal * texture.height)) * texture.width + x) * 4;
  }
  // Rotation can put an exact texel boundary just below its integer index.
  const x = Math.floor((s / repeat) * texture.width + 1e-9) % texture.width;
  const normal = clamp01(0.5 + v / (2 * half));
  return (Math.min(texture.height - 1, Math.floor(normal * texture.height + 1e-9)) * texture.width + x) * 4;
}

export function visitRibbonSegment(width: number, height: number, segment: RibbonSegment,
  texture: RibbonTexture, visit: (index: number, s: number, t: number, offset: number) => void, eps = 0) {
  const { a, b, length, arc, start, end, repeat, flip, legacyWidth } = segment;
  const canonical = legacyWidth ? undefined : segment.canonical;
  const tx = (b.x - a.x) / length;
  const ty = (b.y - a.y) / length;
  const ctx = canonical ? (canonical.b.x - canonical.a.x) / length : tx;
  const cty = canonical ? (canonical.b.y - canonical.a.y) / length : ty;
  const origin = canonical?.a ?? a;
  const flipNormal = !canonical && flip;
  const radius = Math.max(start, end);
  const margin = canonical ? 1 : 0;
  const left = Math.max(0, Math.floor(Math.min(a.x, b.x) - radius - margin));
  const right = Math.min(width - 1, Math.ceil(Math.max(a.x, b.x) + radius + margin));
  const top = Math.max(0, Math.floor(Math.min(a.y, b.y) - radius - margin));
  const bottom = Math.min(height - 1, Math.ceil(Math.max(a.y, b.y) + radius + margin));
  const slope = (end - start) / length;
  // Pad the clip limits before dividing by coefficients that may be close to zero.
  const clipEps = canonical
    ? eps + 8 * Number.EPSILON * Math.max(width, height, Math.abs(a.x), Math.abs(a.y), Math.abs(b.x), Math.abs(b.y))
      * (1 + (length + 2 * radius + 4) / length)
    : eps;
  // Clamping the projection at either end can widen the tapered side by |slope| * eps.
  const sidePad = clipEps * (1 + Math.abs(slope));
  for (let y = top; y <= bottom; y++) {
    const ry = y + 0.5 - a.y;
    let lo = left, hi = right;
    // Intersect k * rx <= limit for both butt ends and tapered sides.
    // Round outwards and retain the original center test at the boundary.
    function clip(k: number, limit: number) {
      const bound = a.x - 0.5 + limit / k;
      if (k > 0) hi = Math.min(hi, Math.ceil(bound) + 1);
      if (k < 0) lo = Math.max(lo, Math.floor(bound) - 1);
    }
    if (!legacyWidth) {
      clip(-tx, ry * ty + clipEps);
      clip(tx, length - ry * ty + clipEps);
      clip(-ty - slope * tx, start + ry * (slope * ty - tx) + sidePad);
      clip(ty - slope * tx, start + ry * (slope * ty + tx) + sidePad);
    }
    for (let x = lo; x <= hi; x++) {
      const point = canonical?.toCanonical(x + 0.5, y + 0.5);
      const rx = (point?.x ?? x + 0.5) - origin.x;
      const dy = point ? point.y - origin.y : ry;
      const projection = rx * ctx + dy * cty;
      if (projection < -eps || projection > length + eps) continue;
      const u = eps ? Math.max(0, Math.min(length, projection)) : projection;
      const v = rx * -cty + dy * ctx;
      const t = u / length;
      const half = start + (end - start) * t;
      if (Math.abs(v) > half + eps) continue;
      visit(y * width + x, arc + u, t, ribbonOffset(texture, arc + u, repeat, flipNormal ? -v : v, half, legacyWidth));
    }
  }
}

/**
 * Continuous Ribbon Brush Renderer (リボンブラシ):
 * 繰り返し RGBA パターンをストロークの弧長(u)と法線方向(v)に沿って貼り付ける。
 * - 被覆画素ごとにテクスチャを 1 度だけ取得・合成し、同一画素への多重重ね塗り(α蓄積)を防ぐ。
 * - キャンバス寸法・配列長・テクスチャ寸法・リボン幅・線分長が有限でなければ描かない。
 * - 各線分の走査はキャンバス内の外接矩形に限るので、長い線分でも走査量は有界。
 */
export function renderRibbonStroke(
  target: Uint8ClampedArray,
  canvasWidth: number,
  canvasHeight: number,
  samples: readonly PointerSample[],
  texture: RibbonTexture,
  ribbonWidthPx: number,
): void {
  const tw = texture.width;
  const th = texture.height;
  if (
    samples.length < 2
    || !Number.isInteger(canvasWidth) || !Number.isInteger(canvasHeight) || canvasWidth <= 0 || canvasHeight <= 0
    || target.length < canvasWidth * canvasHeight * 4
    || !Number.isInteger(tw) || !Number.isInteger(th) || tw <= 0 || th <= 0
    || texture.pixels.length < tw * th * 4
    || !Number.isFinite(ribbonWidthPx) || ribbonWidthPx <= 0
  ) return;

  const halfW = ribbonWidthPx / 2;
  const painted = new Uint8Array(canvasWidth * canvasHeight);
  let arcLen = 0;

  for (let i = 0; i < samples.length - 1; i += 1) {
    const a = samples[i];
    const b = samples[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const segLen = Math.hypot(dx, dy);
    if (!Number.isFinite(segLen) || segLen < 1e-4) continue;

    visitRibbonSegment(canvasWidth, canvasHeight, {
      a, b, length: segLen, arc: arcLen, start: halfW, end: halfW,
      repeat: Math.max(1, ribbonWidthPx), legacyWidth: ribbonWidthPx,
    }, texture, (p, _s, _t, ti) => {
      if (painted[p]) return;
      painted[p] = 1;
      const sa = texture.pixels[ti + 3] / 255;
      if (sa <= 0) return;

      const di = p * 4;
      const da = target[di + 3] / 255;
      const oa = sa + da * (1 - sa);
      target[di] = Math.round((texture.pixels[ti] * sa + target[di] * da * (1 - sa)) / oa);
      target[di + 1] = Math.round((texture.pixels[ti + 1] * sa + target[di + 1] * da * (1 - sa)) / oa);
      target[di + 2] = Math.round((texture.pixels[ti + 2] * sa + target[di + 2] * da * (1 - sa)) / oa);
      target[di + 3] = Math.round(oa * 255);
    });

    arcLen += segLen;
  }
}
