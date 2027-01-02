import { expect, it } from 'vitest';

type Rgb = readonly [number, number, number];
type Vec3 = { x: number; y: number; z: number };
type Material = { baseColor: Rgb; metallic: number; roughness: number };
type Light = { azimuthDeg: number; elevationDeg: number; intensity: number; color: Rgb };
type Rig = {
  key: Light; fill: Light | null; ambient: number; castShadows: boolean;
  castGroundShadow: boolean; shadowStrength: number; shadowSoftness: number;
  shadowBias: number; shadowMapSize: number;
};

const presets = {
  matte: { baseColor: [0.65, 0.65, 0.65], metallic: 0, roughness: 0.80 },
  satin: { baseColor: [0.65, 0.65, 0.65], metallic: 0, roughness: 0.35 },
  steel: { baseColor: [0.56, 0.57, 0.58], metallic: 1, roughness: 0.25 },
  gold: { baseColor: [1, 0.71, 0.29], metallic: 1, roughness: 0.30 },
} as const;
type Lighting = {
  PBR_MATERIAL_PRESETS: Record<keyof typeof presets, Material>;
  sanitizePbrMaterial(input?: unknown): Material;
  sanitizeLightRig(input?: unknown): Rig | null;
  directionFromLight(light: Light): Vec3;
  evaluatePbrSurface(surface: { normal: Vec3; viewDir: Vec3 }, material: Material, rig: Rig, visibility?: number): Rgb;
  acesToneMap(linear: number): number;
  linearToSrgb(linear: number): number;
};

// Keep missing production modules as individual acceptance failures during the Red phase.
const modules = import.meta.glob<Lighting>('../../src/domain/scene3d/pbr-lighting.ts');
async function lighting() {
  const load = modules['../../src/domain/scene3d/pbr-lighting.ts'];
  expect(load, 'public domain PBR module').toBeTypeOf('function');
  return load();
}

function near(actual: number, expected: number, tolerance = 1e-12) {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);
}

function rgb(actual: Rgb, expected: Rgb, tolerance = 1e-12) {
  expect(actual).toHaveLength(3);
  expected.forEach((value, channel) => near(actual[channel], value, tolerance));
}

function material(actual: Material, expected: Material) {
  rgb(actual.baseColor, expected.baseColor);
  near(actual.metallic, expected.metallic);
  near(actual.roughness, expected.roughness);
}

const white: Rgb = [1, 1, 1];
const forward = { x: 0, y: 0, z: 1 };
const key: Light = { azimuthDeg: 0, elevationDeg: 0, intensity: 1, color: white };
const rig: Rig = {
  key, fill: null, ambient: 0, castShadows: true, castGroundShadow: true,
  shadowStrength: 1, shadowSoftness: 0, shadowBias: 0.0015, shadowMapSize: 512,
};

it('M51-01 材質プリセットと非有限値を正規化する', async () => {
  const { PBR_MATERIAL_PRESETS, sanitizePbrMaterial } = await lighting();
  expect(Object.keys(PBR_MATERIAL_PRESETS).sort()).toEqual(Object.keys(presets).sort());
  expect(Object.isFrozen(PBR_MATERIAL_PRESETS)).toBe(true);
  for (const id of Object.keys(presets) as Array<keyof typeof presets>) {
    const preset = PBR_MATERIAL_PRESETS[id];
    const first = sanitizePbrMaterial({ preset: id });
    const second = sanitizePbrMaterial({ preset: id });
    material(preset, presets[id]);
    material(first, presets[id]);
    expect(Object.isFrozen(preset)).toBe(true);
    expect(Object.isFrozen(preset.baseColor)).toBe(true);
    expect(first).not.toBe(preset);
    expect(first.baseColor).not.toBe(preset.baseColor);
    expect(second).not.toBe(first);
    expect(second.baseColor).not.toBe(first.baseColor);
  }

  const input = Object.freeze({ preset: 'gold', baseColor: Object.freeze([NaN, -1, 2]), metallic: -0.7, roughness: Infinity });
  const before = { ...input, baseColor: [...input.baseColor] };
  const sanitized = sanitizePbrMaterial(input);
  material(sanitized, { baseColor: [1, 0, 1], metallic: 0, roughness: 0.30 });
  expect(sanitized.baseColor).not.toBe(input.baseColor);
  expect(input).toEqual(before);
  material(sanitizePbrMaterial({ preset: 'unknown', metallic: 2, roughness: 0 }),
    { ...presets.matte, metallic: 1, roughness: 0.045 });
  material(sanitizePbrMaterial({ preset: 'steel', metallic: NaN, roughness: 2 }),
    { ...presets.steel, roughness: 1 });
  material(sanitizePbrMaterial({ preset: 'gold', metallic: '0', baseColor: new Float32Array([0, 0, 0]) }), presets.gold);
  for (const input of [undefined, null, 'x', [], new Date(0)]) {
    material(sanitizePbrMaterial(input), presets.matte);
  }
  const zero = sanitizePbrMaterial({ baseColor: [-0, -0, -0], metallic: -0 });
  expect([zero.metallic, ...zero.baseColor].some(value => Object.is(value, -0))).toBe(false);
});

