/**
 * ドックから切り離せるパレット。ドック中はヘッダだけを足し、浮動中は .floating-palette-layer へ portal する。
 * 遅延読込のパレットと一緒に読み込む(initial JS に含めない)。
 */
import {
  useEffect,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import {
  clampPalettePosition,
  FLOATING_SIZE_LIMITS,
  minPaletteWidth,
  useFloatingPalettes,
  type DockOrder,
  type DockPanelId,
  type DockSide,
  type FloatingPaletteApi,
  type FloatingPaletteId,
  type FloatingPaletteState,
} from './floating-palettes';
import { UiIcon } from './UiIcon';

/** ドック中のヘッダをこれ以上ドラッグすると切り離す。 */
const DETACH_DISTANCE = 24;
/** ホームのドック端からこの距離までで離すと戻る。 */
const SNAP_DISTANCE = 48;
/** タイトルバーを押した時の手ブレは移動とみなさない。 */
const MOVE_SLOP = 3;
const DEFAULT_WIDTHS: Record<FloatingPaletteId, number> = {
  toolbar: 100, brushes: 248, color: 248, swatches: 248, 'brush-settings': 248, layers: 276,
};

/** ボタン操作で切り離し / 復帰した後、移った先のボタンへフォーカスを戻す。 */
let focusRequest: string | null = null;
const takeFocus = (key: string) => (el: HTMLButtonElement | null) => {
  if (!el || focusRequest !== key) return;
  focusRequest = null;
  el.focus();
};

/** ホーム(戻り先の列)が画面の左側か。左利きでは左右が入れ替わる。 */
function homeIsLeft(id: FloatingPaletteId, { right }: DockOrder): boolean {
  const leftHanded = document.querySelector('.studio-shell')?.getAttribute('data-handed') === 'left';
  return (right as readonly string[]).includes(id) === leftHanded;
}

/** 画面の左 / 右の端の近くか。rail(端にあるツールレール)があれば、その内側の隣まで含める。 */
function nearEdge(onLeft: boolean, clientX: number, rail?: DOMRect): boolean {
  const body = document.querySelector('.body')?.getBoundingClientRect();
  if (onLeft) return clientX <= (rail?.width ? rail.right : body?.width ? body.left : 0) + SNAP_DISTANCE;
  const right = body?.width ? body.right : window.innerWidth;
  // 右側に EX ドックがある時は、その上を「端」とみなさない。
  return clientX >= (rail?.width ? rail.left : right) - SNAP_DISTANCE
    && (clientX <= right + SNAP_DISTANCE || right >= window.innerWidth - 1);
}

const frameOf = (id: FloatingPaletteId) => document.querySelector<HTMLElement>(`.floating-palette[data-palette-id="${id}"]`);

/** ドックの挿入先。el に目印を出す。targetId が null なら、他にパネルの無い列そのもの。 */
interface DropTarget {
  /** null は畳まれた列の端(目印は浮動枠の data-dock-snap)。 */
  readonly el: HTMLElement | null;
  readonly dock: DockSide;
  readonly targetId: DockPanelId | null;
  readonly position: 'before' | 'after';
}

/** ポインタが乗っている表示中の列と、縦方向で最も近いパネルの前後を返す。 */
function dropTargetAt(id: FloatingPaletteId, x: number, y: number): DropTarget | null {
  for (const dock of ['left', 'right'] as const) {
    const column = document.querySelector<HTMLElement>(`.${dock}panel`);
    const box = column?.getBoundingClientRect();
    if (!box || box.width <= 0 || box.height <= 0 || x < box.left || x > box.right || y < box.top || y > box.bottom) continue;
    let target: DropTarget = { el: column!, dock, targetId: null, position: 'after' };
    let nearest = Infinity;
    for (const el of column!.querySelectorAll<HTMLElement>('[data-dock-id]')) {
      const targetId = el.dataset.dockId as DockPanelId;
      const { top, bottom, height } = el.getBoundingClientRect();
      const distance = Math.max(top - y, y - bottom, 0);
      if (targetId === id || height <= 0 || distance >= nearest) continue;
      nearest = distance;
      target = { el, dock, targetId, position: y < top + height / 2 ? 'before' : 'after' };
    }
    return target;
  }
  return null;
}

/** パネルが無くて畳まれた(矩形の無い)列は、その側の画面端で受ける。 */
function emptyColumnAt(x: number, y: number): DropTarget | null {
  const body = document.querySelector('.body')?.getBoundingClientRect();
  if (body?.height && (y < body.top || y > body.bottom)) return null;
  const leftHanded = document.querySelector('.studio-shell')?.getAttribute('data-handed') === 'left';
  for (const dock of ['left', 'right'] as const) {
    const column = document.querySelector<HTMLElement>(`.${dock}panel`);
    if (!column || column.getBoundingClientRect().width > 0 || column.querySelector('[data-dock-id]')) continue;
    // CSS で消えた列(EX ドックが引き継いだ右の列)や利用者が閉じた列は、入れると見えなくなるので対象外。
    if (!column.hidden && getComputedStyle(column).display === 'none') continue;
    if (document.querySelector(`[aria-controls="${column.id}"]`)?.getAttribute('aria-expanded') === 'false') continue;
    const rail = dock === 'left' ? document.querySelector('.body > .toolbar')?.getBoundingClientRect() : undefined;
    if (nearEdge((dock === 'left') !== leftHanded, x, rail)) return { el: null, dock, targetId: null, position: 'after' };
  }
  return null;
}

/** 追跡中ドラッグの打ち切りと、その対象パレット。 */
const activeDrags = new Map<() => void, FloatingPaletteId>();

/** アプリごと外れた(浮動レイヤーが DOM から消えた)時に listener を残さない。切り離しの作り直しでは解除しない。 */
function useStopDragsOnTeardown(layer: HTMLElement | null) {
  useEffect(() => () => {
    if (layer && !layer.isConnected) activeDrags.forEach((_, abort) => abort());
  }, [layer]);
}

/**
 * window でドラッグを追う。切り離しでヘッダ要素が作り直されても続く。
 * 移動中は DOM を直接更新し、state(= localStorage)への反映は離した時だけ。
 */
function startDrag(e: ReactPointerEvent<HTMLElement>, id: FloatingPaletteId, api: FloatingPaletteApi, docked: boolean) {
  if (e.button !== 0 || (e.target as Element).closest('button')) return;
  e.preventDefault();
  const { pointerId, clientX: startX, clientY: startY } = e;
  const start = api.palettes[id];
  if (!docked && !start) return;
  // 切り離した直後はまだドック端の近くなので、一度外へ出るまで吸着させない。
  let armed = !docked;
  // 出発側の端だけを、一度外へ出るまで吸着させない(反対側の端は最初から受ける)。
  const startSide: DockSide | null = docked ? (api.dockOrder.right.includes(id as DockPanelId) ? 'right' : 'left') : null;
  let edgeArmed = !docked;
  let detached = !docked;
  let moved = false;
  let snapping = false;
  let drop: DropTarget | null = null;
  const mark = (next: DropTarget | null) => {
    drop?.el?.removeAttribute('data-drop-indicator');
    drop?.el?.removeAttribute('data-drop-dock');
    drop = next;
    if (next?.targetId) next.el?.setAttribute('data-drop-indicator', next.position);
    else next?.el?.setAttribute('data-drop-dock', 'true');
  };
  const width = start?.width ?? DEFAULT_WIDTHS[id];
  // 掴んだ位置は、保存値ではなく今表示している(画面内へ丸めた)位置が基準。
  const shown = start && clampPalettePosition(start.x, start.y, width);
  const offsetX = shown ? startX - shown.x : 40;
  const offsetY = shown ? startY - shown.y : 14;
  let position = shown ?? { x: 0, y: 0 };

  let captured = false;
  /** 捕捉した枠。終了経路(blur / 解放 / 取り消し / 押下 / 捕捉喪失 / 破棄)のどれでも外す。 */
  let capturedFrame: HTMLElement | null = null;
  /** このドラッグで動かしている枠と、React が描いた位置(打ち切りで戻す)。 */
  let shownFrame: HTMLElement | null = null;
  let rendered: [string, string] = ['', ''];
  const seeFrame = () => {
    const frame = frameOf(id);
    if (frame && !shownFrame) {
      shownFrame = frame;
      rendered = [frame.style.left, frame.style.top];
    }
    return frame;
  };
  if (!docked) seeFrame();
  /** 切り離した枠が外から消された(ドックに戻された等)。以後は state を触らない。 */
  const gone = () => detached && !(shownFrame ? shownFrame.isConnected : frameOf(id));

  /** 座標から表示位置・挿入先・吸着を決めて描く。 */
  const track = (x: number, y: number) => {
    const distance = Math.hypot(x - startX, y - startY);
    if (!moved && distance <= (detached ? MOVE_SLOP : DETACH_DISTANCE)) return;
    moved = true;
    position = clampPalettePosition(x - offsetX, y - offsetY, width);
    if (!detached) {
      detached = true;
      flushSync(() => api.place(id, position.x, position.y, DEFAULT_WIDTHS[id]));
    }
    // 切り離し直後の列は組み直し済み。挿入先は端の吸着より優先し、動き出せばすぐ有効。
    if (id !== 'toolbar') {
      const over = dropTargetAt(id, x, y);
      const edge = over ? null : emptyColumnAt(x, y);
      edgeArmed ||= !edge || edge.dock !== startSide;
      mark(over ?? (edgeArmed ? edge : null));
    }
    const near = nearEdge(homeIsLeft(id, api.dockOrder), x);
    armed ||= !near;
    snapping = armed && near;
    const frame = seeFrame();
    if (!frame) return;
    // レイヤーは枠が遅れて現れるので、見つかった時点で捕捉する。
    if (!captured) {
      captured = true;
      try {
        frame.setPointerCapture(pointerId);
        capturedFrame = frame;
      } catch { /* window で追えるので続ける */ }
    }
    frame.style.left = `${position.x}px`;
    frame.style.top = `${position.y}px`;
    frame.toggleAttribute('data-dock-snap', drop ? !drop.el : snapping);
    // 枠が挿入位置の線を隠さないよう透かす。
    frame.toggleAttribute('data-docking', !!drop?.el);
  };
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    if (gone()) return abort();
    // 解放を取りこぼした(ウィンドウ外で離した等)。
    if (ev.buttons === 0) return finish(false);
    track(ev.clientX, ev.clientY);
  };
  const up = (ev: PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    const released = ev.type === 'pointerup';
    // 離した座標で決め直す(最後の pointermove の挿入先は使わない)。
    if (released && !gone()) track(ev.clientX, ev.clientY);
    finish(released);
  };
  // 解放を取りこぼした後の同じポインタの押下は別の操作。
  const down = (ev: PointerEvent) => { if (ev.pointerId === pointerId) finish(false); };
  // 枠の捕捉を失ったら打ち切る。枠ごと消えた時の通知は document に届く。
  // タッチの暗黙捕捉が外れたヘッダから移る通知は target が枠ではないので無視する。
  const lost = (ev: PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    if (gone() || ev.target === capturedFrame || ev.target === frameOf(id)) abort();
  };
  const blur = () => finish(false);
  function stop() {
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('pointerup', up, true);
    window.removeEventListener('pointercancel', up, true);
    window.removeEventListener('pointerdown', down, true);
    window.removeEventListener('lostpointercapture', lost, true);
    window.removeEventListener('blur', blur);
    activeDrags.delete(abort);
    mark(null);
    // リスナを外した後に解放するので、ここで起きる lostpointercapture は拾わない。
    try { capturedFrame?.releasePointerCapture(pointerId); } catch { /* 既に外れている */ }
    capturedFrame = null;
  }
  function clearFrame() {
    shownFrame?.removeAttribute('data-dock-snap');
    shownFrame?.removeAttribute('data-docking');
  }
  /** state を変えずに終了し、表示だけ元へ戻す。 */
  function abort() {
    stop();
    clearFrame();
    if (shownFrame) [shownFrame.style.left, shownFrame.style.top] = rendered;
  }
  function finish(released: boolean) {
    // 消えた枠を置き直して復活させない。
    if (gone()) return abort();
    const target = drop;
    stop();
    clearFrame();
    if (!detached || !moved) return;
    if (!released) api.place(id, position.x, position.y);
    else if (target) {
      // 畳まれた元の列へ戻る時は、並び順を変えない。
      if (!target.el && api.dockOrder[target.dock].includes(id as DockPanelId)) api.redock(id);
      else api.dockAt(id, target.dock, target.targetId, target.position);
    } else if (snapping) api.redock(id);
    else api.place(id, position.x, position.y);
  }
  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);
  window.addEventListener('pointerdown', down, true);
  window.addEventListener('lostpointercapture', lost, true);
  window.addEventListener('blur', blur);
  activeDrags.set(abort, id);
}

