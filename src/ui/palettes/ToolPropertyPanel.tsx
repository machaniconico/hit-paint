import { CustomFontControls, FontOptions } from './CustomFontControls';
import { useJapaneseFontCatalog } from './useJapaneseFontCatalog';
import { JapaneseTypesetControls } from './JapaneseTypesetControls';
import { SelectionOptions } from './SelectionOptions';
import { lazy, useId, useMemo, useState, type ReactNode } from 'react';
import { hexToRgba, rgbaToHex } from '../../color/color';
import { computePaintingAssistColors } from '../../color/painting-assist';
import type { HarmonyScheme } from '../../color/palette';
import {
  BUILTIN_SUB_TOOLS,
  SUB_TOOL_CATEGORIES,
  filterSubToolsByCategory,
  resolveSubToolBrushSettings,
} from '../../engine/sub-tools';
import { normalizeMultiTip, normalizePaperTexture, normalizeRibbon } from '../../engine/normalize-brush-textures';
import type { BrushSettings, RGBA, ToolId } from '../../types';
import { normalizeDeg } from '../brush-angle';
import { DockablePalette } from '../DockablePalette';
import { useFloatingPalettes, type DockPanelId, type DockSide } from '../floating-palettes';
import { BrushPresetList, ColorRow } from '../ColorRow';
import { LazyPart } from '../LazyPart';
import { notifyStudio } from '../studio-notify';
import { useUiState } from '../use-ui-state';
import type { DetailCategory } from './sub-tool-detail-settings';

const SubToolDetailDialog = lazy(() => import('./SubToolDetailDialog'));

function BrushDetailEntry() {
  const { brush: b, tool, specialRuler, perspSnapOn, symmetry } = useUiState();
  const [request, setRequest] = useState<{
    initialCategory: DetailCategory; opener: HTMLButtonElement; ready: boolean;
  }>();
  const enabled = tool === 'brush' || tool === 'eraser';
  const guides = specialRuler.enabled || perspSnapOn || symmetry.mode !== 'none';
  const ribbon = !!normalizeRibbon(b.ribbon);
  const paper = useMemo(() => !!normalizePaperTexture(b.paperTexture), [b.paperTexture]);
  const multiTip = useMemo(() => !!normalizeMultiTip(b.multiTip), [b.multiTip]);
  const summary = [
    ribbon && 'リボン', !ribbon && tool === 'brush' && (b.waterColor || b.watercolorEdge) && '水彩',
    paper && '紙質', !ribbon && multiTip && '複数先端',
    (b.taper?.inLength || b.taper?.outLength || b.stabilizer || (tool === 'brush' && b.postCorrection)) && '補正',
  ].filter(Boolean).join('・');
  function trigger(initialCategory: DetailCategory, label: string) {
    return <button type="button" className="mini" aria-haspopup="dialog" disabled={!enabled}
      aria-disabled={!!request} onClick={e => {
        if (request) return;
        e.currentTarget.focus();
        setRequest({ initialCategory, opener: e.currentTarget, ready: false });
      }}>{label}</button>;
  }
  return <div style={{ display: 'grid', gap: 8, marginTop: 6, fontSize: 13, color: 'var(--studio-text)' }}>
    <div style={{ display: 'grid', gap: 2 }}>
      {trigger('watercolor', 'サブツール詳細')}
      {enabled && summary && <span style={{ color: 'var(--studio-muted)', textAlign: 'center' }}>{summary}</span>}
    </div>
    {trigger('guides', guides ? '定規・対称 使用中' : '定規・対称')}
    {request && <>
      <LazyPart fallback={<span role="status">サブツール詳細を読み込み中</span>}>
        <SubToolDetailDialog initialCategory={request.initialCategory} opener={request.opener}
          onReady={() => setRequest(current => current && { ...current, ready: true })} onClose={() => setRequest(undefined)} />
      </LazyPart>
      {!request.ready && <button type="button" className="mini" style={{ color: 'var(--studio-btn-text)' }} onClick={() => {
        setRequest(undefined);
        request.opener.focus();
      }}>閉じる</button>}
    </>}
  </div>;
}

