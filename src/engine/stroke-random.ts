/**
 * seed と step から決定論的に 0..1 未満の値を返す整数ハッシュ(US-3901)。
 *
 * mulberry32 系の 1 ショット版。同じ (seed, step) は必ず同じ値を返す。
 * Math.random は使わない(テストの決定論性のため)。
 */
export function hash01(seed: number, step: number): number {
  let h = (seed | 0) ^ Math.imul((step | 0) + 0x6d2b79f5, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 16), 0x21f0aaad);
  h = Math.imul(h ^ (h >>> 15), 0x735a2d97);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}
