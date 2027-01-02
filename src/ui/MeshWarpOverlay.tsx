import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { isGraphKeyboardEvent } from './graph-keyboard-scope';
import { useStore } from '../state/store';
import { editableRasterLayer } from '../state/slices/layer-slice';
import { createMeshGrid, meshWarp, type MeshGrid } from '../tools/mesh-warp';
import { perspectiveWarp } from '../tools/perspective';
import { screenToDoc } from './screen-to-doc';
import { notifyStudio } from './studio-notify';
import '../styles/advanced-selection.css';

type Point = MeshGrid['points'][number];
type Drag = { index: number; pointer: number; start: Point; original: Point };
type Pan = { pointer: number; x: number; y: number; usesSpace: boolean };
type Props = { mode: 'mesh' | 'perspective'; close: () => void };

const FIT_MARGIN = 28;
const FIT_BOTTOM = 80;
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 32;
const clampZoom = (zoom: number, min: number, max: number) => Math.max(min, Math.min(max, zoom));
const CORNERS = ['左上', '右上', '左下', '右下'];
const NUDGES: Record<string, Point | undefined> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};

function rotatePoint({ x, y }: Point, cos: number, sin: number): Point {
  return { x: x * cos - y * sin, y: x * sin + y * cos };
}

function toQuad([p00, p10, p01, p11]: Point[]) {
  return {
    x0: p00.x, y0: p00.y, x1: p10.x, y1: p10.y,
    x2: p11.x, y2: p11.y, x3: p01.x, y3: p01.y,
  };
}