const ActiveLayerInspectors = lazy(() =>
  import('./ActiveLayerInspectors').then((m) => ({ default: m.ActiveLayerInspectors })),
);

const LayerControls = lazy(() => import('./LayerControls').then((m) => ({ default: m.LayerControls })));
const LayerEffects = lazy(() => import('./LayerControls').then((m) => ({ default: m.LayerEffects })));

const HARMONY_SCHEMES: { scheme: HarmonyScheme; label: string }[] = [
  { scheme: 'complementary', label: '補色' },
  { scheme: 'analogous', label: '類似' },
  { scheme: 'triadic', label: '三色' },
  { scheme: 'tetradic', label: '四色' },
];

const BRUSH_CATEGORIES = SUB_TOOL_CATEGORIES.filter(({ id }) => id !== 'custom');

const DEFAULT_SWATCHES = [
  // 無彩色
  ['黒', '#000000'],
  ['墨色', '#303030'],
  ['濃い灰色', '#606060'],
  ['灰色', '#909090'],
  ['薄い灰色', '#c8c8c8'],
  ['白', '#ffffff'],
  // 肌色・温色
  ['淡い桃色', '#ffe2cc'],
  ['桃色ベージュ', '#f3c3a1'],
  ['黄褐色', '#dba374'],
  ['銅色', '#b97753'],
  ['れんが色', '#92523c'],
  ['焦げ茶', '#603b30'],
  // 基本色相・アクセント
  ['赤', '#ff3b30'],
  ['橙', '#ff9500'],
  ['黄', '#ffcc00'],
  ['黄緑', '#a6cf39'],
  ['緑', '#34c759'],
  ['青緑', '#00a89d'],
  ['水色', '#32bade'],
  ['青', '#007aff'],
  ['藍色', '#3445a4'],
  ['紫', '#8e5ad7'],
  ['赤紫', '#c743a4'],
  ['濃い桃色', '#ef6396'],
] as const;

