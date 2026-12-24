/**
 * 写真 → 線画・スクリーントーン抽出(DOM 非依存の純関数)。
 * 透過部分は白い紙とみなして輝度を作る。線は Sobel の勾配を非極大抑制で 1px に絞ってから太らせる。
 */
import { luma } from './pixel-utils';
import { boxBlurChannel } from './sketch';

export interface PhotoLineartOptions {
  /** 1..100 (higher = more edges detected, default 55) */
  readonly edgeSensitivity: number;
  /** 1..4 px line dilation thickness (default 1) */
  readonly lineThickness: number;
  /** 0..3 pre-blur / despeckle radius (default 1) */
  readonly denoise: number;
  /** 0..120 black shadow fill threshold (0 = off, default 32) */
  readonly blackFill: number;
  /** true = black lines on transparent bg; false = black lines on white bg */
  readonly transparentBg: boolean;
  /** whether to also generate a halftone tone layer */
  readonly extractTone: boolean;
  /** 2 | 3 tonal steps for screentone */
  readonly toneLevels: 2 | 3;
  /** 4..16 px dot cell size (higher = coarser dots, default 6) */
  readonly toneDotSize: number;
}

export interface PhotoLineartResult {
  lineart: Uint8ClampedArray;
  tone: Uint8ClampedArray | null;
}

export const DEFAULT_PHOTO_LINEART_OPTIONS: PhotoLineartOptions = Object.freeze({
  edgeSensitivity: 55,
  lineThickness: 1,
  denoise: 1,
  blackFill: 32,
  transparentBg: true,
  extractTone: false,
  toneLevels: 2,
  toneDotSize: 6,
});

export const PHOTO_LINEART_LIMITS = {
  edgeSensitivity: [1, 100],
  lineThickness: [1, 4],
  denoise: [0, 3],
  blackFill: [0, 120],
  toneDotSize: [4, 16],
} as const;

/** [この輝度未満, 網点の面積率]。暗い段から並べる。200 以上は網点なし。 */
const TONE_STEPS: Record<2 | 3, readonly (readonly [number, number])[]> = {
  2: [[96, 0.55], [200, 0.25]],
  3: [[72, 0.6], [136, 0.4], [200, 0.2]],
};

/** 中心との輝度差がこれ以上の画素はトーンの平均に入れない(粒状ノイズの振れより大きい値)。 */
const TONE_EDGE_KEEP = 40;

/** 感度 1 と 100 のしきい値(勾配 / 4)。間は等比で補間する。 */
const EDGE_THRESHOLD_MAX = 128;
const EDGE_THRESHOLD_MIN = 8;

export function sanitizePhotoLineartOptions(raw: unknown): PhotoLineartOptions {
  const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const defaults = DEFAULT_PHOTO_LINEART_OPTIONS;
  const int = (key: keyof typeof PHOTO_LINEART_LIMITS): number => {
    const value = source[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) return defaults[key];
    const [min, max] = PHOTO_LINEART_LIMITS[key];
    return Math.min(max, Math.max(min, Math.round(value)));
  };
  const flag = (key: 'transparentBg' | 'extractTone'): boolean => {
    const value = source[key];
    return typeof value === 'boolean' ? value : defaults[key];
  };
  return {
    edgeSensitivity: int('edgeSensitivity'),
    lineThickness: int('lineThickness'),
    denoise: int('denoise'),
    blackFill: int('blackFill'),
    transparentBg: flag('transparentBg'),
    extractTone: flag('extractTone'),
    toneLevels: source.toneLevels === 3 ? 3 : source.toneLevels === 2 ? 2 : defaults.toneLevels,
    toneDotSize: int('toneDotSize'),
  };
}

const MAX_SIDE = 16_384;
const MAX_PIXELS = 67_108_864;

function validSize(src: Uint8ClampedArray, width: number, height: number): boolean {
  return src instanceof Uint8ClampedArray
    && Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0
    && width <= MAX_SIDE && height <= MAX_SIDE && width * height <= MAX_PIXELS
    && src.length >= width * height * 4;
}

