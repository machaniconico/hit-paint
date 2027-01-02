import { renderPbr } from './software-pbr';
import { resolvePbr, validatePbrCamera, type Scene3dPbrOptions } from './pbr-lighting';
import { vec3Add, vec3Cross, vec3Dot, vec3Norm, vec3Scale, vec3Sub, type Vec3 } from './mannequin';
import type { LtGBuffer } from './lt-conversion';
import { rasterizeTriangle } from './software-mesh-rasterizer';

export type PrimitiveKind = 'cube' | 'sphere' | 'cylinder' | 'room-box';
export interface PrimitiveInstance {
  id: string;
  kind: PrimitiveKind;
  position: Vec3;
  scale: Vec3;
  yawDeg: number;
  objectId: number;
}

export interface DirectionalLight {
  azimuthDeg: number;
  elevationDeg: number;
  intensity: number;
  castGroundShadow: boolean;
}

interface PrimitiveMesh {
  positions: Float32Array;
  indices: Uint32Array;
  normals: Float32Array;
}

const radians = Math.PI / 180;

/** Unit-sized meshes centred at the origin. The room opens toward +Z and above. */
export function createPrimitiveMesh(kind: PrimitiveKind, segments = 24): PrimitiveMesh {
  if (!Number.isSafeInteger(segments) || segments < 3 || segments > 256) throw new RangeError('Expected 3–256 segments');
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const vertex = (point: Vec3, normal: Vec3) => {
    const index = positions.length / 3;
    positions.push(point.x, point.y, point.z);
    normals.push(normal.x, normal.y, normal.z);
    return index;
  };

  if (kind === 'cube' || kind === 'room-box') {
    const x = { x: 1, y: 0, z: 0 }, y = { x: 0, y: 1, z: 0 }, z = { x: 0, y: 0, z: 1 };
    const room = kind === 'room-box';
    const face = (u: Vec3, v: Vec3) => {
      const outward = vec3Cross(u, v);
      const normal = room ? vec3Scale(outward, -1) : outward;
      const corners = [vec3Scale(vec3Add(u, v), -1), vec3Sub(u, v), vec3Add(u, v), vec3Sub(v, u)];
      const [a, b, c, d] = corners.map(corner => vertex(vec3Scale(vec3Add(outward, corner), 0.5), normal));
      indices.push(...(room ? [a, c, b, a, d, c] : [a, b, c, a, c, d]));
    };
    face(y, z);
    face(z, y);
    face(x, z);
    face(y, x);
    if (!room) {
      face(z, x);
      face(x, y);
    }
  } else if (kind === 'sphere') {
    const latitudes = Math.max(2, Math.ceil(segments / 2));
    const top = vertex({ x: 0, y: 0.5, z: 0 }, { x: 0, y: 1, z: 0 });
    for (let row = 1; row < latitudes; row++) {
      const polar = Math.PI * row / latitudes;
      for (let col = 0; col < segments; col++) {
        const theta = 2 * Math.PI * col / segments;
        const n = { x: Math.sin(polar) * Math.cos(theta), y: Math.cos(polar), z: Math.sin(polar) * Math.sin(theta) };
        vertex(vec3Scale(n, 0.5), n);
      }
    }
    const bottom = vertex({ x: 0, y: -0.5, z: 0 }, { x: 0, y: -1, z: 0 });
    for (let col = 0; col < segments; col++) {
      const next = (col + 1) % segments;
      indices.push(top, 1 + next, 1 + col);
      for (let row = 0; row < latitudes - 2; row++) {
        const ring = 1 + row * segments;
        const a = ring + col, b = ring + next;
        indices.push(a, b, a + segments, b, b + segments, a + segments);
      }
      const last = bottom - segments;
      indices.push(last + col, last + next, bottom);
    }
  } else if (kind === 'cylinder') {
    for (let col = 0; col < segments; col++) {
      const theta = 2 * Math.PI * col / segments;
      const n = { x: Math.cos(theta), y: 0, z: Math.sin(theta) };
      for (const y of [-0.5, 0.5]) vertex({ x: n.x / 2, y, z: n.z / 2 }, n);
      const a = col * 2, b = ((col + 1) % segments) * 2;
      indices.push(a, a + 1, b, b, a + 1, b + 1);
    }
    for (const side of [-1, 1]) {
      const n = { x: 0, y: side, z: 0 };
      const y = side / 2;
      const centre = vertex({ x: 0, y, z: 0 }, n);
      for (let col = 0; col < segments; col++) {
        const theta = 2 * Math.PI * col / segments;
        const a = vertex({ x: Math.cos(theta) / 2, y, z: Math.sin(theta) / 2 }, n);
        const b = centre + 1 + (col + 1) % segments;
        indices.push(centre, side > 0 ? b : a, side > 0 ? a : b);
      }
    }
  } else {
    throw new RangeError('Unknown primitive kind');
  }
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices), normals: new Float32Array(normals) };
}

