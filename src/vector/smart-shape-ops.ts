/**
 * Complete Smart Shape Toolkit (headless, zero DOM):
 * - Convert any ShapeData (rect, rounded-rect, ellipse, polygon, star, line) to editable VectorPath / VectorLayerData
 * - Arbitrary-angle rotation, aspect-locked scaling, canvas alignment
 * - Extended parametric preset shapes (arrow, heart, gear, speech-bubble, spiral, wave, cross, diamond)
 * - Boolean operations (union / subtract / intersect / xor) between two Smart Shapes
 */
import type {
  PathPoint,
  RGBA,
  ShapeData,
  ShapeStyle,
  VectorLayerData,
  VectorPath,
  VectorSubpath,
} from '../types';
import { rasterizeFill } from './path';
import { rotatePath } from './path-transform';
import { maskIntersect, maskSubtract, maskUnion, maskXor } from './path-bool';
import { regularSides, Smax } from '../core/shape-budget';

const BEZIER_KAPPA = 0.5522847498307936;

export type SmartPresetShapeKind =
  | 'arrow'
  | 'heart'
  | 'gear'
  | 'speech-bubble'
  | 'spiral'
  | 'wave'
  | 'cross'
  | 'diamond';

export type ShapeAlignMode = 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom';
export type ShapeBooleanOp = 'union' | 'subtract' | 'intersect' | 'xor';

const fin = (v: number | undefined, d: number): number => (v !== undefined && Number.isFinite(v) ? v : d);

/**
 * パスを中心周りに回転する。rotatePath は pressure/opacity を落とすので、点の順序は不変であることを使って復元する。
 */
export function rotateSmartShape(path: VectorPath, rotationDeg: number, cx: number, cy: number): VectorPath {
  if (!Number.isFinite(rotationDeg) || Math.abs(rotationDeg) <= 1e-6) return path;
  const rotated = rotatePath(path, (rotationDeg * Math.PI) / 180, cx, cy);
  return {
    ...rotated,
    points: rotated.points.map((pt, i) => {
      const src = path.points[i];
      return {
        ...pt,
        ...(src.pressure !== undefined ? { pressure: src.pressure } : {}),
        ...(src.opacity !== undefined ? { opacity: src.opacity } : {}),
      };
    }),
  };
}

/**
 * 入力欄の値を補正する。非有限なら null(呼び出し側は更新しない)。
 * sides: 3以上の整数(max 以下) / cornerRadius: 0以上の整数(max 以下) / innerRatio: 0..1
 */
export function normalizeShapeInput(
  kind: 'sides' | 'cornerRadius' | 'innerRatio',
  value: number,
  max = Infinity,
): number | null {
  if (!Number.isFinite(value)) return null;
  if (kind === 'innerRatio') return Math.min(1, Math.max(0, value));
  return Math.min(max, Math.max(kind === 'sides' ? 3 : 0, Math.round(value)));
}

/**
 * Convert any ShapeData into an exact editable cubic-Bezier VectorPath,
 * optionally rotated around the shape's center by `rotationDeg`.
 * polygon / star は shape.ts と同じ既定辺数・短辺基準半径で生成し、頂点数は shape-budget の上限に収める。
 */
