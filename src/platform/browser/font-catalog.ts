/**
 * Gap 2: Browser / Desktop Local Font Catalog with Japanese Manga Fallbacks.
 * Uses the Local Font Access API (`window.queryLocalFonts`) when permitted,
 * falling back cleanly to curated Japanese manga / Gothic / Mincho font families.
 */
import { listNativeSystemFonts } from './tauri-bridge';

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
  // Tauri デスクトップ: ネイティブ列挙が非空ならそれを採用（null・失敗・空配列はブラウザ経路へ戻る）
  try {
    const native = await listNativeSystemFonts();
    if (Array.isArray(native)) {
      const unique = Array.from(
        new Set(native.filter((f): f is string => typeof f === 'string' && f.length > 0)),
      );
      if (unique.length > 0) return unique.slice(0, 400);
    }
  } catch {
    // IPC 失敗 — ブラウザ API / 既定一覧へ
  }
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
