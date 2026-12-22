/**
 * メニューバーのポップオーバー(<details class="menu-popover">)の最前面判定。
 * StudioShell(初期バンドル)と FileMenus(遅延読込)で共有するため、依存を持たない小さなモジュールに置く。
 */
let openSeq = 0;

/** Escape の処理済み印。stopPropagation の代わりに、外部 window リスナへ届けたまま二重処理だけ防ぐ。 */
const handledEscapes = new WeakSet<Event>();
export function markEscapeHandled(e: Event): void {
  handledEscapes.add(e);
}
export function isEscapeHandled(e: Event): boolean {
  return handledEscapes.has(e);
}

/** モーダルダイアログの表示中は、背面向けのグローバルショートカットと Escape 処理を止める。 */
export function isModalOpen(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
}

/** toggle で開いた順を記録する。値が大きいほど後に開いた(最前面)。 */
export function markMenuOpened(menu: HTMLDetailsElement) {
  menu.dataset.openSeq = String(++openSeq);
}

/** 開いているメニューのうち最後に開いた 1 つ。記録が無い物同士は DOM 順の最後を採る。 */
export function topmostOpenMenu(): HTMLDetailsElement | null {
  let top: HTMLDetailsElement | null = null;
  let topSeq = -1;
  for (const menu of document.querySelectorAll<HTMLDetailsElement>('.menu-popover[open]')) {
    const seq = Number(menu.dataset.openSeq ?? 0);
    if (seq >= topSeq) {
      top = menu;
      topSeq = seq;
    }
  }
  return top;
}

/**
 * 閉じる。フォーカスがメニュー内にあった時だけ summary へ戻し、他の要素にあるフォーカスは奪わない。
 * どこにもフォーカスが無い(body)時は、キーボード操作を続けられるよう summary へ置く。
 */
export function closeMenu(menu: HTMLDetailsElement) {
  const active = document.activeElement;
  const hadFocus = !active || active === document.body || menu.contains(active);
  menu.open = false;
  if (hadFocus) menu.querySelector('summary')?.focus();
}