type ResizeAxis = 'e' | 's' | 'se';

const clampSize = (value: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(value)));

/** 今の表示位置から右端・下端が画面内に収まる最大寸法。 */
function sizeLimits(id: FloatingPaletteId, state: FloatingPaletteState) {
  const shown = clampPalettePosition(state.x, state.y, state.width);
  const { maxWidth, minHeight, maxHeight } = FLOATING_SIZE_LIMITS;
  const minW = minPaletteWidth(id);
  return {
    minW,
    maxW: Math.min(maxWidth, Math.max(minW, window.innerWidth - shown.x - 8)),
    minH: minHeight,
    maxH: Math.min(maxHeight, Math.max(minHeight, window.innerHeight - shown.y - 8)),
  };
}

/**
 * 端・角を掴んで大きさを変える。移動と同じく、ドラッグ中は DOM を直接更新し、
 * state への反映は終わった時に 1 回だけ。
 */
function startResize(e: ReactPointerEvent<HTMLElement>, id: FloatingPaletteId, api: FloatingPaletteApi, axis: ResizeAxis) {
  const state = api.palettes[id];
  if (e.button !== 0 || !state) return;
  e.preventDefault();
  e.stopPropagation();
  const handle = e.currentTarget;
  const frame = handle.parentElement!;
  const { pointerId, clientX: startX, clientY: startY } = e;
  const rect = frame.getBoundingClientRect();
  const startW = rect.width || state.width;
  const startH = rect.height || state.height || 240;
  const { minW, maxW, minH, maxH } = sizeLimits(id, state);
  const horizontal = axis !== 's';
  const vertical = axis !== 'e';
  // React が描いた値。終了時に一度戻し、確定値は state から描き直す。
  const { width: styleWidth, height: styleHeight } = frame.style;
  const wasSized = frame.hasAttribute('data-sized');
  let width = state.width;
  let height = state.height;
  let moved = false;
  let capturedEl: HTMLElement | null = null;

  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    if (ev.buttons === 0) return finish();
    const dx = horizontal ? ev.clientX - startX : 0;
    const dy = vertical ? ev.clientY - startY : 0;
    if (!moved && Math.hypot(dx, dy) <= MOVE_SLOP) return;
    moved = true;
    if (horizontal) {
      width = clampSize(startW + dx, minW, maxW);
      frame.style.width = `${width}px`;
    }
    if (vertical) {
      height = clampSize(startH + dy, minH, maxH);
      frame.style.height = `${height}px`;
      frame.toggleAttribute('data-sized', true);
    }
  };
  const end = (ev: PointerEvent) => { if (ev.pointerId === pointerId) finish(); };
  // 枠ごと消えた時の通知は document に届く。state は触らず打ち切る。
  const lost = (ev: PointerEvent) => {
    if (ev.pointerId !== pointerId) return;
    if (ev.target === handle) finish();
    else if (!frame.isConnected || !handle.isConnected) abort();
  };
  function stop() {
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('pointerup', end, true);
    window.removeEventListener('pointercancel', end, true);
    window.removeEventListener('pointerdown', end, true);
    window.removeEventListener('lostpointercapture', lost, true);
    window.removeEventListener('blur', finish);
    activeDrags.delete(stop);
    frame.removeAttribute('data-resizing');
    try { capturedEl?.releasePointerCapture(pointerId); } catch { /* 既に外れている */ }
    capturedEl = null;
  }
  function abort() {
    stop();
  }
  function finish() {
    stop();
    if (!moved) return;
    frame.style.width = styleWidth;
    frame.style.height = styleHeight;
    frame.toggleAttribute('data-sized', wasSized);
    if ((horizontal && width !== startW) || (vertical && height !== startH)) api.resize(id, width, height);
  }
  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', end, true);
  window.addEventListener('pointercancel', end, true);
  window.addEventListener('pointerdown', end, true);
  window.addEventListener('lostpointercapture', lost, true);
  window.addEventListener('blur', finish);
  activeDrags.set(stop, id);
  frame.setAttribute('data-resizing', axis);
  try {
    handle.setPointerCapture(pointerId);
    capturedEl = handle;
  } catch { /* window で追えるので続ける */ }
}

