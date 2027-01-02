export interface PbrVec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}
type Vec3 = PbrVec3;
export type LinearRgb = readonly [number, number, number];
export type PbrMaterialPreset = 'matte' | 'satin' | 'steel' | 'gold';
export interface PbrMaterial {
  readonly baseColor: LinearRgb;
  readonly metallic: number;
  readonly roughness: number;
}
export interface DirectionalLightPbr {
  readonly azimuthDeg: number;
  readonly elevationDeg: number;
  readonly intensity: number;
  readonly color: LinearRgb;
}
export interface Scene3dLightRig {
  readonly key: DirectionalLightPbr;
  readonly fill: DirectionalLightPbr | null;
  readonly ambient: number;
  readonly castShadows: boolean;
  readonly castGroundShadow: boolean;
  readonly shadowStrength: number;
  readonly shadowSoftness: number;
  readonly shadowBias: number;
  readonly shadowMapSize: number;
}
export interface PbrMaterialInput extends Partial<PbrMaterial> {
  readonly preset?: PbrMaterialPreset;
}
export interface Scene3dLightRigInput extends Partial<Omit<Scene3dLightRig, 'key' | 'fill'>> {
  readonly key?: Partial<DirectionalLightPbr>;
  readonly fill?: Partial<DirectionalLightPbr> | null;
}
export interface Scene3dPbrOptions {
  readonly material?: PbrMaterialInput;
  readonly lightRig?: Scene3dLightRigInput;
}
export interface PbrSurface {
  readonly normal: Vec3;
  readonly viewDir: Vec3;
}
export interface Scene3dBounds {
  readonly min: Vec3;
  readonly max: Vec3;
}
export interface ShadowGeometry {
  readonly positions: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
}
export interface ShadowMap {
  readonly size: number;
  readonly depth: Float32Array;
}
/** Visit covered pixel centres with screen-space barycentric weights. */
export function rasterizeTriangle(
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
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

function preset(baseColor: LinearRgb, metallic: number, roughness: number) {
  return Object.freeze({ baseColor: Object.freeze(baseColor), metallic, roughness });
}

export const PBR_MATERIAL_PRESETS = Object.freeze({
  matte: preset([0.65, 0.65, 0.65], 0, 0.8),
  satin: preset([0.65, 0.65, 0.65], 0, 0.35),
  steel: preset([0.56, 0.57, 0.58], 1, 0.25),
  gold: preset([1, 0.71, 0.29], 1, 0.3),
});

type Fields = Record<string, unknown>;
function plain(x: unknown): x is Fields {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
  const proto = Object.getPrototypeOf(x);
  return proto === null || proto === Object.prototype;
}
const clamp = (x: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x)) || 0;
const finite = (x: unknown, fallback: number) => (typeof x === 'number' && Number.isFinite(x) ? x : fallback);
const scalar = (x: unknown, fallback: number, lo = 0, hi = 1) => clamp(finite(x, fallback), lo, hi);
const flag = (x: unknown, fallback = true) => (typeof x === 'boolean' ? x : fallback);
const validSize = (size: number) => Number.isInteger(size) && size >= 1 && size <= 2048;
function rgb(x: unknown, fallback: LinearRgb): LinearRgb {
  const c = Array.isArray(x) && x.length === 3 ? x : fallback;
  return [scalar(c[0], fallback[0]), scalar(c[1], fallback[1]), scalar(c[2], fallback[2])];
}

export function sanitizePbrMaterial(input?: unknown): PbrMaterial {
  const { preset, baseColor, metallic, roughness } = plain(input) ? input : {};
  const base = PBR_MATERIAL_PRESETS[preset === 'steel' || preset === 'gold' || preset === 'satin' ? preset : 'matte'];
  return {
    baseColor: rgb(baseColor, base.baseColor),
    metallic: scalar(metallic, base.metallic),
    roughness: scalar(roughness, base.roughness, 0.045),
  };
}

type LightBase = Omit<DirectionalLightPbr, 'color'> & { castGroundShadow?: boolean };
function light(fields: Fields, base: LightBase): DirectionalLightPbr {
  const angle = finite(fields.azimuthDeg, base.azimuthDeg) % 360;
  return {
    azimuthDeg: (angle >= 180 ? angle - 360 : angle < -180 ? angle + 360 : angle) || 0,
    elevationDeg: scalar(fields.elevationDeg, base.elevationDeg, -90, 90),
    intensity: scalar(fields.intensity, base.intensity, 0, 8),
    color: rgb(fields.color, [1, 1, 1]),
  };
}

