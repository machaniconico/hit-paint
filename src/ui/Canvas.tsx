import { WatercolorPreview, drawReplacement } from './watercolor-preview';
import { selectionBounds } from '../state/selectors/overlay';
import { useSelectionSession } from './use-selection-session';
import { useEffect, useRef, useCallback, useReducer, useState } from 'react';
import { useStore, getActiveStrokeForPreview } from '../state/store';
import { getDirtyRectHint, type DirtyRect } from '../state/dirty-rect-hint';
import { composite } from '../core/compositor';
import { compositeAuto } from '../core/gpu-compositor';
import { createCanvasImageData } from '../platform/browser/image-data';
import { featherSelection, lassoSelection, translateSelection, type SelectionCombineMode } from '../tools/selection-core';
import { polygonMask } from '../tools/marquee';
import { gestureMode, marqueeDrag, movesBoundary, useDragSpace } from './selection-gesture-helpers';
import type { PointerSample, RGBA } from '../types';
import { extractCoalescedEvents, extractPointerSample, extractPredictedPoints } from './pointer-sample';
import { screenToDoc } from './screen-to-doc';
import { MAX_ZOOM, MIN_ZOOM } from './viewport-zoom';

type Gesture =
  | { type: 'move' | 'boundary'; startX: number; startY: number; lastX: number; lastY: number }
  | { type: 'rect'; marquee: ReturnType<typeof marqueeDrag>; startX: number; startY: number; lastX: number; lastY: number; mode: SelectionCombineMode }
  | { type: 'shape'; startX: number; startY: number; lastX: number; lastY: number }
  | { type: 'lasso'; points: { x: number; y: number }[]; mode: SelectionCombineMode };

export interface CanvasRulerBridge {
  snapPoint?(anchor: { x: number; y: number } | null, pt: { x: number; y: number }): { x: number; y: number };
  drawOverlay?(ctx: CanvasRenderingContext2D, docWidth: number, docHeight: number, zoom: number): void;
  onFillAt?(x: number, y: number): boolean;
  onVectorEraser?(x: number, y: number): boolean;
  onHandle?(phase: 'down' | 'move' | 'up', x: number, y: number): boolean;
  hoverHandle?(point: { x: number; y: number } | null): boolean;
}

let activeRulerBridge: CanvasRulerBridge | null = null;
export function registerCanvasRulerBridge(bridge: CanvasRulerBridge | null): void {
  activeRulerBridge = bridge;
}

type OverlayRect = { x: number; y: number; w: number; h: number };

/** Write positive coverage into a cleared RGBA destination with a pixel stride. */
function writeCoverageRgba(
  target: Uint8ClampedArray, stride: number, rect: OverlayRect, color: RGBA,
  data: ArrayLike<number>, x: number, y: number, width: number, height: number,
): void {
  const left = Math.max(x, rect.x);
  const right = Math.min(x + width, rect.x + rect.w);
  const bottom = Math.min(y + height, rect.y + rect.h);
  for (let py = Math.max(y, rect.y); py < bottom; py += 1) {
    const srcRow = (py - y) * width - x;
    const dstRow = (py - rect.y) * stride - rect.x;
    const end = Math.min(right, data.length - srcRow);
    for (let px = left; px < end; px += 1) {
      const a = data[srcRow + px];
      if (a <= 0) continue;
      const i = (dstRow + px) * 4;
      target[i] = color.r;
      target[i + 1] = color.g;
      target[i + 2] = color.b;
      target[i + 3] = a * color.a;
    }
  }
}

