/**
 * Phase B: CSP-class Sub-Tool Hierarchy & Preset Catalog.
 * Pure headless data & helpers (zero DOM dependencies).
 */
import { texturePatch } from './normalize-brush-textures';
import { normalizeWatercolor } from './watercolor';
import { DEFAULT_BRUSH, type BrushSettings, type ToolId } from '../types';
import { makeTexturedTip } from './brush-texture';

export type SubToolCategory = 'pen' | 'pencil' | 'brush' | 'airbrush' | 'eraser' | 'custom';

export interface SubToolPreset {
  readonly id: string;
  readonly category: SubToolCategory;
  readonly name: string;
  readonly tool: ToolId;
  readonly settings: Partial<BrushSettings>;
}

export const SUB_TOOL_CATEGORIES: ReadonlyArray<{ id: SubToolCategory; label: string }> = [
  { id: 'pen', label: 'ペン' },
  { id: 'pencil', label: '鉛筆' },
  { id: 'brush', label: '筆・水彩' },
  { id: 'airbrush', label: 'エアブラシ' },
  { id: 'eraser', label: '消しゴム' },
  { id: 'custom', label: 'カスタム/.sut' },
];

/** チップの中心を原点とする -1..1 の座標で、各画素の被覆を生成する。 */
function makeTip(width: number, height: number, alphaAt: (x: number, y: number, index: number) => number) {
  const data = Float32Array.from({ length: width * height }, (_, index) => {
    const x = ((index % width + 0.5) / width) * 2 - 1;
    const y = ((Math.floor(index / width) + 0.5) / height) * 2 - 1;
    return Math.max(0, Math.min(1, alphaAt(x, y, index)));
  });
  return { width, height, data };
}

function tipGrain(index: number): number {
  const hash = Math.imul(index ^ 0x9e3779b9, 0x45d9f3b);
  return ((hash ^ (hash >>> 16)) & 255) / 255;
}

