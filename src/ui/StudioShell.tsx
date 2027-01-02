/**
 * Phase 6: StudioShell (<= 120 lines) integrating ShortcutService (250ms temp switch + IME guard)
 * and the lazy-loaded 12-Palette ExStudioDock.
 */
import { createContext, lazy, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { LazyPart } from './LazyPart';
import type { ToastChannel, ToastDetail } from './StudioToasts';
import { notifyFallback, notifyStudio } from './studio-notify';
import { hasUnsavedWorkspaceChanges } from './document-dirty';
import { useMediaQuery } from './use-ui-state';
import { FloatingPaletteProvider } from './floating-palettes';
import { closeMenu, isEscapeHandled, isModalOpen, markEscapeHandled, topmostOpenMenu } from './menu-popover';
import type { PanelId } from './panel-widths';
import { useStore } from '../state/store';

const AutosaveRecoveryHost = lazy(() => import('./AutosaveRecoveryHost'));

function hasIndexedDB() {
  try { return typeof indexedDB !== 'undefined'; }
  catch { return true; } // アクセス拒否はホストで処理
}

const ExStudioDock = lazy(() =>
  import('./palettes/ExStudioDock').then((m) => ({ default: m.ExStudioDock })),
);

function ToastHost() {
  const [StudioToasts, setStudioToasts] = useState<typeof import('./StudioToasts').default>();
  const channel = useRef<ToastChannel>({ pending: [] });
  useLayoutEffect(() => {
    let loading: Promise<void> | undefined;
    const onToast = (event: Event) => {
      const detail = (event as CustomEvent<ToastDetail>).detail;
      event.preventDefault();
      if (channel.current.receive) channel.current.receive(detail);
      else {
        // Only StudioToasts limits visible messages. The alert fallback needs them all.
        channel.current.pending.push(detail);
        loading ??= import('./StudioToasts').then(
          (module) => setStudioToasts(() => module.default),
          () => {
            loading = undefined;
            for (const toast of channel.current.pending.splice(0)) notifyFallback(toast.message);
          },
        );
      }
    };
    window.addEventListener('hit:toast', onToast);
    return () => window.removeEventListener('hit:toast', onToast);
  }, []);
  return (
    <div className="studio-toasts" aria-live="polite">
      {StudioToasts && <StudioToasts channel={channel.current} />}
    </div>
  );
}

const Splitter = lazy(() => import('./WorkspaceSplitter'));
const HandedContext = createContext({ leftHanded: false, toggleHanded: () => {} });
const HANDED_STORAGE_KEY = 'hitpaint.handed.v1';

export function useHandedLayout() {
  return useContext(HandedContext);
}

/** パネル幅のスプリッター。本体は遅延読込。 */
export function PanelSplitter({ panel }: { panel: PanelId }) {
  const { leftHanded } = useHandedLayout();
  return (
    <LazyPart>
      <Splitter panel={panel} leftHanded={leftHanded} />
    </LazyPart>
  );
}

const ExDockContext = createContext({ open: false, toggle: () => {} });

export function useExDockOpen() {
  return useContext(ExDockContext).open;
}

export function useExDock() {
  return useContext(ExDockContext);
}

/** StudioShell の Escape 集約ハンドラが送る通知。受け手は自分の Escape 処理を持たず、これで閉じる。 */
export const CANCEL_TEXT_INPUT_EVENT = 'hitpaint:cancel-text-input';
export const DISARM_PAGE_DELETE_EVENT = 'hitpaint:disarm-page-delete';

export interface EscapeLayers {
  readonly textInput: boolean;
  readonly fileMenu: boolean;
  readonly pageDeleteArmed: boolean;
  /** 760px 以下で EX ドックが重ね表示されている。 */
  readonly overlayDock: boolean;
}
export type EscapeTarget = keyof EscapeLayers;

/** AC-11: 1 回の Escape で閉じる最前面。優先順 テキスト入力 > ファイルメニュー > 削除武装 > 重ね表示ドック。 */
export function escapeTarget(layers: EscapeLayers): EscapeTarget | null {
  const order: readonly EscapeTarget[] = ['textInput', 'fileMenu', 'pageDeleteArmed', 'overlayDock'];
  return order.find((key) => layers[key]) ?? null;
}

/** EX ドックの開閉ボタン。StudioShell 配下の任意の位置(メニューバー右端)に置く。 */
export function ExStudioToggle() {
  const { open, toggle } = useContext(ExDockContext);
  return (
    <button
      type="button"
      aria-label="EX Studio パレット切替"
      aria-pressed={open}
      onClick={toggle}
      className="ex-btn primary ex-toggle"
    >
      {open ? 'EX 閉じる' : 'EX Studio'}
    </button>
  );
}

const DOCK_FIT_MARGIN = 24;

/** 文書が .stage に収まらないときだけ中央へ縮小する。拡大して作業中(105% 超)は触らない。 */
function fitStageIfClipped(sw: number, sh: number): void {
  const { doc, viewport: { zoom, rotation, panX, panY }, setViewport } = useStore.getState();
  if (!(sw > DOCK_FIT_MARGIN * 2 && sh > DOCK_FIT_MARGIN * 2) || zoom > 1.05) return;
  const cos = Math.cos(rotation), sin = Math.sin(rotation);
  const { width, height } = doc;
  const clipped = [[0, 0], [width, 0], [0, height], [width, height]].some(([x, y]) => {
    const sx = panX + (x * cos - y * sin) * zoom;
    const sy = panY + (x * sin + y * cos) * zoom;
    return sx < -0.5 || sx > sw + 0.5 || sy < -0.5 || sy > sh + 0.5;
  });
  if (!clipped) return;
  const w = Math.abs(width * cos) + Math.abs(height * sin);
  const h = Math.abs(width * sin) + Math.abs(height * cos);
  const next = Math.min(zoom, (sw - DOCK_FIT_MARGIN * 2) / w, (sh - DOCK_FIT_MARGIN * 2) / h);
  setViewport({
    zoom: next,
    panX: (sw - (width * cos - height * sin) * next) / 2,
    panY: (sh - (width * sin + height * cos) * next) / 2,
  });
}

/** 遅延パネルの幅を反映し、手動でビューポートを操作した時点で自動フィットを終了する。 */
function watchStageForInitialFit(stage: Element): () => void {
  let stopped = false;
  let fitting = false;
  let frame = 0;
  let width = 0;
  let height = 0;

  const check = () => {
    if (stopped) return;
    const { clientWidth, clientHeight } = stage;
    if (clientWidth === width && clientHeight === height) return;
    width = clientWidth;
    height = clientHeight;
    fitting = true;
    try { fitStageIfClipped(width, height); }
    finally { fitting = false; }
  };
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    observer?.disconnect();
    unsubscribe();
    if (!observer) cancelAnimationFrame(frame);
  };
  const unsubscribe = useStore.subscribe((state, previous) => {
    if (!fitting && state.viewport !== previous.viewport) stop();
  });
  const poll = () => {
    check();
    if (!stopped) frame = requestAnimationFrame(poll);
  };
  if (observer) observer.observe(stage);
  else frame = requestAnimationFrame(poll);
  return stop;
}

