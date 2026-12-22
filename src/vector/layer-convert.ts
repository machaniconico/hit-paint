/**
 * レイヤー変換の純粋ロジック(DOM 依存なし・決定論)。
 * - ベクター → ラスター: 製品経路の rasterizeVectorLayer を筆圧実装を登録した状態で呼ぶ。
 * - ラスター → ベクター: 線画は中心線(細線化)、塗りは輪郭(画素境界の追跡)でトレースする。
 * グラデーション・半透明の質感・極細ノイズは仕様として簡略化される。
 */
import type { PathPoint, RGBA } from '../types';
import { simplifyWithPressure } from './pressure-vector'; // 読み込みで筆圧ストローク実装も登録される
import { rasterizeVectorLayer, type VectorLayerData, type VectorSubpath } from './vector-layer';

export type TraceMode = 'centerline' | 'contour';

export interface RasterToVectorOptions {
  mode: TraceMode;
  /** 大きいほど薄い色も前景にする(10..245)。ignoreWhite が false の時は不透明度の下限。 */
  threshold: number;
  /** 単純化の許容誤差(トレース解像度の px、0.5..8)。 */
  simplifyTolerance: number;
  /** これより短い線・小さい領域はノイズとして捨てる(元ドキュメント px、2..30)。 */
  minPathLength: number;
  /** contour モードの代表色の数(1..8)。 */
  maxColors: number;
  /** 白を背景として扱う。 */
  ignoreWhite: boolean;
}

export interface RasterToVectorResult {
  vectorData: VectorLayerData;
  pathCount: number;
  pointCount: number;
  /** パス数・制御点数の上限で打ち切った。 */
  truncated: boolean;
  /** トレース解像度 / 元解像度(縮小しなければ 1)。 */
  scaleFactor: number;
}

export const DEFAULT_RASTER_TO_VECTOR_OPTIONS: Readonly<RasterToVectorOptions> = {
  mode: 'centerline',
  threshold: 128,
  simplifyTolerance: 1.5,
  minPathLength: 6,
  maxColors: 1,
  ignoreWhite: true,
};

export const RASTER_TO_VECTOR_LIMITS = {
  threshold: [10, 245],
  simplifyTolerance: [0.5, 8],
  minPathLength: [2, 30],
  maxColors: [1, 8],
} as const;

export const TRACE_MAX_SUBPATHS = 1000;
export const TRACE_MAX_POINTS = 12000;
const TRACE_MAX_SIDE = 1024;
const TRACE_MAX_PIXELS = 1_000_000;
const RASTERIZE_MAX_PIXELS = 1 << 26;
const MAX_THIN_ITERATIONS = 600;
const MAX_WIDTH_PROBE = 128;
const MAX_CONTOUR_LOOPS = 2000;
const MAX_CROSSING_RADIUS = 32;

/** 正の整数で、画素数が上限以内の寸法だけを受け付ける。 */
function validSize(width: number, height: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0
    && width * height <= RASTERIZE_MAX_PIXELS;
}

/** ベクターデータを RGBA へ。寸法やデータが不正なら空配列。 */
export function rasterizeVectorToPixels(
  vectorData: VectorLayerData,
  width: number,
  height: number,
  mask?: Uint8ClampedArray | null,
): Uint8ClampedArray {
  if (!validSize(width, height) || !Array.isArray(vectorData?.subpaths)) return new Uint8ClampedArray(0);
  return rasterizeVectorLayer(vectorData, width, height, mask);
}

export function sanitizeRasterToVectorOptions(raw: unknown): RasterToVectorOptions {
  const src = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const pick = (key: keyof typeof RASTER_TO_VECTOR_LIMITS): number => {
    const value = src[key];
    const [min, max] = RASTER_TO_VECTOR_LIMITS[key];
    return typeof value === 'number' && Number.isFinite(value)
      ? Math.max(min, Math.min(max, value))
      : DEFAULT_RASTER_TO_VECTOR_OPTIONS[key];
  };
  return {
    mode: src.mode === 'contour' ? 'contour' : 'centerline',
    threshold: pick('threshold'),
    simplifyTolerance: pick('simplifyTolerance'),
    minPathLength: pick('minPathLength'),
    maxColors: Math.round(pick('maxColors')),
    ignoreWhite: typeof src.ignoreWhite === 'boolean' ? src.ignoreWhite : true,
  };
}