export function Canvas() {
  const [watercolor] = useState(() => new WatercolorPreview());
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);
  const strokeOverlayRef = useRef<{ canvas: HTMLCanvasElement; image: ImageData; w: number; h: number } | null>(null);
  const overlayModRef = useRef<typeof import('./canvas-overlays') | null>(null);
  // The presenter is disabled in jsdom. Only the overlays need loading there.
  const [presenter, setPresenter] = useState<import('./canvas-overlays').ZeroReadbackViewportPresenter | null | undefined>(
    () => typeof navigator === 'undefined' || /jsdom/i.test(navigator.userAgent) ? null : undefined,
  );
  const mod = overlayModRef.current;
  const lastDirtyRectRef = useRef<{
    rev: number;
    rect: DirtyRect;
  } | null>(null);
  const gpuReadyRef = useRef(false);
  const lastPresentation = useRef<{
    presenter: typeof presenter; docId: string; pageSession: number; gpuCtxRev: number; rev: number;
  } | null>(null);
  const hoverPtRef = useRef<{ x: number; y: number } | null>(null);
  const antsPhaseRef = useRef(0);
  const doc = useStore((s) => s.doc);
  const pageSession = useStore(s => s.pageSession);
  const frameId = useStore(s => s.timeline.frames[s.timeline.currentIndex]?.id);
  const showOverlay = useStore(s => s.showSelectionOverlay);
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
  const predictedPointsRef = useRef<Array<{ x: number; y: number }>>([]);
  const lastCommittedPtRef = useRef<{ x: number; y: number } | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const space = useDragSpace(() => gesture.current?.type === 'rect');
  const [gestureRev, forceDraw] = useReducer((n: number) => n + 1, 0);
  const [gpuCtxRev, bumpGpuCtx] = useReducer((n: number) => n + 1, 0);

  const advanced = useSelectionSession(tool, forceDraw);
  const quickMask = useStore(s => s.quickMaskBuffer);
  const selectionTool = tool.startsWith('select-') || tool === 'magic-wand' || tool === 'quick-select';

  useEffect(() => {
    const releaseStrokeOverlay = () => {
      const scratch = strokeOverlayRef.current;
      if (!scratch) return;
      scratch.canvas.width = scratch.canvas.height = 0;
      strokeOverlayRef.current = null;
    };
    // Observe the store transition even when React batches the next stroke into the same render.
    const unsubscribe = useStore.subscribe((state, previous) => {
      if (state.isStroking || !previous.isStroking) return;
      predictedPointsRef.current = [];
      lastCommittedPtRef.current = null;
      const image = strokeOverlayRef.current?.image;
      if (image && image.width * image.height > 256 * 256) releaseStrokeOverlay();
    });
    return () => {
      unsubscribe();
      releaseStrokeOverlay();
    };
  }, []);

  useEffect(() => {
    let alive = true;
    let cleanup: (() => void) | undefined;
    void import('./canvas-overlays').then((mod) => {
      if (!alive) return;
      const gpu = mod.createBrowserZeroReadbackPresenter();
      if (gpu) {
        const unsubscribe = mod.watchPresenterContext(gpu.canvas, () => {
          watercolor.reset();
          gpuReadyRef.current = false;
          bumpGpuCtx();
        });
        cleanup = () => {
          watercolor.reset();
          unsubscribe();
          mod.unmountPresenter(gpu);
        };
      }
      overlayModRef.current = mod;
      setPresenter(gpu);
      forceDraw();
    }, () => {
      if (alive) setPresenter(null);
    }).catch(() => {});
    return () => {
      alive = false;
      cleanup?.();
    };
  }, []);

  // Recomposite only when actual compositor inputs change (not on selection-only doc updates).
  useEffect(() => {
    const pending = lastDirtyRectRef.current;
    lastDirtyRectRef.current = null;
    const previous = lastPresentation.current;
    // A bounded edit only covers one revision of an existing GPU presentation.
    const canReuse = gpuReadyRef.current && previous?.rev === rev - 1
      && previous.docId === doc.id && previous.pageSession === pageSession
      && previous.presenter === presenter && previous.gpuCtxRev === gpuCtxRev;
    const dirtyHint = getDirtyRectHint(rev, doc);
    const dirtyRect = canReuse ? (dirtyHint?.tiles || pending?.rev !== rev ? dirtyHint : pending.rect) : null;
    lastPresentation.current = { presenter, docId: doc.id, pageSession, gpuCtxRev, rev };
    const stroke = getActiveStrokeForPreview();
    const target = stroke?.engine.previewPatch ? stroke.layerId : doc.activeLayerId;
    gpuReadyRef.current = presenter?.setDocument(doc, target, dirtyRect) ?? false;
    if (gpuReadyRef.current) {
      watercolor.committed(dirtyRect?.tiles ?? (dirtyRect ? [dirtyRect] : undefined));
      return;
    }
    if (!offscreenRef.current) offscreenRef.current = document.createElement('canvas');
    const off = offscreenRef.current;
    off.width = doc.width;
    off.height = doc.height;
    const octx = off.getContext('2d')!;
    // Only use the readback compositor after settling without a presenter.
    octx.putImageData(presenter === null ? compositeAuto(doc, {
      rev, pageSession, dirtyLayerId: dirtyHint ? doc.activeLayerId : null,
    }) : createCanvasImageData(composite(doc)), 0, 0);
    // The display effect runs after recomposition.
  }, [doc.id, doc.width, doc.height, doc.layers, doc.activeLayerId, rev, presenter, gpuCtxRev, pageSession, frameId]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const off = offscreenRef.current;
    if (!canvas) return;
    const st = getActiveStrokeForPreview();
    const bounds = st?.engine.getBounds() ?? null;
    const replacement = st?.engine.eachReplacement;
    let ready = gpuReadyRef.current;
    if (ready && presenter) {
      ready = replacement && bounds ? watercolor.present(st, presenter, doc) : watercolor.restore(presenter, doc);
      if (!ready) {
        gpuReadyRef.current = false;
        bumpGpuCtx();
      }
    }
    if (!ready && replacement) watercolor.useCpu(st.engine);
    if (presenter) mod?.syncPresenterMount(presenter.canvas, canvas, doc, viewport, ready);
    const ctx = canvas.getContext('2d')!;
    ctx.save();
    if (ready) ctx.clearRect(0, 0, canvas.width, canvas.height);
    else {
      ctx.fillStyle = '#2b2b2b';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.translate(viewport.panX, viewport.panY);
    ctx.rotate(viewport.rotation);
    ctx.scale(viewport.zoom, viewport.zoom);
    ctx.imageSmoothingEnabled = viewport.zoom < 1;
    if (!ready && off) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, doc.width, doc.height);
      ctx.drawImage(off, 0, 0);
    }

    // live stroke overlay (reuses cached canvas to avoid per-frame DOM allocations)
    if (st && bounds && replacement) {
      const pixels = doc.layers.find(layer => layer.id === st.layerId)?.pixels;
      if (!ready && pixels) replacement(pixels, st.color, doc.selection?.mask,
        patch => drawReplacement(ctx, doc, st.layerId, patch));
    } else if (st && bounds) {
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
        let scratch = strokeOverlayRef.current;
        if (!scratch || w > scratch.image.width || h > scratch.image.height) {
          const tmp = scratch?.canvas ?? document.createElement('canvas');
          const width = Math.min(doc.width, Math.max(w, (scratch?.image.width ?? 0) * 2));
          const height = Math.min(doc.height, Math.max(h, (scratch?.image.height ?? 0) * 2));
          if (tmp.width !== width) tmp.width = width;
          if (tmp.height !== height) tmp.height = height;
          scratch = strokeOverlayRef.current = { canvas: tmp, image: new ImageData(width, height), w: 0, h: 0 };
        }
        const { canvas: tmp, image } = scratch;
        image.data.fill(0, 0, h * image.width * 4);
        const rect = { x: x0, y: y0, w, h };
        const color = erase ? { r: 255, g: 255, b: 255, a: 128 } : { ...st.color, a: 255 };
        if (!sizeMismatch && st.engine.forEachCoverageBlock) {
          st.engine.forEachCoverageBlock((data, x, y, width, height) => {
            writeCoverageRgba(image.data, image.width, rect, color, data, x, y, width, height);
          });
        } else {
          writeCoverageRgba(image.data, image.width, rect, color, st.engine.coverage, 0, 0, doc.width, doc.height);
        }
        st.engine.tintWetPreview?.(image.data, image.width, doc.width, rect);
        const preview = tmp.getContext('2d')!;
        if (w < scratch.w || h < scratch.h) preview.clearRect(0, 0, scratch.w, scratch.h);
        scratch.w = w;
        scratch.h = h;
        preview.putImageData(image, 0, 0, 0, 0, w, h);
        if (erase && ready) mod?.tintEraserPreview(preview, canvas, w, h);
        ctx.globalCompositeOperation = erase && !ready ? 'destination-out' : 'source-over';
        ctx.drawImage(tmp, 0, 0, w, h, x0, y0, w, h);
        ctx.globalCompositeOperation = 'source-over';
      }
    }

    const predicted = predictedPointsRef.current;
    const lastCommitted = lastCommittedPtRef.current;
    if (st && !replacement && !quickMask && predicted.length > 0 && lastCommitted && useStore.getState().isStroking) {
      const { brush } = useStore.getState();
      const { r, g, b } = st.color;
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = brush.size;
      ctx.strokeStyle = st.engine.isErase() ? 'rgba(255,255,255,0.33)' : `rgba(${r},${g},${b},${brush.opacity * 0.65})`;
      ctx.beginPath();
      ctx.moveTo(lastCommitted.x, lastCommitted.y);
      for (const pt of predicted) ctx.lineTo(pt.x, pt.y);
      ctx.stroke();
      ctx.restore();
    }

    // selection marching ants (real contour when overlay module loaded, lightweight rect fallback pre-load)
    const g = gesture.current;
    const session = advanced.session.current;
    if (quickMask) {
      mod?.drawQuickMask(ctx, quickMask, doc.width, doc.height, useStore.getState().previewRev);
    } else if (showOverlay && doc.selection) {
      ctx.save();
      if (g?.type === 'boundary') ctx.translate(Math.round(g.lastX - g.startX), Math.round(g.lastY - g.startY));
      if (mod) {
        mod.drawMarchingAnts(ctx, doc.selection, viewport.zoom, antsPhaseRef.current);
      } else {
        const bounds = selectionBounds(doc.selection);
        ctx.strokeStyle = '#4a9eff';
        if (bounds) ctx.strokeRect(bounds.x, bounds.y, bounds.w, bounds.h);
      }
      ctx.restore();
    }

    session?.draw(ctx, viewport.zoom);
    if (session?.brush) {
      mod?.drawMarchingAnts(ctx, { width: doc.width, height: doc.height, mask: session.brush.mask }, viewport.zoom);
    }
    // in-progress gesture preview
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

    if (hoverPtRef.current && mod) {
      const b = useStore.getState().brush;
      if (tool === 'quick-select') {
        mod.drawBrushCursor(ctx, hoverPtRef.current, useStore.getState().selectionOptions.quickSize, viewport.zoom, 'brush');
      } else mod.drawBrushCursor(ctx, hoverPtRef.current, b.size, viewport.zoom, tool, b.tipAngle ?? 0);
    }

    ctx.restore();
  }, [doc, viewport, tool, showOverlay, quickMask, mod, presenter, frameId, watercolor]);

  // Live coverage updates bump previewRev only; redraw the overlay without
  // re-compositing the committed document (that effect depends on doc/rev).
  useEffect(() => { draw(); }, [draw, isStroking, rev, previewRev, gestureRev, gpuCtxRev]);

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
    // EX ドックの開閉などウィンドウ resize を伴わない寸法変化にも追従する。
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize);
    observer?.observe(canvas.parentElement!);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', resize);
    };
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
    return extractPointerSample(e.nativeEvent, pt);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const hadPrediction = predictedPointsRef.current.length > 0;
    predictedPointsRef.current = [];
    lastCommittedPtRef.current = null;
    try { canvasRef.current!.setPointerCapture(e.pointerId); } catch { /* NotFoundError: 描画は継続 */ }
    const middle = e.button === 1;

    if (tool === 'pan' || middle || (e.shiftKey && !selectionTool)) {
      panState.current = { x: e.clientX, y: e.clientY, panX: viewport.panX, panY: viewport.panY };
      if (hadPrediction) forceDraw();
      return;
    }
    const s = sampleFrom(e, true);
    lastCommittedPtRef.current = { x: s.x, y: s.y };
    if (activeRulerBridge?.onHandle?.('down', s.x, s.y)) { forceDraw(); return; }
    if (selectionTool && e.button !== 0) return;
    const options = useStore.getState().selectionOptions;
    const mode = gestureMode(e, options);
    if (advanced.enabled) {
      const { pointerId, shiftKey } = e;
      advanced.send(session => session.down(s, pointerId, mode, shiftKey));
      return;
    }
    if (!quickMask && selectionTool && tool !== 'magic-wand' && movesBoundary(e, s, doc.selection, options)) {
      gesture.current = { type: 'boundary', startX: s.x, startY: s.y, lastX: s.x, lastY: s.y };
      return;
    }
    switch (tool) {
      case 'eyedropper': pickColorAt(s.x, s.y); break;
      case 'fill': if (quickMask || !activeRulerBridge?.onFillAt?.(s.x, s.y)) floodFillAt(s.x, s.y); break;
      case 'eraser': if (!quickMask && activeRulerBridge?.onVectorEraser?.(s.x, s.y)) break; beginStroke(s); break;
      case 'brush':
      case 'liquify': beginStroke(s); break;
      case 'move':
      case 'transform': gesture.current = { type: 'move', startX: s.x, startY: s.y, lastX: s.x, lastY: s.y }; break;
      case 'select-rect':
        gesture.current = { type: 'rect', marquee: marqueeDrag(s, e, options), startX: s.x, startY: s.y, lastX: s.x, lastY: s.y, mode };
        break;
      case 'shape': gesture.current = { type: 'shape', startX: s.x, startY: s.y, lastX: s.x, lastY: s.y }; break;
      case 'select-lasso':
        gesture.current = { type: 'lasso', points: [{ x: s.x, y: s.y }], mode };
        break;
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const hoverPt = docPoint(e);
    hoverPtRef.current = hoverPt;
    if (panState.current) {
      const dx = e.clientX - panState.current.x;
      const dy = e.clientY - panState.current.y;
      setViewport({ panX: panState.current.panX + dx, panY: panState.current.panY + dy });
      return;
    }
    if (!isStroking && !gesture.current && activeRulerBridge?.hoverHandle?.(hoverPt)) forceDraw();
    if (advanced.enabled) {
      if (tool !== 'select-row' && tool !== 'select-col') advanced.send(s => s.move(hoverPt, e.pointerId, e.shiftKey));
      return;
    }
    if (activeRulerBridge?.onHandle) {
      if (activeRulerBridge.onHandle('move', hoverPt.x, hoverPt.y)) return;
    }
    const g = gesture.current;
    if (g) {
      if (g.type === 'lasso') g.points.push(hoverPt);
      else if (g.type === 'rect') Object.assign(g, g.marquee(hoverPt, e, space.current));
      else { g.lastX = hoverPt.x; g.lastY = hoverPt.y; }
      forceDraw();
      return;
    }
    if (!isStroking) {
      if (tool === 'brush' || tool === 'eraser' || tool === 'liquify') forceDraw();
      return;
    }
    const evts = extractCoalescedEvents(e.nativeEvent);
    const rect = canvasRef.current!.getBoundingClientRect();
    const bridge = activeRulerBridge;
    const anchor = strokeAnchor.current;
    const batch: PointerSample[] = [];
    for (const ne of evts) {
      let pt = screenToDoc(ne.clientX - rect.left, ne.clientY - rect.top, viewport);
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
      if (bridge?.snapPoint) {
        pt = bridge.snapPoint(anchor, pt);
        if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
      }
      batch.push(extractPointerSample(ne, pt));
    }
    if (batch.length === 0) return;
    if (!quickMask && (tool === 'brush' || tool === 'eraser') && getActiveStrokeForPreview()) {
      const { x, y } = batch[batch.length - 1];
      lastCommittedPtRef.current = { x, y };
      predictedPointsRef.current = extractPredictedPoints(
        e.nativeEvent, rect, viewport, bridge?.snapPoint?.bind(bridge), anchor,
      );
    }
    extendStroke(batch);
  };

  const finishGesture = () => {
    const g = gesture.current;
    gesture.current = null;
    if (!g) return;
    if (g.type === 'boundary') {
      // Each completed drag is independent of keyboard nudge sequences.
      const dx = Math.round(g.lastX - g.startX), dy = Math.round(g.lastY - g.startY);
      if (doc.selection && (dx || dy)) setSelection(translateSelection(doc.selection, dx, dy));
    } else if (g.type === 'move') {
      moveActiveLayer(g.lastX - g.startX, g.lastY - g.startY);
    } else if (g.type === 'rect') {
      const w = Math.abs(g.lastX - g.startX), h = Math.abs(g.lastY - g.startY);
      if (w < 1 || h < 1) setSelection(null, g.mode);
      else {
        const minX = Math.floor(Math.min(g.startX, g.lastX));
        const minY = Math.floor(Math.min(g.startY, g.lastY));
        const fixed = useStore.getState().selectionOptions.marqueeStyle === 'fixed-size';
        const maxX = fixed ? minX + Math.round(w) : Math.ceil(Math.max(g.startX, g.lastX));
        const maxY = fixed ? minY + Math.round(h) : Math.ceil(Math.max(g.startY, g.lastY));
        selectRect({ x: minX, y: minY, w: maxX - minX, h: maxY - minY }, g.mode);
      }
    } else if (g.type === 'shape') {
      const x = Math.min(g.startX, g.lastX), y = Math.min(g.startY, g.lastY);
      const width = Math.abs(g.lastX - g.startX), height = Math.abs(g.lastY - g.startY);
      if (width >= 1 && height >= 1) addShapeLayer({ x, y, width, height });
    } else if (g.type === 'lasso') {
      const { width, height } = doc;
      const options = useStore.getState().selectionOptions;
      if (g.points.length < 3) setSelection(null, g.mode);
      else if (options.antiAlias) {
        setSelection({ width, height, mask: polygonMask(width, height, g.points, options) }, g.mode);
      } else {
        const sel = lassoSelection(width, height, g.points);
        setSelection(options.feather ? featherSelection(sel, options.feather) : sel, g.mode);
      }
    }
    forceDraw();
  };

  const clearPrediction = () => {
    const hadPrediction = predictedPointsRef.current.length > 0;
    predictedPointsRef.current = [];
    lastCommittedPtRef.current = null;
    if (hadPrediction) forceDraw();
  };

  const onPointerUp = (e: React.PointerEvent) => {
    clearPrediction();
    if (activeRulerBridge?.onHandle?.('up', 0, 0)) {
      activeRulerBridge.hoverHandle?.(docPoint(e));
      forceDraw();
      return;
    }
    if (panState.current) { panState.current = null; return; }
    if (advanced.enabled) {
      const point = docPoint(e);
      advanced.send(s => s.up(point, e.pointerId));
      return;
    }
    const g = gesture.current;
    if (g?.type === 'rect') Object.assign(g, g.marquee(docPoint(e), e, space.current));
    if (g?.type === 'boundary') { const p = docPoint(e); g.lastX = p.x; g.lastY = p.y; }
    if (g) { finishGesture(); }
    else if (isStroking) {
      const stroke = getActiveStrokeForPreview();
      // Stabilization and post-correction can change the bounds during finishStroke.
      const capture = () => {
        const b = stroke && !stroke.coverageExposed && stroke.engine.width === doc.width
          && stroke.engine.height === doc.height && stroke.engine.getBounds();
        lastDirtyRectRef.current = b ? { rev: rev + 1, rect: { x: b.x, y: b.y, width: b.w, height: b.h } } : null;
      };
      capture();
      try {
        if (endStroke() === 'ignored:staleGesture') lastDirtyRectRef.current = null;
        else if (lastDirtyRectRef.current) capture();
      } catch (error) {
        lastDirtyRectRef.current = null;
        throw error;
      }
    }
    try { canvasRef.current!.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };

  const onPointerCancel = (e: React.PointerEvent) => {
    clearPrediction();
    hoverPtRef.current = null;
    const handled = activeRulerBridge?.onHandle?.('up', 0, 0);
    const hoverChanged = activeRulerBridge?.hoverHandle?.(null);
    if (handled || hoverChanged) forceDraw();
    if (handled) return;
    if (advanced.enabled) advanced.send(s => s.cancel());
    if (quickMask && isStroking) endStroke();
    if (!panState.current && !gesture.current) return;
    panState.current = null;
    gesture.current = null;
    forceDraw();
    try { canvasRef.current!.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };

  const onWheel = (e: React.WheelEvent) => {
    const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
    const z = Math.min(MAX_ZOOM, Math.max(Math.min(MIN_ZOOM, viewport.zoom), viewport.zoom * factor));
    setViewport({ zoom: z });
  };

  const onPointerLeave = (e: React.PointerEvent) => {
    hoverPtRef.current = null;
    onPointerUp(e);
    activeRulerBridge?.hoverHandle?.(null);
    forceDraw();
  };

  const brushCursor = tool === 'brush' || tool === 'eraser' || tool === 'liquify';

  return (
    <div className="canvas-area">
      <canvas
        ref={canvasRef}
        className="paint-canvas"
        style={{ touchAction: 'none', cursor: tool === 'pan' ? 'grab' : brushCursor && overlayModRef.current ? 'none' : 'crosshair' }}
        onDoubleClick={() => advanced.send(s => s.key('Enter'))}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onPointerLeave={onPointerLeave}
        onWheel={onWheel}
      />
    </div>
  );
}
