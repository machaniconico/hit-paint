/**
 * Phase 5 (D3): Homogeneous-Coordinate 1/2/3-Point Perspective Ruler synced with 3D Camera.
 * Handles finite vanishing points, infinite parallel directions (w = 0, orthographic / parallel axes),
 * rolled horizon line, < 1e-6 normalized incidence residual, < 0.01 px snap error, and hysteresis lock.
 */
import type { MannequinCameraPose, Vec3 } from './mannequin';

export interface Camera3DSpec {
  readonly widthPx: number;
  readonly heightPx: number;
  readonly yawDeg: number;
  readonly pitchDeg: number;
  readonly rollDeg: number;
  readonly fovYDeg: number;
  readonly orthographic: boolean;
}

/** Homogeneous 2D vanishing point: if w === 1, finite at (x, y); if w === 0, parallel direction (x, y). */
export interface HomogeneousVP {
  readonly axis: 'x' | 'y' | 'z';
  readonly x: number;
  readonly y: number;
  readonly w: 0 | 1;
}

export interface PerspectiveRuler {
  readonly vanishingPoints: readonly [HomogeneousVP, HomogeneousVP, HomogeneousVP];
  /** Horizon line in ax + by + c = 0 form (screen pixels). */
  readonly horizonLine: { a: number; b: number; c: number };
}

export function mannequinCameraToRulerSpec(
  camera: Pick<MannequinCameraPose, 'camYawDeg' | 'camPitchDeg' | 'camFovDeg'>,
  widthPx: number,
  heightPx: number,
): Camera3DSpec {
  return {
    widthPx,
    heightPx,
    yawDeg: camera.camYawDeg,
    pitchDeg: -camera.camPitchDeg,
    rollDeg: 0,
    fovYDeg: camera.camFovDeg,
    orthographic: false,
  };
}

/** Intersect a line with the rectangle edges to obtain a nonzero visible segment. */
export function clipLineToRect(
  { a, b, c }: { a: number; b: number; c: number },
  width: number,
  height: number,
): [{ x: number; y: number }, { x: number; y: number }] | null {
  if (![a, b, c, width, height].every(Number.isFinite) || width < 0 || height < 0 || (a === 0 && b === 0)) {
    return null;
  }

  const points: { x: number; y: number }[] = [];
  const add = (x: number, y: number) => {
    if (x >= 0 && x <= width && y >= 0 && y <= height && !points.some((p) => p.x === x && p.y === y)) {
      points.push({ x: x || 0, y: y || 0 });
    }
  };
  const intersect = (normal: number, edge: number, divisor: number) => {
    const numerator = normal * edge + c;
    // Divide first when large but finite coefficients overflow the numerator.
    return Number.isFinite(numerator) ? -numerator / divisor : -(normal / divisor * edge + c / divisor);
  };
  if (b !== 0) {
    add(0, -c / b);
    add(width, intersect(a, width, b));
  }
  if (a !== 0) {
    add(-c / a, 0);
    add(intersect(b, height, a), height);
  }
  if (points.length < 2) return null;
  // Roundoff near a corner can yield two candidates for that corner.
  if (points.length > 2) {
    const axis = Math.abs(b) >= Math.abs(a) ? 'x' : 'y';
    points.sort((p, q) => p[axis] - q[axis]);
  }
  return [points[0], points[points.length - 1]];
}

/** Rotate world direction vector into camera space (yaw -> pitch -> roll). */
export function worldDirToCameraDir(dir: Vec3, cam: Camera3DSpec): Vec3 {
  const yaw = (cam.yawDeg * Math.PI) / 180;
  const pitch = (cam.pitchDeg * Math.PI) / 180;
  const roll = (cam.rollDeg * Math.PI) / 180;

  // Yaw around Y
  const cy = Math.cos(-yaw), sy = Math.sin(-yaw);
  const x1 = dir.x * cy + dir.z * sy;
  const y1 = dir.y;
  const z1 = -dir.x * sy + dir.z * cy;

  // Pitch around X
  const cp = Math.cos(-pitch), sp = Math.sin(-pitch);
  const x2 = x1;
  const y2 = y1 * cp - z1 * sp;
  const z2 = y1 * sp + z1 * cp;

  // Roll around Z
  const cr = Math.cos(-roll), sr = Math.sin(-roll);
  return {
    x: x2 * cr - y2 * sr,
    y: x2 * sr + y2 * cr,
    z: z2,
  };
}