/** トレース解像度の前景画像。全配列は外周 1px の背景を足した (w+2)×(h+2)。 */
interface Work {
  w: number;
  h: number;
  stride: number;
  /** 元座標 = (作業座標) / sx, sy */
  sx: number;
  sy: number;
  mask: Uint8Array;
  /** 縮小ブロック内の前景画素の割合(等倍なら 0 か 1)。 */
  coverage: Float32Array;
  color: Uint8ClampedArray;
}

function buildWork(pixels: Uint8ClampedArray, width: number, height: number, options: RasterToVectorOptions): Work {
  const scale = Math.min(1, TRACE_MAX_SIDE / Math.max(width, height), Math.sqrt(TRACE_MAX_PIXELS / (width * height)));
  const w = Math.max(1, Math.floor(width * scale));
  const h = Math.max(1, Math.floor(height * scale));
  const stride = w + 2;
  const size = stride * (h + 2);
  const total = new Uint32Array(size);
  const count = new Uint32Array(size);
  const sums = new Float64Array(size * 4);
  const columns = new Int32Array(width);
  for (let x = 0; x < width; x++) columns[x] = Math.min(w - 1, Math.floor((x * w) / width)) + 1;
  const { threshold, ignoreWhite } = options;

  for (let y = 0; y < height; y++) {
    const row = (Math.min(h - 1, Math.floor((y * h) / height)) + 1) * stride;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const at = row + columns[x];
      total[at]++;
      const a = pixels[i + 3];
      if (a === 0) continue;
      if (ignoreWhite) {
        // 白地へ合成した最小チャンネルで判定する。黄色などの明るい有彩色を白と混同しない。
        const darkest = Math.min(pixels[i], pixels[i + 1], pixels[i + 2]);
        if (255 - ((255 - darkest) * a) / 255 >= threshold) continue;
      } else if (a < threshold) continue;
      count[at]++;
      sums[at * 4] += pixels[i];
      sums[at * 4 + 1] += pixels[i + 1];
      sums[at * 4 + 2] += pixels[i + 2];
      sums[at * 4 + 3] += a;
    }
  }

  const mask = new Uint8Array(size);
  const coverage = new Float32Array(size);
  const color = new Uint8ClampedArray(size * 4);
  // 縮小時は 1px 線がブロックの一部しか占めないので、下限を縮小率に合わせて下げる。
  const minCoverage = scale < 1 ? Math.min(0.2, scale * 0.75) : 0.5;
  for (let at = 0; at < size; at++) {
    const n = count[at];
    if (n === 0 || n / total[at] < minCoverage) continue;
    mask[at] = 1;
    coverage[at] = n / total[at];
    for (let c = 0; c < 4; c++) color[at * 4 + c] = sums[at * 4 + c] / n;
  }
  return { w, h, stride, sx: w / width, sy: h / height, mask, coverage, color };
}

/** 8 近傍(N, NE, E, SE, S, SW, W, NW)。 */
function neighborOffsets(stride: number): number[] {
  return [-stride, -stride + 1, 1, stride + 1, stride, stride - 1, -1, -stride - 1];
}

/**
 * Zhang-Suen 細線化。2px 幅の斜め線が消えないよう近傍数の下限は 3(Lü-Wang の修正)。
 * 変化し得る境界画素だけを走査し、反復回数にも上限を置く。
 */
