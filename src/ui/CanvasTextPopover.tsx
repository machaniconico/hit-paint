import { useEffect, useLayoutEffect, useRef } from 'react';
import { CANCEL_TEXT_INPUT_EVENT } from './StudioShell';
import { markEscapeHandled } from './menu-popover';

interface CanvasTextPopoverProps {
  /** ステージ左上からのクリック位置(px)。 */
  left: number;
  top: number;
  onCommit(text: string): void;
  onCancel(): void;
}

/** text ツールのステージ上入力欄。値は非制御にして、打鍵ごとの再レンダーを避ける。 */
export function CanvasTextPopover({ left, top, onCommit, onCancel }: CanvasTextPopoverProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    // ステージの右端・下端で切れないよう、実寸を測って内側へ寄せる。
    const form = formRef.current;
    const stage = form?.parentElement;
    if (!form || !stage) return;
    const clamp = () => {
      // 右端に寄ったままだと折り返して縮んだ寸法を測るので、いったん原点に置いて測る。
      form.style.left = '0px';
      form.style.top = '0px';
      // CSS の max-width: calc(100% - 8px) と同じ値を、実寸で確定させる。
      if (stage.clientWidth > 0) form.style.maxWidth = `${Math.max(0, stage.clientWidth - 8)}px`;
      const { offsetWidth, offsetHeight } = form;
      const fit = (wanted: number, room: number) => (offsetWidth === 0 ? wanted : Math.min(wanted, Math.max(0, room)));
      // 常にクリック位置(props)から計算するので、ステージが広がれば元の位置へ戻る。
      form.style.left = `${fit(left, stage.clientWidth - offsetWidth)}px`;
      form.style.top = `${fit(top, stage.clientHeight - offsetHeight)}px`;
    };
    clamp();
    // スプリッターでの幅変更は window resize を起こさないので、ステージ自体を監視する。
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', clamp);
      return () => window.removeEventListener('resize', clamp);
    }
    const observer = new ResizeObserver(clamp);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [left, top]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // フォーカス位置によらない Escape は StudioShell の集約ハンドラが判定し、この通知で閉じる。
  useEffect(() => {
    const cancel = () => onCancel();
    window.addEventListener(CANCEL_TEXT_INPUT_EVENT, cancel);
    return () => window.removeEventListener(CANCEL_TEXT_INPUT_EVENT, cancel);
  }, [onCancel]);

  return (
    <form
      ref={formRef}
      className="canvas-text-popover"
      aria-label="テキスト入力"
      style={{ left, top }}
      onSubmit={(e) => {
        e.preventDefault();
        onCommit(inputRef.current?.value ?? '');
      }}
    >
      <input
        ref={inputRef}
        type="text"
        aria-label="テキストを入力"
        placeholder="テキストを入力"
        onKeyDown={(e) => {
          // 入力中のキーをツール切替などのショートカットへ流さない。
          // Escape は外部 window リスナへ届けたまま、処理済み印で二重処理だけ防ぐ。
          if (e.key === 'Escape') markEscapeHandled(e.nativeEvent);
          else e.stopPropagation();
          const composing = e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229;
          if (e.key === 'Escape') {
            // IME 変換中の Escape は変換の取り消しなので、入力自体はキャンセルしない。
            if (composing) return;
            e.preventDefault();
            onCancel();
          } else if (e.key === 'Enter' && composing) {
            // IME の変換確定 Enter ではレイヤーを作らない。
            e.preventDefault();
          }
        }}
      />
      <button type="submit" className="canvas-text-confirm" aria-label="テキストを確定">確定</button>
      <button type="button" className="canvas-text-cancel" aria-label="キャンセル" onClick={onCancel}>キャンセル</button>
    </form>
  );
}
