/**
 * Gap 2: Browser / Desktop Local Font Catalog with Japanese Manga Fallbacks.
 * Uses the Local Font Access API (`window.queryLocalFonts`) when permitted,
 * falling back cleanly to curated Japanese manga / Gothic / Mincho font families.
 */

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

export async function listAvailableJapaneseFonts(): Promise<string[]> {
  if (typeof window !== 'undefined') {
    const win = window as unknown as {
      queryLocalFonts?: () => Promise<Array<{ family: string }>>;
    };
    if (typeof win.queryLocalFonts === 'function') {
      try {
        const fonts = await win.queryLocalFonts();
        const unique = Array.from(new Set(fonts.map((f) => f.family).filter(Boolean)));
        if (unique.length > 0) return unique.slice(0, 80);
      } catch {
        // Permission denied or unsupported — fall back to curated list
      }
    }
  }
  return [...DEFAULT_JAPANESE_MANGA_FONTS];
}