function thin(mask: Uint8Array, stride: number): Uint8Array {
  const skel = mask.slice();
  const off = neighborOffsets(stride);
  const queued = new Uint8Array(skel.length);
  let candidates: number[] = [];
  for (let p = 0; p < skel.length; p++) {
    if (!skel[p]) continue;
    if (off.some((o) => !skel[p + o])) {
      queued[p] = 1;
      candidates.push(p);
    }
  }
  const n = new Uint8Array(8);
  for (let iteration = 0; iteration < MAX_THIN_ITERATIONS; iteration++) {
    let removedAny = false;
    for (let step = 0; step < 2; step++) {
      const removed: number[] = [];
      for (const p of candidates) {
        if (!skel[p]) continue;
        let b = 0;
        for (let d = 0; d < 8; d++) b += n[d] = skel[p + off[d]];
        if (b < 3 || b > 6) continue;
        let a = 0;
        for (let d = 0; d < 8; d++) if (!n[d] && n[(d + 1) % 8]) a++;
        if (a !== 1) continue;
        const [north, , east, , south, , west] = n;
        if (step === 0 ? (north & east & south) || (east & south & west) : (north & east & west) || (north & south & west)) continue;
        removed.push(p);
      }
      if (!removed.length) continue;
      removedAny = true;
      for (const p of removed) skel[p] = 0;
      for (const p of removed) {
        for (const o of off) {
          const q = p + o;
          if (skel[q] && !queued[q]) {
            queued[q] = 1;
            candidates.push(q);
          }
        }
      }
      candidates = candidates.filter((p) => skel[p]);
    }
    if (!removedAny) break;
  }
  return skel;
}

/** 4 方向の連なりのうち最短のものを局所線幅とし、その重心で中心を補正する(方向別の距離変換)。 */
function probeWidth(work: Work, p: number): { width: number; dx: number; dy: number } {
  const { mask, coverage, stride } = work;
  let best = { width: Infinity, dx: 0, dy: 0 };
  for (const [ux, uy] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
    const step = uy * stride + ux;
    let sum = coverage[p];
    let moment = 0;
    for (const sign of [1, -1]) {
      for (let k = 1; k <= MAX_WIDTH_PROBE; k++) {
        const q = p + sign * k * step;
        if (q < 0 || q >= mask.length || !mask[q]) break;
        sum += coverage[q];
        moment += coverage[q] * sign * k;
      }
    }
    const width = sum * (ux && uy ? Math.SQRT2 : 1);
    if (width < best.width) best = { width, dx: (moment / sum) * ux, dy: (moment / sum) * uy };
  }
  return { ...best, width: best.width / Math.sqrt(work.sx * work.sy) };
}

interface Segment {
  pixels: number[];
  /** 端のノード。分岐は隣接する分岐画素をまとめた代表番号。 */
  a: number;
  b: number;
  loop?: boolean;
}

/** 骨格を分岐・端点で区切る。斜め隣接は 4 近傍で迂回できない時だけ辺とみなす(m-隣接)。 */
function skeletonSegments(skel: Uint8Array, stride: number) {
  const off = neighborOffsets(stride);
  const links = new Uint8Array(skel.length);
  const degree = new Uint8Array(skel.length);
  const members: number[] = [];
  for (let p = 0; p < skel.length; p++) {
    if (!skel[p]) continue;
    members.push(p);
    for (let d = 0; d < 8; d++) {
      if (!skel[p + off[d]]) continue;
      if (d % 2 && (skel[p + off[d - 1]] || skel[p + off[(d + 1) % 8]])) continue;
      links[p] |= 1 << d;
      degree[p]++;
    }
  }

  // 隣り合う分岐画素は 1 つの分岐点として扱う。
  const root = new Map<number, number>();
  const clusters = new Map<number, number[]>();
  for (const start of members) {
    if (degree[start] < 3 || root.has(start)) continue;
    const cluster = [start];
    root.set(start, start);
    for (let i = 0; i < cluster.length; i++) {
      const p = cluster[i];
      for (let d = 0; d < 8; d++) {
        const q = p + off[d];
        if (links[p] & (1 << d) && degree[q] >= 3 && !root.has(q)) {
          root.set(q, start);
          cluster.push(q);
        }
      }
    }
    clusters.set(start, cluster);
  }

  const used = new Uint8Array(skel.length);
  const segments: Segment[] = [];
  const walk = (start: number, first: number, loop: boolean) => {
    const pixels = [start];
    let p = start;
    let d = first;
    for (;;) {
      used[p] |= 1 << d;
      p += off[d];
      used[p] |= 1 << ((d + 4) % 8);
      pixels.push(p);
      if (degree[p] !== 2) break;
      const free = links[p] & ~used[p];
      if (!free) break;
      d = Math.log2(free & -free);
    }
    segments.push({ pixels, a: root.get(start) ?? start, b: root.get(p) ?? p, loop });
  };
  const walkAll = (p: number, loop: boolean) => {
    for (let d = 0; d < 8; d++) if (links[p] & ~used[p] & (1 << d)) walk(p, d, loop);
  };
  for (const p of members) if (degree[p] !== 2) walkAll(p, false);
  for (const p of members) if (degree[p] === 2) walkAll(p, true);
  const dots = members.filter((p) => degree[p] === 0);
  return { segments, degree, clusters, dots };
}

