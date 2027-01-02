import { cssFamily, GLYPH_FAMILIES } from './font-family-css';
import type { NativeGlyphBitmap } from '../../types';

/**
 * 非 ASCII / 未収録 Unicode 文字をローカルシステムフォントでラスタライズする。
 *
 * 設計判断:
 * - DOM/Canvas2D はブラウザ専用。headless (jsdom / Node) では getContext が
 *   無い/失敗するため null を返し、呼び出し側は従来どおり「何も描かない」へ
 *   フォールバックする(例外は投げない)。
 * - スクラッチ canvas は 1 枚を使い回す。大きなグリフは縮小して描き、論理セルに合わせて参照する。
 * - 返すカバレッジは 0..255。色は呼び出し側が乗せるので、
 *   日本語・記号・絵文字(色付きフォントでもアルファのみ利用)を同じ合成経路で扱える。
 * - ネットワーク・新規依存は一切使わない。フォントはローカル指定のみ。
 */

/**
 * 日本語を含むローカルシステムフォントの優先スタック。
 * どれも無い環境ではブラウザ既定の sans-serif にフォールバックする。
 */
const FONT_STACK = GLYPH_FAMILIES.map(name => name.includes(' ') ? cssFamily(name) : name).join(', ');
type GlyphStyle = Readonly<{ fontFamily?: string; bold?: boolean; italic?: boolean }>;

/** スクラッチ canvas / 出力ビットマップの 1 辺の上限(暴発防止)。 */
const MAX_GLYPH_DIMENSION = 1024;
const MAX_CACHE_ENTRIES = 512;
const MAX_CACHED_ALPHA_BYTES = 4 * 1024 * 1024;

type ScratchCanvas = OffscreenCanvas | HTMLCanvasElement;
type ScratchContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

let scratchCanvas: ScratchCanvas | null = null;
let scratchContext: ScratchContext | null = null;
let scratchUnavailable = false;

const scratchAlphaCache = new Map<string, Uint8ClampedArray>();
let cachedAlphaBytes = 0;

/**
 * 描画対象として妥当な「印字可能ユニコード1文字」か。
 * 通常の空白・制御・書式・サロゲート・未割当などは対象外。
 */
function isRenderableCharacter(char: string): boolean {
  if (char.length === 0) return false;
  const cp = char.codePointAt(0);
  if (cp === undefined) return false;
  // ASCII スペースと C0/C1 制御。
  if (cp <= 0x20 || (cp >= 0x7f && cp <= 0x9f)) return false;
  const first = String.fromCodePoint(cp);
  if (/[\p{C}\p{Z}]/u.test(first)) return false;
  // 絵文字の ZWJ とタグ文字は先頭以外でのみ許可する。
  const rest = char.slice(first.length);
  return !/(?![\u200D\u{E0020}-\u{E007F}])[\p{C}\p{Z}]/u.test(rest);
}

/** 再利用可能なスクラッチ 2D コンテキストを取得する。不可なら null。 */
function getScratchContext(): ScratchContext | null {
  if (scratchUnavailable) return null;
  if (scratchContext) return scratchContext;

  try {
    let canvas: ScratchCanvas;
    if (typeof OffscreenCanvas !== 'undefined') {
      canvas = new OffscreenCanvas(1, 1);
    } else if (typeof document !== 'undefined') {
      canvas = document.createElement('canvas');
    } else {
      scratchUnavailable = true;
      return null;
    }

    const context = canvas.getContext('2d', { willReadFrequently: true }) as ScratchContext | null;
    if (!context) {
      scratchUnavailable = true;
      return null;
    }

    scratchCanvas = canvas;
    scratchContext = context;
    return context;
  } catch {
    scratchUnavailable = true;
    scratchCanvas = null;
    scratchContext = null;
    return null;
  }
}

/**
 * 1 文字を targetWidth x targetHeight のセルへローカルフォントで描画し、
 * alpha カバレッジを返す。対象外/寸法不正/Canvas 不可なら null。
 */
