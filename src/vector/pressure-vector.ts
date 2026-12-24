/**
 * Phase C: CSP-Style Pressure-Aware Vector Lineart Engine.
 * - Freehand PointerSample[] -> simplified pressure-preserving VectorPath
 * - Variable-width anti-aliased rasterizer (interpolated per-point pressure & opacity)
 * - Local line-width correction (線幅修正: smooth falloff on control points within radius)
 * - Zero DOM dependencies (headless-safe).
 */
import type {
  PathPoint,
  PointerSample,
  VectorLayerData,
  VectorPath,
  VectorStroke,
} from '../types';
import { strokeToOutline } from './stroke-outline';
import { flattenPath } from './path';
import { rasterizeVectorLayer, setPressureStrokeMask } from './vector-layer';

/** 1 マスクあたりの最大画素数(これを超える寸法は空結果)。 */
const MAX_MASK_PIXELS = 1 << 28;
/** 破線 1 本のストロークで歩く区間数の上限(無限ループ・過大処理の防止)。 */
const MAX_DASH_STEPS = 1 << 22;

/** 有限な正の寸法なら整数化した値、不正(負・0・非有限)なら 0。 */
function wholeDim(v: number): number {
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/** 平坦化後の頂点。p = 筆圧(半径倍率)、o = 不透明度。 */
interface StrokeVertex {
  x: number;
  y: number;
  p: number;
  o: number;
}

interface StrokeVertexCluster {
  incoming: StrokeVertex;
  outgoing: StrokeVertex;
  join: StrokeVertex;
}

function lerpVertex(a: StrokeVertex, b: StrokeVertex, t: number): StrokeVertex {
  // 端点での丸め誤差を、隣接区間との筆圧差として扱わない。
  if (t === 0) return a;
  if (t === 1) return b;
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    p: a.p + (b.p - a.p) * t,
    o: a.o + (b.o - a.o) * t,
  };
}

function coincides(a: StrokeVertex, b: StrokeVertex): boolean {
  return Math.hypot(b.x - a.x, b.y - a.y) < 1e-9;
}

/** 未指定・非有限は 1、それ以外は 0..max にクランプ。 */
function pointAttr(v: number | undefined, max: number): number {
  return v !== undefined && Number.isFinite(v) ? Math.max(0, Math.min(max, v)) : 1;
}

function strokeVertex(q: PathPoint): StrokeVertex {
  return { x: q.x, y: q.y, p: pointAttr(q.pressure, 16), o: pointAttr(q.opacity, 1) };
}

/**
 * アンカー区間ごとに path.ts の flattenPath と同じ解釈(out/in ハンドルが両方ある区間は 3 次ベジェ)で
 * 平坦化し、区間内の弧長比で筆圧・不透明度を線形補間した頂点列を返す。
 */
export function flattenPressurePath(path: VectorPath): StrokeVertex[] {
  const pts = path.points;
  const n = pts.length;
  const out: StrokeVertex[] = n > 0 ? [strokeVertex(pts[0])] : [];
  const count = path.closed && n > 1 ? n : n - 1;
  for (let i = 0; i < count; i += 1) {
    const a = strokeVertex(pts[i]);
    const b = strokeVertex(pts[(i + 1) % n]);
    const seg = flattenPath({ closed: false, points: [pts[i], pts[(i + 1) % n]] });
    const lens = [0];
    for (let k = 1; k < seg.length; k += 1) {
      lens.push(lens[k - 1] + Math.hypot(seg[k].x - seg[k - 1].x, seg[k].y - seg[k - 1].y));
    }
    const total = lens[seg.length - 1];
    for (let k = 1; k < seg.length; k += 1) {
      const f = total > 0 && Number.isFinite(total) ? lens[k] / total : k / (seg.length - 1);
      out.push({ ...lerpVertex(a, b, f), x: seg[k].x, y: seg[k].y });
    }
  }
  return out;
}