/** ひげと短いノイズを捨て、残りが 2 本だけになった節点はつなぎ直す。 */
function pruneAndJoin(
  work: Work,
  graph: ReturnType<typeof skeletonSegments>,
  minPathLength: number,
): Segment[] {
  const { stride } = work;
  const scale = Math.sqrt(work.sx * work.sy);
  const lengthOf = (pixels: number[]) => {
    let length = 0;
    for (let i = 1; i < pixels.length; i++) {
      const diff = Math.abs(pixels[i] - pixels[i - 1]);
      length += diff === 1 || diff === stride ? 1 : Math.SQRT2;
    }
    return length / scale;
  };
  const kept = graph.segments.filter((segment) => {
    const { a, b, pixels } = segment;
    const forkA = graph.clusters.has(a);
    const forkB = graph.clusters.has(b);
    if (forkA && forkB) return !(a === b && pixels.length <= 4);
    const length = lengthOf(pixels);
    if (forkA || forkB) {
      return length >= Math.max(minPathLength, probeWidth(work, pixels[forkA ? 0 : pixels.length - 1]).width);
    }
    if (segment.loop) return length >= minPathLength;
    return length + probeWidth(work, pixels[pixels.length >> 1]).width >= minPathLength;
  });

  const at = new Map<number, number[]>();
  kept.forEach((segment, index) => {
    for (const node of [segment.a, segment.b]) {
      const list = at.get(node);
      if (list) list.push(index);
      else at.set(node, [index]);
    }
  });
  const visited = new Uint8Array(kept.length);
  const joined: Segment[] = [];
  kept.forEach((segment, index) => {
    if (visited[index]) return;
    visited[index] = 1;
    const chain: Segment = { ...segment };
    for (let side = 0; side < 2; side++) {
      // chain の b 側を伸ばし、次の周回では反転して反対側を伸ばす。
      const parts: number[][] = [chain.pixels];
      for (;;) {
        const list = at.get(chain.b);
        if (list?.length !== 2) break;
        const next = list.find((i) => !visited[i]);
        if (next === undefined) break;
        visited[next] = 1;
        const other = kept[next];
        const forward = other.a === chain.b;
        parts.push(forward ? other.pixels : [...other.pixels].reverse());
        chain.b = forward ? other.b : other.a;
      }
      chain.pixels = parts.flat().reverse();
      [chain.a, chain.b] = [chain.b, chain.a];
    }
    joined.push(chain);
  });
  return joined;
}

