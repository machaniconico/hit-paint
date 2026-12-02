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
import type { SymmetryConfig } from '../../engine/symmetry';
import type { DynamicsConfig } from '../../engine/brush-dynamics';
import { pngRgbaToTipAlpha } from '../../engine/tip-stamp';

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

export interface ToolSlice {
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
    opts?: {
      decodeTip?: (
        png: Uint8Array,
      ) => Promise<{ data: Uint8ClampedArray; width: number; height: number } | null>;
    },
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
  setBrush: (patch) => set({ brush: { ...get().brush, ...patch } }),
  importSutBrush: async (bytes, opts) => {
    const { parseSutBrush, sutToBrushSettings } = await import('../../io/sut');
    const sut = await parseSutBrush(bytes);
    const settings = sutToBrushSettings(sut);

    // 任意形状 tip(PNG)を取り出してデコード。失敗しても throw せず tip 無しで続行。
    if (opts?.decodeTip) {
      try {
        const { extractPngFromBlob } = await import('../../io/sut-tip');
        const png = extractPngFromBlob(bytes);
        if (png) {
          const decoded = await opts.decodeTip(png);
          if (decoded && decoded.width > 0 && decoded.height > 0) {
            settings.tip = pngRgbaToTipAlpha(decoded.data, decoded.width, decoded.height);
          }
        }
      } catch {
        // tip デコード失敗は無視(従来通りの数式 dab で動く)。
      }
    }

    // 筆圧カーブを抽出。選択ロジック(厳密 Effector 抽出 + 従来署名走査への
    // フォールバック、偽陽性/恒等カーブのガード)は selectBrushPressureCurves に
    // 集約されている(US-4003/US-4004)。
    // normalize:true で、厳密 Effector 経路は (x,y) ペアを等間隔再サンプルした
    // 正規化カーブを返す(US-4101/US-4104)。x が非一様なカーブで形状を歪めない。
    // フォールバック経路(findPressureCurves)は normalize に依らず挙動不変なので、
    // Effector を持たない従来 .sut(=実サンプルの大半)ではバイト同一を維持する。
    try {
      const { selectBrushPressureCurves } = await import('../../io/sut-pressure');
      const curves = selectBrushPressureCurves(bytes, { normalize: true });
      if (curves.length >= 2) {
        settings.pressureSizeCurve = curves[0];
        settings.pressureFlowCurve = curves[1];
      } else if (curves.length === 1) {
        settings.pressureSizeCurve = curves[0];
      }
    } catch {
      // カーブ抽出失敗は無視。
    }

    set((state) => {
      const merged: BrushSettings = { ...state.brush, ...settings };
      // 省略された taper は継承しない(前回インポート/プリセットの値を残さない)。
      if (settings.taper === undefined) delete merged.taper;
      return {
        brush: merged,
        brushPresets: addPreset(state.brushPresets, {
          name: sut.name || 'Imported SUT Brush',
          settings,
        }),
      };
    });
  },
  applyBrushPreset: (id) => {
    const preset: BrushPreset | undefined = get().brushPresets.presets.find((item) => item.id === id);
    if (!preset) return;
    set((state) => {
      const merged: BrushSettings = { ...state.brush, ...preset.settings };
      // プリセットが taper を持たない場合は現在の taper を消す(レガシー復元)。
      if (preset.settings.taper === undefined) delete merged.taper;
      return { brush: merged };
    });
  },
  setSymmetry: (patch) => set({ symmetry: { ...get().symmetry, ...patch } }),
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
