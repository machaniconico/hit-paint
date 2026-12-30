import { lazy, useEffect, useLayoutEffect, useRef, useState, type DOMAttributes, type MutableRefObject } from 'react';
import { useStore, type AppState } from '../state/store';
import type { SelectionCombineMode } from '../tools/selection';
import { Canvas } from './Canvas';
import { LazyPart } from './LazyPart';
import { addBesideActive } from './add-beside-active';
import { screenToDoc } from './screen-to-doc';
import { gestureMode, marqueeDrag, movesBoundary, useDragSpace } from './selection-gesture-helpers';

const CanvasTextPopover = lazy(() =>
  import('./CanvasTextPopover').then((m) => ({ default: m.CanvasTextPopover })),
);

type ToolDrag = {
  tool: 'gradient' | 'select-ellipse';
  /** ドラッグを始めたポインタ。別のポインタ(手のひら等)の move / up / cancel は無視する。 */
  pointerId: number;
  pageSession: number;
  /** 開始時のアクティブレイヤー。解放までに切り替わったらグラデーションを適用しない。 */
  layer: string | null;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  mode: SelectionCombineMode;
  marquee?: ReturnType<typeof marqueeDrag>;
  /** 開始時にボタンが押されていたか。押されていたのにボタン無しの move が来たら、解放を取り逃した残留ドラッグとして破棄する。 */
  hadButtons: boolean;
  stage: HTMLElement;
  guide: import('./canvas-overlays').StageDragGuide | null;
};

/** text ツールの入力中。left / top はステージ上の px、x / y は pointerdown 時のドキュメント座標。 */
type TextDraft = { left: number; top: number; x: number; y: number };

type StageState = Pick<AppState,
  'tool' | 'pageSession' | 'doc' | 'viewport' | 'selectionOptions' |
  'applyGradient' | 'setSelection' | 'selectEllipse' | 'magicWandSelectAt' | 'addPenPoint'
>;

export type StageToolHandlers = Required<Pick<DOMAttributes<HTMLElement>,
  'onKeyDown' | 'onPointerDownCapture' | 'onPointerMoveCapture' |
  'onPointerCancelCapture' | 'onLostPointerCapture' | 'onPointerUpCapture'
>>;