interface Candidate {
  subpath: VectorSubpath;
  /** 上限超過時に残す優先度(線は長さ、塗りは面積)。 */
  weight: number;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

function averageColor(color: Uint8ClampedArray, indices: readonly number[]): RGBA {
  const sum = [0, 0, 0, 0];
  for (const p of indices) for (let c = 0; c < 4; c++) sum[c] += color[p * 4 + c];
  const [r, g, b, a] = sum.map((v) => Math.round(v / indices.length));
  return { r, g, b, a };
}

/**
 * 線の色。分割した線は端が重なるので、半透明のままだと重なりだけ濃くなる。
 * 白地へ合成した不透明色にする。
 */
function inkColor(color: Uint8ClampedArray, indices: readonly number[]): RGBA {
  const { r, g, b, a } = averageColor(color, indices);
  const flat = (v: number) => Math.round(255 - ((255 - v) * a) / 255);
  return { r: flat(r), g: flat(g), b: flat(b), a: 255 };
}

/** 交差部の点の線幅を、前後の信頼できる点からの補間で置き換える(太くはしない)。 */
function relaxCrowdedWidths(points: { width: number }[], crowded: readonly boolean[]): void {
  const clear = points.map((_, i) => i).filter((i) => !crowded[i]);
  // 全点が交差部に入る短い線は、最も細い値を使う。
  const narrowest = points.reduce((min, p) => Math.min(min, p.width), Infinity);
  let next = 0;
  points.forEach((point, i) => {
    if (!crowded[i]) {
      next++;
      return;
    }
    const before = clear[next - 1];
    const after = clear[next];
    let width = narrowest;
    if (before !== undefined && after !== undefined) {
      const t = (i - before) / (after - before);
      width = points[before].width * (1 - t) + points[after].width * t;
    } else if (before !== undefined || after !== undefined) {
      width = points[before ?? after].width;
    }
    point.width = Math.min(point.width, width);
  });
}

function traceCenterline(work: Work, options: RasterToVectorOptions): Candidate[] {
  const { stride, sx, sy } = work;
  const graph = skeletonSegments(thin(work.mask, stride), stride);
  const column = (p: number) => (p % stride) - 1;
  const row = (p: number) => Math.floor(p / stride) - 1;
  const centers = new Map<number, { x: number; y: number }>();
  for (const [node, cluster] of graph.clusters) {
    centers.set(node, {
      x: cluster.reduce((sum, p) => sum + column(p), 0) / cluster.length + 0.5,
      y: cluster.reduce((sum, p) => sum + row(p), 0) / cluster.length + 0.5,
    });
  }

  // 交差部の周囲は線幅も重心も当てにならないので、後で周囲の値から決め直す。
  const crowded = new Uint8Array(work.mask.length);
  for (const node of graph.clusters.keys()) {
    const radius = Math.min(MAX_CROSSING_RADIUS, Math.ceil(probeWidth(work, node).width * Math.sqrt(sx * sy)));
    const center = centers.get(node)!;
    const x = Math.round(center.x - 0.5);
    const y = Math.round(center.y - 0.5);
    for (let dy = Math.max(-radius, -y); dy <= Math.min(radius, work.h - 1 - y); dy++) {
      for (let dx = Math.max(-radius, -x); dx <= Math.min(radius, work.w - 1 - x); dx++) {
        if (dx * dx + dy * dy <= radius * radius) crowded[(y + dy + 1) * stride + x + dx + 1] = 1;
      }
    }
  }

  const candidates: Candidate[] = [];
  for (const segment of pruneAndJoin(work, graph, options.minPathLength)) {
    const { pixels } = segment;
    const points = pixels.map((p) => {
      const probe = probeWidth(work, p);
      const shift = crowded[p] ? 0 : 1;
      return { x: column(p) + 0.5 + probe.dx * shift, y: row(p) + 0.5 + probe.dy * shift, width: probe.width };
    });
    relaxCrowdedWidths(points, pixels.map((p) => crowded[p] === 1));
    const last = points.length - 1;
    // 端は分岐点へ揃え、線同士が離れないようにする。
    for (const [end, inner, node] of [[0, 1, segment.a], [last, last - 1, segment.b]]) {
      const center = centers.get(node);
      if (center && last > 0) points[end] = { ...center, width: points[inner].width };
    }
    const widths = points.map((_, i) => {
      const window = points.slice(Math.max(0, i - 2), i + 3);
      return window.reduce((sum, p) => sum + p.width, 0) / window.length;
    });
    // 交差部の膨らみで線幅全体が太らないよう、最大値ではなく 95 パーセンタイルを基準にする。
    const sorted = [...widths].sort((a, b) => a - b);
    const width = Math.max(1, sorted[Math.floor((sorted.length - 1) * 0.95)]);
    const smooth: PathPoint[] = points.map((p, i) => {
      const inner = i > 0 && i < last;
      return {
        x: inner ? (points[i - 1].x + 2 * p.x + points[i + 1].x) / 4 : p.x,
        y: inner ? (points[i - 1].y + 2 * p.y + points[i + 1].y) / 4 : p.y,
        pressure: Math.round(Math.max(0.1, Math.min(1, widths[i] / width)) * 1000) / 1000,
      };
    });
    const simplified = simplifyWithPressure(smooth, options.simplifyTolerance)
      .map((p) => ({ x: round2(p.x / sx), y: round2(p.y / sy), pressure: p.pressure }));
    candidates.push({
      subpath: {
        path: { closed: false, points: simplified },
        fill: null,
        stroke: { color: inkColor(work.color, pixels), width: round2(width) },
      },
      weight: pixels.length,
    });
  }

  // 細線化で 1 画素になる塗りの点(瞳など)は、その太さの短い線として残す。
  for (const p of graph.dots) {
    const probe = probeWidth(work, p);
    if (probe.width < options.minPathLength) continue;
    const x = column(p) + 0.5 + probe.dx;
    const y = round2((row(p) + 0.5 + probe.dy) / sy);
    candidates.push({
      subpath: {
        path: {
          closed: false,
          points: [-0.25, 0.25].map((d) => ({ x: round2((x + d) / sx), y, pressure: 1 })),
        },
        fill: null,
        stroke: { color: inkColor(work.color, [p]), width: round2(probe.width) },
      },
      weight: 1,
    });
  }
  return candidates;
}

/** 前景を代表色へ分ける。4bit/ch のビンを使い、乱数を使わずに選ぶ。 */
function quantize(work: Work, maxColors: number): { color: RGBA; members: number[] }[] {
  const bins = new Map<number, number[]>();
  for (let p = 0; p < work.mask.length; p++) {
    if (!work.mask[p]) continue;
    const key = ((work.color[p * 4] >> 4) << 8) | ((work.color[p * 4 + 1] >> 4) << 4) | (work.color[p * 4 + 2] >> 4);
    const bin = bins.get(key);
    if (bin) bin.push(p);
    else bins.set(key, [p]);
  }
  const entries = [...bins.values()]
    .map((members) => ({ members, color: averageColor(work.color, members) }))
    .sort((a, b) => b.members.length - a.members.length);
  if (!entries.length) return [];
  const distance = (a: RGBA, b: RGBA) => (a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2;
  const nearest = (color: RGBA, palette: readonly RGBA[]) => {
    let best = 0;
    for (let i = 1; i < palette.length; i++) if (distance(color, palette[i]) < distance(color, palette[best])) best = i;
    return best;
  };

  // 画素数の多い色から始め、遠くて画素の多い色を足す。近い色は足さない。
  let palette = [entries[0].color];
  while (palette.length < maxColors) {
    let pick: RGBA | undefined;
    let score = 0;
    for (const entry of entries) {
      const d = distance(entry.color, palette[nearest(entry.color, palette)]);
      if (d < 32 * 32) continue;
      const value = d * Math.sqrt(entry.members.length);
      if (value > score) {
        score = value;
        pick = entry.color;
      }
    }
    if (!pick) break;
    palette.push(pick);
  }

  let groups: number[][] = [];
  for (let round = 0; round < 4; round++) {
    groups = palette.map(() => []);
    const sums = palette.map(() => [0, 0, 0, 0]);
    for (const { color, members } of entries) {
      const i = nearest(color, palette);
      for (const p of members) groups[i].push(p);
      [color.r, color.g, color.b, color.a].forEach((v, c) => { sums[i][c] += v * members.length; });
    }
    palette = palette.map((previous, i) => {
      if (!groups[i].length) return previous;
      const [r, g, b, a] = sums[i].map((v) => Math.round(v / groups[i].length));
      return { r, g, b, a };
    });
  }
  return palette.map((color, i) => ({ color, members: groups[i] })).filter((g) => g.members.length);
}

interface Loop {
  points: PathPoint[];
  /** 画面座標で外周が正、穴が負。 */
  area: number;
  /** 穴の内側にある画素中心。 */
  inside: PathPoint;
}

function signedArea(points: readonly PathPoint[]): number {
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

/** 画素の辺を、色のある側を右手に見て辿り、閉ループにする(角の頂点だけを残す)。 */
function traceLoops(work: Work, members: readonly number[]): Loop[] {
  const { w, h, stride } = work;
  const inColor = new Uint8Array(stride * (h + 2));
  for (const p of members) inColor[p] = 1;
  const vw = w + 1;
  const edges = new Uint8Array(vw * (h + 1)); // bit: 0=東 1=南 2=西 3=北
  for (const p of members) {
    const x = (p % stride) - 1;
    const y = Math.floor(p / stride) - 1;
    const v = y * vw + x;
    if (!inColor[p - stride]) edges[v] |= 1;
    if (!inColor[p + 1]) edges[v + 1] |= 2;
    if (!inColor[p + stride]) edges[v + vw + 1] |= 4;
    if (!inColor[p - 1]) edges[v + vw] |= 8;
  }
  const move = [1, vw, -1, -vw];
  const loops: Loop[] = [];
  for (let start = 0; start < edges.length; start++) {
    while (edges[start]) {
      const first = Math.log2(edges[start] & -edges[start]);
      const points: PathPoint[] = [];
      let v = start;
      let dir = first;
      let previous = -1;
      do {
        edges[v] &= ~(1 << dir);
        if (dir !== previous) points.push({ x: v % vw, y: Math.floor(v / vw) });
        previous = dir;
        v += move[dir];
        // 斜めに接する画素を別の輪にするため、右折 → 直進 → 左折の順で選ぶ。
        const next = [(dir + 1) % 4, dir, (dir + 3) % 4].find((d) => edges[v] & (1 << d));
        if (next === undefined) break;
        dir = next;
      } while (v !== start || edges[v] & (1 << dir));
      const dx = [1, 0, -1, 0][first];
      const dy = [0, 1, 0, -1][first];
      loops.push({
        points,
        area: signedArea(points),
        inside: {
          x: (start % vw) + dx * 0.5 + dy * 0.5,
          y: Math.floor(start / vw) + dy * 0.5 - dx * 0.5,
        },
      });
    }
  }
  return loops;
}

/** 閉ループを、始点とそこから最も遠い点で 2 本に分けて単純化する。 */
function simplifyLoop(points: readonly PathPoint[], tolerance: number): PathPoint[] {
  let far = 0;
  let farthest = -1;
  points.forEach((p, i) => {
    const d = (p.x - points[0].x) ** 2 + (p.y - points[0].y) ** 2;
    if (d > farthest) {
      farthest = d;
      far = i;
    }
  });
  const head = simplifyWithPressure(points.slice(0, far + 1), tolerance);
  const tail = simplifyWithPressure([...points.slice(far), points[0]], tolerance);
  const out = head.concat(tail.slice(1, -1));
  // 許容誤差より細い形は線に潰れるので、元の頂点を残す。
  return out.length >= 3 ? out : points.map((p) => ({ ...p }));
}

function contains(polygon: readonly PathPoint[], p: PathPoint): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < a.x + ((p.y - a.y) / (b.y - a.y)) * (b.x - a.x)) inside = !inside;
  }
  return inside;
}

