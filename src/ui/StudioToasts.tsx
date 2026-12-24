import { useCallback, useEffect, useRef, useState } from 'react';
import type { StudioTone } from './studio-notify';

interface Toast { id: number; message: string; tone: StudioTone }

const MAX_TOASTS = 3;
const INFO_MS = 4000;

/** hit:toast を window で受けて積むトーストホスト。常時描画し、error だけ role="alert" を持つ。 */
export function StudioToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastsRef = useRef<Toast[]>([]);
  const timers = useRef(new Map<number, number>());
  const nextId = useRef(0);

  const dismiss = useCallback((id: number) => {
    window.clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    toastsRef.current = toastsRef.current.filter((t) => t.id !== id);
    setToasts(toastsRef.current);
  }, []);

  useEffect(() => {
    const pending = timers.current;
    const onToast = (event: Event) => {
      const { message, tone } = (event as CustomEvent<{ message: string; tone: StudioTone }>).detail;
      event.preventDefault();
      const id = nextId.current++;
      // 更新関数は純粋に保つ(StrictMode で二重実行される)。タイマー解除は外で行う。
      const next = [...toastsRef.current, { id, message, tone }];
      // 溢れたらトーンに関わらず常に最古(先頭)を捨て、最新 MAX_TOASTS 件を残す。
      for (const evicted of next.splice(0, Math.max(0, next.length - MAX_TOASTS))) {
        window.clearTimeout(pending.get(evicted.id));
        pending.delete(evicted.id);
      }
      toastsRef.current = next;
      setToasts(next);
      if (tone === 'info') pending.set(id, window.setTimeout(() => dismiss(id), INFO_MS));
    };
    window.addEventListener('hit:toast', onToast);
    return () => {
      window.removeEventListener('hit:toast', onToast);
      pending.forEach((timer) => window.clearTimeout(timer));
      pending.clear();
    };
  }, [dismiss]);

  return (
    <div className="studio-toasts" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className="studio-toast" data-tone={toast.tone} role={toast.tone === 'error' ? 'alert' : undefined}>
          <div className="studio-toast-text">{toast.message}</div>
          <button type="button" aria-label="通知を閉じる" onClick={() => dismiss(toast.id)}>×</button>
        </div>
      ))}
    </div>
  );
}
