/**
 * 面積平均で縮小した、明示的に準備されたブラシ先端。
 * 描画は公開 alpha 配列と独立したスナップショットを使う。
 * 各辺を ceil(n / 2) で縮め、両辺が 1 になるまで各画素 4 バイトを保持する。
 */
import type { TipAlpha } from '../types';
import { registerTipSampler, sampleTip } from './tip-stamp';

/** 1 ミップレベルの alpha 画像。data.length は必ず width*height。 */
export interface TipMipLevel {
  width: number;
  height: number;
  data: Float32Array;
}

/** createTipMipChain が返す明示スナップショット。 */
export interface TipMipChain {
  /** 元 tip の物理幅(geometry 用)。 */
  width: number;
  /** 元 tip の物理高さ(geometry 用)。 */
  height: number;
  /** 所有権を持つ level0 スナップショット(levels[0] と同一オブジェクト)。 */
  level0: TipMipLevel;
  /** levels[0] が元寸法、以降 ceil-half の面積平均。 */
  levels: TipMipLevel[];
  /** 全レベルの data.byteLength 合計(バイト)。 */
  byteLength: number;
}

declare const validatedTip: unique symbol;
type ValidTipAlpha = TipAlpha & { readonly [validatedTip]: true };

export function validateTipDimensions(width: number, height: number, length: number, channels: number): void {
  const count = width * height * channels;
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0
    || !Number.isSafeInteger(count) || length !== count) {
    throw new RangeError('Tip dimensions and data length do not match');
  }
}

function validateTip(tip: TipAlpha): asserts tip is ValidTipAlpha {
  validateTipDimensions(tip.width, tip.height, tip.data.length, 1);
}

/**
 * 面積平均で src(sw x sh) を dst(dw x dh) へ縮小する。
 *
 * 各出力セルは入力座標で [ox*sw/dw, (ox+1)*sw/dw) x [oy*sh/dh, (oy+1)*sh/dh)
 * を覆う。入力セルとの重なり面積を重みにし、重み合計で正規化するので、
 * ceil-half で端が半端になっても平均値が保存される。
 */
function areaDownsample(
  src: Float32Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Float32Array {
  const out = new Float32Array(dw * dh);
  const scaleX = sw / dw;
  const scaleY = sh / dh;

  for (let oy = 0; oy < dh; oy += 1) {
    const y0 = oy * scaleY;
    const y1 = y0 + scaleY;
    const iyStart = Math.floor(y0);
    const iyEnd = Math.min(sh - 1, Math.ceil(y1) - 1);

    for (let ox = 0; ox < dw; ox += 1) {
      const x0 = ox * scaleX;
      const x1 = x0 + scaleX;
      const ixStart = Math.floor(x0);
      const ixEnd = Math.min(sw - 1, Math.ceil(x1) - 1);

      let sum = 0;
      let weight = 0;

      for (let iy = iyStart; iy <= iyEnd; iy += 1) {
        const wy = Math.min(iy + 1, y1) - Math.max(iy, y0);
        if (wy <= 0) continue;
        const row = iy * sw;

        for (let ix = ixStart; ix <= ixEnd; ix += 1) {
          const wx = Math.min(ix + 1, x1) - Math.max(ix, x0);
          if (wx <= 0) continue;

          const w = wx * wy;
          sum += src[row + ix] * w;
          weight += w;
        }
      }

      out[oy * dw + ox] = weight > 0 ? sum / weight : 0;
    }
  }

  return out;
}

const nextLevelSize = (n: number): number => Math.ceil(n / 2);

/**
 * tip の明示スナップショットからミップチェーンを構築する。
 *
 * - width/height は正の整数、data.length === width*height を要求する。
 * - 入力 data はコピーし、以降も一切書き換えない。
 * - 前レベルから幅・高さを ceil(n/2) ずつ縮小し、両方が 1 になるまで続ける。
 * - 1x1 の tip は level0 のみ(levels.length === 1)。
 */
export function createTipMipChain(tip: TipAlpha): TipMipChain {
  validateTip(tip);
  return buildTipMipChain(tip);
}

function buildTipMipChain(tip: ValidTipAlpha): TipMipChain {
  const level0: TipMipLevel = {
    width: tip.width,
    height: tip.height,
    data: new Float32Array(tip.data),
  };

  const levels: TipMipLevel[] = [level0];
  let current = level0;

  while (current.width > 1 || current.height > 1) {
    const width = nextLevelSize(current.width);
    const height = nextLevelSize(current.height);
    const data = areaDownsample(current.data, current.width, current.height, width, height);
    current = { width, height, data };
    levels.push(current);
  }

  let byteLength = 0;
  for (const level of levels) {
    byteLength += level.data.byteLength;
  }

  return {
    width: tip.width,
    height: tip.height,
    level0,
    levels,
    byteLength,
  };
}

/**
 * スタンプの物理サイズ size に対して使うレベル番号を選ぶ。
 *
 * level = floor(log2(max(originalWidth, originalHeight) / size)) を
 * [0, levels.length-1] へクランプする。size が元の最長辺以上なら level0。
 * size<=0 / 非有限 / 空チェーンは安全側で 0 を返す(stampTip 側の no-op 判定が
 * 先に走るため、通常はここへ負値は来ない)。
 */
export function selectTipMipLevel(chain: TipMipChain, size: number): number {
  const maxLevel = chain.levels.length - 1;
  if (maxLevel <= 0) return 0;
  if (!(size > 0) || !Number.isFinite(size)) return 0;

  const longest = Math.max(chain.width, chain.height);
  if (longest <= 0) return 0;

  const ratio = longest / size;
  if (!Number.isFinite(ratio) || ratio <= 1) return 0;

  const level = Math.floor(Math.log2(ratio));
  if (!Number.isFinite(level)) return maxLevel;

  return Math.min(maxLevel, Math.max(0, level));
}

/**
 * 通常の先端とは別の参照を作り、すべての打点サイズで非公開の画像を使う。
 * 非公開レベルはこの先端が使われなくなれば解放対象になる。
 */
export function createMipTip(source: TipAlpha): TipAlpha {
  const chain = createTipMipChain(source);
  const { width, height } = chain;
  const tip = { width, height, data: source.data };

  registerTipSampler(tip, (size) => {
    const level = chain.levels[selectTipMipLevel(chain, size)];
    if (level === chain.level0) return (x, y) => sampleTip(level, x, y);

    const scaleX = level.width / width;
    const scaleY = level.height / height;
    return (x, y) => sampleTip(level, (x + 0.5) * scaleX - 0.5, (y + 0.5) * scaleY - 0.5);
  });
  return tip;
}