// 整数ハッシュ。描画順や再描画回数によって粒の位置を変えない。
function grain(x: number, y: number): number {
  let n = Math.imul(x, 0x1f123bb5) ^ Math.imul(y, 0x5f356495);
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

/**
 * 筆圧・不透明度・ベジェ・破線(dash / dashArray / dashOffset)対応のストローク被覆マスク(0..255)。
 * - 筆圧/不透明度を持たない点は 1 として扱うので、均一パスでは path.ts の rasterizeStroke /
 *   rasterizeDashedStroke と同じ被覆になる。
 * - 同一ストローク内は画素ごとに最大値を取る(自己重なりで α が蓄積しない)。
 * - 寸法が不正なら空配列。線分は描画領域(半径分拡張)へクリップし、領域外の弧長は破線位相だけ
 *   解析的に進める。破線の走査回数にも上限があるので、無限大・過大な線分でも無限ループしない。
 */
export function rasterizeVectorStrokeMask(
  path: VectorPath,
  stroke: VectorStroke,
  w: number,
  h: number,
): Uint8ClampedArray {
  const width = wholeDim(w);
  const height = wholeDim(h);
  if (width * height > MAX_MASK_PIXELS) return new Uint8ClampedArray(0);
  const mask = new Uint8ClampedArray(width * height);
  const base = stroke.width / 2;
  if (width === 0 || height === 0 || !(base > 0) || !Number.isFinite(base) || path.points.length < 2) return mask;

  // 筆圧で細めても半径は 0.5px(画素中心まで届く最小値)を下回らせない。線幅自体が細い場合は線幅に従う。
  // 筆圧 1 以上の均一パスでは base 以上なので旧実装とのビット一致は保たれる。
  const minRadius = Math.min(base, 0.5);
  const tip = stroke.brushTip ?? 'round';
  const cap = stroke.lineCap ?? 'round';
  const join = stroke.lineJoin ?? 'round';
  const circular = tip === 'round' && cap === 'round' && join === 'round';
  // 局所マスクと全面マスクで同じ粒を得るため、最初のアンカーを基準にする。
  const originX = Math.floor(path.points[0].x), originY = Math.floor(path.points[0].y);
  const texture = (x: number, y: number) => grain(x - originX, y - originY);
  const write = (x: number, y: number, opacity: number, edge: number) => {
    if (tip === 'chalk') {
      const noise = texture(x, y);
      opacity *= noise < 0.16 ? 0 : 0.25 + 0.75 * noise;
    } else if (tip === 'ink') {
      opacity *= Math.min(1, 0.86 + 0.18 * edge * edge + 0.06 * texture(x, y));
    }
    const i = y * width + x;
    if (255 * opacity > mask[i]) mask[i] = 255 * opacity;
  };
  const radius = (v: StrokeVertex) => v.p === 0 ? 0 : Math.max(minRadius, base * v.p);
  // 凸側の隙間を法線の二等分線で測る。面取りは弦まで、マイターは両オフセット線まで。
  function corner(a: StrokeVertex, b: StrokeVertex, c: StrokeVertex) {
    const u = Math.hypot(b.x - a.x, b.y - a.y);
    const v = Math.hypot(c.x - b.x, c.y - b.y);
    if (!u || !v) return;
    const ux = (b.x - a.x) / u, uy = (b.y - a.y) / u;
    const vx = (c.x - b.x) / v, vy = (c.y - b.y) / v;
    const cos = Math.hypot(ux + vx, uy + vy) / 2;
    const miter = join === 'miter' && cos >= 0.25;
    const r = radius(b) * (tip === 'flat' ? 1.25 : 1);
    if (!r) return;
    const pad = miter ? r / cos : r;
    for (let y = Math.max(0, Math.floor(b.y - pad)); y < Math.min(height, b.y + pad); y++) {
      for (let x = Math.max(0, Math.floor(b.x - pad)); x < Math.min(width, b.x + pad); x++) {
        const dx = x + 0.5 - b.x, dy = y + 0.5 - b.y;
        if (dx * ux + dy * uy < 0 || dx * vx + dy * vy > 0) continue;
        const d1 = dx * uy - dy * ux, d2 = dx * vy - dy * vx;
        const edge = Math.max(Math.abs(d1), Math.abs(d2));
        if (miter ? edge <= r : Math.abs(d1 + d2) <= 2 * r * cos * cos && cos > 1e-8) {
          write(x, y, b.o, edge / r);
        }
      }
    }
  }
  const paint = (a: StrokeVertex, b: StrokeVertex, start = true, end = true): void => {
    const ra = radius(a), rb = radius(b);
    const r = Math.max(ra, rb) * (circular ? 1 : 2);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSquared = dx * dx + dy * dy;
    const length = Math.sqrt(lengthSquared);
    const ux = length ? dx / length : 1, uy = length ? dy / length : 0;
    // 固定 45° の楕円を法線に射影し、縦画に重みを付ける。
    const weight = 0.78 + 0.42 * uy * uy;
    const breadth = tip === 'flat' ? 1.25 : tip === 'calligraphy'
      ? Math.hypot(1.32 * (ux - uy), 0.32 * (ux + uy)) * Math.SQRT1_2 * weight : 1;
    const minX = Math.max(0, Math.floor(Math.min(a.x, b.x) - r));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(a.x, b.x) + r));
    const minY = Math.max(0, Math.floor(Math.min(a.y, b.y) - r));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(a.y, b.y) + r));
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const px = x + 0.5;
        const py = y + 0.5;
        const t = lengthSquared === 0
          ? 0
          : Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lengthSquared));
        const ex = px - (a.x + t * dx);
        const ey = py - (a.y + t * dy);
        const rr = ra + (rb - ra) * t;
        if (rr === 0) continue;
        const opacity = a.o + (b.o - a.o) * t;
        if (circular) {
          if (ex * ex + ey * ey <= rr * rr) write(x, y, opacity, 0);
          continue;
        }
        const along = ex * ux + ey * uy;
        const across = Math.abs(ex * uy - ey * ux);
        const outside = !length || (t === 0 && along < 0) || (t === 1 && along > 0);
        const termination = (t === 0 ? start : end) ? cap : join === 'round' ? 'round' : 'butt';
        let distance = across / breadth;
        if (outside) {
          // 方向のないドットは butt でも中心を囲む形で描く。
          if (termination === 'butt' && length) continue;
          if (termination === 'square') {
            if (Math.abs(along) > rr) continue;
          } else if (tip === 'calligraphy') {
            distance = Math.hypot((ex + ey) / 1.32, (ex - ey) / 0.32) * Math.SQRT1_2 / weight;
          } else {
            distance = Math.hypot(distance, tip === 'flat' ? along / 0.32 : along);
          }
        }
        const limit = tip === 'ink' ? rr * (0.96 + texture(x, y) * 0.1) : rr;
        if (distance <= limit) write(x, y, opacity, distance / rr);
      }
    }
  };

  walkStroke(path, stroke, paint, join === 'round' ? undefined : corner, {
    width, height, pad: v => radius(v) * (circular ? 1 : 5) + 1,
  });
  return mask;
}

