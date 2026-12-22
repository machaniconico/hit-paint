import './styles/app.css';
import './styles/toast-pagebar.css';
import './styles/forms.css';
import './styles/layers.css';
import './styles/responsive.css';
import './styles/stage-tools.css';
import './styles/splitter.css';
import './styles/floating-palettes.css';
import { lazy, useEffect, useMemo, useRef, useState } from 'react';
import { gestureMode, marqueeDrag, movesBoundary, useDragSpace } from './ui/selection-gesture-helpers';
import { useStore } from './state/store';
import type { SelectionCombineMode } from './tools/selection';
import { notifyStudio } from './ui/studio-notify';
import { ExStudioToggle, PanelSplitter, StudioShell, useExDockOpen, useHandedLayout } from './ui/StudioShell';
import { useMediaQuery, useUiState } from './ui/use-ui-state';
import { LazyPart } from './ui/LazyPart';
import { useFloatingPalettes } from './ui/floating-palettes';
import { screenToDoc } from './ui/screen-to-doc';
import { addBesideActive, undoRedoWithOrder } from './ui/layer-groups';
import { resetAllPanelWidths } from './ui/panel-widths';
import { toHex } from './color/swatches';
import { pickFile } from './io/files';

export { normalizeDeg } from './ui/brush-angle';

const Canvas = lazy(() => import('./ui/Canvas').then((m) => ({ default: m.Canvas })));
const PageBar = lazy(() => import('./ui/PageBar').then((m) => ({ default: m.PageBar })));
const ToolPropertyPanel = lazy(() => import('./ui/palettes/ToolPropertyPanel'));
const Toolbar = lazy(() => import('./ui/Toolbar').then((m) => ({ default: m.Toolbar })));
const StatusBar = lazy(() => import('./ui/StatusBar').then((m) => ({ default: m.StatusBar })));
const FileMenus = lazy(() => import('./ui/FileMenus').then((m) => ({ default: m.FileMenus })));
const InspectorSections = lazy(() =>
  import('./ui/palettes/InspectorSections').then((m) => ({ default: m.InspectorSections })),
);

const CanvasTextPopover = lazy(() =>
  import('./ui/CanvasTextPopover').then((m) => ({ default: m.CanvasTextPopover })),
);

type ToolDrag = {
  tool: 'gradient' | 'select-ellipse';
  /** ドラッグを始めたポインタ。別のポインタ(手のひら等)の move / up / cancel は無視する。 */
  pointerId: number;
  pageSession: number;
  /** 開始時のアクティブレイヤー。解放までに切り替わったらグラデーションを適用しない。 */
  layer: string | null;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  mode: SelectionCombineMode;
  marquee?: ReturnType<typeof marqueeDrag>;
  /** 開始時にボタンが押されていたか。押されていたのにボタン無しの move が来たら、解放を取り逃した残留ドラッグとして破棄する。 */
  hadButtons: boolean;
  stage: HTMLElement;
  guide: import('./ui/canvas-overlays').StageDragGuide | null;
};

/** text ツールの入力中。left / top はステージ上の px、x / y は pointerdown 時のドキュメント座標。 */
type TextDraft = { left: number; top: number; x: number; y: number };

export function App() {
  return <StudioShell><Workspace /></StudioShell>;
}

