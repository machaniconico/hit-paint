import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { StudioTone } from './studio-notify';

export interface ToastDetail { message: string; tone: StudioTone }
interface Toast extends ToastDetail { id: number }

export interface ToastChannel {
  pending: ToastDetail[];
  receive?: (detail: ToastDetail) => void;
}

const MAX_TOASTS = 3;
const INFO_MS = 4000;

/** 通知を積み、error だけ role="alert" を持つ。 */
export default function StudioToasts({ channel }: { channel: ToastChannel }) {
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

  useLayoutEffect(() => {
    const pending = timers.current;
    const startTimer = ({ id, tone }: Toast) => {
      if (tone === 'info') pending.set(id, window.setTimeout(() => dismiss(id), INFO_MS));
    };
    // StrictMode can reconnect the effect after it has drained the initial queue.
    toastsRef.current.forEach(startTimer);
    channel.receive = (detail) => {
      const id = nextId.current++;
      const toast = { id, ...detail };
      // 同じフレームの通知は、React の描画を待たず最新のキューへ積む。
      const next = [...toastsRef.current, toast];
      // 溢れたらトーンに関わらず常に最古(先頭)を捨て、最新 MAX_TOASTS 件を残す。
      for (const evicted of next.splice(0, Math.max(0, next.length - MAX_TOASTS))) {
        window.clearTimeout(pending.get(evicted.id));
        pending.delete(evicted.id);
      }
      toastsRef.current = next;
      setToasts(next);
      startTimer(toast);
    };
    channel.pending.forEach(channel.receive);
    channel.pending = [];
    return () => {
      channel.receive = undefined;
      pending.forEach((timer) => window.clearTimeout(timer));
      pending.clear();
    };
  }, [channel, dismiss]);

  return (
    <>
      {toasts.map((toast) => (
        <div key={toast.id} className="studio-toast" data-tone={toast.tone} role={toast.tone === 'error' ? 'alert' : undefined}>
          <div className="studio-toast-text">{toast.message}</div>
          <button type="button" aria-label="通知を閉じる" onClick={() => dismiss(toast.id)}>×</button>
        </div>
      ))}
    </>
  );
}