/** 破線の切れ目と連続する角を、被覆マスク・SVG・アウトラインで共有する。 */
function walkStroke(
  path: VectorPath,
  stroke: VectorStroke,
  paint: (a: StrokeVertex, b: StrokeVertex, start: boolean, end: boolean) => void,
  corner?: (a: StrokeVertex, b: StrokeVertex, c: StrokeVertex) => void,
  bounds?: { width: number; height: number; pad: (v: StrokeVertex) => number },
) {
  const line: StrokeVertexCluster[] = [];
  const merge = (a: StrokeVertex, b: StrokeVertex): StrokeVertex => ({
    x: a.x, y: a.y, p: Math.max(a.p, b.p), o: Math.max(a.o, b.o),
  });
  // 同じ座標を共有し、入る区間には最初、出る区間には最後の属性を使う。
  for (const vertex of flattenPressurePath(path)) {
    const last = line[line.length - 1];
    if (last && coincides(last.incoming, vertex)) {
      last.outgoing = { ...vertex, x: last.incoming.x, y: last.incoming.y };
      last.join = merge(last.join, vertex);
    } else {
      line.push({ incoming: vertex, outgoing: vertex, join: vertex });
    }
  }
  if (path.closed && line.length > 1) {
    const first = line[0];
    // 始点の属性で描き始め、末尾クラスタの最初の属性で閉じる。
    first.outgoing = first.incoming;
    let closing = first.incoming;
    while (line.length > 1 && coincides(first.incoming, line[line.length - 1].incoming)) {
      const last = line.pop()!;
      closing = last.incoming;
      first.join = merge(first.join, last.join);
    }
    if (line.length > 1) {
      first.incoming = { ...closing, x: first.outgoing.x, y: first.outgoing.y };
      line.push(first);
    }
  }
  const pattern = (stroke.dashArray ?? stroke.dash ?? []).map((v) => (Number.isFinite(v) ? Math.max(0, v) : 0));
  const period = pattern.reduce((sum, v) => sum + v, 0);
  if (!(period > 0) || !Number.isFinite(period)) {
    if (line.length === 1) paint(line[0].join, line[0].join, true, true);
    for (let i = 0; i < line.length - 1; i += 1) {
      const a = line[i].outgoing;
      const b = line[i + 1].incoming;
      if (!Number.isFinite(a.x + a.y + b.x + b.y)) continue;
      paint(a, b, !path.closed && i === 0, !path.closed && i === line.length - 2);
      const next = line[i + 2] ?? (path.closed ? line[1] : undefined);
      if (next) corner?.(a, line[i + 1].join, next.outgoing);
    }
    return true;
  }

  const offset = stroke.dashOffset ?? 0;
  let phase = (Number.isFinite(offset) ? offset : 0) % period;
  if (phase < 0) phase += period;
  let dashIndex = 0;
  while (phase >= pattern[dashIndex]) {
    phase -= pattern[dashIndex];
    dashIndex = (dashIndex + 1) % pattern.length;
  }
  if (line.length === 1 && dashIndex % 2 === 0) paint(line[0].join, line[0].join, true, true);
  let dashRemaining = pattern[dashIndex] - phase;
  // 破線状態を距離 d だけ描かずに進める。周期で剰余を取るので d が巨大でも O(パターン長)。
  const skip = (distance: number): void => {
    if (distance < dashRemaining) {
      dashRemaining -= distance;
      return;
    }
    let d = (distance - dashRemaining) % period;
    dashIndex = (dashIndex + 1) % pattern.length;
    while (d >= pattern[dashIndex]) {
      d -= pattern[dashIndex];
      dashIndex = (dashIndex + 1) % pattern.length;
    }
    dashRemaining = pattern[dashIndex] - d;
  };
  // 出力輪郭は各区間に複数頂点必要なので巨大な破線配列の生成を制限する。
  let budget = bounds ? MAX_DASH_STEPS : 65536;
  let previous: StrokeVertex | undefined;
  // マスクの始点側キャップは、終点側の描画が継ぎ目に届くか分かるまで保留する。
  let first: { to: StrokeVertex; continues: boolean } | undefined;

  for (let i = 0; i < line.length - 1 && budget > 0; i += 1) {
    const start = line[i];
    const endVertex = line[i + 1];
    const a = start.outgoing;
    const b = endVertex.incoming;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const segmentLength = Math.sqrt(dx * dx + dy * dy);
    if (!Number.isFinite(segmentLength) || segmentLength === 0) continue;

    // 描画領域(半径 + 1px 拡張)と交差する弧長区間だけを歩く(Liang-Barsky)。
    const pad = bounds ? Math.max(bounds.pad(start.join), bounds.pad(endVertex.join)) : Infinity;
    let t0 = 0;
    let t1 = 1;
    const clip = (q: number, d: number, lo: number, hi: number): void => {
      if (d === 0) {
        if (q < lo || q > hi) t1 = -1;
        return;
      }
      const ta = (lo - q) / d;
      const tb = (hi - q) / d;
      t0 = Math.max(t0, Math.min(ta, tb));
      t1 = Math.min(t1, Math.max(ta, tb));
    };
    if (bounds) {
      clip(a.x, dx, -pad, bounds.width + pad);
      clip(a.y, dy, -pad, bounds.height + pad);
    }
    if (t1 < t0) {
      previous = undefined;
      skip(segmentLength);
      continue;
    }
    let walked = t0 * segmentLength;
    const end = t1 * segmentLength;
    if (walked > 0) skip(walked);

    while (walked < end && budget > 0) {
      budget -= 1;
      while (dashRemaining <= 0) {
        dashIndex = (dashIndex + 1) % pattern.length;
        dashRemaining = pattern[dashIndex];
      }
      const step = Math.min(dashRemaining, end - walked);
      if (dashIndex % 2 === 0 && step > 0) {
        const from = lerpVertex(a, b, walked / segmentLength);
        const to = lerpVertex(a, b, (walked + step) / segmentLength);
        const connected = walked === 0 && previous !== undefined;
        const reachesVertex = walked + step >= segmentLength;
        const continues = reachesVertex && step < dashRemaining && i + 2 < line.length;
        if (connected) corner?.(previous!, start.join, to);
        if (bounds && path.closed && i === 0 && walked === 0) {
          first = { to, continues };
        } else if (first && reachesVertex && i + 2 === line.length) {
          corner?.(from, line[0].join, first.to);
          paint(line[0].outgoing, first.to, false, !first.continues);
          paint(from, to, !connected, false);
          first = undefined;
        } else {
          paint(from, to, !connected, !continues);
        }
        previous = continues ? from : undefined;
      } else {
        previous = undefined;
      }
      walked += step;
      dashRemaining -= step;
    }
    if (end < segmentLength) skip(segmentLength - end);
  }

  if (first) paint(line[0].outgoing, first.to, true, !first.continues);

  return budget > 0;
}

