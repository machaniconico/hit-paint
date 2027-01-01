/**
 * Pillar 1: Direct Canvas Handle Manipulation Engine (headless pure geometry).
 * Unified hit-testing and drag manipulation for:
 * - Manga Panel shared gutters (コマ枠ガター直接ドラッグ)
 * - Speech Balloon body & tail tip handles (フキダシ本体・しっぽ先端ドラッグ)
 * - Perspective Ruler vanishing point handles (パース定規消失点ドラッグ)
 * - 3D Mannequin projected IK pin handles (3D関節ピン直接ドラッグ)
 */
import { adjustSharedGutter, type RectPanel } from './manga/panel-auto-layout';
import type { BalloonSpec } from './manga/balloon';
import type { SpecialRulerSpec } from './rulers/special-rulers';
import { isValidStrokeCoord, MAX_STROKE_COORD } from './stroke-coord';

export type HandleKind =
  | 'special-origin' | 'special-direction' | 'special-center' | 'special-ellipse-major' | 'special-ellipse-minor'
  | 'special-focus-inner' | 'special-focus-outer' | 'special-curve-point'
  | 'panel-gutter' | 'balloon-center' | 'balloon-tail' | 'perspective-vp' | 'mannequin-pin';

export interface CanvasHandle {
  readonly id: string;
  readonly kind: HandleKind;
  readonly x: number;
  readonly y: number;
  readonly label?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export function hitTestCanvasHandles(
  handles: readonly CanvasHandle[],
  px: number,
  py: number,
  hitRadiusPx = 12,
): CanvasHandle | null {
  let best: CanvasHandle | null = null;
  let bestDist = hitRadiusPx;
  for (const h of handles) {
    const d = Math.hypot(h.x - px, h.y - py);
    if (d <= bestDist) {
      bestDist = d;
      best = h;
    }
  }
  return best;
}

/** Extract draggable shared-gutter handles from a rectangular panel layout. */
export function extractPanelGutterHandles(
  panels: readonly RectPanel[],
  gutterWidth: number,
): CanvasHandle[] {
  const handles: CanvasHandle[] = [];
  const seenY = new Set<number>();
  const seenX = new Set<number>();
  const halfG = gutterWidth * 0.5;

  for (const p of panels) {
    // Check if another panel starts right below p + gutter
    const gy = Math.round(p.y + p.h + halfG);
    if (!seenY.has(gy) && panels.some((q) => Math.abs(q.y - (p.y + p.h + gutterWidth)) <= 4)) {
      seenY.add(gy);
      handles.push({
        id: `gutter-h-${gy}`,
        kind: 'panel-gutter',
        x: p.x + p.w * 0.5,
        y: gy,
        label: '水平ガター',
        meta: { axis: 'horizontal', coord: gy },
      });
    }
    const gx = Math.round(p.x + p.w + halfG);
    if (!seenX.has(gx) && panels.some((q) => Math.abs(q.x - (p.x + p.w + gutterWidth)) <= 4)) {
      seenX.add(gx);
      handles.push({
        id: `gutter-v-${gx}`,
        kind: 'panel-gutter',
        x: gx,
        y: p.y + p.h * 0.5,
        label: '垂直ガター',
        meta: { axis: 'vertical', coord: gx },
      });
    }
  }
  return handles;
}

/** Apply a live drag of a panel gutter handle onto `panels`. */
export function dragPanelGutterHandle(
  panels: readonly RectPanel[],
  handle: CanvasHandle,
  newX: number,
  newY: number,
  gutterWidth: number,
): RectPanel[] {
  const axis = (handle.meta?.axis as 'horizontal' | 'vertical' | undefined) ?? 'horizontal';
  const coord = (handle.meta?.coord as number | undefined) ?? (axis === 'horizontal' ? handle.y : handle.x);
  const delta = axis === 'horizontal' ? newY - coord : newX - coord;
  return adjustSharedGutter(panels, axis, coord, delta, gutterWidth);
}

/** Extract draggable body & tail-tip handles from a BalloonSpec. */
export function extractBalloonHandles(spec: BalloonSpec): CanvasHandle[] {
  const handles: CanvasHandle[] = [
    { id: `${spec.id}:center`, kind: 'balloon-center', x: spec.cx, y: spec.cy, label: 'フキダシ移動' },
  ];
  spec.tails.forEach((tail, idx) => {
    handles.push({
      id: `${spec.id}:tail:${idx}`,
      kind: 'balloon-tail',
      x: tail.tipX,
      y: tail.tipY,
      label: `しっぽ ${idx + 1}`,
      meta: { tailIndex: idx },
    });
  });
  return handles;
}

/** Apply a live drag of a balloon handle onto `spec`. */
export function dragBalloonHandle(
  spec: BalloonSpec,
  handle: CanvasHandle,
  newX: number,
  newY: number,
): BalloonSpec {
  if (handle.kind === 'balloon-center') {
    const dx = newX - spec.cx;
    const dy = newY - spec.cy;
    return {
      ...spec,
      cx: newX,
      cy: newY,
      tails: spec.tails.map((t) => ({ ...t, tipX: t.tipX + dx, tipY: t.tipY + dy })),
    };
  }
  if (handle.kind === 'balloon-tail') {
    const tailIndex = (handle.meta?.tailIndex as number | undefined) ?? 0;
    return {
      ...spec,
      tails: spec.tails.map((t, i) =>
        i === tailIndex
          ? {
              ...t,
              tipX: newX,
              tipY: newY,
              baseAngleRad: Math.atan2(newY - spec.cy, newX - spec.cx),
            }
          : t,
      ),
    };
  }
  return spec;
}

const focusOffset = 16;
export function extractSpecialRulerHandles(s: SpecialRulerSpec): CanvasHandle[] {
  const marker = (kind: HandleKind, x: number, y: number, index?: number): CanvasHandle => ({
    id: 'special:' + kind.slice(8) + (index === undefined ? '' : ':' + index),
    kind, x, y, meta: { index },
  });
  if (s.kind === 'curve') return s.points.map(({ x, y }, i) => marker('special-curve-point', x, y, i));
  if (s.kind === 'parallel') {
    const { x, y } = s.origin;
    return [marker('special-origin', x, y),
      marker('special-direction', x + 80 * Math.cos(s.angleRad), y + 80 * Math.sin(s.angleRad))];
  }
  const { x, y } = s.center;
  const handles = [marker('special-center', x, y)];
  if (s.kind === 'focus') {
    handles.push(marker('special-focus-inner', x + focusOffset + s.innerRadiusPx, y),
      marker('special-focus-outer', x, y + focusOffset + s.outerRadiusPx));
  }
  if (s.kind === 'concentric') {
    const dx = Math.cos(s.angleRad) * s.guideRadiusPx, dy = Math.sin(s.angleRad) * s.guideRadiusPx;
    handles.push(marker('special-ellipse-major', x + dx, y + dy),
      marker('special-ellipse-minor', x - dy * s.aspect, y + dx * s.aspect));
  }
  return handles;
}

export function dragSpecialRulerHandle(s: SpecialRulerSpec, h: CanvasHandle, x: number, y: number): SpecialRulerSpec {
  if (!isValidStrokeCoord(x, y)) return s;
  if (s.kind === 'curve') {
    const i = h.meta?.index;
    if (h.kind !== 'special-curve-point' || typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i > 3) return s;
    const points: [...typeof s.points] = [...s.points];
    points[i] = { x, y };
    return { ...s, points };
  }
  const pivot = s.kind === 'parallel' ? s.origin : s.center;
  const dx = x - pivot.x, dy = y - pivot.y, d = Math.hypot(dx, dy);
  const angle = (Math.atan2(dy, dx) + 2 * Math.PI) % (2 * Math.PI);
  if (s.kind === 'parallel') {
    if (h.kind === 'special-origin') return { ...s, origin: { x, y } };
    return h.kind === 'special-direction' && d > .25 ? { ...s, angleRad: angle } : s;
  }
  if (h.kind === 'special-center') return { ...s, center: { x, y } };
  if (s.kind === 'focus') {
    const r = Math.max(0, d - focusOffset);
    if (h.kind === 'special-focus-inner') return { ...s, innerRadiusPx: Math.min(r, s.outerRadiusPx) };
    if (h.kind === 'special-focus-outer') return { ...s, outerRadiusPx: Math.min(MAX_STROKE_COORD, Math.max(r, s.innerRadiusPx)) };
  }
  if (s.kind === 'concentric') {
    if (h.kind === 'special-ellipse-major') return {
      ...s, angleRad: d <= .25 ? s.angleRad : angle, guideRadiusPx: Math.min(MAX_STROKE_COORD, Math.max(1, d)),
    };
    if (h.kind === 'special-ellipse-minor') {
      const minor = Math.abs(dy * Math.cos(s.angleRad) - dx * Math.sin(s.angleRad));
      return { ...s, aspect: Math.min(1, Math.max(.1, minor / s.guideRadiusPx)) };
    }
  }
  return s;
}
