import { useEffect, useRef, useCallback, useMemo, useReducer } from 'react';
import { useStore, getActiveStrokeForPreview, selectionCombineMode } from '../state/store';
import { compositeAuto } from '../core/gpu-compositor';
import { lassoSelection, type SelectionCombineMode } from '../tools/selection';
import type { PointerSample, Selection } from '../types';

/** screen px -> document px, inverting pan/rotate/zoom (applied in that order). */
function screenToDoc(
  sx: number, sy: number,
  vp: { panX: number; panY: number; zoom: number; rotation: number },
) {
  const x = sx - vp.panX;
  const y = sy - vp.panY;
  const cos = Math.cos(-vp.rotation);
  const sin = Math.sin(-vp.rotation);
  const rx = x * cos - y * sin;
  const ry = x * sin + y * cos;
  return { x: rx / vp.zoom, y: ry / vp.zoom };
}

/** Bounding box of the selected region (for a lightweight marquee overlay). */
function selectionBounds(sel: Selection | null) {
  if (!sel) return null;
  const { mask, width, height } = sel;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (mask[y * width + x] > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

type Gesture =
  | { type: 'move'; startX: number; startY: number; lastX: number; lastY: number }
  | { type: 'rect'; startX: number; startY: number; lastX: number; lastY: number; mode: SelectionCombineMode }
  | { type: 'shape'; startX: number; startY: number; lastX: number; lastY: number }
  | { type: 'lasso'; points: { x: number; y: number }[]; mode: SelectionCombineMode };

export interface CanvasRulerBridge {
  snapPoint?(anchor: { x: number; y: number } | null, pt: { x: number; y: number }): { x: number; y: number };
  drawOverlay?(ctx: CanvasRenderingContext2D, docWidth: number, docHeight: number, zoom: number): void;
  onFillAt?(x: number, y: number): boolean;
  onVectorEraser?(x: number, y: number): boolean;
  onHandle?(phase: 'down' | 'move' | 'up', x: number, y: number): boolean;
}

let activeRulerBridge: CanvasRulerBridge | null = null;
export function registerCanvasRulerBridge(bridge: CanvasRulerBridge | null): void {
  activeRulerBridge = bridge;
}

export function Canvas() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);
  const doc = useStore((s) => s.doc);
  const viewport = useStore((s) => s.viewport);
  const rev = useStore((s) => s.rev);
  const previewRev = useStore((s) => s.previewRev);
  const tool = useStore((s) => s.tool);
  const isStroking = useStore((s) => s.isStroking);

  const beginStroke = useStore((s) => s.beginStroke);
  const extendStroke = useStore((s) => s.extendStroke);
  const endStroke = useStore((s) => s.endStroke);
  const pickColorAt = useStore((s) => s.pickColorAt);
  const floodFillAt = useStore((s) => s.floodFillAt);
  const moveActiveLayer = useStore((s) => s.moveActiveLayer);
  const setSelection = useStore((s) => s.setSelection);
  const selectRect = useStore((s) => s.selectRect);
  const setViewport = useStore((s) => s.setViewport);
  const addShapeLayer = useStore((s) => s.addShapeLayer);

  const panState = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const strokeAnchor = useRef<{ x: number; y: number } | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const [gestureRev, forceDraw] = useReducer((n: number) => n + 1, 0);

  const marquee = useMemo(() => selectionBounds(doc.selection), [doc.selection]);

  // Recomposite only when actual compositor inputs change (not on selection-only doc updates).
  useEffect(() => {
    if (!offscreenRef.current) offscreenRef.current = document.createElement('canvas');
    const off = offscreenRef.current;
    off.width = doc.width;
    off.height = doc.height;
    const octx = off.getContext('2d')!;
    octx.putImageData(compositeAuto(doc), 0, 0);
    // The display effect runs after recomposition on doc/rev changes.
  }, [doc.id, doc.width, doc.height, doc.layers, rev]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const off = offscreenRef.current;
    if (!canvas || !off) return;
    const ctx = canvas.getContext('2d')!;
    ctx.save();
    ctx.fillStyle = '#2b2b2b';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.translate(viewport.panX, viewport.panY);
    ctx.rotate(viewport.rotation);
    ctx.scale(viewport.zoom, viewport.zoom);
    ctx.imageSmoothingEnabled = viewport.zoom < 1;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, doc.width, doc.height);
    ctx.drawImage(off, 0, 0);

    // live stroke overlay
    const st = getActiveStrokeForPreview();
    const bounds = st?.engine.getBounds() ?? null;
    if (st && bounds) {
      const coverage = st.engine.coverage;
      const erase = st.engine.isErase();
      // Mid-stroke resize retains the legacy flat coverage indexing.
      const sizeMismatch = st.engine.width !== doc.width || st.engine.height !== doc.height;
      // Keep a transparent edge for filtering when the canvas is zoomed out.
      const x0 = sizeMismatch ? 0 : Math.max(0, bounds.x - 1);
      const y0 = sizeMismatch ? 0 : Math.max(0, bounds.y - 1);
      const x1 = sizeMismatch ? doc.width : Math.min(doc.width, bounds.x + bounds.w + 1);
      const y1 = sizeMismatch ? doc.height : Math.min(doc.height, bounds.y + bounds.h + 1);
      const w = x1 - x0;
      const h = y1 - y0;
      if (w > 0 && h > 0) {
        const overlay = new Uint8ClampedArray(w * h * 4);
        const red = erase ? 255 : st.color.r;
        const green = erase ? 255 : st.color.g;
        const blue = erase ? 255 : st.color.b;
        const alpha = erase ? 128 : 255;
        for (let py = 0; py < h; py += 1) {
          const srcRow = (y0 + py) * doc.width + x0;
          const dstRow = py * w;
          const rowWidth = Math.min(w, coverage.length - srcRow);
          for (let px = 0; px < rowWidth; px += 1) {
            const a = coverage[srcRow + px];
            if (a <= 0) continue;
            const offset = (dstRow + px) * 4;
            overlay[offset] = red;
            overlay[offset + 1] = green;
            overlay[offset + 2] = blue;
            overlay[offset + 3] = a * alpha;
          }
        }
        const tmp = document.createElement('canvas');
        tmp.width = w; tmp.height = h;
        tmp.getContext('2d')!.putImageData(new ImageData(overlay, w, h), 0, 0);
        ctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
        ctx.drawImage(tmp, x0, y0);
        ctx.globalCompositeOperation = 'source-over';
      }
    }

    // selection marquee (dashed bounding box)
    if (marquee) {
      ctx.lineWidth = 1 / viewport.zoom;
      ctx.setLineDash([4 / viewport.zoom, 4 / viewport.zoom]);
      ctx.strokeStyle = '#ffffff';
      ctx.strokeRect(marquee.x, marquee.y, marquee.w, marquee.h);
      ctx.strokeStyle = '#000000';
      ctx.lineDashOffset = 4 / viewport.zoom;
      ctx.strokeRect(marquee.x, marquee.y, marquee.w, marquee.h);
      ctx.setLineDash([]);
    }

    // in-progress gesture preview
    const g = gesture.current;
    if (g && (g.type === 'rect' || g.type === 'shape')) {
      const x = Math.min(g.startX, g.lastX), y = Math.min(g.startY, g.lastY);
      ctx.lineWidth = 1 / viewport.zoom;
      ctx.setLineDash([4 / viewport.zoom, 4 / viewport.zoom]);
      ctx.strokeStyle = '#4a9eff';
      ctx.strokeRect(x, y, Math.abs(g.lastX - g.startX), Math.abs(g.lastY - g.startY));
      ctx.setLineDash([]);
    } else if (g && g.type === 'lasso' && g.points.length > 1) {
      ctx.lineWidth = 1 / viewport.zoom;
      ctx.strokeStyle = '#4a9eff';
      ctx.beginPath();
      ctx.moveTo(g.points[0].x, g.points[0].y);
      for (const p of g.points) ctx.lineTo(p.x, p.y);
      ctx.stroke();
    }
    const sym = useStore.getState().symmetry;
    if (sym?.mode && sym.mode !== 'none' && typeof ctx.beginPath === 'function') {
      ctx.lineWidth = 1 / viewport.zoom;
      ctx.setLineDash([6 / viewport.zoom, 4 / viewport.zoom]);
      ctx.strokeStyle = '#38bdf8';
      ctx.beginPath();
      if (sym.mode !== 'vertical') { ctx.moveTo(doc.width / 2, 0); ctx.lineTo(doc.width / 2, doc.height); }
      if (sym.mode !== 'horizontal') { ctx.moveTo(0, doc.height / 2); ctx.lineTo(doc.width, doc.height / 2); }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    activeRulerBridge?.drawOverlay?.(ctx, doc.width, doc.height, viewport.zoom);

    ctx.restore();
  }, [doc, viewport, marquee]);

  // Live coverage updates bump previewRev only; redraw the overlay without
  // re-compositing the committed document (that effect depends on doc/rev).
  useEffect(() => { draw(); }, [draw, isStroking, rev, previewRev, gestureRev]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const resize = () => {
      const parent = canvas.parentElement!;
      const width = parent.clientWidth;
      const height = parent.clientHeight;
      let resized = false;
      if (canvas.width !== width) { canvas.width = width; resized = true; }
      if (canvas.height !== height) { canvas.height = height; resized = true; }
      if (resized) draw();
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [draw]);

  const docPoint = (e: { clientX: number; clientY: number }) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return screenToDoc(e.clientX - rect.left, e.clientY - rect.top, viewport);
  };

  const sampleFrom = (e: React.PointerEvent, isStart = false): PointerSample => {
    let pt = docPoint(e);
    if (isStart) {
      strokeAnchor.current = pt;
    } else if (activeRulerBridge?.snapPoint) {
      pt = activeRulerBridge.snapPoint(strokeAnchor.current, pt);
    }
    return {
      x: pt.x, y: pt.y,
      pressure: e.pressure && e.pressure > 0 ? e.pressure : 0.5,
      tiltX: (e as any).tiltX, tiltY: (e as any).tiltY,
      t: e.timeStamp,
    };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    canvasRef.current!.setPointerCapture(e.pointerId);
    const middle = e.button === 1;
    const selectionTool = tool === 'select-rect' || tool === 'select-lasso'
      || tool === 'select-ellipse' || tool === 'magic-wand';
    if (tool === 'pan' || middle || (e.shiftKey && !selectionTool)) {
      panState.current = { x: e.clientX, y: e.clientY, panX: viewport.panX, panY: viewport.panY };
      return;
    }
    const s = sampleFrom(e, true);
    if (activeRulerBridge?.onHandle?.('down', s.x, s.y)) return;
    const mode = selectionCombineMode(e);
    switch (tool) {
      case 'eyedropper': pickColorAt(s.x, s.y); break;
      case 'fill': if (!activeRulerBridge?.onFillAt?.(s.x, s.y)) floodFillAt(s.x, s.y); break;
      case 'eraser': if (activeRulerBridge?.onVectorEraser?.(s.x, s.y)) break; beginStroke(s); break;
      case 'brush':
      case 'liquify': beginStroke(s); break;
      case 'move':
      case 'transform': gesture.current = { type: 'move', startX: s.x, startY: s.y, lastX: s.x, lastY: s.y }; break;
      case 'select-rect':
        gesture.current = { type: 'rect', startX: s.x, startY: s.y, lastX: s.x, lastY: s.y, mode };
        break;
      case 'shape': gesture.current = { type: 'shape', startX: s.x, startY: s.y, lastX: s.x, lastY: s.y }; break;
      case 'select-lasso':
        gesture.current = { type: 'lasso', points: [{ x: s.x, y: s.y }], mode };
        break;
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (panState.current) {
      const dx = e.clientX - panState.current.x;
      const dy = e.clientY - panState.current.y;
      setViewport({ panX: panState.current.panX + dx, panY: panState.current.panY + dy });
      return;
    }
    if (activeRulerBridge?.onHandle) {
      const p = docPoint(e);
      if (activeRulerBridge.onHandle('move', p.x, p.y)) return;
    }
    const g = gesture.current;
    if (g) {
      const p = docPoint(e);
      if (g.type === 'lasso') g.points.push(p);
      else { g.lastX = p.x; g.lastY = p.y; }
      forceDraw();
      return;
    }
    if (!isStroking) return;
    const evts = (e.nativeEvent as any).getCoalescedEvents?.() ?? [e.nativeEvent];
    const rect = canvasRef.current!.getBoundingClientRect();
    for (const ne of evts) {
      let pt = screenToDoc(ne.clientX - rect.left, ne.clientY - rect.top, viewport);
      if (activeRulerBridge?.snapPoint) pt = activeRulerBridge.snapPoint(strokeAnchor.current, pt);
      extendStroke({ x: pt.x, y: pt.y, pressure: ne.pressure > 0 ? ne.pressure : 0.5, t: ne.timeStamp });
    }
  };

  const finishGesture = () => {
    const g = gesture.current;
    gesture.current = null;
    if (!g) return;
    if (g.type === 'move') {
      moveActiveLayer(g.lastX - g.startX, g.lastY - g.startY);
    } else if (g.type === 'rect') {
      const w = Math.abs(g.lastX - g.startX), h = Math.abs(g.lastY - g.startY);
      if (w < 1 || h < 1) setSelection(null, g.mode);
      else {
        const minX = Math.floor(Math.min(g.startX, g.lastX));
        const minY = Math.floor(Math.min(g.startY, g.lastY));
        const maxX = Math.ceil(Math.max(g.startX, g.lastX));
        const maxY = Math.ceil(Math.max(g.startY, g.lastY));
        selectRect({ x: minX, y: minY, w: maxX - minX, h: maxY - minY }, g.mode);
      }
    } else if (g.type === 'shape') {
      const x = Math.min(g.startX, g.lastX), y = Math.min(g.startY, g.lastY);
      const width = Math.abs(g.lastX - g.startX), height = Math.abs(g.lastY - g.startY);
      if (width >= 1 && height >= 1) addShapeLayer({ x, y, width, height });
    } else if (g.type === 'lasso') {
      if (g.points.length >= 3) setSelection(lassoSelection(doc.width, doc.height, g.points), g.mode);
      else setSelection(null, g.mode);
    }
    forceDraw();
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (activeRulerBridge?.onHandle?.('up', 0, 0)) return;
    if (panState.current) { panState.current = null; return; }
    if (gesture.current) { finishGesture(); }
    else if (isStroking) endStroke();
    try { canvasRef.current!.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };

  const onPointerCancel = (e: React.PointerEvent) => {
    if (!panState.current && !gesture.current) return;
    panState.current = null;
    gesture.current = null;
    forceDraw();
    try { canvasRef.current!.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };

  const onWheel = (e: React.WheelEvent) => {
    const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
    const z = Math.min(32, Math.max(0.05, viewport.zoom * factor));
    setViewport({ zoom: z });
  };

  return (
    <div className="canvas-area">
      <canvas
        ref={canvasRef}
        className="paint-canvas"
        style={{ touchAction: 'none', cursor: tool === 'pan' ? 'grab' : 'crosshair' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onPointerLeave={onPointerUp}
        onWheel={onWheel}
      />
    </div>
  );
}