function isValidPerspectiveQuad([p00, p10, p01, p11]: Point[]): boolean {
  const corners = [p00, p10, p11, p01];
  const crossProducts = corners.map((a, i) => {
    const b = corners[(i + 1) % 4];
    const c = corners[(i + 2) % 4];
    return (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
  });
  // A cross product is twice the triangle area. Coincident corners make at least one zero.
  const minCross = 2 * 1e-3;
  return crossProducts.every(cross => cross > minCross)
    || crossProducts.every(cross => cross < -minCross);
}

function previewSource(pixels: Uint8ClampedArray, width: number, height: number) {
  const image = new ImageData(pixels.slice(), width, height);
  const scale = Math.min(1, 320 / Math.max(width, height));
  if (scale === 1) return image;

  const source = document.createElement('canvas');
  source.width = width;
  source.height = height;
  const src = source.getContext('2d');
  const small = document.createElement('canvas');
  small.width = Math.max(1, Math.round(width * scale));
  small.height = Math.max(1, Math.round(height * scale));
  const dst = small.getContext('2d');
  if (!src || !dst) return null;
  src.putImageData(image, 0, 0);
  dst.imageSmoothingQuality = 'high';
  dst.drawImage(source, 0, 0, small.width, small.height);
  return dst.getImageData(0, 0, small.width, small.height);
}

export default function MeshWarpOverlay({ mode, close }: Props) {
  const [target] = useState(() => {
    const { doc } = useStore.getState();
    return { id: doc.id, width: doc.width, height: doc.height, layer: editableRasterLayer(doc) };
  });
  const { width, height, layer } = target;
  const vp = useStore(s => s.viewport);
  const [grid, setGrid] = useState(() => {
    const divisions = mode === 'mesh' ? 3 : 1;
    return createMeshGrid(width, height, divisions, divisions);
  });
  const [selected, select] = useState<number | null>(null);
  const drag = useRef<Drag>();
  const pan = useRef<Pan>();
  const space = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const hud = useRef<HTMLElement>(null);
  const preview = useRef<HTMLCanvasElement>(null);
  const bitmap = useRef<ImageData | null>(null);
  const finished = useRef(false);
  const title = mode === 'mesh' ? 'メッシュ変形' : 'パース変形';

  useLayoutEffect(() => {
    const element = dialog.current!;
    const overlay = stage.current!;
    element.showModal?.();
    const canvas = document.querySelector('.paint-canvas');
    function position() {
      if (!canvas) return;
      const { left, top, width, height } = canvas.getBoundingClientRect();
      Object.assign(overlay.style, { left: left + 'px', top: top + 'px', width: width + 'px', height: height + 'px' });
      if (hud.current && width > 0) hud.current.style.left = (left + width / 2) + 'px';
    }
    position();
    // 開いた時点で文書やハンドルが隠れているなら一度だけ全体表示する。
    const rect = canvas?.getBoundingClientRect();
    if (rect) fitViewport(rect, true);
    const observer = canvas && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(position) : null;
    if (observer && canvas) observer.observe(canvas);
    window.addEventListener('resize', position);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', position);
      element.close?.();
    };
  }, []);

  useEffect(() => {
    const element = stage.current!;
    const isSpace = (e: KeyboardEvent) => e.code === 'Space' || e.key === ' ';
    const stopPan = () => {
      const gesture = pan.current;
      pan.current = undefined;
      if (gesture && element.hasPointerCapture?.(gesture.pointer)) element.releasePointerCapture(gesture.pointer);
    };
    const keyDown = (e: KeyboardEvent) => {
      if (!isSpace(e) || e.isComposing || e.ctrlKey || e.metaKey || isGraphKeyboardEvent(e)) return;
      if (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.matches('input, textarea, select'))) return;
      if (e.target instanceof HTMLButtonElement && !e.target.hasAttribute('data-mesh-handle')) return;
      space.current = true;
      e.preventDefault();
      e.stopPropagation();
    };
    const keyUp = (e: KeyboardEvent) => {
      if (!isSpace(e)) return;
      space.current = false;
      if (pan.current?.usesSpace) stopPan();
    };
    const blur = () => {
      space.current = false;
      stopPan();
    };
    const wheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      e.preventDefault();
      if (drag.current) return;
      const { viewport, setViewport } = useStore.getState();
      const rect = element.getBoundingClientRect();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
      const currentZoom = viewport.zoom;
      const zoom = clampZoom(currentZoom * Math.exp(-e.deltaY * unit * 0.0015),
        Math.min(MIN_ZOOM, currentZoom), Math.max(MAX_ZOOM, currentZoom));
      if (!Number.isFinite(zoom) || zoom === currentZoom) return;
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const anchor = screenToDoc(x, y, viewport);
      const rotated = rotatePoint(anchor, Math.cos(viewport.rotation), Math.sin(viewport.rotation));
      setViewport({ zoom, panX: x - rotated.x * zoom, panY: y - rotated.y * zoom });
    };
    element.addEventListener('wheel', wheel, { passive: false });
    window.addEventListener('keydown', keyDown, true);
    window.addEventListener('keyup', keyUp, true);
    window.addEventListener('blur', blur);
    return () => {
      element.removeEventListener('wheel', wheel);
      window.removeEventListener('keydown', keyDown, true);
      window.removeEventListener('keyup', keyUp, true);
      window.removeEventListener('blur', blur);
      blur();
    };
  }, []);

  useLayoutEffect(() => {
    if (layer) bitmap.current = previewSource(layer.pixels, width, height);
  }, [layer, width, height]);

  const flatGrid = useMemo(() => createMeshGrid(width, height, grid.cols, grid.rows), [width, height, grid.cols, grid.rows]);
  useEffect(() => {
    const source = bitmap.current;
    const canvas = preview.current!;
    const ctx = canvas.getContext('2d');
    if (!source || !ctx) return;
    const frame = requestAnimationFrame(() => {
      const { data, width: w, height: h } = source;
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      if (grid.points.every((p, i) => p.x === flatGrid.points[i].x && p.y === flatGrid.points[i].y)) {
        ctx.putImageData(source, 0, 0);
        return;
      }
      const points = grid.points.map(p => ({ x: p.x * w / width, y: p.y * h / height }));
      const warped = mode === 'mesh'
        ? meshWarp(data, w, h, { ...grid, points })
        : perspectiveWarp(data, w, h, toQuad(points));
      const image = new ImageData(w, h);
      image.data.set(warped);
      ctx.putImageData(image, 0, 0);
    });
    return () => cancelAnimationFrame(frame);
  }, [grid, flatGrid, mode, width, height]);

  function apply() {
    if (finished.current) return;
    if (mode === 'perspective' && !isValidPerspectiveQuad(grid.points)) {
      notifyStudio('四隅が重なっているか交差しているためパース変形を適用できません', 'warn');
      return;
    }
    finished.current = true;
    const state = useStore.getState();
    const { doc } = state;
    const active = editableRasterLayer(doc);
    if (!active || active.id !== layer?.id || active.pixels !== layer.pixels
      || doc.id !== target.id || doc.width !== width || doc.height !== height) {
      notifyStudio('対象レイヤーが変更されたか、編集できないため、変形を適用できませんでした。', 'warn');
    } else if (mode === 'mesh') {
      state.applyMeshWarp(grid);
    } else {
      state.applyPerspective(toQuad(grid.points));
    }
    close();
  }

  function updatePoint(index: number, change: (point: Point) => Point) {
    setGrid(current => {
      const point = change(current.points[index]);
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return current;
      const x = Math.max(-width, Math.min(width * 2, point.x));
      const y = Math.max(-height, Math.min(height * 2, point.y));
      if (x === current.points[index].x && y === current.points[index].y) return current;
      const points = current.points.slice();
      points[index] = { x, y };
      return { ...current, points };
    });
  }

  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.isComposing || e.ctrlKey || e.metaKey || isGraphKeyboardEvent(e)) return;
      if (e.key === 'Escape') close();
      else if (e.key === 'Enter') {
        if (e.target instanceof HTMLSelectElement
          || (e.target instanceof HTMLButtonElement && e.target.type === 'button' && !e.target.hasAttribute('data-mesh-handle'))) return;
        apply();
      } else {
        const direction = NUDGES[e.key];
        if (!direction || selected === null || e.target instanceof HTMLSelectElement) return;
        const step = e.shiftKey ? 10 : 1;
        updatePoint(selected, p => ({ x: p.x + direction.x * step, y: p.y + direction.y * step }));
      }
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
    const gesture = drag.current;
    if (!gesture || gesture.pointer !== e.pointerId) return;
    const end = point(e);
    updatePoint(gesture.index, () => ({
      x: gesture.original.x + end.x - gesture.start.x,
      y: gesture.original.y + end.y - gesture.start.y,
    }));
  }

  function reset(divisions: number) {
    drag.current = undefined;
    select(null);
    setGrid(createMeshGrid(width, height, divisions, divisions));
  }

  function fitViewport(rect: DOMRect = stage.current!.getBoundingClientRect(), onlyIfClipped = false) {
    const hudRect = hud.current?.getBoundingClientRect();
    const visibleBottom = hudRect?.height && hudRect.top >= rect.top
      ? Math.min(rect.height, hudRect.top - rect.top) : rect.height;
    const hudHeight = Math.ceil(hudRect?.height ?? 0);
    const bottomMargin = Math.max(FIT_BOTTOM, hudHeight > 0 ? hudHeight + 24 : 0);
    const availableWidth = rect.width - 2 * FIT_MARGIN;
    const availableHeight = Math.min(rect.height - bottomMargin, visibleBottom) - FIT_MARGIN;
    if (availableWidth <= 0 || availableHeight <= 0) return;
    const { viewport, setViewport } = useStore.getState();
    const cos = Math.cos(viewport.rotation), sin = Math.sin(viewport.rotation);
    const points = [...grid.points, { x: 0, y: 0 }, { x: width, y: 0 }, { x: 0, y: height }, { x: width, y: height }];
    const rotated = points.map(p => rotatePoint(p, cos, sin));
    const xs = rotated.map(p => p.x), ys = rotated.map(p => p.y);
    const left = Math.min(...xs), right = Math.max(...xs);
    const top = Math.min(...ys), bottom = Math.max(...ys);
    if (onlyIfClipped) {
      const { zoom, panX, panY } = viewport;
      if (panX + left * zoom >= -0.5 && panX + right * zoom <= rect.width + 0.5
        && panY + top * zoom >= -0.5 && panY + bottom * zoom <= visibleBottom + 0.5) return;
    }
    const zoom = Math.min(MAX_ZOOM, availableWidth / (right - left), availableHeight / (bottom - top));
    setViewport({
      zoom,
      panX: (rect.width - (left + right) * zoom) / 2,
      panY: FIT_MARGIN + (availableHeight - (top + bottom) * zoom) / 2,
    });
  }

  function startPan(e: PointerEvent<HTMLDivElement>) {
    const usesSpace = e.button === 0 && space.current;
    if ((!usesSpace && e.button !== 1) || drag.current || pan.current) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pan.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, usesSpace };
  }

  function movePan(e: PointerEvent<HTMLDivElement>) {
    const gesture = pan.current;
    if (!gesture || gesture.pointer !== e.pointerId) return;
    const { viewport, setViewport } = useStore.getState();
    setViewport({ panX: viewport.panX + e.clientX - gesture.x, panY: viewport.panY + e.clientY - gesture.y });
    gesture.x = e.clientX;
    gesture.y = e.clientY;
  }

  function endPan(e: PointerEvent<HTMLDivElement>) {
    if (pan.current?.pointer === e.pointerId) pan.current = undefined;
  }

  const stride = grid.cols + 1;
  const lines = grid.points.map(({ x, y }, i) => {
    const right = i % stride < grid.cols && grid.points[i + 1];
    const below = grid.points[i + stride];
    return (right ? `M${x} ${y}L${right.x} ${right.y}` : '')
      + (below ? `M${x} ${y}L${below.x} ${below.y}` : '');
  }).join('');

  const view = { transformOrigin: '0 0', transform: `translate(${vp.panX}px,${vp.panY}px) rotate(${vp.rotation}rad) scale(${vp.zoom})` };
  return createPortal(<dialog className="selection-transform mesh-warp" role="dialog" aria-modal="true"
    aria-label={title} ref={dialog} onCancel={e => { e.preventDefault(); close(); }}>
    <div ref={stage} className="transform-stage" onPointerDownCapture={startPan} onPointerMove={movePan}
      onPointerUp={endPan} onPointerCancel={endPan} onLostPointerCapture={endPan}>
      <div className="mesh-warp-clip"><div style={view}>
        <canvas className="mesh-warp-preview" ref={preview} style={{ width, height }} aria-hidden="true" />
        <svg className="mesh-warp-grid" width={width} height={height} aria-hidden="true">
          <path d={lines} vectorEffect="non-scaling-stroke" />
          <path d={lines} vectorEffect="non-scaling-stroke" />
        </svg>
      </div></div>
      <div style={view}>
        {grid.points.map((p, index) => <button key={index} type="button" data-mesh-handle={index}
          aria-label={mode === 'mesh' ? `制御点 ${index + 1}` : CORNERS[index]}
          aria-pressed={index === selected}
          style={{ left: p.x, top: p.y, transform: `translate(-50%, -50%) rotate(${-vp.rotation}rad) scale(${1 / vp.zoom})` }}
          onFocus={() => select(index)} onClick={() => select(index)}
          onPointerDown={e => {
            if (drag.current || pan.current || e.button !== 0) return;
            e.currentTarget.focus();
            e.currentTarget.setPointerCapture?.(e.pointerId);
            drag.current = { index, pointer: e.pointerId, start: point(e), original: p };
            select(index);
          }}
          onPointerMove={move}
          onPointerUp={e => {
            if (!drag.current || drag.current.pointer !== e.pointerId) return;
            move(e);
            drag.current = undefined;
          }}
          onLostPointerCapture={e => {
            if (drag.current?.pointer === e.pointerId) drag.current = undefined;
          }}
          onPointerCancel={e => {
            const gesture = drag.current;
            if (!gesture || gesture.pointer !== e.pointerId) return;
            updatePoint(gesture.index, () => gesture.original);
            drag.current = undefined;
          }} />)}
      </div>
    </div>
    <footer ref={hud}>
      <strong>{title}</strong>
      {mode === 'mesh' && <label>分割 <select value={grid.cols} onChange={e => reset(Number(e.target.value))}>
        {[2, 3, 4].map(n => <option key={n} value={n}>{n}×{n}</option>)}
      </select></label>}
      <button className="mini" type="button" onClick={() => reset(grid.cols)}>リセット</button>
      <button className="mini" type="button" onClick={() => fitViewport()}>全体表示</button>
      <span className="mesh-warp-commit">
        <button className="mini" type="button" onClick={close} aria-keyshortcuts="Escape">キャンセル</button>
        <button className="mini mesh-warp-apply" type="submit" onClick={apply} aria-keyshortcuts="Enter">適用</button>
      </span>
    </footer>
  </dialog>, document.body);
}