/**
 * 穴を外周へ水平の切れ目でつなぎ、1 本の閉パスにする。塗りは subpath ごとに独立なので、
 * 穴を別パスにすると塗り潰される。水平の辺は走査線と交差しないため、切れ目は描画に現れない。
 */
function bridgeHole(ring: PathPoint[], hole: readonly PathPoint[]): PathPoint[] | null {
  let start = 0;
  for (let i = 1; i < hole.length; i++) {
    const p = hole[i];
    if (p.x < hole[start].x || (p.x === hole[start].x && p.y < hole[start].y)) start = i;
  }
  const from = hole[start];
  let bestX = -Infinity;
  let edge = -1;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    if (a.y === b.y || (a.y - from.y) * (b.y - from.y) > 0) continue;
    const x = a.x + ((from.y - a.y) / (b.y - a.y)) * (b.x - a.x);
    if (x <= from.x && x > bestX) {
      bestX = x;
      edge = i;
    }
  }
  if (edge < 0) return null;
  const anchor = { x: bestX, y: from.y };
  const cycle = [...hole.slice(start), ...hole.slice(0, start)];
  return [
    ...ring.slice(0, edge + 1),
    anchor, ...cycle, { ...from }, { ...anchor },
    ...ring.slice(edge + 1),
  ];
}