// このモジュールの読み込みで製品経路(vector-layer の rasterizeVectorLayer)が筆圧を反映するようになる。
setPressureStrokeMask(rasterizeVectorStrokeMask, variableOutline);

/** SVG の固定線幅では表せない入り抜きを、アウトライン化と共通の輪郭にする。 */
export function variableOutline(path: VectorPath, stroke: VectorStroke, includeDashes = false): VectorPath[] | undefined {
  const dashed = (stroke.dashArray ?? stroke.dash)?.some(n => n > 0);
  if (!(includeDashes && dashed) && !path.points.some(p => p.pressure !== undefined && p.pressure !== 1)) return;
  const result: VectorPath[] = [];
  const pressureStep = (prev: StrokeVertex, next: StrokeVertex) => prev.p !== next.p && coincides(prev, next);
  const outline = (line: StrokeVertex[], closed = false) => {
    const points = strokeToOutline(line, {
      closed, width: stroke.width, cap: stroke.lineCap ?? 'round', join: stroke.lineJoin ?? 'round',
    });
    if (points.length >= 3) result.push({ closed: true, points });
  };
  if (!dashed) {
    const line = flattenPressurePath(path);
    const split = line.findIndex((vertex, i) => i > 0 && pressureStep(line[i - 1], vertex));
    if (split < 0 || line.every(vertex => coincides(line[0], vertex))) {
      outline(line, path.closed);
    } else {
      const outlinePart = (part: StrokeVertex[]) => {
        if (part.some(vertex => !coincides(part[0], vertex))) outline(part);
      };
      const head = line.slice(0, split);
      if (!path.closed) outlinePart(head);
      let start = split;
      for (let i = split + 1; i < line.length; i += 1) {
        if (pressureStep(line[i - 1], line[i])) {
          outlinePart(line.slice(start, i));
          start = i;
        }
      }
      // 閉パスの平坦化で付加された末尾の始点を除き、継ぎ目をまたぐ断片をつなぐ。
      outlinePart(path.closed ? line.slice(start, -1).concat(head) : line.slice(start));
    }
  } else {
    let part: StrokeVertex[] = [];
    const complete = walkStroke(path, stroke, (a, b, start, end) => {
      const prev = part[part.length - 1];
      if (start || !prev) part = [a];
      else if (pressureStep(prev, a)) {
        outline(part);
        part = [a];
      }
      part.push(b);
      if (end) { outline(part); part = []; }
    });
    if (!complete) return undefined;
    if (part.length) outline(part);
  }
  return result;
}

