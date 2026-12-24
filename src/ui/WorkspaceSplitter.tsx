/**
 * パネル幅のスプリッター。StudioShell から React.lazy で読み込む(初期 JS に含めない)。
 * - WorkspaceSplitter: 値を受け取るだけの再利用部品(ドラッグ / ダブルクリック / キーボード)。
 * - 既定 export: 各パネルへ結線し、.studio-shell の data 属性と CSS 変数で幅を上書きする。
 */
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from 'react';
import {
  PANEL_LIMITS,
  PANEL_RESET_EVENT,
  STAGE_MIN_WIDTH,
  TOOLBAR_WIDE_WIDTH,
  fitPanelWidths,
  loadPanelWidths,
  maxPanelWidth,
  savePanelWidths,
  toolbarColumns,
  type PanelId,
  type PanelWidths,
} from './panel-widths';

export { resetAllPanelWidths } from './panel-widths';

export interface WorkspaceSplitterProps {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  /** 1: 右へ動かすと広がる(左側のパネル) / -1: 左へ動かすと広がる(右側のパネル)。 */
  readonly direction: 1 | -1;
  readonly onResize: (width: number) => void;
  /** ドラッグ終了・キー操作のたびに 1 回。永続化に使う。 */
  readonly onCommit: () => void;
  readonly onReset: () => void;
  readonly hidden?: boolean;
  readonly panel?: string;
}

export function WorkspaceSplitter(props: WorkspaceSplitterProps) {
  const { label, value, min, max, direction, onResize, onCommit, onReset, hidden, panel } = props;
  const drag = useRef<{ pointerId: number; el: HTMLDivElement; detach: () => void } | null>(null);
  const [dragging, setDragging] = useState(false);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  // ドラッグ中にドックが閉じるなどで外れた場合も、リスナを解除してそこまでの幅を保存する。
  useEffect(() => () => {
    const from = drag.current;
    if (!from) return;
    drag.current = null;
    from.detach();
    commitRef.current();
  }, []);

  const resize = (width: number) => {
    const next = Math.round(Math.min(max, Math.max(min, width)));
    // 変化がなければ触らない(クリックだけで保存値を表示中の幅に上書きしない)。
    if (next !== value) onResize(next);
  };
  // window リスナはドラッグ開始時の関数を持ち続けるので、最新の value / max は ref 越しに読む。
  const resizeRef = useRef(resize);
  resizeRef.current = resize;

  // 呼ぶのは ref と setState だけなので、どのレンダーの finish でも同じように動く。
  const finish = () => {
    const from = drag.current;
    if (!from) return;
    drag.current = null;
    from.detach();
    setDragging(false);
    try { from.el.releasePointerCapture(from.pointerId); } catch { /* 解放済み */ }
    commitRef.current();
  };

  const start = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // 既定動作を止めると、テキスト入力中のフォーカスが奪われず、範囲選択も始まらない。
    e.preventDefault();
    if (!document.querySelector('.canvas-text-popover')) e.currentTarget.focus();
    finish();
    const el = e.currentTarget;
    const { pointerId, clientX: x } = e;
    try { el.setPointerCapture(pointerId); } catch { /* 捕捉できなくてもドラッグは続ける */ }
    // 捕捉の失敗・未対応でも要素外の移動と解放を拾えるよう window で聞く(capture 段階なので遮られない)。
    const move = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      // 解放を取りこぼした(ウィンドウ外で離した等)ときは、ボタンなしの移動で終える。
      if (ev.buttons === 0) finish();
      else resizeRef.current(value + direction * (ev.clientX - x));
    };
    const up = (ev: globalThis.PointerEvent) => { if (ev.pointerId === pointerId) finish(); };
    const detach = () => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    drag.current = { pointerId, el, detach };
    setDragging(true);
  };

  const lostCapture = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId === e.pointerId) finish();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const step = (e.shiftKey ? 32 : 12) * direction;
    let next: number;
    if (e.key === 'ArrowLeft') next = value - step;
    else if (e.key === 'ArrowRight') next = value + step;
    else if (e.key === 'Home') next = min;
    else if (e.key === 'End') next = max;
    else return;
    e.preventDefault();
    e.stopPropagation();
    resize(next);
    onCommit();
  };

  return (
    <div
      className="ws-splitter"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      title={`${label}(ドラッグで調整・ダブルクリックで既定の幅)`}
      data-panel={panel}
      data-dragging={dragging || undefined}
      hidden={hidden}
      onPointerDown={start}
      onLostPointerCapture={lostCapture}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
    />
  );
}