export default function PaintStage({ state: s, handlers }: {
  state: StageState;
  handlers: MutableRefObject<StageToolHandlers | null>;
}) {
  const toolDrag = useRef<ToolDrag | null>(null);
  // ドラッグ中だけ window に張る pointerup / pointercancel の解除関数。
  const dragWindowCleanup = useRef<(() => void) | null>(null);
  const overlayMod = useRef<typeof import('./canvas-overlays') | null>(null);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);
  // ツール変更では入力中の文字を確定せずに破棄する。
  useEffect(() => setTextDraft(null), [s.tool]);
  // 二重確定を防ぐため、最新の入力状態を ref でも持つ。
  const textDraftRef = useRef<TextDraft | null>(null);
  textDraftRef.current = textDraft;

  const stagePoint = (e: React.PointerEvent<HTMLElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return screenToDoc(e.clientX - rect.left, e.clientY - rect.top, s.viewport);
  };

  // ガイドは React の外で属性を直接更新し、ドラッグ中に App をコミットさせない。
  const space = useDragSpace(() => !!toolDrag.current?.marquee);
  const syncDragGuide = (drag: ToolDrag) => {
    const mod = overlayMod.current;
    if (!mod) {
      void import('./canvas-overlays').then((m) => {
        overlayMod.current = m;
        if (toolDrag.current === drag) syncDragGuide(drag);
      }).catch(() => {});
      return;
    }
    drag.guide ??= mod.createStageDragGuide(drag.stage, drag.tool === 'gradient' ? 'gradient' : 'ellipse');
    drag.guide.update({ x: drag.startX, y: drag.startY }, { x: drag.lastX, y: drag.lastY }, useStore.getState().viewport);
  };
  const endToolDrag = () => {
    const drag = toolDrag.current;
    toolDrag.current = null;
    dragWindowCleanup.current?.();
    dragWindowCleanup.current = null;
    drag?.guide?.remove();
    // 捕捉していなければ NotFoundError になるだけなので無視する。
    if (drag) try { drag.stage.releasePointerCapture(drag.pointerId); } catch { /* ignore */ }
    return drag;
  };
  /** ドラッグの終了。ステージの捕捉フェーズと window の両方から呼ばれ、先に来た方だけが処理する。 */
  const finishToolDrag = (e: PointerEvent | React.PointerEvent<HTMLElement>, cancel: boolean) => {
    if (toolDrag.current?.pointerId !== e.pointerId) return;
    const drag = endToolDrag();
    if (!drag) return;
    // スプリッター上での解放は別操作の終わりなので、取り消しと同じく適用しない。
    // 捕捉成功中は target が stage になるので、座標からも判定する。
    const under = typeof document.elementFromPoint === 'function' && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)
      ? document.elementFromPoint(e.clientX, e.clientY) : null;
    if (cancel || (e.target as Element | null)?.closest?.('.ws-splitter') || under?.closest?.('.ws-splitter')) {
      // 取り消されたドラッグは適用しない。後続の pointerup も素通りさせる。
      try { drag.stage.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      return;
    }
    const st = useStore.getState();
    if (drag.pageSession !== st.pageSession || (drag.tool === 'gradient' && drag.layer !== st.doc.activeLayerId)) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = drag.stage.getBoundingClientRect();
    const point = screenToDoc(e.clientX - rect.left, e.clientY - rect.top, s.viewport);
    if (drag.tool === 'gradient') {
      s.applyGradient(drag.startX, drag.startY, point.x, point.y);
    } else {
      Object.assign(drag, drag.marquee!(point, e, space.current));
      const x = Math.min(drag.startX, drag.lastX);
      const y = Math.min(drag.startY, drag.lastY);
      const w = Math.abs(drag.lastX - drag.startX);
      const h = Math.abs(drag.lastY - drag.startY);
      if (w < 1 || h < 1) s.setSelection(null, drag.mode);
      else s.selectEllipse({ x, y, w, h }, drag.mode);
    }
    try { drag.stage.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };
  const finishToolDragRef = useRef(finishToolDrag);
  finishToolDragRef.current = finishToolDrag;

  const commitText = (text: string) => {
    const draft = textDraftRef.current;
    if (!draft) return;
    textDraftRef.current = null;
    setTextDraft(null);
    // 作業中レイヤーがグループの子なら、テキストレイヤーも同じグループの直上の子にする。
    if (text.trim()) addBesideActive(() => useStore.getState().createTextLayerAt(draft.x, draft.y, text));
  };

  useLayoutEffect(() => () => { endToolDrag(); }, []);

  const toolHandlers: StageToolHandlers = {
    onKeyDown(e) {
      if (s.tool !== 'text' || e.target !== e.currentTarget) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      if (textDraftRef.current) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const left = rect.width / 2;
      const top = rect.height / 2;
      const point = screenToDoc(left, top, s.viewport);
      setTextDraft({ left, top, x: point.x, y: point.y });
    },
    onPointerDownCapture(e) {
      // 入力欄の中の操作は確定も破棄もしない。
      if ((e.target as Element).closest?.('.canvas-text-popover')) return;
      // 主ボタン以外はツール操作にしない。既定動作と伝播は止めず、中ボタンの画面移動などに渡す。
      if (e.button !== 0) return;
      if (s.tool === 'select-ellipse' &&
        movesBoundary(e, stagePoint(e), s.doc.selection, s.selectionOptions)) return;
      if (s.tool === 'magic-wand') {
        e.preventDefault();
        e.stopPropagation();
        const point = stagePoint(e);
        s.magicWandSelectAt(point.x, point.y, undefined, undefined, gestureMode(e, s.selectionOptions));
        return;
      }
      if (s.tool === 'pen') {
        e.preventDefault();
        e.stopPropagation();
        const point = stagePoint(e);
        s.addPenPoint(point.x, point.y);
        return;
      }
      if (s.tool === 'gradient' || s.tool === 'select-ellipse') {
        // ドラッグ中の別ポインタ(手のひら等)は始点にしない。
        const active = toolDrag.current;
        if (active && active.pointerId !== e.pointerId && active.stage.isConnected) return;
        e.preventDefault();
        e.stopPropagation();
        endToolDrag();
        const point = stagePoint(e);
        const drag: ToolDrag = {
          tool: s.tool,
          pointerId: e.pointerId,
          pageSession: s.pageSession,
          layer: s.doc.activeLayerId,
          startX: point.x,
          startY: point.y,
          lastX: point.x,
          lastY: point.y,
          mode: gestureMode(e, s.selectionOptions),
          marquee: s.tool === 'select-ellipse' ? marqueeDrag(point, e, s.selectionOptions) : undefined,
          hadButtons: e.buttons > 0,
          stage: e.currentTarget,
          guide: null,
        };
        toolDrag.current = drag;
        // 捕捉に失敗してもステージ外の解放・取り消しを回収する。終了時(endToolDrag)とアンマウントで外す。
        const onWindowUp = (ev: PointerEvent) => finishToolDragRef.current(ev, false);
        const onWindowCancel = (ev: PointerEvent) => finishToolDragRef.current(ev, true);
        // ウィンドウ外で離した後の同じポインタの押下・ステージ外でのボタン無しの移動は別操作なので、古いドラッグを適用せず破棄する。
        const onWindowAbort = (ev: PointerEvent) => {
          if (ev.pointerId === drag.pointerId && (ev.type === 'pointerdown' || (ev.buttons === 0 && (drag.hadButtons || !drag.stage.contains(ev.target as Node | null))))) endToolDrag();
        };
        window.addEventListener('pointerup', onWindowUp);
        window.addEventListener('pointercancel', onWindowCancel);
        window.addEventListener('pointerdown', onWindowAbort, true);
        window.addEventListener('pointermove', onWindowAbort, true);
        // フォーカスを失うと解放・取り消しが届かないことがあるので、ドラッグごと破棄する。
        const onWindowBlur = () => endToolDrag();
        window.addEventListener('blur', onWindowBlur);
        dragWindowCleanup.current = () => {
          window.removeEventListener('blur', onWindowBlur);
          window.removeEventListener('pointerup', onWindowUp);
          window.removeEventListener('pointercancel', onWindowCancel);
          window.removeEventListener('pointerdown', onWindowAbort, true);
          window.removeEventListener('pointermove', onWindowAbort, true);
        };
        syncDragGuide(drag);
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* NotFoundError: ドラッグ状態は維持 */ }
        return;
      }
      if (s.tool !== 'text') return;
      e.preventDefault();
      e.stopPropagation();
      if (textDraft) {
        // 外側の pointerdown は入力中の文字を確定するだけで、新しい入力欄は開かない。
        const input = e.currentTarget.querySelector<HTMLInputElement>('.canvas-text-popover input');
        commitText(input?.value ?? '');
        return;
      }
      const rect = e.currentTarget.getBoundingClientRect();
      const point = stagePoint(e);
      setTextDraft({ left: e.clientX - rect.left, top: e.clientY - rect.top, x: point.x, y: point.y });
    },
    onPointerMoveCapture(e) {
      const drag = toolDrag.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const point = stagePoint(e);
      if (drag.marquee) Object.assign(drag, drag.marquee(point, e, space.current));
      else { drag.lastX = point.x; drag.lastY = point.y; }
      syncDragGuide(drag);
    },
    onPointerCancelCapture: (e) => finishToolDrag(e, true),
    onLostPointerCapture(e) {
      // 捕捉を失ったドラッグ(ウィンドウ外での解放・他要素への奪取)は取り消しと同じく何も適用しない。
      if (toolDrag.current?.pointerId === e.pointerId) endToolDrag();
    },
    onPointerUpCapture: (e) => finishToolDrag(e, false),
  };

  // Keep React's capture order on the stage while its tool handlers load with Canvas.
  useLayoutEffect(() => {
    handlers.current = toolHandlers;
    return () => { handlers.current = null; };
  });

  return (
    <>
      <Canvas />
      {textDraft && (
        <LazyPart fallback={
          <div className="canvas-text-popover" role="status" aria-busy="true"
            style={{ left: textDraft.left, top: textDraft.top }}>文字入力を準備中</div>
        }>
          <CanvasTextPopover
            left={textDraft.left}
            top={textDraft.top}
            onCommit={commitText}
            onCancel={() => setTextDraft(null)}
          />
        </LazyPart>
      )}
    </>
  );
}