it('M51-02 光リグの境界値と影マップ解像度を検証する', async () => {
  const { sanitizeLightRig, directionFromLight } = await lighting();
  const normalized = sanitizeLightRig(Object.freeze({
    key: Object.freeze({ azimuthDeg: 540, elevationDeg: 99, intensity: -1 }),
    fill: Object.freeze({ intensity: Infinity }), ambient: NaN, shadowBias: -1,
    shadowSoftness: 2, shadowStrength: -1, shadowMapSize: 2048,
  }));
  expect(normalized).not.toBeNull();
  near(normalized!.key.azimuthDeg, -180);
  near(normalized!.key.elevationDeg, 90);
  near(normalized!.key.intensity, 0);
  near(normalized!.fill!.intensity, 0.40);
  near(normalized!.ambient, 0.10);
  near(normalized!.shadowBias, 0);
  near(normalized!.shadowSoftness, 1);
  near(normalized!.shadowStrength, 0);
  expect(normalized!.shadowMapSize).toBe(2048);

  const limits = sanitizeLightRig({ shadowBias: 0.9, shadowSoftness: -1, shadowMapSize: 1 })!;
  near(limits.shadowBias, 0.05);
  near(limits.shadowSoftness, 0);
  expect(limits.shadowMapSize).toBe(1);
  const defaults = sanitizeLightRig({ shadowBias: NaN, shadowSoftness: Infinity, castShadows: 'false', castGroundShadow: 0 })!;
  near(defaults.shadowBias, 0.0015);
  near(defaults.shadowSoftness, 0.50);
  near(defaults.shadowStrength, 0.70);
  near(defaults.key.azimuthDeg, -35);
  near(defaults.key.elevationDeg, 40);
  near(defaults.key.intensity, 1);
  rgb(defaults.key.color, white);
  expect(defaults.shadowMapSize).toBe(512);
  expect(defaults.castShadows).toBe(true);
  expect(defaults.castGroundShadow).toBe(true);

  for (const size of [0, -1, 1.5, 2049, NaN, Infinity, -Infinity, '512']) {
    expect(sanitizeLightRig({ shadowMapSize: size, castShadows: false }), String(size)).toBeNull();
  }
  for (const input of [null, { key: [] }, { key: null }, { fill: [] }, new Uint8Array(3)]) {
    expect(sanitizeLightRig(input)).toBeNull();
  }
  for (const input of [undefined, { fill: null }, { fill: undefined }]) {
    expect(sanitizeLightRig(input)?.fill).toBeNull();
  }
  const fill = sanitizeLightRig({ fill: {} })!.fill!;
  near(fill.azimuthDeg, 55);
  near(fill.elevationDeg, 30);
  near(fill.intensity, 0.40);
  rgb(fill.color, white);
  const zero = sanitizeLightRig({ ambient: -0, key: { azimuthDeg: -0, elevationDeg: -0, intensity: '7', color: [NaN, 2, -0] } })!;
  near(zero.key.intensity, 1);
  rgb(zero.key.color, [1, 1, 0]);
  expect([zero.ambient, zero.key.azimuthDeg, zero.key.elevationDeg, ...zero.key.color].some(value => Object.is(value, -0))).toBe(false);
  near(sanitizeLightRig({ key: { azimuthDeg: 180 } })!.key.azimuthDeg, -180);

  for (const [light, expected] of [[normalized!.key, [0, 1, 0]], [key, [0, 0, 1]]] as const) {
    const { x, y, z } = directionFromLight(light);
    rgb([x, y, z], expected);
    near(Math.hypot(x, y, z), 1);
  }
});

it('M51-03 GGX と補助光と色変換が基準値に一致する', async () => {
  const { evaluatePbrSurface, acesToneMap, linearToSrgb } = await lighting();
  const surface = { normal: forward, viewDir: forward };
  const m: Material = { baseColor: [0.5, 0.5, 0.5], metallic: 0, roughness: 0.5 };
  const fill = { ...key, intensity: 0.75 };
  for (const [mat, lights, visibility, expected] of [
    [m, rig, undefined, 0.203718327158],
    [{ ...m, roughness: 1 }, rig, undefined, 0.155971844230],
    [{ ...m, metallic: 1 }, rig, undefined, 0.636619772368],
    [m, { ...rig, fill }, 0, 0.152788745368],
    [m, { ...rig, ambient: 0.1, fill }, -1, 0.202788745368],
    [m, { ...rig, castShadows: false }, 0, 0.203718327158],
    [m, rig, NaN, 0.203718327158],
  ] as const) {
    rgb(evaluatePbrSurface(surface, mat, lights, visibility), [expected, expected, expected], 1e-6);
  }
  rgb(evaluatePbrSurface(surface, m, { ...rig, key: { ...key, azimuthDeg: -180 } }), [0, 0, 0], 1e-6);
  rgb(evaluatePbrSurface({ ...surface, normal: { x: 0, y: 0, z: 0 } }, m, rig), [0, 0, 0], 1e-6);
  rgb(evaluatePbrSurface({ ...surface, viewDir: { ...forward, x: NaN } }, m, rig), [0, 0, 0], 1e-6);
  near(acesToneMap(1), 0.803797468354, 1e-6);
  near(linearToSrgb(0.0031308), 0.040449936, 1e-6);
  near(linearToSrgb(0.18), 0.461356129500, 1e-6);
  for (const convert of [acesToneMap, linearToSrgb]) {
    for (const input of [-1, NaN, -Infinity]) expect(convert(input)).toBe(0);
    expect(convert(Infinity)).toBe(1);
  }
});