/** 角ハンドルの矢印キー操作。自動の高さは、今の表示高さを起点にする。 */
function resizeByKey(e: ReactKeyboardEvent<HTMLElement>, id: FloatingPaletteId, api: FloatingPaletteApi) {
  const state = api.palettes[id];
  if (!state || e.altKey || e.ctrlKey || e.metaKey) return;
  const step = e.shiftKey ? 48 : 16;
  const dw = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0;
  const dh = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0;
  if (!dw && !dh && e.key !== 'Home') return;
  // 道具のショートカットやスクロールに渡さない。
  e.preventDefault();
  e.stopPropagation();
  const { minW, maxW, minH, maxH } = sizeLimits(id, state);
  if (dw) return api.resize(id, clampSize(state.width + dw, minW, maxW), state.height);
  if (!dh) return api.resize(id, DEFAULT_WIDTHS[id]);
  const from = state.height ? Math.min(state.height, maxH) : e.currentTarget.parentElement!.getBoundingClientRect().height || 240;
  api.resize(id, state.width, clampSize(from + dh, minH, maxH));
}

/** 右端・下端・右下角のつまみ。キーボード操作は角が受け持つ。 */
function ResizeHandles({ id, title, api }: { id: FloatingPaletteId; title: string; api: FloatingPaletteApi }) {
  const state = api.palettes[id]!;
  const handle = (axis: ResizeAxis) => ({
    className: `floating-resize-handle floating-resize-${axis}`,
    'data-resize': axis,
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => startResize(e, id, api, axis),
    onDoubleClick: () => api.resize(id, DEFAULT_WIDTHS[id]),
  });
  return (
    <>
      <div {...handle('e')} aria-hidden="true" />
      <div {...handle('s')} aria-hidden="true" />
      <div {...handle('se')} role="separator" tabIndex={0} aria-label={`${title}のサイズを変更`}
        aria-valuemin={minPaletteWidth(id)} aria-valuemax={FLOATING_SIZE_LIMITS.maxWidth} aria-valuenow={state.width}
        aria-valuetext={`幅 ${state.width}、高さ ${state.height ?? '自動'}`}
        title="ドラッグまたは矢印キーでサイズ変更(ダブルクリックで元に戻す)"
        onKeyDown={(e) => resizeByKey(e, id, api)}>
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
          <path d="M13 5 5 13M13 9l-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </div>
    </>
  );
}

