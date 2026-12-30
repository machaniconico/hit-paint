/**
 * 低頻度のインスペクタ節。<details> で畳み、App から React.lazy で読み込んで初期 JS に含めない。
 * 閉じていても中身はマウントしたままなので、スライダ値は開閉をまたいで保持される。
 */
import { lazy, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { toHex } from '../../color/swatches';
import { type LiquifyMode } from '../../state/store';
import type { LutPresetName } from '../../color/lut-presets';
import type { AdjustmentSpec, Layer } from '../../types';
import type { AlignMode } from '../../core/layer-bounds';
import type { SymmetryConfig } from '../../engine/symmetry';
import { pickFile } from '../../io/files';
import { LazyPart } from '../LazyPart';
import { notifyStudio } from '../studio-notify';
import { useUiState } from '../use-ui-state';

const LUT_PRESET_NAMES: readonly LutPresetName[] = ['warm', 'cool', 'sepia', 'contrastS', 'monochrome'];
const LUT_PRESET_LABELS: Record<LutPresetName, string> = {
  warm: '暖色', cool: '寒色', sepia: 'セピア', contrastS: 'S字コントラスト', monochrome: 'モノクロ',
};

const PhotoLineartDialog = lazy(() => import('../PhotoLineartDialog'));
const MeshWarpOverlay = lazy(() => import('../MeshWarpOverlay'));

type EffectBrushKind = 'blur' | 'sharpen' | 'dodge' | 'burn';

const EFFECT_BRUSH_KINDS: { kind: EffectBrushKind; label: string }[] = [
  { kind: 'blur', label: 'ぼかし' },
  { kind: 'sharpen', label: 'シャープ' },
  { kind: 'dodge', label: '覆い焼き' },
  { kind: 'burn', label: '焼き込み' },
];

const LIQUIFY_MODES: { mode: LiquifyMode; label: string }[] = [
  { mode: 'push', label: '押す' },
  { mode: 'bloat', label: '膨張' },
  { mode: 'pinch', label: '収縮' },
];

const ADJUSTMENT_TYPES: { type: AdjustmentSpec['type']; label: string; opts?: Record<string, number> }[] = [
  { type: 'brightness-contrast', label: '明るさ・コントラスト', opts: { brightness: 10, contrast: 10 } },
  { type: 'invert', label: '階調反転' },
  { type: 'grayscale', label: 'グレースケール' },
  { type: 'hue-saturation', label: '色相・彩度', opts: { hue: 0, saturation: 20 } },
  { type: 'levels', label: 'レベル', opts: { inBlack: 16, inWhite: 239, gamma: 1, outBlack: 0, outWhite: 255 } },
];

const ALIGN_BUTTONS: { mode: AlignMode; label: string }[] = [
  { mode: 'left', label: '左' },
  { mode: 'hcenter', label: '中央' },
  { mode: 'right', label: '右' },
  { mode: 'top', label: '上' },
  { mode: 'vcenter', label: '中' },
  { mode: 'bottom', label: '下' },
];

const SYMMETRY_MODES: { mode: SymmetryConfig['mode']; label: string }[] = [
  { mode: 'none', label: 'なし' },
  { mode: 'horizontal', label: '水平' },
  { mode: 'vertical', label: '垂直' },
  { mode: 'both', label: '両方' },
  { mode: 'radial', label: '放射' },
];

function Fold({ title, className, reveal, children }: {
  title: ReactNode;
  className?: string;
  /** true になった時だけ開く。閉じる操作は利用者に任せる。 */
  reveal?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (reveal && ref.current) ref.current.open = true;
  }, [reveal]);

  return (
    <details ref={ref} className={className ? `panel fold ${className}` : 'panel fold'}>
      <summary>{title}</summary>
      {children}
    </details>
  );
}