/** 勾配の尾根だけを残し、線の被覆率(0..255)にする。端数の位置は隣の画素へ配ってジャギーを抑える。 */
function ridgeCoverage(gray: Float32Array, width: number, height: number, sensitivity: number): Uint8ClampedArray {
  const count = width * height;
  const magnitude = new Float32Array(count);
  let gx = 0;
  let gy = 0;
  const sobel = (x: number, y: number) => {
    const left = x > 0 ? x - 1 : 0;
    const right = x < width - 1 ? x + 1 : x;
    const up = (y > 0 ? y - 1 : 0) * width;
    const row = y * width;
    const down = (y < height - 1 ? y + 1 : y) * width;
    gx = gray[up + right] - gray[up + left] + 2 * (gray[row + right] - gray[row + left])
      + gray[down + right] - gray[down + left];
    gy = gray[down + left] - gray[up + left] + 2 * (gray[down + x] - gray[up + x])
      + gray[down + right] - gray[up + right];
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      sobel(x, y);
      magnitude[y * width + x] = Math.hypot(gx, gy) / 4;
    }
  }

  const amount = (sensitivity - 1) / 99;
  const threshold = EDGE_THRESHOLD_MAX * (EDGE_THRESHOLD_MIN / EDGE_THRESHOLD_MAX) ** amount;
  const low = threshold * 0.7;
  const high = threshold * 1.4;
  const coverage = new Uint8ClampedArray(count);
  const at = (x: number, y: number) => (
    x < 0 || y < 0 || x >= width || y >= height ? 0 : magnitude[y * width + x]
  );
  const put = (x: number, y: number, value: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const index = y * width + x;
    if (value > coverage[index]) coverage[index] = value;
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const m = magnitude[y * width + x];
      if (m <= low) continue;
      sobel(x, y);
      const ax = Math.abs(gx);
      const ay = Math.abs(gy);
      // 勾配方向を 4 方向へ丸める。
      const dx = ay > ax * 2.414 ? 0 : 1;
      const dy = ax > ay * 2.414 ? 0 : dx === 1 && gx * gy < 0 ? -1 : 1;
      const previous = at(x - dx, y - dy);
      const next = at(x + dx, y + dy);
      // 片側だけ等号を許し、同じ強さが 2 画素並んでも尾根を 1 本にする。
      if (!(m > previous && m >= next)) continue;
      const value = Math.min(1, (m - low) / (high - low)) * 255;
      put(x, y, value);
      const offset = (0.5 * (previous - next)) / (previous - 2 * m + next);
      const side = offset > 0 ? 1 : -1;
      put(x + side * dx, y + side * dy, value * Math.abs(offset));
    }
  }
  return coverage;
}

/** 正方形(3px 以上は角を落とす)の膨張で、線を太さ分だけ広げる。 */
function dilate(coverage: Uint8ClampedArray, width: number, height: number, thickness: number): Uint8ClampedArray {
  if (thickness <= 1) return coverage;
  const start = -Math.floor((thickness - 1) / 2);
  const end = start + thickness - 1;
  const offsets: [number, number][] = [];
  for (let dy = start; dy <= end; dy++) {
    for (let dx = start; dx <= end; dx++) {
      const corner = thickness > 2 && (dx === start || dx === end) && (dy === start || dy === end);
      if (!corner) offsets.push([dx, dy]);
    }
  }
  const out = new Uint8ClampedArray(coverage.length);
  for (let index = 0; index < coverage.length; index++) {
    const value = coverage[index];
    if (value === 0) continue;
    const x = index % width;
    const y = (index - x) / width;
    for (const [dx, dy] of offsets) {
      const tx = x + dx;
      const ty = y + dy;
      if (tx < 0 || ty < 0 || tx >= width || ty >= height) continue;
      const target = ty * width + tx;
      if (value > out[target]) out[target] = value;
    }
  }
  return out;
}

/**
 * 粒状ノイズがしきい値をまたぐと網点の境目が砂状になるので、トーン用の輝度を横 → 縦の順にならす。
 * 輪郭の向こう側の画素は平均に入れないため、暗い形の周りに中間調の縁取りができない。
 */
function smoothKeepingEdges(source: Float32Array, width: number, height: number, radius: number): Float32Array {
  const pass = (input: Float32Array, length: number, lines: number, step: number, lineStep: number) => {
    const out = new Float32Array(input.length);
    for (let line = 0; line < lines; line++) {
      const start = line * lineStep;
      for (let i = 0; i < length; i++) {
        const center = input[start + i * step];
        const last = Math.min(length - 1, i + radius);
        let sum = 0;
        let used = 0;
        for (let j = Math.max(0, i - radius); j <= last; j++) {
          const value = input[start + j * step];
          if (Math.abs(value - center) >= TONE_EDGE_KEEP) continue;
          sum += value;
          used++;
        }
        out[start + i * step] = sum / used;
      }
    }
    return out;
  };
  return pass(pass(source, width, height, 1, width), height, width, width, 1);
}

