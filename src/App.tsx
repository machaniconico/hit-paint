import './styles/app.css';
import './styles/toast-pagebar.css';
import './styles/forms.css';
import './styles/layers.css';
import './styles/responsive.css';
import './styles/stage-tools.css';
import './styles/splitter.css';
import './styles/floating-palettes.css';
import { lazy, useEffect, useRef, useState } from 'react';
import { useStore } from './state/store';
import { ExStudioToggle, PanelSplitter, StudioShell, useExDockOpen } from './ui/StudioShell';
import { useMediaQuery, useUiState } from './ui/use-ui-state';
import { LazyPart } from './ui/LazyPart';
import type { StageToolHandlers } from './ui/PaintStage';
import { useFloatingPalettes } from './ui/floating-palettes';

export { normalizeDeg } from './ui/brush-angle';

const PaintStage = lazy(() => import('./ui/PaintStage'));
const PageBar = lazy(() => import('./ui/PageBar').then((m) => ({ default: m.PageBar })));
const ToolPropertyPanel = lazy(() => import('./ui/palettes/ToolPropertyPanel'));
const Toolbar = lazy(() => import('./ui/Toolbar').then((m) => ({ default: m.Toolbar })));
const StatusBar = lazy(() => import('./ui/StatusBar').then((m) => ({ default: m.StatusBar })));
const HistoryButtons = lazy(() => import('./ui/HistoryButtons'));
const FileMenus = lazy(() => import('./ui/FileMenus').then((m) => ({ default: m.FileMenus })));
const WorkspaceViewToggles = lazy(() => import('./ui/FileMenus').then((m) => ({ default: m.WorkspaceViewToggles })));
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
            onRedockAll={redockAll}
            floatingCount={floatingCount}
          />
        </LazyPart>
        <span className="divider" />
        <LazyPart fallback={null}><HistoryButtons /></LazyPart>
        <span className="spacer" />
        <span className="docinfo">{s.doc.name}・{s.doc.width}×{s.doc.height}</span>
        <LazyPart>
          <WorkspaceViewToggles toolPropsOpen={toolPropsOpen} onToggleToolProps={toggleToolProps}
            toolPropsToggle={toolPropsToggle} inspectorOpen={inspectorOpen}
            onToggleInspector={() => setInspectorOpen((v) => !v)} />
        </LazyPart>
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
          <LazyPart key={s.pageSession}>
            <PaintStage state={s} handlers={stageToolHandlers} />
          </LazyPart>
        </main>

        <PanelSplitter panel="right" />
        <aside id="inspector-panel" className="rightpanel" hidden={!inspectorOpen}>
          <div className="inspector-scroll">
            <LazyPart fallback={null}>
              <InspectorSections showLayerPalette />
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