interface PrimitiveCamera {
  distM: number;
  yawDeg: number;
  pitchDeg: number;
  fovDeg: number;
}

interface RenderedPrimitives {
  rgba: Uint8ClampedArray;
  depth: Float32Array;
  objectIds: Uint16Array;
}

const NEAR = 0.1;
const MAX_PIXELS = 8192 * 8192;
const components = ({ x, y, z }: Vec3) => [x, y, z];
const readVec = (array: Float32Array, index: number): Vec3 =>
  ({ x: array[index * 3], y: array[index * 3 + 1], z: array[index * 3 + 2] });

function validateScene(width: number, height: number, primitives: readonly PrimitiveInstance[], camera: PrimitiveCamera, light: DirectionalLight) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height > MAX_PIXELS) {
    throw new RangeError('Invalid primitive render dimensions');
  }
  if (![camera.distM, camera.yawDeg, camera.pitchDeg, camera.fovDeg, light.azimuthDeg, light.elevationDeg, light.intensity].every(Number.isFinite)
    || camera.distM <= 0 || camera.fovDeg <= 0 || camera.fovDeg >= 180 || light.intensity < 0) {
    throw new RangeError('Invalid camera or directional light');
  }
  const ids = new Set<number>();
  for (const { position, scale, yawDeg, objectId } of primitives) {
    if (![...components(position), ...components(scale), yawDeg].every(Number.isFinite)
      || components(scale).some(value => value <= 0)
      || !Number.isInteger(objectId) || objectId < 1 || objectId > 65535 || ids.has(objectId)) {
      throw new RangeError('Expected finite transforms, positive scales and distinct nonzero Uint16 object IDs');
    }
    ids.add(objectId);
  }
}

function direction(azimuthDeg: number, elevationDeg: number): Vec3 {
  const azimuth = azimuthDeg * radians, elevation = elevationDeg * radians;
  const horizontal = Math.cos(elevation);
  return { x: horizontal * Math.sin(azimuth), y: Math.sin(elevation), z: horizontal * Math.cos(azimuth) };
}

interface ClipVertex { point: Vec3; normal: Vec3 }

// Clip before perspective division so a nearby wall or long shadow can cross the camera plane.
function clipNear(triangle: readonly ClipVertex[]): ClipVertex[] {
  const clipped: ClipVertex[] = [];
  let previous = triangle[triangle.length - 1];
  for (const current of triangle) {
    if ((previous.point.z < NEAR) !== (current.point.z < NEAR)) {
      const t = (NEAR - previous.point.z) / (current.point.z - previous.point.z);
      const point = vec3Add(previous.point, vec3Scale(vec3Sub(current.point, previous.point), t));
      const normal = vec3Add(previous.normal, vec3Scale(vec3Sub(current.normal, previous.normal), t));
      clipped.push({ point: { ...point, z: NEAR }, normal });
    }
    if (current.point.z >= NEAR) clipped.push(current);
    previous = current;
  }
  return clipped;
}

function projectTriangle(
  width: number, height: number, focalX: number, focalY: number, triangle: readonly ClipVertex[],
  write: (index: number, a: number, b: number, c: number, vertices: readonly [ClipVertex, ClipVertex, ClipVertex]) => void,
) {
  const visible = clipNear(triangle);
  for (let i = 1; i + 1 < visible.length; i++) {
    const vertices = [visible[0], visible[i], visible[i + 1]] as const;
    const [a, b, c] = vertices.map(({ point: { x, y, z } }) => ({ x: width / 2 + x * focalX / z, y: height / 2 - y * focalY / z }));
    rasterizeTriangle(width, height, a.x, a.y, b.x, b.y, c.x, c.y, (index, w0, w1, w2) => write(index, w0, w1, w2, vertices));
  }
}

