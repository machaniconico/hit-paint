import type { PathPoint, Selection, VectorPath } from '../../types';

export interface StageOverlayPoint {
  readonly x: number;
  readonly y: number;
}

export interface StageOverlayBounds {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export type StageOverlayHandleKind = 'anchor' | 'in' | 'out';

export interface StageOverlayHandle extends StageOverlayPoint {
  readonly kind: StageOverlayHandleKind;
  /** Index of the source path point that owns this handle. */
  readonly pointIndex: number;
}

/**
 * Structural, readonly input for the headless stage overlay selector. Both
 * fields are nullable so callers can describe a stage with no selection or no
 * active pen path.
 */
export interface StageOverlaySource {
  readonly selection?: Selection | null;
  readonly penPath?: VectorPath | null;
}

export interface StageOverlayScene {
  readonly selectionBounds: StageOverlayBounds | null;
  readonly penPathClosed: boolean;
  readonly handles: readonly StageOverlayHandle[];
}

export function selectionBounds(selection: Selection): { x: number; y: number; w: number; h: number } | null {
  let minX = selection.width;
  let minY = selection.height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < selection.height; y += 1) {
    for (let x = 0; x < selection.width; x += 1) {
      if (selection.mask[y * selection.width + x] === 0) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < 0 || maxY < 0) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function finitePoint(x: unknown, y: unknown): StageOverlayPoint | null {
  return typeof x === 'number' && Number.isFinite(x)
    && typeof y === 'number' && Number.isFinite(y)
    ? { x, y }
    : null;
}

function pointHandles(point: PathPoint, pointIndex: number, handles: StageOverlayHandle[]): void {
  const anchor = finitePoint(point.x, point.y);
  if (anchor) handles.push({ kind: 'anchor', pointIndex, x: anchor.x, y: anchor.y });

  const inControl = finitePoint(point.inX, point.inY);
  if (inControl) handles.push({ kind: 'in', pointIndex, x: inControl.x, y: inControl.y });

  const outControl = finitePoint(point.outX, point.outY);
  if (outControl) handles.push({ kind: 'out', pointIndex, x: outControl.x, y: outControl.y });
}

/**
 * Build the pure, DOM-free overlay scene for the current selection and pen
 * path. Handles are freshly allocated and never reference the source state.
 */
export function selectStageOverlayScene(source: StageOverlaySource): StageOverlayScene {
  const selection = source.selection;
  const bounds = selection
    && Number.isInteger(selection.width) && selection.width > 0
    && Number.isInteger(selection.height) && selection.height > 0
    && selection.width * selection.height === selection.mask.length
    ? selectionBounds(selection)
    : null;
  const penPath = source.penPath ?? null;
  const handles: StageOverlayHandle[] = [];

  if (penPath) {
    for (let pointIndex = 0; pointIndex < penPath.points.length; pointIndex += 1) {
      const point = penPath.points[pointIndex];
      if (!point) continue;
      pointHandles(point, pointIndex, handles);
    }
  }

  return {
    selectionBounds: bounds,
    penPathClosed: penPath?.closed === true,
    handles,
  };
}

/**
 * Hit-test overlay handles in document pixels. The radius is inclusive and the
 * first handle wins when two handles are equally near.
 */
export function hitTestHandle(
  scene: StageOverlayScene,
  point: StageOverlayPoint,
  radius: number,
): StageOverlayHandle | null {
  if (!Number.isFinite(radius) || radius < 0) return null;
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;

  let nearest: StageOverlayHandle | null = null;
  let nearestDistance = Infinity;

  for (const handle of scene.handles) {
    if (!Number.isFinite(handle.x) || !Number.isFinite(handle.y)) continue;
    const dx = handle.x - point.x;
    const dy = handle.y - point.y;
    const distance = Math.hypot(dx, dy);
    if (distance > radius || distance >= nearestDistance) continue;
    nearest = handle;
    nearestDistance = distance;
  }

  return nearest;
}
