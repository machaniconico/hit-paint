/**
 * PR #17: Tag-searchable Local Asset Library (brushes, tones, gradient maps, poses, palettes).
 * Pure headless data & helpers (zero DOM dependencies).
 */

export type AssetCategory = 'brush' | 'tone' | 'gradient' | 'pose' | 'palette';

export interface AssetItem {
  id: string;
  name: string;
  category: AssetCategory;
  tags: string[];
  payload: Record<string, unknown>;
  builtIn?: boolean;
  createdAt: number;
}

const ASSET_CATEGORIES: readonly AssetCategory[] = ['brush', 'tone', 'gradient', 'pose', 'palette'];
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BUILTIN_CREATED_AT = 1704067200000;

export const BUILTIN_ASSETS: readonly AssetItem[] = [
  {
    id: 'builtin-brush-gpen-pressure',
    name: 'Gペン強弱',
    category: 'brush',
    tags: ['ペン', '線画', '筆圧', '入り抜き'],
    payload: {
      shape: 'round',
      size: 7,
      opacity: 1,
      flow: 1,
      hardness: 0.95,
      spacing: 0.08,
      pressureSize: true,
      pressureOpacity: false,
      stabilizer: 35,
      postCorrection: 25,
      pressureCurve: { points: [0, 0.28, 0.62, 0.88, 1] },
    },
    builtIn: true,
    createdAt: BUILTIN_CREATED_AT,
  },
  {
    id: 'builtin-brush-dense-watercolor',
    name: '濃密水彩',
    category: 'brush',
    tags: ['水彩', '筆', '厚塗り', 'にじみ'],
    payload: {
      shape: 'soft',
      size: 32,
      opacity: 0.9,
      flow: 0.85,
      hardness: 0.45,
      spacing: 0.12,
      pressureSize: true,
      pressureOpacity: true,
      waterColor: true,
    },
    builtIn: true,
    createdAt: BUILTIN_CREATED_AT + 1,
  },
  {
    id: 'builtin-tone-60lpi-30',
    name: '60LPI 網点 30%',
    category: 'tone',
    tags: ['網点', 'スクリーントーン', '60LPI', '薄め'],
    payload: { lpi: 60, density: 0.3, angle: 45, shape: 'circle' },
    builtIn: true,
    createdAt: BUILTIN_CREATED_AT + 2,
  },
  {
    id: 'builtin-tone-60lpi-50',
    name: '60LPI 網点 50%',
    category: 'tone',
    tags: ['網点', 'スクリーントーン', '60LPI', '標準'],
    payload: { lpi: 60, density: 0.5, angle: 45, shape: 'circle' },
    builtIn: true,
    createdAt: BUILTIN_CREATED_AT + 3,
  },
  {
    id: 'builtin-gradient-sunset',
    name: '夕暮れグラデマップ',
    category: 'gradient',
    tags: ['グラデーション', '夕焼け', '暖色', '空'],
    payload: {
      preset: 'sunset',
      stops: [
        { position: 0, color: [26, 24, 64] },
        { position: 0.5, color: [190, 74, 82] },
        { position: 1, color: [255, 210, 128] },
      ],
    },
    builtIn: true,
    createdAt: BUILTIN_CREATED_AT + 4,
  },
  {
    id: 'builtin-gradient-moonlight',
    name: '月光グラデマップ',
    category: 'gradient',
    tags: ['グラデーション', '夜景', '寒色', '月'],
    payload: {
      preset: 'moonlight',
      stops: [
        { position: 0, color: [10, 18, 38] },
        { position: 0.55, color: [48, 82, 136] },
        { position: 1, color: [208, 228, 255] },
      ],
    },
    builtIn: true,
    createdAt: BUILTIN_CREATED_AT + 5,
  },
  {
    id: 'builtin-pose-standing',
    name: '立ちポーズ基本',
    category: 'pose',
    tags: ['3D', 'ポーズ', '立ち', 'デッサン'],
    payload: { preset: 'standing', armLeftDeg: 8, armRightDeg: -6, headTiltDeg: 0 },
    builtIn: true,
    createdAt: BUILTIN_CREATED_AT + 6,
  },
  {
    id: 'builtin-pose-running',
    name: '疾走ポーズ',
    category: 'pose',
    tags: ['3D', 'ポーズ', '走る', 'アクション'],
    payload: { preset: 'running', armLeftDeg: 55, armRightDeg: -45, headTiltDeg: -8 },
    builtIn: true,
    createdAt: BUILTIN_CREATED_AT + 7,
  },
  {
    id: 'builtin-palette-skin',
    name: '肌色パレット',
    category: 'palette',
    tags: ['パレット', '肌', '人物', '暖色'],
    payload: {
      colors: [
        { r: 255, g: 224, b: 204, a: 255 },
        { r: 245, g: 196, b: 168, a: 255 },
        { r: 224, g: 164, b: 132, a: 255 },
        { r: 188, g: 124, b: 98, a: 255 },
        { r: 132, g: 82, b: 68, a: 255 },
      ],
    },
    builtIn: true,
    createdAt: BUILTIN_CREATED_AT + 8,
  },
  {
    id: 'builtin-palette-nightscape',
    name: '夜景パレット',
    category: 'palette',
    tags: ['パレット', '夜景', '照明', '寒色'],
    payload: {
      colors: [
        { r: 14, g: 22, b: 46, a: 255 },
        { r: 32, g: 52, b: 98, a: 255 },
        { r: 74, g: 112, b: 178, a: 255 },
        { r: 246, g: 196, b: 96, a: 255 },
        { r: 238, g: 92, b: 92, a: 255 },
      ],
    },
    builtIn: true,
    createdAt: BUILTIN_CREATED_AT + 9,
  },
];

