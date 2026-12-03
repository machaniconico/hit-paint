/**
 * Wave 3: Zero-Dependency Software 3D Capsule G-Buffer Renderer for Mannequin -> LT Conversion.
 * Projects the procedural 3D human mannequin into Depth, Normal, ObjectID, and Shaded Luminance
 * buffers ready for `convertLtRegion` (line art + screentone bands), with zero third-party deps.
 */
import {
  quatMul,
  quatRotateVec,
  vec3Add,
  vec3Dot,
  vec3Norm,
  vec3Scale,
  vec3Sub,
  type MannequinScene,
  type Quat,
  type Vec3,
} from './mannequin';
import type { LtGBuffer } from './lt-conversion';

export interface BodyMorphParams {
  readonly headScale?: number;
  readonly shoulderWidth?: number;
  readonly heightScale?: number;
  readonly limbThickness?: number;
}

export interface BoneGizmo2D {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly depth: number;
}

export interface MannequinRenderOptions {
  readonly morph?: BodyMorphParams;
  readonly groundShadow?: boolean;
}

export interface WorldBoneSegment {
  readonly id: string;
  readonly objectId: number;
  readonly start: Vec3;
  readonly end: Vec3;
  readonly radiusM: number;
}

/** Compute world-space 3D capsule segments for every bone in `scene` with optional body morphs. */
export function computeMannequinWorldBones(
  scene: MannequinScene,
  morph?: BodyMorphParams,
): WorldBoneSegment[] {
  const headScale = morph?.headScale ?? 1.0;
  const shoulderW = morph?.shoulderWidth ?? 1.0;
  const heightScale = morph?.heightScale ?? 1.0;
  const limbThick = morph?.limbThickness ?? 1.0;

  const worldPos = new Map<string, Vec3>();
  const worldRot = new Map<string, Quat>();
  const segments: WorldBoneSegment[] = [];

  for (let i = 0; i < scene.bones.length; i += 1) {
    const b = scene.bones[i];
    const pPos = b.parentId ? (worldPos.get(b.parentId) ?? { x: 0, y: 0, z: 0 }) : { x: 0, y: 0, z: 0 };
    const pRot = b.parentId ? (worldRot.get(b.parentId) ?? { x: 0, y: 0, z: 0, w: 1 }) : { x: 0, y: 0, z: 0, w: 1 };

    const scaledLocal: Vec3 = {
      x: b.localPosition.x * (b.id.includes('Arm') || b.id.includes('Shoulder') ? shoulderW : 1),
      y: b.localPosition.y * heightScale,
      z: b.localPosition.z,
    };
    const start = vec3Add(pPos, quatRotateVec(pRot, scaledLocal));
    const rot = quatMul(pRot, b.rotation);
    const dir = b.id === 'head' || b.id === 'spine' || b.id === 'pelvis'
      ? { x: 0, y: 1, z: 0 }
      : { x: 0, y: -1, z: 0 };
    const lenScale = b.id === 'head' ? headScale : heightScale;
    const end = vec3Add(start, quatRotateVec(rot, vec3Scale(dir, b.lengthM * lenScale)));

    worldPos.set(b.id, start);
    worldRot.set(b.id, rot);

    const baseRad = b.id === 'head' ? 0.11 * headScale : b.id === 'spine' || b.id === 'pelvis' ? 0.13 * limbThick : 0.055 * limbThick;
    segments.push({ id: b.id, objectId: i + 1, start, end, radiusM: baseRad });
  }

  return segments;
}

/** Project mannequin bone joints into 2D screen coordinates for interactive gizmo overlay. */
export function projectMannequinGizmos(
  scene: MannequinScene,
  width: number,
  height: number,
  morph?: BodyMorphParams,
): BoneGizmo2D[] {
  const segments = computeMannequinWorldBones(scene, morph);
  const camPos = scene.camera.position;
  const focal = (height * 0.5) / Math.tan(((scene.camera.fovYDeg * Math.PI) / 180) * 0.5);
  const cx = width * 0.5;
  const cy = height * 0.5;
  return segments.map((seg) => {
    const rel = vec3Sub(seg.end, camPos);
    const z = Math.max(0.1, -rel.z);
    return {
      id: seg.id,
      x: cx + (rel.x * focal) / z,
      y: cy - (rel.y * focal) / z,
      depth: z,
    };
  });
}

