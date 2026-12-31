import { isValidStrokeCoord } from '../domain/stroke-coord';
import type { PointerSample, Viewport } from '../types';
import { screenToDoc } from './screen-to-doc';

export interface PointerLikeEvent {
  clientX: number;
  clientY: number;
  pressure?: number;
  tiltX?: number;
  tiltY?: number;
  altitudeAngle?: number;
  azimuthAngle?: number;
  twist?: number;
  pointerType?: string;
  timeStamp: number;
}

type Point = { x: number; y: number };

function finite(value: number | undefined): value is number {
  return Number.isFinite(value);
}

// Pointer Events Level 3, §4.1.5.
function tiltToAngles(tiltX: number, tiltY: number) {
  const horizontal = Math.abs(tiltX) >= 90 || Math.abs(tiltY) >= 90;
  const axisAligned = tiltX === 0 || tiltY === 0;
  if (horizontal && !axisAligned) return { altitude: 0, azimuth: 0 };

  if (axisAligned) {
    const heading = Math.atan2(tiltY || 0, tiltX || 0);
    const azimuth = heading < 0 ? heading + 2 * Math.PI : heading;
    const altitude = horizontal ? 0 : Math.PI / 2 - Math.abs(tiltX || tiltY) * (Math.PI / 180);
    return { altitude, azimuth };
  }
  const x = tiltX * (Math.PI / 180);
  const y = tiltY * (Math.PI / 180);
  const tanX = Math.tan(x);
  const tanY = Math.tan(y);
  const heading = Math.atan2(tanY, tanX);
  const azimuth = heading < 0 ? heading + 2 * Math.PI : heading;
  const altitude = Math.atan(1 / Math.hypot(tanX, tanY));
  return { altitude, azimuth };
}

export function extractPointerSample(event: PointerLikeEvent, pt: Point): PointerSample {
  const pointerType = typeof event.pointerType === 'string' && event.pointerType ? event.pointerType : undefined;
  const rawPressure = event.pressure;
  const pressure = pointerType === 'pen' && finite(rawPressure)
    ? Math.max(0, Math.min(1, rawPressure))
    : finite(rawPressure) && rawPressure > 0 ? Math.min(1, rawPressure) : 0.5;
  const tiltX = finite(event.tiltX) ? event.tiltX : undefined;
  const tiltY = finite(event.tiltY) ? event.tiltY : undefined;
  let altitude = finite(event.altitudeAngle) ? Math.max(0, Math.min(Math.PI / 2, event.altitudeAngle)) : undefined;
  let azimuth = finite(event.azimuthAngle) ? event.azimuthAngle : undefined;
  if ((altitude === undefined || azimuth === undefined) && (tiltX !== undefined || tiltY !== undefined)) {
    const derived = tiltToAngles(tiltX ?? 0, tiltY ?? 0);
    altitude ??= derived.altitude;
    azimuth ??= derived.azimuth;
  }
  const twist = finite(event.twist) ? ((event.twist % 360) + 360) % 360 : undefined;
  return {
    x: pt.x, y: pt.y, pressure, tiltX, tiltY, altitude, azimuth, twist, pointerType,
    t: finite(event.timeStamp) ? event.timeStamp : 0,
  };
}

export function extractCoalescedEvents<T extends PointerLikeEvent>(
  nativeEvent: T & { getCoalescedEvents?: () => readonly T[] },
): readonly T[] {
  let events: readonly T[] | undefined;
  try {
    events = nativeEvent.getCoalescedEvents?.();
  } catch {
    events = undefined;
  }
  const candidates = Array.isArray(events) && events.length > 0 ? events : [nativeEvent];
  const hasFiniteCoordinates = (event: T) => Number.isFinite(event.clientX) && Number.isFinite(event.clientY);
  return candidates.every(hasFiniteCoordinates) ? candidates : candidates.filter(hasFiniteCoordinates);
}

type ClientPoint = Pick<PointerLikeEvent, 'clientX' | 'clientY'>;

export function extractPredictedPoints(
  nativeEvent: ClientPoint & { getPredictedEvents?: () => readonly ClientPoint[] },
  rect: Pick<DOMRect, 'left' | 'top'>,
  viewport: Viewport,
  snapPoint?: (anchor: Point, pt: Point) => Point,
  anchor?: Point | null,
  maxPoints = 8,
): Point[] {
  try {
    const events = nativeEvent.getPredictedEvents?.();
    const points: Point[] = [];
    if (!Array.isArray(events)) return points;
    for (const { clientX, clientY } of events.slice(0, Math.max(0, maxPoints))) {
      if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) continue;
      const pt = screenToDoc(clientX - rect.left, clientY - rect.top, viewport);
      if (!isValidStrokeCoord(pt.x, pt.y)) continue;
      if (snapPoint && anchor) {
        const snapped = snapPoint(anchor, pt);
        if (!isValidStrokeCoord(snapped.x, snapped.y)) continue;
        points.push(snapped);
      } else {
        points.push(pt);
      }
    }
    return points;
  } catch {
    return [];
  }
}