export function sanitizeLightRig(
  input: unknown = {},
  base: LightBase = {
    azimuthDeg: -35,
    elevationDeg: 40,
    intensity: 1,
  },
): Scene3dLightRig | null {
  if (!plain(input)) return null;
  const { key = {}, fill = null, shadowMapSize = 512 } = input;
  if (!plain(key) || (fill !== null && !plain(fill)) || typeof shadowMapSize !== 'number' || !validSize(shadowMapSize))
    return null;
  return {
    key: light(key, base),
    fill: fill && light(fill, { azimuthDeg: 55, elevationDeg: 30, intensity: 0.4 }),
    ambient: scalar(input.ambient, 0.1),
    castShadows: flag(input.castShadows),
    castGroundShadow: flag(input.castGroundShadow, base.castGroundShadow),
    shadowStrength: scalar(input.shadowStrength, 0.7),
    shadowSoftness: scalar(input.shadowSoftness, 0.5),
    shadowBias: scalar(input.shadowBias, 0.0015, 0, 0.05),
    shadowMapSize,
  };
}

export function resolvePbr(input: unknown, base?: LightBase) {
  if (!plain(input)) throw new RangeError('Invalid PBR options');
  const { material, lightRig } = input;
  const rig = sanitizeLightRig(lightRig, base);
  if (!rig || (material !== undefined && !plain(material))) throw new RangeError('Invalid PBR material or lights');
  return { material: sanitizePbrMaterial(material), rig };
}

export function directionFromLight({ azimuthDeg, elevationDeg }: DirectionalLightPbr): Vec3 {
  if (Math.abs(elevationDeg) === 90) return { x: 0, y: Math.sign(elevationDeg), z: 0 };
  const a = (azimuthDeg * Math.PI) / 180,
    e = (elevationDeg * Math.PI) / 180;
  return { x: Math.cos(e) * Math.sin(a), y: Math.sin(e), z: Math.cos(e) * Math.cos(a) };
}

const dot = (a: Vec3, b: Vec3) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a: Vec3, b: Vec3) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const sub = (a: Vec3, b: Vec3) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const scale = (a: Vec3, k: number) => ({ x: a.x * k, y: a.y * k, z: a.z * k });
function unit(v: Vec3) {
  const len = v && Math.hypot(v.x, v.y, v.z);
  return len > 1e-12 && Number.isFinite(len) ? scale(v, 1 / len) : null;
}

export function evaluatePbrSurface(
  surface: PbrSurface,
  material: PbrMaterial,
  rig: Scene3dLightRig,
  keyVisibility = 1,
): LinearRgb {
  return createSurfaceShader(material, rig)(surface, keyVisibility);
}

// Keep light directions and material constants outside the pixel loop.
export function createSurfaceShader(material: PbrMaterial, rig: Scene3dLightRig) {
  const { baseColor: base, metallic, roughness } = material;
  const keyDir = directionFromLight(rig.key);
  const fillDir = rig.fill && directionFromLight(rig.fill);
  const k = (roughness + 1) ** 2 / 8,
    a2 = roughness ** 4;
  const g = (x: number) => x / (x * (1 - k) + k);
  return (surface: PbrSurface, keyVisibility: number): LinearRgb => {
    const n = unit(surface.normal),
      v = unit(surface.viewDir);
    const out: [number, number, number] = [base[0] * rig.ambient, base[1] * rig.ambient, base[2] * rig.ambient];
    if (!n || !v) return out;
    const nv = clamp(dot(n, v));
    if (!nv) return out;
    const add = (source: DirectionalLightPbr, l: Vec3, factor: number) => {
      const nl = clamp(dot(n, l));
      if (!nl || !source.intensity || !factor) return;
      const h = unit({ x: l.x + v.x, y: l.y + v.y, z: l.z + v.z });
      if (!h) return;
      const d = a2 / (Math.PI * (clamp(dot(n, h)) ** 2 * (a2 - 1) + 1) ** 2);
      const spec = (d * g(nl) * g(nv)) / Math.max(4 * nl * nv, 1e-6);
      const fresnel = (1 - clamp(dot(v, h))) ** 5;
      for (let i = 0; i < 3; i++) {
        const f0 = 0.04 * (1 - metallic) + base[i] * metallic;
        const f = f0 + (1 - f0) * fresnel;
        out[i] +=
          (((1 - f) * (1 - metallic) * base[i]) / Math.PI + spec * f) *
          source.color[i] *
          source.intensity *
          nl *
          factor;
      }
    };
    add(rig.key, keyDir, rig.castShadows ? 1 - rig.shadowStrength * (1 - scalar(keyVisibility, 1)) : 1);
    if (rig.fill && fillDir) add(rig.fill, fillDir, 1);
    return out;
  };
}