export function shapeToVectorPath(shape: ShapeData, rotationDeg = 0, canvasHeight?: number): VectorPath {
  const x = fin(shape.x, 0);
  const y = fin(shape.y, 0);
  const width = fin(shape.width, 0);
  const height = fin(shape.height, 0);
  const cx = x + width / 2;
  const cy = y + height / 2;
  let path: VectorPath;

  switch (shape.shape) {
    case 'rect': {
      path = {
        closed: true,
        points: [
          { x, y },
          { x: x + width, y },
          { x: x + width, y: y + height },
          { x, y: y + height },
        ],
      };
      break;
    }
    case 'rounded-rect': {
      const r = Math.max(0, Math.min(shape.cornerRadius ?? 0, Math.abs(width) / 2, Math.abs(height) / 2));
      if (r <= 1e-4) {
        path = shapeToVectorPath({ ...shape, shape: 'rect' }, 0);
      } else {
        const k = r * BEZIER_KAPPA;
        const x1 = x + width;
        const y1 = y + height;
        path = {
          closed: true,
          points: [
            { x: x + r, y, inX: x + r - k, inY: y },
            { x: x1 - r, y, outX: x1 - r + k, outY: y },
            { x: x1, y: y + r, inX: x1, inY: y + r - k },
            { x: x1, y: y1 - r, outX: x1, outY: y1 - r + k },
            { x: x1 - r, y: y1, inX: x1 - r + k, inY: y1 },
            { x: x + r, y: y1, outX: x + r - k, outY: y1 },
            { x, y: y1 - r, inX: x, inY: y1 - r + k },
            { x, y: y + r, outX: x, outY: y + r - k },
          ],
        };
      }
      break;
    }
    case 'ellipse': {
      const rx = width / 2;
      const ry = height / 2;
      const kx = rx * BEZIER_KAPPA;
      const ky = ry * BEZIER_KAPPA;
      path = {
        closed: true,
        points: [
          { x: cx, y: cy - ry, inX: cx - kx, inY: cy - ry, outX: cx + kx, outY: cy - ry },
          { x: cx + rx, y: cy, inX: cx + rx, inY: cy - ky, outX: cx + rx, outY: cy + ky },
          { x: cx, y: cy + ry, inX: cx + kx, inY: cy + ry, outX: cx - kx, outY: cy + ry },
          { x: cx - rx, y: cy, inX: cx - rx, inY: cy + ky, outX: cx - rx, outY: cy - ky },
        ],
      };
      break;
    }
    case 'polygon': {
      const sides = guardedSides(shape, canvasHeight);
      const r = Math.min(width, height) / 2;
      const points: PathPoint[] = [];
      for (let i = 0; i < sides; i += 1) {
        const a = -Math.PI / 2 + (i * Math.PI * 2) / sides;
        points.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
      }
      path = { closed: true, points };
      break;
    }
    case 'star': {
      const tips = guardedSides(shape, canvasHeight);
      const innerRatio = Math.max(0, Math.min(1, fin(shape.innerRatio, 0.5)));
      const r = Math.min(width, height) / 2;
      const points: PathPoint[] = [];
      for (let i = 0; i < tips * 2; i += 1) {
        const a = -Math.PI / 2 + (i * Math.PI) / tips;
        const scale = i % 2 === 0 ? 1 : innerRatio;
        points.push({ x: cx + Math.cos(a) * r * scale, y: cy + Math.sin(a) * r * scale });
      }
      path = { closed: true, points };
      break;
    }
    case 'line': {
      path = {
        closed: false,
        points: [
          { x, y },
          { x: x + width, y: y + height },
        ],
      };
      break;
    }
  }

  return rotateSmartShape(path, rotationDeg, cx, cy);
}

/** 辺数を shape.ts と同じ規則で求め、非有限なら既定値、過大なら shape-budget の上限に丸める。 */
function guardedSides(shape: ShapeData, canvasHeight?: number): number {
  const sides = regularSides({ shape: shape.shape, sides: Number.isFinite(shape.sides) ? shape.sides : undefined });
  const h = Math.max(1, Math.ceil(fin(canvasHeight, fin(shape.height, 1))));
  return Math.max(3, Math.min(sides, Smax(h, shape.shape === 'star')));
}

/**
 * Convert a Smart Shape directly into an editable VectorLayerData so all vector correction tools can edit it.
 */
export function shapeToVectorLayerData(
  shape: ShapeData,
  opts: { rotationDeg?: number; dashArray?: number[]; dashOffset?: number } = {},
): VectorLayerData {
  const path = shapeToVectorPath(shape, opts.rotationDeg ?? 0);
  const subpath: VectorSubpath = {
    path,
    fill: shape.style.fill ? { ...shape.style.fill } : null,
    stroke: shape.style.stroke
      ? {
          color: { ...shape.style.stroke.color },
          width: shape.style.stroke.width,
          ...(opts.dashArray ? { dashArray: [...opts.dashArray] } : {}),
          ...(opts.dashOffset !== undefined ? { dashOffset: opts.dashOffset } : {}),
        }
      : null,
  };
  return { subpaths: [subpath] };
}