/** 45 度に傾けた格子の円形網点。黒 + アルファで、明部は完全な透明のまま残す。 */
function screentone(
  gray: Float32Array, width: number, height: number, levels: 2 | 3, cell: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  const steps = TONE_STEPS[levels].map(([below, density]) => [below, cell * Math.sqrt(density / Math.PI)] as const);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = gray[y * width + x];
      const step = steps.find(([below]) => value < below);
      if (!step) continue;
      const u = (x + y + 1) * Math.SQRT1_2;
      const v = (y - x) * Math.SQRT1_2;
      const du = u - (Math.floor(u / cell) + 0.5) * cell;
      const dv = v - (Math.floor(v / cell) + 0.5) * cell;
      out[(y * width + x) * 4 + 3] = (step[1] - Math.hypot(du, dv) + 0.5) * 255;
    }
  }
  return out;
}

export function extractPhotoLineart(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  options?: Partial<PhotoLineartOptions>,
): PhotoLineartResult {
  const o = sanitizePhotoLineartOptions(options);
  if (!validSize(src, width, height)) return { lineart: new Uint8ClampedArray(0), tone: null };

  const count = width * height;
  const source = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const p = i * 4;
    source[i] = 255 - (255 - luma(src[p], src[p + 1], src[p + 2])) * (src[p + 3] / 255);
  }
  const gray = o.denoise > 0 ? boxBlurChannel(source, width, height, o.denoise) : source;
  const ink = dilate(ridgeCoverage(gray, width, height, o.edgeSensitivity), width, height, o.lineThickness);

  const lineart = new Uint8ClampedArray(count * 4);
  const ramp = Math.min(8, o.blackFill);
  for (let i = 0; i < count; i++) {
    let alpha = ink[i];
    if (gray[i] < o.blackFill) alpha = Math.max(alpha, Math.min(255, ((o.blackFill - gray[i]) / ramp) * 255));
    const p = i * 4;
    if (o.transparentBg) {
      lineart[p + 3] = alpha;
    } else {
      lineart[p] = lineart[p + 1] = lineart[p + 2] = 255 - alpha;
      lineart[p + 3] = 255;
    }
  }

  if (!o.extractTone) return { lineart, tone: null };
  // 粒状ノイズがしきい値をまたぐと網点の境目が砂状になるので、トーンは網点に合わせて強めにならす。
  const radius = Math.max(o.denoise, Math.min(4, Math.round(o.toneDotSize / 2)));
  const smooth = smoothKeepingEdges(source, width, height, radius);
  return { lineart, tone: screentone(smooth, width, height, o.toneLevels, o.toneDotSize) };
}

/** プレビュー用の面積平均縮小。色はアルファで重み付けし、透明画素の色が混ざらないようにする。 */
export function downscaleForPreview(
  src: Uint8ClampedArray, width: number, height: number, maxWidth: number, maxHeight: number,
): { pixels: Uint8ClampedArray; width: number; height: number; scale: number } {
  if (!validSize(src, width, height) || !(maxWidth >= 1) || !(maxHeight >= 1)) {
    return { pixels: new Uint8ClampedArray(0), width: 0, height: 0, scale: 1 };
  }
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const pixels = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const top = Math.floor((y * height) / h);
    const bottom = Math.floor(((y + 1) * height) / h);
    for (let x = 0; x < w; x++) {
      const left = Math.floor((x * width) / w);
      const right = Math.floor(((x + 1) * width) / w);
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = top; sy < bottom; sy++) {
        for (let sx = left; sx < right; sx++) {
          const p = (sy * width + sx) * 4;
          const alpha = src[p + 3];
          r += src[p] * alpha;
          g += src[p + 1] * alpha;
          b += src[p + 2] * alpha;
          a += alpha;
        }
      }
      if (a === 0) continue;
      const out = (y * w + x) * 4;
      pixels[out] = r / a;
      pixels[out + 1] = g / a;
      pixels[out + 2] = b / a;
      pixels[out + 3] = a / ((bottom - top) * (right - left));
    }
  }
  return { pixels, width: w, height: h, scale };
}
