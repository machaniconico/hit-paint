/**
 * Pillar 2: Zero-Dependency Software 3D Triangle Mesh Rasterizer -> LT G-Buffer & Shaded RGBA.
 * Supports arbitrary imported OBJ/glTF Mesh3D models with Z-buffer, Blinn-Phong lighting,
 * camera orbit (yaw/pitch/distance), and direct LtGBuffer output for high-precision LT conversion.
 */
import { vec3Cross, vec3Dot, vec3Norm, vec3Sub, type Vec3 } from './mannequin';
import type { LtGBuffer } from './lt-conversion';
import type { Mesh3D } from './mesh-loader';

export interface MeshRenderCamera {
  readonly yawDeg: number;
  readonly pitchDeg: number;
  readonly distanceM: number;
  readonly fovYDeg?: number;
  readonly lightDir?: Vec3;
}

export interface MeshRenderOutput {
  readonly gbuffer: LtGBuffer;
  readonly shadedRgba: Uint8ClampedArray;
}

function rotatePoint(p: Vec3, yawRad: number, pitchRad: number): Vec3 {
  const cy = Math.cos(yawRad), sy = Math.sin(yawRad);
  const x1 = p.x * cy + p.z * sy;
  const y1 = p.y;
  const z1 = -p.x * sy + p.z * cy;

  const cp = Math.cos(pitchRad), sp = Math.sin(pitchRad);
  return {
    x: x1,
    y: y1 * cp - z1 * sp,
    z: y1 * sp + z1 * cp,
  };
}

/** Visit covered pixel centres with screen-space barycentric weights. */
export function rasterizeTriangle(
  width: number, height: number,
  x0: number, y0: number, x1: number, y1: number, x2: number, y2: number,
  write: (index: number, w0: number, w1: number, w2: number) => void,
): void {
  const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
  if (Math.abs(area) < 1e-4) return;
  const invArea = 1 / area;
  const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
  const maxX = Math.min(width - 1, Math.ceil(Math.max(x0, x1, x2)));
  const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
  const maxY = Math.min(height - 1, Math.ceil(Math.max(y0, y1, y2)));
  for (let py = minY; py <= maxY; py++) {
    const sy = py + 0.5;
    for (let px = minX; px <= maxX; px++) {
      const sx = px + 0.5;
      const w0 = ((x1 - sx) * (y2 - sy) - (y1 - sy) * (x2 - sx)) * invArea;
      const w1 = ((x2 - sx) * (y0 - sy) - (y2 - sy) * (x0 - sx)) * invArea;
      const w2 = 1 - w0 - w1;
      if (w0 >= -1e-5 && w1 >= -1e-5 && w2 >= -1e-5) write(py * width + px, w0, w1, w2);
    }
  }
}

/**
 * Rasterize a 3D triangle mesh into both shaded RGBA preview and an exact LtGBuffer.
 */
export function renderMeshToGBuffer(
  mesh: Mesh3D,
  width: number,
  height: number,
  cam: MeshRenderCamera,
): MeshRenderOutput {
  const depth = new Float32Array(width * height).fill(Infinity);
  const normal = new Float32Array(width * height * 3);
  const objectId = new Uint32Array(width * height);
  const luminance = new Float32Array(width * height).fill(1.0);
  const shadedRgba = new Uint8ClampedArray(width * height * 4);

  const yaw = (cam.yawDeg * Math.PI) / 180;
  const pitch = (cam.pitchDeg * Math.PI) / 180;
  const fovY = ((cam.fovYDeg ?? 45) * Math.PI) / 180;
  const focal = (height * 0.5) / Math.tan(fovY * 0.5);
  const cx = width * 0.5;
  const cy = height * 0.5;
  const light = vec3Norm(cam.lightDir ?? { x: 0.45, y: 0.75, z: 0.6 });

  const vCount = mesh.positions.length / 3;
  const camVerts: Vec3[] = new Array(vCount);
  const screenX = new Float32Array(vCount);
  const screenY = new Float32Array(vCount);
  const screenZ = new Float32Array(vCount);

  for (let i = 0; i < vCount; i += 1) {
    const p = rotatePoint(
      { x: mesh.positions[i * 3], y: mesh.positions[i * 3 + 1], z: mesh.positions[i * 3 + 2] },
      yaw,
      pitch,
    );
    const z = cam.distanceM - p.z;
    camVerts[i] = p;
    screenZ[i] = z;
    const invZ = z > 0.05 ? focal / z : 0;
    screenX[i] = cx + p.x * invZ;
    screenY[i] = cy - p.y * invZ;
  }

  const triCount = mesh.indices.length / 3;
  for (let t = 0; t < triCount; t += 1) {
    const i0 = mesh.indices[t * 3];
    const i1 = mesh.indices[t * 3 + 1];
    const i2 = mesh.indices[t * 3 + 2];
    if (screenZ[i0] <= 0.05 || screenZ[i1] <= 0.05 || screenZ[i2] <= 0.05) continue;

    const x0 = screenX[i0], y0 = screenY[i0], z0 = screenZ[i0];
    const x1 = screenX[i1], y1 = screenY[i1], z1 = screenZ[i1];
    const x2 = screenX[i2], y2 = screenY[i2], z2 = screenZ[i2];

    const e1 = vec3Sub(camVerts[i1], camVerts[i0]);
    const e2 = vec3Sub(camVerts[i2], camVerts[i0]);
    let faceN = vec3Norm(vec3Cross(e1, e2));
    if (faceN.z < 0) faceN = { x: -faceN.x, y: -faceN.y, z: -faceN.z };

    const ndotl = Math.max(0, vec3Dot(faceN, light));
    const lumVal = 0.22 + 0.78 * ndotl;
    const shadeByte = Math.round(lumVal * 255);
    const objId = mesh.triangleObjectIds[t] || 1;

    rasterizeTriangle(width, height, x0, y0, x1, y1, x2, y2, (idx, w0, w1, w2) => {
      const z = w0 * z0 + w1 * z1 + w2 * z2;
      if (z >= depth[idx]) return;
      depth[idx] = z;
      objectId[idx] = objId;
      normal[idx * 3] = faceN.x;
      normal[idx * 3 + 1] = faceN.y;
      normal[idx * 3 + 2] = faceN.z;
      luminance[idx] = lumVal;
      const o = idx * 4;
      shadedRgba[o] = shadeByte;
      shadedRgba[o + 1] = shadeByte;
      shadedRgba[o + 2] = shadeByte;
      shadedRgba[o + 3] = 255;
    });
  }

  return {
    gbuffer: { width, height, depth, normal, objectId, luminance },
    shadedRgba,
  };
}