function traceContour(work: Work, options: RasterToVectorOptions): { candidates: Candidate[]; truncated: boolean } {
  const { sx, sy } = work;
  const scale = Math.sqrt(sx * sy);
  const minArea = Math.max(4, (options.minPathLength / 2) ** 2) * scale * scale;
  const minPerimeter = options.minPathLength * scale;
  const candidates: Candidate[] = [];
  let truncated = false;

  for (const { color, members } of quantize(work, options.maxColors)) {
    let loops = traceLoops(work, members).filter((loop) => Math.abs(loop.area) >= minArea
      && loop.points.reduce((sum, p, i) => {
        const q = loop.points[(i + 1) % loop.points.length];
        return sum + Math.abs(q.x - p.x) + Math.abs(q.y - p.y);
      }, 0) >= minPerimeter);
    if (loops.length > MAX_CONTOUR_LOOPS) {
      loops = loops.sort((a, b) => Math.abs(b.area) - Math.abs(a.area)).slice(0, MAX_CONTOUR_LOOPS);
      truncated = true;
    }
    const outers = loops.filter((l) => l.area > 0).sort((a, b) => a.area - b.area);
    const holes = new Map<Loop, PathPoint[][]>();
    for (const hole of loops) {
      if (hole.area >= 0) continue;
      // 入れ子の時は、含んでいる中で最も小さい外周に属する。
      const owner = outers.find((outer) => outer.area > -hole.area && contains(outer.points, hole.inside));
      if (!owner) continue;
      const list = holes.get(owner) ?? [];
      list.push(simplifyLoop(hole.points, options.simplifyTolerance));
      holes.set(owner, list);
    }
    for (const outer of outers) {
      let ring = simplifyLoop(outer.points, options.simplifyTolerance);
      const left = (points: PathPoint[]) => points.reduce((min, p) => Math.min(min, p.x), Infinity);
      // 左の穴からつなぐと、後の穴の切れ目は手前の穴に当たり、他の穴を横切らない。
      for (const hole of (holes.get(outer) ?? []).sort((a, b) => left(a) - left(b))) {
        ring = bridgeHole(ring, hole) ?? ring;
        if (ring.length > TRACE_MAX_POINTS) break;
      }
      candidates.push({
        subpath: {
          path: { closed: true, points: ring.map((p) => ({ x: round2(p.x / sx), y: round2(p.y / sy) })) },
          fill: { ...color },
          stroke: null,
        },
        weight: outer.area,
      });
    }
  }
  // 大きい領域を先に描く。
  candidates.sort((a, b) => b.weight - a.weight);
  return { candidates, truncated };
}