/** ドック中のヘッダ。掴んで引き出すか、ボタンで切り離す。 */
export function PaletteHeader({ id, title }: { id: FloatingPaletteId; title: string }) {
  const api = useFloatingPalettes();
  useStopDragsOnTeardown(api.layer);
  return (
    <div className="palette-header" onPointerDown={(e) => startDrag(e, id, api, true)}>
      <UiIcon name="grip" />
      <h3>{title}</h3>
      <button type="button" className="palette-dock-btn" aria-label={`${title}を切り離す`}
        title="ドラッグまたはクリックで独立ウィンドウ化" ref={takeFocus(`dock:${id}`)}
        onClick={(e) => {
          // ドックの隣へ出して、残りのパレットが詰まる様子が見えるようにする。
          const rect = e.currentTarget.closest('section, aside')!.getBoundingClientRect();
          const x = homeIsLeft(id, api.dockOrder) ? rect.right + 12 : rect.left - DEFAULT_WIDTHS[id] - 12;
          focusRequest = `float:${id}`;
          api.place(id, x, rect.top, DEFAULT_WIDTHS[id]);
        }}>
        <UiIcon name="detach" />
      </button>
    </div>
  );
}

/** 浮動中の枠。layer が無い間は何も描かない。 */
export function FloatingPalette({ id, title, children }: { id: FloatingPaletteId; title: string; children: ReactNode }) {
  const api = useFloatingPalettes();
  const [, setViewport] = useState(0);
  useEffect(() => {
    const onResize = () => setViewport((n) => n + 1);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  useStopDragsOnTeardown(api.layer);
  // 枠が消えたら、掴んでいた移動・サイズ変更を打ち切る。StrictMode の effect 再実行では枠が残るので何もしない。
  useEffect(() => () => {
    if (!frameOf(id)) activeDrags.forEach((of, abort) => { if (of === id) abort(); });
  }, [id]);
  const state = api.palettes[id];
  if (!state || !api.layer) return null;
  const { x, y } = clampPalettePosition(state.x, state.y, state.width);
  const maxHeight = Math.max(80, Math.min(window.innerHeight - 96, window.innerHeight - y - 8));
  return createPortal(
    <section className="floating-palette" data-palette-id={id} role="region" aria-label={title}
      data-sized={state.height ? '' : undefined}
      style={{
        left: x, top: y, width: state.width, zIndex: state.z, maxHeight,
        // 画面が縮んだ時は表示だけ丸め、保存した高さは残す。
        height: state.height ? Math.min(state.height, maxHeight) : undefined,
      }}
      onPointerDownCapture={() => api.bringToFront(id)}>
      <div className="floating-palette-header" onPointerDown={(e) => startDrag(e, id, api, false)}>
        <UiIcon name="grip" />
        <h3>{title}</h3>
        <button type="button" className="palette-dock-btn" aria-label={`${title}をドックに戻す`} title="ドックに戻す"
          ref={takeFocus(`float:${id}`)}
          onClick={() => {
            focusRequest = `dock:${id}`;
            api.redock(id);
          }}>
          <UiIcon name="dock" />
        </button>
      </div>
      <div className="floating-palette-body">{children}</div>
      <ResizeHandles id={id} title={title} api={api} />
    </section>,
    api.layer,
  );
}

/** children は自分の要素を描き、受け取ったヘッダ(浮動中は null)を先頭へ置く。 */
export function DockablePalette({ id, title, children }: {
  id: FloatingPaletteId;
  title: string;
  children: (header: ReactNode) => ReactNode;
}) {
  const { palettes } = useFloatingPalettes();
  if (!palettes[id]) return <>{children(<PaletteHeader id={id} title={title} />)}</>;
  return <FloatingPalette id={id} title={title}>{children(null)}</FloatingPalette>;
}
