import { vec3Add, vec3Cross, vec3Dot, vec3Norm, vec3Scale, vec3Sub, type Vec3 } from './mannequin';
import {
  acesToneMap,
  clipPolygon,
  createSurfaceShader,
  linearToSrgb,
  projectLight,
  rasterizeTriangle,
  readPoint,
  renderShadowMap,
  resolvePbr,
  sampleShadowPcf,
  shadowFrame,
  validatePbrCamera,
  visitFaces,
  type ShadowGeometry,
} from './pbr-lighting';

interface Vertex {
  x: number;
  y: number;
  z: number;
  world: Vec3;
  normal: Vec3;
}
function mix(a: Vertex, b: Vertex, t: number): Vertex {
  const lerp = (p: Vec3, q: Vec3) => vec3Add(p, vec3Scale(vec3Sub(q, p), t));
  return { ...lerp(a, b), world: lerp(a.world, b.world), normal: lerp(a.normal, b.normal) };
}

export function renderPbr(
  mesh: ShadowGeometry & { triangleObjectIds?: ArrayLike<number>; normals?: ArrayLike<number> },
  width: number,
  height: number,
  camera: ReturnType<typeof validatePbrCamera>,
  { material, rig }: ReturnType<typeof resolvePbr>,
) {
  const { yaw, pitch, dist, focal } = camera;
  // Primitive yaw orbits the camera. Mesh yaw rotates the world.
  const angle = mesh.normals ? yaw : -yaw;
  const right = { x: Math.cos(angle), y: 0, z: -Math.sin(angle) };
  const back = { x: -right.z * Math.cos(pitch), y: Math.sin(pitch), z: right.x * Math.cos(pitch) };
  const up = vec3Cross(back, right),
    eye = vec3Scale(back, dist);
  const view = (p: Vec3) => ({ x: vec3Dot(right, p), y: vec3Dot(up, p), z: vec3Dot(back, p) });
  const planes = [
    (v: Vertex) => v.z - 0.1,
    (v: Vertex) => 100 - v.z,
    (v: Vertex) => (width * v.z) / 2 + v.x * focal,
    (v: Vertex) => (width * v.z) / 2 - v.x * focal,
    (v: Vertex) => (height * v.z) / 2 + v.y * focal,
    (v: Vertex) => (height * v.z) / 2 - v.y * focal,
  ];
  const { matrix, ground } = shadowFrame(mesh, rig);
  const map = matrix && renderShadowMap(mesh, matrix, rig.shadowMapSize);
  function visibility(world: Vec3) {
    if (!matrix || !map) return 1;
    const { x, y, z } = projectLight(matrix, world);
    return sampleShadowPcf(map, (x + 1) / 2, (y + 1) / 2, (z + 1) / 2, rig.shadowBias, rig.shadowSoftness);
  }

  const shade = createSurfaceShader(material, rig);
  const pixels = width * height;
  const depth = new Float32Array(pixels).fill(Infinity);
  const normal = new Float32Array(pixels * 3);
  const objectId = new Uint32Array(pixels);
  const luminance = new Float32Array(pixels).fill(1);
  const shadedRgba = new Uint8ClampedArray(pixels * 4);
  const sx = (p: Vertex) => width / 2 + (p.x * focal) / p.z;
  const sy = (p: Vertex) => height / 2 - (p.y * focal) / p.z;
  visitFaces(mesh, (p, q, r, face, t) => {
    const front = vec3Dot(face, vec3Sub(eye, p)) > 0;
    if (mesh.normals && !front) return;
    const flat = front ? face : vec3Scale(face, -1);
    const vertices = clipPolygon(
      [p, q, r].map((world, i) => {
        const { x, y, z } = view(world);
        const normal = mesh.normals ? readPoint(mesh.normals, mesh.indices[t * 3 + i]) : flat;
        return { x, y, z: dist - z, world, normal };
      }),
      planes,
      mix,
    );
    for (let j = 2; j < vertices.length; j++) {
      const a = vertices[0],
        b = vertices[j - 1],
        c = vertices[j];
      rasterizeTriangle(width, height, sx(a), sy(a), sx(b), sy(b), sx(c), sy(c), (i, u, v, w) => {
        const ka = u / a.z,
          kb = v / b.z,
          kc = w / c.z,
          z = 1 / (ka + kb + kc);
        if (Math.fround(z) >= depth[i]) return;
        const interpolate = (x: Vec3, y: Vec3, h: Vec3) =>
          vec3Add(vec3Scale(x, ka * z), vec3Add(vec3Scale(y, kb * z), vec3Scale(h, kc * z)));
        const world = interpolate(a.world, b.world, c.world);
        const n = mesh.normals ? vec3Norm(interpolate(a.normal, b.normal, c.normal)) : flat;
        const lt = mesh.normals ? n : view(n);
        const color = shade({ normal: n, viewDir: vec3Sub(eye, world) }, visibility(world));
        const mapped = color.map(acesToneMap);
        const [red, green, blue] = mapped;
        depth[i] = z;
        normal.set([lt.x, lt.y, lt.z], 3 * i);
        objectId[i] = mesh.triangleObjectIds?.[t] || 1;
        luminance[i] = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
        for (let k = 0; k < 3; k++) shadedRgba[i * 4 + k] = Math.round(255 * linearToSrgb(mapped[k]));
        shadedRgba[i * 4 + 3] = 255;
      });
    }
  });

  if (map && ground) {
    for (let y = 0; y < height; y++) {
      const row = vec3Sub(vec3Scale(up, (height / 2 - y - 0.5) / focal), back);
      const z = -eye.y / row.y;
      if (!(z >= 0.1 && z <= 100)) continue;
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (objectId[i]) continue;
        const ray = vec3Add(row, vec3Scale(right, (x + 0.5 - width / 2) / focal));
        const alpha = rig.shadowStrength * (1 - visibility(vec3Add(eye, vec3Scale(ray, z))));
        const byte = Math.round(alpha * 255);
        if (!byte) continue;
        shadedRgba[i * 4 + 3] = byte;
        depth[i] = z;
        luminance[i] = 1 - alpha;
      }
    }
  }
  return { shadedRgba, gbuffer: { width, height, depth, normal, objectId, luminance } };
}