function transformVertex(mesh: PrimitiveMesh, { position, scale, yawDeg }: PrimitiveInstance) {
  const sin = Math.sin(yawDeg * radians),
    cos = Math.cos(yawDeg * radians);
  const rotate = ({ x, y, z }: Vec3): Vec3 => ({ x: x * cos + z * sin, y, z: z * cos - x * sin });
  return (i: number) => {
    const { x, y, z } = readVec(mesh.positions, i);
    const world = vec3Add(position, rotate({ x: x * scale.x, y: y * scale.y, z: z * scale.z }));
    const n = readVec(mesh.normals, i);
    const worldNormal = vec3Norm(rotate({ x: n.x / scale.x, y: n.y / scale.y, z: n.z / scale.z }));
    return { world, worldNormal };
  };
}

function expandPrimitives(primitives: readonly PrimitiveInstance[]) {
  // Counts for the default 24 segments, checked before generating any meshes.
  const counts = { cube: [24, 12], 'room-box': [16, 8], sphere: [266, 528], cylinder: [98, 96] };
  let vertices = 0,
    faces = 0;
  for (const { kind } of primitives) {
    if (!Object.prototype.hasOwnProperty.call(counts, kind)) throw new RangeError('Unknown primitive kind');
    vertices += counts[kind][0];
    faces += counts[kind][1];
    if (vertices > 1000000 || faces > 500000) throw new RangeError('Primitive mesh too large');
  }
  const meshes = new Map<PrimitiveKind, PrimitiveMesh>();
  function scan(output?: {
    positions: Float64Array;
    normals: Float64Array;
    indices: Uint32Array;
    triangleObjectIds: Uint32Array;
  }) {
    let vertex = 0,
      index = 0;
    for (const instance of primitives) {
      const mesh = meshes.get(instance.kind) ?? createPrimitiveMesh(instance.kind);
      meshes.set(instance.kind, mesh);
      const transform = transformVertex(mesh, { ...instance, yawDeg: instance.yawDeg % 360 });
      if (output) {
        output.triangleObjectIds.fill(instance.objectId, index / 3, (index + mesh.indices.length) / 3);
        for (const i of mesh.indices) output.indices[index++] = vertex + i;
      }
      for (let i = 0; i < mesh.positions.length / 3; i++) {
        const { world, worldNormal } = transform(i);
        if (!components(world).every(x => Math.abs(x) <= 1e12)) throw new RangeError('Invalid world coordinates');
        if (output) {
          output.positions.set(components(world), vertex * 3);
          output.normals.set(components(worldNormal), vertex * 3);
          vertex++;
        }
      }
    }
  }
  scan();
  const result = {
    positions: new Float64Array(vertices * 3),
    normals: new Float64Array(vertices * 3),
    indices: new Uint32Array(faces * 3),
    triangleObjectIds: new Uint32Array(faces),
  };
  scan(result);
  return result;
}

function renderPhysicalScene(
  width: number, height: number, primitives: readonly PrimitiveInstance[], camera: PrimitiveCamera, light: DirectionalLight,
  pbr: Scene3dPbrOptions,
) {
  validateScene(width, height, primitives, camera, light);
  const cam = validatePbrCamera(width, height, camera.yawDeg, camera.pitchDeg, camera.distM, camera.fovDeg);
  const settings = resolvePbr(pbr, light);
  return renderPbr(expandPrimitives(primitives), width, height, cam, settings);
}

