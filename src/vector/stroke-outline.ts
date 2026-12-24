/**
 * ストロークアウトライン化(US-4502)
 *
 * 折れ線または閉路を太さ width で囲み、塗り可能な閉ポリゴン(外周リング)に変換する。
 * ベクター線を「面」に変換して塗りつぶし対象にしたり、SVG path の輪郭として書き出すための純粋関数群。
 *
 * 【設計判断】
 * - jsdom では canvas API が使えないため、描画には一切依存せず純粋な配列ロジックのみで完結させる。
 * - 決定論を厳守(Date.now()/Math.random() 不使用、round 系は固定分割数で点近似)。
 * - 既存 path.ts の Point 型(={x;y})のみに依存し、兄弟ファイルは import しない。
 *
 * 【リング向き規約(重要)】
 * 法線 n=(-dy, dx)/|d| の +n 側を順方向、-n 側を逆方向にたどる。
 * 開いた線では両端の cap でつなぐ。閉路では各側を join で閉じ、
 * 両側を同じ線分で往復して、中央が塗られない単一のリングにする。
 * リングは閉じている(最初の点と最後の点は同一座標にならないよう、重複は付加しない)。
 * 呼び出し側は rasterizeFill / SVG polygon にそのまま渡せる頂点列として扱える。
 */

import type { VectorLineCap, VectorLineJoin } from '../types';
export type LineCap = VectorLineCap;
export type LineJoin = VectorLineJoin;

export interface StrokeOutlineOptions {
  /** ストロークの太さ(直径)。半径は width/2。 */
  width: number;
  /** 始点と終点を接続し、両側の輪郭をそれぞれ閉じる。 */
  closed?: boolean;
  /** 端点の形状。既定 'butt'。 */
  cap?: LineCap;
  /** 角の接続形状。既定 'miter'。 */
  join?: LineJoin;
  /** miter の許容比率(超えると bevel にフォールバック)。既定 4。 */
  miterLimit?: number;
  /** round の円弧分割数。既定 8。 */
  arcSteps?: number;
}

interface Pt {
  p?: number; // 筆圧による半径倍率
  x: number;
  y: number;
}

const EPS = 1e-9;

function dedupe(points: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < EPS && Math.abs(last.y - p.y) < EPS) continue;
    out.push(p);
  }
  return out;
}

/**
 * 単位左法線。進行方向 d=(dx,dy) に対し n=(-dy,dx)/|d|。
 * 画面座標(y 下向き)では進行方向の左側を指す。
 */
function leftNormal(ax: number, ay: number, bx: number, by: number): Pt {
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy);
  if (len < EPS) return { x: 0, y: 0 };
  return { x: -dy / len, y: dx / len };
}

/** 中心 c の半径 radius の完全な円(CW)を arcSteps*2 分割で生成。 */
function circleCW(c: Pt, radius: number, arcSteps: number): Pt[] {
  const count = Math.max(3, arcSteps * 2);
  const out: Pt[] = [];
  // y 下向き座標で CW にするため角度を減少方向に回す。
  for (let i = 0; i < count; i++) {
    const ang = -(i / count) * Math.PI * 2;
    out.push({ x: c.x + Math.cos(ang) * radius, y: c.y + Math.sin(ang) * radius });
  }
  return out;
}

/** 点 c を中心とした退化ドット(point 1個)用の正方形(CW)を生成。 */
function squareCW(c: Pt, radius: number): Pt[] {
  // CW(画面座標 y 下向き): 左上→右上→右下→左下。
  return [
    { x: c.x - radius, y: c.y - radius },
    { x: c.x + radius, y: c.y - radius },
    { x: c.x + radius, y: c.y + radius },
    { x: c.x - radius, y: c.y + radius },
  ];
}

/**
 * 退化(有効点が1個)の場合のドットアウトラインを生成。
 * round → 円近似、それ以外 → 正方形(width/2 を半径とする)。
 */
function dotOutline(c: Pt, radius: number, cap: LineCap, arcSteps: number): Pt[] {
  if (cap === 'round') return circleCW(c, radius, arcSteps);
  return squareCW(c, radius);
}

function offset(vertex: Pt, normal: Pt, distance: number): Pt {
  return { x: vertex.x + normal.x * distance, y: vertex.y + normal.y * distance };
}

/**
 * 折れ線を太さ width で囲むアウトライン外周リングを返す。
 *
 * 規約: 返り値は単一の閉リング(頂点配列)。画面座標(y 下向き)で時計回り(CW)。
 * 最初/最後の頂点は重複させない(閉路は暗黙)。
 *
 * @param points 折れ線の頂点列
 * @param opts   width/closed/cap/join/miterLimit/arcSteps
 */