const standardTools: readonly SubToolPreset[] = [
  // Pen
  {
    id: 'csp-gpen',
    category: 'pen',
    name: 'Gペン',
    tool: 'brush',
    settings: {
      size: 12,
      hardness: 0.96,
      opacity: 1,
      flow: 1,
      spacing: 0.08,
      pressureSize: true,
      pressureOpacity: false,
      stabilizer: 35,
      postCorrection: 25,
      shape: 'round',
    },
  },
  {
    id: 'csp-marupen',
    category: 'pen',
    name: '丸ペン',
    tool: 'brush',
    settings: {
      size: 6,
      hardness: 0.98,
      opacity: 1,
      flow: 1,
      spacing: 0.07,
      pressureSize: true,
      pressureOpacity: false,
      stabilizer: 40,
      postCorrection: 30,
      shape: 'round',
    },
  },
  {
    id: 'csp-turnip',
    category: 'pen',
    name: 'カブラペン',
    tool: 'brush',
    settings: {
      size: 10,
      hardness: 0.95,
      opacity: 1,
      flow: 1,
      spacing: 0.08,
      pressureSize: true,
      pressureOpacity: false,
      stabilizer: 25,
      postCorrection: 15,
      shape: 'round',
    },
  },
  {
    id: 'csp-millipen',
    category: 'pen',
    name: 'ミリペン',
    tool: 'brush',
    settings: {
      size: 5,
      hardness: 1,
      opacity: 1,
      flow: 1,
      spacing: 0.08,
      pressureSize: false,
      pressureOpacity: false,
      stabilizer: 20,
      postCorrection: 20,
      shape: 'round',
    },
  },
  {
    id: 'csp-real-gpen',
    category: 'pen',
    name: 'リアルGペン',
    tool: 'brush',
    settings: {
      size: 11,
      spacing: 0.15,
      pressureOpacity: false,
      stabilizer: 20,
      taper: { inLength: 5, outLength: 14 },
      tip: makeTip(24, 24, (x, y, i) => Math.min(1, (1 - Math.hypot(x, y)) * 5) * (0.8 + 0.2 * tipGrain(i))),
    },
  },
  {
    id: 'csp-school-pen',
    category: 'pen',
    name: 'スクールペン',
    tool: 'brush',
    settings: {
      size: 3,
      hardness: 1,
      spacing: 0.06,
      pressureSize: false,
      pressureOpacity: false,
      stabilizer: 65,
      postCorrection: 60,
    },
  },
  {
    id: 'csp-fude-pen',
    category: 'pen',
    name: '筆ペン',
    tool: 'brush',
    settings: {
      size: 34,
      hardness: 0.91,
      shape: 'round',
      spacing: 0.1,
      stabilizer: 18,
      taper: { inLength: 12, outLength: 30 },
    },
  },
  // Pencil
  {
    id: 'csp-dark-pencil',
    category: 'pencil',
    name: '濃い鉛筆',
    tool: 'brush',
    settings: {
      size: 14,
      hardness: 0.55,
      opacity: 0.85,
      flow: 0.65,
      spacing: 0.14,
      pressureSize: true,
      pressureOpacity: true,
      stabilizer: 15,
      shape: 'soft',
    },
  },
  {
    id: 'csp-mech-pencil',
    category: 'pencil',
    name: 'シャープペン',
    tool: 'brush',
    settings: {
      size: 4,
      hardness: 0.85,
      opacity: 0.9,
      flow: 0.8,
      spacing: 0.1,
      pressureSize: false,
      pressureOpacity: true,
      stabilizer: 15,
      shape: 'round',
    },
  },
  {
    id: 'csp-sketch-pencil',
    category: 'pencil',
    name: 'デッサン鉛筆',
    tool: 'brush',
    settings: {
      size: 19,
      opacity: 0.78,
      flow: 0.75,
      spacing: 0.18,
      tip: makeTip(32, 17, (x, y, i) => Math.min(1, (1 - Math.hypot(x, y)) * 3) * (0.2 + 0.8 * tipGrain(i))),
      tipAngle: -Math.PI / 5,
    },
  },
  {
    id: 'csp-charcoal',
    category: 'pencil',
    name: '木炭',
    tool: 'brush',
    settings: {
      size: 20,
      opacity: 0.88,
      flow: 0.82,
      spacing: 0.38,
      tip: makeTip(16, 16, (x, y, i) => Math.min(1, (1 - Math.hypot(x, y)) * 4) * tipGrain(i) ** 3),
      tipScatter: 7,
      tipScatterDensity: 4,
      tipAngleJitter: Math.PI / 3,
    },
  },
  {
    id: 'csp-pastel',
    category: 'pencil',
    name: 'パステル',
    tool: 'brush',
    settings: {
      size: 42,
      opacity: 0.42,
      flow: 0.82,
      spacing: 0.22,
      tip: makeTip(32, 28, (x, y, i) => Math.max(0, 1 - Math.hypot(x, y)) ** 1.5 * (0.55 + 0.45 * tipGrain(i))),
    },
  },
  // Brush / Watercolor
  {
    id: 'csp-opaque-wc',
    category: 'brush',
    name: '不透明水彩',
    tool: 'brush',
    settings: {
      size: 28,
      hardness: 0.65,
      opacity: 0.9,
      flow: 0.75,
      spacing: 0.12,
      pressureSize: true,
      pressureOpacity: true,
      stabilizer: 10,
      shape: 'soft',
      waterColor: true,
    },
  },
  {
    id: 'csp-transparent-wc',
    category: 'brush',
    name: '透明水彩',
    tool: 'brush',
    settings: {
      size: 36,
      hardness: 0.4,
      opacity: 0.55,
      flow: 0.45,
      spacing: 0.12,
      pressureSize: true,
      pressureOpacity: true,
      stabilizer: 10,
      shape: 'soft',
      waterColor: true,
    },
  },
  {
    id: 'csp-oil-flat',
    category: 'brush',
    name: '油彩平筆',
    tool: 'brush',
    settings: {
      size: 32,
      hardness: 0.82,
      opacity: 1,
      flow: 0.9,
      spacing: 0.1,
      pressureSize: true,
      pressureOpacity: false,
      stabilizer: 10,
      shape: 'round',
      waterColor: true,
    },
  },
  {
    id: 'csp-impasto-round',
    category: 'brush',
    name: '厚塗り丸筆',
    tool: 'brush',
    settings: {
      size: 44,
      shape: 'round',
      hardness: 0.95,
      spacing: 0.065,
      pressureOpacity: false,
      waterColor: true,
    },
  },
  {
    id: 'csp-marker',
    category: 'brush',
    name: 'マーカー',
    tool: 'brush',
    settings: {
      size: 25,
      opacity: 0.71,
      spacing: 0.04,
      pressureSize: false,
      pressureOpacity: false,
      tip: makeTip(32, 12, (x, y) => (1 - Math.max(Math.abs(x), Math.abs(y))) * 9),
      tipAngle: Math.PI / 5,
    },
  },
  {
    id: 'csp-wet-wash',
    category: 'brush',
    name: 'にじみ水彩',
    tool: 'brush',
    settings: {
      size: 70,
      hardness: 0.13,
      opacity: 0.3,
      flow: 0.7,
      spacing: 0.11,
      waterColor: true,
    },
  },
  {
    id: 'csp-sumi-brush',
    category: 'brush',
    name: '日本画筆',
    tool: 'brush',
    settings: {
      size: 38,
      opacity: 0.92,
      spacing: 0.16,
      taper: { inLength: 17, outLength: 42 },
      tipFollowStroke: true,
      tip: makeTip(32, 22, (x, y, i) =>
        Math.min(1, (1 - Math.hypot(x, y)) * 4) * (0.2 + 0.8 * tipGrain(Math.floor(i / 32))) * (0.5 + 0.5 * tipGrain(i))),
    },
  },
  {
    id: 'csp-color-jitter',
    category: 'brush',
    name: '色変化ブラシ',
    tool: 'brush',
    settings: {
      size: 22,
      hardness: 0.86,
      opacity: 0.94,
      spacing: 0.48,
      colorDynamics: { hueJitter: 0.24, satJitter: 0.17, valueJitter: 0.3, fgBgJitter: 0.18 },
    },
  },
  // Airbrush
  {
    id: 'csp-soft-airbrush',
    category: 'airbrush',
    name: '柔らかエアブラシ',
    tool: 'brush',
    settings: {
      size: 80,
      hardness: 0.05,
      opacity: 0.65,
      flow: 0.35,
      spacing: 0.15,
      pressureSize: false,
      pressureOpacity: true,
      shape: 'soft',
      airbrushFlow: 0.35,
      airbrushCeiling: 0.9,
    },
  },
  {
    id: 'csp-spray',
    category: 'airbrush',
    name: '飛沫スプレー',
    tool: 'brush',
    // 散布経路は brush.tip がある時だけ入る(store-stroke-engine の `if (tip)` → stampScatteredTip)。
    // tipScatter は px 半径、散布が効くのは tipScatter>0 かつ tipScatterDensity>1。
    // 1 粒は小さい tip、散布半径で広がりを出す。
    settings: {
      size: 14,
      hardness: 0.85,
      opacity: 0.85,
      flow: 0.7,
      spacing: 0.8,
      pressureSize: true,
      pressureOpacity: true,
      tip: { width: 16, height: 16, data: makeTexturedTip({ size: 16, hardness: 0.85 }) },
      tipScatter: 24,
      tipScatterDensity: 6,
      shape: 'round',
    },
  },
  {
    id: 'csp-hard-airbrush',
    category: 'airbrush',
    name: '硬めエアブラシ',
    tool: 'brush',
    settings: {
      size: 48,
      hardness: 0.72,
      opacity: 0.92,
      flow: 0.68,
      spacing: 0.1,
      pressureSize: false,
      airbrushFlow: 0.52,
      airbrushCeiling: 0.96,
    },
  },
  {
    id: 'csp-tone-scrape',
    category: 'airbrush',
    name: 'トーン削り',
    tool: 'eraser',
    settings: {
      size: 3,
      opacity: 0.73,
      flow: 0.88,
      spacing: 0.9,
      pressureSize: false,
      tip: makeTip(12, 12, (x, y) => (1 - Math.hypot(x, y)) * 3),
      tipScatter: 18,
      tipScatterDensity: 8,
    },
  },
  {
    id: 'csp-sparkle-scatter',
    category: 'airbrush',
    name: 'キラキラ散布',
    tool: 'brush',
    settings: {
      size: 13,
      opacity: 0.93,
      spacing: 1.3,
      pressureSize: false,
      tip: makeTip(32, 32, (x, y) => (1 - Math.max(Math.abs(x), Math.abs(y)) - 4 * Math.min(Math.abs(x), Math.abs(y))) * 3),
      tipScatter: 26,
      tipScatterDensity: 4,
      tipAngleJitter: Math.PI / 4,
      colorDynamics: { hueJitter: 0.16, satJitter: 0.12, valueJitter: 0.38, fgBgJitter: 0.34 },
    },
  },
  // Eraser
  {
    id: 'csp-eraser-hard',
    category: 'eraser',
    name: '硬め消しゴム',
    tool: 'eraser',
    settings: {
      size: 20,
      hardness: 0.95,
      opacity: 1,
      flow: 1,
      spacing: 0.1,
      pressureSize: true,
      pressureOpacity: false,
      shape: 'round',
    },
  },
  {
    id: 'csp-eraser-soft',
    category: 'eraser',
    name: '柔らか消しゴム',
    tool: 'eraser',
    settings: {
      size: 40,
      hardness: 0.2,
      opacity: 0.7,
      flow: 0.6,
      spacing: 0.15,
      pressureSize: false,
      pressureOpacity: true,
      shape: 'soft',
    },
  },
  {
    id: 'csp-kneaded-eraser',
    category: 'eraser',
    name: '練り消し',
    tool: 'eraser',
    settings: {
      size: 31,
      hardness: 0.36,
      opacity: 0.58,
      flow: 0.25,
      spacing: 0.19,
      pressureSize: false,
      pressureOpacity: true,
    },
  },
];