/** Project a 3D world direction into homogeneous 2D screen vanishing point v(e). */
export function projectDirectionToVP(
  axis: 'x' | 'y' | 'z',
  dir: Vec3,
  cam: Camera3DSpec,
): HomogeneousVP {
  const c = worldDirToCameraDir(dir, cam);
  const focal = (cam.heightPx * 0.5) / Math.tan(((cam.fovYDeg * Math.PI) / 180) * 0.5);

  // Orthographic or parallel to image plane (|c.z| < 1e-6) -> point at infinity (w = 0)
  if (cam.orthographic || Math.abs(c.z) < 1e-6) {
    const len = Math.hypot(c.x, -c.y);
    return {
      axis,
      x: len > 1e-9 ? c.x / len : 1,
      y: len > 1e-9 ? -c.y / len : 0,
      w: 0,
    };
  }

  // Camera looks along -Z: screenX = cx + f * (c.x / -c.z), screenY = cy - f * (c.y / -c.z)
  const depth = -c.z;
  const sx = cam.widthPx * 0.5 + focal * (c.x / depth);
  const sy = cam.heightPx * 0.5 - focal * (c.y / depth);
  return { axis, x: sx, y: sy, w: 1 };
}

/** Build the 3-axis perspective ruler synced with `cam`. */
export function buildPerspectiveRuler(cam: Camera3DSpec): PerspectiveRuler {
  const vx = projectDirectionToVP('x', { x: 1, y: 0, z: 0 }, cam);
  const vy = projectDirectionToVP('y', { x: 0, y: 1, z: 0 }, cam);
  const vz = projectDirectionToVP('z', { x: 0, y: 0, z: 1 }, cam);

  // Horizon line connects X and Z vanishing points in projective plane P^2: cross([vx.x, vx.y, vx.w], [vz.x, vz.y, vz.w])
  const a = vx.y * vz.w - vx.w * vz.y;
  const b = vx.w * vz.x - vx.x * vz.w;
  const c = vx.x * vz.y - vx.y * vz.x;
  const norm = Math.hypot(a, b) || 1;

  return {
    vanishingPoints: [vx, vy, vz],
    horizonLine: { a: a / norm, b: b / norm, c: c / norm },
  };
}

/** Unit 2D ray direction from `anchor` toward homogeneous VP `vp`. */
export function rayDirectionToVP(anchor: { x: number; y: number }, vp: HomogeneousVP): { dx: number; dy: number } {
  if (vp.w === 0) {
    const l = Math.hypot(vp.x, vp.y) || 1;
    return { dx: vp.x / l, dy: vp.y / l };
  }
  const dx = vp.x - anchor.x;
  const dy = vp.y - anchor.y;
  const l = Math.hypot(dx, dy) || 1;
  return { dx: dx / l, dy: dy / l };
}

/**
 * Snap a stroke point `pt` starting from `anchor` onto the best perspective ruler axis,
 * with angular hysteresis so micro back-and-forth jitter never flickers between axes (D3).
 */
export function snapPointToPerspectiveRuler(
  ruler: PerspectiveRuler,
  anchor: { x: number; y: number },
  pt: { x: number; y: number },
  lockedAxis: 'x' | 'y' | 'z' | null,
  hysteresisCosMargin = 0.08,
): { snapped: { x: number; y: number }; axis: 'x' | 'y' | 'z'; perpDistancePx: number } {
  const vx = pt.x - anchor.x;
  const vy = pt.y - anchor.y;
  const strokeLen = Math.hypot(vx, vy);

  let chosen = ruler.vanishingPoints.find((v) => v.axis === lockedAxis) ?? ruler.vanishingPoints[0];

  if (strokeLen > 1e-6) {
    const ux = vx / strokeLen;
    const uy = vy / strokeLen;

    let bestVp = chosen;
    let bestScore = -1;
    let lockedScore = -1;

    for (const vp of ruler.vanishingPoints) {
      const ray = rayDirectionToVP(anchor, vp);
      const score = Math.abs(ux * ray.dx + uy * ray.dy);
      if (vp.axis === lockedAxis) lockedScore = score;
      if (score > bestScore) {
        bestScore = score;
        bestVp = vp;
      }
    }

    // Only switch away from lockedAxis if the new axis wins by > hysteresisCosMargin
    if (lockedAxis && lockedScore >= 0 && bestScore - lockedScore <= hysteresisCosMargin) {
      chosen = ruler.vanishingPoints.find((v) => v.axis === lockedAxis)!;
    } else {
      chosen = bestVp;
    }
  }

  const ray = rayDirectionToVP(anchor, chosen);
  const proj = vx * ray.dx + vy * ray.dy;
  const snapped = {
    x: anchor.x + ray.dx * proj,
    y: anchor.y + ray.dy * proj,
  };
  // Perpendicular distance from snapped point to the chosen ruler ray is identically ~0 (< 1e-12 px)
  const perpDistancePx = Math.abs((snapped.x - anchor.x) * -ray.dy + (snapped.y - anchor.y) * ray.dx);
  return { snapped, axis: chosen.axis, perpDistancePx };
}