function Workspace() {
  // Canvas subscribes to live brush changes independently of the tool panels.
  const s = useUiState();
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
  const toolDrag = useRef<ToolDrag | null>(null);
  // ドラッグ中だけ window に張る pointerup / pointercancel の解除関数。
  const dragWindowCleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => dragWindowCleanup.current?.(), []);
  const overlayMod = useRef<typeof import('./ui/canvas-overlays') | null>(null);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);
  // ツール変更・ページ切替では入力中の文字を確定せずに破棄する。
  useEffect(() => setTextDraft(null), [s.tool, s.pageSession]);
  // 二重確定を防ぐため、最新の入力状態を ref でも持つ。
  const textDraftRef = useRef<TextDraft | null>(null);
  textDraftRef.current = textDraft;
  // ステージ外(ステータスバー等)の pointerdown でも入力を確定して閉じる。開いている間だけ登録する。
  const hasTextDraft = textDraft !== null;
  useEffect(() => {
    if (!hasTextDraft) return undefined;
    const commitFromInput = () => {
      const input = document.querySelector<HTMLInputElement>('.canvas-text-popover input');
      commitTextRef.current(input?.value ?? '');
    };
    // ツールバー・ページバー・EX ドックのクリック完了待ち。effect 解除・次の pointerdown で止める。
    let stopPending: (() => void) | null = null;
    const onOutsideDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.('.canvas-text-popover')) return;
      // ステージ内はステージ側のハンドラが確定する。幅の調整(.ws-splitter)は入力を続ける。
      if (target?.closest?.('.stage, .ws-splitter')) return;
      // 左ツールバー・ページバー・EX ドック・浮動パレットはツール/ページを変える操作と変えない操作(色スワッチ、
      // 選択中のツール/ページ、設定タブ等)が混在するため、クリック完了後に判定する。
      // ツール・ページが変わっていれば useEffect 側で破棄済みなので何もしない。変わっていなければ確定する。
      if (target?.closest?.('.toolbar, .page-bar, .ex-dock, .floating-palette')) {
        stopPending?.();
        const { tool, pageSession } = useStore.getState();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const check = () => {
          stopPending?.();
          const now = useStore.getState();
          if (textDraftRef.current && now.tool === 'text' && tool === 'text' && now.pageSession === pageSession) {
            commitFromInput();
          }
        };
        const arm = (ms: number) => {
          clearTimeout(timer);
          timer = setTimeout(check, ms);
        };
        // click の後で判定する。pointerup 後に click が来ない場合の保険(click が来れば arm(0) で上書き)。
        // pointercancel(タッチのスクロール開始等)は即判定する。強制タイマーは置かない。
        const onClick = () => arm(0);
        const onUp = () => arm(100);
        const onCancel = () => arm(0);
        window.addEventListener('click', onClick, true);
        window.addEventListener('pointerup', onUp, true);
        window.addEventListener('pointercancel', onCancel, true);
        stopPending = () => {
          clearTimeout(timer);
          window.removeEventListener('click', onClick, true);
          window.removeEventListener('pointerup', onUp, true);
          window.removeEventListener('pointercancel', onCancel, true);
          stopPending = null;
        };
        return;
      }
      commitFromInput();
    };
    window.addEventListener('pointerdown', onOutsideDown, true);
    return () => {
      window.removeEventListener('pointerdown', onOutsideDown, true);
      stopPending?.();
    };
  }, [hasTextDraft]);
  const activeLayer = s.doc.layers.find((l) => l.id === s.doc.activeLayerId);
  // active layer ref: layer selection/content, doc id/size and rev: in-place edits + undo/redo.
  const layerSwatches = useMemo(
    () => s.activeLayerSwatches(),
    [activeLayer, s.doc.id, s.doc.width, s.doc.height, s.rev, s.activeLayerSwatches],
  );
  const openFile = async () => {
    try {
      const pendingImport = pickFile('.hitbook,.hitproj,.json,.psd,.clip,.png,.jpg,.jpeg,.webp,.gif,image/*').then(async (picked) => {
        if (!picked) return null;
        return (await import('./ui/decode-file')).decodeFile(picked);
      });
      const applied = await s.loadDocumentAsync(pendingImport.then((result) =>
        result ? ('book' in result ? result.book : 'json' in result ? result.json : result.doc) ?? null : null,
      ));
      if (!applied) return;
      const result = await pendingImport;
      if (result?.warnings.length) {
        notifyStudio('読み込み時の注意:\n' + result.warnings.join('\n'), 'warn');
      }
    } catch (err) {
      notifyStudio('読み込みに失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
    }
  };

  const stagePoint = (e: React.PointerEvent<HTMLElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return screenToDoc(e.clientX - rect.left, e.clientY - rect.top, s.viewport);
  };

  // ガイドは React の外で属性を直接更新し、ドラッグ中に App をコミットさせない。
  const space = useDragSpace(() => !!toolDrag.current?.marquee);
  const syncDragGuide = (drag: ToolDrag) => {
    const mod = overlayMod.current;
    if (!mod) {
      void import('./ui/canvas-overlays').then((m) => {
        overlayMod.current = m;
        if (toolDrag.current === drag) syncDragGuide(drag);
      }).catch(() => {});
      return;
    }
    drag.guide ??= mod.createStageDragGuide(drag.stage, drag.tool === 'gradient' ? 'gradient' : 'ellipse');
    drag.guide.update({ x: drag.startX, y: drag.startY }, { x: drag.lastX, y: drag.lastY }, useStore.getState().viewport);
  };
  const endToolDrag = () => {
    const drag = toolDrag.current;
    toolDrag.current = null;
    dragWindowCleanup.current?.();
    dragWindowCleanup.current = null;
    drag?.guide?.remove();
    // 捕捉していなければ NotFoundError になるだけなので無視する。
    if (drag) try { drag.stage.releasePointerCapture(drag.pointerId); } catch { /* ignore */ }
    return drag;
  };
  /** ドラッグの終了。ステージの捕捉フェーズと window の両方から呼ばれ、先に来た方だけが処理する。 */
  const finishToolDrag = (e: PointerEvent | React.PointerEvent<HTMLElement>, cancel: boolean) => {
    if (toolDrag.current?.pointerId !== e.pointerId) return;
    const drag = endToolDrag();
    if (!drag) return;
    // スプリッター上での解放は別操作の終わりなので、取り消しと同じく適用しない。
    // 捕捉成功中は target が stage になるので、座標からも判定する。
    const under = typeof document.elementFromPoint === 'function' && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)
      ? document.elementFromPoint(e.clientX, e.clientY) : null;
    if (cancel || (e.target as Element | null)?.closest?.('.ws-splitter') || under?.closest?.('.ws-splitter')) {
      // 取り消されたドラッグは適用しない。後続の pointerup も素通りさせる。
      try { drag.stage.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      return;
    }
    const st = useStore.getState();
    if (drag.pageSession !== st.pageSession || (drag.tool === 'gradient' && drag.layer !== st.doc.activeLayerId)) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = drag.stage.getBoundingClientRect();
    const point = screenToDoc(e.clientX - rect.left, e.clientY - rect.top, s.viewport);
    if (drag.tool === 'gradient') {
      s.applyGradient(drag.startX, drag.startY, point.x, point.y);
    } else {
      Object.assign(drag, drag.marquee!(point, e, space.current));
      const x = Math.min(drag.startX, drag.lastX);
      const y = Math.min(drag.startY, drag.lastY);
      const w = Math.abs(drag.lastX - drag.startX);
      const h = Math.abs(drag.lastY - drag.startY);
      if (w < 1 || h < 1) s.setSelection(null, drag.mode);
      else s.selectEllipse({ x, y, w, h }, drag.mode);
    }
    try { drag.stage.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };
  const finishToolDragRef = useRef(finishToolDrag);
  finishToolDragRef.current = finishToolDrag;

  const commitText = (text: string) => {
    const draft = textDraftRef.current;
    if (!draft) return;
    textDraftRef.current = null;
    setTextDraft(null);
    // 作業中レイヤーがグループの子なら、テキストレイヤーも同じグループの直上の子にする。
    if (text.trim()) addBesideActive(() => useStore.getState().createTextLayerAt(draft.x, draft.y, text));
  };
  const commitTextRef = useRef(commitText);
  commitTextRef.current = commitText;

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
            onOpenFile={openFile}
            toolPropsOpen={toolPropsOpen}
            onToggleToolProps={toggleToolProps}
            inspectorOpen={inspectorOpen && !inspectorReplaced}
            onToggleInspector={inspectorReplaced ? undefined : () => setInspectorOpen((v) => !v)}
            onResetPanelWidths={resetAllPanelWidths}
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
          key={s.pageSession}
          className="stage"
          tabIndex={s.tool === 'text' ? 0 : undefined}
          aria-label={s.tool === 'text' ? 'キャンバス(Enter または Space でテキスト入力を開始)' : undefined}
          onKeyDown={(e) => {
            if (s.tool !== 'text' || e.target !== e.currentTarget) return;
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            if (textDraftRef.current) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const left = rect.width / 2;
            const top = rect.height / 2;
            const point = screenToDoc(left, top, s.viewport);
            setTextDraft({ left, top, x: point.x, y: point.y });
          }}
          onPointerDownCapture={(e) => {
            // 入力欄の中の操作は確定も破棄もしない。
            if ((e.target as Element).closest?.('.canvas-text-popover')) return;
            // 主ボタン以外はツール操作にしない。既定動作と伝播は止めず、中ボタンの画面移動などに渡す。
            if (e.button !== 0) return;
            if (s.tool === 'select-ellipse' &&
              movesBoundary(e, stagePoint(e), s.doc.selection, s.selectionOptions)) return;
            if (s.tool === 'magic-wand') {
              e.preventDefault();
              e.stopPropagation();
              const point = stagePoint(e);
              s.magicWandSelectAt(point.x, point.y, undefined, undefined, gestureMode(e, s.selectionOptions));
              return;
            }
            if (s.tool === 'pen') {
              e.preventDefault();
              e.stopPropagation();
              const point = stagePoint(e);
              s.addPenPoint(point.x, point.y);
              return;
            }
            if (s.tool === 'gradient' || s.tool === 'select-ellipse') {
              // ドラッグ中の別ポインタ(手のひら等)は始点にしない。
              const active = toolDrag.current;
              if (active && active.pointerId !== e.pointerId && active.stage.isConnected) return;
              e.preventDefault();
              e.stopPropagation();
              endToolDrag();
              const point = stagePoint(e);
              const drag: ToolDrag = {
                tool: s.tool,
                pointerId: e.pointerId,
                pageSession: s.pageSession,
                layer: s.doc.activeLayerId,
                startX: point.x,
                startY: point.y,
                lastX: point.x,
                lastY: point.y,
                mode: gestureMode(e, s.selectionOptions),
                marquee: s.tool === 'select-ellipse' ? marqueeDrag(point, e, s.selectionOptions) : undefined,
                hadButtons: e.buttons > 0,
                stage: e.currentTarget,
                guide: null,
              };
              toolDrag.current = drag;
              // 捕捉に失敗してもステージ外の解放・取り消しを回収する。終了時(endToolDrag)とアンマウントで外す。
              const onWindowUp = (ev: PointerEvent) => finishToolDragRef.current(ev, false);
              const onWindowCancel = (ev: PointerEvent) => finishToolDragRef.current(ev, true);
              // ウィンドウ外で離した後の同じポインタの押下・ステージ外でのボタン無しの移動は別操作なので、古いドラッグを適用せず破棄する。
              const onWindowAbort = (ev: PointerEvent) => {
                if (ev.pointerId === drag.pointerId && (ev.type === 'pointerdown' || (ev.buttons === 0 && (drag.hadButtons || !drag.stage.contains(ev.target as Node | null))))) endToolDrag();
              };
              window.addEventListener('pointerup', onWindowUp);
              window.addEventListener('pointercancel', onWindowCancel);
              window.addEventListener('pointerdown', onWindowAbort, true);
              window.addEventListener('pointermove', onWindowAbort, true);
              // フォーカスを失うと解放・取り消しが届かないことがあるので、ドラッグごと破棄する。
              const onWindowBlur = () => endToolDrag();
              window.addEventListener('blur', onWindowBlur);
              dragWindowCleanup.current = () => {
                window.removeEventListener('blur', onWindowBlur);
                window.removeEventListener('pointerup', onWindowUp);
                window.removeEventListener('pointercancel', onWindowCancel);
                window.removeEventListener('pointerdown', onWindowAbort, true);
                window.removeEventListener('pointermove', onWindowAbort, true);
              };
              syncDragGuide(drag);
              try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* NotFoundError: ドラッグ状態は維持 */ }
              return;
            }
            if (s.tool !== 'text') return;
            e.preventDefault();
            e.stopPropagation();
            if (textDraft) {
              // 外側の pointerdown は入力中の文字を確定するだけで、新しい入力欄は開かない。
              const input = e.currentTarget.querySelector<HTMLInputElement>('.canvas-text-popover input');
              commitText(input?.value ?? '');
              return;
            }
            const rect = e.currentTarget.getBoundingClientRect();
            const point = stagePoint(e);
            setTextDraft({ left: e.clientX - rect.left, top: e.clientY - rect.top, x: point.x, y: point.y });
          }}
          onPointerMoveCapture={(e) => {
            const drag = toolDrag.current;
            if (!drag || drag.pointerId !== e.pointerId) return;
            const point = stagePoint(e);
            if (drag.marquee) Object.assign(drag, drag.marquee(point, e, space.current));
            else { drag.lastX = point.x; drag.lastY = point.y; }
            syncDragGuide(drag);
          }}
          onPointerCancelCapture={(e) => finishToolDrag(e, true)}
          onLostPointerCapture={(e) => {
            // 捕捉を失ったドラッグ(ウィンドウ外での解放・他要素への奪取)は取り消しと同じく何も適用しない。
            if (toolDrag.current?.pointerId === e.pointerId) endToolDrag();
          }}
          onPointerUpCapture={(e) => finishToolDrag(e, false)}
        >
          <LazyPart><Canvas /></LazyPart>
          {textDraft && (
            <LazyPart fallback={null}>
              <CanvasTextPopover
                left={textDraft.left}
                top={textDraft.top}
                onCommit={commitText}
                onCancel={() => setTextDraft(null)}
              />
            </LazyPart>
          )}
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
