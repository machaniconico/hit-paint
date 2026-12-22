/**
 * Phase B + Smart Shape & Vector Line Correction Inspector (lazy-loaded -> 0 bytes in initial JS).
 */
import { useEffect, useState, type InputHTMLAttributes } from 'react';
import { outlineVectorData, useStore } from '../../state/store';
import { rgbaToHex, hexToRgba } from '../../color/color';
import type { ShapeData, VectorLayerData } from '../../types';
import type { ShapeKind } from '../../vector/shape';
import { Smax } from '../../core/shape-budget';
import {
  alignSmartShape,
  generatePresetShapeVector,
  normalizeShapeInput,
  scaleSmartShape,
  shapeToVectorLayerData,
  type ShapeAlignMode,
  type SmartPresetShapeKind,
} from '../../vector/smart-shape-ops';
import {
  applyVectorTaper,
  connectVectorLines,
  restyleVectorLayer,
  simplifyVectorLayer,
  splitVectorLine,
  toggleCornerPoint,
} from '../../vector/vector-correction';
import { deleteSubpaths, duplicateSubpaths } from '../../vector/vector-object-ops';
import { adjustVectorWidth } from '../../vector/vector-edit';
// 副作用 import: 筆圧/不透明度付きベクターを製品経路(rasterizeVectorLayer)で反映する実装を登録する。
// このインスペクタはベクターレイヤーがアクティブな間マウントされ、ベクター編集アクションの発行元でもある。
import '../../vector/pressure-vector';
import { variableOutline, sanitizeVectorDensity, type VectorPointDensityOptions } from '../../vector/pressure-vector';
import { isEscapeHandled, isModalOpen, markEscapeHandled, topmostOpenMenu } from '../menu-popover';
import {
  editableVectorLayer,
  VECTOR_CORRECTION_MODES,
  VectorCorrectionOverlay,
  type VectorCorrectionMode,
} from '../VectorCorrectionOverlay';

const SHAPE_KIND_OPTIONS: { kind: ShapeKind; label: string }[] = [
  { kind: 'rect', label: '矩形' },
  { kind: 'rounded-rect', label: '角丸矩形' },
  { kind: 'ellipse', label: '楕円' },
  { kind: 'polygon', label: '多角形' },
  { kind: 'star', label: '星形' },
  { kind: 'line', label: '線' },
];

const PRESET_SHAPE_OPTIONS: { kind: SmartPresetShapeKind; label: string }[] = [
  { kind: 'arrow', label: '矢印' },
  { kind: 'heart', label: 'ハート' },
  { kind: 'gear', label: '歯車' },
  { kind: 'speech-bubble', label: '吹き出し' },
  { kind: 'spiral', label: '螺旋' },
  { kind: 'wave', label: '波線' },
  { kind: 'cross', label: '十字' },
  { kind: 'diamond', label: 'ダイヤ' },
];

const SHAPE_ALIGN_OPTIONS: { mode: ShapeAlignMode; label: string }[] = [
  { mode: 'left', label: '左' },
  { mode: 'hcenter', label: '中央' },
  { mode: 'right', label: '右' },
  { mode: 'top', label: '上' },
  { mode: 'vcenter', label: '中' },
  { mode: 'bottom', label: '下' },
];

const DENSITY_STORAGE_KEY = 'hitpaint.vectorDensity.v1';

const DENSITY_PRESETS: { label: string; value: VectorPointDensityOptions }[] = [
  { label: '極少', value: { tolerancePx: 4.5, minSpacingPx: 28, attrTolerance: 0.18 } },
  { label: '少なめ', value: { tolerancePx: 2.5, minSpacingPx: 14, attrTolerance: 0.12 } },
  { label: '標準', value: { tolerancePx: 1.25, minSpacingPx: 6, attrTolerance: 0.08 } },
  { label: '多め', value: { tolerancePx: 0.5, minSpacingPx: 0, attrTolerance: 0.04 } },
];

