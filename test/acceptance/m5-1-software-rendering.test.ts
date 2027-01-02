import { expect, it } from 'vitest';
import { convertLtRegion, type LtGBuffer } from '../../src/domain/scene3d/lt-conversion';
import { renderPrimitivesScene, renderPrimitivesToGBuffer, type PrimitiveInstance } from '../../src/domain/scene3d/primitives';
import { renderMeshToGBuffer } from '../../src/domain/scene3d/software-mesh-rasterizer';

const renderMesh = renderMeshToGBuffer as (
  ...args: [...Parameters<typeof renderMeshToGBuffer>, pbr?: unknown]
) => ReturnType<typeof renderMeshToGBuffer>;
const renderPrimitives = renderPrimitivesScene as (
  ...args: [...Parameters<typeof renderPrimitivesScene>, pbr?: unknown]
) => ReturnType<typeof renderPrimitivesScene>;
const renderGBuffer = renderPrimitivesToGBuffer as (
  ...args: [...Parameters<typeof renderPrimitivesToGBuffer>, pbr?: unknown]
) => ReturnType<typeof renderPrimitivesToGBuffer>;

const mesh = {
  name: 'M51-T', positions: new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0]),
  indices: new Uint32Array([0, 1, 2]), triangleObjectIds: new Uint32Array([17]),
};
const meshCamera = { yawDeg: 0, pitchDeg: 0, distanceM: 3.2, fovYDeg: 45 };
const material = { baseColor: [0.5, 0.5, 0.5] as const, metallic: 0, roughness: 0.5 };
const key = { azimuthDeg: 0, elevationDeg: 0, intensity: 1, color: [1, 1, 1] as const };
const lightRig = {
  key, fill: null, ambient: 0, castShadows: true, castGroundShadow: true,
  shadowStrength: 1, shadowBias: 0.0015, shadowSoftness: 0, shadowMapSize: 512,
};
const size = 192;
const camera = { distM: 5.4, yawDeg: 0, pitchDeg: 25, fovDeg: 42 };
const light = { azimuthDeg: 0, elevationDeg: 90, intensity: 4, castGroundShadow: true };
const groundRig = { ...lightRig, key: { ...key, ...light }, ambient: 0.10 };
const cube: PrimitiveInstance = {
  kind: 'cube', id: 'cube', objectId: 12, position: { x: 0, y: 1.4, z: 0 },
  scale: { x: 0.6, y: 0.6, z: 0.6 }, yawDeg: 0,
};
const room: PrimitiveInstance = {
  kind: 'room-box', id: 'room', objectId: 99, position: { x: 0, y: 1, z: 0 },
  scale: { x: 3, y: 2, z: 3 }, yawDeg: 0,
};
const pitch = 25 * Math.PI / 180;
const focal = (size / 2) / Math.tan(21 * Math.PI / 180);

// Round the perspective projection to the nearest pixel centre (n + 0.5).
function floorPixel(x: number, z: number) {
  const eyeDepth = 5.4 - z * Math.cos(pitch);
  const px = Math.round(size / 2 + focal * x / eyeDepth - 0.5);
  const py = Math.round(size / 2 + focal * z * Math.sin(pitch) / eyeDepth - 0.5);
  return py * size + px;
}

function near(actual: number, expected: number, tolerance = 1e-6) {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);
}

function pixel(rgba: Uint8ClampedArray, i: number) {
  return [...rgba.subarray(i * 4, i * 4 + 4)];
}

function geometryEqual(a: LtGBuffer, b: LtGBuffer) {
  expect(a.depth).toEqual(b.depth);
  expect(a.normal).toEqual(b.normal);
  expect(a.objectId).toEqual(b.objectId);
}

function background(rgba: Uint8ClampedArray, gbuffer: LtGBuffer, i: number) {
  expect(pixel(rgba, i)).toEqual([0, 0, 0, 0]);
  expect(gbuffer.objectId[i]).toBe(0);
  expect(gbuffer.depth[i]).toBe(Infinity);
  near(gbuffer.luminance![i], 1);
  gbuffer.normal.subarray(i * 3, i * 3 + 3).forEach(value => near(value, 0));
}

