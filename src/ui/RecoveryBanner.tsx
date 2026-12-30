import { useId, useLayoutEffect, useRef } from 'react';
import { isEscapeHandled, isModalOpen, markEscapeHandled } from './menu-popover';
import '../styles/recovery-banner.css';
import type { ReactElement } from 'react'
import type { AutosaveRef } from '../platform/browser/autosave-store'
import type { RecoveryView } from './autosave-controller'

export interface RecoveryBannerProps {
  readonly view: RecoveryView
  onRestore(ref: AutosaveRef): void
  onDiscard(ref: AutosaveRef): void
  onDismiss(ref: AutosaveRef): void
}

export default function RecoveryBanner({ view, onRestore, onDiscard, onDismiss }: RecoveryBannerProps): ReactElement {
  const { candidate, busy, restoreBlockedReason, error } = view;
  const id = useId();
  const region = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const saved = new Date(candidate.savedAt);
  const pending = busy !== null;

  useLayoutEffect(() => {
    const node = region.current!;
    return () => {
      const target = previous.current;
      if (node.contains(document.activeElement) && target?.isConnected && !target.closest('[inert]')) target.focus();
    };
  }, []);

  useLayoutEffect(() => {
    if (region.current?.contains(document.activeElement)) heading.current?.focus();
  }, [candidate, pending]);

  return (
    <section ref={region} className="recovery-banner" role="region" aria-labelledby={id}
      aria-describedby={id + '-description'}
      onFocus={event => {
        const from = event.relatedTarget;
        if (from instanceof HTMLElement && !event.currentTarget.contains(from)) previous.current = from;
      }}
      onKeyDown={event => {
        const key = event.nativeEvent;
        if (key.key !== 'Escape' || pending || key.isComposing || key.keyCode === 229 ||
          key.defaultPrevented || isEscapeHandled(key) || isModalOpen() ||
          !event.currentTarget.contains(document.activeElement) || event.currentTarget.closest('[inert]')) return;
        event.preventDefault();
        markEscapeHandled(key);
        onDismiss(candidate);
      }}>
      <div className="recovery-banner-details">
        <h2 ref={heading} id={id} tabIndex={-1}>未保存の作品を復元できます</h2>
        <div className="recovery-banner-meta">
          <strong>{candidate.documentName.trim() || '無題'}</strong>
          <span>{candidate.pageCount} ページ</span>
          {Number.isFinite(saved.getTime()) && <time dateTime={saved.toISOString()}>{saved.toLocaleString('ja-JP')}</time>}
        </div>
        <div id={id + '-description'}>破棄すると、この自動保存データは削除されます</div>
        <div role="status">{busy === 'restore' ? '復元中' : busy === 'discard' ? '破棄中' :
          restoreBlockedReason ? (restoreBlockedReason === error ? null : restoreBlockedReason) :
            <span className="recovery-banner-announcement">自動保存データが見つかりました</span>}</div>
        {error && <div role="alert">{error}</div>}
      </div>
      <div className="recovery-banner-actions" aria-busy={pending}>
        <button type="button" className="recovery-banner-button" disabled={pending || !!restoreBlockedReason}
          onClick={() => onRestore(candidate)}>復元する</button>
        <button type="button" className="recovery-banner-button" disabled={pending}
          onClick={() => onDiscard(candidate)}>破棄する</button>
        <button type="button" className="recovery-banner-button" disabled={pending}
          onClick={() => onDismiss(candidate)}>閉じる</button>
      </div>
    </section>
  );
}
