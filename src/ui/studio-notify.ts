/** 通知の送信口。トーストホストが hit:toast を受けて preventDefault すれば表示、無ければ alert で代替する。 */
export type StudioTone = 'info' | 'warn' | 'error';

export function notifyStudio(message: string, tone: StudioTone = 'info'): void {
  const handled = !window.dispatchEvent(new CustomEvent('hit:toast', { detail: { message, tone }, cancelable: true }));
  if (!handled) notifyFallback(message);
}

export function notifyFallback(message: string): void {
  window.alert(message);
}
