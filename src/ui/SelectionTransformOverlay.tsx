import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { isGraphKeyboardEvent } from './graph-keyboard-scope';
import { useStore } from '../state/store';
import { selectionBounds, transformSelectionMask, type SelectionTransformParams } from '../tools/selection-transform';
import { screenToDoc } from './screen-to-doc';
import type { Selection } from '../types';
import '../styles/advanced-selection.css';

import { handles } from './transform-handles';
type Point = { x: number; y: number };
type Drag = { start: Point; base: SelectionTransformParams; handle: string; pointer: number };

export default function SelectionTransformOverlay({ close }: { close: () => void }) {
  const sel = useStore(s => s.doc.selection);
  const bounds = useMemo(() => sel && selectionBounds(sel), [sel]);
  return sel && bounds && <Transform sel={sel} bounds={bounds} close={close} />;
}

function Transform({ sel, bounds, close }: {
  sel: Selection; bounds: Point & { w: number; h: number }; close: () => void;
}) {
  const vp = useStore(s => s.viewport);
  const { x, y, w, h } = bounds;
  const [p, update] = useState({ cx: x + (w-1)/2, cy: y + (h-1)/2, scaleX: 1, scaleY: 1, rotationRad: 0, tx: 0, ty: 0 });
  const drag = useRef<Drag>();
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal?.();
    const canvas = document.querySelector('.paint-canvas');
    const { showSelectionOverlay, toggleSelectionOverlay } = useStore.getState();
    if (showSelectionOverlay) toggleSelectionOverlay();
    function position() {
      if (!canvas) return;
      const { left, top, width, height } = canvas.getBoundingClientRect();
      Object.assign(stage.current!.style, { left: left+'px', top: top+'px', width: width+'px', height: height+'px' });
    }
    position();
    window.addEventListener('resize', position);
    return () => {
      window.removeEventListener('resize', position);
      if (showSelectionOverlay) toggleSelectionOverlay();
      element.close?.();
    };
  }, []);
  // Transform one tinted bitmap during the drag. Only resample the original mask on commit.
  useLayoutEffect(() => {
    const ctx = preview.current!.getContext('2d');
    if (!ctx) return;
    const image = ctx.createImageData(sel.width, sel.height);
    for (let i = 0; i < sel.mask.length; i++) {
      image.data[i*4+1] = 174;
      image.data[i*4+2] = 255;
      image.data[i*4+3] = sel.mask[i] * .48;
    }
    ctx.putImageData(image, 0, 0);
  }, [sel]);

  function apply() {
    useStore.getState().setSelection(transformSelectionMask(sel, p));
    close();
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.isComposing || e.ctrlKey || e.metaKey || isGraphKeyboardEvent(e)) return;
      if (e.key === 'Escape') close();
      else if (e.key === 'Enter') {
        if (e.target instanceof HTMLButtonElement && e.target.type === 'button') return;
        apply();
      } else if (e.key === '[' || e.key === ']') {
        update({ ...p, rotationRad: p.rotationRad + (e.key === '[' ? -1 : 1) * Math.PI / 12 });
      } else if (e.key === '+' || e.key === '-') {
        const factor = e.key === '+' ? 1.1 : 1 / 1.1;
        update({ ...p, scaleX: p.scaleX * factor, scaleY: p.scaleY * factor });
      } else if (e.key.startsWith('Arrow')) {
        const step = e.shiftKey ? 10 : 1;
        update({ ...p, tx: p.tx + (e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0),
          ty: p.ty + (e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0) });
      } else return;
      e.preventDefault();
      e.stopPropagation();
    }
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  });

  function point(e: PointerEvent) {
    const rect = stage.current!.getBoundingClientRect();
    return screenToDoc(e.clientX - rect.left, e.clientY - rect.top, vp);
  }
  function move(e: PointerEvent) {
    if (!drag.current || drag.current.pointer !== e.pointerId) return;
    const { base, start, handle } = drag.current;
    const end = point(e), dx = end.x - start.x, dy = end.y - start.y;
    if (handle === 'move') return update({ ...base, tx: base.tx + dx, ty: base.ty + dy });
    if (handle === 'rotate') {
      const angle = (a: Point) => Math.atan2(a.y - base.cy - .5 - base.ty, a.x - base.cx - .5 - base.tx);
      const rotation = base.rotationRad + angle(end) - angle(start);
      const snap = Math.PI / 12;
      return update({ ...base, rotationRad: e.shiftKey ? Math.round(rotation / snap) * snap : rotation });
    }
    const [hx, hy] = handles.find(([, , id]) => id === handle)!;
    const c = Math.cos(base.rotationRad), s = Math.sin(base.rotationRad);
    const factor = e.altKey ? 2 : 1;
    let sx = Math.max(.01, base.scaleX + factor * hx * (dx*c + dy*s) / w);
    let sy = Math.max(.01, base.scaleY + factor * hy * (dy*c - dx*s) / h);
    if (e.shiftKey) {
      const rx = sx / base.scaleX, ry = sy / base.scaleY;
      const ratio = Math.abs(rx - 1) > Math.abs(ry - 1) ? rx : ry;
      sx = base.scaleX * ratio;
      sy = base.scaleY * ratio;
    }
    // Keep the opposite handle fixed in rotated document space.
    const ax = e.altKey ? 0 : hx * w * (sx - base.scaleX) / 2;
    const ay = e.altKey ? 0 : hy * h * (sy - base.scaleY) / 2;
    update({ ...base, scaleX: sx, scaleY: sy, tx: base.tx + ax*c - ay*s, ty: base.ty + ax*s + ay*c });
  }
  const center = `translate(${p.cx+.5+p.tx}px,${p.cy+.5+p.ty}px) rotate(${p.rotationRad}rad)`;
  return createPortal(<dialog className="selection-transform" role="dialog" aria-modal="true"
    aria-label="選択範囲を変形" ref={dialog} onCancel={close}>
    <div ref={stage} className="transform-stage">
      <div style={{ transformOrigin: '0 0', transform: `translate(${vp.panX}px,${vp.panY}px) rotate(${vp.rotation}rad) scale(${vp.zoom})` }}>
        <div style={{ width: sel.width, height: sel.height, overflow: 'hidden', position: 'absolute' }}>
          <canvas ref={preview} width={sel.width} height={sel.height} style={{ transformOrigin: '0 0',
            transform: `${center} scale(${p.scaleX},${p.scaleY}) translate(${-p.cx-.5}px,${-p.cy-.5}px)` }} />
        </div>
        <div className="transform-box" style={{ transform: `${center} scale(${1/vp.zoom}) translate(-50%,-50%)`,
          width: w*p.scaleX*vp.zoom, height: h*p.scaleY*vp.zoom }}
          onPointerDown={e => {
            if (drag.current || e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture?.(e.pointerId);
            drag.current = { start: point(e), base: p, handle: (e.target as HTMLElement).dataset.handle || 'move', pointer: e.pointerId };
          }} onPointerMove={move} onPointerUp={e => {
            if (drag.current?.pointer === e.pointerId) drag.current = undefined;
          }} onLostPointerCapture={() => { drag.current = undefined; }}
          onPointerCancel={() => { if (drag.current) update(drag.current.base); drag.current = undefined; }}>
          {handles.map(([hx, hy, id]) => <span key={id} data-handle={id} style={{
            left: (hx+1)*50+'%', top: id === 'rotate' ? '-28px' : (hy+1)*50+'%',
            cursor: id === 'rotate' ? 'grab' : id+'-resize',
          }} />)}
        </div>
      </div>
    </div>
    <footer>
      <span>Shift 比率固定・15°刻み　Alt 中心から拡縮<br />矢印 移動　＋ / − 拡縮　[ / ] 回転</span>
      <button className="mini" type="submit" onClick={apply}>確定 (Enter)</button>
      <button className="mini" type="button" onClick={close}>キャンセル (Esc)</button>
    </footer>
  </dialog>, document.body);
}