const DENSITY_SLIDERS: {
  key: keyof VectorPointDensityOptions;
  label: string;
  unit: string;
  min: number;
  max: number;
  step: number;
}[] = [
  { key: 'minSpacingPx', label: '最小間隔', unit: 'px', min: 0, max: 60, step: 1 },
  { key: 'tolerancePx', label: '曲線単純化', unit: 'px', min: 0.2, max: 12, step: 0.2 },
  { key: 'attrTolerance', label: '筆圧追従', unit: '', min: 0.02, max: 0.3, step: 0.02 },
];

function loadDensity(): VectorPointDensityOptions {
  try {
    return sanitizeVectorDensity(JSON.parse(localStorage.getItem(DENSITY_STORAGE_KEY) ?? 'null'));
  } catch {
    // localStorage が使えない・壊れている場合は既定値。
    return sanitizeVectorDensity(null);
  }
}

function saveDensity(density: VectorPointDensityOptions): void {
  try {
    localStorage.setItem(DENSITY_STORAGE_KEY, JSON.stringify(density));
  } catch {
    // 容量超過・プライベートモード。今のセッションの設定はそのまま使える。
  }
}

/** 編集中の空欄・途中入力は許容し、有効な数値のときだけ反映。blur で直前の有効値に戻す。 */
function NumInput({
  value,
  onCommit,
  ...rest
}: { value: number; onCommit: (n: number) => void } & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'>) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      {...rest}
      type="number"
      value={draft ?? String(value)}
      onChange={(e) => {
        const t = e.target.value;
        setDraft(t);
        if (t.trim() !== '' && Number.isFinite(Number(t))) onCommit(Number(t));
      }}
      onBlur={() => setDraft(null)}
    />
  );
}

const styleGroups = [
  ['brushTip', 'ブラシ先端', [['round', '丸ペン'], ['flat', '平筆'], ['calligraphy', 'カリグラフィ'], ['chalk', 'チョーク'], ['ink', 'Gペンインク']]],
  ['lineCap', '線端', [['round', '丸'], ['butt', '平'], ['square', '突出']]],
  ['lineJoin', '角', [['round', '丸'], ['miter', 'マイター'], ['bevel', 'ベベル']]],
] as const;

export interface ActiveLayerInspectorsProps {
  readonly activeShapeData?: ShapeData;
  readonly activeVectorData?: VectorLayerData;
}