export function searchAssets(
  items: readonly AssetItem[],
  query: string,
  category: AssetCategory | 'all' = 'all',
): AssetItem[] {
  const needle = query.trim().toLowerCase();
  const filtered = category === 'all' ? items : items.filter((item) => item.category === category);
  if (!needle) return [...filtered];
  return filtered.filter((item) => {
    if (item.name.toLowerCase().includes(needle)) return true;
    return item.tags.some((tag) => tag.toLowerCase().includes(needle));
  });
}

export function serializeAssetLibrary(items: readonly AssetItem[]): string {
  return JSON.stringify(items, null, 2);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizePressureCurve(curve: unknown): { points: number[] } | null {
  if (!isRecord(curve) || !Array.isArray(curve.points) || !curve.points.length) return null;
  const points: number[] = [];
  let previous = 0;
  for (const point of curve.points) {
    if (typeof point !== 'number' || !Number.isFinite(point)) return null;
    previous = Math.min(1, Math.max(previous, point));
    points.push(previous);
  }
  return { points };
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 20) return null;
  if (Array.isArray(value)) return value.map((entry) => sanitizeValue(entry, depth + 1));
  if (isRecord(value)) {
    const clean: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (PROTOTYPE_KEYS.has(key)) continue;
      const sanitized = sanitizeValue(entry, depth + 1);
      if (sanitized !== undefined) clean[key] = sanitized;
    }
    return clean;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' || typeof value === 'boolean' || value === null) return value;
  return undefined;
}

function isCategory(value: unknown): value is AssetCategory {
  return typeof value === 'string' && (ASSET_CATEGORIES as readonly string[]).includes(value);
}

function parseAssetItem(raw: unknown, index: number): AssetItem {
  if (!isRecord(raw)) throw new Error(`ASSET_LIBRARY_INVALID_ITEM:${index}`);
  const { id, name, category, tags, payload, builtIn, createdAt } = raw;
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new Error(`ASSET_LIBRARY_INVALID_ID:${index}`);
  }
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error(`ASSET_LIBRARY_INVALID_NAME:${index}`);
  }
  if (!isCategory(category)) throw new Error(`ASSET_LIBRARY_UNKNOWN_CATEGORY:${index}`);
  if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === 'string')) {
    throw new Error(`ASSET_LIBRARY_INVALID_TAGS:${index}`);
  }
  if (!isRecord(payload)) throw new Error(`ASSET_LIBRARY_INVALID_PAYLOAD:${index}`);
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
    throw new Error(`ASSET_LIBRARY_INVALID_CREATED_AT:${index}`);
  }
  if (builtIn !== undefined && typeof builtIn !== 'boolean') {
    throw new Error(`ASSET_LIBRARY_INVALID_BUILTIN:${index}`);
  }
  const cleanPayload = sanitizeValue(payload, 0);
  if (!isRecord(cleanPayload)) throw new Error(`ASSET_LIBRARY_INVALID_PAYLOAD:${index}`);
  if (category === 'brush' && 'pressureCurve' in cleanPayload) {
    cleanPayload.pressureCurve = normalizePressureCurve(cleanPayload.pressureCurve);
  }
  const item: AssetItem = {
    id,
    name,
    category,
    tags: [...tags],
    payload: cleanPayload,
    createdAt,
  };
  if (builtIn !== undefined) item.builtIn = builtIn;
  return item;
}

export function parseAssetLibrary(json: string, { skipInvalidItems = false } = {}): AssetItem[] {
  if (typeof json !== 'string') throw new Error('ASSET_LIBRARY_INVALID_JSON');
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('ASSET_LIBRARY_INVALID_JSON');
  }
  if (!Array.isArray(parsed)) throw new Error('ASSET_LIBRARY_NOT_ARRAY');
  if (!skipInvalidItems) return parsed.map(parseAssetItem);
  return parsed.flatMap((entry, index) => {
    try {
      return [parseAssetItem(entry, index)];
    } catch {
      return [];
    }
  });
}

export function mergeAssetLibraries(
  existing: readonly AssetItem[],
  incoming: readonly AssetItem[],
): AssetItem[] {
  const seen = new Set<string>();
  const merged: AssetItem[] = [];
  for (const item of [...existing, ...incoming]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}