export function strokeToOutline(points: Pt[], opts: StrokeOutlineOptions): { x: number; y: number }[] {
  const radius = opts.width / 2;
  const cap: LineCap = opts.cap ?? 'butt';
  const join: LineJoin = opts.join ?? 'miter';
  const miterLimit = opts.miterLimit ?? 4;
  const arcSteps = Math.max(1, Math.floor(opts.arcSteps ?? 8));

  if (radius <= 0) return [];

  const pts = opts.closed ? dedupeRing(points) : dedupe(points);
  const at = (i: number) => radius * (pts[i].p ?? 1);
  if (pts.length === 0) return [];
  if (pts.length === 1) return dotOutline(pts[0], radius, cap, arcSteps);

  if (opts.closed) pts.push(pts[0]);

  // 各セグメントの単位左法線を事前計算。
  const segCount = pts.length - 1;
  const normals: Pt[] = [];
  for (let i = 0; i < segCount; i++) {
    normals.push(leftNormal(pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y));
  }

  const ring: Pt[] = [];
  // 左側は順方向、右側は逆方向。閉路は両輪郭の始点間を往復して穴を保つ。
  for (const sign of [1, -1]) {
    const reverse = sign < 0;
    const first = ring.length;
    const start = reverse ? segCount : 0;
    const end = reverse ? 0 : segCount;
    const normal = (i: number) => normals[reverse ? i - 1 : i];
    let prev = normal(end - sign);
    for (let i = start; i !== end; i += sign) {
      const next = normal(i);
      if (i === start && !opts.closed) ring.push(offset(pts[i], next, sign * at(i)));
      else appendJoin(ring, pts[i], prev, next, at(i), join, miterLimit, arcSteps, sign);
      prev = next;
    }
    if (opts.closed) {
      ring.push(ring[first]);
    } else {
      const tip = pts[end], r = at(end);
      const left = offset(tip, prev, sign * r);
      ring.push(left);
      if (cap === 'square') {
        const dir = { x: prev.y, y: -prev.x };
        ring.push(offset(left, dir, sign * r), offset(offset(tip, prev, -sign * r), dir, sign * r));
      } else if (cap === 'round') {
        const angle = Math.atan2(sign * prev.y, sign * prev.x);
        for (const p of arcShort(tip, r, angle, undefined, arcSteps)) ring.push(p);
      }
    }
  }

  return dedupeRing(ring);
}

/**
 * 角(join)の輪郭点を ring へ追加する。
 * @param vertex  角の頂点
 * @param nPrev   入ってくるセグメントの単位左法線
 * @param nNext   出ていくセグメントの単位左法線
 * @param sign 左側は +1、逆順にたどる右側は -1
 *
 * miter が許容比率を超えた場合は bevel に切り替える。
 */
function appendJoin(
  ring: Pt[],
  vertex: Pt,
  nPrev: Pt,
  nNext: Pt,
  radius: number,
  join: LineJoin,
  miterLimit: number,
  arcSteps: number,
  sign: number,
): void {
  const pPrev = offset(vertex, nPrev, sign * radius);
  const pNext = offset(vertex, nNext, sign * radius);

  // 2法線がほぼ同方向なら直線(join 不要)。
  const dot = nPrev.x * nNext.x + nPrev.y * nNext.y;
  if (dot > 1 - EPS) {
    ring.push(pPrev);
    return;
  }

  if (join === 'round') {
    ring.push(pPrev);
    const fromAng = Math.atan2(sign * nPrev.y, sign * nPrev.x);
    const toAng = Math.atan2(sign * nNext.y, sign * nNext.x);
    // この側で外側に膨らむ向き(CW)を選ぶ。両方向のうち short arc を CW で結ぶ。
    const pts = arcShort(vertex, radius, fromAng, toAng, arcSteps);
    for (const p of pts) ring.push(p);
    ring.push(pNext);
    return;
  }

  if (join === 'miter') {
    // miter 点 = 2オフセット線の交点。法線和方向に伸ばす。
    const mx = sign * (nPrev.x + nNext.x);
    const my = sign * (nPrev.y + nNext.y);
    const mLen = Math.hypot(mx, my);
    if (mLen > EPS) {
      // half-angle: cos(theta/2)= mLen/2(単位法線和の長さの半分)。
      const halfCos = mLen / 2;
      const miterRatio = 1 / Math.max(EPS, halfCos);
      if (miterRatio <= miterLimit) {
        // miter は両エッジが交わる単一の尖り(apex)1点で角を表現する
        // (bevel が pPrev/pNext の2点で角を切り落とすのと対比的に頂点数が1少ない)。
        const miterLen = radius * miterRatio;
        ring.push({ x: vertex.x + (mx / mLen) * miterLen, y: vertex.y + (my / mLen) * miterLen });
        return;
      }
    }
    // miterLimit 超 → bevel フォールバック。
  }

  // bevel: 2オフセット点を直線で結ぶ。
  ring.push(pPrev);
  ring.push(pNext);
}

/**
 * 中心 c まわりで from→to を「短い方の弧」に沿って CW(画面座標)で結ぶ中間点。
 * 始端・終端は含めない。
 */
function arcShort(c: Pt, radius: number, fromAng: number, toAng: number | undefined, arcSteps: number): Pt[] {
  let delta = toAng === undefined ? -Math.PI : toAng - fromAng;
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  if (Math.abs(delta) < EPS) return [];

  const count = Math.max(1, Math.ceil((Math.abs(delta) / Math.PI) * arcSteps));
  const out: Pt[] = [];
  for (let i = 1; i < count; i++) {
    const ang = fromAng + (delta * i) / count;
    out.push({ x: c.x + Math.cos(ang) * radius, y: c.y + Math.sin(ang) * radius });
  }
  return out;
}

/** リングの隣接重複点と、先頭=末尾の重複を除去する。 */
function dedupeRing(ring: Pt[]): Pt[] {
  const out = dedupe(ring);
  while (out.length > 1) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.abs(first.x - last.x) < EPS && Math.abs(first.y - last.y) < EPS) {
      out.pop();
    } else {
      break;
    }
  }
  return out;
}