function renderGround(primitives: readonly PrimitiveInstance[], rig: unknown = groundRig, legacyLight = light) {
  return renderGBuffer(size, size, primitives, camera, legacyLight, { material, lightRig: rig });
}

it('M51-06 ソフトウェアメッシュの PBR 色と LT 輝度を出力する', () => {
  const center = 32 * 65 + 32;
  const first = renderMesh(mesh, 65, 65, meshCamera, { material, lightRig });
  const rough = renderMesh(mesh, 65, 65, meshCamera, { material: { ...material, roughness: 1 }, lightRig });
  const filled = renderMesh(mesh, 65, 65, meshCamera, { material, lightRig: { ...lightRig, fill: { ...key, intensity: 0.75 } } });
  for (const [frame, gray, luminance] of [[first, 150, 0.305448], [rough, 131, 0.225805]] as const) {
    const [r, g, b, alpha] = pixel(frame.shadedRgba, center);
    for (const channel of [r, g, b]) near(channel, gray, 1);
    expect(alpha).toBe(255);
    expect(frame.gbuffer.objectId[center]).toBe(17);
    near(frame.gbuffer.depth[center], 3.2);
    const [nx, ny, nz] = frame.gbuffer.normal.subarray(center * 3, center * 3 + 3);
    near(nx, 0);
    near(ny, 0);
    near(nz, 1);
    near(frame.gbuffer.luminance![center], luminance, 1e-5);
  }
  expect(filled.gbuffer.luminance![center] - first.gbuffer.luminance![center]).toBeGreaterThanOrEqual(0.10);
  for (const frame of [first, rough, filled]) {
    geometryEqual(frame.gbuffer, first.gbuffer);
    for (const i of [0, 64, 64 * 65, 65 * 65 - 1]) background(frame.shadedRgba, frame.gbuffer, i);
  }
  const oppositeLight = renderMesh(mesh, 65, 65, { ...meshCamera, lightDir: { x: 0, y: 0, z: -1 } }, { material, lightRig });
  expect(oppositeLight).toEqual(first);
  for (const ids of [new Uint32Array(), new Uint32Array([0]), new Float64Array([NaN])]) {
    const fallbackId = renderMesh({ ...mesh, triangleObjectIds: ids as Uint32Array }, 65, 65, meshCamera, { material, lightRig });
    expect(fallbackId.gbuffer.objectId[center]).toBe(1);
  }
});

