import { expect, it } from 'vitest';

type Vec3 = { x: number; y: number; z: number };
type Bounds = { min: Vec3; max: Vec3 };
type ShadowMap = { size: number; depth: Float32Array };
type Shadows = {
  buildLightSpaceMatrix(bounds: Bounds, direction: Vec3): Float64Array | null;
  renderShadowMap(geometry: { positions: ArrayLike<number>; indices: ArrayLike<number> }, matrix: ArrayLike<number>, size: number): ShadowMap | null;
  sampleShadowPcf(map: ShadowMap, u: number, v: number, depth: number, bias: number, softness: number): number;
};

const modules = import.meta.glob<Shadows>('../../src/domain/scene3d/pbr-lighting.ts');
async function shadows() {
  const load = modules['../../src/domain/scene3d/pbr-lighting.ts'];
  expect(load, 'public domain PBR shadow module').toBeTypeOf('function');
  return load();
}

function near(actual: number, expected: number) {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-6);
}

function project(matrix: Float64Array, x: number, y: number, z: number) {
  const clip = (row: number) => matrix[row] * x + matrix[row + 4] * y + matrix[row + 8] * z + matrix[row + 12];
  return [0, 1, 2].map(row => 0.5 + 0.5 * clip(row) / clip(3));
}

it('M51-04 光空間行列と深度の最小値が光の向きに対応する', async () => {
  const { buildLightSpaceMatrix, renderShadowMap } = await shadows();
  const bounds = { min: { x: -1, y: -1, z: -1 }, max: { x: 1, y: 1, z: 1 } };
  const up = { x: 0, y: 1, z: 0 };
  const matrix = buildLightSpaceMatrix(bounds, up)!;
  expect(matrix).toBeInstanceOf(Float64Array);
  expect(matrix).toHaveLength(16);
  const nearDepth = 0.254901960784;
  project(matrix, 0, 0, 0).forEach(value => near(value, 0.5));
  near(project(matrix, 0, 0.5, 0)[2], nearDepth);

  const positions = [-0.7, 0.5, -0.7, 0.7, 0.5, -0.7, 0, 0.5, 0.7,
    -0.7, -0.5, -0.7, 0.7, -0.5, -0.7, 0, -0.5, 0.7];
  const first = renderShadowMap({ positions, indices: [0, 1, 2, 3, 4, 5] }, matrix, 33)!;
  const second = renderShadowMap({ positions, indices: [3, 4, 5, 0, 1, 2] }, matrix, 33)!;
  expect(first.size).toBe(33);
  expect(first.depth).toBeInstanceOf(Float32Array);
  expect(first.depth).toHaveLength(33 * 33);
  near(first.depth[16 * 33 + 16], nearDepth);
  near(first.depth[0], 1);
  expect(first.depth).toEqual(second.depth);

  const horizontal = buildLightSpaceMatrix(bounds, { x: 0, y: 0, z: 1 })!;
  expect(horizontal).toHaveLength(16);
  expect(horizontal.every(Number.isFinite)).toBe(true);
  near(project(horizontal, 0, 0, 0)[2], 0.5);
  const down = buildLightSpaceMatrix(bounds, { x: 0, y: -1, z: 0 })!;
  near(project(down, 0, -0.5, 0)[2], nearDepth);
  expect(buildLightSpaceMatrix(bounds, { x: NaN, y: 1, z: 0 })).toBeNull();
  expect(buildLightSpaceMatrix(bounds, { x: 0, y: 0, z: 0 })).toBeNull();
  expect(buildLightSpaceMatrix({ ...bounds, min: { ...bounds.min, x: 2 } }, up)).toBeNull();
  expect(buildLightSpaceMatrix({ ...bounds, max: { ...bounds.max, z: NaN } }, up)).toBeNull();
});

it('M51-05 PCF の硬さと境界とバイアスを固定する', async () => {
  const { sampleShadowPcf } = await shadows();
  const size = 7;
  const map = { size, depth: Float32Array.from({ length: size ** 2 }, (_, i) => i % size < 3 ? 0.4 : 0.8) };
  for (const [softness, visibility] of [[0, 1], [1, 2 / 3], [0.5, 5 / 6]]) {
    near(sampleShadowPcf(map, 0.5, 0.5, 0.6, 0, softness), visibility);
  }
  near(sampleShadowPcf(map, 1 / 14, 0.5, 0.41, 0, 0), 0);
  near(sampleShadowPcf(map, 1 / 14, 0.5, 0.41, 0.02, 0), 1);
  near(sampleShadowPcf(map, 1 / 14, 0.5, map.depth[3 * size], 0, 0), 1);
  near(sampleShadowPcf(map, 0, 0.5, 0.6, 0, 1), 2 / 3);
  for (const [u, v, depth] of [[-0.1, 0.5, 0.6], [0.5, 1.1, 0.6], [0.5, 0.5, 1.1],
    [0.5, 0.5, -0.1], [NaN, 0.5, 0.6], [0.5, Infinity, 0.6], [0.5, 0.5, NaN]]) {
    near(sampleShadowPcf(map, u, v, depth, 0, 1), 1);
  }
  near(sampleShadowPcf({ size, depth: new Float32Array(1) }, 0.5, 0.5, 0.6, 0, 1), 1);
  for (const invalid of [NaN, Infinity, -0.1, 1.1]) {
    const depth = map.depth.slice();
    depth[24] = invalid;
    near(sampleShadowPcf({ size, depth }, 0.5, 0.5, 0.6, 0, 0), 1);
  }
});
