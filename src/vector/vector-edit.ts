/**
 * Wave 1: CLIP STUDIO PAINT EX Vector Line Editing
 * - Adjust Line Width (線幅修正: thicken / narrow / fixed / scale)
 * - Pinch Vector Line (ベクター線つまみ: smooth Gaussian-weighted control point drag)
 */
import type { VectorLayerData, VectorSubpath } from '../types';

export type VectorWidthMode = 'thicken' | 'narrow' | 'fixed' | 'scale';

function subpathNearPoint(sp: VectorSubpath, cx: number, cy: number, radius: number): boolean {
  for (const pt of sp.path.points) {
    if (Math.hypot(pt.x - cx, pt.y - cy) <= radius) return true;
  }
  return false;
}

/**
 * Adjust stroke width of vector subpaths within `radius` of `(cx, cy)`.
 */
export function adjustVectorWidth(
  data: VectorLayerData,
  cx: number,
  cy: number,
  radius: number,
  mode: VectorWidthMode,
  amount: number,
  indices?: readonly number[],
): VectorLayerData {
  let changed = false;
  const selected = indices && new Set(indices);
  const subpaths = data.subpaths.map((sp, i) => {
    if (!sp.stroke || !(selected ? selected.has(i) : subpathNearPoint(sp, cx, cy, radius))) return sp;
    let nextWidth = sp.stroke.width;
    switch (mode) {
      case 'thicken':
        nextWidth = Math.min(200, sp.stroke.width + Math.abs(amount));
        break;
      case 'narrow':
        nextWidth = Math.max(0.5, sp.stroke.width - Math.abs(amount));
        break;
      case 'fixed':
        nextWidth = Math.max(0.5, Math.min(200, amount));
        break;
      case 'scale':
        nextWidth = Math.max(0.5, Math.min(200, sp.stroke.width * Math.max(0.1, amount)));
        break;
    }
    if (nextWidth === sp.stroke.width) return sp;
    changed = true;
    return { ...sp, stroke: { ...sp.stroke, width: nextWidth } };
  });
  return changed ? { subpaths } : data;
}

/**
 * Pinch Vector Line (ベクター線つまみ):
 * Smoothly pulls control points (and handles) within `radius` of `from` along `(to - from)`
 * using a smooth cosine/Gaussian falloff weight.
 */
export function pinchVectorPath(
  data: VectorLayerData,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  radius: number,
): VectorLayerData {
  const dx = toX - fromX;
  const dy = toY - fromY;
  if (Math.hypot(dx, dy) < 1e-6 || radius <= 0) return data;

  let changed = false;
  const subpaths = data.subpaths.map((sp) => {
    let spChanged = false;
    const points = sp.path.points.map((pt) => {
      const dist = Math.hypot(pt.x - fromX, pt.y - fromY);
      if (dist >= radius) return pt;
      const t = 1 - dist / radius;
      const weight = t * t * (3 - 2 * t); // smoothstep falloff
      spChanged = true;
      changed = true;
      const ox = dx * weight;
      const oy = dy * weight;
      return {
        ...pt,
        x: pt.x + ox,
        y: pt.y + oy,
        ...(pt.inX !== undefined ? { inX: pt.inX + ox } : {}),
        ...(pt.inY !== undefined ? { inY: pt.inY + oy } : {}),
        ...(pt.outX !== undefined ? { outX: pt.outX + ox } : {}),
        ...(pt.outY !== undefined ? { outY: pt.outY + oy } : {}),
      };
    });
    return spChanged ? { ...sp, path: { ...sp.path, points } } : sp;
  });

  return changed ? { subpaths } : data;
}