export function acesToneMap(linear: number) {
  const x = clamp(linear, 0, 1e6);
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14));
}
export function linearToSrgb(linear: number) {
  const x = clamp(linear);
  return x <= 0.0031308 ? 12.92 * x : x === 1 ? 1 : 1.055 * x ** (1 / 2.4) - 0.055;
}

export function validatePbrCamera(
  width: number,
  height: number,
  yaw: number,
  pitch: number,
  dist: number,
  fov: number,
) {
  if (
    ![width, height].every(x => Number.isInteger(x) && x >= 1 && x <= 8192) ||
    width * height > 16777216 ||
    ![yaw, pitch, dist, fov].every(Number.isFinite) ||
    dist <= 0 ||
    dist > 1e12 ||
    fov <= 1 ||
    fov >= 170
  )
    throw new RangeError('Invalid PBR camera or dimensions');
  return {
    yaw: ((yaw % 360) * Math.PI) / 180,
    pitch: ((pitch % 360) * Math.PI) / 180,
    dist,
    focal: height / 2 / Math.tan((fov * Math.PI) / 360),
  };
}

function numeric(a: unknown) {
  return (
    Array.isArray(a) ||
    (ArrayBuffer.isView(a) && !(a instanceof DataView || a instanceof BigInt64Array || a instanceof BigUint64Array))
  );
}
export function validGeometry(mesh: ShadowGeometry) {
  if (!mesh) return false;
  const { positions: p, indices: f } = mesh;
  if (!numeric(p) || !numeric(f) || p.length % 3 || f.length % 3 || p.length > 3000000 || f.length > 1500000)
    return false;
  for (let i = 0; i < p.length; i++) if (!Number.isFinite(p[i]) || Math.abs(p[i]) > 1e12) return false;
  for (let i = 0; i < f.length; i++) if (!Number.isInteger(f[i]) || f[i] < 0 || f[i] >= p.length / 3) return false;
  return true;
}

export function readPoint(a: ArrayLike<number>, i: number): Vec3 {
  return { x: a[3 * i], y: a[3 * i + 1], z: a[3 * i + 2] };
}
export function visitFaces(
  { positions, indices }: ShadowGeometry,
  visit: (a: Vec3, b: Vec3, c: Vec3, normal: Vec3, t: number) => void,
) {
  for (let i = 0; i < indices.length; i += 3) {
    const a = readPoint(positions, indices[i]),
      b = readPoint(positions, indices[i + 1]),
      c = readPoint(positions, indices[i + 2]);
    const u = sub(b, a),
      v = sub(c, a),
      w = sub(c, b),
      n = cross(u, v);
    const len = Math.hypot(n.x, n.y, n.z);
    if (len > 1e-12 * Math.max(dot(u, u), dot(v, v), dot(w, w))) visit(a, b, c, scale(n, 1 / len), i / 3);
  }
}

const axes = ['x', 'y', 'z'] as const;
export function buildLightSpaceMatrix(bounds: Scene3dBounds, directionToLight: Vec3): Float64Array | null {
  return lightMatrix(bounds, directionToLight, -Infinity);
}

function lightMatrix(bounds: Scene3dBounds, direction: Vec3, groundMax: number) {
  const l = unit(direction);
  if (
    !l ||
    !bounds?.min ||
    !bounds.max ||
    axes.some(k => !Number.isFinite(bounds.min[k]) || !Number.isFinite(bounds.max[k]) || bounds.min[k] > bounds.max[k])
  )
    return null;
  const r = unit(cross(Math.abs(l.y) >= 0.99 ? { x: 0, y: 0, z: 1 } : { x: 0, y: 1, z: 0 }, l))!;
  const matrix = new Float64Array(16);
  matrix[15] = 1;
  // Extremes of each linear projection occur at opposite AABB corners.
  [r, cross(l, r), scale(l, -1)].forEach((axis, row) => {
    let lo = 0,
      hi = 0;
    for (const k of axes) {
      const a = axis[k] * bounds.min[k],
        b = axis[k] * bounds.max[k];
      lo += Math.min(a, b);
      hi += Math.max(a, b);
    }
    if (row === 2) hi = Math.max(hi, groundMax);
    const span = hi - lo,
      factor = 1 / (span / 2 + Math.max(1e-4, span * 0.01));
    axes.forEach((k, i) => (matrix[row + i * 4] = axis[k] * factor));
    matrix[row + 12] = -(lo + hi) * 0.5 * factor;
  });
  return matrix.every(Number.isFinite) ? matrix : null;
}

