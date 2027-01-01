import { clamp01 } from '../core/pixel-utils';
import type {
  BrushSettings,
  MultiTipSettings,
  PaperTextureSettings,
  RibbonBrushSettings,
  TipAlpha,
} from '../types';

function record(v: unknown): v is Record<string, unknown> {
  return (
    !!v &&
    typeof v === 'object' &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
  );
}
function dimension(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= 1024;
}
function finite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function mask(v: unknown): TipAlpha | undefined {
  if (!record(v)) return;
  const { width, height, data } = v;
  if (
    !dimension(width) ||
    !dimension(height) ||
    !(data instanceof Float32Array) ||
    data.constructor !== Float32Array ||
    data.length !== width * height
  )
    return;
  let copy: Float32Array | undefined;
  for (let i = 0; i < data.length; i++) {
    const a = data[i];
    if (!Number.isFinite(a)) return;
    if (a < 0 || a > 1) (copy ??= data.slice())[i] = clamp01(a);
  }
  return copy ? { width, height, data: copy } : (v as unknown as TipAlpha);
}

export type Ribbon = RibbonBrushSettings & Required<Pick<RibbonBrushSettings, 'colorMode'>>;
export function normalizeRibbon(raw: unknown): Ribbon | null | undefined {
  if (raw === null) return null;
  if (!record(raw) || !record(raw.texture)) return;
  const { width, height, pixels } = raw.texture;
  const { colorMode = 'rgba' } = raw;
  if (
    !dimension(width) ||
    !dimension(height) ||
    !(pixels instanceof Uint8ClampedArray) ||
    pixels.constructor !== Uint8ClampedArray ||
    pixels.length !== width * height * 4 ||
    (colorMode !== 'rgba' && colorMode !== 'alpha')
  )
    return;
  const repeatPx = finite(raw.repeatPx) ? Math.max(1, Math.min(4096, raw.repeatPx)) : undefined;
  const settings = raw as unknown as Ribbon;
  return colorMode === raw.colorMode && repeatPx === raw.repeatPx
    ? settings
    : { ...settings, colorMode, repeatPx };
}

export function normalizePaperTexture(raw: unknown): Required<PaperTextureSettings> | null | undefined {
  if (raw === null) return null;
  if (!record(raw) || (raw.mode !== 'multiply' && raw.mode !== 'height-compare')) return;
  const tip = mask(raw);
  if (!tip) return;
  const scale = finite(raw.scale) ? Math.max(1 / 16, Math.min(64, raw.scale)) : 1;
  const strength = finite(raw.strength) ? clamp01(raw.strength) : 1;
  const invert = raw.invert === true;
  if (tip.data === raw.data && scale === raw.scale && strength === raw.strength && invert === raw.invert)
    return raw as unknown as Required<PaperTextureSettings>;
  return { ...tip, mode: raw.mode, scale, strength, invert };
}

export function normalizeMultiTip(raw: unknown): Required<MultiTipSettings> | null | undefined {
  if (raw === null) return null;
  if (!record(raw) || !Array.isArray(raw.tips)) return;
  const { mode, tips } = raw;
  if (mode !== 'random' && mode !== 'cycle' && mode !== 'pressure') return;
  const seed = finite(raw.seed) ? Math.trunc(raw.seed) >>> 0 : 1;
  const valid: TipAlpha[] = [];
  const seen = new Map<unknown, TipAlpha | undefined>();
  for (const item of tips.slice(0, 16)) {
    if (!seen.has(item)) seen.set(item, mask(item));
    const tip = seen.get(item);
    if (tip) valid.push(tip);
  }
  if (!valid.length) return;
  const same = valid.length === tips.length && valid.every((t, i) => t === tips[i]);
  if (same && Object.is(seed, raw.seed)) return raw as unknown as Required<MultiTipSettings>;
  return { mode, seed, tips: same ? tips : valid };
}

export function normalizeDual(raw: unknown): NonNullable<BrushSettings['dualBrush']> | undefined {
  if (!record(raw) || !finite(raw.strength) || raw.strength <= 0) return;
  const { mode } = raw;
  if (mode !== 'multiply' && mode !== 'subtract' && mode !== 'min' && mode !== 'screen') return;
  const tip = mask({ width: raw.secondaryWidth, height: raw.secondaryHeight, data: raw.secondary });
  if (tip)
    return {
      secondary: tip.data,
      secondaryWidth: tip.width,
      secondaryHeight: tip.height,
      mode,
      strength: clamp01(raw.strength),
    };
}

export function texturePatch(raw: object, reset = false): Partial<BrushSettings> {
  const patch: Partial<BrushSettings> = {};
  if ('ribbon' in raw) patch.ribbon = normalizeRibbon(raw.ribbon);
  else if (reset) patch.ribbon = undefined;
  if ('paperTexture' in raw) patch.paperTexture = normalizePaperTexture(raw.paperTexture);
  else if (reset) patch.paperTexture = undefined;
  if ('multiTip' in raw) patch.multiTip = normalizeMultiTip(raw.multiTip);
  else if (reset) patch.multiTip = undefined;
  return patch;
}