/** 単純化で保持する筆圧・不透明度の補間誤差の既定許容値(0..1 単位)。 */
export const DEFAULT_ATTR_TOLERANCE = 0.08;

/** 点 i の、区間 [first, last] に対する「除去時の誤差」(許容値で正規化した最大値)を返す。 */
function removalError(
  pts: readonly PathPoint[],
  first: number,
  last: number,
  i: number,
  tolerance: number,
  attrTolerance: number,
): number {
  const a = pts[first];
  const b = pts[last];
  const p = pts[i];
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq <= 1e-12 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  const xyErr = Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t)) / tolerance;
  // 除去すると点 i の筆圧・不透明度は両端からの線形補間で再構成される。その誤差も評価する。
  const attrErr = (key: 'pressure' | 'opacity'): number => {
    const va = a[key] ?? 1;
    const vb = b[key] ?? 1;
    const v = p[key] ?? 1;
    return Math.abs(v - (va + (vb - va) * t)) / attrTolerance;
  };
  return Math.max(xyErr, attrErr('pressure'), attrErr('opacity'));
}

/**
 * 筆圧・不透明度を保つ Douglas-Peucker 単純化(非再帰)。
 * XY の垂直距離誤差に加え、除去候補点での筆圧・不透明度の補間誤差も評価する。
 * インデックス区間の明示スタックで処理し、再帰や配列コピーを行わない。
 */
