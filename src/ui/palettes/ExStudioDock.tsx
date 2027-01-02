import { initialPbr, pbrOptions } from './scene3d-settings';
import { CMYK_PRINT_PROFILES } from '../../color/print-profiles';
import { FontOptions } from './CustomFontControls';
import { refreshSystemFonts, useJapaneseFontCatalog } from './useJapaneseFontCatalog';
/**
 * Phase 6 / EX Complete: 12-Palette EX Studio Dock (lazy-loaded -> 0 bytes in initial JS).
 * Full interactive wiring for:
 * - Brush Stabilization (0-100), Bézier Post-Correction (0-100), Watercolor
 * - Canvas-direct Smart Fill (Reference Layer, Gap Close, Area Scaling, Fill Unfilled)
 * - Canvas-direct Vector Eraser (Intersection/Touched/Whole) & Line Width Adjust
 * - Screentone Paste/Scrape/Moiré, Expression Color, Border Effect, Alpha Selection
 * - Manga Panel Auto-Layout, Balloons (4×3), Focus/Speed Lines, Story Editor, .hitbook ZIP64, PDF
 * - Perspective Ruler Canvas Snap & 3D Mannequin Pose Sliders -> Software G-Buffer -> LT Line/Tone
 * - Animation EX Timeline, 2D Camera, Rational FPS & PNG-ZIP64 Export
 * - Color History & Intermediate Color Mixer, Auto Action Recorder/Player, Auto Timelapse + ZIP64 Export
 */
import { WatercolorControls } from './WatercolorControls';
import { isTauriDesktop } from '../../platform/browser/tauri-bridge';
import { lazy, useCallback, useEffect, useId, useMemo, useRef, useState, type SetStateAction } from 'react';
import { useStore } from '../../state/store';
import { cloneLayerSnapshots } from '../../state/layer-snapshots';
import { createAdjustmentLayer, createRasterLayer, uid } from '../../core/document';
import { clearCurrentFile } from '../desktop-session';
import { notifyStudio } from '../studio-notify';
import { blendLabel } from '../blend-mode-labels';
import { BLEND_MODES, type AdjustmentSpec, type BlendMode, type GradientMapStop, type Layer, type PaintDocument, type RGBA, type VectorLayerData } from '../../types';
import type { ScreentoneShape } from '../../domain/manga/screentone';
import type { PanelTemplateId, RectPanel } from '../../domain/manga/panel-auto-layout';
import type { BalloonBodyShape, BalloonSpec, BalloonTailStyle } from '../../domain/manga/balloon';
import type { CanvasHandle } from '../../domain/canvas-handles';
import type { Mesh3D } from '../../domain/scene3d/mesh-loader';
import type { Camera3DSpec } from '../../domain/scene3d/perspective-ruler';
import type { ExpressionColorMode } from '../../domain/workflow/layer-expression';
import type { AutoActionSet } from '../../domain/workflow/auto-action';
import type { AssetItem } from '../../domain/workflow/asset-library';
import type { VectorEraserMode } from '../../vector/vector-eraser';
import type { TimelapseRecorder } from '../../domain/workflow/timelapse';
import type { RulerPoint, SpecialRulerSpec, SpecialRulerLock, SpecialRulerKind } from '../../domain/rulers/special-rulers';
import { isValidStrokeCoord } from '../../domain/stroke-coord';
import { registerCanvasRulerBridge, type CanvasRulerStroke } from '../Canvas';
import { downloadBlob } from '../../io/files';
import { isValidPageSize } from '../../io/book';
import { loadHitbookAtomic, prepareHitbookSave, savePreparedHitbookAtomic } from '../../io/opfs-storage';
import { openBrowserHitbookStorage, type BrowserSavedHitbook } from '../../platform/browser/opfs-hitbook';
import { SubToolPalette } from './SubToolPalette';
import { PressureCurveEditor } from './PressureCurveEditor';
import { StoryEditorPanel, useStoryDrafts } from './StoryEditorPanel';
import { AssetLibraryPanel } from './AssetLibraryPanel';
import { ANIM_RATES, AnimExControls, applyCameraPoseToRgba, getAnimAudioClip, getAnimSession } from './AnimExControls';
import { evaluateCamera2D } from '../../domain/anim/camera2d';
import { AUDIO_SAMPLE_RATE, renderMixedAudioTimeline } from '../../domain/anim/audio-sync';
import { frameToSeconds } from '../../domain/anim/cel-bank';
import { synthesizeCueAudioTrack } from '../../io/audio-wav';
import type { VideoExportPath, VideoExportRequest } from '../../io/video';
import { KnifeControls, PdfPrintControls, SpreadControls, spreadRecords, type KnifeDirection } from './MangaExControls';
import { LazyPart } from '../LazyPart';
import { LiquifyLiveControls } from './LiquifyLiveControls';
import { MannequinJointRigControls } from './MannequinJointRigControls';
import { MannequinBodyPicker, MannequinCameraControls, MannequinPhysiqueSliders, MannequinPosePresets } from './MannequinPhysiqueControls';
import { PuppetWarpPanel } from './PuppetWarpPanel';
import {
  applyPhysiqueToMannequin,
  createDefaultMannequin,
  DEFAULT_MANNEQUIN_CAMERA,
  MANNEQUIN_CAMERA_LIMITS,
  MANNEQUIN_GENDER_PRESETS,
  mannequinBoneRadius,
  poseMannequin,
  sanitizeMannequinPose,
  type MannequinCameraPose,
  type MannequinIkLimb,
  type MannequinPhysique,
  type MannequinPose,
  type Vec3,
} from '../../domain/scene3d/mannequin';
import { undoRedoWithOrder } from '../layer-groups';
import {
  WORKSPACE_PRESETS,
  loadWorkspaceLayout,
  saveWorkspaceLayout,
  type DockTabId,
  type WorkspacePresetId,
} from '../workspace-layout';

let lastRevision = 0;

