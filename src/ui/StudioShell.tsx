/**
 * Phase 6: StudioShell (<= 120 lines) integrating ShortcutService (250ms temp switch + IME guard)
 * and the lazy-loaded 12-Palette ExStudioDock.
 */
import { createContext, lazy, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useStore } from '../state/store';
import { LazyPart } from './LazyPart';
import { StudioToasts } from './StudioToasts';
import { notifyStudio } from './studio-notify';
import { useMediaQuery } from './use-ui-state';
import { FloatingPaletteProvider } from './floating-palettes';
import { closeMenu, isEscapeHandled, isModalOpen, markEscapeHandled, topmostOpenMenu } from './menu-popover';
import type { PanelId } from './panel-widths';

const ExStudioDock = lazy(() =>
  import('./palettes/ExStudioDock').then((m) => ({ default: m.ExStudioDock })),
);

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
    void import('./input/shortcut-service').then(({ ShortcutService }) => {
      if (cancelled) return;
      const shortcuts = new ShortcutService(
        () => useStore.getState().tool,
        (t) => useStore.getState().setTool(t),
      );
      const onDown = (e: KeyboardEvent) => {
        const t = e.target as HTMLElement | null;
        if (e.key === 'Escape' && (isEscapeHandled(e) || e.defaultPrevented)) return;
        // 祖先(.studio-shell など)の inert も拾うため closest で見る(onUp と同じ)。
        if (mainColumn.current?.closest('[inert]') || isModalOpen()) return;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
        shortcuts.handleKeyDown(e);
      };
      const onUp = (e: KeyboardEvent) => {
        // 背面が inert(重ね表示のドックが開いている)間は、押下中の一時切替も捨てて元へ戻さない。
        if (mainColumn.current?.closest('[inert]') || isModalOpen()) {
          shortcuts.cancelHold();
          return;
        }
        shortcuts.handleKeyUp(e);
      };
      window.addEventListener('keydown', onDown);
      window.addEventListener('keyup', onUp);
      cleanup = () => {
        window.removeEventListener('keydown', onDown);
        window.removeEventListener('keyup', onUp);
      };
    }).catch((err: unknown) => {
      notifyStudio('ショートカットの読み込みに失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
    });
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, []);

  return (
    <div className="studio-shell" data-handed={leftHanded ? 'left' : undefined} data-ex-open={exDockOpen || undefined}
      style={{ display: 'flex', flex: 1, minHeight: 0, width: '100%' }}>
      <div ref={mainColumn} style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0 }}>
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
      <StudioToasts />
    </div>
  );
}