export function rasterizeNativeGlyph(
  char: string,
  targetWidth: number,
  targetHeight: number,
  style?: GlyphStyle,
): NativeGlyphBitmap | null {
  if (!isRenderableCharacter(char)) return null;
  if (!Number.isFinite(targetWidth) || !Number.isFinite(targetHeight)) return null;

  const width = Math.trunc(targetWidth);
  const height = Math.trunc(targetHeight);
  if (width <= 0 || height <= 0) return null;

  // 論理セルが上限を超える場合は、アスペクト比を保ったままスクラッチ解像度を
  // 1024 以下へ縮小してラスタライズし、論理セルへは最近傍サンプリングで戻す。
  const shrink = Math.min(1, MAX_GLYPH_DIMENSION / width, MAX_GLYPH_DIMENSION / height);
  const scratchWidth = Math.max(1, Math.round(width * shrink));
  const scratchHeight = Math.max(1, Math.round(height * shrink));

  const token = cssFamily(style?.fontFamily);
  const bold = !!style?.bold, italic = !!style?.italic;
  const cacheKey = token || bold || italic
    ? 's:' + JSON.stringify([scratchWidth, scratchHeight, char, token, bold, italic])
    : `${scratchWidth}x${scratchHeight}:${char}`;
  const cachedScratch = scratchAlphaCache.get(cacheKey);
  const alpha = cachedScratch ?? rasterizeScratchAlpha(char, scratchWidth, scratchHeight, token, bold, italic);
  if (!alpha) return null;
  if (!cachedScratch) cacheScratchAlpha(cacheKey, alpha);

  if (shrink === 1) {
    return {
      width,
      height,
      sampleAlpha: (x, y) => alpha[y * width + x] ?? 0,
    };
  }

  return {
    width,
    height,
    sampleAlpha: (x, y) => {
      const sx = Math.min(scratchWidth - 1, Math.floor(x * shrink));
      const sy = Math.min(scratchHeight - 1, Math.floor(y * shrink));
      return alpha[sy * scratchWidth + sx] ?? 0;
    },
  };
}

/** 実際に scratch canvas へ描画し、alpha カバレッジ(0..255, row-major)を得る。 */
function rasterizeScratchAlpha(char: string, width: number, height: number,
  token: string | null, bold: boolean, italic: boolean): Uint8ClampedArray | null {
  const context = getScratchContext();
  if (!context || !scratchCanvas) return null;

  try {
    // width/height の再設定で状態はリセットされるので、都度スタイルを設定する。
    scratchCanvas.width = width;
    scratchCanvas.height = height;
    context.clearRect(0, 0, width, height);

    // セルに収まる正方形相当の文字サイズ。CJK はほぼ正方形なので短辺基準。
    const fontPx = Math.max(1, Math.floor(Math.min(width, height) * 0.92));
    context.font = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${fontPx}px ${token ? token + ', ' : ''}${FONT_STACK}`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillStyle = '#ffffff';
    context.fillText(char, width / 2, height / 2);

    const rgba = context.getImageData(0, 0, width, height).data;
    const alpha = new Uint8ClampedArray(width * height);
    for (let i = 0; i < alpha.length; i++) {
      alpha[i] = rgba[i * 4 + 3];
    }
    return alpha;
  } catch {
    // getImageData 失敗等。以後の呼び出しで再試行はするが、今回は描かない。
    return null;
  }
}

function cacheScratchAlpha(key: string, alpha: Uint8ClampedArray): void {
  if (scratchAlphaCache.size >= MAX_CACHE_ENTRIES || cachedAlphaBytes + alpha.byteLength > MAX_CACHED_ALPHA_BYTES) {
    clearGlyphCache();
  }
  scratchAlphaCache.set(key, alpha);
  cachedAlphaBytes += alpha.byteLength;
}

export function clearGlyphCache() {
  scratchAlphaCache.clear();
  cachedAlphaBytes = 0;
}
