/** 塗りアシスト: 描画色から影・光・配色の候補を導く純関数。色相回転と明度操作は HSL で行う。 */
import type { RGBA } from '../types';
import { clamp8, hsvToRgb, rgbaToHex, rgbToHsv } from './color';

export type AssistColorChip = {
  readonly id: string;
  readonly label: string;
  readonly color: RGBA;
  readonly hex: string;
};

export type PaintingAssistSuggestions = {
  readonly shading: readonly AssistColorChip[];
  readonly harmony: readonly AssistColorChip[];
};

/** 影は青紫、光は暖かい黄へ色相を寄せる。 */
const COOL_HUE = 245;
const WARM_HUE = 50;

type Hsl = { h: number; s: number; l: number };

const clamp = (n: number, min: number, max: number): number => Math.min(Math.max(n, min), max);

const channel = (n: number, fallback: number): number => (Number.isNaN(n) ? fallback : clamp8(n));

const sanitize = ({ r, g, b, a }: RGBA): RGBA => ({
  r: channel(r, 0),
  g: channel(g, 0),
  b: channel(b, 0),
  a: channel(a, 255),
});

function hslToRgb({ h, s, l }: Hsl): { r: number; g: number; b: number } {
  const v = l + s * Math.min(l, 1 - l);
  return hsvToRgb({ h, s: v === 0 ? 0 : 2 * (1 - l / v), v });
}

/** 短い方の弧を通って target へ最大 amount 度だけ寄せる(行き過ぎない)。 */
const toward = (h: number, target: number, amount: number): number => {
  const delta = ((target - h + 540) % 360) - 180;
  return h + Math.sign(delta) * Math.min(Math.abs(delta), amount);
};

/** 明度によらず RGB の振れ幅(chroma)が一定になる、控えめな色味。無彩色の候補に使う。 */
const tint = (h: number, chroma: number, l: number): Hsl => {
  const span = 1 - Math.abs(2 * l - 1);
  return { h, s: span > 0 ? Math.min(1, chroma / span) : 0, l };
};

export function computePaintingAssistColors(primary: RGBA, secondary: RGBA): PaintingAssistSuggestions {
  const base = sanitize(primary);
  const other = sanitize(secondary);
  const { h } = rgbToHsv(base);
  const max = Math.max(base.r, base.g, base.b) / 255;
  const min = Math.min(base.r, base.g, base.b) / 255;
  const chroma = max - min;
  const l = (max + min) / 2;
  const rawS = chroma === 0 ? 0 : Math.min(1, chroma / (1 - Math.abs(2 * l - 1)));
  // HSL の彩度は白・黒の近くで 1 に跳ねるので、chroma で頭打ちにする。
  const s = Math.min(rawS, chroma * 2.5);
  // s 0.05 以下は無彩色の候補、0.15 以上は色相ベース。間は混ぜて色が急に飛ばないようにする。
  const weight = clamp((s - 0.05) / 0.1, 0, 1);

  const chip = (id: string, label: string, color: RGBA): AssistColorChip => ({
    id, label, color, hex: rgbaToHex(color),
  });
  const suggest = (id: string, label: string, chromatic: Hsl, neutral: Hsl): AssistColorChip => {
    const from = hslToRgb(neutral);
    const to = hslToRgb({ ...chromatic, s: clamp(chromatic.s, 0, 1) });
    const mix = (a: number, b: number) => clamp8(a + (b - a) * weight);
    return chip(id, label, { r: mix(from.r, to.r), g: mix(from.g, to.g), b: mix(from.b, to.b), a: base.a });
  };

  // 影は黒つぶれ、光は白飛びしない範囲に収める。
  const deepL = Math.max(l - 0.28, 0.05);
  const softL = Math.max(l - 0.14, 0.08);
  const lightL = Math.min(l + 0.14, 0.95);
  const brightL = Math.min(l + 0.28, 0.975);
  const bounceL = l + (0.55 - l) * 0.5;

  const shading = [
    suggest('deep-shadow', '深影',
      { h: toward(h, COOL_HUE, 22), s: s + 0.12, l: deepL }, tint(COOL_HUE, 0.07, deepL)),
    suggest('soft-shadow', '薄影',
      { h: toward(h, COOL_HUE, 12), s: s + 0.06, l: softL }, tint(COOL_HUE, 0.05, softL)),
    suggest('bounce-light', '反射光',
      { h: h + 160, s: clamp(s, 0.22, 0.42), l: bounceL }, tint(210, 0.08, bounceL)),
    suggest('soft-highlight', '光・弱',
      { h: toward(h, WARM_HUE, 10), s: s - 0.06, l: lightL }, tint(WARM_HUE, 0.05, lightL)),
    suggest('strong-highlight', '光・強',
      { h: toward(h, WARM_HUE, 18), s: s - 0.14, l: brightL }, tint(WARM_HUE, 0.05, brightL)),
    chip('midtone', '中間色', {
      r: clamp8((base.r + other.r) / 2),
      g: clamp8((base.g + other.g) / 2),
      b: clamp8((base.b + other.b) / 2),
      a: base.a,
    }),
  ];

  const sideL = clamp(l, 0.12, 0.9);
  const rotate = (id: string, label: string, degrees: number, neutral: Hsl) =>
    suggest(id, label, { h: h + degrees, s: rawS, l }, neutral);

  const harmony = [
    rotate('analogous-minus', '類似−', -30, tint(215, 0.06, sideL)),
    rotate('analogous-plus', '類似＋', 30, tint(35, 0.06, sideL)),
    rotate('complementary', '補色', 180, l > 0.5 ? tint(235, 0.06, 0.22) : tint(45, 0.06, 0.82)),
    rotate('split-1', '対比1', 150, { h: 205, s: 0.38, l: 0.55 }),
    rotate('split-2', '対比2', 210, { h: 28, s: 0.45, l: 0.58 }),
    rotate('triadic', '三色', 120, { h: 275, s: 0.28, l: 0.56 }),
  ];

  return { shading, harmony };
}
