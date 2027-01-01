import { texturePatch } from '../../engine/normalize-brush-textures';
import { normalizeWatercolor } from '../../engine/watercolor';
import { normalizePostCorrection } from '../../domain/stroke-post-correction';
import { isValidStrokeCoord, MAX_STROKE_COORD } from '../../domain/stroke-coord';
import type { SutBrushReadOptions } from '../../io/sut';
import type {
  BrushSettings, PaintDocument, RGBA, ToolId, Viewport,
} from '../../types';
import { DEFAULT_BRUSH, IDENTITY_VIEWPORT } from '../../types';
import { BLACK, WHITE } from '../../color/color';
import { activeLayer } from '../../core/document';
import {
  addSwatch,
  harmony,
  moveSwatch,
  removeSwatch,
  type HarmonyScheme,
} from '../../color/palette';
import { extractPalette, type Swatch } from '../../color/swatches';
import {
  addPreset,
  createPresetLibrary,
  type BrushPreset,
  type BrushPresetLibrary,
} from '../../engine/brush-presets';
import type { RulerPoint, SpecialRulerSpec } from '../../domain/rulers/special-rulers';
import type { SymmetryConfig } from '../../engine/symmetry';
import type { DynamicsConfig } from '../../engine/brush-dynamics';

export type LiquifyMode = 'push' | 'bloat' | 'pinch';

export function defaultSymmetry(width: number, height: number): SymmetryConfig {
  return {
    mode: 'none',
    centerX: width / 2,
    centerY: height / 2,
    slices: 6,
  };
}

function defaultDynamics(): DynamicsConfig {
  return {
    sizeJitter: 0,
    opacityJitter: 0,
    scatter: 0,
    seed: 0,
  };
}

export type SpecialRulerState = { enabled: boolean; spec: SpecialRulerSpec | null };

const validRulerPoint = (p: RulerPoint) => isValidStrokeCoord(p?.x, p?.y);
const inRange = (n: number, min: number, max: number) => Number.isFinite(n) && n >= min && n <= max;

// Keep these checks aligned with isSpecialRulerSpec without loading the geometry module.
function validSpecialRulerSpec(spec: SpecialRulerSpec): boolean {
  switch (spec?.kind) {
    case 'parallel':
      return validRulerPoint(spec.origin) && Number.isFinite(spec.angleRad);
    case 'radial':
      return validRulerPoint(spec.center);
    case 'concentric':
      return validRulerPoint(spec.center) && inRange(spec.aspect, .1, 1)
        && Number.isFinite(spec.angleRad) && inRange(spec.guideRadiusPx, 1, MAX_STROKE_COORD);
    case 'focus':
      return validRulerPoint(spec.center) && inRange(spec.outerRadiusPx, 0, MAX_STROKE_COORD)
        && inRange(spec.innerRadiusPx, 0, spec.outerRadiusPx);
    case 'curve':
      return Array.isArray(spec.points) && spec.points.length === 4 && [...spec.points].every(validRulerPoint);
    default:
      return false;
  }
}

export interface ToolSlice {
  specialRuler: SpecialRulerState;
  perspSnapOn: boolean;
  setSpecialRulerSpec(spec: SpecialRulerSpec | null): void;
  setSpecialRulerEnabled(enabled: boolean, spec?: SpecialRulerSpec | null): void;
  setPerspSnapOn(enabled: boolean): void;
  viewport: Viewport;
  tool: ToolId;
  brush: BrushSettings;
  brushPresets: BrushPresetLibrary;
  symmetry: SymmetryConfig;
  dynamics: DynamicsConfig;
  primary: RGBA;
  secondary: RGBA;
  liquifyMode: LiquifyMode;
  swatches: RGBA[];

  // tool & brush & color
  setTool: (t: ToolId) => void;
  setBrush: (patch: Partial<BrushSettings>) => void;
  importSutBrush: (
    bytes: Uint8Array,
    opts?: SutBrushReadOptions,
  ) => Promise<void>;
  applyBrushPreset: (id: string) => void;
  setSymmetry: (patch: Partial<SymmetryConfig>) => void;
  setDynamics: (patch: Partial<DynamicsConfig>) => void;
  setPrimary: (c: RGBA) => void;
  setSecondary: (c: RGBA) => void;
  setLiquifyMode: (mode: LiquifyMode) => void;
  swapColors: () => void;
  addSwatchAction: () => void;
  removeSwatchAction: (index: number) => void;
  moveSwatchAction: (from: number, to: number) => void;
  selectSwatch: (index: number) => void;
  generateHarmony: (scheme: HarmonyScheme) => void;
  activeLayerSwatches: (count?: number) => Swatch[];

  // viewport
  setViewport: (patch: Partial<Viewport>) => void;
  resetViewport: () => void;
}