function BuiltinBrushSelector({ brush, tool, setBrush, setTool, customPresets }: {
  brush: BrushSettings;
  tool: ToolId;
  setBrush: (settings: Partial<BrushSettings>) => void;
  setTool: (tool: ToolId) => void;
  customPresets: readonly { name: string }[];
}) {
  const activeBrush = useMemo(() => BUILTIN_SUB_TOOLS.find((sub) => sub.tool === tool &&
    Object.entries(resolveSubToolBrushSettings(sub.settings)).every(([key, value]) =>
      key === 'postCorrection'
        ? (brush.postCorrection ?? 0) === (value ?? 0)
        : brush[key as keyof BrushSettings] === value)), [brush, tool]);
  const [category, setCategory] = useState(activeBrush?.category ?? 'pen');
  const id = useId();

  return (
    <div className="builtin-brushes">
      <div className="brush-cat-tabs" role="tablist" aria-label="ブラシカテゴリ">
        {BRUSH_CATEGORIES.map((cat, index) => (
          <button
            key={cat.id}
            id={`${id}-tab-${cat.id}`}
            type="button"
            className="mini"
            role="tab"
            aria-selected={cat.id === category}
            aria-controls={`${id}-panel-${cat.id}`}
            tabIndex={cat.id === category ? 0 : -1}
            onClick={() => setCategory(cat.id)}
            onKeyDown={(event) => {
              const count = BRUSH_CATEGORIES.length;
              let nextIndex: number;
              switch (event.key) {
                case 'ArrowLeft': nextIndex = (index + count - 1) % count; break;
                case 'ArrowRight': nextIndex = (index + 1) % count; break;
                case 'Home': nextIndex = 0; break;
                case 'End': nextIndex = count - 1; break;
                default: return;
              }
              event.preventDefault();
              const next = BRUSH_CATEGORIES[nextIndex].id;
              setCategory(next);
              event.currentTarget.ownerDocument.getElementById(`${id}-tab-${next}`)?.focus();
            }}
          >
            {cat.label}
          </button>
        ))}
      </div>
      {BRUSH_CATEGORIES.map((cat) => (
        <div
          key={cat.id}
          id={`${id}-panel-${cat.id}`}
          role="tabpanel"
          aria-labelledby={`${id}-tab-${cat.id}`}
          hidden={cat.id !== category}
        >
          {cat.id === category && (
            <div className="brush-presets">
              {filterSubToolsByCategory(BUILTIN_SUB_TOOLS, category).map((sub) => {
                const name = customPresets.some((preset) => preset.name === sub.name)
                  ? `${sub.name}（内蔵）`
                  : sub.name;
                return (
                  <button
                    key={sub.id}
                    type="button"
                    className="mini"
                    title={name}
                    aria-pressed={activeBrush?.id === sub.id}
                    onClick={() => {
                      setTool(sub.tool);
                      setBrush(resolveSubToolBrushSettings(sub.settings));
                    }}
                  >
                    {name}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function PaintingAssist({ primary, secondary, onPick }: {
  primary: RGBA;
  secondary: RGBA;
  onPick: (color: RGBA) => void;
}) {
  const { shading, harmony } = useMemo(
    () => computePaintingAssistColors(primary, secondary), [primary, secondary]);

  return (
    <details className="fold painting-assist" open>
      <summary>塗りアシスト</summary>
      {([['立体塗り', shading], ['相性カラー', harmony]] as const).map(([title, chips]) => (
        <div key={title} role="group" aria-label={title}>
          <p className="assist-heading">{title}</p>
          <div className="assist-grid">
            {chips.map((chip) => (
              <div key={chip.id} className="assist-chip">
                <button
                  type="button"
                  className="swatch"
                  style={{ background: chip.hex }}
                  aria-label={`${chip.label} ${chip.hex}`}
                  title={`${chip.label} ${chip.hex}`}
                  onClick={() => onPick({ ...chip.color })}
                />
                <span aria-hidden="true">{chip.label}</span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </details>
  );
}

/** 1 つの列ぶんのパレットを dockOrder の順に描く。道具・レイヤー固有の設定は左の列だけ。 */
export default function ToolPropertyPanel({ dock = 'left' }: { dock?: DockSide }) {
  const s = useUiState();
  const { dockOrder } = useFloatingPalettes();
  const [penStrokeWidth, setPenStrokeWidth] = useState(2);
  const activeLayer = s.doc.layers.find((layer) => layer.id === s.doc.activeLayerId);
  const typesetHelp = useId();
  const activeTextData = activeLayer?.textData;
  const fonts = useJapaneseFontCatalog(dock === 'left' && !!activeTextData);
  const activeShapeData = activeLayer?.shapeData;
  const activeVectorData = activeLayer?.vectorData;
  const canCommitPenFill = Boolean(s.penPath && s.penPath.closed && s.penPath.points.length >= 3);
  const canCommitPenStroke = Boolean(s.penPath && s.penPath.points.length >= 2);

  const loadSutBrushFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      // tip PNG をブラウザ API で RGBA 化するデコーダ。失敗時は null(tip 無しで続行)。
      const decodeTip = async (
        png: Uint8Array,
      ): Promise<{ data: Uint8ClampedArray; width: number; height: number } | null> => {
        try {
          if (typeof createImageBitmap === 'undefined' || typeof document === 'undefined') {
            return null;
          }
          const pngCopy = new Uint8Array(png.length);
          pngCopy.set(png);
          const blob = new Blob([pngCopy.buffer], { type: 'image/png' });
          const bitmap = await createImageBitmap(blob);
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            bitmap.close();
            return null;
          }
          ctx.drawImage(bitmap, 0, 0);
          bitmap.close();
          const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          return { data: imageData.data, width: canvas.width, height: canvas.height };
        } catch {
          return null;
        }
      };
      await s.importSutBrush(new Uint8Array(buf), { decodeTip });
      notifyStudio('ブラシを読み込みました');
    } catch (err) {
      notifyStudio('SUT ブラシの読み込みに失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
    }
  };

  const panels: Record<DockPanelId, readonly [title: string, className: string, body: ReactNode]> = {
    brushes: ['ブラシ種類', 'panel', (
      <>
        <BuiltinBrushSelector brush={s.brush} tool={s.tool} setBrush={s.setBrush} setTool={s.setTool}
          customPresets={s.brushPresets.presets} />
      </>
    )],
    color: ['カラー', 'panel', (
      <>
        <ColorRow />
        <div className="swatches">
          {['#000000', '#ffffff', '#ff3b30', '#34c759', '#007aff', '#ffcc00'].map((c) => (
            <button key={c} className="swatch" style={{ background: c }} aria-label={`色 ${c}`} title={c}
              onClick={() => s.setPrimary(hexToRgba(c))} />
          ))}
        </div>
        <PaintingAssist primary={s.primary} secondary={s.secondary} onPick={s.setPrimary} />
      </>
    )],
    swatches: ['スウォッチ', 'panel palette-panel', (
      <>
        <div className="swatches default-swatches" role="group" aria-label="デフォルトスウォッチ">
          {DEFAULT_SWATCHES.map(([name, hex]) => (
            <button
              key={hex}
              type="button"
              className="swatch"
              style={{ background: hex }}
              aria-label={`${name} ${hex}`}
              title={`${name} ${hex}`}
              onClick={() => s.setPrimary(hexToRgba(hex))}
            />
          ))}
        </div>
        <div className="swatch-actions">
          <button className="mini" onClick={s.addSwatchAction}>追加</button>
          <button className="mini" onClick={() => s.generateHarmony('complementary')}>補色</button>
          <button className="mini" onClick={() => s.generateHarmony('analogous')}>類似</button>
        </div>
        <div className="swatches saved-swatches">
          {s.swatches.map((color, index) => (
            <button
              key={`${color.r}-${color.g}-${color.b}-${color.a}-${index}`}
              className="swatch"
              style={{ background: rgbaToHex(color), opacity: color.a / 255 }}
              aria-label={`スウォッチ ${index + 1} ${rgbaToHex(color)}`}
              title={`スウォッチ ${index + 1}`}
              onClick={() => s.selectSwatch(index)}
              onDoubleClick={() => s.removeSwatchAction(index)}
            />
          ))}
        </div>
        <div className="harmony-grid">
          {HARMONY_SCHEMES.map((item) => (
            <button
              key={item.scheme}
              className="mini"
              onClick={() => s.generateHarmony(item.scheme)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </>
    )],
    'brush-settings': ['ブラシ', 'panel', (
      <>
        <label className="sut-load">
          <input
            type="file"
            accept=".sut"
            aria-label="SUT ブラシ読込"
            onChange={(e) => {
              void loadSutBrushFile(e.currentTarget.files?.[0]);
              e.currentTarget.value = '';
            }}
          />
          .sut ブラシ読込
        </label>
        <BrushPresetList />
        <BrushDetailEntry key={s.tool} />
        <label>サイズ <b>{s.brush.size}px</b>
          <input type="range" min={1} max={300} value={s.brush.size}
            onChange={(e) => s.setBrush({ size: +e.target.value })} />
        </label>
        <label>不透明度 <b>{Math.round(s.brush.opacity * 100)}%</b>
          <input type="range" min={0} max={100} value={s.brush.opacity * 100}
            onChange={(e) => s.setBrush({ opacity: +e.target.value / 100 })} />
        </label>
        <label>硬さ <b>{Math.round(s.brush.hardness * 100)}%</b>
          <input type="range" min={0} max={100} value={s.brush.hardness * 100}
            onChange={(e) => s.setBrush({ hardness: +e.target.value / 100 })} />
        </label>
        <label className="check">
          <input type="checkbox" checked={s.brush.pressureSize}
            onChange={(e) => s.setBrush({ pressureSize: e.target.checked })} />
          筆圧→サイズ
        </label>
        <label className="check">
          <input type="checkbox" checked={s.brush.pressureOpacity}
            onChange={(e) => s.setBrush({ pressureOpacity: e.target.checked })} />
          筆圧→不透明度
        </label>
        {/* カラーダイナミクス(US-4401/4404)。ON のとき 1 打点ごとに色相/明度を
            決定論ジッタ。OFF(null)なら従来どおり単色でバイト同一。 */}
        <label className="check">
          <input type="checkbox" checked={!!s.brush.colorDynamics}
            onChange={(e) => s.setBrush({
              colorDynamics: e.target.checked
                ? { hueJitter: 0.1, satJitter: 0.1, valueJitter: 0.1, fgBgJitter: 0 }
                : null,
            })} />
          カラーダイナミクス
        </label>
        {s.brush.colorDynamics ? (
          <>
            <label>色相ジッタ <b>{Math.round((s.brush.colorDynamics.hueJitter ?? 0) * 100)}%</b>
              <input type="range" min={0} max={100}
                value={Math.round((s.brush.colorDynamics.hueJitter ?? 0) * 100)}
                onChange={(e) => s.setBrush({
                  colorDynamics: { ...s.brush.colorDynamics!, hueJitter: +e.target.value / 100 },
                })} />
            </label>
            <label>彩度ジッタ <b>{Math.round((s.brush.colorDynamics.satJitter ?? 0) * 100)}%</b>
              <input type="range" min={0} max={100}
                value={Math.round((s.brush.colorDynamics.satJitter ?? 0) * 100)}
                onChange={(e) => s.setBrush({
                  colorDynamics: { ...s.brush.colorDynamics!, satJitter: +e.target.value / 100 },
                })} />
            </label>
            <label>明度ジッタ <b>{Math.round((s.brush.colorDynamics.valueJitter ?? 0) * 100)}%</b>
              <input type="range" min={0} max={100}
                value={Math.round((s.brush.colorDynamics.valueJitter ?? 0) * 100)}
                onChange={(e) => s.setBrush({
                  colorDynamics: { ...s.brush.colorDynamics!, valueJitter: +e.target.value / 100 },
                })} />
            </label>
            <label>前景背景ジッタ <b>{Math.round((s.brush.colorDynamics.fgBgJitter ?? 0) * 100)}%</b>
              <input type="range" min={0} max={100}
                value={Math.round((s.brush.colorDynamics.fgBgJitter ?? 0) * 100)}
                onChange={(e) => s.setBrush({
                  colorDynamics: { ...s.brush.colorDynamics!, fgBgJitter: +e.target.value / 100 },
                })} />
            </label>
          </>
        ) : null}
        {/* エアブラシ滞留ビルドアップ(US-4403/4404)。flow=0 で従来 max 合成(バイト同一)。 */}
        <label>エアブラシ流量 <b>{Math.round((s.brush.airbrushFlow ?? 0) * 100)}%</b>
          <input type="range" min={0} max={100}
            value={Math.round((s.brush.airbrushFlow ?? 0) * 100)}
            onChange={(e) => s.setBrush({ airbrushFlow: +e.target.value / 100 })} />
        </label>
        {s.brush.airbrushFlow && s.brush.airbrushFlow > 0 ? (
          <label>エアブラシ上限 <b>{Math.round((s.brush.airbrushCeiling ?? 1) * 100)}%</b>
            <input type="range" min={0} max={100}
              value={Math.round((s.brush.airbrushCeiling ?? 1) * 100)}
              onChange={(e) => s.setBrush({ airbrushCeiling: +e.target.value / 100 })} />
          </label>
        ) : null}
        {/* デュアルブラシ強度(US-4402/4404)。tip ブラシかつ secondary がある時のみ有効。 */}
        {s.brush.tip && s.brush.dualBrush ? (
          <label>デュアル強度 <b>{Math.round((s.brush.dualBrush.strength ?? 0) * 100)}%</b>
            <input type="range" min={0} max={100}
              value={Math.round((s.brush.dualBrush.strength ?? 0) * 100)}
              onChange={(e) => s.setBrush({
                dualBrush: { ...s.brush.dualBrush!, strength: +e.target.value / 100 },
              })} />
          </label>
        ) : null}
        {s.brush.tip ? (
          <>
            {/* tip ブラシ専用の描き味設定(US-3904)。tip 無しブラシには表示しない。 */}
            <label className="check">
              <input type="checkbox" checked={s.brush.tipFollowStroke ?? false}
                onChange={(e) => s.setBrush({ tipFollowStroke: e.target.checked })} />
              方向追従
            </label>
            {/* tipAngle/tipAngleJitter はラジアン保持なので、UI 上は度数と相互変換する(US-4002)。 */}
            {/* .sut 由来で tipAngle が負/2π超でも表示・value は 0..360 へ正規化する(US-4103)。setBrush へ渡す値は入力そのまま。 */}
            <label>基準回転 <b>{Math.round(normalizeDeg(((s.brush.tipAngle ?? 0) * 180) / Math.PI))}°</b>
              <input type="range" min={0} max={360} value={Math.round(normalizeDeg(((s.brush.tipAngle ?? 0) * 180) / Math.PI))}
                onChange={(e) => s.setBrush({ tipAngle: (+e.target.value * Math.PI) / 180 })} />
            </label>
            {/* 角度ジッタは仕様上 0..180 だが、防御的に下限 0・上限 180 へクランプ(表示のみ)。 */}
            <label>角度ジッタ <b>{Math.round(Math.max(0, Math.min(180, ((s.brush.tipAngleJitter ?? 0) * 180) / Math.PI)))}°</b>
              <input type="range" min={0} max={180} value={Math.round(Math.max(0, Math.min(180, ((s.brush.tipAngleJitter ?? 0) * 180) / Math.PI)))}
                onChange={(e) => s.setBrush({ tipAngleJitter: (+e.target.value * Math.PI) / 180 })} />
            </label>
            <label>散布半径 <b>{Math.round(s.brush.tipScatter ?? 0)}px</b>
              <input type="range" min={0} max={100} value={s.brush.tipScatter ?? 0}
                onChange={(e) => s.setBrush({ tipScatter: +e.target.value })} />
            </label>
            <label>散布数 <b>{s.brush.tipScatterDensity ?? 1}</b>
              <input type="range" min={1} max={16} value={s.brush.tipScatterDensity ?? 1}
                onChange={(e) => s.setBrush({ tipScatterDensity: +e.target.value })} />
            </label>
          </>
        ) : null}
      </>
    )],
    layers: ['レイヤー', 'panel layers layers-dock', (
      <>
        <LazyPart fallback={null}>
          <LayerControls />
        </LazyPart>
        <LazyPart fallback={null}>
          <LayerEffects />
        </LazyPart>
      </>
    )],
  };

  return (
    <>
      {dock === "left" && (s.tool.startsWith("select-") || s.tool === "magic-wand") && <SelectionOptions />}
      {dockOrder[dock].map((id) => {
        const [title, className, body] = panels[id];
        return (
          <DockablePalette key={id} id={id} title={title}>
            {(header) => (
              // 浮動中(header なし)は挿入先の候補にしない。
              <section className={className} aria-label={id === 'layers' ? title : undefined}
                data-dock-id={header ? id : undefined} data-dock-side={header ? dock : undefined}>
                {header}
                {body}
              </section>
            )}
          </DockablePalette>
        );
      })}

      {dock === 'left' && (
        <>
          {s.tool === 'pen' && (
            <section className="panel pen-panel">
              <h3>ペン</h3>
              <label>線幅 <b>{penStrokeWidth}px</b>
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={penStrokeWidth}
                  onChange={(e) => setPenStrokeWidth(Math.max(1, Math.trunc(Number(e.target.value) || 1)))}
                />
              </label>
              <div className="pen-actions">
                <button className="mini" disabled={!canCommitPenFill} onClick={() => s.commitPenPath('fill')}>
                  塗りで確定
                </button>
                <button
                  className="mini"
                  disabled={!canCommitPenStroke}
                  onClick={() => s.commitPenPath('stroke', penStrokeWidth)}
                >
                  線で確定
                </button>
                <button className="mini" disabled={!s.penPath} onClick={s.closePenPath}>閉じる</button>
                <button className="mini" disabled={!s.penPath} onClick={s.cancelPenPath}>取消</button>
              </div>
            </section>
          )}

          {activeTextData && (
            <section className="panel text-edit">
              <h3>テキスト編集</h3>
              <label>文字
                <textarea
                  aria-describedby={typesetHelp}
                  value={activeTextData.text}
                  onChange={(e) => s.updateActiveTextLayer({ text: e.target.value })}
                />
              </label>
              <label>サイズ
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={activeTextData.scale ?? 1}
                  onChange={(e) => {
                    const scale = Number(e.target.value);
                    if (Number.isFinite(scale)) {
                      s.updateActiveTextLayer({ scale: Math.max(1, Math.trunc(scale)) });
                    }
                  }}
                />
              </label>
              <label>色
                <input
                  type="color"
                  value={rgbaToHex(activeTextData.color)}
                  onChange={(e) => s.updateActiveTextLayer({ color: hexToRgba(e.target.value) })}
                />
              </label>
              <div className="font-controls">
                <label>書体
                  <select aria-label="書体" title={activeTextData.fontFamily || '既定'} value={activeTextData.fontFamily ?? ''}
                    onChange={e => s.updateActiveTextLayer({ fontFamily: e.target.value || undefined })}>
                    <option value="">既定</option>
                    <FontOptions fonts={fonts} value={activeTextData.fontFamily} />
                  </select>
                </label>
                {activeTextData.fontFamily && <span>{activeTextData.fontFamily}</span>}
                <div className="font-actions">
                  <label className="check"><input type="checkbox" checked={!!activeTextData.bold}
                    onChange={e => s.updateActiveTextLayer({ bold: e.target.checked })} />太字</label>
                  <label className="check"><input type="checkbox" checked={!!activeTextData.italic}
                    onChange={e => s.updateActiveTextLayer({ italic: e.target.checked })} />斜体</label>
                </div>
                <CustomFontControls fonts={fonts} />
              </div>
              <label>整列
                <select
                  value={activeTextData.align ?? 'left'}
                  onChange={(e) =>
                    s.setActiveTextLayout({ align: e.target.value as 'left' | 'center' | 'right' | 'justify' })
                  }
                >
                  <option value="left">左</option>
                  <option value="center">中央</option>
                  <option value="right">右</option>
                  <option value="justify">均等</option>
                </select>
              </label>
              <label>最大幅
                <input
                  type="number"
                  min={0}
                  step={1}
                  placeholder="無制限"
                  value={activeTextData.maxWidth ?? ''}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === '') {
                      s.setActiveTextLayout({ maxWidth: undefined });
                      return;
                    }
                    const n = Number(v);
                    if (Number.isFinite(n)) s.setActiveTextLayout({ maxWidth: Math.max(0, Math.trunc(n)) });
                  }}
                />
              </label>
              <label className="text-edit-toggle">
                <input
                  type="checkbox"
                  checked={activeTextData.vertical === true}
                  onChange={(e) => s.setActiveTextLayout({ vertical: e.target.checked })}
                />
                縦書き
              </label>
              <JapaneseTypesetControls key={activeLayer?.id} data={activeTextData}
                change={japaneseTypeset => s.setActiveTextLayout({ japaneseTypeset })} />
              <p id={typesetHelp} className="typeset-help">
                ルビは｜漢字《かんじ》または漢字《かんじ》、縦中横は{'{{12}}'}。記号をそのまま表示するには直前に {'\\'} を入力します。
              </p>
            </section>
          )}

          {(activeShapeData || activeVectorData) && (
            <LazyPart fallback={null}>
              <ActiveLayerInspectors
                activeShapeData={activeShapeData}
                activeVectorData={activeVectorData}
              />
            </LazyPart>
          )}
        </>
      )}
    </>
  );
}