export function shadowFrame(mesh: ShadowGeometry, rig: Scene3dLightRig) {
  const l = directionFromLight(rig.key);
  const shadows = rig.castShadows && rig.key.intensity > 0 && rig.shadowStrength > 0;
  const ground = shadows && rig.castGroundShadow && l.y > 1e-4;
  const min = { x: Infinity, y: Infinity, z: Infinity },
    max = scale(min, -1);
  let count = 0,
    groundMax = -Infinity;
  visitFaces(mesh, (a, b, c) => {
    count += 3;
    for (const p of [a, b, c]) {
      for (const k of axes) {
        min[k] = Math.min(min[k], p[k]);
        max[k] = Math.max(max[k], p[k]);
      }
      if (ground && p.y >= 0) groundMax = Math.max(groundMax, p.y / l.y - dot(l, p));
    }
  });
  const center = count
    ? { x: (min.x + max.x) / 2, y: (min.y + max.y) / 2, z: (min.z + max.z) / 2 }
    : { x: 0, y: 0, z: 0 };
  const matrix = count && shadows ? lightMatrix({ min, max }, l, groundMax) : null;
  return { center, count, ground, matrix };
}

// Sutherland-Hodgman clipping with interpolated attributes, before division by w.
export function clipPolygon<T>(vertices: T[], planes: ((v: T) => number)[], mix: (a: T, b: T, t: number) => T) {
  for (const distance of planes) {
    if (!vertices.length) break;
    let a = vertices[vertices.length - 1],
      da = distance(a);
    const next: T[] = [];
    for (const b of vertices) {
      const db = distance(b);
      if (da < 0 !== db < 0) next.push(mix(a, b, da / (da - db)));
      if (db >= 0) next.push(b);
      a = b;
      da = db;
    }
    vertices = next;
  }
  return vertices;
}
export function projectLight(m: ArrayLike<number>, p: Vec3) {
  const row = (i: number) => m[i] * p.x + m[i + 4] * p.y + m[i + 8] * p.z + m[i + 12];
  return { x: row(0), y: row(1), z: row(2) };
}
const clipCube = axes.flatMap(k => [(v: Vec3) => 1 + v[k], (v: Vec3) => 1 - v[k]]);
export function renderShadowMap(
  geometry: ShadowGeometry,
  lightSpace: ArrayLike<number>,
  size: number,
): ShadowMap | null {
  if (
    !validSize(size) ||
    lightSpace?.length !== 16 ||
    lightSpace[3] !== 0 ||
    lightSpace[7] !== 0 ||
    lightSpace[11] !== 0 ||
    lightSpace[15] !== 1 ||
    !validGeometry(geometry)
  )
    return null;
  for (let i = 0; i < 16; i++) if (!Number.isFinite(lightSpace[i])) return null;
  const depth = new Float32Array(size * size).fill(1);
  const px = (x: number) => ((1 + x) * size) / 2;
  visitFaces(geometry, (p, q, r) => {
    const vertices = clipPolygon(
      [p, q, r].map(v => projectLight(lightSpace, v)),
      clipCube,
      (a, b, t) => sub(a, scale(sub(a, b), t)),
    );
    for (let i = 2; i < vertices.length; i++) {
      const a = vertices[0],
        b = vertices[i - 1],
        c = vertices[i];
      rasterizeTriangle(size, size, px(a.x), px(a.y), px(b.x), px(b.y), px(c.x), px(c.y), (idx, u, v, w) => {
        const z = clamp((1 + a.z * u + b.z * v + c.z * w) / 2);
        if (z < depth[idx]) depth[idx] = z;
      });
    }
  });
  return { size, depth };
}

export function sampleShadowPcf(
  map: ShadowMap,
  u: number,
  v: number,
  receiverDepth: number,
  bias: number,
  softness: number,
) {
  if (
    !map ||
    !validSize(map.size) ||
    !(map.depth instanceof Float32Array) ||
    map.depth.length !== map.size ** 2 ||
    ![u, v, receiverDepth].every(x => x >= 0 && x <= 1 && Number.isFinite(x))
  )
    return 1;
  const { size, depth } = map;
  const x = Math.min(size - 1, Math.floor(u * size)),
    y = Math.min(size - 1, Math.floor(v * size));
  const z = receiverDepth - scalar(bias, 0.0015, 0, 0.05);
  const tap = (a: number, b: number) => {
    if (a < 0 || b < 0 || a >= size || b >= size) return 1;
    const d = depth[b * size + a];
    return d >= 0 && d <= 1 && z > d ? 0 : 1;
  };
  const center = tap(x, y),
    s = scalar(softness, 0.5),
    stride = Math.ceil(3 * s);
  if (!s) return center;
  let sum = 0;
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) sum += tap(x + i * stride, y + j * stride);
  return (1 - s) * center + (s * sum) / 9;
}