type ToolState = ToolSlice & { doc: PaintDocument };
type ToolSet = (
  update:
    | Partial<ToolSlice>
    | ((state: ToolState) => Partial<ToolSlice>),
) => void;
type ToolGet = () => ToolState;

function applyPresetSettings(brush: BrushSettings, settings: BrushSettings): BrushSettings {
  const merged = { ...brush, ...settings, ...normalizeWatercolor(settings), ...texturePatch(settings, true) };
  if (settings.taper === undefined) delete merged.taper;
  if (settings.waterColor !== true) delete merged.waterColor;
  const wet = merged.waterColor ? settings : undefined;
  merged.waterColorAmount = wet?.waterColorAmount;
  merged.waterColorDensity = wet?.waterColorDensity;
  merged.waterColorStretch = wet?.waterColorStretch;
  return merged;
}

export const createToolSlice = (set: ToolSet, get: ToolGet): ToolSlice => ({
  viewport: { ...IDENTITY_VIEWPORT },
  tool: 'brush',
  brush: { ...DEFAULT_BRUSH },
  brushPresets: createPresetLibrary(),
  symmetry: defaultSymmetry(1280, 720),
  dynamics: defaultDynamics(),
  primary: { ...BLACK },
  secondary: { ...WHITE },
  liquifyMode: 'push',
  swatches: [],

  setTool: (t) => set({ tool: t }),
  setBrush: (patch) => {
    const brush = { ...get().brush, ...patch, ...texturePatch(patch) };
    if ('postCorrection' in brush) brush.postCorrection = normalizePostCorrection(brush.postCorrection);
    Object.assign(brush, normalizeWatercolor(brush));
    set({ brush });
  },
  importSutBrush: async (bytes, opts) => {
    const { readSutBrushSettings } = await import('../../io/sut');
    const { settings, name } = await readSutBrushSettings(bytes, opts);

    set((state) => ({
      brush: applyPresetSettings(state.brush, settings),
      brushPresets: addPreset(state.brushPresets, {
        name: name || 'Imported SUT Brush',
        settings,
      }),
    }));
  },
  applyBrushPreset: (id) => {
    const preset: BrushPreset | undefined = get().brushPresets.presets.find((item) => item.id === id);
    if (!preset) return;
    set((state) => ({ brush: applyPresetSettings(state.brush, preset.settings) }));
  },
  specialRuler: { enabled: false, spec: null },
  perspSnapOn: false,
  setSpecialRulerSpec: spec => {
    if (spec !== null && !validSpecialRulerSpec(spec)) return;
    set(s => ({
      specialRuler: { spec, enabled: !!spec && s.specialRuler.enabled },
    }));
  },
  setSpecialRulerEnabled: (enabled, spec = get().specialRuler.spec) => {
    if (spec !== null && !validSpecialRulerSpec(spec)) return;
    set(s => ({
      specialRuler: { spec, enabled: enabled && !!spec },
      ...(enabled && spec && { perspSnapOn: false, symmetry: { ...s.symmetry, mode: 'none' as const } }),
    }));
  },
  setPerspSnapOn: perspSnapOn => set(s => ({
    perspSnapOn,
    ...(perspSnapOn && {
      specialRuler: { ...s.specialRuler, enabled: false },
      symmetry: { ...s.symmetry, mode: 'none' as const },
    }),
  })),
  setSymmetry: patch => set(s => ({
    symmetry: { ...s.symmetry, ...patch },
    ...(patch.mode && patch.mode !== 'none' && {
      specialRuler: { ...s.specialRuler, enabled: false }, perspSnapOn: false,
    }),
  })),
  setDynamics: (patch) => set({ dynamics: { ...get().dynamics, ...patch } }),
  setPrimary: (c) => set({ primary: c }),
  setSecondary: (c) => set({ secondary: c }),
  setLiquifyMode: (mode) => set({ liquifyMode: mode }),
  swapColors: () => set({ primary: get().secondary, secondary: get().primary }),
  addSwatchAction: () => set({ swatches: addSwatch(get().swatches, get().primary) }),
  removeSwatchAction: (index) => set({ swatches: removeSwatch(get().swatches, index) }),
  moveSwatchAction: (from, to) => set({ swatches: moveSwatch(get().swatches, from, to) }),
  selectSwatch: (index) => {
    const color = get().swatches[index];
    if (color) set({ primary: { ...color } });
  },
  generateHarmony: (scheme) => {
    const colors = harmony(get().primary, scheme);
    set({ swatches: colors.reduce((list, color) => addSwatch(list, color), get().swatches) });
  },
  activeLayerSwatches: (count) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || layer.kind !== 'raster') return [];
    return extractPalette(layer.pixels, doc.width, doc.height, count ?? 8);
  },

  setViewport: (patch) => set({ viewport: { ...get().viewport, ...patch } }),
  resetViewport: () => set({ viewport: { ...IDENTITY_VIEWPORT } }),
});