function LayerPalette({ state: s, activeLayer }: {
  state: ReturnType<typeof useUiState>;
  activeLayer: Layer | undefined;
}) {
  // active layer ref: layer selection/content, doc id/size and rev: in-place edits + undo/redo.
  const layerSwatches = useMemo(
    () => s.activeLayerSwatches(),
    [activeLayer, s.doc.id, s.doc.width, s.doc.height, s.rev, s.activeLayerSwatches],
  );

  return (
    <section className="panel palette-panel">
      <details className="fold">
        <summary>レイヤーパレット</summary>
        <div className="swatches saved-swatches">
          {layerSwatches.map((swatch, index) => {
            const hex = toHex(swatch.color);
            return (
              <button
                key={`${hex}-${index}`}
                className="mini"
                title={`${hex} ${Math.round(swatch.weight * 100)}%`}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                onClick={() => s.setPrimary({ ...swatch.color })}
              >
                <span className="swatch" style={{ background: hex }} />
                <span>{hex}</span>
              </button>
            );
          })}
        </div>
      </details>
    </section>
  );
}

export function InspectorSections({ showLayerPalette = false }: { showLayerPalette?: boolean } = {}) {
  const s = useUiState();
  const activeLayer = s.doc.layers.find((l) => l.id === s.doc.activeLayerId);
  const canFilterActive = Boolean(activeLayer?.pixels && activeLayer.kind === 'raster' && !activeLayer.locked);
  const canTransformActive = canFilterActive;

  const [blurRadius, setBlurRadius] = useState(4);
  const [gammaValue, setGammaValue] = useState(1.5);
  const [motionBlurAngle, setMotionBlurAngle] = useState(0);
  const [motionBlurDistance, setMotionBlurDistance] = useState(8);
  const [zoomBlurStrength, setZoomBlurStrength] = useState(0.35);
  const [mosaicBlockSize, setMosaicBlockSize] = useState(4);
  const [quantizeMaxColors, setQuantizeMaxColors] = useState(16);
  const [lutPreset, setLutPreset] = useState<LutPresetName>(LUT_PRESET_NAMES[0]);
  const [canvasW, setCanvasW] = useState(s.doc.width);
  const [canvasH, setCanvasH] = useState(s.doc.height);
  const [resizeFromCenter, setResizeFromCenter] = useState(false);
  const [effectBrushKind, setEffectBrushKind] = useState<EffectBrushKind>('blur');
  /** 抽出ダイアログの元レイヤー。null なら閉じている。 */
  const [lineartSource, setLineartSource] = useState<string | null>(null);
  const [warpMode, setWarpMode] = useState<'mesh' | 'perspective' | null>(null);

  useEffect(() => {
    setCanvasW(s.doc.width);
    setCanvasH(s.doc.height);
  }, [s.doc.width, s.doc.height, s.pageSession]);

  const importLutFile = async () => {
    try {
      const picked = await pickFile('.cube');
      if (!picked) return;
      const text = new TextDecoder().decode(picked.buffer);
      s.importCubeLut(text);
    } catch (err) {
      notifyStudio('LUT 読み込みに失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
    }
  };

  const centerPoint = () => ({
    x: Math.floor(s.doc.width / 2),
    y: Math.floor(s.doc.height / 2),
  });

  return (
    <>
      {showLayerPalette && <LayerPalette state={s} activeLayer={activeLayer} />}
      <Fold title="ブラシ詳細">
            <label className="check">
              <input type="checkbox" checked={s.brush.pressureSize}
                onChange={(e) => s.setBrush({ pressureSize: e.target.checked })} />
              筆圧→サイズ
            </label>
            <label>サイズジッター <b>{Math.round((s.dynamics.sizeJitter ?? 0) * 100)}%</b>
              <input type="range" min={0} max={100} value={(s.dynamics.sizeJitter ?? 0) * 100}
                onChange={(e) => s.setDynamics({ sizeJitter: +e.target.value / 100 })} />
            </label>
            <label>不透明度ジッター <b>{Math.round((s.dynamics.opacityJitter ?? 0) * 100)}%</b>
              <input type="range" min={0} max={100} value={(s.dynamics.opacityJitter ?? 0) * 100}
                onChange={(e) => s.setDynamics({ opacityJitter: +e.target.value / 100 })} />
            </label>
            <label>散布 <b>{Math.round(s.dynamics.scatter ?? 0)}px</b>
              <input type="range" min={0} max={100} value={s.dynamics.scatter ?? 0}
                onChange={(e) => s.setDynamics({ scatter: +e.target.value })} />
            </label>
      </Fold>
      <Fold title="対称" className="symmetry-panel">
            <label>モード
              <select
                value={s.symmetry.mode}
                onChange={(e) => s.setSymmetry({ mode: e.target.value as SymmetryConfig['mode'] })}
              >
                {SYMMETRY_MODES.map((item) => (
                  <option key={item.mode} value={item.mode}>{item.label}</option>
                ))}
              </select>
            </label>
            <label>分割 <b>{s.symmetry.slices ?? 6}</b>
              <input
                type="number"
                min={2}
                max={24}
                step={1}
                value={s.symmetry.slices ?? 6}
                onChange={(e) => {
                  const slices = Math.max(2, Math.trunc(Number(e.target.value) || 2));
                  s.setSymmetry({ slices });
                }}
              />
            </label>
      </Fold>
      <Fold title="選択範囲" className="selection-tools">
            <div className="selection-grid">
              <button className="mini"
                onClick={() => s.selectEllipse({
                  x: s.doc.width * 0.25,
                  y: s.doc.height * 0.25,
                  w: s.doc.width * 0.5,
                  h: s.doc.height * 0.5,
                })}>楕円</button>
              <button className="mini" disabled={!s.selectionOptions.wandSampleAllLayers && !activeLayer?.pixels}
                onClick={() => {
                  const point = centerPoint();
                  s.magicWandSelectAt(point.x, point.y);
                }}>自動選択</button>
              <button className="mini" disabled={!s.doc.selection}
                onClick={() => s.growSelectionBy(4)}>拡張</button>
              <button className="mini" disabled={!s.doc.selection}
                onClick={() => s.shrinkSelectionBy(4)}>収縮</button>
              <button className="mini" disabled={!s.doc.selection}
                onClick={() => s.featherSelectionBy(4)}>ぼかし</button>
            </div>
            <label>自動選択の許容値 <b>{s.selectionOptions.wandTolerance}</b>
              <input type="range" min={0} max={255} value={s.selectionOptions.wandTolerance}
                onChange={(e) => s.setSelectionOptions({ wandTolerance: +e.target.value })} />
            </label>
            <label>塗りつぶしの許容値 <b>{s.fillTolerance}</b>
              <input type="range" min={0} max={255} value={s.fillTolerance}
                onChange={(e) => s.setFillTolerance(+e.target.value)} />
            </label>
            <button className="mini wide" onClick={s.fillSelectionWithPrimary}>
              {s.doc.selection ? '選択範囲を描画色で塗る' : 'レイヤーを描画色で塗る'}
            </button>
      </Fold>
      <Fold title="変換" className="transform-tools">
            <div className="transform-grid">
              <button className="mini" disabled={!canTransformActive}
                onClick={() => s.flipActiveLayer('h')}>左右反転</button>
              <button className="mini" disabled={!canTransformActive}
                onClick={() => s.flipActiveLayer('v')}>上下反転</button>
              <button className="mini" disabled={!canTransformActive}
                onClick={() => s.rotateActiveLayer('cw')}>回転CW</button>
              <button className="mini" disabled={!canTransformActive}
                onClick={() => s.rotateActiveLayer('ccw')}>回転CCW</button>
              <button className="mini wide" disabled={!canTransformActive}
                onClick={() => s.rotateActiveLayer('180')}>180度</button>
              <button className="mini wide" disabled={!canTransformActive}
                aria-haspopup="dialog" aria-pressed={warpMode === 'perspective'} onClick={() => setWarpMode('perspective')}>パース変形</button>
              <button className="mini wide" disabled={!canTransformActive}
                aria-haspopup="dialog" aria-pressed={warpMode === 'mesh'} onClick={() => setWarpMode('mesh')}>メッシュ変形</button>
            </div>
            {warpMode && (
              <LazyPart fallback={<span role="status">読み込み中…</span>}>
                <MeshWarpOverlay key={warpMode} mode={warpMode} close={() => setWarpMode(null)} />
              </LazyPart>
            )}
      </Fold>
      <Fold title="整列" className="align-tools">
            <div className="align-grid">
              {ALIGN_BUTTONS.map((item) => (
                <button
                  key={item.mode}
                  className="mini"
                  disabled={!canTransformActive}
                  onClick={() => s.alignActiveLayer(item.mode)}
                >
                  {item.label}
                </button>
              ))}
            </div>
      </Fold>
      <Fold title="ドキュメント" className="doc-tools">
            <button className="mini wide" disabled={!s.doc.selection} onClick={s.cropToSelection}>
              選択範囲でクロップ
            </button>
            <div className="canvas-size">
              <label>W
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={canvasW}
                  onChange={(e) => setCanvasW(Math.max(1, Math.trunc(Number(e.target.value) || 1)))}
                />
              </label>
              <label>H
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={canvasH}
                  onChange={(e) => setCanvasH(Math.max(1, Math.trunc(Number(e.target.value) || 1)))}
                />
              </label>
            </div>
            <label className="check">
              <input
                type="checkbox"
                checked={resizeFromCenter}
                onChange={(e) => setResizeFromCenter(e.target.checked)}
              />
              中央基準
            </label>
            <button className="mini wide"
              onClick={() => s.resizeCanvasTo(canvasW, canvasH, resizeFromCenter ? 'center' : 'top-left')}>
              キャンバスサイズ変更
            </button>
      </Fold>
      <Fold title="調整レイヤー" className="adjustments">
            <div className="adjustment-grid">
              {ADJUSTMENT_TYPES.map((item) => (
                <button
                  key={item.type}
                  className="mini"
                  onClick={() => s.addAdjustmentLayer(item.type, item.opts)}
                >
                  {item.label}
                </button>
              ))}
            </div>
      </Fold>
      <Fold title="カラーグレーディング (LUT)" className="color-grading">
            <div className="filter-control-row">
              <label>プリセット
                <select
                  value={lutPreset}
                  onChange={(e) => setLutPreset(e.target.value as LutPresetName)}
                >
                  {LUT_PRESET_NAMES.map((name) => (
                    <option key={name} value={name}>{LUT_PRESET_LABELS[name]}</option>
                  ))}
                </select>
              </label>
              <button className="mini" onClick={() => s.setLutPreset(lutPreset)}>
                プリセット適用準備
              </button>
            </div>
            <div className="filter-grid">
              <button className="mini" onClick={importLutFile}>.cube 読込</button>
              <button
                className="mini"
                disabled={!canFilterActive || !s.currentLut}
                onClick={() => s.applyLut()}
              >
                LUT 適用
              </button>
              <button
                className="mini"
                disabled={!s.currentLut}
                onClick={() => s.exportCubeLut(s.doc.name)}
              >
                .cube 書き出し
              </button>
            </div>
      </Fold>
      <Fold title="フィルター" className="filters">
            <button className="mini wide ex-btn primary" disabled={!canFilterActive}
              onClick={() => setLineartSource(activeLayer!.id)}>
              写真から線画・トーン抽出
            </button>
            <label>ぼかし半径 <b>{blurRadius}px</b>
              <input type="range" min={1} max={24} value={blurRadius}
                onChange={(e) => setBlurRadius(+e.target.value)} />
            </label>
            <label>ガンマ <b>{gammaValue.toFixed(1)}</b>
              <input type="range" min={0.2} max={4} step={0.1} value={gammaValue}
                onChange={(e) => setGammaValue(+e.target.value)} />
            </label>
            <div className="filter-control-row">
              <label>モーション角度 <b>{motionBlurAngle}°</b>
                <input type="range" min={-180} max={180} step={1} value={motionBlurAngle}
                  onChange={(e) => setMotionBlurAngle(+e.target.value)} />
              </label>
              <label>距離 <b>{motionBlurDistance}px</b>
                <input type="range" min={1} max={32} step={1} value={motionBlurDistance}
                  onChange={(e) => setMotionBlurDistance(+e.target.value)} />
              </label>
            </div>
            <label>放射強度 <b>{zoomBlurStrength.toFixed(2)}</b>
              <input type="range" min={0.05} max={1} step={0.05} value={zoomBlurStrength}
                onChange={(e) => setZoomBlurStrength(+e.target.value)} />
            </label>
            <label>モザイクサイズ <b>{mosaicBlockSize}px</b>
              <input type="range" min={2} max={32} value={mosaicBlockSize}
                onChange={(e) => setMosaicBlockSize(+e.target.value)} />
            </label>
            <label>減色数 <b>{quantizeMaxColors}</b>
              <input type="range" min={2} max={64} value={quantizeMaxColors}
                onChange={(e) => setQuantizeMaxColors(+e.target.value)} />
            </label>
            <div className="filter-grid">
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('blur', { radius: blurRadius })}>ぼかし</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('gaussian', { radius: blurRadius })}>ガウスぼかし</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('bloom', { threshold: 200, radius: 6, intensity: 0.8 })}>ブルーム</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('chromatic', { amount: 4 })}>色収差</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('oil', { radius: 3 })}>油彩</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('dehaze', { strength: 0.6 })}>除霧</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('brightness-contrast', { brightness: 10, contrast: 10 })}>
                明るさ・コントラスト
              </button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('invert')}>階調反転</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('grayscale')}>グレースケール</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('channel-mixer', {
                  monochrome: true,
                  red: { r: 0.299, g: 0.587, b: 0.114 },
                  green: { r: 0, g: 0, b: 0 },
                  blue: { r: 0, g: 0, b: 0 },
                })}>チャンネルミキサー</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('sharpen', { amount: 0.75 })}>シャープ</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('unsharp', { amount: 1, radius: 1 })}>アンシャープ</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('clarity', { amount: 0.5, radius: 3 })}>クラリティ</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('replace-color', {
                  from: s.primary,
                  to: s.secondary,
                  tolerance: s.fillTolerance,
                  fuzziness: 16,
                })}>色置換</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('threshold', { level: 128 })}>しきい値</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('sketch', { blurRadius: 6 })}>スケッチ</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('adaptive-threshold', { radius: 8 })}>適応しきい値</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('posterize', { levels: 4 })}>ポスタライズ</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('sepia')}>セピア</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('auto-levels')}>オートレベル</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('auto-contrast')}>オートコントラスト</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('white-balance', { strength: 1 })}>自動WB</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('equalize')}>ヒストグラム等化</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('gamma', { gamma: gammaValue })}>ガンマ補正</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('motion-blur', { angle: motionBlurAngle, distance: motionBlurDistance })}>
                モーションブラー
              </button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('zoom-blur', { strength: zoomBlurStrength })}>放射ブラー</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('lens', { amount: 0.3 })}>レンズ歪み</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('sobel-edge')}>エッジ抽出</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('emboss')}>エンボス</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('vignette', { amount: 0.5 })}>ビネット</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('mosaic', { blockSize: mosaicBlockSize })}>モザイク</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('ordered-dither', { levels: 4 })}>ディザ</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('halftone', { cellSize: 6 })}>ハーフトーン</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('duotone', {
                  shadow: { r: 20, g: 20, b: 60, a: 255 },
                  highlight: { r: 255, g: 240, b: 200, a: 255 },
                })}>デュオトーン</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('chromakey', {
                  key: { r: 0, g: 255, b: 0, a: 255 },
                  tolerance: 80,
                  softness: 40,
                })}>クロマキー</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('quantize', { maxColors: quantizeMaxColors })}>減色</button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => s.applyFilter('color-balance', { midtones: [8, 0, -8] })}>
                カラーバランス
              </button>
              <button className="mini wide" disabled={!canFilterActive}
                onClick={() => s.applyFilter('gradient-map', {
                  stops: [
                    { t: 0, color: { r: 24, g: 35, b: 80, a: 255 } },
                    { t: 1, color: { r: 255, g: 236, b: 184, a: 255 } },
                  ],
                })}>
                グラデーションマップ
              </button>
              <button className="mini wide" disabled={!canFilterActive}
                onClick={() => s.applyFilter('curves', {
                  rgb: [
                    { x: 0, y: 0 },
                    { x: 128, y: 148 },
                    { x: 255, y: 255 },
                  ],
                })}>
                トーンカーブ
              </button>
            </div>
            <div className="filter-grid">
              <button className="mini" disabled={!canFilterActive}
                onClick={() => {
                  const point = centerPoint();
                  s.setCloneSource(point.x, point.y);
                }}>
                クローン元設定
              </button>
              <button className="mini" disabled={!canFilterActive}
                onClick={() => {
                  const point = centerPoint();
                  s.applyCloneStamp(point.x + 48, point.y, 20);
                }}>
                クローン実行(デモ)
              </button>
            </div>
      </Fold>
      <Fold title="ツール実行" className="tool-actions" reveal={s.tool === 'liquify'}>
            {s.tool === 'liquify' && (
              <div className="liquify-mode-grid" aria-label="液状化モード">
                {LIQUIFY_MODES.map((item) => (
                  <button
                    key={item.mode}
                    className={s.liquifyMode === item.mode ? 'mini active' : 'mini'}
                    onClick={() => s.setLiquifyMode(item.mode)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}
            <button className="mini wide" disabled={!canFilterActive}
              onClick={() => s.applyGradient(0, 0, Math.max(1, s.doc.width - 1), 0)}>
              横グラデーション
            </button>
            <button className="mini wide" disabled={!canFilterActive}
              onClick={() => s.fillWithGradient()}>
              グラデーション塗り
            </button>
            <button className="mini wide" disabled={!canFilterActive}
              onClick={() => s.applyKaleidoscope()}>
              万華鏡
            </button>
            <div className="effect-kind-grid">
              {EFFECT_BRUSH_KINDS.map((item) => (
                <button
                  key={item.kind}
                  className={effectBrushKind === item.kind ? 'mini active' : 'mini'}
                  onClick={() => setEffectBrushKind(item.kind)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <button className="mini wide" disabled={!canFilterActive}
              onClick={() => {
                const point = centerPoint();
                s.effectBrushDab(effectBrushKind, point.x, point.y);
              }}>
              効果ブラシ
            </button>
      </Fold>
      <Fold title={<>アニメ<span className="anim-fps">{s.timeline.fps}fps</span></>} className="anim-panel" reveal={s.timeline.frames.length > 1}>
            <div className="frame-strip" aria-label="アニメフレーム">
              {s.timeline.frames.map((frame, index) => (
                <button
                  key={frame.id}
                  className={index === s.timeline.currentIndex ? 'frame-button active' : 'frame-button'}
                  title={`${index + 1}フレーム / ${frame.durationMs}ms`}
                  onClick={() => s.gotoAnimFrame(index)}
                >
                  {index + 1}
                </button>
              ))}
            </div>
            <div className="anim-actions">
              <button
                className="mini"
                disabled={s.timeline.currentIndex <= 0}
                onClick={() => s.gotoAnimFrame(s.timeline.currentIndex - 1)}
              >
                前
              </button>
              <button
                className="mini"
                disabled={s.timeline.currentIndex >= s.timeline.frames.length - 1}
                onClick={() => s.gotoAnimFrame(s.timeline.currentIndex + 1)}
              >
                次
              </button>
              <button className="mini" onClick={s.addAnimFrame}>追加</button>
              <button className="mini" onClick={s.addAnimFrame}>複製</button>
              <button
                className="mini"
                disabled={s.timeline.frames.length <= 1}
                onClick={() => s.removeAnimFrame(s.timeline.currentIndex)}
              >
                削除
              </button>
              <button
                className="mini"
                title="現在フレームと次フレームの間に中割り3枚を挿入"
                disabled={s.timeline.currentIndex >= s.timeline.frames.length - 1}
                onClick={() => s.insertTweenFrames(s.timeline.currentIndex, 3)}
              >
                中割り
              </button>
              <button className="mini" onClick={s.exportGif}>GIF書き出し</button>
            </div>
            <div className="anim-playback" role="group" aria-label="再生モード">
              {(['once', 'loop', 'pingpong'] as const).map((mode) => (
                <button
                  key={mode}
                  className="mini"
                  aria-pressed={s.playbackMode === mode}
                  onClick={() => s.setPlaybackMode(mode)}
                >
                  {mode === 'once' ? '1回' : mode === 'loop' ? 'ループ' : '往復'}
                </button>
              ))}
            </div>
            <label className="check anim-toggle">
              <input
                type="checkbox"
                checked={s.onionSkinEnabled}
                onChange={(e) => s.setOnionSkin(e.target.checked)}
              />
              オニオンスキン
            </label>
      </Fold>
      {lineartSource !== null && (
        <LazyPart>
          <PhotoLineartDialog sourceId={lineartSource} onClose={() => setLineartSource(null)} />
        </LazyPart>
      )}
    </>
  );
}