function HitbookBrowserControls({ announce }: { announce(message: string): void }) {
  const [busy, setBusy] = useState(false);
  const [books, setBooks] = useState<BrowserSavedHitbook[] | null>(null);
  const [selected, setSelected] = useState('');

  const updateList = (works: BrowserSavedHitbook[]) => {
    setBooks(works);
    setSelected((id) => works.some((work) => work.id === id) ? id : works[0]?.id ?? '');
  };

  const save = async () => {
    setBusy(true);
    announce('ブラウザーに保存しています');
    try {
      const { project } = useStore.getState();
      lastRevision = Math.max(Date.now(), lastRevision + 1);
      const prepared = prepareHitbookSave(project, lastRevision);
      const storage = await openBrowserHitbookStorage();
      const result = await savePreparedHitbookAtomic(prepared, storage);
      if (result.status === 'saved-opfs') {
        announce('ブラウザーに保存しました');
      } else if (result.superseded) {
        announce('新しい保存がすでにあります');
      } else {
        const name = (prepared.bookName || 'book') + '.hitbook';
        downloadBlob(new Blob([result.archive as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }), name);
        announce('ブラウザーに保存できなかったため、ZIP64をダウンロードしました');
      }
    } catch (error) {
      announce('保存できませんでした。' + String(error));
    } finally {
      setBusy(false);
    }
  };

  const list = async () => {
    setBusy(true);
    announce('ブラウザーに保存した作品を確認しています');
    try {
      const storage = await openBrowserHitbookStorage();
      if (!storage) {
        announce('このブラウザーではブラウザー保存を利用できません');
        return;
      }
      const works = await storage.list();
      updateList(works);
      announce(works.length ? '開く作品を選んでください' : 'ブラウザーに保存した作品はありません');
    } catch (error) {
      announce('保存済み作品を表示できませんでした。' + String(error));
    } finally {
      setBusy(false);
    }
  };

  const restore = async () => {
    setBusy(true);
    announce('作品を開いています');
    try {
      const pending = (async () => {
        const storage = await openBrowserHitbookStorage();
        const hitbook = storage && await loadHitbookAtomic(selected, storage);
        if (!hitbook) throw new Error('作品が見つかりません');
        return hitbook;
      })();
      if (await useStore.getState().loadDocumentAsync(pending.then((hitbook) => hitbook.book))) {
        // A browser snapshot can share the desktop file's project ID.
        clearCurrentFile();
        const { damagedPages } = await pending;
        announce(damagedPages.length
          ? '作品を開きました。読み込めなかったページ ' + damagedPages.map(({ pageId }) => pageId).join('、')
          : 'ブラウザー保存から作品を開きました');
      } else {
        announce('別の操作が優先されました');
      }
    } catch (error) {
      announce('作品を開けませんでした。' + String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div aria-busy={busy} style={{ display: 'grid', gap: 6 }}>
      <div className="ex-row" style={{ flexWrap: 'wrap' }}>
        <button type="button" className="ex-btn primary" disabled={busy} onClick={() => void save()}>ブラウザーに保存</button>
        <button type="button" className="ex-btn" disabled={busy} onClick={() => void list()}>ブラウザー保存を一覧表示</button>
      </div>
      {books && books.length > 0 && (
        <div style={{ display: 'grid', gap: 6, minWidth: 0 }}>
          <label style={{ display: 'grid', gap: 4, minWidth: 0 }}>
            ブラウザー保存済み作品
            <select value={selected} onChange={(event) => setSelected(event.target.value)} disabled={busy} style={{ width: '100%' }}>
              {books.map(({ id, name, revision }) => (
                <option key={id} value={id}>{name} {new Date(revision).toLocaleString('ja-JP')}</option>
              ))}
            </select>
          </label>
          <button type="button" className="ex-btn" disabled={busy || !selected} onClick={() => void restore()}>選んだ作品を開く</button>
        </div>
      )}
    </div>
  );
}

const Scene3dPropsPanel = lazy(() => import('./Scene3dPropsPanel'));
const DocumentTabsPanel = lazy(() => import('./DocumentTabsPanel'));
const LightTablePanel = lazy(() => import('./LightTablePanel'));

export type ExPaletteId = DockTabId;

export const EX_PALETTES: readonly { id: ExPaletteId; label: string }[] = [
  { id: 'tool', label: 'ツール' },
  { id: 'subtool', label: 'サブ' },
  { id: 'property', label: '設定' },
  { id: 'layers', label: 'レイヤー' },
  { id: 'layer-prop', label: '効果/網' },
  { id: 'color', label: 'カラー' },
  { id: 'subview', label: '3D/LT' },
  { id: 'navigator', label: 'ナビ' },
  { id: 'timeline', label: 'アニメ' },
  { id: 'pages', label: '作品/コマ' },
  { id: 'quick', label: 'マクロ' },
  { id: 'command', label: 'コマンド' },
];

/** 動的 import や非同期ハンドラの失敗を未処理拒否にせず通知する。 */
function reportImportError(err: unknown): void {
  notifyStudio('処理に失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
}

/** イベントバインド位置専用: 失敗を通知へ流す。内部から await する経路は元の関数を使い失敗を伝播させる。 */
function reportRejection(task: Promise<unknown>): void {
  task.catch(reportImportError);
}

type BindingDirection = import('../../domain/manga/spread').BindingDirection;
type SpreadSpec = import('../../domain/manga/spread').SpreadSpec;
type PanelPolygon = import('../../domain/manga/panel-folder').PanelPolygon;

function clampNumber(value: number, max: number, fallback = 0, min = 0): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function panelPixels(value: string, min: number, max: number, fallback: number): number {
  return Math.round(clampNumber(value === '' ? NaN : Number(value), max, fallback, min));
}

function printPage(page: PaintDocument): SpreadSpec['firstPage'] {
  return { pageId: page.id, widthPx: page.width, heightPx: page.height, dpi: page.dpi || 300, bleedMm: 0, innerFrameMm: 0 };
}

function assertValidSpreadSize(spreadModule: typeof import('../../domain/manga/spread'), spec: SpreadSpec) {
  const { spreadWidthMm, spreadHeightMm } = spreadModule.getSpreadPageTransforms(spec);
  // Match mergePagesToSpread's output grid before allocating any pixels.
  const dpi = Math.max(spec.firstPage.dpi, spec.secondPage.dpi);
  const toPixels = (mm: number) => Math.max(1, Math.round(spreadModule.mmToPx(mm, dpi)));
  if (!isValidPageSize(toPixels(spreadWidthMm), toPixels(spreadHeightMm))) {
    throw new Error('見開きの寸法が上限を超えています。ページのサイズや解像度を確認してください。');
  }
}

function adjacentPair(doc: PaintDocument, pages: PaintDocument[]): [PaintDocument, PaintDocument] | null {
  const index = pages.findIndex((page) => page.id === doc.id);
  if (index < 0 || pages.length < 2) return null;
  const first = Math.min(index, pages.length - 2);
  return [pages[first], pages[first + 1]];
}

function rasterPage(name: string, width: number, height: number, dpi: number, pixels: Uint8ClampedArray): PaintDocument {
  if (!isValidPageSize(width, height)) throw new Error('ページの寸法が上限を超えています。');
  const layer = { ...createRasterLayer(0, 0, name), pixels };
  return { id: uid('doc'), name, width, height, dpi, layers: [layer], activeLayerId: layer.id, selection: null };
}

function panelVectors(panels: readonly PanelPolygon[]): VectorLayerData {
  return {
    subpaths: panels.map(({ outer, borderWidth }) => ({
      path: { closed: true, points: outer.map(({ x, y }) => ({ x, y })) },
      stroke: { width: borderWidth, color: { r: 0, g: 0, b: 0, a: 255 } },
    })),
  };
}

function panelBounds({ outer }: PanelPolygon) {
  const xs = outer.map(({ x }) => x);
  const ys = outer.map(({ y }) => y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

function rectangularPanels(panels: PanelPolygon[]): RectPanel[] {
  const rectangles: RectPanel[] = [];
  for (const panel of panels) {
    const { outer } = panel;
    const bounds = panelBounds(panel);
    if (outer.length !== 4 || !outer.every(({ x, y }, i) => {
      const next = outer[(i + 1) % 4];
      return (x === next.x) !== (y === next.y);
    })) return [];
    rectangles.push({ id: panel.id, borderWidth: panel.borderWidth, ...bounds });
  }
  return rectangles;
}

interface SubViewReference {
  readonly id: string;
  readonly name: string;
  readonly canvas: HTMLCanvasElement;
}

type SpecialModule = typeof import('../../domain/rulers/special-rulers');
const rulerNames = { parallel: '平行線', radial: '放射線', concentric: '同心円', focus: '集中線', curve: '曲線' };
const turn = Math.PI * 2;
const redrawRulers = () => useStore.setState(s => ({ previewRev: s.previewRev + 1 }));

function drawSpecial(ctx: CanvasRenderingContext2D, w: number, h: number, zoom: number,
  s: SpecialRulerSpec, lock?: SpecialRulerLock) {
  const c = s.kind === 'parallel' ? s.origin : s.kind === 'curve' ? s.points[0] : s.center;
  const extent = Math.hypot(w, h) + Math.hypot(c.x, c.y);
  const line = (p: RulerPoint, u: RulerPoint, from: number, to: number) => {
    ctx.moveTo(p.x + from * u.x, p.y + from * u.y);
    ctx.lineTo(p.x + to * u.x, p.y + to * u.y);
  };
  ctx.save();
  ctx.strokeStyle = lock ? '#7c3aed' : 'rgba(124,58,237,.55)';
  ctx.lineWidth = (lock ? 1.75 : 1) / zoom;
  ctx.beginPath();
  if (s.kind === 'parallel') {
    const p = lock?.kind === 'parallel' ? lock.anchor : c;
    const span = extent + Math.hypot(p.x, p.y);
    line(p, { x: Math.cos(s.angleRad), y: Math.sin(s.angleRad) }, -span, span);
  } else if (s.kind === 'curve') {
    const [a, b, d, e] = s.points;
    ctx.moveTo(a.x, a.y);
    ctx.bezierCurveTo(b.x, b.y, d.x, d.y, e.x, e.y);
  } else if (s.kind === 'concentric') {
    const radii = lock?.kind === 'concentric' ? [lock.a] : [1, 2, 3].map(i => i * s.guideRadiusPx);
    for (const a of radii) {
      ctx.moveTo(c.x + a * Math.cos(s.angleRad), c.y + a * Math.sin(s.angleRad));
      ctx.ellipse(c.x, c.y, a, a * s.aspect, s.angleRad, 0, turn);
    }
  } else {
    const [from, to] = s.kind === 'focus' ? [s.innerRadiusPx, s.outerRadiusPx] : [0, extent];
    if (lock?.kind === 'focus' || lock?.kind === 'radial') {
      if (lock.ray) line(c, lock.ray, from, to);
    } else {
      for (let i = 0; i < 16; i++) {
        const angle = turn * i / 16;
        line(c, { x: Math.cos(angle), y: Math.sin(angle) }, from, to);
      }
      if (s.kind === 'focus') for (const r of [from, to]) {
        ctx.moveTo(c.x + r, c.y);
        ctx.arc(c.x, c.y, r, 0, turn);
      }
    }
  }
  ctx.stroke();
  ctx.restore();
}

function specialStroke(mod: SpecialModule, spec: SpecialRulerSpec, raw: RulerPoint): CanvasRulerStroke | undefined {
  const start = mod.beginSpecialRulerStroke(spec, raw);
  if (!start?.point) return undefined;
  const project = (state: { lock: SpecialRulerLock }) => (pt: RulerPoint) => {
    const next = mod.snapSpecialRulerPoint(spec, state.lock, pt);
    state.lock = next.lock;
    return next.point;
  };
  return {
    start: start.point, snap: project(start), forkPreview: () => project({ lock: start.lock }),
    drawGuide: (ctx, w, h, z) => drawSpecial(ctx, w, h, z, spec, start.lock),
  };
}

function SpecialCard({ mod, place, placing }: {
  mod: SpecialModule; place(spec: SpecialRulerSpec): void; placing: boolean;
}) {
  const { spec, enabled } = useStore(s => s.specialRuler);
  const { doc, setSpecialRulerEnabled, setSpecialRulerSpec } = useStore.getState();
  const defaults = (kind: SpecialRulerKind) => mod.createDefaultSpecialRuler(kind, doc.width, doc.height);
  const current = spec ?? defaults('parallel');
  // Keep partial input (such as "0." for aspect) until the user leaves the field.
  const [draft, setDraft] = useState<{ label: string; text: string }>();
  const field = (label: string, value: number, patch: (v: number) => SpecialRulerSpec) => (
    <label className="ex-row ex-row-value">
      <span style={{ width: '8em' }}>{label}</span>
      <input type="number" className="tabular-nums" step="any" aria-label={label}
        value={draft?.label === label ? draft.text : Number(value.toFixed(5))}
        onBlur={() => setDraft(undefined)} onChange={e => {
          setDraft({ label, text: e.currentTarget.value });
          const next = patch(e.currentTarget.valueAsNumber);
          if (mod.isSpecialRulerSpec(next)) setSpecialRulerSpec(next);
        }} />
    </label>
  );
  return <div className="ex-card">
    <h4>特殊定規</h4>
    <label className="ex-row">
      <span style={{ flex: '0 0 8em' }}>種類</span>
      <select aria-label="特殊定規の種類" value={current.kind}
        onChange={e => setSpecialRulerSpec(defaults(e.target.value as SpecialRulerKind))}>
        {Object.entries(rulerNames).map(([kind, name]) => <option key={kind} value={kind}>{name}</option>)}
      </select>
    </label>
    <label className="ex-row">
      <span>特殊定規スナップ</span>
      <input type="checkbox" aria-label="特殊定規スナップ" checked={enabled} onChange={e => setSpecialRulerEnabled(e.target.checked, current)} />
    </label>
    {'angleRad' in current && field('定規の角度 (°)', current.angleRad * 360 / turn,
      v => ({ ...current, angleRad: ((v % 360 + 360) % 360) * turn / 360 }))}
    {current.kind === 'concentric' && <>
      {field('縦横比', current.aspect, aspect => ({ ...current, aspect }))}
      {field('ガイド半径 (px)', current.guideRadiusPx, guideRadiusPx => ({ ...current, guideRadiusPx }))}
    </>}
    {current.kind === 'focus' && <>
      {field('内半径 (px)', current.innerRadiusPx, innerRadiusPx => ({ ...current, innerRadiusPx }))}
      {field('外半径 (px)', current.outerRadiusPx, outerRadiusPx => ({ ...current, outerRadiusPx }))}
    </>}
    <div className="ex-row" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr' }}>
      <button type="button" className={placing ? 'ex-btn primary' : 'ex-btn'} aria-pressed={placing}
        onClick={() => place(current)}>{placing ? '配置を取消' : '配置'}</button>
      <button type="button" className="ex-btn" onClick={() => setSpecialRulerSpec(defaults(current.kind))}>リセット</button>
    </div>
  </div>;
}

export function ExStudioDock({ onClose }: { onClose?: () => void }) {
  // 保存済みレイアウトから初期プリセット/タブを復元(不正値は loadWorkspaceLayout が既定へ回復)
  const [workspacePreset, setWorkspacePreset] = useState<WorkspacePresetId>(() => loadWorkspaceLayout().presetId);
  const [activeTab, setActiveTab] = useState<ExPaletteId>(() => loadWorkspaceLayout().activeDockTab);
  const [flippedX, setFlippedX] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  // 重ね表示(閉じるボタンが見える幅)で開いたら、閉じるボタンへフォーカスする
  useEffect(() => {
    if (typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 760px)').matches) closeRef.current?.focus();
  }, []);

  const handleSelectWorkspace = (preset: WorkspacePresetId) => {
    setWorkspacePreset(preset);
    const layout = WORKSPACE_PRESETS[preset];
    setActiveTab(layout.activeDockTab);
  };

  // プリセット/タブの変更を保存(再起動後に同じタブで復元する)
  useEffect(() => {
    saveWorkspaceLayout({ ...loadWorkspaceLayout(), presetId: workspacePreset, activeDockTab: activeTab });
  }, [workspacePreset, activeTab]);

  // Smart Fill & Vector Eraser
  const [smartFillOn, setSmartFillOn] = useState(true);
  const [gapClosePx, setGapClosePx] = useState(4);
  const [areaScalingPx, setAreaScalingPx] = useState(1);
  const [vectorEraserMode, setVectorEraserMode] = useState<VectorEraserMode>('intersection');

  // Screentone & Layer Property
  const [toneShape, setToneShape] = useState<ScreentoneShape>('circle');
  const [toneLpi, setToneLpi] = useState(60);
  const [toneAngle, setToneAngle] = useState(45);
  const [toneDensity, setToneDensity] = useState(0.5);
  const [borderWidth, setBorderWidth] = useState(3);

  // Panel Auto-Layout, Balloon & Story Editor
  const [panelTemplate, setPanelTemplate] = useState<PanelTemplateId>('5panel');
  const [panelGutterInput, setPanelGutterInput] = useState('16');
  const [panelBorderInput, setPanelBorderInput] = useState('3');
  const panelGutter = panelPixels(panelGutterInput, 2, 80, 16);
  const panelBorder = panelPixels(panelBorderInput, 1, 20, 3);
  const [knifeDirection, setKnifeDirection] = useState<KnifeDirection>('horizontal');
  const [binding, setBinding] = useState<BindingDirection>('rtl');
  const [gutterInput, setGutterInput] = useState('0');
  const gutterMm = clampNumber(gutterInput === '' ? NaN : Number(gutterInput), 30);
  const mangaActionPending = useRef(false);
  const [mangaBusy, setMangaBusy] = useState(false);
  const [balloonShape, setBalloonShape] = useState<BalloonBodyShape>('ellipse');
  const [balloonTail, setBalloonTail] = useState<BalloonTailStyle>('straight');
  const [balloonText, setBalloonText] = useState('セリフ');
  const [balloonVertical, setBalloonVertical] = useState(true);
  const [handlesVisible, setHandlesVisible] = useState(true);
  const draggingHandleRef = useRef<CanvasHandle | null>(null);
  const panelsRef = useRef<RectPanel[]>([]);

  // Perspective Ruler Snap & 3D Mannequin / OBJ Mesh
  const perspSnapOn = useStore(s => s.perspSnapOn);
  const setPerspSnapOn = useStore(s => s.setPerspSnapOn);
  const special = useStore(s => s.specialRuler);
  const specialMod = useRef<SpecialModule>();
  const bridgeModules = useRef<{
    smartFill?: typeof import('../../tools/smart-fill');
    vectorEraser?: typeof import('../../vector/vector-eraser');
    pressureVector?: typeof import('../../vector/pressure-vector');
    canvasHandles?: typeof import('../../domain/canvas-handles');
    panelLayout?: typeof import('../../domain/manga/panel-auto-layout');
    balloonRenderer?: typeof import('./balloon-render');
    perspective?: typeof import('../../domain/scene3d/perspective-ruler');
  }>({});
  const [ready, setReady] = useState(false);
  const placement = useRef<typeof special>();
  const [placing, setPlacing] = useState(false);
  const syncRequest = useRef(0);
  const needSpecial = activeTab === 'tool' || special.enabled;
  useEffect(() => {
    if (!needSpecial || specialMod.current) return;
    let alive = true;
    void import('../../domain/rulers/special-rulers').then(mod => {
      if (!alive) return;
      specialMod.current = mod;
      setReady(true);
      redrawRulers();
    }).catch(error => { if (alive) reportImportError(error); });
    return () => { alive = false; };
  }, [needSpecial]);
  useEffect(() => {
    const unsubscribe = useStore.subscribe((s, prev) => {
      if (s.pageSession !== prev.pageSession || (prev.perspSnapOn && !s.perspSnapOn)) syncRequest.current++;
      if (s.specialRuler !== prev.specialRuler || s.perspSnapOn !== prev.perspSnapOn) {
        placement.current = undefined;
        setPlacing(false);
      }
    });
    return () => {
      unsubscribe();
      syncRequest.current++;
      const state = useStore.getState();
      if (state.specialRuler.enabled) state.setSpecialRulerEnabled(false);
      if (state.perspSnapOn) state.setPerspSnapOn(false);
    };
  }, []);
  const [perspCamera, setPerspCamera] = useState<Pick<Camera3DSpec, 'yawDeg' | 'pitchDeg' | 'fovYDeg'>>({
    yawDeg: 30, pitchDeg: -10, fovYDeg: 45,
  });
  const [mannequinBodyPose, setMannequinBodyPose] = useState<Omit<MannequinPose, keyof MannequinCameraPose>>({
    armLeftDeg: 0, armRightDeg: 0, headTiltDeg: 0,
  });
  const [mannequinCamera, setMannequinCamera] = useState(DEFAULT_MANNEQUIN_CAMERA);
  const mannequinPose = useMemo(() => ({ ...mannequinBodyPose, ...mannequinCamera }), [mannequinBodyPose, mannequinCamera]);
  const { armLeftDeg, armRightDeg, headTiltDeg, camDistM } = mannequinPose;
  const cameraDistanceText = `${camDistM.toFixed(1)}m`;
  const setIkTargets = useCallback((update: SetStateAction<Partial<Record<MannequinIkLimb, Vec3>>>) => {
    setMannequinBodyPose((previous) => ({
      ...previous, ikTargets: typeof update === 'function' ? update(previous.ikTargets ?? {}) : update,
    }));
  }, []);
  const [objYawDeg, setObjYawDeg] = useState(28);
  const [objPitchDeg, setObjPitchDeg] = useState(18);
  const printProfile = useStore(s => s.softProof.profileId);
  const [cmykPdfMode, setCmykPdfMode] = useState(true);
  const [bleedInput, setBleedInput] = useState('3');
  const bleedMm = clampNumber(bleedInput === '' ? NaN : Number(bleedInput), 15, 3);
  const [includeCropMarks, setIncludeCropMarks] = useState(true);
  const [spreadPdfMode, setSpreadPdfMode] = useState(false);
  const [desktopRuntime, setDesktopRuntime] = useState<string | null>(null);
  const preview3dCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const preview3dDragRef = useRef<{ x: number; y: number; yaw: number; pitch: number } | null>(null);
  const [loadedMesh, setLoadedMesh] = useState<Mesh3D | null>(null);
  const [pbr, setPbr] = useState(initialPbr);
  const outputBlocked = useStore(s => s.isStroking || s.quickMaskMode);
  const gpuCanvas = useRef<HTMLCanvasElement | null>(null);
  const [contextEpoch, setContextEpoch] = useState(0);
  const [physique, setPhysique] = useState<MannequinPhysique>(MANNEQUIN_GENDER_PRESETS.male);
  const [groundShadowOn, setGroundShadowOn] = useState(true);
  const [liquifyMode, setLiquifyMode] = useState<'push' | 'bloat' | 'pinch' | 'twirl-cw' | 'twirl-ccw' | 'reconstruct'>('push');
  const [mangaFont, setMangaFont] = useState('Hiragino Kaku Gothic ProN');
  const fonts = useJapaneseFontCatalog(activeTab === 'pages');

  // Sub View Reference Image & Eyedropper
  const subViewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const subViewDragRef = useRef<{ startX: number; startY: number; panX: number; panY: number; moved: boolean } | null>(null);
  const subViewSuppressClickRef = useRef(false);
  const [subViewLoaded, setSubViewLoaded] = useState(false);
  const [subViewReferences, setSubViewReferences] = useState<SubViewReference[]>([]);
  const [activeSubViewId, setActiveSubViewId] = useState<string | null>(null);
  const [subViewZoom, setSubViewZoom] = useState(1);
  const [subViewFlipX, setSubViewFlipX] = useState(false);
  const [subViewPanX, setSubViewPanX] = useState(0);
  const [subViewPanY, setSubViewPanY] = useState(0);

  // Animation EX controls
  const [animFpsChoice, setAnimFpsChoice] = useState<keyof typeof ANIM_RATES>('24');
  const [insertCueAudio, setInsertCueAudio] = useState(false);
  const cueAudioLabelId = useId();
  const cueAudioLabel = 'WAV未読込時にガイド音(キュー)を挿入';
  const [animExportBusy, setAnimExportBusy] = useState(false);
  const animExport = useRef<AbortController>();
  useEffect(() => () => animExport.current?.abort(), []);

  // Auto Action & Timelapse
  const [isRecordingAction, setIsRecordingAction] = useState(false);
  const [savedActions, setSavedActions] = useState<AutoActionSet[]>([]);
  const [timelapseOn, setTimelapseOn] = useState(false);
  const [timelapseCount, setTimelapseCount] = useState(0);
  const [timelapseExporting, setTimelapseExporting] = useState(false);
  const timelapseExportPending = useRef(false);
  const [timelapseFormat, setTimelapseFormat] = useState<'gif' | 'png-zip' | 'video'>('gif');
  const [timelapseFps, setTimelapseFps] = useState<6 | 12 | 24 | 30>(12);
  const actionStepsRef = useRef<Array<{ action: string; params?: Record<string, unknown> }>>([]);
  const timelapseRef = useRef<TimelapseRecorder | null>(null);

  // Color History
  const [colorHistory, setColorHistory] = useState<RGBA[]>([]);
  const [statusMsg, setStatusMsg] = useState('EX Studio Ready');
  const syncPerspectiveRuler = () => {
    const request = ++syncRequest.current;
    setPerspSnapOn(true);
    const { width, height } = useStore.getState().doc;
    void import('../../domain/scene3d/perspective-ruler').then(({ mannequinCameraToRulerSpec }) => {
      if (request !== syncRequest.current || !useStore.getState().perspSnapOn) return;
      const { yawDeg, pitchDeg, fovYDeg } = mannequinCameraToRulerSpec(mannequinCamera, width, height);
      setPerspCamera({ yawDeg, pitchDeg, fovYDeg });
      const { camYawDeg, camPitchDeg, camFovDeg } = mannequinCamera;
      setStatusMsg(`3Dカメラをパース定規へ同期 (${camYawDeg}° / ${camPitchDeg}° / FOV ${camFovDeg}°)`);
    }).catch(error => { if (request === syncRequest.current) reportImportError(error); });
  };

  const doc = useStore((s) => s.doc);
  const project = useStore((s) => s.project);
  const storyDrafts = useStoryDrafts(project);
  const timeline = useStore((s) => s.timeline);
  const brush = useStore((s) => s.brush);
  const primary = useStore((s) => s.primary);
  const secondary = useStore((s) => s.secondary);
  const viewport = useStore((s) => s.viewport);
  const setBrush = useStore((s) => s.setBrush);
  const setTool = useStore((s) => s.setTool);
  const setPrimary = useStore((s) => s.setPrimary);
  const setViewport = useStore((s) => s.setViewport);
  const setLayerProps = useStore((s) => s.setLayerProps);
  const addLayer = useStore((s) => s.addLayer);
  const addLayerMask = useStore((s) => s.addLayerMask);
  const setMaskEditMode = useStore((s) => s.setMaskEditMode);
  const commitEdit = useStore((s) => s.commitEdit);
  const addAnimFrame = useStore((s) => s.addAnimFrame);
  const gotoAnimFrame = useStore((s) => s.gotoAnimFrame);

  const activeLayer = doc.layers.find((l) => l.id === doc.activeLayerId) ?? null;
  const savedBalloon = activeLayer?.balloonData;
  const activeBalloon = activeLayer?.locked ? undefined : savedBalloon;
  const balloonLayerId = activeLayer?.id;
  const savedBalloonShape = savedBalloon?.shape;
  const savedBalloonTail = savedBalloon?.tails[0]?.style;
  const savedBalloonText = savedBalloon?.text;
  const savedBalloonVertical = savedBalloon?.vertical;
  const savedBalloonFont = savedBalloon?.fontFamily;
  useEffect(() => {
    if (savedBalloonShape !== undefined) setBalloonShape(savedBalloonShape);
    if (savedBalloonTail !== undefined) setBalloonTail(savedBalloonTail);
    if (savedBalloonText !== undefined) setBalloonText(savedBalloonText);
    if (savedBalloonVertical !== undefined) setBalloonVertical(savedBalloonVertical);
  }, [project.id, doc.id, balloonLayerId, savedBalloonShape, savedBalloonTail, savedBalloonText, savedBalloonVertical]);
  useEffect(() => {
    if (savedBalloonFont !== undefined) setMangaFont(savedBalloonFont);
  }, [project.id, doc.id, balloonLayerId, savedBalloonFont]);
  const panelLayer = activeLayer?.role === 'panel-folder' && activeLayer.vectorData ? activeLayer
    : [...doc.layers].reverse().find((layer) => layer.role === 'panel-folder' && layer.vectorData);
  const panelLayerId = panelLayer?.id;
  const polygonPanels = useMemo((): PanelPolygon[] => {
    const paths = panelLayer?.vectorData?.subpaths ?? [];
    if (paths.some(({ path, stroke, fill }) => !path.closed || !stroke || fill || path.points.length < 3
      || path.points.some((p) => p.inX !== undefined || p.inY !== undefined || p.outX !== undefined || p.outY !== undefined))) return [];
    return paths.map(({ path, stroke }, i) => ({
      id: String(i), outer: path.points, holes: [], borderWidth: stroke!.width, outlineRev: 1,
    }));
  }, [panelLayer?.vectorData]);
  const currentPanels = useMemo(() => rectangularPanels(polygonPanels), [polygonPanels]);
  panelsRef.current = panelLayer?.locked ? [] : currentPanels;
  const pair = adjacentPair(doc, project.pages);
  const canSplitSpread = doc.width >= 2 && (spreadRecords.has(`${project.id}:${doc.id}`) || doc.width > doc.height);

  const runMangaAction = async (label: string, action: () => Promise<void>) => {
    if (mangaActionPending.current) return;
    mangaActionPending.current = true;
    setMangaBusy(true);
    setStatusMsg(`${label}中…`);
    try {
      await action();
    } catch (error) {
      setStatusMsg(`${label}エラー: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      mangaActionPending.current = false;
      setMangaBusy(false);
    }
  };

  // Detect Rust / Tauri v2 desktop runtime & register lazy extended adjustments
  useEffect(() => {
    void import('../../core/adjustments-ex').catch(reportImportError);
    void import('../../platform/browser/tauri-bridge').then(async ({ getDesktopAppInfo }) => {
      const info = await getDesktopAppInfo();
      if (info) setDesktopRuntime(`${info.runtime} (${info.os}/${info.arch})`);
    }).catch(reportImportError);
  }, []);

  // Record primary color into Color History
  useEffect(() => {
    setColorHistory((prev) => {
      const next = prev.filter((c) => !(c.r === primary.r && c.g === primary.g && c.b === primary.b));
      return [{ ...primary }, ...next].slice(0, 16);
    });
  }, [primary.r, primary.g, primary.b]);

  useEffect(() => setPbr(initialPbr), [doc.id, activeTab]);

  // Keep listening for restoration even while the latest preview uses the CPU.
  useEffect(() => {
    if (!pbr.enabled || activeTab !== 'subview') return;
    const changed = () => setContextEpoch(epoch => epoch + 1);
    const canvas = gpuCanvas.current;
    canvas?.addEventListener('webglcontextlost', changed);
    canvas?.addEventListener('webglcontextrestored', changed);
    return () => {
      canvas?.removeEventListener('webglcontextlost', changed);
      canvas?.removeEventListener('webglcontextrestored', changed);
    };
  }, [pbr.enabled, activeTab, contextEpoch]);

  // Each revision cancels outstanding imports from the previous document, tab or settings.
  useEffect(() => {
    if (activeTab !== 'subview') return;
    const canvas = preview3dCanvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    const options = pbrOptions(pbr, groundShadowOn);
    void Promise.all([
      import('../../domain/scene3d/mesh-loader'),
      import('../../domain/scene3d/software-mesh-rasterizer'),
    ]).then(async ([{ createBuiltinCubeProp }, { renderMeshToGBuffer }]) => {
      if (cancelled) return;
      const ctx = canvas.getContext('2d');
      if (!ctx || typeof ctx.createImageData !== 'function') return;
      const mesh = loadedMesh ?? createBuiltinCubeProp(1.2);
      const angles = { yawDeg: objYawDeg, pitchDeg: objPitchDeg };
      if (options) {
        try {
          const { getAppScene3dRenderer } = await import('../../platform/browser/scene3d-renderer');
          if (cancelled) return;
          const port = getAppScene3dRenderer();
          const frame = port.renderScene({ ...mesh, ...angles, dist: camDistM, pbr: options }, 140, 140);
          if (frame && !port.isContextLost) {
            if (gpuCanvas.current !== frame) {
              gpuCanvas.current = frame;
              setContextEpoch(epoch => epoch + 1);
            }
            ctx.clearRect(0, 0, 140, 140);
            ctx.drawImage(frame, 0, 0);
            return;
          }
        } catch {
          // The lazy renderer and its context are optional for this preview.
        }
      }
      if (cancelled) return;
      const { shadedRgba } = renderMeshToGBuffer(mesh, 140, 140, { ...angles, distanceM: camDistM }, options);
      const img = ctx.createImageData(140, 140);
      img.data.set(shadedRgba);
      ctx.putImageData(img, 0, 0);
    }).catch(error => { if (!cancelled) reportImportError(error); });
    return () => { cancelled = true; };
  }, [doc.id, activeTab, objYawDeg, objPitchDeg, camDistM, loadedMesh, pbr, groundShadowOn, contextEpoch]);

  // Auto-capture Timelapse frames whenever `rev` increments while timelapseOn is true
  useEffect(() => {
    if (!timelapseOn) {
      timelapseRef.current?.setEnabled(false);
      return;
    }
    let cancelled = false;
    let unsub: (() => void) | undefined;
    void Promise.all([
      import('../../domain/workflow/timelapse'),
      import('../timelapse-capture'),
    ]).then(([{ TimelapseRecorder }, { startTimelapseCapture }]) => {
      if (cancelled) return;
      if (!timelapseRef.current) {
        timelapseRef.current = new TimelapseRecorder(640, 300);
      }
      const rec = timelapseRef.current;
      rec.setEnabled(true);
      unsub = startTimelapseCapture(rec, setTimelapseCount);
    }).catch(reportImportError);
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [timelapseOn]);

  // Register unified Canvas bridge: Smart Fill + Vector Eraser + Perspective Ruler Snap
  useEffect(() => {
    let cancelled = false;
    let lockedAxis: 'x' | 'y' | 'z' | null = null;
    let balloonDrag: { before: Layer; frameId: string } | undefined;
    const finishBalloonDrag = () => {
      if (!balloonDrag) return;
      const { before, frameId } = balloonDrag;
      balloonDrag = undefined;
      const state = useStore.getState();
      const layer = state.doc.layers.find((item) => item.id === before.id);
      if (state.doc.id === doc.id && state.timeline.frames[state.timeline.currentIndex]?.id === frameId
        && before.pixels && layer?.pixels && !layer.locked && layer.pixels !== before.pixels) {
        state.commitEdit('フキダシ移動', before.id, before.pixels, undefined, { balloonData: before.balloonData });
      }
    };

    const modules = bridgeModules.current;
    const buildRuler = (widthPx: number, heightPx: number) => modules.perspective?.buildPerspectiveRuler({
      widthPx, heightPx, ...perspCamera, rollDeg: 0, orthographic: false,
    });

    const currentSpec = () => {
      const { enabled, spec } = useStore.getState().specialRuler;
      return enabled && specialMod.current?.isSpecialRulerSpec(spec) ? spec : null;
    };
    let drag: { initial: SpecialRulerSpec; latest: typeof special; dx: number; dy: number } | undefined;
    const collectHandles = () => {
      const { canvasHandles, panelLayout, pressureVector, balloonRenderer } = modules;
      const handles: CanvasHandle[] = [];
      if (!handlesVisible || !canvasHandles) return { handles };
      if (panelLayout && pressureVector && panelsRef.current.length > 1) {
        handles.push(...canvasHandles.extractPanelGutterHandles(panelsRef.current, panelGutter));
      }
      const { doc } = useStore.getState();
      const layer = doc.layers.find((item) => item.id === doc.activeLayerId);
      const balloon = !balloonRenderer || layer?.locked ? undefined : layer?.balloonData;
      if (balloon) handles.push(...canvasHandles.extractBalloonHandles(balloon));
      return { handles, balloon };
    };
    const hitHandle = (x: number, y: number) => {
      const { canvasHandles } = modules;
      if (!canvasHandles) return null;
      const spec = currentSpec();
      const hit = handlesVisible && spec && canvasHandles.hitTestCanvasHandles(
        canvasHandles.extractSpecialRulerHandles(spec), x, y, 14 / useStore.getState().viewport.zoom);
      return hit || canvasHandles.hitTestCanvasHandles(collectHandles().handles, x, y, 14);
    };
    let hoveredHandleId: string | undefined;

    registerCanvasRulerBridge({
      beginStroke: (start, tool) => {
        const { perspective } = modules;
        const spec = currentSpec();
        if (spec && (tool === 'brush' || tool === 'eraser')) return specialStroke(specialMod.current!, spec, start);
        const { doc, perspSnapOn } = useStore.getState();
        const ruler = perspSnapOn && buildRuler(doc.width, doc.height);
        if (!perspective || !ruler) return null;
        const project = (state: { axis: typeof lockedAxis }) => (pt: RulerPoint) => {
          const { snapped, axis } = perspective.snapPointToPerspectiveRuler(ruler, start, pt, state.axis);
          if (!isValidStrokeCoord(snapped.x, snapped.y)) return null;
          state.axis = axis;
          return snapped;
        };
        const state = { axis: null };
        return { start, snap: project(state), forkPreview: () => project({ ...state }) };
      },
      snapPoint: (anchor, pt) => {
        if (!anchor) {
          lockedAxis = null;
          return pt;
        }
        const { doc, perspSnapOn } = useStore.getState();
        const { perspective } = modules;
        const ruler = perspSnapOn && buildRuler(doc.width, doc.height);
        if (!perspective || !ruler) return pt;
        const res = perspective.snapPointToPerspectiveRuler(ruler, anchor, pt, lockedAxis);
        lockedAxis = res.axis;
        return res.snapped;
      },
      drawOverlay: (ctx, w, h, zoom) => {
        const { canvasHandles, perspective } = modules;
        const ruler = useStore.getState().perspSnapOn && buildRuler(w, h);
        if (perspective && ruler) {
          const horizon = perspective.clipLineToRect(ruler.horizonLine, w, h);
          ctx.save();
          if (horizon) {
            ctx.lineWidth = 1.5 / zoom;
            ctx.strokeStyle = '#7c3aed';
            ctx.setLineDash([4 / zoom, 4 / zoom]);
            const [start, end] = horizon;
            ctx.beginPath();
            ctx.moveTo(start.x, start.y);
            ctx.lineTo(end.x, end.y);
            ctx.stroke();
          }
          // Symmetric 4-quadrant + center anchors keep guides balanced across all 3 axes.
          const anchors = [
            { x: w * 0.2, y: h * 0.25 },
            { x: w * 0.8, y: h * 0.25 },
            { x: w * 0.5, y: h * 0.5 },
            { x: w * 0.2, y: h * 0.75 },
            { x: w * 0.8, y: h * 0.75 },
          ];
          const axisColors = { x: '#7c3aed', y: '#0d9488', z: '#2563eb' };
          ctx.lineWidth = 1.25 / zoom;
          ctx.setLineDash([]);
          const r = 4 / zoom;
          for (const vp of ruler.vanishingPoints) {
            ctx.strokeStyle = axisColors[vp.axis];
            ctx.globalAlpha = 0.85;
            ctx.beginPath();
            for (const anchor of anchors) {
              const { dx, dy } = perspective.rayDirectionToVP(anchor, vp);
              const segment = perspective.clipLineToRect({ a: -dy, b: dx, c: dy * anchor.x - dx * anchor.y }, w, h);
              if (!segment) continue;
              const [start, end] = segment;
              ctx.moveTo(start.x, start.y);
              ctx.lineTo(end.x, end.y);
            }
            ctx.stroke();

            const { x, y } = vp;
            if (vp.w === 1 && x >= 0 && x <= w && y >= 0 && y <= h) {
              ctx.globalAlpha = 1;
              ctx.beginPath();
              ctx.moveTo(x + r, y);
              ctx.arc(x, y, r, 0, Math.PI * 2);
              ctx.moveTo(x - r, y);
              ctx.lineTo(x + r, y);
              ctx.moveTo(x, y - r);
              ctx.lineTo(x, y + r);
              ctx.stroke();
            }
          }
          ctx.restore();
        }
        const { handles, balloon } = collectHandles();
        const spec = currentSpec();
        if (spec) {
          drawSpecial(ctx, w, h, zoom, spec);
          if (handlesVisible && canvasHandles) handles.push(...canvasHandles.extractSpecialRulerHandles(spec));
        }
        if (handles.length > 0 && typeof ctx.arc === 'function') {
          ctx.save();
          const r = 6 / zoom;
          ctx.lineWidth = 1.5 / zoom;
          for (const hd of handles) {
            ctx.beginPath();
            // Keep the text behind a tail tip readable when its marker overlaps the body.
            const tailOverBody = hd.kind === 'balloon-tail' && balloon
              && Math.abs(hd.x - balloon.cx) <= balloon.rx + r
              && Math.abs(hd.y - balloon.cy) <= balloon.ry + r;
            const gutterWithBalloon = hd.kind === 'panel-gutter' && Boolean(balloon);
            if (hd.kind === 'balloon-center' || tailOverBody || gutterWithBalloon) {
              const highlighted = (draggingHandleRef.current?.id ?? hoveredHandleId) === hd.id;
              ctx.save();
              ctx.lineWidth = (highlighted ? 1.5 : 1) / zoom;
              ctx.strokeStyle = gutterWithBalloon ? '#38bdf8' : '#c65a1b';
              ctx.globalAlpha = highlighted ? 0.95 : 0.45;
              ctx.arc(hd.x, hd.y, hd.kind === 'balloon-center' ? 8 / zoom : r, 0, Math.PI * 2);
              ctx.stroke();
              ctx.restore();
              continue;
            }
            const special = hd.kind.startsWith('special-');
            const highlighted = (draggingHandleRef.current?.id ?? hoveredHandleId) === hd.id;
            ctx.arc(hd.x, hd.y, special && highlighted ? r * 1.3 : r, 0, Math.PI * 2);
            ctx.fillStyle = special ? '#7c3aed' : hd.kind === 'panel-gutter' ? '#38bdf8' : '#fb923c';
            ctx.fill();
            ctx.strokeStyle = '#ffffff';
            ctx.stroke();
          }
          ctx.restore();
        }
      },
      hoverHandle: (point) => {
        if (draggingHandleRef.current) return false;
        const hit = point && hitHandle(point.x, point.y);
        const next = hit?.id;
        if (next === hoveredHandleId) return false;
        hoveredHandleId = next;
        return true;
      },
      onHandle: (phase, x, y) => {
        if (cancelled) return false;
        const { canvasHandles, panelLayout, pressureVector, balloonRenderer } = modules;
        const renderBalloonWithText = balloonRenderer?.renderBalloonWithText;
        const state = useStore.getState();
        const spec = currentSpec();
        if (phase === 'down') {
          if (spec && placement.current === state.specialRuler) {
            placement.current = undefined;
            setPlacing(false);
            let next: SpecialRulerSpec;
            if (spec.kind === 'curve') {
              const [a, b, c, d] = spec.points;
              const move = (p: RulerPoint) => ({ x: x + (p.x - a.x), y: y + (p.y - a.y) });
              next = { ...spec, points: [{ x, y }, move(b), move(c), move(d)] };
            } else {
              next = spec.kind === 'parallel' ? { ...spec, origin: { x, y } } : { ...spec, center: { x, y } };
            }
            if (specialMod.current?.isSpecialRulerSpec(next)) state.setSpecialRulerSpec(next);
            return true;
          }
          if (!canvasHandles) return false;
          const hit = hitHandle(x, y);
          if (!hit) return false;
          if (spec && hit.kind.startsWith('special-')) {
            drag = { initial: spec, latest: state.specialRuler, dx: hit.x - x, dy: hit.y - y };
          }
          draggingHandleRef.current = hit;
          return true;
        }
        if (!canvasHandles) return false;
        if (drag) {
          if (state.specialRuler === drag.latest && spec && draggingHandleRef.current) {
            if (phase === 'move') {
              const next = canvasHandles.dragSpecialRulerHandle(spec, draggingHandleRef.current, x + drag.dx, y + drag.dy);
              if (next !== spec && specialMod.current?.isSpecialRulerSpec(next)) {
                state.setSpecialRulerSpec(next);
                drag.latest = useStore.getState().specialRuler;
              }
              return true;
            }
            if (phase === 'cancel') state.setSpecialRulerSpec(drag.initial);
          }
          drag = undefined;
          draggingHandleRef.current = null;
          return true;
        }
        if (phase === 'move') {
          const active = draggingHandleRef.current;
          if (!active) return false;
          const s = useStore.getState();
          if (active.kind === 'panel-gutter' && panelLayerId && panelLayout && pressureVector) {
            const nextPanels = canvasHandles.dragPanelGutterHandle(panelsRef.current, active, x, y, panelGutter);
            const layer = s.doc.layers.find((l) => l.id === panelLayerId);
            if (layer?.pixels && !layer.locked && s.doc.id === doc.id) {
              const vectorData = panelVectors(nextPanels.map((panel) => panelLayout.rectPanelToPolygon(panel)));
              const pixels = pressureVector.rasterizeVectorLayerWithPressure(vectorData, s.doc.width, s.doc.height);
              s.setLayerProps(layer.id, { vectorData, pixels });
              panelsRef.current = nextPanels;
            }
            return true;
          }
          const layer = s.doc.layers.find((item) => item.id === s.doc.activeLayerId);
          const frameId = s.timeline.frames[s.timeline.currentIndex]?.id;
          if (renderBalloonWithText && layer?.pixels && layer.balloonData && !layer.locked && frameId
            && (!balloonDrag || balloonDrag.frameId === frameId)
            && active.id.startsWith(`${layer.balloonData.id}:`) && s.doc.id === doc.id) {
            balloonDrag ??= { before: layer, frameId };
            const next = canvasHandles.dragBalloonHandle(layer.balloonData, active, x, y);
            const { fontFamily } = layer.balloonData;
            const balloonData = { ...next, fontFamily };
            const pixels = renderBalloonWithText(balloonData, s.doc.width, s.doc.height, fontFamily);
            s.setLayerProps(layer.id, { pixels, balloonData });
          }
          return true;
        }
        if (phase === 'up' || phase === 'cancel') {
          if (!draggingHandleRef.current) return false;
          draggingHandleRef.current = null;
          finishBalloonDrag();
          setStatusMsg('ハンドル操作を確定しました');
          return true;
        }
        return false;
      },
      onFillAt: smartFillOn
        ? (x, y) => {
            const smartFillFn = modules.smartFill?.floodFillAdvanced;
            if (!smartFillFn) return false;
            const s = useStore.getState();
            const target = s.doc.layers.find((l) => l.id === s.doc.activeLayerId);
            if (!target?.pixels || target.locked || !target.visible) return false;
            const refLayer = s.doc.layers.find((l) => l.isReference && l.pixels);
            if (!refLayer && gapClosePx === 0 && areaScalingPx === 0) return false;
            const before = target.pixels.slice();
            const painted = smartFillFn(
              target.pixels,
              refLayer?.pixels ?? null,
              s.doc.width,
              s.doc.height,
              x,
              y,
              s.primary,
              {
                gapClosePx,
                areaScalingPx,
                selection: s.doc.selection?.mask ?? null,
              },
            );
            if (painted > 0) {
              s.commitEdit('スマート塗りつぶし', target.id, before);
              setStatusMsg(`スマート塗り: ${painted} px`);
            }
            return true;
          }
        : undefined,
      onVectorEraser: (x, y) => {
        const s = useStore.getState();
        const target = s.doc.layers.find((l) => l.id === s.doc.activeLayerId);
        if (!target?.vectorData) return false;
        const vectorEraseFn = modules.vectorEraser?.eraseVectorLayer;
        const rasterizeVecFn = modules.pressureVector?.rasterizeVectorLayerWithPressure;
        if (!vectorEraseFn || !rasterizeVecFn || !target.pixels || target.locked || !target.visible) return true;
        const radius = Math.max(4, s.brush.size * 0.5);
        const nextVec = vectorEraseFn(target.vectorData, x, y, radius, vectorEraserMode);
        if (nextVec === target.vectorData) return true;
        const before = target.pixels.slice();
        target.pixels.set(rasterizeVecFn(nextVec, s.doc.width, s.doc.height));
        s.setLayerProps(target.id, { vectorData: nextVec });
        s.commitEdit(`ベクター消しゴム(${vectorEraserMode})`, target.id, before);
        setStatusMsg(`ベクター消しゴム (${vectorEraserMode})`);
        return true;
      },
    });
    redrawRulers();

    const load = <K extends keyof typeof modules>(
      key: K, importer: () => Promise<NonNullable<(typeof modules)[K]>>,
    ) => {
      if (modules[key]) return;
      void importer().then(mod => {
        if (cancelled) return;
        modules[key] = mod;
        redrawRulers();
      }).catch(error => { if (!cancelled) reportImportError(error); });
    };
    load('smartFill', () => import('../../tools/smart-fill'));
    load('vectorEraser', () => import('../../vector/vector-eraser'));
    load('pressureVector', () => import('../../vector/pressure-vector'));
    load('canvasHandles', () => import('../../domain/canvas-handles'));
    load('panelLayout', () => import('../../domain/manga/panel-auto-layout'));
    load('balloonRenderer', () => import('./balloon-render'));
    if (perspSnapOn) load('perspective', () => import('../../domain/scene3d/perspective-ruler'));

    return () => {
      cancelled = true;
      draggingHandleRef.current = null;
      finishBalloonDrag();
      registerCanvasRulerBridge(null);
      redrawRulers();
    };
  }, [perspSnapOn, perspCamera, smartFillOn, gapClosePx, areaScalingPx, vectorEraserMode, handlesVisible, panelGutter, panelLayerId, doc.id]);

  const recordMacroStep = (action: string, params?: Record<string, unknown>) => {
    if (isRecordingAction) {
      actionStepsRef.current.push({ action, params });
    }
  };

  // --- Wave 1: Smart Fill & Vector Width ---
  const handleFillUnfilled = async () => {
    if (!activeLayer?.pixels) return;
    const { fillUnfilledAreas } = await import('../../tools/smart-fill');
    const refLayer = doc.layers.find((l) => l.isReference && l.pixels);
    const before = activeLayer.pixels.slice();
    const count = fillUnfilledAreas(
      activeLayer.pixels,
      refLayer?.pixels ?? null,
      doc.width,
      doc.height,
      primary,
      256,
    );
    if (count > 0) {
      commitEdit('塗り残し補完', activeLayer.id, before);
      recordMacroStep('fillUnfilled');
    }
    setStatusMsg(`塗り残し補完: ${count} px`);
  };

  const handleVectorWidthAdjust = async (mode: 'thicken' | 'narrow') => {
    if (!activeLayer?.vectorData || !activeLayer.pixels) return;
    const { adjustVectorWidth } = await import('../../vector/vector-edit');
    const { rasterizeVectorLayerWithPressure } = await import('../../vector/pressure-vector');
    const nextVec = adjustVectorWidth(
      activeLayer.vectorData,
      doc.width * 0.5,
      doc.height * 0.5,
      Math.hypot(doc.width, doc.height),
      mode,
      1,
    );
    const before = activeLayer.pixels.slice();
    const nextPx = rasterizeVectorLayerWithPressure(nextVec, doc.width, doc.height);
    activeLayer.pixels.set(nextPx);
    setLayerProps(activeLayer.id, { vectorData: nextVec });
    commitEdit(mode === 'thicken' ? '線幅を太く' : '線幅を細く', activeLayer.id, before);
    setStatusMsg(`ベクター線幅修正 (${mode})`);
  };

  // --- Screentone, Expression Color, Border Effect & Alpha Selection ---
  const handleApplyScreentone = async () => {
    const { renderScreentone1Bit } = await import('../../domain/manga/screentone');
    addLayer();
    const state = useStore.getState();
    const layer = state.doc.layers.find((l) => l.id === state.doc.activeLayerId);
    if (!layer?.pixels) return;

    const before = layer.pixels.slice();
    const { width, height, dpi, selection } = state.doc;
    const tone1Bit = renderScreentone1Bit(
      { dpi: dpi || 300, lpi: toneLpi, angleDeg: toneAngle, density: toneDensity, shape: toneShape },
      0,
      0,
      width,
      height,
      selection?.mask,
      width,
    );

    const px = layer.pixels;
    for (let i = 0; i < tone1Bit.length; i += 1) {
      if (tone1Bit[i] === 0) {
        const o = i * 4;
        px[o] = 0;
        px[o + 1] = 0;
        px[o + 2] = 0;
        px[o + 3] = 255;
      }
    }
    setLayerProps(layer.id, { name: `トーン ${toneLpi}L ${Math.round(toneDensity * 100)}%`, role: 'screentone' });
    commitEdit('スクリーントーン貼付', layer.id, before);
    recordMacroStep('applyScreentone', { toneShape, toneLpi, toneAngle, toneDensity });
    setStatusMsg(`トーン貼付完了 (${toneShape} / ${toneLpi}LPI / ${Math.round(toneDensity * 100)}%)`);
  };

  const handleScrapeTone = () => {
    if (!activeLayer) return;
    if (!activeLayer.mask) addLayerMask(activeLayer.id);
    setMaskEditMode(true);
    setTool('eraser');
    setStatusMsg('マスク編集（トーン削り）モードへ切替');
  };

  const handleCheckMoire = async () => {
    const { detectScreentoneMoire } = await import('../../domain/manga/screentone');
    const a = { dpi: doc.dpi || 600, lpi: toneLpi, angleDeg: toneAngle, density: toneDensity, shape: toneShape };
    const b = { dpi: doc.dpi || 600, lpi: toneLpi, angleDeg: toneAngle + 3, density: toneDensity, shape: toneShape };
    const res = detectScreentoneMoire(a, b);
    setStatusMsg(res.warning ? `モアレ警告: ビート ${res.beatFrequencyLpi.toFixed(1)} LPI` : 'モアレなし');
  };

  const handleExpressionColor = async (mode: ExpressionColorMode) => {
    if (!activeLayer?.pixels) return;
    const { applyExpressionColor } = await import('../../domain/workflow/layer-expression');
    const before = activeLayer.pixels.slice();
    const next = applyExpressionColor(activeLayer.pixels, mode);
    activeLayer.pixels.set(next);
    setLayerProps(activeLayer.id, { expressionColor: mode });
    commitEdit(`表現色(${mode})`, activeLayer.id, before);
    recordMacroStep('expressionColor', { mode });
    setStatusMsg(`表現色を ${mode} へ変換`);
  };

  const handleBorderEffect = async () => {
    if (!activeLayer?.pixels) return;
    const { applyBorderEffect } = await import('../../domain/workflow/layer-expression');
    const before = activeLayer.pixels.slice();
    const next = applyBorderEffect(activeLayer.pixels, doc.width, doc.height, borderWidth, primary);
    activeLayer.pixels.set(next);
    setLayerProps(activeLayer.id, { borderEffect: { enabled: true, width: borderWidth, color: primary } });
    commitEdit('境界効果(フチ取り)', activeLayer.id, before);
    setStatusMsg(`境界効果 ${borderWidth}px を適用`);
  };

  const handleSelectFromLayerAlpha = async () => {
    if (!activeLayer?.pixels) return;
    const { createSelectionFromLayerAlpha } = await import('../../domain/workflow/layer-expression');
    const mask = createSelectionFromLayerAlpha(activeLayer.pixels, doc.width, doc.height);
    useStore.setState((s) => ({
      doc: { ...s.doc, selection: { mask, width: s.doc.width, height: s.doc.height } },
      selectionRev: s.selectionRev + 1,
    }));
    setStatusMsg('レイヤーから選択範囲を作成しました');
  };

  // --- Wave 2: Panel Auto-Layout, Balloon, Focus/Speed Lines, Story Editor ---
  const commitPanelVectors = async (vectorData: VectorLayerData, label: string, reuseExisting: boolean) => {
    const { rasterizeVectorLayerWithPressure } = await import('../../vector/pressure-vector');
    const state = useStore.getState();
    if (state.doc !== doc || state.isStroking) throw new Error('ページの状態が変わりました。もう一度お試しください。');
    if (!reuseExisting) {
      state.addVectorLayer(vectorData);
      useStore.setState(({ doc: nextDoc, pageSession, rev }) => {
        const inserted = nextDoc.layers.find((layer) => layer.id === nextDoc.activeLayerId);
        if (pageSession !== state.pageSession || !inserted?.vectorData || doc.layers.some((layer) => layer.id === inserted.id)) {
          throw new Error('コマ枠レイヤーを作成できませんでした。');
        }
        // Insertion owns the history entry and captures the layer's metadata on undo for redo.
        const layers = nextDoc.layers.map((layer) => layer === inserted
          ? { ...layer, name: 'コマ枠', role: 'panel-folder' as const }
          : layer);
        return { doc: { ...nextDoc, layers }, rev: rev + 1 };
      });
      return;
    }
    if (!panelLayer?.pixels || !panelLayer.vectorData || panelLayer.locked) {
      throw new Error('編集できるコマ枠レイヤーがありません。');
    }
    const pixels = rasterizeVectorLayerWithPressure(vectorData, doc.width, doc.height);
    state.setLayerProps(panelLayer.id, { vectorData, pixels });
    state.commitEdit(label, panelLayer.id, panelLayer.pixels, undefined, { vectorData: panelLayer.vectorData });
  };

  const commitPanelsToLayer = async (panels: RectPanel[], label: string, reuseExisting: boolean) => {
    const { rectPanelToPolygon } = await import('../../domain/manga/panel-auto-layout');
    await commitPanelVectors(panelVectors(panels.map((panel) => rectPanelToPolygon(panel))), label, reuseExisting);
  };

  const handleKnifeSplit = async () => {
    const { splitPanelWithKnife } = await import('../../domain/manga/panel-folder');
    const panels = polygonPanels.flatMap((panel) => {
      const { x, y, w, h } = panelBounds(panel);
      const cx = x + w / 2;
      const cy = y + h / 2;
      const dx = knifeDirection === 'vertical' ? 0 : 1;
      const dy = knifeDirection === 'horizontal' ? 0 : 1;
      const pieces = splitPanelWithKnife({ ...panel, borderWidth: panelBorder }, {
        x1: cx, y1: cy, x2: cx + dx, y2: cy + dy, gutterWidth: panelGutter,
      });
      return pieces.length === 2 ? pieces : [panel];
    });
    if (panels.length === polygonPanels.length) {
      setStatusMsg('分割できるコマがありません。コマ間隔や枠線幅を調整してください。');
      return;
    }
    await commitPanelVectors(panelVectors(panels), 'コマのナイフ分割', true);
    setStatusMsg(`ナイフ分割完了 (${polygonPanels.length} → ${panels.length}コマ)`);
  };

  const handleGeneratePanels = async () => {
    const { generatePanelLayout } = await import('../../domain/manga/panel-auto-layout');
    const { width, height } = useStore.getState().doc;
    const panels = generatePanelLayout({
      width,
      height,
      template: panelTemplate,
      gutterX: panelGutter,
      gutterY: panelGutter,
      borderWidth: panelBorder,
    });
    await commitPanelsToLayer(panels, 'コマ枠自動生成', false);
    setStatusMsg(`コマ枠生成完了 (${panelTemplate}: ${panels.length}コマ)`);
  };

  const handleEqualizePanels = async () => {
    if (currentPanels.length < 2) return;
    const { autoEqualizePanels } = await import('../../domain/manga/panel-auto-layout');
    const eq = autoEqualizePanels(currentPanels, panelGutter, panelGutter);
    await commitPanelsToLayer(eq, 'コマ割り均等整列', true);
    setStatusMsg('コマ割りを均等整列しました');
  };

  const handleShiftGutter = async (deltaPx: number) => {
    if (currentPanels.length < 2) return;
    const { adjustSharedGutter } = await import('../../domain/manga/panel-auto-layout');
    const first = currentPanels[0];
    const gutterY = first.y + first.h + panelGutter * 0.5;
    const adjusted = adjustSharedGutter(currentPanels, 'horizontal', gutterY, deltaPx, panelGutter);
    await commitPanelsToLayer(adjusted, 'ガター連動調整', true);
    setStatusMsg(`隣接コマ連動調整 (${deltaPx > 0 ? '+' : ''}${deltaPx}px)`);
  };

  const handleBleedFirstPanel = async () => {
    if (currentPanels.length === 0) return;
    const { extendPanelToBleed } = await import('../../domain/manga/panel-auto-layout');
    const { width, height } = useStore.getState().doc;
    const next = currentPanels.map((p, i) =>
      i === 0 ? extendPanelToBleed(p, width, height, { top: true, left: true, right: true }) : p,
    );
    await commitPanelsToLayer(next, '断ち切り延長', true);
    setStatusMsg('1コマ目を断ち切り端まで延長しました');
  };

  const handleAddBalloon = async () => {
    const { renderBalloonWithText } = await import('./balloon-render');
    const { doc: currentDoc } = useStore.getState();
    if (currentDoc.id !== doc.id) return;
    const { width, height } = currentDoc;
    const spec: BalloonSpec = {
      id: uid('balloon'),
      shape: balloonShape,
      cx: width * 0.5,
      cy: height * 0.42,
      rx: Math.max(24, width * 0.22),
      ry: Math.max(18, height * 0.14),
      tails: [{
        style: balloonTail,
        baseAngleRad: Math.PI / 2,
        baseWidthPx: Math.max(10, width * 0.06),
        tipX: width * 0.5,
        tipY: height * 0.68,
      }],
      fillColor: { r: 255, g: 255, b: 255, a: 255 },
      strokeColor: { r: 0, g: 0, b: 0, a: 255 },
      strokeWidth: 2,
      text: balloonText,
      vertical: balloonVertical,
    };
    const pixels = renderBalloonWithText(spec, width, height, mangaFont);
    addLayer();
    const state = useStore.getState();
    const layer = state.doc.layers.find((l) => l.id === state.doc.activeLayerId);
    if (!layer?.pixels || layer.id === currentDoc.activeLayerId) return;
    state.setLayerProps(layer.id, {
      pixels, balloonData: { ...spec, fontFamily: mangaFont },
      name: `フキダシ(${balloonText.slice(0, 6)})`, role: 'balloon',
    });
    state.commitEdit('フキダシ作成', layer.id, layer.pixels, undefined, {
      balloonData: layer.balloonData, name: layer.name, role: layer.role,
    });
    setStatusMsg('フキダシを作成しました');
  };

  const handleEditBalloon = async (action: 'add' | 'remove' | 'update') => {
    const [{ renderBalloonWithText }, { addBalloonTail, removeBalloonTail }] = await Promise.all([
      import('./balloon-render'), import('../../domain/manga/balloon'),
    ]);
    const state = useStore.getState();
    const layer = state.doc.layers.find((l) => l.id === activeLayer?.id);
    const spec = layer?.balloonData;
    if (!spec || !layer.pixels || layer.locked || state.doc.id !== doc.id || layer.id !== state.doc.activeLayerId) return;
    const update = action === 'update';
    let next: BalloonSpec;
    if (update) {
      next = {
        ...spec, shape: balloonShape, text: balloonText, vertical: balloonVertical,
        tails: spec.tails.length === 1 ? [{ ...spec.tails[0], style: balloonTail }] : spec.tails,
      };
    } else {
      next = action === 'add' ? addBalloonTail(spec, balloonTail) : removeBalloonTail(spec);
    }
    if (next === spec) return;
    const fontFamily = update ? mangaFont : spec.fontFamily;
    const pixels = renderBalloonWithText(next, state.doc.width, state.doc.height, fontFamily);
    const label = action === 'add' ? 'しっぽ追加' : action === 'remove' ? 'しっぽ削除' : 'フキダシ更新';
    state.setLayerProps(layer.id, {
      pixels, balloonData: { ...next, fontFamily }, role: 'balloon',
      name: update ? `フキダシ(${next.text.slice(0, 6)})` : layer.name,
    });
    state.commitEdit(label, layer.id, layer.pixels, undefined, {
      balloonData: layer.balloonData, name: layer.name, role: layer.role,
    });
  };

  const handleGenerateEffectLines = async (kind: 'focus' | 'speed') => {
    const { renderFocusLines, renderSpeedLines } = await import('../../domain/manga/effect-lines');
    addLayer();
    const state = useStore.getState();
    const layer = state.doc.layers.find((l) => l.id === state.doc.activeLayerId);
    if (!layer?.pixels) return;
    const { width, height } = state.doc;
    const before = layer.pixels.slice();
    const rgba = kind === 'focus'
      ? renderFocusLines({
          width,
          height,
          centerX: width * 0.5,
          centerY: height * 0.5,
          innerRadiusPx: Math.min(width, height) * 0.28,
          lineCount: 90,
          maxThicknessPx: 4,
        })
      : renderSpeedLines({ width, height, angleDeg: 0, lineCount: 60, maxThicknessPx: 3 });
    layer.pixels.set(rgba);
    setLayerProps(layer.id, { name: kind === 'focus' ? '集中線' : '流線' });
    commitEdit(kind === 'focus' ? '集中線生成' : '流線生成', layer.id, before);
    setStatusMsg(kind === 'focus' ? '集中線を生成しました' : '流線を生成しました');
  };

  // --- Wave 3: 3D Mannequin Pose -> Software G-Buffer -> LT Line & Tone ---
  const handleRun3dLt = async (outputMode: 'line' | 'tone') => {
    // 読み込みを待つ間に別のドキュメントへ移ったら、何も変更しない。
    const { doc: startDoc, pageSession: startPageSession } = useStore.getState();
    const stale = () => {
      const now = useStore.getState();
      return now.doc.id !== startDoc.id || now.pageSession !== startPageSession;
    };
    const { renderMannequinToGBuffer } = await import('../../domain/scene3d/scene3d-software-gbuffer');
    if (stale()) return;
    const { convertLtRegion } = await import('../../domain/scene3d/lt-conversion');
    if (stale()) return;

    const { width, height } = useStore.getState().doc;
    const scene = poseMannequin(
      applyPhysiqueToMannequin(createDefaultMannequin('mannequin-lt'), physique),
      mannequinPose,
    );

    const gbuf = renderMannequinToGBuffer(scene, width, height, {
      radiusFor: (id) => mannequinBoneRadius(id, physique),
      groundShadow: groundShadowOn,
    });
    if (gbuf.width !== width || gbuf.height !== height) {
      setStatusMsg('3D LT変換: 用紙サイズが大きすぎるため中止しました');
      return;
    }
    const lt = convertLtRegion(gbuf, 0, 0, width, height, { toneLevels: 3 });

    const prevLayerIds = new Set(useStore.getState().doc.layers.map((l) => l.id));
    addLayer();
    const state = useStore.getState();
    const layer = state.doc.layers.find((l) => l.id === state.doc.activeLayerId);
    // 追加に失敗すると選択中の既存レイヤーが返るので、新規でなければ書き込まない。
    if (!layer?.pixels || prevLayerIds.has(layer.id) || layer.pixels.length !== width * height * 4) {
      setStatusMsg('3D LT変換: 新しいレイヤーを追加できなかったため中止しました');
      return;
    }
    const before = layer.pixels.slice();

    if (outputMode === 'line') {
      for (let i = 0; i < lt.lineMask.length; i += 1) {
        if (lt.lineMask[i] === 255) {
          const o = i * 4;
          layer.pixels[o] = 0;
          layer.pixels[o + 1] = 0;
          layer.pixels[o + 2] = 0;
          layer.pixels[o + 3] = 255;
        }
      }
      setLayerProps(layer.id, { name: '3D LT線画', role: 'scene3d' });
      commitEdit('3D LT線画変換', layer.id, before);
      setStatusMsg(`3D LT線画出力 (ベクター線 ${lt.vectorPolylines.length}本)`);
    } else {
      for (let i = 0; i < lt.toneBands.length; i += 1) {
        if (gbuf.objectId[i] === 0) continue;
        const band = lt.toneBands[i];
        const shade = band === 0 ? 70 : band === 1 ? 150 : 225;
        const o = i * 4;
        layer.pixels[o] = shade;
        layer.pixels[o + 1] = shade;
        layer.pixels[o + 2] = shade;
        layer.pixels[o + 3] = 255;
      }
      setLayerProps(layer.id, { name: '3D LTトーン帯', role: 'screentone' });
      commitEdit('3D LTトーン変換', layer.id, before);
      setStatusMsg('3D LTトーン帯を出力しました');
    }
  };

  const handleSoftProofCmyk = async () => {
    if (!activeLayer?.pixels) return;
    const { softProofRgbaBuffer } = await import('../../color/cmyk');
    const before = activeLayer.pixels.slice();
    activeLayer.pixels.set(softProofRgbaBuffer(activeLayer.pixels, { maxTac: 3.0 }));
    commitEdit('CMYKソフトプルーフ', activeLayer.id, before);
    setStatusMsg('CMYK (Japan Color 近似 / TAC 300%) プルーフ適用');
  };

  const canOutputProp = () => {
    const state = useStore.getState();
    return state.doc.id === doc.id && !state.isStroking && !state.quickMaskMode;
  };

  const handleRender3dObjProp = async (imported?: Mesh3D, gltf = false) => {
    if (!canOutputProp()) return;
    const { createBuiltinCubeProp } = await import('../../domain/scene3d/mesh-loader');
    const { renderMeshToGBuffer } = await import('../../domain/scene3d/software-mesh-rasterizer');
    const { convertLtRegion } = await import('../../domain/scene3d/lt-conversion');
    if (!canOutputProp()) return;
    const mesh = imported ?? loadedMesh ?? createBuiltinCubeProp(1.2);
    const { width, height } = useStore.getState().doc;
    const { gbuffer, shadedRgba } = renderMeshToGBuffer(mesh, width, height, {
      yawDeg: objYawDeg,
      pitchDeg: objPitchDeg,
      distanceM: camDistM,
    }, pbrOptions(pbr, groundShadowOn));
    const lt = convertLtRegion(gbuffer, 0, 0, width, height, { toneLevels: 3 });

    if (imported) setLoadedMesh(imported);
    addLayer();
    const state = useStore.getState();
    const layer = state.doc.layers.find((l) => l.id === state.doc.activeLayerId);
    if (!layer?.pixels) return;
    const before = layer.pixels.slice();
    layer.pixels.set(shadedRgba);
    for (let i = 0; i < lt.lineMask.length; i += 1) {
      if (lt.lineMask[i] === 255) {
        const o = i * 4;
        layer.pixels[o] = 0; layer.pixels[o + 1] = 0; layer.pixels[o + 2] = 0; layer.pixels[o + 3] = 255;
      }
    }
    setLayerProps(layer.id, { name: `3D(${mesh.name})`, role: 'scene3d' });
    commitEdit(gltf ? '3D GLB/VRM/glTF陰影+LT出力' : '3Dメッシュ陰影+LT出力', layer.id, before);
    setStatusMsg(gltf ? `3D読込完了 (${mesh.indices.length / 3}面)` : `3Dメッシュ出力 (${mesh.indices.length / 3}面 / 線${lt.vectorPolylines.length}本)`);
  };

  const handleImportObjFile = async () => {
    if (!canOutputProp()) return;
    const { pickFile } = await import('../../io/files');
    const picked = await pickFile('.obj,.gltf,.glb,.vrm');
    if (!picked || !canOutputProp()) return;
    const { parseObjMesh, parseGltfMesh, parseGlbMesh } = await import('../../domain/scene3d/mesh-loader');
    const lower = picked.name.toLowerCase();
    const gltf = /\.(gltf|glb|vrm)$/.test(lower);
    const mesh = !gltf ? parseObjMesh(new TextDecoder().decode(picked.buffer), 'Imported OBJ')
      : lower.endsWith('.gltf') ? parseGltfMesh(new TextDecoder().decode(picked.buffer), picked.name)
      : parseGlbMesh(new Uint8Array(picked.buffer), picked.name);
    await handleRender3dObjProp(mesh, gltf);
  };

  // --- Gap 1: Non-destructive Adjustment Layer & Liquify ---
  const addAdjustmentLayer = (spec: AdjustmentSpec, name: string) => {
    const layer = createAdjustmentLayer(spec.type, spec.opts, name);
    layer.adjustment = spec;
    useStore.setState((s) => ({
      doc: { ...s.doc, layers: [...s.doc.layers, layer], activeLayerId: layer.id },
      rev: s.rev + 1,
    }));
  };

  const handleAddAdjustmentLayer = (kind: 'tone-curve' | 'gradient-map' | 'hue-saturation') => {
    const spec: AdjustmentSpec = kind === 'tone-curve'
      ? { type: kind, curvePoints: [[0, 0], [96, 128], [255, 255]] }
      : kind === 'gradient-map'
        ? {
            type: kind,
            gradientStops: [
              { pos: 0, r: 22, g: 18, b: 56 },
              { pos: 0.55, r: 196, g: 92, b: 120 },
              { pos: 1, r: 255, g: 244, b: 214 },
            ],
          }
        : { type: kind, opts: { hue: 15, saturation: 20 } };
    const name = kind === 'tone-curve' ? 'トーンカーブ補正' : kind === 'gradient-map' ? 'グラデーションマップ' : '色相・彩度補正';
    addAdjustmentLayer(spec, name);
    setStatusMsg(`非破壊・色調補正レイヤーを追加 (${kind})`);
  };

  const handleApplyLiquifyCenter = async () => {
    if (!activeLayer?.pixels) return;
    const { applyLiquifyDab } = await import('../../tools/liquify-ex');
    const before = activeLayer.pixels.slice();
    applyLiquifyDab(activeLayer.pixels, doc.width, doc.height, {
      mode: liquifyMode,
      x: doc.width * 0.5,
      y: doc.height * 0.5,
      dx: 12,
      dy: 0,
      radius: Math.max(16, Math.min(doc.width, doc.height) * 0.25),
      strength: 0.65,
      originalSnapshot: before,
    });
    commitEdit(`ゆがみ(${liquifyMode})`, activeLayer.id, before);
    setStatusMsg(`ゆがみ適用完了 (${liquifyMode})`);
  };

  // --- Gap 2: Load Local Japanese Fonts ---
  const handleLoadLocalFonts = () => refreshSystemFonts(async () => await import('../../platform/browser/font-catalog'));

  const applyPosePreset = (pose: MannequinPose) => {
    const { camDistM, camYawDeg, camPitchDeg, camFovDeg, ...body } = sanitizeMannequinPose(pose);
    setMannequinBodyPose(body);
    setMannequinCamera({ camDistM, camYawDeg, camPitchDeg, camFovDeg });
  };

  const handleApplyAsset = ({ name, category, payload }: AssetItem): boolean => {
    if (category === 'tone') {
      const { lpi, density, angle, shape } = payload;
      if (typeof lpi !== 'number' || lpi < 10 || lpi > 150
        || typeof density !== 'number' || density < 0 || density > 1
        || typeof angle !== 'number' || angle < 0 || angle > 90
        || (shape !== 'circle' && shape !== 'line' && shape !== 'cross' && shape !== 'noise')) return false;
      setToneLpi(lpi);
      setToneDensity(density);
      setToneAngle(angle);
      setToneShape(shape);
      return true;
    }
    if (category === 'gradient') {
      if (!Array.isArray(payload.stops)) return false;
      const gradientStops: GradientMapStop[] = [];
      for (const stop of payload.stops) {
        const { position, color } = stop ?? {};
        if (typeof position !== 'number' || position < 0 || position > 1
          || !Array.isArray(color) || color.length !== 3
          || !color.every((channel) => typeof channel === 'number' && channel >= 0 && channel <= 255)) return false;
        const [r, g, b] = color;
        gradientStops.push({ pos: position, r, g, b });
      }
      if (gradientStops.length < 2) return false;
      addAdjustmentLayer({ type: 'gradient-map', gradientStops }, name);
      return true;
    }
    if (category === 'pose') {
      const { armLeftDeg, armRightDeg, headTiltDeg } = payload;
      if (typeof armLeftDeg !== 'number' || typeof armRightDeg !== 'number' || typeof headTiltDeg !== 'number') return false;
      applyPosePreset({ ...mannequinCamera, armLeftDeg, armRightDeg, headTiltDeg });
      return true;
    }
    return false;
  };

  const setArmPose = (hand: 'handL' | 'handR', degrees: number) => {
    const key = hand === 'handL' ? 'armLeftDeg' : 'armRightDeg';
    setMannequinBodyPose((previous) => {
      const ikTargets = { ...previous.ikTargets };
      delete ikTargets[hand];
      return { ...previous, [key]: degrees, ikTargets };
    });
  };

  const exportAnim = async (mode: 'sequence' | 'bundle' | 'browser') => {
    if (animExport.current) return;
    const controller = new AbortController();
    animExport.current = controller;
    setAnimExportBusy(true);
    setStatusMsg('アニメ書出中…');
    try {
      const { doc: exportDoc, timeline: exportTimeline } = useStore.getState();
      const { frames, currentIndex } = exportTimeline;
      const liveLayers = cloneLayerSnapshots(exportDoc.layers);
      const { width, height, name } = exportDoc;
      const { keyframes, audio } = getAnimSession(exportDoc.id);
      const clip = getAnimAudioClip(audio);
      const rate = ANIM_RATES[animFpsChoice];
      const duration = frameToSeconds(frames.length, rate);
      const [
        { composite }, { encodeTilePng }, { exportAnimationVideo, exportSyncedMovieBundle },
      ] = await Promise.all([
        import('../../core/compositor'), import('../../io/hitbook-codecs'), import('../../io/video'),
      ]);
      const { signal } = controller;
      if (signal.aborted) return;
      let audioPcm: Float32Array | undefined;
      if (clip) audioPcm = renderMixedAudioTimeline([clip], duration);
      else if (insertCueAudio) audioPcm = synthesizeCueAudioTrack(duration, AUDIO_SAMPLE_RATE, [0, duration * 0.5]);
      const request: VideoExportRequest = {
        width, height, rate, totalFrames: frames.length, includeAudio: audioPcm !== undefined, signal,
        requireStrictCfr: mode !== 'browser',
        renderFrame(frameIndex) {
          const layers = frameIndex === currentIndex ? liveLayers : frames[frameIndex].layers;
          const rgba = composite({ ...exportDoc, layers }).data;
          return keyframes.length
            ? applyCameraPoseToRgba(rgba, width, height, evaluateCamera2D(keyframes, frameIndex))
            : rgba;
        },
        encodeFramePng: (rgba, width, height) => encodeTilePng(
          new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength), { width, height, channels: 4 },
        ),
      };
      if (mode === 'bundle') {
        // The bundle's encoder script requires a WAV spanning the timeline.
        const bundlePcm = audioPcm ?? renderMixedAudioTimeline([], duration);
        const result = exportSyncedMovieBundle(request, bundlePcm, AUDIO_SAMPLE_RATE);
        downloadBlob(new Blob([result.archiveBytes as Uint8Array<ArrayBuffer>], { type: 'application/zip' }),
          `${name || 'movie'}-synced-bundle.zip`);
        setStatusMsg(`音声同期動画バンドル書出 (${result.frameCount}コマ + WAV ${result.wavBytes}B)`);
        return;
      }

      const caps = {
        webCodecsVideo: mode === 'browser' && typeof VideoEncoder === 'function',
        webCodecsAudio: mode === 'browser' && request.includeAudio === true && typeof AudioEncoder === 'function',
        mediaRecorder: mode === 'browser' && typeof MediaRecorder === 'function',
      };
      const browserVideo = caps.webCodecsVideo || caps.mediaRecorder ? await import('./anim-ex-browser-video') : undefined;
      const adapter = caps.webCodecsVideo && (!request.includeAudio || caps.webCodecsAudio) && typeof VideoFrame === 'function'
        ? await browserVideo?.createWebCodecsAdapter(request, AUDIO_SAMPLE_RATE) : undefined;
      try {
        const result = await exportAnimationVideo(
          { ...request, recordMedia: browserVideo?.recordBrowserVideo }, caps, adapter, audioPcm, AUDIO_SAMPLE_RATE,
        );
        if (signal.aborted) return;
        if (!result.archiveBytes?.byteLength) throw new Error('書出データが空です');
        const mimeType = result.mimeType ?? (result.path === 'png-sequence-zip' ? 'application/zip' : 'video/webm');
        const extension = mimeType === 'application/zip' ? 'zip' : mimeType.startsWith('video/mp4') ? 'mp4' : 'webm';
        const suffix = mode === 'sequence' ? '-sequence' : '';
        downloadBlob(new Blob([result.archiveBytes as Uint8Array<ArrayBuffer>], { type: mimeType }),
          `${name || 'anim'}${suffix}.${extension}`);
        const label = mode === 'sequence' ? 'アニメ連番ZIP64' : 'ブラウザ動画';
        setStatusMsg(`${label}書出完了 (${result.path} / ${result.frameCount}コマ${result.warning ? ` / ${result.warning}` : ''})`);
      } finally {
        await adapter?.dispose();
      }
    } catch (error) {
      if (!controller.signal.aborted) setStatusMsg(`アニメ書出失敗: ${String(error)}`);
    } finally {
      animExport.current = undefined;
      if (!controller.signal.aborted) setAnimExportBusy(false);
    }
  };

  const handleExportAnimSequence = () => exportAnim('sequence');
  const handleExportSyncedMovieBundle = () => exportAnim('bundle');
  const handleExportBrowserVideo = () => exportAnim('browser');

  // --- Wave 4: Auto Action & Timelapse Export ---
  const handleToggleActionRecord = () => {
    if (!isRecordingAction) {
      actionStepsRef.current = [];
      setIsRecordingAction(true);
      setStatusMsg('オートアクション記録中…');
    } else {
      const nextSet: AutoActionSet = {
        version: 1,
        id: `action-${Date.now()}`,
        name: `アクション ${savedActions.length + 1}`,
        steps: [...actionStepsRef.current],
      };
      setSavedActions((prev) => [...prev, nextSet]);
      setIsRecordingAction(false);
      setStatusMsg(`オートアクション保存 (${nextSet.steps.length}ステップ)`);
    }
  };

  const handlePlayAction = async (set: AutoActionSet) => {
    const { playAutoAction } = await import('../../domain/workflow/auto-action');
    const count = await playAutoAction(set, async (action, params) => {
      if (action === 'applyScreentone') await handleApplyScreentone();
      else if (action === 'fillUnfilled') await handleFillUnfilled();
      else if (action === 'expressionColor' && params?.mode) {
        await handleExpressionColor(params.mode as ExpressionColorMode);
      }
    });
    setStatusMsg(`オートアクション再生完了 (${count}ステップ)`);
  };

  const handleExportTimelapse = async () => {
    const rec = timelapseRef.current;
    if (timelapseExportPending.current || !rec || rec.frameCount === 0) return;
    timelapseExportPending.current = true;
    setTimelapseExporting(true);
    try {
      const frames = rec.getFrames().slice();
      const fps = timelapseFps;
      const baseName = doc.name || 'timelapse';
      const [{ downloadBlob }, { encodeTimelapseGif, encodeTimelapsePngZip, normalizeTimelapseFrames }] = await Promise.all([
        import('../../io/files'),
        import('../../io/timelapse-export'),
      ]);

      const writePngZip = (reason?: string) => {
        const zip = encodeTimelapsePngZip(frames, fps);
        downloadBlob(new Blob([zip as Uint8Array<ArrayBuffer>], { type: 'application/zip' }), `${baseName}.zip`);
        setStatusMsg(
          `タイムラプスPNG連番ZIP64書出完了 (${frames.length}フレーム${reason ? ` / ${reason}` : ''})`,
        );
      };

      if (timelapseFormat === 'gif') {
        const gif = encodeTimelapseGif(frames, fps);
        downloadBlob(new Blob([gif as Uint8Array<ArrayBuffer>], { type: 'image/gif' }), `${baseName}.gif`);
        setStatusMsg(`タイムラプスGIF書出完了 (${frames.length}フレーム / ${fps}fps)`);
        return;
      }
      if (timelapseFormat === 'png-zip') {
        writePngZip();
        return;
      }

      const webCodecsVideo = typeof VideoEncoder === 'function';
      const mediaRecorder = typeof MediaRecorder === 'function';
      if (!webCodecsVideo && !mediaRecorder) {
        writePngZip('WebCodecs/MediaRecorder非対応');
        return;
      }

      const browserVideo = await import('./anim-ex-browser-video').catch(() => undefined);
      if (!browserVideo) {
        writePngZip('動画エンコーダ利用不可');
        return;
      }
      const { width, height, frames: normalized } = normalizeTimelapseFrames(frames);
      const frameCount = normalized.length;
      const request: VideoExportRequest = {
        width,
        height,
        rate: { num: fps, den: 1 },
        totalFrames: frameCount,
        includeAudio: false,
        requireStrictCfr: false,
        renderFrame: (frameIndex) => normalized[frameIndex],
      };
      let video: { bytes: Uint8Array; mimeType: string; path: VideoExportPath } | undefined;
      if (webCodecsVideo) {
        try {
          const { exportAnimationVideo } = await import('../../io/video');
          const adapter = await browserVideo.createWebCodecsAdapter(request, AUDIO_SAMPLE_RATE);
          if (adapter) {
            try {
              const result = await exportAnimationVideo(request, {
                webCodecsVideo: true,
                webCodecsAudio: false,
                mediaRecorder: false,
              }, adapter);
              if (result.archiveBytes?.byteLength) {
                video = { bytes: result.archiveBytes, mimeType: result.mimeType ?? 'video/webm', path: result.path };
              }
            } finally {
              await adapter.dispose();
            }
          }
        } catch {
          // If WebCodecs did not produce a usable video, continue with MediaRecorder.
        }
      }
      if (!video && mediaRecorder) {
        try {
          const recording = await browserVideo.recordBrowserVideo(request, undefined, AUDIO_SAMPLE_RATE);
          if (recording?.bytes.byteLength) video = { ...recording, path: 'mediarecorder-vfr' };
        } catch {
          // Continue with the PNG sequence if recording fails.
        }
      }
      if (!video) {
        writePngZip('動画エンコード利用不可');
        return;
      }
      const { bytes, mimeType, path } = video;
      const extension = mimeType.startsWith('video/mp4') ? 'mp4' : 'webm';
      downloadBlob(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType }), `${baseName}.${extension}`);
      setStatusMsg(`タイムラプス動画書出完了 (${path} / ${frameCount}コマ)`);
    } finally {
      timelapseExportPending.current = false;
      setTimelapseExporting(false);
    }
  };

  // --- Sub View Reference Image & Click-to-Eyedropper ---
  const showSubViewReference = (reference: SubViewReference) => {
    const canvas = subViewCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(reference.canvas, 0, 0, canvas.width, canvas.height);
    }
    setActiveSubViewId(reference.id);
    setSubViewLoaded(true);
  };

  const addSubViewReference = (reference: SubViewReference) => {
    setSubViewReferences((previous) => [...previous, reference]);
    showSubViewReference(reference);
  };

  const handleDrawDemoSubView = () => {
    const source = document.createElement('canvas');
    source.width = 160;
    source.height = 96;
    const ctx = source.getContext('2d');
    if (!ctx) return;
    const palette = ['#e63946', '#f4a261', '#e9c46a', '#2a9d8f', '#457b9d', '#1d3557', '#ffcdb2', '#b5838d'];
    const cellW = source.width / 4;
    const cellH = source.height / 2;
    palette.forEach((hex, idx) => {
      ctx.fillStyle = hex;
      ctx.fillRect((idx % 4) * cellW, Math.floor(idx / 4) * cellH, cellW, cellH);
    });
    const index = subViewReferences.length + 1;
    addSubViewReference({ id: uid('subref'), name: `参照色票 ${index}`, canvas: source });
    setStatusMsg('サブビュー: テスト参照パレット表示 (クリックでスポイト)');
  };

  const handleLoadSubViewImage = async () => {
    const { pickFile } = await import('../../io/files');
    const picked = await pickFile('image/*');
    if (!picked) return;
    const blob = new Blob([picked.buffer]);
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const source = document.createElement('canvas');
      source.width = 160;
      source.height = 96;
      const ctx = source.getContext('2d');
      if (ctx) {
        ctx.clearRect(0, 0, source.width, source.height);
        ctx.drawImage(img, 0, 0, source.width, source.height);
        addSubViewReference({ id: uid('subref'), name: picked.name, canvas: source });
        setStatusMsg(`サブビュー読込: ${picked.name}`);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      setStatusMsg('サブビュー画像を読み込めませんでした。別の画像をお試しください。');
    };
    img.src = url;
  };

  const handleSelectSubViewReference = (reference: SubViewReference) => {
    showSubViewReference(reference);
    setStatusMsg(`サブビュー切替: ${reference.name}`);
  };

  const changeSubViewZoom = (delta: number) => {
    setSubViewZoom((current) => Math.min(4, Math.max(0.5, Math.round((current + delta) * 100) / 100)));
  };

  const resetSubViewTransform = () => {
    setSubViewZoom(1);
    setSubViewFlipX(false);
    setSubViewPanX(0);
    setSubViewPanY(0);
  };

  const handleSubViewPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    subViewDragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      panX: subViewPanX,
      panY: subViewPanY,
      moved: false,
    };
    subViewSuppressClickRef.current = false;
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handleSubViewPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = subViewDragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    drag.moved = true;
    setSubViewPanX(drag.panX + dx);
    setSubViewPanY(drag.panY + dy);
  };

  const handleSubViewPointerUp = () => {
    const drag = subViewDragRef.current;
    if (drag?.moved) subViewSuppressClickRef.current = true;
    subViewDragRef.current = null;
  };

  const handleSubViewPick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (subViewSuppressClickRef.current) {
      subViewSuppressClickRef.current = false;
      return;
    }
    const canvas = subViewCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || typeof ctx.getImageData !== 'function') return;
    // The transformed canvas rect already includes pan and zoom, but not axis direction.
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dx = subViewFlipX ? rect.right - e.clientX : e.clientX - rect.left;
    const dy = e.clientY - rect.top;
    const x = Math.max(0, Math.min(canvas.width - 1, Math.floor(dx * canvas.width / rect.width)));
    const y = Math.max(0, Math.min(canvas.height - 1, Math.floor(dy * canvas.height / rect.height)));
    const px = ctx.getImageData(x, y, 1, 1).data;
    if (px[3] === 0) return;
    setPrimary({ r: px[0], g: px[1], b: px[2], a: 255 });
    setStatusMsg(`サブビュースポイト: rgb(${px[0]}, ${px[1]}, ${px[2]})`);
  };

  const handleMergeSpread = async () => {
    const pageSession = useStore.getState().pageSession;
    const spreadModule = await import('../../domain/manga/spread');
    const { composite } = await import('../../core/compositor');
    const state = useStore.getState();
    if (state.pageSession !== pageSession || state.isStroking) throw new Error('ページの状態が変わりました。もう一度お試しください。');
    const book = state.project;
    const pages = adjacentPair(state.doc, book.pages);
    if (!pages) throw new Error('隣接するページがありません。');
    const [first, second] = pages;
    const spec = { id: uid('spread'), binding, gutterMm, firstPage: printPage(first), secondPage: printPage(second) };
    assertValidSpreadSize(spreadModule, spec);
    const { widthPx, heightPx, spreadDpi, pixels } = spreadModule.mergePagesToSpread(spec, composite(first).data, composite(second).data);
    const spread = rasterPage(`${first.name}・${second.name}（見開き）`, widthPx, heightPx, spreadDpi, pixels);
    spreadRecords.set(`${book.id}:${spread.id}`, { spec, width: spread.width, height: spread.height, dpi: spread.dpi });
    useStore.setState({ project: { ...book, pages: [...book.pages, spread] } });
    state.selectPage(spread.id);
    setStatusMsg('見開きを作品の末尾に追加しました。');
  };

  const handleSplitSpread = async () => {
    const pageSession = useStore.getState().pageSession;
    const { splitSpreadToPages } = await import('../../domain/manga/spread');
    const { composite } = await import('../../core/compositor');
    const state = useStore.getState();
    if (state.pageSession !== pageSession || state.isStroking) throw new Error('ページの状態が変わりました。もう一度お試しください。');
    const { doc: spread, project: book } = state;
    if (spread.width < 2) throw new Error('幅が2px以上のページを選択してください。');
    const pageSpec = printPage(spread);
    const saved = spreadRecords.get(`${book.id}:${spread.id}`);
    let spec: SpreadSpec;
    if (saved) {
      if (saved.width !== spread.width || saved.height !== spread.height || saved.dpi !== spread.dpi) {
        throw new Error('見開きの寸法が変わりました。結合時の寸法に戻してください。');
      }
      spec = saved.spec;
    } else {
      if (spread.width <= spread.height) throw new Error('横長のページを選択してください。');
      const leftWidth = Math.floor(spread.width / 2);
      const firstWidth = binding === 'rtl' ? spread.width - leftWidth : leftWidth;
      spec = {
        id: spread.id, binding, gutterMm: 0,
        firstPage: { ...pageSpec, pageId: uid('page'), widthPx: firstWidth },
        secondPage: { ...pageSpec, pageId: uid('page'), widthPx: spread.width - firstWidth },
      };
    }
    const { firstPixels, secondPixels } = splitSpreadToPages({
      spec, spreadDpi: pageSpec.dpi, widthPx: spread.width, heightPx: spread.height, pixels: composite(spread).data,
    });
    const firstName = book.pages.find((page) => page.id === spec.firstPage.pageId)?.name ?? `${spread.name}（1P）`;
    const secondName = book.pages.find((page) => page.id === spec.secondPage.pageId)?.name ?? `${spread.name}（2P）`;
    const first = rasterPage(firstName, spec.firstPage.widthPx, spec.firstPage.heightPx, spec.firstPage.dpi, firstPixels);
    const second = rasterPage(secondName, spec.secondPage.widthPx, spec.secondPage.heightPx, spec.secondPage.dpi, secondPixels);
    useStore.setState({ project: { ...book, pages: [...book.pages, first, second] } });
    state.selectPage(first.id);
    setStatusMsg('見開きを読順の2ページに分割し、作品の末尾に追加しました。元のページは保持しました。');
  };

  // --- Book / PDF Actions (Rust/Tauri Native Save + Web Fallback) ---
  const handleSaveHitbook = async () => {
    try {
      const { serializeHitbook } = await import('../../io/hitbook');
      const { downloadBlob } = await import('../../io/files');
      const { isTauriDesktop, getDefaultProjectsDirNative, saveBinaryFileNative } = await import('../../platform/browser/tauri-bridge');
      const { archive, uniqueChunkCount } = serializeHitbook(project, { revision: Date.now() });
      const fileName = `${project.name || 'book'}.hitbook`;
      if (isTauriDesktop()) {
        const dir = await getDefaultProjectsDirNative();
        if (dir) {
          const savedPath = `${dir}/${fileName}`;
          const bytes = await saveBinaryFileNative(savedPath, archive);
          setStatusMsg(`Rust保存完了: ${fileName} (${bytes} B / ${uniqueChunkCount}タイル)`);
          return;
        }
      }
      downloadBlob(new Blob([archive.buffer as ArrayBuffer], { type: 'application/octet-stream' }), fileName);
      setStatusMsg(`.hitbook 保存完了 (${uniqueChunkCount} タイル)`);
    } catch (err) {
      setStatusMsg(`保存エラー: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExportPdf = async () => {
    const { project: book, softProof: { profileId } } = useStore.getState();
    const { exportStreamingPdf } = await import('../../io/pdf');
    const { composite } = await import('../../core/compositor');
    const { downloadBlob } = await import('../../io/files');
    const { isTauriDesktop, getDefaultProjectsDirNative, saveBinaryFileNative } = await import('../../platform/browser/tauri-bridge');
    const spreadModule = spreadPdfMode ? await import('../../domain/manga/spread') : null;
    type PdfRaster = { widthPx: number; heightPx: number; dpi: number; pixels: Uint8ClampedArray };
    let cached: { pageId: string; raster: PdfRaster } | undefined;
    const step = spreadModule ? 2 : 1;
    const sources = book.pages.filter((_, index) => index % step === 0).map((first, index) => {
      const second = step === 2 ? book.pages[index * step + 1] : undefined;
      const id = first.id;
      const rasterize = (): PdfRaster => {
        if (spreadModule && second) {
          const spec = { id, binding, gutterMm, firstPage: printPage(first), secondPage: printPage(second) };
          assertValidSpreadSize(spreadModule, spec);
          const spread = spreadModule.mergePagesToSpread(spec, composite(first).data, composite(second).data);
          return { ...spread, dpi: spread.spreadDpi };
        }
        return { ...printPage(first), pixels: composite(first).data };
      };
      // The writer visits each source in order. Hold only the current raster across bands.
      const getRaster = () => {
        if (cached?.pageId !== id) {
          cached = undefined;
          cached = { pageId: id, raster: rasterize() };
        }
        return cached.raster;
      };
      return {
        id,
        get widthPx() { return getRaster().widthPx; },
        get heightPx() { return getRaster().heightPx; },
        get dpi() { return getRaster().dpi; },
        bleedMm,
        includeCropMarks,
        renderBand: (y0: number, rows: number) => {
          const { pixels, widthPx } = getRaster();
          return pixels.subarray(y0 * widthPx * 4, (y0 + rows) * widthPx * 4);
        },
      };
    });
    const res = exportStreamingPdf(sources, cmykPdfMode && profileId !== 'JapanColor2001Coated'
      ? { colorSpace: 'cmyk', profile: profileId }
      : { colorSpace: cmykPdfMode ? 'cmyk' : 'rgb', maxTac: 3.0 });
    cached = undefined;
    const fileName = `${book.name || 'manga'}${cmykPdfMode ? '-cmyk' : ''}.pdf`;
    if (isTauriDesktop()) {
      const dir = await getDefaultProjectsDirNative();
      if (dir) {
        const bytes = await saveBinaryFileNative(`${dir}/${fileName}`, res.bytes);
        setStatusMsg(`Rust PDF書出完了: ${fileName} (${res.pageCount}P / ${bytes} B)`);
        return;
      }
    }
    downloadBlob(new Blob([res.bytes.buffer as ArrayBuffer], { type: 'application/pdf' }), fileName);
    setStatusMsg(`PDF 書出完了 (${res.pageCount}P / ${cmykPdfMode ? 'DeviceCMYK' : 'DeviceRGB'})`);
  };

  const mixGrid = useMemo(() => {
    const out: RGBA[] = [];
    for (let i = 0; i < 9; i += 1) {
      const t = i / 8;
      out.push({
        r: Math.round(primary.r + (secondary.r - primary.r) * t),
        g: Math.round(primary.g + (secondary.g - primary.g) * t),
        b: Math.round(primary.b + (secondary.b - primary.b) * t),
        a: 255,
      });
    }
    return out;
  }, [primary, secondary]);

  return (
    <aside className="ex-dock" aria-label="EX Studio Dock">
      {onClose && (
        <button type="button" ref={closeRef} className="ex-dock-close" aria-label="EX Studio を閉じる" onClick={onClose}>×</button>
      )}
      <div className="ex-dock-tabs" role="tablist" aria-label="EX Palettes">
        {EX_PALETTES.map((p) => (
          <button
            key={p.id}
            type="button"
            role="tab"
            className="ex-dock-tab"
            aria-selected={activeTab === p.id}
            onClick={() => {
              if (p.id !== activeTab) setStatusMsg('');
              setActiveTab(p.id);
            }}
          >
            {p.label}
          </button>
        ))}
      </div>

      <div className="ex-dock-body">
        {activeTab === 'property' && (
          <>
            <div className="ex-card">
              <h4>ツールプロパティ (補正・水彩)</h4>
              <label className="ex-row">
                <span>手ブレ補正</span>
                <span className="tabular-nums">{Math.round(brush.stabilizer ?? 0)}</span>
              </label>
              <input
                type="range"
                aria-label="手ブレ補正"
                min={0}
                max={100}
                step={1}
                value={brush.stabilizer ?? 0}
                onChange={(e) => setBrush({ stabilizer: Number(e.target.value) })}
              />
              <label className="ex-row">
                <span>後補正 (ベジェ)</span>
                <span className="tabular-nums">{Math.round(brush.postCorrection ?? 0)}</span>
              </label>
              <input
                type="range"
                aria-label="後補正"
                min={0}
                max={100}
                step={1}
                value={brush.postCorrection ?? 0}
                onChange={(e) => setBrush({ postCorrection: Number(e.target.value) })}
              />
              <PressureCurveEditor />
              <label className="ex-row">
                <span>水彩混色</span>
                <input
                  type="checkbox"
                  aria-label="水彩混色"
                  checked={brush.waterColor === true}
                  onChange={(e) => setBrush({ waterColor: e.target.checked ? true : undefined })}
                />
              </label>
              <WatercolorControls />
            </div>

            <div className="ex-card">
              <h4>スマート着彩 (バケツ直結)</h4>
              <label className="ex-row">
                <span>スマート塗り有効</span>
                <input type="checkbox" aria-label="スマート塗り有効" checked={smartFillOn} onChange={(e) => setSmartFillOn(e.target.checked)} />
              </label>
              {activeLayer && (
                <label className="ex-row">
                  <span>参照レイヤーに設定</span>
                  <input
                    type="checkbox"
                    aria-label="参照レイヤー"
                    checked={Boolean(activeLayer.isReference)}
                    onChange={(e) => setLayerProps(activeLayer.id, { isReference: e.target.checked })}
                  />
                </label>
              )}
              <label className="ex-row">
                <span>隙間閉じ (px)</span>
                <input type="number" aria-label="隙間閉じ" className="tabular-nums" min={0} max={20} value={gapClosePx} onChange={(e) => setGapClosePx(Number(e.target.value))} />
              </label>
              <label className="ex-row">
                <span>領域拡縮 (px)</span>
                <input type="number" aria-label="領域拡縮" className="tabular-nums" min={-10} max={10} value={areaScalingPx} onChange={(e) => setAreaScalingPx(Number(e.target.value))} />
              </label>
              <button type="button" className="ex-btn" onClick={() => reportRejection(handleFillUnfilled())}>塗り残し部分に塗る</button>
            </div>
          </>
        )}

        {activeTab === 'tool' && (
          <>
            <div className="ex-card">
              <h4>ベクター消しゴム & パース定規</h4>
              <label className="ex-row">
                <span>ベクター消去モード</span>
                <select aria-label="ベクター消去モード" value={vectorEraserMode} onChange={(e) => setVectorEraserMode(e.target.value as VectorEraserMode)}>
                  <option value="intersection">交点まで消去</option>
                  <option value="touched">触れた部分</option>
                  <option value="whole">線全体</option>
                </select>
              </label>
              <label className="ex-row">
                <span>パース定規スナップ</span>
                <input
                  type="checkbox"
                  aria-label="パース定規スナップ"
                  checked={perspSnapOn}
                  onChange={(e) => setPerspSnapOn(e.target.checked)}
                />
              </label>
              <div className="ex-row">
                <button type="button" className="ex-btn" onClick={() => reportRejection(handleVectorWidthAdjust('thicken'))}>線幅＋</button>
                <button type="button" className="ex-btn" onClick={() => reportRejection(handleVectorWidthAdjust('narrow'))}>線幅−</button>
              </div>
            </div>

            {ready && <SpecialCard mod={specialMod.current!} placing={placing} place={spec => {
              if (placing) placement.current = undefined;
              else {
                useStore.getState().setSpecialRulerEnabled(true, spec);
                placement.current = useStore.getState().specialRuler;
              }
              setPlacing(!placing);
            }} />}

            <div className="ex-card">
              <h4>ゆがみ (Liquify) ツール</h4>
              <label className="ex-row">
                <span>モード</span>
                <select
                  aria-label="ゆがみモード"
                  value={liquifyMode}
                  onChange={(e) => setLiquifyMode(e.target.value as typeof liquifyMode)}
                >
                  <option value="push">押す (Push)</option>
                  <option value="bloat">膨らませる (Bloat)</option>
                  <option value="pinch">つまむ (Pinch)</option>
                  <option value="twirl-cw">右回転 (Twirl CW)</option>
                  <option value="twirl-ccw">左回転 (Twirl CCW)</option>
                  <option value="reconstruct">復元 (Reconstruct)</option>
                </select>
              </label>
              <button type="button" className="ex-btn" onClick={() => reportRejection(handleApplyLiquifyCenter())}>ゆがみ適用</button>
            </div>
            <LiquifyLiveControls />
          </>
        )}

        {activeTab === 'layer-prop' && (
          <>
            <div className="ex-card">
              <h4>スクリーントーン (貼付・削り・モアレ)</h4>
              <label className="ex-row">
                <span>網形状</span>
                <select
                  aria-label="網形状"
                  value={toneShape}
                  onChange={(e) => setToneShape(e.target.value as ScreentoneShape)}
                >
                  <option value="circle">円 (丸網)</option>
                  <option value="line">線 (万線)</option>
                  <option value="cross">クロス</option>
                  <option value="noise">砂目ノイズ</option>
                </select>
              </label>
              <label className="ex-row">
                <span>線数 (LPI)</span>
                <input type="number" aria-label="線数" className="tabular-nums" value={toneLpi} min={10} max={150} onChange={(e) => setToneLpi(Number(e.target.value))} />
              </label>
              <label className="ex-row">
                <span>角度 (°)</span>
                <input type="number" aria-label="角度" className="tabular-nums" value={toneAngle} min={0} max={90} onChange={(e) => setToneAngle(Number(e.target.value))} />
              </label>
              <label className="ex-row">
                <span>濃度 ({Math.round(toneDensity * 100)}%)</span>
                <input type="range" aria-label="トーン濃度" min={0} max={1} step={0.05} value={toneDensity} onChange={(e) => setToneDensity(Number(e.target.value))} />
              </label>
              <button type="button" className="ex-btn primary" onClick={() => reportRejection(handleApplyScreentone())}>トーンを貼る</button>
              <div className="ex-row">
                <button type="button" className="ex-btn" onClick={handleScrapeTone}>トーン削り (マスク)</button>
                <button type="button" className="ex-btn" onClick={() => reportRejection(handleCheckMoire())}>モアレ検査</button>
              </div>
            </div>

            <div className="ex-card">
              <h4>表現色・境界効果・選択範囲</h4>
              <div className="ex-row">
                <button type="button" className="ex-btn" onClick={() => reportRejection(handleExpressionColor('gray'))}>グレー</button>
                <button type="button" className="ex-btn" onClick={() => reportRejection(handleExpressionColor('monochrome'))}>モノクロ</button>
              </div>
              <label className="ex-row">
                <span>フチ幅 (px)</span>
                <input type="number" className="tabular-nums" min={1} max={24} value={borderWidth} onChange={(e) => setBorderWidth(Number(e.target.value))} />
              </label>
              <div className="ex-row">
                <button type="button" className="ex-btn" onClick={() => reportRejection(handleBorderEffect())}>境界効果</button>
                <button type="button" className="ex-btn" onClick={() => reportRejection(handleSelectFromLayerAlpha())}>αから選択</button>
              </div>
            </div>

            <div className="ex-card">
              <h4>非破壊・色調補正レイヤー</h4>
              <div className="ex-row">
                <button type="button" className="ex-btn" onClick={() => handleAddAdjustmentLayer('tone-curve')}>トーンカーブ</button>
                <button type="button" className="ex-btn" onClick={() => handleAddAdjustmentLayer('gradient-map')}>グラデマップ</button>
              </div>
              <button type="button" className="ex-btn" onClick={() => handleAddAdjustmentLayer('hue-saturation')}>色相・彩度補正</button>
            </div>

            <PuppetWarpPanel />
          </>
        )}

        {activeTab === 'layers' && activeLayer && (
          <div className="ex-card">
            <h4>全28合成モード + 通過</h4>
            <select
              aria-label="EX Blend Mode"
              value={activeLayer.blendMode}
              onChange={(e) => setLayerProps(activeLayer.id, { blendMode: e.target.value as BlendMode })}
            >
              {BLEND_MODES.map((m) => (
                <option key={m} value={m}>{blendLabel(m)}</option>
              ))}
            </select>
          </div>
        )}

        {activeTab === 'color' && (
          <>
            <div className="ex-card">
              <h4>混色パレット & カラーヒストリー</h4>
              <div className="ex-mix-grid">
                {mixGrid.map((c, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className="ex-color-cell"
                    aria-label={`混色 ${idx + 1}`}
                    style={{ height: 18, border: '1px solid var(--studio-border)', background: `rgb(${c.r},${c.g},${c.b})`, cursor: 'pointer' }}
                    onClick={() => setPrimary(c)}
                  />
                ))}
              </div>
              <div className="ex-status">履歴 ({colorHistory.length}色)</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
                {colorHistory.map((c, i) => (
                  <button
                    key={i}
                    type="button"
                    className="ex-color-cell"
                    style={{ width: 16, height: 16, border: '1px solid var(--studio-border)', background: `rgb(${c.r},${c.g},${c.b})`, cursor: 'pointer' }}
                    onClick={() => setPrimary(c)}
                  />
                ))}
              </div>
            </div>

            <div className="ex-card">
              <h4>サブビュー (参照画像スポイト)</h4>
              <div
                style={{
                  boxSizing: 'content-box',
                  position: 'relative',
                  width: '100%',
                  height: 96,
                  overflow: 'hidden',
                  background: 'var(--studio-bg)',
                  border: '1px solid var(--studio-border)',
                }}
              >
                <canvas
                  ref={subViewCanvasRef}
                  width={160}
                  height={96}
                  aria-label="サブビュー参照画像"
                  onClick={handleSubViewPick}
                  onPointerDown={handleSubViewPointerDown}
                  onPointerMove={handleSubViewPointerMove}
                  onPointerUp={handleSubViewPointerUp}
                  onPointerCancel={handleSubViewPointerUp}
                  style={{
                    width: '100%',
                    height: 96,
                    cursor: subViewLoaded ? 'crosshair' : 'default',
                    display: 'block',
                    transform: `translate(${subViewPanX}px, ${subViewPanY}px) scale(${subViewZoom * (subViewFlipX ? -1 : 1)}, ${subViewZoom})`,
                    transformOrigin: 'center',
                    touchAction: 'none',
                  }}
                />
              </div>
              <div className="ex-row">
                <button type="button" className="ex-btn" title="縮小" onClick={() => changeSubViewZoom(-0.25)}>-</button>
                <span className="ex-status tabular-nums">ズーム: {Math.round(subViewZoom * 100)}%</span>
                <button type="button" className="ex-btn" title="拡大" onClick={() => changeSubViewZoom(0.25)}>+</button>
                <button type="button" className="ex-btn" title="表示リセット" onClick={resetSubViewTransform}>リセット</button>
              </div>
              <div className="ex-row">
                <button
                  type="button"
                  className={subViewFlipX ? 'ex-btn primary' : 'ex-btn'}
                  aria-pressed={subViewFlipX}
                  onClick={() => setSubViewFlipX((value) => !value)}
                >
                  左右反転
                </button>
                <button type="button" className="ex-btn" onClick={() => reportRejection(handleLoadSubViewImage())}>画像読込</button>
                <button type="button" className="ex-btn" onClick={handleDrawDemoSubView}>参照色票</button>
              </div>
              {subViewReferences.length > 0 && (
                <div className="ex-row" style={{ flexWrap: 'wrap', gap: 4 }}>
                  {subViewReferences.map((reference) => (
                    <button
                      key={reference.id}
                      type="button"
                      className={activeSubViewId === reference.id ? 'ex-btn primary' : 'ex-btn'}
                      aria-pressed={activeSubViewId === reference.id}
                      onClick={() => handleSelectSubViewReference(reference)}
                    >
                      {reference.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {activeTab === 'subview' && (
          <>
            <LazyPart fallback={<div className="ex-status" >3Dプリミティブを読み込み中</div>}>
              <Scene3dPropsPanel key={doc.id} pbr={pbr} onPbrChange={setPbr} onStatus={setStatusMsg} />
            </LazyPart>
            <div className="ex-card">
              <h4>3D デッサン人形ポーズ → LT 変換</h4>
              <MannequinBodyPicker
                physique={physique}
                pose={mannequinPose}
                groundShadow={groundShadowOn}
                onChange={setPhysique}
                onStatus={setStatusMsg}
                onIkTargetsChange={setIkTargets}
                onCameraChange={setMannequinCamera}
              >
              <div className="ex-row">
                <button type="button" className="ex-btn primary" onClick={() => reportRejection(handleRun3dLt('line'))}>LT線画出力</button>
                <button type="button" className="ex-btn" onClick={() => reportRejection(handleRun3dLt('tone'))}>LTトーン出力</button>
              </div>
              </MannequinBodyPicker>
              <MannequinCameraControls
                camera={mannequinCamera}
                onCameraChange={setMannequinCamera}
                onSyncPerspectiveRuler={syncPerspectiveRuler}
              >
                <label className="ex-row ex-row-value">
                  <span>カメラ距離</span>
                  <input
                    type="range"
                    aria-label="3Dカメラ距離"
                    aria-valuetext={cameraDistanceText}
                    {...MANNEQUIN_CAMERA_LIMITS.camDistM}
                    step={0.1}
                    value={camDistM}
                    onChange={(event) => {
                      const camDistM = Number(event.currentTarget.value);
                      setMannequinCamera((previous) => ({ ...previous, camDistM }));
                    }}
                  />
                  <span className="tabular-nums">{cameraDistanceText}</span>
                </label>
              </MannequinCameraControls>
              <MannequinPosePresets pose={mannequinPose} onApply={applyPosePreset} onStatus={setStatusMsg} />
              <MannequinJointRigControls pose={mannequinPose} onChange={applyPosePreset} />
              <label className="ex-row">
                <span>左腕 ({armLeftDeg}°)</span>
                <input type="range" aria-label="3D左腕" min={-90} max={90} value={armLeftDeg} onChange={(e) => setArmPose('handL', Number(e.target.value))} />
              </label>
              <label className="ex-row">
                <span>右腕 ({armRightDeg}°)</span>
                <input type="range" aria-label="3D右腕" min={-90} max={90} value={armRightDeg} onChange={(e) => setArmPose('handR', Number(e.target.value))} />
              </label>
              <label className="ex-row">
                <span>頭傾き ({headTiltDeg}°)</span>
                <input type="range" aria-label="3D頭傾き" min={-45} max={45} value={headTiltDeg} onChange={(e) => {
                  const headTiltDeg = Number(e.target.value);
                  setMannequinBodyPose((previous) => ({ ...previous, headTiltDeg }));
                }} />
              </label>
              <label className="ex-row">
                <span>頭身 ({physique.headScale.toFixed(2)}×)</span>
                <input type="range" aria-label="3D頭身" min={0.6} max={1.6} step={0.01} value={physique.headScale} onChange={(e) => { const headScale = Number(e.target.value); setPhysique((p) => ({ ...p, headScale })); }} />
              </label>
              <label className="ex-row">
                <span>肩幅 ({physique.shoulderWidth.toFixed(2)}×)</span>
                <input type="range" aria-label="3D肩幅" min={0.7} max={1.5} step={0.01} value={physique.shoulderWidth} onChange={(e) => { const shoulderWidth = Number(e.target.value); setPhysique((p) => ({ ...p, shoulderWidth })); }} />
              </label>
              <MannequinPhysiqueSliders physique={physique} onChange={setPhysique} />
              <label className="ex-row">
                <span>接地影</span>
                <input type="checkbox" aria-label="3D接地影" checked={groundShadowOn} onChange={(e) => setGroundShadowOn(e.target.checked)} />
              </label>
            </div>

            <div className="ex-card">
              <h4>3D OBJ / glTF プレビュー & 陰影+LT</h4>
              <canvas
                ref={preview3dCanvasRef}
                width={140}
                height={140}
                aria-label="3Dオービットプレビュー"
                onPointerDown={(e) => {
                  preview3dDragRef.current = { x: e.clientX, y: e.clientY, yaw: objYawDeg, pitch: objPitchDeg };
                }}
                onPointerMove={(e) => {
                  const drag = preview3dDragRef.current;
                  if (!drag) return;
                  setObjYawDeg(Math.max(-180, Math.min(180, Math.round(drag.yaw + (e.clientX - drag.x) * 1.2))));
                  setObjPitchDeg(Math.max(-80, Math.min(80, Math.round(drag.pitch + (e.clientY - drag.y) * 0.8))));
                }}
                onPointerUp={() => { preview3dDragRef.current = null; }}
                onPointerLeave={() => { preview3dDragRef.current = null; }}
                style={{
                  width: 140,
                  height: 140,
                  margin: '0 auto 6px',
                  display: 'block',
                  background: 'var(--studio-bg)',
                  border: '1px solid var(--studio-border)',
                  cursor: 'grab',
                }}
              />
              <div className="ex-status">モデル: {loadedMesh?.name ?? 'Cube Prop'} (ドラッグ回転可)</div>
              <label className="ex-row">
                <span>Yaw ({objYawDeg}°)</span>
                <input type="range" min={-180} max={180} value={objYawDeg} onChange={(e) => setObjYawDeg(Number(e.target.value))} />
              </label>
              <label className="ex-row">
                <span>Pitch ({objPitchDeg}°)</span>
                <input type="range" min={-80} max={80} value={objPitchDeg} onChange={(e) => setObjPitchDeg(Number(e.target.value))} />
              </label>
              <div className="ex-row">
                <button type="button" className="ex-btn" disabled={outputBlocked} onClick={() => reportRejection(handleImportObjFile())}>.OBJ/.glTF/.VRM</button>
                <button type="button" className="ex-btn" disabled={outputBlocked} onClick={() => reportRejection(handleRender3dObjProp())}>3D小物テスト</button>
              </div>
            </div>
          </>
        )}

        {activeTab === 'timeline' && (
          <>
            <div className="ex-card">
              <h4>アニメーション EX</h4>
              <div className="ex-status tabular-nums">フレーム: {timeline.currentIndex + 1} / {timeline.frames.length}</div>
              <div className="ex-row">
                <button type="button" className="ex-btn" disabled={timeline.currentIndex === 0}
                  onClick={() => gotoAnimFrame(timeline.currentIndex - 1)}>前のコマ</button>
                <button type="button" className="ex-btn" onClick={() => addAnimFrame()}>＋ セル追加</button>
                <button type="button" className="ex-btn" disabled={timeline.currentIndex >= timeline.frames.length - 1}
                  onClick={() => gotoAnimFrame(timeline.currentIndex + 1)}>次のコマ</button>
              </div>
              <label className="ex-row">
                <span>有理 FPS</span>
                <select aria-label="アニメFPS" value={animFpsChoice} onChange={(e) => setAnimFpsChoice(e.target.value as keyof typeof ANIM_RATES)}>
                  <option value="24">24 fps</option>
                  <option value="23.976">23.976 (24000/1001)</option>
                  <option value="12">12 fps (2コマ打ち)</option>
                </select>
              </label>
            </div>
            <AnimExControls key={doc.id} docId={doc.id} rate={ANIM_RATES[animFpsChoice]} onStatus={setStatusMsg} />
            <LazyPart fallback={null}><LightTablePanel /></LazyPart>
            <div className="ex-card" aria-busy={animExportBusy}>
              <h4>書出</h4>
              <div className="ex-cue-audio">
                <span title={cueAudioLabel} aria-hidden="true">無音時ガイド音挿入</span>
                <label className="ex-row" title={cueAudioLabel}>
                  <span id={cueAudioLabelId} hidden>{cueAudioLabel}</span>
                  <input type="checkbox" aria-labelledby={cueAudioLabelId} checked={insertCueAudio}
                    disabled={animExportBusy} onChange={(event) => setInsertCueAudio(event.target.checked)} />
                </label>
              </div>
              <button type="button" className="ex-btn primary" disabled={animExportBusy}
                onClick={() => void handleExportAnimSequence()}>連番ZIP64書出</button>
              <button type="button" className="ex-btn" disabled={animExportBusy}
                onClick={() => void handleExportSyncedMovieBundle()}>音声同期WAV+動画書出</button>
              <button type="button" className="ex-btn" disabled={animExportBusy}
                title="WebCodecs / 録画でブラウザから動画書出"
                onClick={() => void handleExportBrowserVideo()}>ブラウザ動画書出</button>
            </div>
          </>
        )}

        {activeTab === 'pages' && (
          <>
            <LazyPart fallback={null}><DocumentTabsPanel /></LazyPart>
            <SpreadControls binding={binding} onBindingChange={setBinding}
              gutter={{ value: gutterInput, normalized: gutterMm, onChange: setGutterInput }}
              canMerge={!mangaBusy && !!pair} canSplit={!mangaBusy && canSplitSpread}
              onMerge={() => void runMangaAction('見開き結合', handleMergeSpread)}
              onSplit={() => void runMangaAction('見開き分割', handleSplitSpread)} />

            <div className="ex-card">
              <h4>コマ割り自動調整</h4>
              <label className="ex-row">
                <span>テンプレート</span>
                <select
                  aria-label="コマ割りテンプレート"
                  value={panelTemplate}
                  onChange={(e) => setPanelTemplate(e.target.value as PanelTemplateId)}
                >
                  <option value="4koma">4コマ</option>
                  <option value="5panel">5コマ定番</option>
                  <option value="6panel">6コマ (3×2)</option>
                  <option value="grid">均等グリッド</option>
                </select>
              </label>
              <label className="ex-row">
                <span>コマ間隔 (px)</span>
                <input type="number" aria-label="コマ間隔" className="tabular-nums" min={2} max={80} value={panelGutterInput}
                  onChange={(event) => setPanelGutterInput(event.target.value)} onBlur={() => setPanelGutterInput(String(panelGutter))} />
              </label>
              <label className="ex-row">
                <span>枠線幅 (px)</span>
                <input type="number" aria-label="枠線幅" className="tabular-nums" min={1} max={20} value={panelBorderInput}
                  onChange={(event) => setPanelBorderInput(event.target.value)} onBlur={() => setPanelBorderInput(String(panelBorder))} />
              </label>
              <button type="button" className="ex-btn primary" disabled={mangaBusy} onClick={() => void runMangaAction('コマ枠生成', handleGeneratePanels)}>コマ枠を自動生成</button>
              <div className="ex-row">
                <button type="button" className="ex-btn" disabled={mangaBusy || panelLayer?.locked || currentPanels.length < 2} onClick={() => void runMangaAction('境界調整', () => handleShiftGutter(-12))}>境界 ↑</button>
                <button type="button" className="ex-btn" disabled={mangaBusy || panelLayer?.locked || currentPanels.length < 2} onClick={() => void runMangaAction('境界調整', () => handleShiftGutter(12))}>境界 ↓</button>
                <button type="button" className="ex-btn" disabled={mangaBusy || panelLayer?.locked || currentPanels.length < 2} onClick={() => void runMangaAction('均等整列', handleEqualizePanels)}>均等整列</button>
              </div>
              <button type="button" className="ex-btn" disabled={mangaBusy || panelLayer?.locked || currentPanels.length === 0} onClick={() => void runMangaAction('断ち切り延長', handleBleedFirstPanel)}>1コマ目を断ち切り</button>
              <KnifeControls direction={knifeDirection} onDirectionChange={setKnifeDirection}
                canSplit={!mangaBusy && !panelLayer?.locked && polygonPanels.length > 0}
                onSplit={() => void runMangaAction('ナイフ分割', handleKnifeSplit)} />
              <label className="ex-row">
                <span>直接ハンドル表示</span>
                <input type="checkbox" aria-label="直接ハンドル表示" checked={handlesVisible} onChange={(e) => setHandlesVisible(e.target.checked)} />
              </label>
            </div>

            <div className="ex-card">
              <h4>フキダシ & 効果線</h4>
              <div className="ex-row">
                <select aria-label="フキダシ形状" value={balloonShape} onChange={(e) => setBalloonShape(e.target.value as BalloonBodyShape)}>
                  <option value="ellipse">楕円</option>
                  <option value="rounded-rect">角丸</option>
                  <option value="cloud">もくもく</option>
                  <option value="flash">ウニフラッシュ</option>
                </select>
                <select aria-label="しっぽ形状" value={balloonTail} onChange={(e) => setBalloonTail(e.target.value as BalloonTailStyle)}>
                  <option value="straight">直線</option>
                  <option value="curved">曲線</option>
                  <option value="thought">心の声</option>
                </select>
              </div>
              <input type="text" aria-label="フキダシセリフ" value={balloonText} onChange={(e) => setBalloonText(e.target.value)} />
              <div className="ex-row font-actions">
                <select aria-label="マンガ書体" title={mangaFont} value={mangaFont} onChange={(e) => setMangaFont(e.target.value)}>
                  <FontOptions fonts={fonts} value={mangaFont} />
                </select>
                <button type="button" className="ex-btn" disabled={fonts.loading} onClick={() => reportRejection(handleLoadLocalFonts())}>書体取得</button>
              </div>
              {fonts.message && <span role="status" className="ex-status">{fonts.message}</span>}
              <div className="ex-row">
                <button type="button" className={balloonVertical ? 'ex-btn primary' : 'ex-btn'} aria-pressed={balloonVertical} onClick={() => setBalloonVertical(true)}>縦書き</button>
                <button type="button" className={!balloonVertical ? 'ex-btn primary' : 'ex-btn'} aria-pressed={!balloonVertical} onClick={() => setBalloonVertical(false)}>横書き</button>
              </div>
              <div className="ex-row" style={{ flexWrap: 'wrap' }}>
                <button type="button" className="ex-btn" onClick={() => reportRejection(handleAddBalloon())}>フキダシを配置</button>
                <button type="button" className="ex-btn" disabled={!activeBalloon} onClick={() => reportRejection(handleEditBalloon('update'))}>フキダシ更新</button>
              </div>
              <div className="ex-row" style={{ flexWrap: 'wrap' }}>
                <button type="button" className="ex-btn" disabled={!activeBalloon || activeBalloon.tails.length >= 4} onClick={() => reportRejection(handleEditBalloon('add'))}>しっぽ追加</button>
                <button type="button" className="ex-btn" disabled={!activeBalloon?.tails.length} onClick={() => reportRejection(handleEditBalloon('remove'))}>しっぽ削除</button>
                {activeBalloon && <span className="ex-status" role="status" style={{ whiteSpace: 'nowrap' }}>しっぽ {activeBalloon.tails.length}/4</span>}
              </div>
              <div className="ex-row">
                <button type="button" className="ex-btn" onClick={() => reportRejection(handleGenerateEffectLines('focus'))}>集中線</button>
                <button type="button" className="ex-btn" onClick={() => reportRejection(handleGenerateEffectLines('speed'))}>流線</button>
              </div>
            </div>

            <StoryEditorPanel storyDrafts={storyDrafts} />

            <div className="ex-card">
              <h4>作品保存・CMYK印刷PDF (.hitbook)</h4>
              <div className="ex-status">ページ数: {project.pages.length} / DPI: {doc.dpi}</div>
              {desktopRuntime && <div className="ex-status">実行環境: {desktopRuntime}</div>}
              <label className="ex-row">
                <span>PDF 色空間 (CMYK TAC{CMYK_PRINT_PROFILES[printProfile].maxTac * 100}%)</span>
                <input type="checkbox" aria-label="CMYK PDF" checked={cmykPdfMode} onChange={(e) => setCmykPdfMode(e.target.checked)} />
              </label>
              <PdfPrintControls bleed={{ value: bleedInput, normalized: bleedMm, onChange: setBleedInput }}
                includeCropMarks={includeCropMarks} onCropMarksChange={setIncludeCropMarks}
                spreadMode={spreadPdfMode} onSpreadModeChange={setSpreadPdfMode} />
              <button type="button" className="ex-btn" onClick={() => reportRejection(handleSoftProofCmyk())}>CMYKソフトプルーフ</button>
              {!isTauriDesktop() && <HitbookBrowserControls announce={setStatusMsg} />}
              <button type="button" className="ex-btn" onClick={() => reportRejection(handleSaveHitbook())}>.hitbook (ZIP64) 保存</button>
              <button type="button" className="ex-btn primary" disabled={mangaBusy} onClick={() => void runMangaAction('PDF書出', handleExportPdf)}>印刷PDF ({cmykPdfMode ? 'CMYK' : 'RGB'}) 書出</button>
            </div>
          </>
        )}

        {activeTab === 'quick' && (
          <>
            <AssetLibraryPanel onApplyAsset={handleApplyAsset} />
            <div className="ex-card">
              <h4>オートアクション</h4>
              <button type="button" className={isRecordingAction ? 'ex-btn primary' : 'ex-btn'} onClick={handleToggleActionRecord}>
                {isRecordingAction ? '記録停止＆保存' : '記録開始'}
              </button>
              {savedActions.map((a) => (
                <button key={a.id} type="button" className="ex-btn" onClick={() => reportRejection(handlePlayAction(a))}>
                  ▶ {a.name} ({a.steps.length})
                </button>
              ))}
            </div>

            <div className="ex-card">
              <h4>タイムラプス自動録画</h4>
              <label className="ex-row">
                <span>自動録画 (rev連動)</span>
                <input type="checkbox" aria-label="タイムラプス自動録画" checked={timelapseOn} onChange={(e) => setTimelapseOn(e.target.checked)} />
              </label>
              <div className="ex-status">記録フレーム: {timelapseCount}</div>
              <label className="ex-row">
                <span>形式</span>
                <select
                  className="ex-select"
                  aria-label="タイムラプス形式"
                  value={timelapseFormat}
                  onChange={(e) => setTimelapseFormat(e.target.value as 'gif' | 'png-zip' | 'video')}
                >
                  <option value="gif">GIF</option>
                  <option value="png-zip">PNG連番 ZIP</option>
                  <option value="video">WebM/MP4動画</option>
                </select>
              </label>
              <label className="ex-row">
                <span>FPS</span>
                <select
                  className="ex-select"
                  aria-label="タイムラプスFPS"
                  value={String(timelapseFps)}
                  onChange={(e) => setTimelapseFps(Number(e.target.value) as 6 | 12 | 24 | 30)}
                >
                  <option value="6">6</option>
                  <option value="12">12</option>
                  <option value="24">24</option>
                  <option value="30">30</option>
                </select>
              </label>
              <button type="button" className="ex-btn" disabled={timelapseExporting || timelapseCount === 0} onClick={() => reportRejection(handleExportTimelapse())}>
                タイムラプス書出
              </button>
            </div>
          </>
        )}

        {activeTab === 'navigator' && (
          <div className="ex-card">
            <h4>ナビゲーター</h4>
            <div className="ex-status">ズーム: {Math.round(viewport.zoom * 100)}%</div>
            <div className="ex-row">
              <button type="button" className="ex-btn" onClick={() => setViewport({ zoom: 1, panX: 0, panY: 0 })}>100%</button>
              <button
                type="button"
                className="ex-btn"
                aria-pressed={flippedX}
                onClick={() => setFlippedX((f) => !f)}
              >
                左右反転 {flippedX ? 'ON' : 'OFF'}
              </button>
            </div>
          </div>
        )}

        {activeTab === 'command' && (
          <div className="ex-card">
            <h4>コマンドバー</h4>
            <div className="ex-row">
              <button type="button" className="ex-btn" onClick={() => undoRedoWithOrder('undo')}>元に戻す</button>
              <button type="button" className="ex-btn" onClick={() => undoRedoWithOrder('redo')}>やり直す</button>
            </div>
          </div>
        )}

        {activeTab === 'subtool' && (
          <>
            <div className="ex-card">
              <h4>サブツール / ワークスペース</h4>
              <SubToolPalette
                activeWorkspace={workspacePreset}
                onSelectWorkspace={handleSelectWorkspace}
                onAnnounce={setStatusMsg}
              />
              <div className="ex-status">キャンバス: {doc.width}×{doc.height} px</div>
            </div>
            <AssetLibraryPanel onApplyAsset={handleApplyAsset} />
          </>
        )}

        {statusMsg && <div className="ex-status" role="status">{statusMsg}</div>}
      </div>
    </aside>
  );
}