// ---- パネル共有の幅ストア ----
type Layout = Record<PanelId, { readonly width: number; readonly max: number; readonly visible: boolean }>;

const IDS = Object.keys(PANEL_LIMITS) as PanelId[];
const listeners = new Set<() => void>();
let preferred: PanelWidths = {};
let observer: MutationObserver | null = null;
let layout = Object.fromEntries(
  IDS.map((id) => [id, { width: PANEL_LIMITS[id].def, max: PANEL_LIMITS[id].max, visible: false }]),
) as Layout;

function visiblePanels(shell: Element, viewport: number, docked: boolean): PanelId[] {
  const tools = shell.querySelector<HTMLElement>('.leftpanel');
  const inspector = shell.querySelector<HTMLElement>('.rightpanel');
  const visible: PanelId[] = shell.querySelector('[data-toolbar-floating]') ? [] : ['toolbar'];
  if (tools && !tools.hidden && !tools.hasAttribute('data-left-overlay')) visible.push('left');
  // 1100px 以下で開いた EX ドックはインスペクタの列を引き継ぐ(responsive.css)。
  if (inspector && !inspector.hidden && !(docked && viewport <= 1100)) visible.push('right');
  if (docked) visible.push('ex');
  return visible;
}

function update(): void {
  const shell = document.querySelector<HTMLElement>('.studio-shell');
  if (!shell) return;
  const viewport = window.innerWidth;
  const docked = shell.hasAttribute('data-ex-open');
  const visible = visiblePanels(shell, viewport, docked);
  const stageMin = docked && viewport > 1100 && viewport <= 1360 ? 500 : STAGE_MIN_WIDTH;
  const widths = fitPanelWidths(preferred, viewport, visible, stageMin);
  const next = {} as Layout;
  for (const id of IDS) {
    const width = widths[id];
    const others = visible.reduce((sum, other) => (other === id ? sum : sum + widths[other]), 0);
    next[id] = { width, max: maxPanelWidth(id, viewport, others, stageMin), visible: visible.includes(id) };
    const resized = preferred[id] !== undefined;
    shell.toggleAttribute(`data-${id}-resized`, resized);
    if (resized) shell.style.setProperty(`--${id}-w`, `${width}px`);
    else shell.style.removeProperty(`--${id}-w`);
  }
  shell.toggleAttribute('data-toolbar-wide', next.toolbar.width >= TOOLBAR_WIDE_WIDTH);
  shell.style.setProperty('--toolbar-cols', String(toolbarColumns(next.toolbar.width)));
  if (JSON.stringify(next) === JSON.stringify(layout)) return;
  layout = next;
  listeners.forEach((listener) => listener());
}

function resetPreferred(): void {
  preferred = {};
  update();
}

function subscribe(listener: () => void): () => void {
  if (!listeners.size) {
    preferred = loadPanelWidths();
    window.addEventListener('resize', update);
    window.addEventListener(PANEL_RESET_EVENT, resetPreferred);
    const shell = document.querySelector('.studio-shell');
    observer = new MutationObserver(update);
    if (shell) observer.observe(shell, { subtree: true, attributeFilter: ['hidden', 'data-ex-open', 'data-left-overlay', 'data-toolbar-floating'] });
  }
  listeners.add(listener);
  update();
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    window.removeEventListener('resize', update);
    window.removeEventListener(PANEL_RESET_EVENT, resetPreferred);
    observer?.disconnect();
    observer = null;
  };
}

function setPreferred(id: PanelId, width: number | undefined): void {
  preferred = { ...preferred, [id]: width };
  if (width === undefined) delete preferred[id];
  update();
}

const LABELS: Record<PanelId, string> = {
  toolbar: 'ツールバーの幅',
  left: 'ツール設定の幅',
  right: 'インスペクタの幅',
  ex: 'EX Studio ドックの幅',
};

export default function PanelSplitter({ panel, leftHanded }: { panel: PanelId; leftHanded: boolean }) {
  const { width, max, visible } = useSyncExternalStore(subscribe, () => layout)[panel];
  const onLeft = panel === 'toolbar' || panel === 'left';
  return (
    <WorkspaceSplitter
      panel={panel}
      label={LABELS[panel]}
      value={width}
      min={PANEL_LIMITS[panel].min}
      max={max}
      direction={panel !== 'ex' && leftHanded !== onLeft ? 1 : -1}
      hidden={!visible}
      onResize={(next) => setPreferred(panel, next)}
      onCommit={() => savePanelWidths(preferred)}
      onReset={() => {
        setPreferred(panel, undefined);
        savePanelWidths(preferred);
      }}
    />
  );
}
