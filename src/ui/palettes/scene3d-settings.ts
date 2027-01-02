import type { PbrMaterialPreset, Scene3dPbrOptions } from '../../domain/scene3d/pbr-lighting';

export const initialPbr = {
  enabled: false, preset: 'matte' as PbrMaterialPreset, metallic: 0, roughness: 0.8,
  fillEnabled: false, fillAzimuthDeg: 55, fillElevationDeg: 30, fillIntensity: 0.4,
  shadowStrength: 0.7, shadowSoftness: 0.5,
};
export type PbrState = typeof initialPbr;

export function pbrOptions(state: PbrState, castGroundShadow?: boolean): Scene3dPbrOptions | undefined {
  if (!state.enabled) return undefined;
  const { preset, metallic, roughness, shadowStrength, shadowSoftness } = state;
  const fill = state.fillEnabled ? {
    azimuthDeg: state.fillAzimuthDeg, elevationDeg: state.fillElevationDeg, intensity: state.fillIntensity,
  } : null;
  return {
    material: { preset, metallic, roughness },
    lightRig: { fill, shadowStrength, shadowSoftness, castGroundShadow },
  };
}