/**
 * Render `scene` into an LT-ready G-Buffer (Depth + Normal + ObjectID + Shaded Luminance).
 * Pure TypeScript, zero WebGL / Three.js dependency, deterministic across all platforms.
 */
export function renderMannequinToGBuffer(
  scene: MannequinScene,
  width: number,
  height: number,
  opts?: MannequinRenderOptions,
): LtGBuffer {
  const depth = new Float32Array(width * height).fill(Infinity);
  const normal = new Float32Array(width * height * 3);
  const objectId = new Uint32Array(width * height);
  const luminance = new Float32Array(width * height).fill(1.0);

  const segments = computeMannequinWorldBones(scene, opts?.morph);
  const camPos = scene.camera.position;
  const focal = (height * 0.5) / Math.tan(((scene.camera.fovYDeg * Math.PI) / 180) * 0.5);
  const light = vec3Norm(scene.lightDir);
  const cx = width * 0.5;
  const cy = height * 0.5;

  const project = (p: Vec3) => {
    const rel = vec3Sub(p, camPos);
    const z = Math.max(0.1, -rel.z);
    return {
      sx: cx + (rel.x * focal) / z,
      sy: cy - (rel.y * focal) / z,
      z,
    };
  };

  for (const seg of segments) {
    const a = project(seg.start);
    const b = project(seg.end);
    const avgZ = (a.z + b.z) * 0.5;
    const radPx = Math.max(2, (seg.radiusM * focal) / avgZ);

    const minX = Math.max(0, Math.floor(Math.min(a.sx, b.sx) - radPx - 1));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(a.sx, b.sx) + radPx + 1));
    const minY = Math.max(0, Math.floor(Math.min(a.sy, b.sy) - radPx - 1));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(a.sy, b.sy) + radPx + 1));

    const dx = b.sx - a.sx;
    const dy = b.sy - a.sy;
    const lenSq = dx * dx + dy * dy;

    for (let py = minY; py <= maxY; py += 1) {
      for (let px = minX; px <= maxX; px += 1) {
        const sx = px + 0.5;
        const sy = py + 0.5;
        const t = lenSq > 1e-6 ? Math.max(0, Math.min(1, ((sx - a.sx) * dx + (sy - a.sy) * dy) / lenSq)) : 0;
        const clx = a.sx + dx * t;
        const cly = a.sy + dy * t;
        const ox = sx - clx;
        const oy = sy - cly;
        const distSq = ox * ox + oy * oy;
        const rSq = radPx * radPx;
        if (distSq > rSq) continue;

        const nz = Math.sqrt(Math.max(0, 1 - distSq / rSq));
        const nx = ox / radPx;
        const ny = -oy / radPx;
        const z = (a.z + (b.z - a.z) * t) - nz * seg.radiusM;
        const idx = py * width + px;

        if (z < depth[idx]) {
          depth[idx] = z;
          objectId[idx] = seg.objectId;
          normal[idx * 3] = nx;
          normal[idx * 3 + 1] = ny;
          normal[idx * 3 + 2] = nz;
          const ndotl = Math.max(0, vec3Dot({ x: nx, y: ny, z: nz }, light));
          luminance[idx] = 0.2 + 0.8 * ndotl;
        }
      }
    }
  }

  if (opts?.groundShadow) {
    // Soft elliptical ground contact shadow beneath the lowest bone y
    let minWorldY = Infinity;
    for (const seg of segments) minWorldY = Math.min(minWorldY, seg.start.y, seg.end.y);
    const footProj = project({ x: 0, y: minWorldY, z: 0 });
    const rx = Math.max(8, (0.35 * focal) / footProj.z);
    const ry = Math.max(3, rx * 0.28);
    const minX = Math.max(0, Math.floor(footProj.sx - rx));
    const maxX = Math.min(width - 1, Math.ceil(footProj.sx + rx));
    const minY = Math.max(0, Math.floor(footProj.sy - ry));
    const maxY = Math.min(height - 1, Math.ceil(footProj.sy + ry));
    for (let py = minY; py <= maxY; py++) {
      for (let px = minX; px <= maxX; px++) {
        const idx = py * width + px;
        if (objectId[idx] !== 0) continue;
        const nx = (px - footProj.sx) / rx;
        const ny = (py - footProj.sy) / ry;
        const d2 = nx * nx + ny * ny;
        if (d2 < 1) {
          luminance[idx] = Math.min(luminance[idx], 0.45 + 0.55 * d2);
        }
      }
    }
  }

  return { width, height, depth, normal, objectId, luminance };
}
