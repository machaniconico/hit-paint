import { useLayoutEffect, useRef } from 'react';
import type { ToolId } from '../types';
import { isModalOpen, topmostOpenMenu } from './menu-popover';
import { isGraphKeyboardEvent } from './graph-keyboard-scope';
import { useStore } from '../state/store';
import { notifyStudio } from './studio-notify';

type Session = ReturnType<typeof import('./selection-session').createSelectionSession>;
type Action = (session: Session) => void;

export function useSelectionSession(tool: ToolId, redraw: () => void) {
  const enabled = ['select-polygon', 'select-magnetic', 'quick-select', 'select-row', 'select-col'].includes(tool);
  const frame = useStore(s => s.timeline.frames[s.timeline.currentIndex]?.id);
  const geometry = useStore(s => s.doc.width + 'x' + s.doc.height);
  const quick = useStore(s => s.quickMaskMode);
  const session = useRef<Session>();
  const send = useRef<(action: Action) => void>(() => {});
  useLayoutEffect(() => {
    if (!enabled) return;
    // Keep clicks and key presses in order even on a cold chunk load.
    let pending: Action[] | undefined = [];
    send.current = action => session.current ? action(session.current) : pending?.push(action);
    void import('./selection-session').then(({ createSelectionSession }) => {
      if (!pending) return;
      const current = session.current = createSelectionSession(redraw);
      for (const action of pending) action(current);
      pending = undefined;
    }).catch(error => {
      if (pending) notifyStudio('選択ツールを読み込めませんでした: ' + error, 'error');
      pending = undefined;
    });
    function keydown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || isModalOpen() || topmostOpenMenu()
        || (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable=true]'))) return;
      if (!['Enter','Escape','Backspace','Delete'].includes(e.key)) return;
      if (isGraphKeyboardEvent(e)) return;
      if (e.key === 'Enter' && e.target instanceof Element && e.target.closest('button,summary,a')) return;
      if (!session.current?.active && !pending?.length) return;
      e.preventDefault();
      send.current(s => s.key(e.key));
    }
    window.addEventListener('keydown', keydown, true);
    return () => {
      pending = undefined;
      session.current = undefined;
      send.current = () => {};
      window.removeEventListener('keydown', keydown, true);
    };
  }, [enabled, tool, redraw, frame, geometry, quick]);
  return { enabled, session, send: (action: Action) => send.current(action) };
}