function pigmentTool(base: string, name: string, rim: boolean): SubToolPreset {
  const preset = standardTools.find(tool => tool.id === base)!;
  return {
    ...preset, id: base + '-pigment', name,
    settings: {
      ...preset.settings, waterColor: true, waterColorMixMode: 'subtractive',
      waterColorStretch: rim ? 40 : 20,
      watercolorEdge: rim ? normalizeWatercolor({ watercolorEdge: {} }).watercolorEdge : undefined,
    },
  };
}

const fixed = { ...DEFAULT_BRUSH, pressureSize: false, pressureOpacity: false };
export const BUILTIN_SUB_TOOLS: readonly SubToolPreset[] = [
  ...standardTools,
  pigmentTool('csp-transparent-wc', '透明水彩（減法・境界）', true),
  pigmentTool('csp-impasto-round', '厚塗り丸筆（減法）', false),
  {
    id: 'ex-ribbon-stripe', name: '縞リボン', category: 'brush', tool: 'brush',
    settings: { ...fixed, size: 14, ribbon: { colorMode: 'rgba', repeatPx: 12,
      texture: { width: 2, height: 2, pixels: new Uint8ClampedArray([
        196, 54, 70, 255, 245, 196, 90, 255, 92, 30, 87, 192, 230, 132, 64, 192,
      ]) } } },
  },
  {
    id: 'ex-paper-dry', name: '紙目のかすれ', category: 'brush', tool: 'brush',
    settings: { ...fixed, size: 16, flow: 0.8, paperTexture: { width: 2, height: 2,
      data: new Float32Array([1, 0.25, 0.5, 0.75]), mode: 'multiply', scale: 2, strength: 0.75, invert: false } },
  },
  {
    id: 'ex-multi-tip-cycle', name: '交互スタンプ', category: 'brush', tool: 'brush',
    settings: { ...fixed, size: 12, spacing: 0.8, multiTip: { mode: 'cycle', seed: 1, tips: [
      { width: 2, height: 2, data: new Float32Array([1, 0, 1, 1]) },
      { width: 2, height: 2, data: new Float32Array([0, 1, 1, 0]) },
    ] } },
  },
];