export function simplifyWithPressure(
  pts: readonly PathPoint[],
  tolerance: number,
  attrTolerance = DEFAULT_ATTR_TOLERANCE,
): PathPoint[] {
  if (pts.length <= 2 || !(tolerance > 0)) return pts.map((p) => ({ ...p }));
  const attrTol = attrTolerance > 0 ? attrTolerance : DEFAULT_ATTR_TOLERANCE;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: number[] = [0, pts.length - 1];
  while (stack.length > 0) {
    const last = stack.pop() as number;
    const first = stack.pop() as number;
    let maxErr = 1;
    let split = -1;
    // 分割点が端に偏り続けると O(N^2) になる(例: 筆圧が 1 点おきに振動する入力)。大きな区間では
    // 中央半分にも許容超過点があればそちらで分割し、深さを O(log N) に抑える。どの許容超過点で
    // 分割しても「除去点はすべて許容内」という DP の保証は変わらない。
    const span = last - first;
    const quarter = span > 64 ? span >> 2 : 0;
    let midErr = 1;
    let midSplit = -1;
    for (let i = first + 1; i < last; i += 1) {
      let e = removalError(pts, first, last, i, tolerance, attrTol);
      // NaN 座標は保持側に倒す(誤差不明)。
      if (Number.isNaN(e)) {
        if (split >= 0 && maxErr === Infinity) continue;
        e = Infinity;
      }
      if (e > maxErr) {
        maxErr = e;
        split = i;
      }
      if (quarter > 0 && e > midErr && i - first >= quarter && last - i >= quarter) {
        midErr = e;
        midSplit = i;
      }
    }
    if (split < 0) continue;
    if (midSplit >= 0 && (split - first < quarter || last - split < quarter)) split = midSplit;
    keep[split] = 1;
    stack.push(first, split, split, last);
  }
  const out: PathPoint[] = [];
  for (let i = 0; i < pts.length; i += 1) if (keep[i]) out.push({ ...pts[i] });
  return out;
}

/**
 * Fit a freehand PointerSample sequence into a clean pressure-preserving VectorPath.
 */
export function fitStrokeToVectorPath(
  samples: readonly PointerSample[],
  tolerancePx = 1.25,
): VectorPath {
  const raw: PathPoint[] = samples.map((s) => ({
    x: s.x,
    y: s.y,
    pressure: Math.max(0.05, Math.min(1, Number.isFinite(s.pressure) ? s.pressure : 0.5)),
  }));
  return {
    closed: false,
    points: simplifyWithPressure(raw, tolerancePx),
  };
}

/** 修正点の発生頻度(密度)。値が大きいほど制御点は少なくなる。 */
export type VectorPointDensityOptions = {
  readonly tolerancePx: number;
  readonly minSpacingPx: number;
  readonly attrTolerance: number;
};

/** 不正な項目(非数・非有限)は既定値、範囲外は端へ丸める。localStorage の値にもそのまま使える。 */
export function sanitizeVectorDensity(options: unknown): VectorPointDensityOptions {
  const src = (typeof options === 'object' && options !== null ? options : {}) as Record<string, unknown>;
  const pick = (key: keyof VectorPointDensityOptions, min: number, max: number, fallback: number): number => {
    const v = src[key];
    return typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;
  };
  return {
    tolerancePx: pick('tolerancePx', 0.2, 12, 1.25),
    minSpacingPx: pick('minSpacingPx', 0, 60, 6),
    attrTolerance: pick('attrTolerance', 0.02, 0.3, DEFAULT_ATTR_TOLERANCE),
  };
}

/** 進入方向と退出方向が 45 度を超えて折れる点。同じ位置に重なった点は飛ばして向きを測る。 */
function isSharpTurn(pts: readonly PathPoint[], i: number): boolean {
  const p = pts[i];
  const apart = (q: PathPoint) => Math.hypot(q.x - p.x, q.y - p.y) > 1e-6;
  let a = i - 1;
  while (a >= 0 && !apart(pts[a])) a -= 1;
  let b = i + 1;
  while (b < pts.length && !apart(pts[b])) b += 1;
  if (a < 0 || b >= pts.length) return false;
  const ix = p.x - pts[a].x;
  const iy = p.y - pts[a].y;
  const ox = pts[b].x - p.x;
  const oy = pts[b].y - p.y;
  return (ix * ox + iy * oy) / (Math.hypot(ix, iy) * Math.hypot(ox, oy)) < Math.cos(Math.PI / 4);
}

/** 生の点列で角の向きを測る腕の長さ(doc px)。隣の sample だけで測ると手ぶれの階段を角と誤認する。 */
const CORNER_ARM_PX = 3;
/** 端点の手前で腕がこれより短くなる位置は、向きが定まらないので角にしない。 */
const MIN_ARM_PX = 1.5;
const MAX_ARM_STEPS = 64;