it('M51-07 プリミティブの接地影を実体と背景から区別する', () => {
  const origin = floorPixel(0, 0);
  const away = floorPixel(0.9, 0);
  const ground = renderGround([cube]);
  expect(ground.gbuffer.objectId[origin]).toBe(0);
  expect(pixel(ground.rgba, origin)).toEqual([0, 0, 0, 255]);
  ground.gbuffer.normal.subarray(origin * 3, origin * 3 + 3).forEach(value => near(value, 0));
  near(ground.gbuffer.luminance![origin], 0);
  const depth = ground.gbuffer.depth[origin];
  expect(depth).toBeGreaterThan(0);
  const eyeY = (size / 2 - (Math.floor(origin / size) + 0.5)) * depth / focal;
  near(eyeY * Math.cos(pitch) + (5.4 - depth) * Math.sin(pitch), 0, 1e-5);
  background(ground.rgba, ground.gbuffer, away);

  const off = renderGround([cube], { ...groundRig, castGroundShadow: false });
  for (const frame of [off, renderGround([cube], { ...groundRig, shadowStrength: 0 }),
    renderGround([cube], { ...groundRig, key }),
    renderGround([cube], { ...groundRig, key: { ...key, elevationDeg: -45 } })]) {
    expect(frame.gbuffer.objectId.some((id, i) => id === 0 && frame.rgba[i * 4 + 3] > 0)).toBe(false);
  }
  const solids = ground.gbuffer.objectId.reduce<number[]>((indices, id, i) => {
    if (id) indices.push(i);
    return indices;
  }, []);
  expect(solids.length).toBeGreaterThan(0);
  expect(solids.map(i => pixel(ground.rgba, i))).toEqual(solids.map(i => pixel(off.rgba, i)));

  // A 45° light from +X projects the cube's centre from x=0 to x=-1.4 on the floor.
  const oldKey = { ...light, azimuthDeg: 90, elevationDeg: 45 };
  const inheritedRig = { ambient: 0.10, shadowStrength: 1, shadowSoftness: 0, shadowBias: 0.0015, shadowMapSize: 512 };
  const inherited = renderGround([cube], inheritedRig, oldKey);
  const explicit = renderGround([cube], { ...inheritedRig, key: oldKey, castGroundShadow: true });
  expect(inherited.rgba).toEqual(explicit.rgba);
  expect(pixel(inherited.rgba, floorPixel(-1.4, 0))).toEqual([0, 0, 0, 255]);
  expect(pixel(inherited.rgba, origin)[3]).toBe(0);
  const inheritedOff = renderGround([cube], inheritedRig, { ...oldKey, castGroundShadow: false });
  expect(inheritedOff.gbuffer.objectId.some((id, i) => id === 0 && inheritedOff.rgba[i * 4 + 3] > 0)).toBe(false);
  const fallback = renderGround([cube], { ...inheritedRig, key: { azimuthDeg: NaN, elevationDeg: 'x', intensity: Infinity }, castGroundShadow: 1 }, oldKey);
  expect(fallback.rgba).toEqual(inherited.rgba);
  expect(() => renderGround([cube], inheritedRig, { ...oldKey, intensity: NaN })).toThrow(RangeError);

  const scene = [cube, room];
  const enclosed = renderGround(scene);
  const unshadowed = renderGround(scene, { ...groundRig, castShadows: false });
  expect(enclosed.gbuffer.objectId[origin]).toBe(99);
  expect(pixel(enclosed.rgba, origin)[3]).toBe(255);
  near(enclosed.gbuffer.luminance![origin], 0.044283, 1e-5);
  expect(unshadowed.gbuffer.luminance![origin] - enclosed.gbuffer.luminance![origin]).toBeGreaterThanOrEqual(0.60);
  const raster = renderPrimitives(size, size, scene, camera, light, { material, lightRig: groundRig });
  expect(raster.rgba).toEqual(enclosed.rgba);
  expect(raster.depth).toEqual(enclosed.gbuffer.depth);
  expect(raster.objectIds).toBeInstanceOf(Uint16Array);
  expect(enclosed.gbuffer.objectId).toBeInstanceOf(Uint32Array);
  expect(raster.objectIds).toEqual(Uint16Array.from(enclosed.gbuffer.objectId));
});

it('M51-08 LT は影をトーンに反映し影の境界を線にしない', () => {
  const shadow = renderGround([cube, room]).gbuffer;
  const lit = renderGround([cube, room], { ...groundRig, castShadows: false }).gbuffer;
  const a = convertLtRegion(shadow);
  const b = convertLtRegion(lit);
  const origin = floorPixel(0, 0);
  const away = floorPixel(0.9, 0);
  expect([a.toneBands[origin], b.toneBands[origin]]).toEqual([0, 2]);
  expect([a.toneBands[away], b.toneBands[away]]).toEqual([2, 2]);
  expect(a.lineMask).toEqual(b.lineMask);
  geometryEqual(shadow, lit);
  for (const i of [origin, away]) {
    expect(a.lineMask[i]).toBe(0);
    expect(shadow.objectId[i]).toBe(99);
    near(Math.hypot(...shadow.normal.subarray(i * 3, i * 3 + 3)), 1);
  }

  const half = size / 2;
  for (const [gbuffer, full] of [[shadow, a], [lit, b]] as const) {
    const left = convertLtRegion(gbuffer, 0, 0, half, size);
    const right = convertLtRegion(gbuffer, half, 0, half, size);
    for (const field of ['lineMask', 'toneBands'] as const) {
      const joined = full[field].slice();
      for (let row = 0; row < size; row++) {
        joined.set(left[field].subarray(row * half, (row + 1) * half), row * size);
        joined.set(right[field].subarray(row * half, (row + 1) * half), row * size + half);
      }
      expect(joined).toEqual(full[field]);
    }
  }
});