export function ActiveLayerInspectors({
  activeShapeData,
  activeVectorData,
}: ActiveLayerInspectorsProps) {
  const [shapeRotateDeg, setShapeRotateDeg] = useState(0);
  const [lockAspect, setLockAspect] = useState(false);
  const [vectorRotateDeg, setVectorRotateDeg] = useState(15);
  const [vectorSkewX, setVectorSkewX] = useState(0.2);
  const [simplifyTol, setSimplifyTol] = useState(2.0);
  const [connectGap, setConnectGap] = useState(14);
  const [correctionMode, setCorrectionMode] = useState<VectorCorrectionMode>('off');
  const [correctionRadius, setCorrectionRadius] = useState(32);
  const [density, setDensity] = useState(loadDensity);
  const [lastPointCount, setLastPointCount] = useState<number | null>(null);
  const vectorEditable = useStore((s) => editableVectorLayer(s.doc) !== null);

  useEffect(() => {
    if (!vectorEditable) setCorrectionMode('off');
  }, [vectorEditable]);

  // bubble 段階で受ける: StudioShell(capture)と各入力欄の React ハンドラが先に処理済み印を付けられる。
  useEffect(() => {
    if (correctionMode === 'off') return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isEscapeHandled(e) || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (isModalOpen() || topmostOpenMenu() || document.querySelector('form.canvas-text-popover')) return;
      e.preventDefault();
      markEscapeHandled(e);
      setCorrectionMode('off');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [correctionMode]);

  const doc = useStore((s) => s.doc);
  const primary = useStore((s) => s.primary);
  const addVectorLayer = useStore((s) => s.addVectorLayer);
  const updateActiveShapeLayer = useStore((s) => s.updateActiveShapeLayer);
  const updateActiveVectorLayer = useStore((s) => s.updateActiveVectorLayer);
  const [selection, setSelection] = useState<readonly number[]>([]);
  const [taper, setTaper] = useState([20, 20, 15]);
  const pageSession = useStore(s => s.pageSession);
  useEffect(() => setSelection([]), [doc.activeLayerId, pageSession, correctionMode]);
  const selected = selection.filter(i => activeVectorData?.subpaths[i]);
  const indices = selected.length ? selected : undefined;
  const targets = indices ? indices.map(i => activeVectorData!.subpaths[i]) : activeVectorData?.subpaths ?? [];
  const strokes = targets.flatMap(sp => sp.stroke ? [sp.stroke] : []);
  const transformActiveVectorLayer = useStore((s) => s.transformActiveVectorLayer);

  const activeShapeFill = activeShapeData?.style.fill ?? null;
  const activeShapeStroke = activeShapeData?.style.stroke ?? null;
  const shapeCornerRadiusMax = activeShapeData
    ? Math.max(0, Math.floor(Math.min(activeShapeData.width, activeShapeData.height) / 2))
    : 0;

  const dashedOn = strokes.some(s => (s.dashArray ?? s.dash)?.length);

  const updateShapeNumber = (key: 'cornerRadius' | 'sides' | 'innerRatio' | 'x' | 'y', value: number) => {
    const next = key === 'x' || key === 'y'
      ? (Number.isFinite(value) ? value : null)
      : normalizeShapeInput(
        key,
        value,
        key === 'sides' ? Smax(doc.height, activeShapeData?.shape === 'star') : shapeCornerRadiusMax,
      );
    if (next === null) return;
    updateActiveShapeLayer({ [key]: next });
  };

  const updateShapeStrokeWidth = (value: number) => {
    if (!activeShapeStroke || !Number.isFinite(value)) return;
    updateActiveShapeLayer({ style: { stroke: { ...activeShapeStroke, width: Math.max(1, value) } } });
  };

  const changeDensity = (next: VectorPointDensityOptions) => {
    setDensity(next);
    saveDensity(next);
  };

  const applyVectorOp = (next: VectorLayerData) => {
    if (next.subpaths.length !== activeVectorData?.subpaths.length) setSelection([]);
    updateActiveVectorLayer({ subpaths: next.subpaths });
  };

  return (
    <>
      {activeShapeData && (
        <div className="layer-effects">
          <h4>スマートシェイプ</h4>
          <div className="layer-effect-grid">
            {SHAPE_KIND_OPTIONS.map((item) => (
              <button
                key={item.kind}
                className="mini"
                aria-pressed={activeShapeData.shape === item.kind}
                onClick={() => updateActiveShapeLayer({ shape: item.kind })}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="layer-effect-grid">
            <label>X
              <NumInput value={Math.round(activeShapeData.x)} onCommit={(n) => updateShapeNumber('x', n)} />
            </label>
            <label>Y
              <NumInput value={Math.round(activeShapeData.y)} onCommit={(n) => updateShapeNumber('y', n)} />
            </label>
            <label>W
              <NumInput min={1} value={Math.round(activeShapeData.width)}
                onCommit={(n) => {
                  const scaled = scaleSmartShape(activeShapeData, n, activeShapeData.height, lockAspect);
                  updateActiveShapeLayer({ width: scaled.width, height: scaled.height });
                }} />
            </label>
            <label>H
              <NumInput min={1} value={Math.round(activeShapeData.height)}
                onCommit={(n) => {
                  const scaled = scaleSmartShape(activeShapeData, activeShapeData.width, n, lockAspect, 'height');
                  updateActiveShapeLayer({ width: scaled.width, height: scaled.height });
                }} />
            </label>
          </div>
          <label className="check">
            <input type="checkbox" checked={lockAspect} onChange={(e) => setLockAspect(e.target.checked)} />
            縦横比を固定
          </label>

          <div className="layer-effect-grid">
            {SHAPE_ALIGN_OPTIONS.map((a) => (
              <button
                key={a.mode}
                className="mini"
                onClick={() => {
                  const aligned = alignSmartShape(activeShapeData, doc.width, doc.height, a.mode);
                  updateActiveShapeLayer({ x: aligned.x, y: aligned.y });
                }}
              >
                整列:{a.label}
              </button>
            ))}
          </div>

          {activeShapeData.shape === 'rounded-rect' && (
            <label>角丸 <b>{activeShapeData.cornerRadius ?? 0}px</b>
              <input
                type="range"
                min={0}
                max={shapeCornerRadiusMax}
                step={1}
                value={activeShapeData.cornerRadius ?? 0}
                onChange={(e) => updateShapeNumber('cornerRadius', Number(e.target.value))}
              />
            </label>
          )}
          {(activeShapeData.shape === 'polygon' || activeShapeData.shape === 'star') && (
            <label>辺数
              <NumInput
                min={3}
                step={1}
                value={activeShapeData.sides ?? (activeShapeData.shape === 'star' ? 5 : 3)}
                onCommit={(n) => updateShapeNumber('sides', n)}
              />
            </label>
          )}
          {activeShapeData.shape === 'star' && (
            <label>内径比 <b>{(activeShapeData.innerRatio ?? 0.5).toFixed(2)}</b>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={activeShapeData.innerRatio ?? 0.5}
                onChange={(e) => updateShapeNumber('innerRatio', Number(e.target.value))}
              />
            </label>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={Boolean(activeShapeFill)}
              onChange={(e) => updateActiveShapeLayer({
                style: { fill: e.target.checked ? activeShapeFill ?? primary : null },
              })}
            />
            塗り
          </label>
          {activeShapeFill && (
            <label>塗り色
              <input
                type="color"
                value={rgbaToHex(activeShapeFill)}
                onChange={(e) => updateActiveShapeLayer({ style: { fill: hexToRgba(e.target.value) } })}
              />
            </label>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={Boolean(activeShapeStroke)}
              onChange={(e) => updateActiveShapeLayer({
                style: {
                  stroke: e.target.checked
                    ? activeShapeStroke ?? { color: primary, width: 2 }
                    : null,
                },
              })}
            />
            線
          </label>
          {activeShapeStroke && (
            <label>線幅
              <NumInput
                min={1}
                step={1}
                value={activeShapeStroke.width}
                onCommit={updateShapeStrokeWidth}
              />
            </label>
          )}

          <label>ベクター変換時の回転 <b>{shapeRotateDeg}°</b>
            <input
              type="range"
              min={-180}
              max={180}
              step={1}
              value={shapeRotateDeg}
              onChange={(e) => setShapeRotateDeg(Number(e.target.value))}
            />
          </label>
          <button
            className="mini wide"
            onClick={() => addVectorLayer(shapeToVectorLayerData(activeShapeData, { rotationDeg: shapeRotateDeg }))}
          >
            ベクターレイヤーへ変換（線修正対応）
          </button>

          <h4>拡張スマートシェイプ追加</h4>
          <div className="layer-effect-grid">
            {PRESET_SHAPE_OPTIONS.map((p) => (
              <button
                key={p.kind}
                className="mini"
                onClick={() =>
                  addVectorLayer(
                    generatePresetShapeVector(
                      p.kind,
                      {
                        x: activeShapeData.x,
                        y: activeShapeData.y,
                        width: Math.max(24, activeShapeData.width),
                        height: Math.max(24, activeShapeData.height),
                      },
                      activeShapeData.style,
                      { rotationDeg: shapeRotateDeg },
                    ),
                  )
                }
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {activeVectorData && (
        <div className="layer-effects vector-ops">
          <h4>キャンバス直接線修正</h4>
          <div className="vc-mode-grid" role="group" aria-label="キャンバス直接線修正">
            {VECTOR_CORRECTION_MODES.map((item) => (
              <button
                key={item.id}
                type="button"
                className="mini"
                data-vc-off={item.id === 'off' || undefined}
                aria-pressed={correctionMode === item.id}
                disabled={item.id !== 'off' && !vectorEditable}
                onClick={() => setCorrectionMode(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <label className="vc-range">影響範囲 (px) <b>{correctionRadius}</b>
            <input type="range" min={12} max={120} step={1} value={correctionRadius}
              onChange={(e) => setCorrectionRadius(Number(e.target.value))} />
          </label>
          <div className="vc-density">
            <h4>修正点の発生頻度（密度）</h4>
            <div className="layer-effect-grid" role="group" aria-label="修正点の発生頻度プリセット">
              {DENSITY_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className="mini"
                  aria-pressed={DENSITY_SLIDERS.every(({ key }) => density[key] === preset.value[key])}
                  onClick={() => changeDensity(preset.value)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            {DENSITY_SLIDERS.map(({ key, label, unit, min, max, step }) => (
              <label key={key} className="vc-range">{label} <b>{density[key]}{unit}</b>
                <input
                  type="range"
                  min={min}
                  max={max}
                  step={step}
                  value={density[key]}
                  onChange={(e) => changeDensity(sanitizeVectorDensity({
                    ...density,
                    // 0.2 刻みの浮動小数誤差を表示・保存に持ち込まない。
                    [key]: Number(Number(e.target.value).toFixed(2)),
                  }))}
                />
              </label>
            ))}
            {lastPointCount !== null && (
              <p className="vc-count" role="status">直前の線: {lastPointCount} 点</p>
            )}
          </div>
          {correctionMode !== 'off' && vectorEditable && (
            <VectorCorrectionOverlay
              key={doc.activeLayerId}
              selectedSubpaths={selected}
              onSelectedSubpathsChange={setSelection}
              mode={correctionMode}
              radius={correctionRadius}
              data={activeVectorData}
              density={density}
              onStrokePointCount={setLastPointCount}
              onCommit={applyVectorOp}
              onExit={() => setCorrectionMode('off')}
            />
          )}

          <div className="vc-style">
            <p className="vc-scope" role="status">{indices ? `選択中 ${indices.length} 本に適用` : 'レイヤー全体に適用'}</p>
            {correctionMode === 'object-select' && (
              <div className="vc-options">
                <button className="mini" type="button" disabled={!indices} onClick={() => {
                  const copy = duplicateSubpaths(activeVectorData, selected);
                  applyVectorOp(copy.data);
                  setSelection(copy.duplicatedIndices);
                }}>複製</button>
                <button className="mini" type="button" disabled={!indices}
                  onClick={() => applyVectorOp(deleteSubpaths(activeVectorData, selected))}>削除</button>
                <button className="mini" type="button" disabled={!indices} onClick={() => setSelection([])}>選択解除</button>
              </div>
            )}
            {styleGroups.map(([key, label, choices]) => {
              const values = new Set(strokes.map(s => s[key] ?? 'round'));
              return <div key={key} role="group" aria-label={label}>
                <h4>{label}{values.size > 1 && '（混在）'}</h4>
                <div className="vc-options">
                  {choices.map(([value, name]) => <button key={value} className="mini" type="button"
                    disabled={!vectorEditable || !strokes.length} aria-label={`${label} ${name}`}
                    aria-pressed={values.size === 1 && values.has(value)}
                    onClick={() => applyVectorOp(restyleVectorLayer(activeVectorData, { [key]: value }, indices))}
                  >{name}</button>)}
                </div>
              </div>;
            })}
            <h4>入り抜き</h4>
            {['入り比率', '抜き比率', '最小太さ'].map((label, i) => (
              <label className="vc-range" key={label}>{label} <b>{taper[i]}%</b>
                <input type="range" min={0} max={50} step={1} aria-label={label} aria-valuetext={`${taper[i]}%`}
                  value={taper[i]} onChange={e => setTaper(taper.map((n, j) => j === i ? Number(e.target.value) : n))} />
              </label>
            ))}
            <button className="mini wide" type="button" disabled={!vectorEditable || !targets.some(sp => !sp.path.closed && sp.stroke)}
              onClick={() => applyVectorOp(applyVectorTaper(activeVectorData,
                taper[0] / 100, taper[1] / 100, taper[2] / 100, indices))}>入り抜き適用</button>
          </div>
          <h4>ベクター線修正（CSP系統）</h4>
          <div className="layer-effect-grid">
            <button
              className="mini"
              onClick={() => applyVectorOp(simplifyVectorLayer(activeVectorData, simplifyTol, 2))}
            >
              線単純化
            </button>
            <button
              className="mini"
              onClick={() => applyVectorOp(connectVectorLines(activeVectorData, connectGap))}
            >
              線つなぎ
            </button>
            <button
              className="mini"
              onClick={() => applyVectorOp(adjustVectorWidth(activeVectorData, doc.width / 2, doc.height / 2, Math.max(doc.width, doc.height), 'thicken', 1.5, indices))}
            >
              線幅＋太く
            </button>
            <button
              className="mini"
              onClick={() => applyVectorOp(adjustVectorWidth(activeVectorData, doc.width / 2, doc.height / 2, Math.max(doc.width, doc.height), 'narrow', 1.5, indices))}
            >
              線幅−細く
            </button>
            <button
              className="mini"
              onClick={() => {
                applyVectorOp(restyleVectorLayer(activeVectorData, { dashArray: dashedOn ? null : [8, 5] }, indices));
              }}
            >
              破線 {dashedOn ? 'ON' : 'OFF'}
            </button>
            <button
              className="mini"
              onClick={() => applyVectorOp(restyleVectorLayer(activeVectorData, { color: primary }, indices))}
            >
              前景色に変更
            </button>
            <button
              className="mini"
              onClick={() => {
                const pt = activeVectorData.subpaths[0]?.path.points[1];
                if (pt) applyVectorOp(toggleCornerPoint(activeVectorData, pt.x, pt.y, 24));
              }}
            >
              角/スムーズ切替
            </button>
            <button
              className="mini"
              onClick={() => {
                const sp = activeVectorData.subpaths[0];
                const mid = sp?.path.points[Math.floor(sp.path.points.length / 2)];
                if (mid) applyVectorOp(splitVectorLine(activeVectorData, mid.x, mid.y, 24));
              }}
            >
              中央で線分割
            </button>
          </div>

          <label>単純化許容 <b>{simplifyTol.toFixed(1)}px</b>
            <input type="range" min={0.5} max={10} step={0.5} value={simplifyTol}
              onChange={(e) => setSimplifyTol(Number(e.target.value))} />
          </label>
          <label>線つなぎ距離 <b>{connectGap}px</b>
            <input type="range" min={2} max={48} step={2} value={connectGap}
              onChange={(e) => setConnectGap(Number(e.target.value))} />
          </label>

          <h4>変形・アウトライン</h4>
          <div className="layer-effect-grid">
            <button
              className="mini"
              disabled={!vectorEditable || !strokes.length}
              onClick={() => applyVectorOp({
                subpaths: activeVectorData.subpaths.flatMap((sp, i) => {
                  if (!sp.stroke || (indices && !indices.includes(i))) return [sp];
                  const rings = variableOutline(sp.path, sp.stroke, true);
                  const fill = sp.stroke.color;
                  if (rings) return [sp, ...rings.map(path => ({ path, fill, stroke: null }))];
                  return outlineVectorData({ subpaths: [sp] }, {
                    cap: sp.stroke.lineCap ?? 'round', join: sp.stroke.lineJoin ?? 'round',
                  }).subpaths;
                }),
              })}
            >
              アウトライン化
            </button>
            <button
              className="mini"
              onClick={() => transformActiveVectorLayer({ kind: 'mirror', axis: 'y' })}
            >
              左右反転
            </button>
            <button
              className="mini"
              onClick={() => transformActiveVectorLayer({ kind: 'mirror', axis: 'x' })}
            >
              上下反転
            </button>
          </div>
          <label>回転 <b>{vectorRotateDeg}°</b>
            <input
              type="range"
              min={-180}
              max={180}
              step={1}
              value={vectorRotateDeg}
              onChange={(e) => setVectorRotateDeg(Number(e.target.value))}
            />
          </label>
          <div className="layer-effect-grid">
            <button
              className="mini"
              onClick={() => transformActiveVectorLayer({
                kind: 'rotate',
                angle: (vectorRotateDeg * Math.PI) / 180,
              })}
            >
              回転を適用
            </button>
          </div>
          <label>スキューX <b>{vectorSkewX.toFixed(2)}</b>
            <input
              type="range"
              min={-1}
              max={1}
              step={0.05}
              value={vectorSkewX}
              onChange={(e) => setVectorSkewX(Number(e.target.value))}
            />
          </label>
          <div className="layer-effect-grid">
            <button
              className="mini"
              onClick={() => transformActiveVectorLayer({
                kind: 'skew',
                kx: vectorSkewX,
                ky: 0,
              })}
            >
              スキューを適用
            </button>
          </div>
        </div>
      )}
    </>
  );
}