export function filterSubToolsByCategory(
  all: readonly SubToolPreset[],
  category: SubToolCategory,
): SubToolPreset[] {
  return all.filter((item) => item.category === category);
}

/** プリセット固有で、前回の選択から残留しうる項目(DEFAULT_BRUSH に無い任意項目)。 */
const PRESET_SPECIFIC_KEYS: readonly (keyof BrushSettings)[] = [
  'ribbon', 'paperTexture', 'multiTip',
  'tip', 'pressureSizeCurve', 'pressureFlowCurve', 'tipAngle', 'tipFollowStroke',
  'tipAngleJitter', 'tipScatter', 'tipScatterDensity', 'colorDynamics', 'waterColor',
  'waterColorMixMode', 'watercolorEdge', 'waterColorAmount', 'waterColorDensity', 'waterColorStretch',
  'dualBrush', 'airbrushFlow', 'airbrushCeiling', 'stabilizer', 'postCorrection', 'taper',
];

/**
 * サブツール選択時に setBrush へ渡す設定。既定ブラシ + sub.settings に加え、
 * プリセット固有項目は明示的に undefined にして、setBrush のマージで前回値が残らないようにする。
 */
export function resolveSubToolBrushSettings(settings: Partial<BrushSettings>): Partial<BrushSettings> {
  const reset = Object.fromEntries(PRESET_SPECIFIC_KEYS.map((k) => [k, undefined]));
  return { ...reset, ...DEFAULT_BRUSH, ...sanitizeSettings(settings) };
}