/**
 * Generate extended parametric preset smart shapes (arrow, heart, gear, speech-bubble, spiral, wave, cross, diamond)
 * as editable VectorLayerData.
 */
export function generatePresetShapeVector(
  kind: SmartPresetShapeKind,
  bounds: { x: number; y: number; width: number; height: number },
  style: ShapeStyle,
  opts: { teeth?: number; turns?: number; waves?: number; rotationDeg?: number } = {},
): VectorLayerData {
  const x = fin(bounds.x, 0);
  const y = fin(bounds.y, 0);
  const w = fin(bounds.width, 0);
  const h = fin(bounds.height, 0);
  const cx = x + w / 2;
  const cy = y + h / 2;
  let path: VectorPath;

  switch (kind) {
    case 'diamond': {
      path = {
        closed: true,
        points: [
          { x: cx, y },
          { x: x + w, y: cy },
          { x: cx, y: y + h },
          { x, y: cy },
        ],
      };
      break;
    }
    case 'arrow': {
      const shaftTop = y + h * 0.3;
      const shaftBot = y + h * 0.7;
      const headX = x + w * 0.62;
      path = {
        closed: true,
        points: [
          { x, y: shaftTop },
          { x: headX, y: shaftTop },
          { x: headX, y },
          { x: x + w, y: cy },
          { x: headX, y: y + h },
          { x: headX, y: shaftBot },
          { x, y: shaftBot },
        ],
      };
      break;
    }
    case 'cross': {
      const armW = w * 0.34;
      const armH = h * 0.34;
      const x1 = cx - armW / 2;
      const x2 = cx + armW / 2;
      const y1 = cy - armH / 2;
      const y2 = cy + armH / 2;
      path = {
        closed: true,
        points: [
          { x: x1, y }, { x: x2, y }, { x: x2, y: y1 },
          { x: x + w, y: y1 }, { x: x + w, y: y2 }, { x: x2, y: y2 },
          { x: x2, y: y + h }, { x: x1, y: y + h }, { x: x1, y: y2 },
          { x, y: y2 }, { x, y: y1 }, { x: x1, y: y1 },
        ],
      };
      break;
    }
    case 'heart': {
      const pts: PathPoint[] = [];
      const steps = 32;
      for (let i = 0; i < steps; i += 1) {
        const t = (i / steps) * Math.PI * 2;
        const hx = 16 * Math.pow(Math.sin(t), 3);
        const hy = -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t));
        pts.push({
          x: cx + (hx / 17) * (w / 2),
          y: cy + (hy / 17) * (h / 2),
        });
      }
      path = { closed: true, points: pts };
      break;
    }
    case 'gear': {
      const teeth = Math.max(4, Math.min(32, Math.round(fin(opts.teeth, 8))));
      const outerR = Math.min(w, h) / 2;
      const innerR = outerR * 0.74;
      const pts: PathPoint[] = [];
      for (let i = 0; i < teeth; i += 1) {
        const base = (i / teeth) * Math.PI * 2;
        const step = (Math.PI * 2) / (teeth * 4);
        pts.push({ x: cx + Math.cos(base) * innerR, y: cy + Math.sin(base) * innerR });
        pts.push({ x: cx + Math.cos(base + step) * outerR, y: cy + Math.sin(base + step) * outerR });
        pts.push({ x: cx + Math.cos(base + step * 2) * outerR, y: cy + Math.sin(base + step * 2) * outerR });
        pts.push({ x: cx + Math.cos(base + step * 3) * innerR, y: cy + Math.sin(base + step * 3) * innerR });
      }
      path = { closed: true, points: pts };
      break;
    }
    case 'speech-bubble': {
      const bh = h * 0.78;
      const r = Math.min(w, bh) * 0.18;
      path = {
        closed: true,
        points: [
          { x: x + r, y },
          { x: x + w - r, y },
          { x: x + w, y: y + r },
          { x: x + w, y: y + bh - r },
          { x: x + w - r, y: y + bh },
          { x: x + w * 0.42, y: y + bh },
          { x: x + w * 0.22, y: y + h },
          { x: x + w * 0.26, y: y + bh },
          { x: x + r, y: y + bh },
          { x, y: y + bh - r },
          { x, y: y + r },
        ],
      };
      break;
    }
    case 'spiral': {
      const turns = Math.max(1, Math.min(8, fin(opts.turns, 3)));
      const maxR = Math.min(w, h) / 2;
      const steps = Math.round(turns * 24);
      const pts: PathPoint[] = [];
      for (let i = 0; i <= steps; i += 1) {
        const f = i / steps;
        const a = f * turns * Math.PI * 2;
        const r = f * maxR;
        pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r, pressure: 0.3 + 0.7 * f });
      }
      path = { closed: false, points: pts };
      break;
    }
    case 'wave': {
      const waves = Math.max(1, Math.min(12, fin(opts.waves, 3)));
      const steps = waves * 12;
      const pts: PathPoint[] = [];
      for (let i = 0; i <= steps; i += 1) {
        const f = i / steps;
        pts.push({
          x: x + f * w,
          y: cy + Math.sin(f * waves * Math.PI * 2) * (h * 0.4),
        });
      }
      path = { closed: false, points: pts };
      break;
    }
  }

  path = rotateSmartShape(path, fin(opts.rotationDeg, 0), cx, cy);

  return {
    subpaths: [
      {
        path,
        fill: path.closed && style.fill ? { ...style.fill } : null,
        stroke: style.stroke
          ? { color: { ...style.stroke.color }, width: style.stroke.width }
          : !path.closed
            ? { color: style.fill ? { ...style.fill } : ({ r: 0, g: 0, b: 0, a: 255 } as RGBA), width: 3 }
            : null,
      },
    ],
  };
}