/** 単純化前の点列から 45 度を超えて折れる位置を昇順で返す。近接する候補は最も鋭い 1 点にまとめる。 */
function findCorners(pts: readonly PathPoint[]): number[] {
  const n = pts.length;
  const along = new Float64Array(n);
  for (let i = 1; i < n; i += 1) along[i] = along[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  const arm = (i: number, dir: 1 | -1): PathPoint => {
    let j = i;
    for (let step = 0; step < MAX_ARM_STEPS && pts[j + dir]; step += 1) {
      j += dir;
      if (Math.hypot(pts[j].x - pts[i].x, pts[j].y - pts[i].y) >= CORNER_ARM_PX) break;
    }
    return pts[j];
  };
  /** a→p と p→b の向きの cos。どちらかの腕が MIN_ARM_PX 未満なら向きが定まらないので Infinity。 */
  const turnCos = (a: PathPoint, p: PathPoint, b: PathPoint): number => {
    const ix = p.x - a.x;
    const iy = p.y - a.y;
    const ox = b.x - p.x;
    const oy = b.y - p.y;
    const inLength = Math.hypot(ix, iy);
    const outLength = Math.hypot(ox, oy);
    if (!(inLength >= MIN_ARM_PX && outLength >= MIN_ARM_PX)) return Infinity;
    return (ix * ox + iy * oy) / (inLength * outLength);
  };
  // ちょうど 45 度(整数座標の階段)は丸め誤差で角にしない。
  const sharp = (cos: number) => cos < Math.SQRT1_2 - 1e-9;
  // 隣接区間の向きは「有効頂点列」で測る。重複点と同方向の共線中点を除くので、
  // 1px 以下の中点や重複点が角の前後にあっても隣接区間が MIN_ARM_PX 未満にならない。
  const vertex: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const p = pts[i];
    const b = pts[vertex[vertex.length - 1]];
    if (b && b.x === p.x && b.y === p.y) continue;
    const a = pts[vertex[vertex.length - 2]];
    if (a) {
      const ix = b.x - a.x;
      const iy = b.y - a.y;
      const ox = p.x - b.x;
      const oy = p.y - b.y;
      const length = Math.hypot(ix, iy) * Math.hypot(ox, oy);
      if (Math.abs(ix * oy - iy * ox) <= 1e-9 * length && ix * ox + iy * oy > 0) vertex.pop();
    }
    vertex.push(i);
  }
  const near = new Float64Array(n).fill(Infinity);
  const nearReach = new Float64Array(n);
  for (let k = 1; k < vertex.length - 1; k += 1) {
    const [a, i, b] = [vertex[k - 1], vertex[k], vertex[k + 1]];
    near[i] = turnCos(pts[a], pts[i], pts[b]);
    // 隣接区間が腕より短い時だけ、その短さまで blocked を狭める(近接する角を残す)。
    nearReach[i] = Math.min(CORNER_ARM_PX, along[i] - along[a], along[b] - along[i]);
  }
  const candidates: { i: number; cos: number; reach: number }[] = [];
  for (let i = 1; i < n - 1; i += 1) {
    // 3px の腕は手ぶれの階段を均すが、腕より短い間隔の角を素通りするので、
    // 隣の区間が両方 MIN_ARM_PX 以上あれば隣接区間の向きでも測る。
    const armCos = turnCos(arm(i, -1), pts[i], arm(i, 1));
    const nearCos = near[i];
    if (sharp(nearCos)) candidates.push({ i, cos: Math.min(armCos, nearCos), reach: nearReach[i] });
    else if (sharp(armCos)) candidates.push({ i, cos: armCos, reach: CORNER_ARM_PX });
  }
  candidates.sort((a, b) => a.cos - b.cos || a.i - b.i);
  const blocked = new Uint8Array(n);
  const corners: number[] = [];
  for (const { i, reach } of candidates) {
    if (blocked[i]) continue;
    corners.push(i);
    for (let j = i; j >= 0 && along[i] - along[j] < reach; j -= 1) blocked[j] = 1;
    for (let j = i; j < n && along[j] - along[i] < reach; j += 1) blocked[j] = 1;
  }
  return corners.sort((a, b) => a - b);
}

/** 角を含まない区間の単純化と間引き。両端は必ず残す。 */
function fitSpan(raw: readonly PathPoint[], options: VectorPointDensityOptions): PathPoint[] {
  const { tolerancePx, minSpacingPx, attrTolerance } = options;
  const points = simplifyWithPressure(raw, tolerancePx, attrTolerance);
  if (!(minSpacingPx > 0) || points.length <= 2) return points;
  let prev = points[0];
  return points.filter((p, i) => {
    const keep = i === 0 || i === points.length - 1
      || Math.hypot(p.x - prev.x, p.y - prev.y) >= minSpacingPx
      || isSharpTurn(points, i);
    if (keep) prev = p;
    return keep;
  });
}