/** 上限内に収まるものを優先度順に選び、元の順(描画順)で返す。 */
function limit(candidates: readonly Candidate[]): { subpaths: VectorSubpath[]; points: number; truncated: boolean } {
  const order = candidates.map((_, i) => i).sort((a, b) => candidates[b].weight - candidates[a].weight || a - b);
  const chosen: number[] = [];
  let points = 0;
  for (const i of order) {
    const n = candidates[i].subpath.path.points.length;
    if (chosen.length >= TRACE_MAX_SUBPATHS || points + n > TRACE_MAX_POINTS) continue;
    chosen.push(i);
    points += n;
  }
  chosen.sort((a, b) => a - b);
  return {
    subpaths: chosen.map((i) => candidates[i].subpath),
    points,
    truncated: chosen.length < candidates.length,
  };
}

export function traceRasterToVector(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  options?: Partial<RasterToVectorOptions>,
): RasterToVectorResult {
  const settings = sanitizeRasterToVectorOptions(options);
  if (!validSize(width, height) || pixels?.length !== width * height * 4) {
    return { vectorData: { subpaths: [] }, pathCount: 0, pointCount: 0, truncated: false, scaleFactor: 1 };
  }
  const work = buildWork(pixels, width, height, settings);
  const traced = settings.mode === 'contour'
    ? traceContour(work, settings)
    : { candidates: traceCenterline(work, settings), truncated: false };
  const { subpaths, points, truncated } = limit(traced.candidates);
  return {
    vectorData: { subpaths },
    pathCount: subpaths.length,
    pointCount: points,
    truncated: truncated || traced.truncated,
    scaleFactor: Math.min(work.sx, work.sy),
  };
}
