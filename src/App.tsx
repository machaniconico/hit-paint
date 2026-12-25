import './styles/app.css';
import './styles/toast-pagebar.css';
import './styles/forms.css';
import './styles/layers.css';
import './styles/responsive.css';
import './styles/stage-tools.css';
import './styles/splitter.css';
import './styles/floating-palettes.css';
import { lazy, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from './state/store';
import { ExStudioToggle, PanelSplitter, resetLoadedPanelWidths, StudioShell, useExDockOpen, useHandedLayout } from './ui/StudioShell';
import { useMediaQuery, useUiState } from './ui/use-ui-state';
import { LazyPart } from './ui/LazyPart';
import type { StageToolHandlers } from './ui/PaintStage';
import { useFloatingPalettes } from './ui/floating-palettes';
import { toHex } from './color/swatches';
import { undoRedoWithOrder } from './ui/layer-groups';

export { normalizeDeg } from './ui/brush-angle';

const PaintStage = lazy(() => import('./ui/PaintStage'));
const PageBar = lazy(() => import('./ui/PageBar').then((m) => ({ default: m.PageBar })));
const ToolPropertyPanel = lazy(() => import('./ui/palettes/ToolPropertyPanel'));
const Toolbar = lazy(() => import('./ui/Toolbar').then((m) => ({ default: m.Toolbar })));
const StatusBar = lazy(() => import('./ui/StatusBar').then((m) => ({ default: m.StatusBar })));
const FileMenus = lazy(() => import('./ui/FileMenus').then((m) => ({ default: m.FileMenus })));
const InspectorSections = lazy(() =>
  import('./ui/palettes/InspectorSections').then((m) => ({ default: m.InspectorSections })),
);

export function App() {
  return <StudioShell><Workspace /></StudioShell>;
}

function Workspace() {
  // Canvas subscribes to live brush changes independently of the tool panels.
  const s = useUiState();
  const stageToolHandlers = useRef<StageToolHandlers | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const exDockOpen = useExDockOpen();
  const { palettes, floatingCount, redockAll, dockOrder } = useFloatingPalettes();
  const { leftHanded, toggleHanded } = useHandedLayout();
  const narrow = useMediaQuery('(max-width: 1100px)');
  const medium = useMediaQuery('(max-width: 1360px)');
  const leftOverlay = narrow || (medium && exDockOpen);
  const [leftColumnOpen, setLeftColumnOpen] = useState(true);
  const [leftDrawerOpen, setLeftDrawerOpen] = useState(false);
  const toolPropsOpen = leftOverlay ? leftDrawerOpen : leftColumnOpen;
  const toolPropsToggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!leftOverlay) setLeftDrawerOpen(false);
  }, [leftOverlay]);
  const toggleToolProps = () => {
    if (leftOverlay) setLeftDrawerOpen((open) => !open);
    else setLeftColumnOpen((open) => !open);
  };
  // この幅で EX ドックを開くとインスペクタの列は無い(responsive.css)ので、メニューからも切り替えない。
  const inspectorReplaced = useMediaQuery('(min-width: 761px) and (max-width: 1100px)') && exDockOpen;
  const activeLayer = s.doc.layers.find((l) => l.id === s.doc.activeLayerId);

  // active layer ref: layer selection/content, doc id/size and rev: in-place edits + undo/redo.
  const layerSwatches = useMemo(
    () => s.activeLayerSwatches(),
    [activeLayer, s.doc.id, s.doc.width, s.doc.height, s.rev, s.activeLayerSwatches],
  );

  // 左の列のパレットがすべて浮動か右へ移り、ツール / レイヤー固有の設定も無ければ列は空なので畳む。
  // 中身はパレットの描画元なので unmount せず hidden にする。
  const leftEmpty = !leftOverlay
    && dockOrder.left.every((id) => palettes[id])
    && !s.tool.startsWith('select-') && !['pen', 'text', 'shape', 'magic-wand'].includes(s.tool)
    && !(activeLayer?.textData || activeLayer?.shapeData || activeLayer?.vectorData);

  return (
    <div className="app" data-left-drawer-open={(leftOverlay && toolPropsOpen) || undefined}
      data-toolbar-floating={palettes.toolbar ? true : undefined}>
      <header className="menubar">
        <span className="brand">HIT&nbsp;Paint</span>
        <LazyPart fallback={null}>
          <FileMenus
            toolPropsOpen={toolPropsOpen}
            onToggleToolProps={toggleToolProps}
            inspectorOpen={inspectorOpen && !inspectorReplaced}
            onToggleInspector={inspectorReplaced ? undefined : () => setInspectorOpen((v) => !v)}
            onResetPanelWidths={() => {
              if (resetLoadedPanelWidths) {
                resetLoadedPanelWidths();
                return;
              }
              return import('./ui/panel-widths').then(({ resetAllPanelWidths }) => resetAllPanelWidths());
            }}
            onRedockAll={redockAll}
            floatingCount={floatingCount}
          />
        </LazyPart>
        <span className="divider" />
        <button className="icon-button" aria-label="元に戻す" title="元に戻す" onClick={() => undoRedoWithOrder('undo')} disabled={!s.canUndo}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14L4 9l5-5M4 9h11a5 5 0 010 10h-4" /></svg>
        </button>
        <button className="icon-button" aria-label="やり直し" title="やり直し" onClick={() => undoRedoWithOrder('redo')} disabled={!s.canRedo}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 14l5-5-5-5M20 9H9a5 5 0 000 10h4" /></svg>
        </button>
        <span className="spacer" />
        <span className="docinfo">{s.doc.name}・{s.doc.width}×{s.doc.height}</span>
        <button type="button" className="icon-button handed-toggle" aria-label="左利きレイアウト切替"
          title="左利きレイアウト（左右反転）" aria-pressed={leftHanded} onClick={toggleHanded}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16M9 8H3l2-2M3 8l2 2m10 6h6l-2-2m2 2-2 2" /></svg>
        </button>
        <button type="button" className="icon-button tool-props-toggle" aria-label="ツール設定切替" title="ツール設定切替"
          ref={toolPropsToggle} aria-expanded={toolPropsOpen} aria-controls="tool-props-panel" onClick={toggleToolProps}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></svg>
        </button>
        <button type="button" className="icon-button inspector-toggle" aria-label="インスペクタ切替" title="インスペクタ切替"
          aria-expanded={inspectorOpen} aria-controls="inspector-panel" onClick={() => setInspectorOpen((v) => !v)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></svg>
        </button>
        <ExStudioToggle />
      </header>
      <LazyPart fallback={<div className="page-bar-loading" aria-hidden="true" />}><PageBar /></LazyPart>

      <div className="body">
        <LazyPart fallback={palettes.toolbar ? null : <aside className="toolbar" />}>
          <Toolbar />
        </LazyPart>
        {!palettes.toolbar && <PanelSplitter panel="toolbar" />}
        <aside id="tool-props-panel" className="leftpanel" aria-label="ツール設定" hidden={!toolPropsOpen || leftEmpty}
          data-left-overlay={leftOverlay || undefined}>
          {leftOverlay && toolPropsOpen && (
            <button type="button" className="mini leftpanel-close" aria-label="ツール設定を閉じる" autoFocus
              onClick={() => { setLeftDrawerOpen(false); toolPropsToggle.current?.focus(); }}>×</button>
          )}
          <LazyPart fallback={<div className="panel" role="status">ツール設定を読み込み中</div>}>
            <ToolPropertyPanel />
          </LazyPart>
        </aside>
        {!leftEmpty && <PanelSplitter panel="left" />}

        <main
          className="stage"
          tabIndex={s.tool === 'text' ? 0 : undefined}
          aria-label={s.tool === 'text' ? 'キャンバス(Enter または Space でテキスト入力を開始)' : undefined}
          onKeyDown={(e) => stageToolHandlers.current?.onKeyDown(e)}
          onPointerDownCapture={(e) => stageToolHandlers.current?.onPointerDownCapture(e)}
          onPointerMoveCapture={(e) => stageToolHandlers.current?.onPointerMoveCapture(e)}
          onPointerCancelCapture={(e) => stageToolHandlers.current?.onPointerCancelCapture(e)}
          onLostPointerCapture={(e) => stageToolHandlers.current?.onLostPointerCapture(e)}
          onPointerUpCapture={(e) => stageToolHandlers.current?.onPointerUpCapture(e)}
        >
          <LazyPart>
            <PaintStage key={s.pageSession} state={s} handlers={stageToolHandlers} />
          </LazyPart>
        </main>

        <PanelSplitter panel="right" />
        <aside id="inspector-panel" className="rightpanel" hidden={!inspectorOpen}>
          <div className="inspector-scroll">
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

            <LazyPart fallback={null}>
              <InspectorSections />
            </LazyPart>
          </div>

          <LazyPart fallback={null}>
            <ToolPropertyPanel dock="right" />
          </LazyPart>
        </aside>
      </div>
      {/* fallback でも同じ高さを確保し、Canvas の初回サイズ計測がずれないようにする。 */}
      <LazyPart fallback={<footer className="statusbar" />}>
        <StatusBar />
      </LazyPart>
    </div>
  );
}
