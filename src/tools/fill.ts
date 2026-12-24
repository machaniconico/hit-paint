/**
 * HIT Paint — バケツ（塗りつぶし）ツール
 *
 * floodFill : 4近傍スキャンライン洪水塗りつぶし
 * fillRegion: 選択範囲全体または全バッファの一括塗りつぶし
 *
 * 距離判定: max-channel absolute difference (RGBA 各チャンネルの最大絶対差)
 *   distance = max(|Δr|, |Δg|, |Δb|, |Δa|)
 * tolerance 0 = 完全一致のみ塗りつぶす, 255 = すべて塗りつぶす
 */

import type { RGBA } from '../types';

// ---------------------------------------------------------------------------
// 内部ユーティリティ
// ---------------------------------------------------------------------------

/** ピクセルインデックス (row-major) を返す */
const idx = (x: number, y: number, w: number): number => (y * w + x) * 4;

/**
 * max-channel 絶対差距離。
 * seed の RGBA と対象ピクセルの RGBA を比較し 0-255 の距離を返す。
 */
function maxChannelDist(
  pixels: Uint8ClampedArray,
  i: number,
  sr: number, sg: number, sb: number, sa: number,
): number {
  return Math.max(
    Math.abs(pixels[i]     - sr),
    Math.abs(pixels[i + 1] - sg),
    Math.abs(pixels[i + 2] - sb),
    Math.abs(pixels[i + 3] - sa),
  );
}

/** pixels の位置 i に color を書き込む */
function writeColor(pixels: Uint8ClampedArray, i: number, color: RGBA): void {
  pixels[i]     = color.r;
  pixels[i + 1] = color.g;
  pixels[i + 2] = color.b;
  pixels[i + 3] = color.a;
}

// ---------------------------------------------------------------------------
// 公開 API
// ---------------------------------------------------------------------------

/**
 * 4近傍スキャンライン洪水塗りつぶし。
 *
 * @param pixels    - 変更対象の RGBA バッファ (row-major, length = w*h*4)
 * @param width     - キャンバス幅 (px)
 * @param height    - キャンバス高さ (px)
 * @param sx        - 塗りつぶし開始 X 座標
 * @param sy        - 塗りつぶし開始 Y 座標
 * @param color     - 塗りつぶし色 (straight RGBA)
 * @param tolerance - 許容距離 0-255 (max-channel 絶対差)
 * @param selection - 選択マスク (length = w*h, >0 のみ塗りつぶし対象) または null/undefined
 * @returns 1 ピクセル以上変更された場合 true
 */
export function floodFill(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  sx: number,
  sy: number,
  color: RGBA,
  tolerance: number,
  selection?: Uint8ClampedArray | null,
): boolean {
  // 座標境界チェック (NaN / Infinity / 小数は割り当て前に拒否)
  if (
    !Number.isInteger(sx) || !Number.isInteger(sy) ||
    sx < 0 || sx >= width || sy < 0 || sy >= height
  ) return false;

  const seedIdx = idx(sx, sy, width);
  const sr = pixels[seedIdx];
  const sg = pixels[seedIdx + 1];
  const sb = pixels[seedIdx + 2];
  const sa = pixels[seedIdx + 3];

  // シード色が塗り色と同一かつ tolerance 0 の場合は何もしない (無限ループ防止)
  if (
    tolerance === 0 &&
    sr === color.r && sg === color.g && sb === color.b && sa === color.a
  ) {
    return false;
  }

  const total = width * height;
  // 訪問済みフラグ (Uint8Array でメモリ節約)
  const visited = new Uint8Array(total);

  // スタックには flat pixel index (×4 前) のみを積む (タプル割り当てなし)
  const stack: number[] = [sy * width + sx];
  let changed = false;

  // 未訪問かつ選択内かつシード色との距離が tolerance 以下のピクセルか
  const isEligible = (pi: number): boolean =>
    !visited[pi] &&
    (!selection || selection[pi] !== 0) &&
    !(maxChannelDist(pixels, pi * 4, sr, sg, sb, sa) > tolerance);

  // 行内の連続した eligible 区間ごとに、その先頭 1 ピクセルだけを積む
  const pushIntervals = (rowStart: number, fromX: number, toX: number): void => {
    let x = fromX;
    while (x <= toX) {
      const pi = rowStart + x;
      if (!isEligible(pi)) { x++; continue; }
      stack.push(pi);
      x++;
      while (x <= toX && isEligible(rowStart + x)) x++;
    }
  };

  while (stack.length > 0) {
    const seed = stack.pop()!;

    // 別のスパンから先に塗られている可能性があるため、展開前に再判定
    if (!isEligible(seed)) continue;

    const rowStart = seed - (seed % width);
    const rowEnd = rowStart + width - 1;

    // 同一行を左右にスパン拡張
    let left = seed;
    while (left > rowStart && isEligible(left - 1)) left--;
    let right = seed;
    while (right < rowEnd && isEligible(right + 1)) right++;

    // スパン全体を塗り、訪問済みにする
    for (let pi = left; pi <= right; pi++) {
      visited[pi] = 1;
      writeColor(pixels, pi * 4, color);
      changed = true;
    }

    // 上下の行を同じ水平区間で走査し、区間ごとに 1 代表を積む
    const fromX = left - rowStart;
    const toX = right - rowStart;
    if (rowStart >= width) {
      pushIntervals(rowStart - width, fromX, toX);
    }
    if (rowStart + width < total) {
      pushIntervals(rowStart + width, fromX, toX);
    }
  }

  return changed;
}

/**
 * 選択範囲全体または全バッファを color で塗りつぶす。
 *
 * @param pixels    - 変更対象の RGBA バッファ
 * @param width     - キャンバス幅 (px)
 * @param height    - キャンバス高さ (px)
 * @param color     - 塗りつぶし色 (straight RGBA)
 * @param selection - 選択マスク (>0 のみ対象) または null/undefined (全体対象)
 */
export function fillRegion(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  color: RGBA,
  selection?: Uint8ClampedArray | null,
): void {
  const total = width * height;
  for (let i = 0; i < total; i++) {
    if (selection && selection[i] === 0) continue;
    writeColor(pixels, i * 4, color);
  }
}