function renderScene(
  width: number, height: number, primitives: readonly PrimitiveInstance[], camera: PrimitiveCamera, light: DirectionalLight,
  lt: boolean,
) {
  validateScene(width, height, primitives, camera, light);
  const pixels = width * height;
  const rgba = new Uint8ClampedArray(pixels * 4);
  const depth = new Float32Array(pixels).fill(Infinity);
  const objectIds = new Uint16Array(pixels);
  const normal = lt ? new Float32Array(pixels * 3) : undefined;
  const luminance = lt ? new Float32Array(pixels).fill(1) : undefined;

  const backwards = direction(camera.yawDeg, camera.pitchDeg);
  const yaw = camera.yawDeg * radians;
  const right = { x: Math.cos(yaw), y: 0, z: -Math.sin(yaw) };
  const up = vec3Cross(backwards, right);
  const focal = height / (2 * Math.tan(camera.fovDeg * radians / 2));
  const toCamera = (v: Vec3): Vec3 =>
    ({ x: vec3Dot(v, right), y: vec3Dot(v, up), z: camera.distM - vec3Dot(v, backwards) });

  const lightDir = direction(light.azimuthDeg, light.elevationDeg);
  const shadowStrength = Math.min(1, light.intensity) * 0.55;
  // The low-resolution shadow mask also sets the footprint of the penumbra at large canvas sizes.
  const maskScale = Math.min(1, 512 / Math.max(width, height));
  const maskWidth = Math.max(1, Math.round(width * maskScale));
  const maskHeight = Math.max(1, Math.round(height * maskScale));
  const maskFocalX = focal * maskWidth / width, maskFocalY = focal * maskHeight / height;
  const mask = light.castGroundShadow && lightDir.y > 1e-4 && shadowStrength > 0
    ? new Uint8Array(maskWidth * maskHeight) : undefined;
  const meshes = new Map<PrimitiveKind, PrimitiveMesh>();

  const floorIds = new Set<number>();
  for (const instance of primitives) {
    const { kind, position, scale, objectId } = instance;
    const mesh = meshes.get(kind) ?? createPrimitiveMesh(kind);
    meshes.set(kind, mesh);
    const transform = transformVertex(mesh, instance);
    const vertices: ClipVertex[] = [];
    const shadowVertices: ClipVertex[] = [];
    if (kind === 'room-box' && Math.abs(position.y - scale.y / 2) < 1e-6) floorIds.add(objectId);
    for (let i = 0; i < mesh.positions.length / 3; i++) {
      const { world, worldNormal } = transform(i);
      vertices.push({ point: toCamera(world), normal: worldNormal });
      if (mask && kind !== 'room-box') {
        const distance = Math.max(0, world.y) / lightDir.y;
        shadowVertices.push({
          point: toCamera({ x: world.x - lightDir.x * distance, y: 0, z: world.z - lightDir.z * distance }),
          normal: worldNormal,
        });
      }
    }

    for (let i = 0; i < mesh.indices.length; i += 3) {
      const a = mesh.indices[i], b = mesh.indices[i + 1], c = mesh.indices[i + 2];
      if (mask && shadowVertices.length && position.y + scale.y / 2 > 0) {
        projectTriangle(maskWidth, maskHeight, maskFocalX, maskFocalY,
          [shadowVertices[a], shadowVertices[b], shadowVertices[c]], index => { mask[index] = 1; });
      }
      const [p, q, r] = [vertices[a].point, vertices[b].point, vertices[c].point];
      // Camera space reverses Z, so this winding is front-facing when the dot product is positive.
      if (vec3Dot(vec3Cross(vec3Sub(q, p), vec3Sub(r, p)), p) <= 0) continue;
      projectTriangle(width, height, focal, focal, [vertices[a], vertices[b], vertices[c]], (index, w0, w1, w2, [v0, v1, v2]) => {
        const k0 = w0 / v0.point.z, k1 = w1 / v1.point.z, k2 = w2 / v2.point.z;
        const z = 1 / (k0 + k1 + k2);
        if (z >= depth[index]) return;
        const n = vec3Norm({
          x: v0.normal.x * k0 + v1.normal.x * k1 + v2.normal.x * k2,
          y: v0.normal.y * k0 + v1.normal.y * k1 + v2.normal.y * k2,
          z: v0.normal.z * k0 + v1.normal.z * k1 + v2.normal.z * k2,
        });
        const shade = Math.min(1, 0.22 + 0.78 * light.intensity * Math.max(0, vec3Dot(n, lightDir)));
        depth[index] = z;
        objectIds[index] = objectId;
        const offset = index * 4;
        rgba[offset] = rgba[offset + 1] = rgba[offset + 2] = shade * 255;
        rgba[offset + 3] = 255;
        if (normal && luminance) {
          normal[index * 3] = n.x;
          normal[index * 3 + 1] = n.y;
          normal[index * 3 + 2] = n.z;
          luminance[index] = shade;
        }
      });
    }
  }

  if (mask) {
    const sx = maskWidth / width, sy = maskHeight / height;
    const cameraY = backwards.y * camera.distM;
    let minX = maskWidth, maxX = -1, minY = maskHeight, maxY = -1;
    for (let y = 0; y < maskHeight; y++) {
      for (let x = 0; x < maskWidth; x++) {
        if (!mask[y * maskWidth + x]) continue;
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
    if (maxX >= 0) {
      for (let y = Math.max(0, Math.floor((minY - 1) / sy)); y < Math.min(height, Math.ceil((maxY + 2) / sy)); y++) {
        const rayY = -backwards.y + (height / 2 - y - 0.5) * up.y / focal;
        const groundDepth = -cameraY / rayY;
        if (!(groundDepth >= NEAR) || !Number.isFinite(groundDepth)) continue;
        const my = Math.floor((y + 0.5) * sy);
        for (let x = Math.max(0, Math.floor((minX - 1) / sx)); x < Math.min(width, Math.ceil((maxX + 2) / sx)); x++) {
          const index = y * width + x;
          const id = objectIds[index];
          const floor = floorIds.has(id) && Math.abs(depth[index] - groundDepth) < groundDepth * 1e-5;
          if (id !== 0 && !floor) continue;
          const mx = Math.floor((x + 0.5) * sx);
          let coverage = 0;
          for (let v = Math.max(0, my - 1); v <= Math.min(maskHeight - 1, my + 1); v++) {
            for (let u = Math.max(0, mx - 1); u <= Math.min(maskWidth - 1, mx + 1); u++) {
              coverage += mask[v * maskWidth + u] * (u === mx ? 2 : 1) * (v === my ? 2 : 1);
            }
          }
          if (!coverage) continue;
          const alpha = shadowStrength * coverage / 16;
          const offset = index * 4;
          if (floor) {
            rgba[offset] = rgba[offset + 1] = rgba[offset + 2] = rgba[offset] * (1 - alpha);
            if (luminance) luminance[index] *= 1 - alpha;
          } else {
            depth[index] = groundDepth;
            rgba[offset + 3] = alpha * 255;
            if (luminance) luminance[index] = 1 - alpha;
          }
        }
      }
    }
  }
  return { rgba, depth, objectIds, normal, luminance };
}

export function renderPrimitivesScene(
  width: number, height: number, primitives: readonly PrimitiveInstance[], camera: PrimitiveCamera, light: DirectionalLight,
  pbr?: Scene3dPbrOptions,
): RenderedPrimitives;
export function renderPrimitivesScene(
  width: number, height: number, primitives: readonly PrimitiveInstance[], camera: PrimitiveCamera, light: DirectionalLight,
): RenderedPrimitives;
export function renderPrimitivesScene(
  width: number, height: number, primitives: readonly PrimitiveInstance[], camera: PrimitiveCamera, light: DirectionalLight,
  pbr?: Scene3dPbrOptions,
): RenderedPrimitives {
  if (pbr !== undefined) {
    const { shadedRgba, gbuffer } = renderPhysicalScene(width, height, primitives, camera, light, pbr);
    return { rgba: shadedRgba, depth: gbuffer.depth, objectIds: Uint16Array.from(gbuffer.objectId) };
  }
  const { rgba, depth, objectIds } = renderScene(width, height, primitives, camera, light, false);
  return { rgba, depth, objectIds };
}

export function renderPrimitivesToGBuffer(
  width: number, height: number, primitives: readonly PrimitiveInstance[], camera: PrimitiveCamera, light: DirectionalLight,
  pbr?: Scene3dPbrOptions,
): { rgba: Uint8ClampedArray; gbuffer: LtGBuffer };
export function renderPrimitivesToGBuffer(
  width: number, height: number, primitives: readonly PrimitiveInstance[], camera: PrimitiveCamera, light: DirectionalLight,
): { rgba: Uint8ClampedArray; gbuffer: LtGBuffer };
export function renderPrimitivesToGBuffer(
  width: number, height: number, primitives: readonly PrimitiveInstance[], camera: PrimitiveCamera, light: DirectionalLight,
  pbr?: Scene3dPbrOptions,
): { rgba: Uint8ClampedArray; gbuffer: LtGBuffer } {
  if (pbr !== undefined) {
    const { shadedRgba, gbuffer } = renderPhysicalScene(width, height, primitives, camera, light, pbr);
    return { rgba: shadedRgba, gbuffer };
  }
  const { rgba, depth, objectIds, normal, luminance } = renderScene(width, height, primitives, camera, light, true);
  return { rgba, gbuffer: { width, height, depth, objectId: Uint32Array.from(objectIds), normal: normal!, luminance } };
}
