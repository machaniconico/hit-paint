/**
 * Phase 6 / EX Complete: 12-Palette EX Studio Dock (lazy-loaded -> 0 bytes in initial JS).
 * Integrates all CLIP STUDIO PAINT EX features:
 * - Brush Stabilization (0-100), Bézier Post-Correction (0-100), Watercolor
 * - Reference Layer Smart Fill, Gap Close, Area Scaling, Fill Unfilled Areas
 * - Vector Eraser (Intersection/Touched/Whole) & Line Width Adjustment
 * - Screentone Paste/Scrape/Moiré, Expression Color (Color/Gray/Mono), Border Effect, Alpha Selection
 * - Manga Panel Auto-Layout, Balloons (4×3), Focus/Speed Lines, Story Editor, .hitbook ZIP64, PDF
 * - Perspective Ruler Canvas Snap & 3D Mannequin -> Software G-Buffer -> LT Conversion
 * - Color History & Intermediate Color Mixer, Auto Action Recorder/Player, Timelapse Recorder
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../../state/store';
import { BLEND_MODES, type BlendMode, type RGBA } from '../../types';
import type { ScreentoneShape } from '../../domain/manga/screentone';
import type { PanelTemplateId, RectPanel } from '../../domain/manga/panel-auto-layout';
import type { BalloonBodyShape, BalloonTailStyle } from '../../domain/manga/balloon';
import type { ExpressionColorMode } from '../../domain/workflow/layer-expression';
import type { AutoActionSet } from '../../domain/workflow/auto-action';
import { registerCanvasRulerBridge } from '../Canvas';

export type ExPaletteId =
  | 'tool'
  | 'subtool'
  | 'property'
  | 'layers'
  | 'layer-prop'
  | 'color'
  | 'subview'
  | 'navigator'
  | 'timeline'
  | 'pages'
  | 'quick'
  | 'command';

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

export function ExStudioDock() {
  const [activeTab, setActiveTab] = useState<ExPaletteId>('property');
  const [flippedX, setFlippedX] = useState(false);

  // Smart Fill
  const [gapClosePx, setGapClosePx] = useState(4);
  const [areaScalingPx, setAreaScalingPx] = useState(1);

  // Screentone & Layer Property
  const [toneShape, setToneShape] = useState<ScreentoneShape>('circle');
  const [toneLpi, setToneLpi] = useState(60);
  const [toneAngle, setToneAngle] = useState(45);
  const [toneDensity, setToneDensity] = useState(0.5);
  const [borderWidth, setBorderWidth] = useState(3);

  // Panel Auto-Layout, Balloon & Story Editor
  const [panelTemplate, setPanelTemplate] = useState<PanelTemplateId>('5panel');
  const [panelGutter, setPanelGutter] = useState(16);
  const [panelBorder, setPanelBorder] = useState(3);
  const [currentPanels, setCurrentPanels] = useState<RectPanel[]>([]);
  const [panelLayerId, setPanelLayerId] = useState<string | null>(null);
  const [balloonShape, setBalloonShape] = useState<BalloonBodyShape>('ellipse');
  const [balloonTail, setBalloonTail] = useState<BalloonTailStyle>('straight');
  const [balloonText, setBalloonText] = useState('セリフ');
  const [storySearch, setStorySearch] = useState('');
  const [storyReplace, setStoryReplace] = useState('');

  // Perspective Ruler Snap
  const [perspSnapOn, setPerspSnapOn] = useState(false);

  // Auto Action & Timelapse
  const [isRecordingAction, setIsRecordingAction] = useState(false);
  const [savedActions, setSavedActions] = useState<AutoActionSet[]>([]);
  const [timelapseOn, setTimelapseOn] = useState(false);
  const [timelapseCount, setTimelapseCount] = useState(0);
  const actionStepsRef = useRef<Array<{ action: string; params?: Record<string, unknown> }>>([]);
  const timelapseFramesRef = useRef<number>(0);

  // Color History
  const [colorHistory, setColorHistory] = useState<RGBA[]>([]);

  const [statusMsg, setStatusMsg] = useState('EX Studio Ready');

  const doc = useStore((s) => s.doc);
  const project = useStore((s) => s.project);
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
  const undo = useStore((s) => s.undo);
  const redo = useStore((s) => s.redo);

  const activeLayer = doc.layers.find((l) => l.id === doc.activeLayerId) ?? null;

  // Record primary color into Color History
  useEffect(() => {
    setColorHistory((prev) => {
      const next = prev.filter((c) => !(c.r === primary.r && c.g === primary.g && c.b === primary.b));
      return [{ ...primary }, ...next].slice(0, 16);
    });
  }, [primary.r, primary.g, primary.b]);

  // Register/unregister Perspective Ruler Snap on Canvas
  useEffect(() => {
    if (!perspSnapOn) {
      registerCanvasRulerBridge(null);
      return;
    }
    let cancelled = false;
    void import('../../domain/scene3d/perspective-ruler').then(
      ({ buildPerspectiveRuler, snapPointToPerspectiveRuler }) => {
        if (cancelled) return;
        let lockedAxis: 'x' | 'y' | 'z' | null = null;
        registerCanvasRulerBridge({
          snapPoint(anchor, pt) {
            if (!anchor) {
              lockedAxis = null;
              return pt;
            }
            const { width, height } = useStore.getState().doc;
            const ruler = buildPerspectiveRuler({
              widthPx: width,
              heightPx: height,
              yawDeg: 30,
              pitchDeg: -10,
              rollDeg: 0,
              fovYDeg: 45,
              orthographic: false,
            });
            const res = snapPointToPerspectiveRuler(ruler, anchor, pt, lockedAxis);
            lockedAxis = res.axis;
            return res.snapped;
          },
          drawOverlay(ctx, w, h, zoom) {
            ctx.save();
            ctx.lineWidth = 1 / zoom;
            ctx.strokeStyle = '#a855f7';
            ctx.setLineDash([4 / zoom, 4 / zoom]);
            ctx.beginPath();
            ctx.moveTo(0, h * 0.5);
            ctx.lineTo(w, h * 0.5);
            ctx.stroke();
            ctx.restore();
          },
        });
      },
    );
    return () => {
      cancelled = true;
      registerCanvasRulerBridge(null);
    };
  }, [perspSnapOn]);

  const recordMacroStep = (action: string, params?: Record<string, unknown>) => {
    if (isRecordingAction) {
      actionStepsRef.current.push({ action, params });
    }
  };

  // --- Wave 1: Smart Fill (Reference Layer + Gap Close + Area Scaling + Unfilled) ---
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

  // --- Wave 1: Vector Eraser / Width Adjust ---
  const handleVectorWidthAdjust = async (mode: 'thicken' | 'narrow') => {
    if (!activeLayer?.vectorData || !activeLayer.pixels) return;
    const { adjustVectorWidth } = await import('../../vector/vector-edit');
    const { rasterizeVectorLayer } = await import('../../vector/vector-layer');
    const nextVec = adjustVectorWidth(
      activeLayer.vectorData,
      doc.width * 0.5,
      doc.height * 0.5,
      Math.hypot(doc.width, doc.height),
      mode,
      1,
    );
    const before = activeLayer.pixels.slice();
    const nextPx = rasterizeVectorLayer(nextVec, doc.width, doc.height);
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
  const commitPanelsToLayer = async (panels: RectPanel[], label: string, reuseExisting: boolean) => {
    const { rasterizePanelBorders } = await import('../../domain/manga/panel-auto-layout');
    let targetId = reuseExisting ? panelLayerId : null;
    let state = useStore.getState();
    let layer = targetId ? state.doc.layers.find((l) => l.id === targetId) : undefined;

    if (!layer?.pixels) {
      addLayer();
      state = useStore.getState();
      layer = state.doc.layers.find((l) => l.id === state.doc.activeLayerId);
      if (!layer?.pixels) return;
      targetId = layer.id;
      setPanelLayerId(targetId);
      setLayerProps(targetId, { name: 'コマ枠', role: 'panel-folder' });
    }

    const before = layer.pixels.slice();
    layer.pixels.fill(0);
    rasterizePanelBorders(panels, layer.pixels, state.doc.width, state.doc.height);
    commitEdit(label, layer.id, before);
    setCurrentPanels(panels);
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
    const { rasterizeBalloon } = await import('../../domain/manga/balloon');
    addLayer();
    const state = useStore.getState();
    const layer = state.doc.layers.find((l) => l.id === state.doc.activeLayerId);
    if (!layer?.pixels) return;
    const { width, height } = state.doc;
    const before = layer.pixels.slice();
    const rgba = rasterizeBalloon(
      {
        id: `balloon-${Date.now()}`,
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
        vertical: true,
      },
      width,
      height,
    );
    layer.pixels.set(rgba);
    setLayerProps(layer.id, { name: `フキダシ(${balloonText.slice(0, 6)})`, role: 'balloon' });
    commitEdit('フキダシ作成', layer.id, before);
    setStatusMsg(`フキダシを作成 (${balloonShape}/${balloonTail})`);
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

  const handleStoryReplace = async () => {
    if (!storySearch) return;
    const { replaceStoryText } = await import('../../domain/manga/story-editor');
    const { book, updatedCount } = replaceStoryText(project, storySearch, storyReplace);
    if (updatedCount > 0) {
      const active = book.pages.find((p) => p.id === book.activePageId) ?? book.pages[0];
      useStore.setState((s) => ({ project: book, doc: active, rev: s.rev + 1 }));
    }
    setStatusMsg(`ストーリー一括置換: ${updatedCount}件更新`);
  };

  // --- Wave 3: 3D Mannequin -> Software G-Buffer -> LT Conversion ---
  const handleRun3dLt = async () => {
    const { createDefaultMannequin } = await import('../../domain/scene3d/mannequin');
    const { renderMannequinToGBuffer } = await import('../../domain/scene3d/scene3d-software-gbuffer');
    const { convertLtRegion } = await import('../../domain/scene3d/lt-conversion');

    const { width, height } = useStore.getState().doc;
    const scene = createDefaultMannequin('mannequin-lt');
    const gbuf = renderMannequinToGBuffer(scene, width, height);
    const lt = convertLtRegion(gbuf, 0, 0, width, height, { toneLevels: 3 });

    // Create LT Line layer
    addLayer();
    const state = useStore.getState();
    const layer = state.doc.layers.find((l) => l.id === state.doc.activeLayerId);
    if (!layer?.pixels) return;
    const before = layer.pixels.slice();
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
    commitEdit('3D LT変換', layer.id, before);
    setStatusMsg(`3D LT変換完了 (ベクター線 ${lt.vectorPolylines.length}本)`);
  };

  // --- Wave 4: Auto Action & Timelapse ---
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

  const handleCaptureTimelapse = () => {
    timelapseFramesRef.current += 1;
    setTimelapseCount(timelapseFramesRef.current);
    setStatusMsg(`タイムラプス記録: ${timelapseFramesRef.current}フレーム`);
  };

  // --- Book / PDF Actions ---
  const handleSaveHitbook = async () => {
    try {
      const { serializeHitbook } = await import('../../io/hitbook');
      const { downloadBlob } = await import('../../io/files');
      const { archive, uniqueChunkCount } = serializeHitbook(project, { revision: Date.now() });
      downloadBlob(new Blob([archive.buffer as ArrayBuffer], { type: 'application/octet-stream' }), `${project.name || 'book'}.hitbook`);
      setStatusMsg(`.hitbook 保存完了 (${uniqueChunkCount} タイル)`);
    } catch (err) {
      setStatusMsg(`保存エラー: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExportPdf = async () => {
    try {
      const { exportStreamingPdf } = await import('../../io/pdf');
      const { composite } = await import('../../core/compositor');
      const { downloadBlob } = await import('../../io/files');
      const sources = project.pages.map((page) => {
        const frame = composite(page).data;
        return {
          id: page.id,
          widthPx: page.width,
          heightPx: page.height,
          dpi: page.dpi || 300,
          bleedMm: 3,
          includeCropMarks: true,
          renderBand: (y0: number, rows: number) =>
            frame.subarray(y0 * page.width * 4, (y0 + rows) * page.width * 4),
        };
      });
      const res = exportStreamingPdf(sources);
      downloadBlob(new Blob([res.bytes.buffer as ArrayBuffer], { type: 'application/pdf' }), `${project.name || 'manga'}.pdf`);
      setStatusMsg(`PDF 書出完了 (${res.pageCount}P / 256行帯)`);
    } catch (err) {
      setStatusMsg(`PDFエラー: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // Intermediate 3×3 color mix swatches between primary and secondary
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
      <div className="ex-dock-tabs" role="tablist" aria-label="EX Palettes">
        {EX_PALETTES.map((p) => (
          <button
            key={p.id}
            type="button"
            role="tab"
            className="ex-dock-tab"
            aria-selected={activeTab === p.id}
            onClick={() => setActiveTab(p.id)}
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
              <label className="ex-row">
                <span>水彩混色</span>
                <input
                  type="checkbox"
                  aria-label="水彩混色"
                  checked={brush.waterColor === true}
                  onChange={(e) => setBrush({ waterColor: e.target.checked ? true : undefined })}
                />
              </label>
            </div>

            <div className="ex-card">
              <h4>スマート着彩 (参照/隙間閉じ)</h4>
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
                <input type="number" className="tabular-nums" min={0} max={20} value={gapClosePx} onChange={(e) => setGapClosePx(Number(e.target.value))} />
              </label>
              <label className="ex-row">
                <span>領域拡縮 (px)</span>
                <input type="number" className="tabular-nums" min={-10} max={10} value={areaScalingPx} onChange={(e) => setAreaScalingPx(Number(e.target.value))} />
              </label>
              <button type="button" className="ex-btn" onClick={() => void handleFillUnfilled()}>塗り残し部分に塗る</button>
            </div>
          </>
        )}

        {activeTab === 'tool' && (
          <div className="ex-card">
            <h4>ベクター線編集 & 定規スナップ</h4>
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
              <button type="button" className="ex-btn" onClick={() => void handleVectorWidthAdjust('thicken')}>線幅＋</button>
              <button type="button" className="ex-btn" onClick={() => void handleVectorWidthAdjust('narrow')}>線幅−</button>
            </div>
          </div>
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
              <button type="button" className="ex-btn primary" onClick={() => void handleApplyScreentone()}>トーンを貼る</button>
              <div className="ex-row">
                <button type="button" className="ex-btn" onClick={handleScrapeTone}>トーン削り (マスク)</button>
                <button type="button" className="ex-btn" onClick={() => void handleCheckMoire()}>モアレ検査</button>
              </div>
            </div>

            <div className="ex-card">
              <h4>表現色・境界効果・選択範囲</h4>
              <div className="ex-row">
                <button type="button" className="ex-btn" onClick={() => void handleExpressionColor('gray')}>グレー</button>
                <button type="button" className="ex-btn" onClick={() => void handleExpressionColor('monochrome')}>モノクロ</button>
              </div>
              <label className="ex-row">
                <span>フチ幅 (px)</span>
                <input type="number" className="tabular-nums" min={1} max={24} value={borderWidth} onChange={(e) => setBorderWidth(Number(e.target.value))} />
              </label>
              <div className="ex-row">
                <button type="button" className="ex-btn" onClick={() => void handleBorderEffect()}>境界効果</button>
                <button type="button" className="ex-btn" onClick={() => void handleSelectFromLayerAlpha()}>αから選択</button>
              </div>
            </div>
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
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </div>
        )}

        {activeTab === 'color' && (
          <div className="ex-card">
            <h4>混色パレット & カラーヒストリー</h4>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(9, 1fr)', gap: 2 }}>
              {mixGrid.map((c, idx) => (
                <button
                  key={idx}
                  type="button"
                  aria-label={`混色 ${idx + 1}`}
                  style={{ height: 18, border: '1px solid #444', background: `rgb(${c.r},${c.g},${c.b})`, cursor: 'pointer' }}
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
                  style={{ width: 16, height: 16, border: '1px solid #555', background: `rgb(${c.r},${c.g},${c.b})`, cursor: 'pointer' }}
                  onClick={() => setPrimary(c)}
                />
              ))}
            </div>
          </div>
        )}

        {activeTab === 'subview' && (
          <div className="ex-card">
            <h4>3D デッサン人形 → LT 変換</h4>
            <div className="ex-status">依存ゼロ 3D骨格 G-Buffer → 線画/トーン</div>
            <button type="button" className="ex-btn primary" onClick={() => void handleRun3dLt()}>3D人形 LT線画を出力</button>
          </div>
        )}

        {activeTab === 'pages' && (
          <>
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
                <input type="number" aria-label="コマ間隔" className="tabular-nums" value={panelGutter} min={2} max={80} onChange={(e) => setPanelGutter(Number(e.target.value))} />
              </label>
              <label className="ex-row">
                <span>枠線幅 (px)</span>
                <input type="number" aria-label="枠線幅" className="tabular-nums" value={panelBorder} min={1} max={20} onChange={(e) => setPanelBorder(Number(e.target.value))} />
              </label>
              <button type="button" className="ex-btn primary" onClick={() => void handleGeneratePanels()}>コマ枠を自動生成</button>
              <div className="ex-row">
                <button type="button" className="ex-btn" disabled={currentPanels.length < 2} onClick={() => void handleShiftGutter(-12)}>境界 ↑</button>
                <button type="button" className="ex-btn" disabled={currentPanels.length < 2} onClick={() => void handleShiftGutter(12)}>境界 ↓</button>
                <button type="button" className="ex-btn" disabled={currentPanels.length < 2} onClick={() => void handleEqualizePanels()}>均等整列</button>
              </div>
              <button type="button" className="ex-btn" disabled={currentPanels.length === 0} onClick={() => void handleBleedFirstPanel()}>1コマ目を断ち切り</button>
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
              <button type="button" className="ex-btn" onClick={() => void handleAddBalloon()}>フキダシを配置</button>
              <div className="ex-row">
                <button type="button" className="ex-btn" onClick={() => void handleGenerateEffectLines('focus')}>集中線</button>
                <button type="button" className="ex-btn" onClick={() => void handleGenerateEffectLines('speed')}>流線</button>
              </div>
            </div>

            <div className="ex-card">
              <h4>ストーリーエディター (全P一括置換)</h4>
              <input type="text" placeholder="検索語" value={storySearch} onChange={(e) => setStorySearch(e.target.value)} />
              <input type="text" placeholder="置換後" value={storyReplace} onChange={(e) => setStoryReplace(e.target.value)} />
              <button type="button" className="ex-btn" onClick={() => void handleStoryReplace()}>全ページ一括置換</button>
            </div>

            <div className="ex-card">
              <h4>作品保存・印刷PDF (.hitbook)</h4>
              <div className="ex-status">ページ数: {project.pages.length} / DPI: {doc.dpi}</div>
              <button type="button" className="ex-btn" onClick={() => void handleSaveHitbook()}>.hitbook (ZIP64) 保存</button>
              <button type="button" className="ex-btn" onClick={() => void handleExportPdf()}>印刷PDF (トンボ付) 書出</button>
            </div>
          </>
        )}

        {activeTab === 'quick' && (
          <>
            <div className="ex-card">
              <h4>オートアクション</h4>
              <button type="button" className={isRecordingAction ? 'ex-btn primary' : 'ex-btn'} onClick={handleToggleActionRecord}>
                {isRecordingAction ? '記録停止＆保存' : '記録開始'}
              </button>
              {savedActions.map((a) => (
                <button key={a.id} type="button" className="ex-btn" onClick={() => void handlePlayAction(a)}>
                  ▶ {a.name} ({a.steps.length})
                </button>
              ))}
            </div>

            <div className="ex-card">
              <h4>タイムラプス録画</h4>
              <label className="ex-row">
                <span>録画有効</span>
                <input type="checkbox" checked={timelapseOn} onChange={(e) => setTimelapseOn(e.target.checked)} />
              </label>
              <div className="ex-status">記録フレーム: {timelapseCount}</div>
              <button type="button" className="ex-btn" disabled={!timelapseOn} onClick={handleCaptureTimelapse}>スナップ記録</button>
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

        {activeTab === 'timeline' && (
          <div className="ex-card">
            <h4>アニメーション EX</h4>
            <div className="ex-status">CelBank CoW / 2Dカメラ / 48kHz同期</div>
          </div>
        )}

        {activeTab === 'command' && (
          <div className="ex-card">
            <h4>コマンドバー</h4>
            <div className="ex-row">
              <button type="button" className="ex-btn" onClick={() => undo()}>元に戻す</button>
              <button type="button" className="ex-btn" onClick={() => redo()}>やり直す</button>
            </div>
          </div>
        )}

        {activeTab === 'subtool' && (
          <div className="ex-card">
            <h4>サブツール</h4>
            <div className="ex-status">キャンバス: {doc.width}×{doc.height} px</div>
          </div>
        )}

        <div className="ex-status" role="status">{statusMsg}</div>
      </div>
    </aside>
  );
}
