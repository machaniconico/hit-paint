export const DEFAULT_JAPANESE_MANGA_FONTS: readonly string[] = [
  'Hiragino Kaku Gothic ProN',
  'Yu Gothic',
  'Noto Sans JP',
  'Hiragino Mincho ProN',
  'Yu Mincho',
  'Noto Serif JP',
  'Meiryo',
  'MS PGothic',
  'sans-serif',
];

export const GLYPH_FAMILIES = [
  'Hiragino Sans', 'Hiragino Kaku Gothic ProN', 'Yu Gothic', 'YuGothic', 'Meiryo',
  'Noto Sans CJK JP', 'Noto Sans JP', 'MS Gothic', 'sans-serif',
];

export const unsafeFamily = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

export function cssFamily(value?: string): string | null {
  if (typeof value !== 'string' || !value.trim() || unsafeFamily.test(value) ||
      value.length > 512 || [...value].length > 256) return null;
  if (value === 'sans-serif') return value;
  return '"' + value.replace(/\\/g, '\\5C ').replace(/"/g, '\\22 ') + '"';
}

export const displayFamily = (value: string) => value.normalize('NFKC').trim().replace(/\p{Zs}+/gu, ' ');
export const familyKey = (value: string) => displayFamily(value).toLowerCase();

export function mergeFontFamilies(system: readonly string[], custom: readonly string[]): string[] {
  const byKey = new Map<string, string>();
  for (const name of [...custom, ...system]) {
    const key = familyKey(name);
    if (key && !byKey.has(key)) byKey.set(key, name);
  }
  return [...byKey.values()];
}