/**
 * Compute boolean coverage mask (union / subtract / intersect / xor) between two Smart Shapes.
 */
export function booleanShapeMask(
  a: ShapeData,
  b: ShapeData,
  op: ShapeBooleanOp,
  width: number,
  height: number,
): Uint8ClampedArray {
  const ma = rasterizeFill(shapeToVectorPath(a, 0, height), width, height);
  const mb = rasterizeFill(shapeToVectorPath(b, 0, height), width, height);
  switch (op) {
    case 'union':
      return maskUnion(ma, mb);
    case 'subtract':
      return maskSubtract(ma, mb);
    case 'intersect':
      return maskIntersect(ma, mb);
    case 'xor':
      return maskXor(ma, mb);
  }
}

/**
 * Align a Smart Shape to canvas bounds (left/hcenter/right/top/vcenter/bottom).
 */
export function alignSmartShape(
  shape: ShapeData,
  canvasWidth: number,
  canvasHeight: number,
  align: ShapeAlignMode,
): ShapeData {
  switch (align) {
    case 'left':
      return { ...shape, x: 0 };
    case 'hcenter':
      return { ...shape, x: Math.round((canvasWidth - shape.width) / 2) };
    case 'right':
      return { ...shape, x: canvasWidth - shape.width };
    case 'top':
      return { ...shape, y: 0 };
    case 'vcenter':
      return { ...shape, y: Math.round((canvasHeight - shape.height) / 2) };
    case 'bottom':
      return { ...shape, y: canvasHeight - shape.height };
  }
}

/**
 * Scale a Smart Shape with optional aspect-ratio lock.
 */
export function scaleSmartShape(
  shape: ShapeData,
  nextWidth: number,
  nextHeight: number,
  lockAspect: boolean,
  anchorAxis: 'width' | 'height' = 'width',
): ShapeData {
  const w = Math.max(1, fin(nextWidth, shape.width));
  const h = Math.max(1, fin(nextHeight, shape.height));
  if (!lockAspect) return { ...shape, width: w, height: h };
  // 固定時は変更した軸(anchorAxis)を基準にもう一方を比率から求める
  if (anchorAxis === 'height') {
    const ratio = shape.height > 0 ? shape.width / shape.height : 1;
    return { ...shape, width: Math.max(1, Math.round(h * ratio)), height: h };
  }
  const ratio = shape.width > 0 ? shape.height / shape.width : 1;
  return { ...shape, width: w, height: Math.max(1, Math.round(w * ratio)) };
}