const host = globalThis as {
  crypto?: { randomUUID?(): string };
  localStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void };
};

let customIdSeq = 0;

/** 同一ミリ秒でも衝突しない ID。randomUUID が無い環境では時刻 + 連番へフォールバック。 */
function generateCustomId(): string {
  const { crypto } = host;
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `custom_${crypto.randomUUID()}`;
  }
  customIdSeq += 1;
  return `custom_${Date.now().toString(36)}_${customIdSeq.toString(36)}`;
}

export function createCustomSubTool(
  name: string,
  tool: ToolId,
  settings: BrushSettings,
  id?: string,
): SubToolPreset {
  return {
    id: id ?? generateCustomId(),
    category: 'custom',
    name: name.trim() || 'カスタムブラシ',
    tool,
    settings: { ...settings, ...texturePatch(settings) },
  };
}

export const CUSTOM_SUB_TOOLS_STORAGE_KEY = 'hitpaint.customSubTools.v1';

const F32_TAG = '__f32';
const KNOWN_TOOL_IDS: Record<ToolId, true> = {
  brush: true, eraser: true, fill: true, gradient: true, pen: true, text: true, shape: true,
  eyedropper: true, liquify: true, 'select-rect': true, 'select-ellipse': true,
  'select-polygon': true, 'select-magnetic': true, 'quick-select': true, 'select-row': true, 'select-col': true,
  'select-lasso': true, 'magic-wand': true, move: true, transform: true, pan: true,
};

/** tip / dualBrush の Float32Array は JSON で壊れるため、タグ付き配列で往復させる。 */
function assetReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Uint8ClampedArray) return { __u8c: Array.from(value) };
  return value instanceof Float32Array ? { [F32_TAG]: Array.from(value) } : value;
}

function assetReviver(_key: string, value: unknown): unknown {
  if (isRecord(value) && '__u8c' in value) {
    const bytes = value.__u8c;
    return Object.keys(value).length === 1 && Array.isArray(bytes) && bytes.length <= 4 * 1024 * 1024
      && bytes.every(b => Number.isInteger(b) && b >= 0 && b <= 255) ? Uint8ClampedArray.from(bytes) : value;
  }
  const arr = (value as { [F32_TAG]?: unknown } | null)?.[F32_TAG];
  return Array.isArray(arr) && arr.every(isFiniteNumber) ? Float32Array.from(arr) : value;
}

const NUMERIC_BOUNDS = {
  size: [1, 1000], opacity: [0, 1], hardness: [0, 1], flow: [0, 1],
  spacing: [0.01, Infinity], tipAngleJitter: [0, Math.PI],
  tipScatter: [0, 500], tipScatterDensity: [1, 16],
  airbrushFlow: [0, 1], airbrushCeiling: [0, 1], stabilizer: [0, 100], postCorrection: [0, 100],
} as const;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function sanitizeNumericGroup<Key extends string>(
  raw: unknown, keys: readonly Key[], max: number,
): Record<Key, number> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries = keys.map((key) => {
    const value = raw[key];
    return [key, isFiniteNumber(value) ? clamp(value, 0, max) : 0] as const;
  });
  // The preset selector compares object-valued settings by identity.
  return (entries.every(([key, value]) => raw[key] === value)
    ? raw
    : Object.fromEntries(entries)) as Record<Key, number>;
}

function isAlphaMask(data: unknown, width: unknown, height: unknown): data is Float32Array {
  return data instanceof Float32Array
    && isFiniteNumber(width) && Number.isInteger(width) && width > 0
    && isFiniteNumber(height) && Number.isInteger(height) && height > 0
    && data.length === width * height;
}

