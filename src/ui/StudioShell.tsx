/**
 * Phase 6: StudioShell (<= 120 lines) integrating ShortcutService (250ms temp switch + IME guard)
 * and the lazy-loaded 12-Palette ExStudioDock.
 */
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { useStore } from '../state/store';
import { ShortcutService } from './input/shortcut-service';

const ExStudioDock = lazy(() =>
  import('./palettes/ExStudioDock').then((m) => ({ default: m.ExStudioDock })),
);

export interface StudioShellProps {
  readonly children: ReactNode;
  readonly showExDockByDefault?: boolean;
}

export function StudioShell({ children, showExDockByDefault = false }: StudioShellProps) {
  const [exDockOpen, setExDockOpen] = useState(showExDockByDefault);

  useEffect(() => {
    const shortcuts = new ShortcutService(
      () => useStore.getState().tool,
      (t) => useStore.getState().setTool(t),
    );
    const onDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      shortcuts.handleKeyDown(e);
    };
    const onUp = (e: KeyboardEvent) => {
      shortcuts.handleKeyUp(e);
    };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
    };
  }, []);

  return (
    <div className="studio-shell" style={{ display: 'flex', flex: 1, minHeight: 0, width: '100%' }}>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0 }}>
        {children}
      </div>
      {exDockOpen ? (
        <Suspense fallback={<aside className="ex-dock"><div className="ex-status" style={{ padding: 8 }}>EX Studio 読込中…</div></aside>}>
          <ExStudioDock />
        </Suspense>
      ) : null}
      <button
        type="button"
        aria-label="EX Studio パレット切替"
        onClick={() => setExDockOpen((v) => !v)}
        className="ex-btn primary"
        style={{ position: 'fixed', right: 8, bottom: 8, zIndex: 50 }}
      >
        {exDockOpen ? 'EX 閉じる' : 'EX Studio'}
      </button>
    </div>
  );
}
