/**
 * HIT Paint — マジックワンド選択
 *
 * 基準ピクセルの RGBA と対象ピクセルの max-channel 絶対差が
 * tolerance 以下の画素を 255、それ以外を 0 のマスクとして返す。
 */

export type MagicWandOptions = {
  antiAlias?: boolean;
  sampleSize?: 1 | 3 | 5;
  tolerance: number;
  contiguous: boolean;
};

function pixelOffset(pixelIndex: number): number {
  return pixelIndex * 4;
}

function inBounds(x: number, y: number, width: number, height: number): boolean {
  return x >= 0 && x < width && y >= 0 && y < height;
}

function clampTolerance(tolerance: number): number {
  if (!Number.isFinite(tolerance)) return 0;
  return Math.max(0, Math.min(255, tolerance));
}

function matchesSeedColor(
  pixels: Uint8ClampedArray,
  pixelIndex: number,
  sr: number,
  sg: number,
  sb: number,
  sa: number,
  tolerance: number,
): boolean {
  const i = pixelOffset(pixelIndex);
  return Math.max(
    Math.abs(pixels[i] - sr),
    Math.abs(pixels[i + 1] - sg),
    Math.abs(pixels[i + 2] - sb),
    Math.abs(pixels[i + 3] - sa),
  ) <= tolerance;
}

/**
 * 指定座標の色を基準に、色域選択マスクを生成する。
 *
 * @param pixels - RGBA バッファ (row-major, length = width * height * 4)
 * @param width - キャンバス幅
 * @param height - キャンバス高さ
 * @param x - 基準 X 座標
 * @param y - 基準 Y 座標
 * @param options - tolerance は 0..255、contiguous は 4 近傍連結のみ選択するか
 * @returns length = width * height の 0/255 選択マスク
 */
export function selectionMaskFromColor(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
  options: MagicWandOptions,
): Uint8ClampedArray {
  const total = width > 0 && height > 0 ? width * height : 0;
  const mask = new Uint8ClampedArray(total);
  if (!inBounds(x, y, width, height)) return mask;

  const tolerance = clampTolerance(options.tolerance);
  const seedIndex = y * width + x;
  const radius = ((options.sampleSize ?? 1) - 1) / 2;
  const sums = [0, 0, 0, 0];
  let count = 0;
  for (let sy = Math.max(0, y-radius); sy <= Math.min(height-1, y+radius); sy++) {
    for (let sx = Math.max(0, x-radius); sx <= Math.min(width-1, x+radius); sx++) {
      for (let c = 0; c < 4; c++) sums[c] += pixels[4 * (sy * width + sx) + c];
      count++;
    }
  }
  const [sr, sg, sb, sa] = sums.map(sum => Math.round(sum / count));
  const finish = () => {
    if (!options.antiAlias) return mask;
    const result = mask.slice();
    for (let i = 0; i < total; i++) {
      let value = mask[i] * 4;
      value += mask[i % width ? i-1 : i] + mask[(i+1) % width ? i+1 : i];
      value += (mask[i-width] ?? mask[i]) + (mask[i+width] ?? mask[i]);
      result[i] = value / 8;
    }
    return result;
  };

  if (!options.contiguous) {
    for (let i = 0; i < total; i++) {
      if (matchesSeedColor(pixels, i, sr, sg, sb, sa, tolerance)) {
        mask[i] = 255;
      }
    }
    return finish();
  }

  const visited = new Uint8Array(total);
  const stack: number[] = [seedIndex];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited[current]) continue;
    visited[current] = 1;

    if (!matchesSeedColor(pixels, current, sr, sg, sb, sa, tolerance)) continue;

    mask[current] = 255;

    const cx = current % width;
    const cy = Math.floor(current / width);
    if (cx > 0) stack.push(current - 1);
    if (cx < width - 1) stack.push(current + 1);
    if (cy > 0) stack.push(current - width);
    if (cy < height - 1) stack.push(current + width);
  }

  return finish();
}