export interface StudioShellProps {
  readonly children: ReactNode;
  readonly showExDockByDefault?: boolean;
}

export function StudioShell({ children, showExDockByDefault = false }: StudioShellProps) {
  const [exDockOpen, setExDockOpen] = useState(showExDockByDefault);
  const [leftHanded, setLeftHanded] = useState(() => {
    try { return localStorage.getItem(HANDED_STORAGE_KEY) === 'left'; }
    catch { return false; }
  });
  const toggleHanded = () => {
    const next = !leftHanded;
    setLeftHanded(next);
    try { localStorage.setItem(HANDED_STORAGE_KEY, next ? 'left' : 'right'); }
    catch { /* 保存できなくても今のセッションには反映する。 */ }
  };
  const overlay = useMediaQuery('(max-width: 760px)');
  const mainColumn = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(exDockOpen);
  const closeDock = () => setExDockOpen(false);

  useLayoutEffect(() => {
    const stage = mainColumn.current?.querySelector('.stage');
    if (stage) return watchStageForInitialFit(stage);
  }, []);

  // 重ね表示中は背面を操作不能にする。閉じたらトグルへフォーカスを戻す。
  const overlayDockOpen = exDockOpen && overlay;
  const overlayDockRef = useRef(overlayDockOpen);
  overlayDockRef.current = overlayDockOpen;
  useEffect(() => {
    mainColumn.current?.toggleAttribute('inert', overlayDockOpen);
  }, [overlayDockOpen]);
  // Escape の判定はここ 1 か所(window capture)。押下時点の状態から最前面を 1 つだけ閉じ、以降のリスナへは流さない。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // IME 変換中の Escape は変換の取り消しなので何もしない(keyCode 229 は isComposing が立たない環境向け)。
      if (e.key !== 'Escape' || isEscapeHandled(e) || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      // モーダルの Escape はダイアログ自身が閉じる。背面の層は触らない。
      if (isModalOpen()) return;
      const menu = topmostOpenMenu();
      const target = escapeTarget({
        textInput: document.querySelector('form.canvas-text-popover') !== null,
        fileMenu: menu !== null,
        pageDeleteArmed: document.querySelector('.page-bar [data-armed="true"]') !== null,
        overlayDock: overlayDockRef.current,
      });
      if (!target) return;
      if (target === 'overlayDock' && e.target instanceof Element &&
        e.target.closest('[data-camera-editing="true"], [data-audio-editing="true"]')) return;
      e.preventDefault();
      markEscapeHandled(e);
      if (target === 'textInput') window.dispatchEvent(new Event(CANCEL_TEXT_INPUT_EVENT));
      else if (target === 'fileMenu' && menu) closeMenu(menu);
      else if (target === 'pageDeleteArmed') window.dispatchEvent(new Event(DISARM_PAGE_DELETE_EVENT));
      else setExDockOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);
  useEffect(() => {
    // モーダル表示中は背面へフォーカスを移さない(下の effect も同じ)。
    if (wasOpen.current && !exDockOpen && overlay && !isModalOpen()) {
      document.querySelector<HTMLElement>('.ex-toggle')?.focus();
    }
    wasOpen.current = exDockOpen;
  }, [exDockOpen, overlay]);
  // 開いたまま幅が狭まり重ね表示になったら、背面が inert になるのでフォーカスをドックの閉じるボタンへ移す。
  const wasOverlay = useRef(overlay);
  useEffect(() => {
    if (exDockOpen && overlay && !wasOverlay.current && !isModalOpen() && !document.activeElement?.closest('.ex-dock')) {
      document.querySelector<HTMLElement>('.ex-dock-close')?.focus();
    }
    wasOverlay.current = overlay;
  }, [exDockOpen, overlay]);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    let cancelled = false;
    let stopDesktop: (() => void) | undefined;
    if ('__TAURI_INTERNALS__' in window) {
      void import('./desktop-session').then(m => {
        if (!cancelled) stopDesktop = m.initDesktopIntegration();
      }).catch(console.error);
    }
    void import('./input/shortcut-service').then(({ bindToolShortcuts }) => {
      if (!cancelled) cleanup = bindToolShortcuts(() => mainColumn.current);
    }).catch((err: unknown) => {
      notifyStudio('ショートカットの読み込みに失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
    });
    return () => {
      cancelled = true;
      cleanup?.();
      stopDesktop?.();
    };
  }, []);
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (hasUnsavedWorkspaceChanges()) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  return (
    <div className="studio-shell" data-handed={leftHanded ? 'left' : undefined} data-ex-open={exDockOpen || undefined}
      style={{ display: 'flex', flex: 1, minHeight: 0, width: '100%' }}
      onDragOver={(e) => {
        const dt = e.dataTransfer;
        if (dt && (Array.from(dt.types ?? []).includes('Files') || (dt.files?.length ?? 0) > 0)) {
          e.preventDefault();
        }
      }}
      onDrop={(e) => {
        const files = Array.from(e.dataTransfer?.files ?? []);
        if (!files.length) return;
        e.preventDefault();
        void import('./desktop-session')
          .then(({ handleDroppedFiles }) => handleDroppedFiles(files))
          .catch((err: unknown) => notifyStudio(
            'ファイルを開けませんでした: ' + (err instanceof Error ? err.message : String(err)), 'error',
          ));
      }}>
      <div ref={mainColumn} style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0 }}>
        {hasIndexedDB() && <LazyPart><AutosaveRecoveryHost /></LazyPart>}
        <HandedContext.Provider value={{ leftHanded, toggleHanded }}>
          <ExDockContext.Provider value={{ open: exDockOpen, toggle: () => setExDockOpen((v) => !v) }}>
            <FloatingPaletteProvider>{children}</FloatingPaletteProvider>
          </ExDockContext.Provider>
        </HandedContext.Provider>
      </div>
      {exDockOpen ? <div className="ex-dock-backdrop" aria-hidden="true" onClick={closeDock} /> : null}
      {exDockOpen ? <PanelSplitter panel="ex" /> : null}
      {exDockOpen ? (
        <LazyPart>
          <ExStudioDock onClose={closeDock} />
        </LazyPart>
      ) : null}
      <ToastHost />
    </div>
  );
}