/**
 * 密度指定つきのフリーハンド fit。先に鋭角で区切り、区間ごとに筆圧保持の単純化と
 * minSpacingPx より近い中間点の間引きを行う。始点・終点と鋭角は常に残す。座標が非有限の sample は捨てる。
 */
export function fitStrokeWithDensity(
  samples: readonly PointerSample[],
  options?: Partial<VectorPointDensityOptions>,
): VectorPath {
  const density = sanitizeVectorDensity(options);
  const finite = samples.filter((s) => Number.isFinite(s.x) && Number.isFinite(s.y));
  const raw: PathPoint[] = finite.map((s) => ({
    x: s.x,
    y: s.y,
    pressure: Math.max(0.05, Math.min(1, Number.isFinite(s.pressure) ? s.pressure : 0.5)),
  }));
  const cuts = [0, ...findCorners(raw), raw.length - 1];
  const points: PathPoint[] = [];
  for (let k = 1; k < cuts.length; k += 1) {
    const span = fitSpan(raw.slice(cuts[k - 1], cuts[k] + 1), density);
    points.push(...(k === 1 ? span : span.slice(1)));
  }
  return { closed: false, points };
}

/**
 * Returns true when any control point carries per-point pressure/opacity metadata.
 */
export function hasVariablePressure(path: VectorPath): boolean {
  return path.points.some((p) => p.pressure !== undefined || p.opacity !== undefined);
}

/**
 * 筆圧対応ベクターパスを 8bit 被覆マスク(0..255)へラスタライズする。
 * ベジェ平坦化・弧長に沿った筆圧/不透明度補間・破線は製品経路と同じ実装を共有する。
 * 寸法が有限な正の数でなければ空配列を返す。
 */
export function rasterizePressureVectorStroke(
  path: VectorPath,
  stroke: VectorStroke,
  width: number,
  height: number,
): Uint8ClampedArray {
  return rasterizeVectorStrokeMask(path, stroke, width, height);
}

export type LocalWidthMode = 'thicken' | 'narrow' | 'scale';

/**
 * CSP-style local line-width correction (線幅修正):
 * Modifies per-point `pressure` smoothly only for control points within `radius` of `(cx, cy)`.
 */
export function adjustVectorPointWidth(
  data: VectorLayerData,
  cx: number,
  cy: number,
  radius: number,
  mode: LocalWidthMode,
  amount: number,
): VectorLayerData {
  if (radius <= 0) return data;
  let changed = false;
  const subpaths = data.subpaths.map((sp) => {
    let spChanged = false;
    const points = sp.path.points.map((pt) => {
      const dist = Math.hypot(pt.x - cx, pt.y - cy);
      if (dist >= radius) return pt;
      const t = 1 - dist / radius;
      const w = t * t * (3 - 2 * t);
      const cur = pt.pressure ?? 1;
      let next = cur;
      // 0.1..3.0 に収める。範囲外の既存値は、操作と逆の向きへは動かさない。
      if (mode === 'thicken') next = Math.max(cur, Math.min(3, cur + Math.abs(amount) * w));
      else if (mode === 'narrow') next = Math.min(cur, Math.max(0.1, cur - Math.abs(amount) * w));
      else next = Math.max(0.05, Math.min(2.5, cur * (1 + (amount - 1) * w)));
      if (Math.abs(next - cur) < 1e-6) return pt;
      spChanged = true;
      changed = true;
      return { ...pt, pressure: next };
    });
    return spChanged ? { ...sp, path: { ...sp.path, points } } : sp;
  });
  return changed ? { subpaths } : data;
}

/**
 * 筆圧・不透明度を持つ点を含む VectorLayerData をラスタライズする。
 * 元の subpaths の順に各パスの fill → stroke を合成し、閉じた塗り図形に筆圧が付いていても塗りを保つ。
 * 製品経路(rasterizeVectorLayer)と同一の実装であり、初期バンドルに別実装を持ち込まない。
 */
export function rasterizeVectorLayerWithPressure(
  data: VectorLayerData,
  width: number,
  height: number,
  mask?: Uint8ClampedArray | null,
): Uint8ClampedArray {
  return rasterizeVectorLayer(data, width, height, mask);
}

/** 旧名(互換)。rasterizeVectorLayerWithPressure と同じ。 */
export const rasterizePressureVectorLayer = rasterizeVectorLayerWithPressure;