/** Discard invalid fields so that preset selection can fall back to brush defaults. */
function sanitizeSettings(raw: unknown): Partial<BrushSettings> {
  const out: Partial<BrushSettings> = {};
  if (!isRecord(raw)) return out;
  Object.assign(out, texturePatch(raw));

  for (const key of Object.keys(NUMERIC_BOUNDS) as (keyof typeof NUMERIC_BOUNDS)[]) {
    const value = raw[key];
    if (!isFiniteNumber(value)) continue;
    const [min, max] = NUMERIC_BOUNDS[key];
    out[key] = clamp(key === 'tipScatterDensity' ? Math.round(value) : value, min, max);
  }
  if (isFiniteNumber(raw.tipAngle)) out.tipAngle = raw.tipAngle % (2 * Math.PI);
  for (const key of ['pressureSize', 'pressureOpacity', 'tipFollowStroke'] as const) {
    const value = raw[key];
    if (typeof value === 'boolean') out[key] = value;
  }
  const { waterColorMixMode, watercolorEdge } = normalizeWatercolor(raw);
  if (waterColorMixMode) out.waterColorMixMode = waterColorMixMode;
  if (watercolorEdge !== undefined) out.watercolorEdge = watercolorEdge;
  if (raw.waterColor === true) {
    out.waterColor = true;
    for (const key of ['waterColorAmount', 'waterColorDensity', 'waterColorStretch'] as const) {
      const value = raw[key];
      if (isFiniteNumber(value)) out[key] = clamp(value, 0, 100);
    }
  }
  if (raw.shape === 'round' || raw.shape === 'soft' || raw.shape === 'pixel') out.shape = raw.shape;

  const colorDynamics = sanitizeNumericGroup(raw.colorDynamics,
    ['hueJitter', 'satJitter', 'valueJitter', 'fgBgJitter'], 1);
  if (raw.colorDynamics === null || colorDynamics) out.colorDynamics = colorDynamics ?? null;
  const taper = sanitizeNumericGroup(raw.taper, ['inLength', 'outLength'], Infinity);
  if (taper) out.taper = taper;

  const tip = raw.tip;
  if (tip === null || (isRecord(tip) && isAlphaMask(tip.data, tip.width, tip.height))) {
    out.tip = tip as BrushSettings['tip'];
  }
  for (const key of ['pressureSizeCurve', 'pressureFlowCurve'] as const) {
    const curve = raw[key];
    if (curve === null || (isRecord(curve) && Array.isArray(curve.points)
      && curve.points.every((point) => isFiniteNumber(point) && point >= 0 && point <= 1))) {
      out[key] = curve as BrushSettings[typeof key];
    }
  }
  const dual = raw.dualBrush;
  if (dual === null) out.dualBrush = null;
  if (isRecord(dual) && isAlphaMask(dual.secondary, dual.secondaryWidth, dual.secondaryHeight)
    && isFiniteNumber(dual.strength)
    && (dual.mode === 'multiply' || dual.mode === 'subtract' || dual.mode === 'min' || dual.mode === 'screen')) {
    const validDual = dual as NonNullable<BrushSettings['dualBrush']>;
    const strength = clamp(validDual.strength, 0, 1);
    out.dualBrush = strength === validDual.strength ? validDual : { ...validDual, strength };
  }
  return out;
}

/** localStorage からカスタムサブツールを復元。未定義・破損・不正要素は無視して既定(空)へ回復する。 */
export function loadCustomSubTools(): SubToolPreset[] {
  try {
    const raw = host.localStorage?.getItem(CUSTOM_SUB_TOOLS_STORAGE_KEY);
    return raw ? decodeCustomSubTools(raw) : [];
  } catch {
    return [];
  }
}

export function encodeCustomSubTools(tools: readonly SubToolPreset[]): string {
  return JSON.stringify(tools, assetReplacer);
}

export function decodeCustomSubTools(raw: string): SubToolPreset[] {
  try {
    const parsed: unknown = JSON.parse(raw, assetReviver);
    if (!Array.isArray(parsed)) return [];
    const taken = new Set(BUILTIN_SUB_TOOLS.map((b) => b.id));
    const result: SubToolPreset[] = [];
    for (const item of parsed as Record<string, unknown>[]) {
      const settings = item?.settings;
      if (
        typeof item?.id !== 'string' || item.id.startsWith('sut:') || taken.has(item.id)
        || typeof item.name !== 'string'
        || typeof item.tool !== 'string' || !Object.prototype.hasOwnProperty.call(KNOWN_TOOL_IDS, item.tool)
        || typeof settings !== 'object' || settings === null || Array.isArray(settings)
      ) continue;
      taken.add(item.id);
      result.push({
        id: item.id,
        category: 'custom',
        name: item.name,
        tool: item.tool as ToolId,
        settings: sanitizeSettings(settings),
      });
    }
    return result;
  } catch {
    return [];
  }
}

/** カスタムサブツールを保存。保存できた時だけ true(非ブラウザ・容量超過・プライベートモードは false)。 */
export function saveCustomSubTools(tools: readonly SubToolPreset[]): boolean {
  try {
    const { localStorage } = host;
    if (!localStorage) return false;
    localStorage.setItem(CUSTOM_SUB_TOOLS_STORAGE_KEY, encodeCustomSubTools(tools));
    return true;
  } catch {
    return false;
  }
}
