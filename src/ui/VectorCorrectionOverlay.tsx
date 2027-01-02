/**
 * キャンバス直接線修正の overlay。ActiveLayerInspectors(遅延読込)から .stage へ portal するので初期 JS に含まれない。
 *
 * portal のイベントは React ツリー上 .stage / Canvas へ届かないため、ツール操作は自然に遮断される。
 * 画面移動と拡大縮小(中ボタン・手のひらツール・Shift+ドラッグ・ホイール)だけは下の .paint-canvas へ送り直す。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { isGraphKeyboardEvent } from './graph-keyboard-scope';
import { useStore } from '../state/store';
import type {
  PaintDocument,
  PathPoint,
  PointerSample,
  VectorLayerData,
  VectorStroke,
  VectorSubpath,
} from '../types';
import { adjustLocalLineWidth } from '../vector/local-width';
import { fitStrokeWithDensity, flattenPressurePath, type VectorPointDensityOptions } from '../vector/pressure-vector';
import {
  addControlPoint,
  deleteControlPoint,
  moveControlPoint,
  redrawVectorLineWidth,
  redrawVectorSegment,
  splitVectorLine,
  toggleCornerPoint,
} from '../vector/vector-correction';
import { isCornerPoint, computeSubpathsBounds, hitTestSubpath, moveBezierHandle, translateSubpaths, transformSubpaths, duplicateSubpaths, deleteSubpaths } from '../vector/vector-object-ops';
import { applyMatToPoint, aroundPivot, rotationMat, scaleMat } from '../vector/path-transform';
import { handles } from './transform-handles';
import { pinchVectorPath } from '../vector/vector-edit';
import { isModalOpen, topmostOpenMenu } from './menu-popover';
import { screenToDoc } from './screen-to-doc';
import '../styles/vector-correction.css';

export const VECTOR_CORRECTION_MODES = [
  { id: 'off', label: '描画(通常)' },
  { id: 'draw', label: 'ベクター線を描く' },
  { id: 'object-select', label: 'オブジェクト選択' },
  { id: 'control-move', label: '制御点移動' },
  { id: 'control-add', label: '制御点追加' },
  { id: 'control-delete', label: '制御点削除' },
  { id: 'control-corner', label: '角/スムーズ' },
  { id: 'control-split', label: '線分割' },
  { id: 'pinch', label: '線つまみ' },
  { id: 'redraw-line', label: '線描き直し' },
  { id: 'redraw-width', label: '線幅描き直し' },
  { id: 'width-thicken', label: '部分太く' },
  { id: 'width-narrow', label: '部分細く' },
] as const;

export type VectorCorrectionMode = (typeof VECTOR_CORRECTION_MODES)[number]['id'];
export type ActiveCorrectionMode = Exclude<VectorCorrectionMode, 'off'>;

type Viewport = { panX: number; panY: number; zoom: number; rotation: number };
type Point = { x: number; y: number };
type NodeRef = { si: number; pi: number };

const RADIUS_MODES: ReadonlySet<ActiveCorrectionMode> = new Set([
  'pinch', 'redraw-line', 'redraw-width', 'width-thicken', 'width-narrow',
]);
const NODE_HOVER_MODES: ReadonlySet<ActiveCorrectionMode> = new Set([
  'control-move', 'control-delete', 'control-corner', 'control-split',
]);
/** Shift+ドラッグが Canvas の画面移動にならないツール(選択の追加や、.stage 側の操作に使う)。 */
const NO_SHIFT_PAN_TOOLS: ReadonlySet<string> = new Set([
  'select-rect', 'select-lasso', 'select-polygon', 'select-magnetic', 'quick-select', 'select-row', 'select-col', 'select-ellipse', 'magic-wand', 'pen', 'gradient', 'text',
]);
const WIDTH_STEP = 1.2;
const MAX_STEPS_PER_EVENT = 1000;

const finiteOr = (value: number, fallback: number) => (Number.isFinite(value) ? value : fallback);
const safeZoom = (zoom: number) => (Number.isFinite(zoom) && zoom > 0 ? zoom : 1);

/** screenToDoc の逆変換(拡大 -> 回転 -> 移動)。非有限値と 0 以下の倍率でも有限の座標を返す。 */
export function docToScreen(x: number, y: number, vp: Viewport): Point {
  const zoom = safeZoom(vp.zoom);
  const rotation = finiteOr(vp.rotation, 0);
  const sx = finiteOr(x, 0) * zoom;
  const sy = finiteOr(y, 0) * zoom;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  return {
    x: sx * cos - sy * sin + finiteOr(vp.panX, 0),
    y: sx * sin + sy * cos + finiteOr(vp.panY, 0),
  };
}

/** 直接修正できるアクティブベクターレイヤー。自身か親グループがロック/非表示なら null。 */
export function editableVectorLayer(doc: PaintDocument) {
  const layer = doc.layers.find((item) => item.id === doc.activeLayerId);
  if (!layer?.vectorData || !layer.pixels || layer.locked || !layer.visible) return null;
  const seen = new Set<string>();
  let childId = layer.id;
  for (;;) {
    const parent = doc.layers.find((item) => item.kind === 'group' && item.children?.includes(childId));
    if (!parent || seen.has(parent.id)) return layer;
    if (parent.locked || !parent.visible) return null;
    seen.add(parent.id);
    childId = parent.id;
  }
}

/** 画面座標 -> ドキュメント座標。変換できない(倍率 0 など)場合は null。 */
function docPoint(e: { clientX: number; clientY: number }, element: HTMLElement): Point | null {
  const rect = element.getBoundingClientRect();
  const pt = screenToDoc(e.clientX - rect.left, e.clientY - rect.top, useStore.getState().viewport);
  return Number.isFinite(pt.x) && Number.isFinite(pt.y) ? pt : null;
}

const hitRadiusFor = (zoom: number) => Math.max(12, 14 / safeZoom(zoom));

function nearestNode(data: VectorLayerData, at: Point, radius: number): NodeRef | null {
  let best: NodeRef | null = null;
  let bestDistance = radius;
  data.subpaths.forEach((sp, si) => sp.path.points.forEach((p, pi) => {
    const distance = Math.hypot(p.x - at.x, p.y - at.y);
    if (distance <= bestDistance) {
      bestDistance = distance;
      best = { si, pi };
    }
  }));
  return best;
}

/** path.ts と同じ解釈(前点の out と次点の in が両方ある区間だけ 3 次ベジェ)で画面上の d を作る。 */
function subpathD(sp: VectorSubpath, vp: Viewport): string {
  const { points, closed } = sp.path;
  if (points.length === 0) return '';
  const at = (x: number, y: number) => {
    const p = docToScreen(x, y, vp);
    return `${p.x.toFixed(2)} ${p.y.toFixed(2)}`;
  };
  const segment = (a: PathPoint, b: PathPoint) => (
    a.outX !== undefined && a.outY !== undefined && b.inX !== undefined && b.inY !== undefined
      ? ` C ${at(a.outX, a.outY)} ${at(b.inX, b.inY)} ${at(b.x, b.y)}`
      : ` L ${at(b.x, b.y)}`
  );
  let d = `M ${at(points[0].x, points[0].y)}`;
  for (let i = 1; i < points.length; i += 1) d += segment(points[i - 1], points[i]);
  if (closed && points.length > 1) d += `${segment(points[points.length - 1], points[0])} Z`;
  return d;
}

/**
 * 筆圧を反映した線の塗り形状(画面座標)。区間の台形と頂点の円を同じ向きで 1 本の path にまとめ、
 * 半透明でも重なりが濃くならないようにする。
 */
function widthOutlineD(sp: VectorSubpath, vp: Viewport): string {
  const zoom = safeZoom(vp.zoom);
  const half = (sp.stroke?.width ?? 0) / 2;
  const vertices = flattenPressurePath(sp.path)
    .map((v) => ({ ...docToScreen(v.x, v.y, vp), r: half * v.p * zoom }));
  return vertices.map((b, i) => {
    const dot = `M ${b.x + b.r} ${b.y} a ${b.r} ${b.r} 0 1 0 ${-2 * b.r} 0 a ${b.r} ${b.r} 0 1 0 ${2 * b.r} 0 Z`;
    const a = vertices[i - 1];
    const length = a ? Math.hypot(b.x - a.x, b.y - a.y) : 0;
    if (!a || length === 0) return dot;
    const nx = -(b.y - a.y) / length;
    const ny = (b.x - a.x) / length;
    return `M ${a.x + nx * a.r} ${a.y + ny * a.r} L ${b.x + nx * b.r} ${b.y + ny * b.r}`
      + ` L ${b.x - nx * b.r} ${b.y - ny * b.r} L ${a.x - nx * a.r} ${a.y - ny * a.r} Z ${dot}`;
  }).join(' ');
}

type Bounds = NonNullable<ReturnType<typeof computeSubpathsBounds>>;
type ObjectDrag = { indices: readonly number[]; box: Bounds; handle?: string };

function objectBox(data: VectorLayerData, indices: readonly number[], zoom: number) {
  const b = computeSubpathsBounds(data, indices);
  if (!b) return null;
  // 水平線や短い線でも対辺のハンドルを分離する。
  const width = Math.max(b.width, 40 / zoom), height = Math.max(b.height, 40 / zoom);
  return { ...b, width, height, x: b.cx - width / 2, y: b.cy - height / 2 };
}

function transformDrag(data: VectorLayerData, drag: ObjectDrag, start: Point, pt: Point, e: PointerEvent) {
  const { indices, box: { cx, cy, width, height }, handle } = drag;
  const dx = pt.x - start.x, dy = pt.y - start.y;
  if (!dx && !dy) return data;
  if (handle === 'rotate') {
    let angle = Math.atan2(pt.y - cy, pt.x - cx) - Math.atan2(start.y - cy, start.x - cx);
    if (e.shiftKey) angle = Math.round(angle * 12 / Math.PI) * Math.PI / 12;
    return transformSubpaths(data, indices, aroundPivot(rotationMat(angle), cx, cy));
  }
  const direction = handles.find(([, , id]) => id === handle);
  if (!direction) return translateSubpaths(data, indices, dx, dy);
  const [hx, hy] = direction;
  const factor = e.altKey ? 2 : 1;
  let sx = width < 1e-6 ? 1 : Math.max(0.01, 1 + factor * hx * dx / width);
  let sy = height < 1e-6 ? 1 : Math.max(0.01, 1 + factor * hy * dy / height);
  if (e.shiftKey) sx = sy = Math.abs(sx - 1) > Math.abs(sy - 1) ? sx : sy;
  return transformSubpaths(data, indices, aroundPivot(scaleMat(sx, sy),
    e.altKey ? cx : cx - hx * width / 2, e.altKey ? cy : cy - hy * height / 2));
}

function ObjectFrame({ box, viewport }: { box: Bounds; viewport: Viewport }) {
  const center = docToScreen(box.cx, box.cy, viewport);
  const w = box.width * viewport.zoom / 2, h = box.height * viewport.zoom / 2;
  return <g transform={`translate(${center.x} ${center.y}) rotate(${viewport.rotation * 180 / Math.PI})`}>
    <rect className="vc-box" x={-w} y={-h} width={2*w} height={2*h} />
    <line className="vc-handle-line" y1={-h} y2={-h-28} />
    {handles.map(([hx, hy, id]) => (
      <g key={id} transform={`translate(${hx*w} ${hy*h - (id === 'rotate' ? 28 : 0)})`}>
        <rect className="vc-grip" data-handle={id} x={-5} y={-5} width={10} height={10}
          rx={id === 'rotate' ? 5 : 1} style={{ cursor: id === 'rotate' ? 'grab' : id + '-resize' }} />
      </g>
    ))}
  </g>;
}

function BezierHandles({ point, viewport }: { point: PathPoint; viewport: Viewport }) {
  const a = docToScreen(point.x, point.y, viewport);
  return <>{(['in', 'out'] as const).map(side => {
    const x = point[`${side}X`], y = point[`${side}Y`];
    if (x === undefined || y === undefined || (x === point.x && y === point.y)) return null;
    const b = docToScreen(x, y, viewport);
    return <g key={side}>
      <line className="vc-handle-line" x1={a.x} y1={a.y} x2={b.x} y2={b.y} />
      <circle className="vc-handle" data-bezier={side} tabIndex={0} role="group"
        aria-label={side === 'in' ? '入側ハンドル' : '出側ハンドル'} cx={b.x} cy={b.y} r={5} />
    </g>;
  })}</>;
}

interface Gesture {
  readonly object?: ObjectDrag;
  readonly bezier?: 'in' | 'out';
  readonly mode: ActiveCorrectionMode;
  readonly pointerId: number;
  readonly element: HTMLElement;
  readonly layerId: string;
  /** 開始時のデータ。途中で Undo などにより差し替わったら確定せず破棄する。 */
  readonly base: VectorLayerData;
  readonly radius: number;
  readonly start: Point;
  /** 開始時の密度設定と、描く線の色・太さ。 */
  readonly density: VectorPointDensityOptions;
  readonly stroke: VectorStroke;
  readonly node: NodeRef | null;
  /** 部分太く/細くで最後に適用した位置。 */
  last: Point;
  working: VectorLayerData;
  readonly samples: PointerSample[];
}

function isStale(g: Gesture): boolean {
  if (isModalOpen() || g.element.closest('[inert]')) return true;
  const layer = editableVectorLayer(useStore.getState().doc);
  return !layer || layer.id !== g.layerId || layer.vectorData !== g.base;
}

function samplePressure(mode: ActiveCorrectionMode, e: PointerEvent): number {
  // マウスには筆圧が無いので、線を描く・描き直すときは指定の線幅を細らせない。
  if ((mode === 'draw' || mode === 'redraw-line') && e.pointerType === 'mouse') return 1;
  return e.pressure > 0 ? e.pressure : 0.65;
}

function widen(g: Gesture, at: Point) {
  g.working = adjustLocalLineWidth(
    g.working, at.x, at.y, g.radius, g.mode === 'width-thicken' ? 'thicken' : 'narrow', WIDTH_STEP,
  );
  g.last = at;
}

/** ポインタの現在位置を進行中の操作へ反映する(store は触らない)。 */
function advance(g: Gesture, e: PointerEvent, release: boolean) {
  const pt = docPoint(e, g.element);
  if (!pt) return;
  switch (g.mode) {
    case 'object-select':
      if (g.object) g.working = transformDrag(g.base, g.object, g.start, pt, e);
      break;
    case 'control-move': {
      if (g.bezier && g.node) {
        g.working = pt.x === g.start.x && pt.y === g.start.y ? g.base
          : moveBezierHandle(g.base, g.node.si, g.node.pi, g.bezier, pt.x, pt.y,
            { breakSymmetry: e.altKey, snapAngleDeg: e.shiftKey ? 15 : undefined });
        break;
      }
      const dx = pt.x - g.start.x;
      const dy = pt.y - g.start.y;
      g.working = g.node && (dx !== 0 || dy !== 0)
        ? moveControlPoint(g.base, g.node.si, g.node.pi, dx, dy)
        : g.base;
      break;
    }
    case 'pinch':
      g.working = pinchVectorPath(g.base, g.start.x, g.start.y, pt.x, pt.y, g.radius);
      break;
    case 'width-thicken':
    case 'width-narrow': {
      const spacing = g.radius * 0.25;
      // 速いドラッグでも線を飛ばさないよう、間隔ごとに補間して適用する。
      for (let step = 0; step < MAX_STEPS_PER_EVENT; step += 1) {
        const distance = Math.hypot(pt.x - g.last.x, pt.y - g.last.y);
        if (distance < spacing) break;
        const t = spacing / distance;
        widen(g, { x: g.last.x + (pt.x - g.last.x) * t, y: g.last.y + (pt.y - g.last.y) * t });
      }
      break;
    }
    case 'draw':
    case 'redraw-line':
    case 'redraw-width': {
      const last = g.samples[g.samples.length - 1];
      const distance = Math.hypot(pt.x - last.x, pt.y - last.y);
      // 新規の線は密度調整の材料になるので、画面 1px 間隔で細かく取る。
      const step = g.mode === 'draw' ? 1 : 3;
      const spacing = release ? 1e-6 : step / safeZoom(useStore.getState().viewport.zoom);
      if (distance < spacing) break;
      // pointerup の筆圧は 0 なので直前の値を引き継ぐ。
      g.samples.push({ ...pt, pressure: release ? last.pressure : samplePressure(g.mode, e), t: e.timeStamp });
      break;
    }
  }
}

/** 確定すべきデータ。変化が無ければ null。 */
function outcome(g: Gesture): VectorLayerData | null {
  let next = g.working;
  if (g.mode === 'draw' || g.mode === 'redraw-line' || g.mode === 'redraw-width') {
    const first = g.samples[0];
    // クリック時の手ぶれ程度の動きで線を置き換えない。
    const minExtent = 3 / safeZoom(useStore.getState().viewport.zoom);
    if (g.samples.length < 2
      || !g.samples.some((s) => Math.hypot(s.x - first.x, s.y - first.y) >= minExtent)) return null;
    if (g.mode === 'redraw-width') {
      next = redrawVectorLineWidth(g.base, g.samples, g.radius);
    } else {
      const path = fitStrokeWithDensity(g.samples, g.density);
      next = g.mode === 'draw'
        ? { subpaths: [...g.base.subpaths, { path, stroke: g.stroke, fill: null }] }
        : redrawVectorSegment(g.base, g.samples, g.radius, path.points);
    }
  }
  return next === g.base ? null : next;
}

/** 同じ種類のイベントを作り直して下の Canvas へ送る(画面移動・拡大縮小の実装を二重に持たない)。 */
function forwardToCanvas(element: HTMLElement, native: Event) {
  const canvas = element.parentElement?.querySelector('.paint-canvas');
  const EventClass = native.constructor as new (type: string, init: object) => Event;
  canvas?.dispatchEvent(new EventClass(native.type, native));
}

interface OverlayView {
  readonly preview: VectorLayerData | null;
  readonly guide: readonly Point[];
  /** overlay 左上を原点とする画面座標。 */
  readonly cursor: Point | null;
  readonly node: NodeRef | null;
}

const IDLE_VIEW: OverlayView = { preview: null, guide: [], cursor: null, node: null };

export interface VectorCorrectionOverlayProps {
  readonly mode: ActiveCorrectionMode;
  /** 影響範囲(ドキュメント px)。 */
  readonly radius: number;
  readonly data: VectorLayerData;
  /** 線を描く・描き直すときの制御点の密度。 */
  readonly density: VectorPointDensityOptions;
  /** 「ベクター線を描く」で確定した線の制御点数。 */
  readonly onStrokePointCount?: (count: number) => void;
  readonly onCommit: (next: VectorLayerData) => void;
  readonly selectedSubpaths?: readonly number[];
  readonly onSelectedSubpathsChange?: (indices: readonly number[]) => void;
  readonly onExit: () => void;
}

export function VectorCorrectionOverlay({
  mode, radius, data, density, onStrokePointCount, onCommit, onExit, selectedSubpaths, onSelectedSubpathsChange,
}: VectorCorrectionOverlayProps) {
  const viewport = useStore((s) => s.viewport);
  const tool = useStore((s) => s.tool);
  const panTool = tool === 'pan';
  const pageSession = useStore((s) => s.pageSession);
  const [local, setLocal] = useState<readonly number[]>([]);
  const selected = selectedSubpaths ?? local;
  const selection = new Set(selected);
  const select = onSelectedSubpathsChange ?? setLocal;
  const [anchor, setAnchor] = useState<NodeRef | null>(null);
  const [stage, setStage] = useState<HTMLElement | null>(null);
  const [view, setView] = useState<OverlayView>(IDLE_VIEW);
  const [, setLayoutRev] = useState(0);
  const gesture = useRef<Gesture | null>(null);
  const removeListeners = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (mode !== 'object-select') return;
    const keydown = (e: KeyboardEvent) => {
      if (gesture.current || isModalOpen() || topmostOpenMenu() || stage?.closest('[inert]') || e.defaultPrevented || e.isComposing || e.keyCode === 229
        || editableVectorLayer(useStore.getState().doc)?.vectorData !== data) return;
      const field = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
      if (document.activeElement?.closest(field) || (e.target instanceof Element && e.target.closest(field))) return;
      if (isGraphKeyboardEvent(e)) return;
      const command = e.ctrlKey || e.metaKey;
      const arrow = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].indexOf(e.key);
      if (!command && (e.key === 'PageDown' || e.key === 'PageUp') && data.subpaths.length) {
        const n = data.subpaths.length;
        const step = e.key === 'PageDown' ? 1 : -1;
        const index = ((selected[selected.length - 1] ?? (step > 0 ? -1 : 0)) + step + n) % n;
        select(e.shiftKey && !selected.includes(index) ? [...selected, index] : [index]);
      } else if (command && e.key.toLowerCase() === 'a') {
        select(data.subpaths.map((_, i) => i));
      } else if (!selected.length) return;
      else if (command && e.key.toLowerCase() === 'd') {
        const copy = duplicateSubpaths(data, selected);
        onCommit(copy.data);
        select(copy.duplicatedIndices);
      } else if (e.key === 'Backspace' || e.key === 'Delete') {
        onCommit(deleteSubpaths(data, selected));
        select([]);
      } else if (!command && ['[', ']', '+', '-'].includes(e.key)) {
        const box = computeSubpathsBounds(data, selected);
        if (!box) return;
        const factor = e.key === '+' ? 1.1 : 1 / 1.1;
        const matrix = e.key === '[' || e.key === ']'
          ? rotationMat(e.key === '[' ? -Math.PI / 12 : Math.PI / 12)
          : scaleMat(factor, factor);
        onCommit(transformSubpaths(data, selected, aroundPivot(matrix, box.cx, box.cy)));
      } else if (arrow >= 0 && !command) {
        const step = e.shiftKey ? 10 : 1;
        onCommit(translateSubpaths(data, selected, [-step, step, 0, 0][arrow], [0, 0, -step, step][arrow]));
      } else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  }, [mode, selected, data, select, onCommit, stage]);

  // ページ切替でも .stage 要素は維持される。pageSession が変わるたびに参照を同期する。
  useLayoutEffect(() => setStage(document.querySelector<HTMLElement>('.stage')), [pageSession]);

  useEffect(() => {
    if (!stage) return undefined;
    const sync = () => setLayoutRev((n) => n + 1);
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', sync);
      return () => window.removeEventListener('resize', sync);
    }
    const observer = new ResizeObserver(sync);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [stage]);

  const stop = useCallback(() => {
    const g = gesture.current;
    gesture.current = null;
    removeListeners.current?.();
    removeListeners.current = null;
    if (!g) return;
    try { g.element.releasePointerCapture(g.pointerId); } catch { /* 解放済み */ }
    setView((v) => ({ ...v, preview: null, guide: [], node: null }));
  }, []);

  // モード・データ・ステージの差し替えとアンマウントでは、確定せずに中断する。
  useLayoutEffect(() => stop, [stop, mode, data, stage]);

  const localPoint = (e: { clientX: number; clientY: number }, element: HTMLElement): Point => {
    const rect = element.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const listen = (g: Gesture) => {
    const mine = (e: PointerEvent) => e.pointerId === g.pointerId;
    const onMove = (e: PointerEvent) => {
      if (!mine(e)) return;
      if (e.buttons === 0 || isStale(g)) { stop(); return; }
      const coalesced = e.getCoalescedEvents?.() ?? [];
      for (const item of coalesced.length > 0 ? coalesced : [e]) advance(g, item, false);
      setView({
        preview: g.working === g.base ? null : g.working,
        guide: g.samples.slice(),
        cursor: localPoint(e, g.element),
        node: g.node,
      });
    };
    const onUp = (e: PointerEvent) => {
      if (!mine(e)) return;
      let next: VectorLayerData | null = null;
      if (!isStale(g)) {
        advance(g, e, true);
        next = outcome(g);
      }
      stop();
      if (!next) return;
      onCommit(next);
      if (g.mode === 'draw') onStrokePointCount?.(next.subpaths[next.subpaths.length - 1].path.points.length);
    };
    // 同じポインタの新しい pointerdown は、解放を取り逃した印。
    const onAbort = (e: PointerEvent) => {
      if (!mine(e)) return;
      setAnchor(null);
      stop();
    };
    const captured = [
      ['pointermove', onMove],
      ['pointerup', onUp],
      ['pointercancel', onAbort],
      ['pointerdown', onAbort],
      ['lostpointercapture', onAbort],
    ] as const;
    for (const [type, listener] of captured) window.addEventListener(type, listener, true);
    window.addEventListener('blur', stop);
    removeListeners.current = () => {
      for (const [type, listener] of captured) window.removeEventListener(type, listener, true);
      window.removeEventListener('blur', stop);
    };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as Element).closest('.vc-pill')) return;
    const element = e.currentTarget;
    const target = (e.target as SVGElement).dataset;
    const shiftPan = e.shiftKey && mode !== 'object-select' && !(mode === 'control-move' && (target.bezier || e.altKey)) && !NO_SHIFT_PAN_TOOLS.has(tool);
    if (e.button === 1 || (e.button === 0 && (panTool || shiftPan))) {
      e.preventDefault();
      e.stopPropagation();
      forwardToCanvas(element, e.nativeEvent);
      return;
    }
    if (e.button !== 0 || gesture.current) return;
    if (isModalOpen() || element.closest('[inert]')) return;
    const layer = editableVectorLayer(useStore.getState().doc);
    const base = layer?.vectorData;
    const pt = docPoint(e, element);
    if (!layer || !base || !pt) return;
    e.preventDefault();

    const hit = hitRadiusFor(useStore.getState().viewport.zoom);
    if (mode === 'control-add' || mode === 'control-delete'
      || mode === 'control-corner' || mode === 'control-split') {
      const operation = {
        'control-add': addControlPoint,
        'control-delete': deleteControlPoint,
        'control-corner': toggleCornerPoint,
        'control-split': splitVectorLine,
      }[mode];
      const next = operation(base, pt.x, pt.y, hit);
      if (next !== base) onCommit(next);
      return;
    }

    let object: ObjectDrag | undefined;
    if (mode === 'object-select') {
      element.focus({ preventScroll: true });
      const zoom = safeZoom(viewport.zoom);
      const box = objectBox(base, selected, zoom);
      const inside = box && Math.abs(pt.x - box.cx) <= box.width / 2 && Math.abs(pt.y - box.cy) <= box.height / 2;
      let indices = selected;
      if (!target.handle) {
        const si = hitTestSubpath(base, pt.x, pt.y, (e.pointerType === 'touch' ? 22 : 8) / zoom);
        if (e.shiftKey && si !== null) {
          select(selected.includes(si) ? selected.filter(i => i !== si) : [...selected, si]);
          return;
        }
        if (si !== null && !selected.includes(si)) indices = [si];
        if (si === null && !inside) { select([]); return; }
      }
      const bounds = computeSubpathsBounds(base, indices);
      if (!bounds) return;
      select(indices);
      object = { indices, box: bounds, handle: target.handle };
    }
    const side = target.bezier;
    const node = mode === 'control-move' ? side ? anchor : nearestNode(base, pt, hit) : null;
    if (mode === 'control-move') {
      element.focus({ preventScroll: true });
      setAnchor(node);
    }
    const bezier = side === 'in' || side === 'out' ? side : e.altKey && node ? 'out' : undefined;
    if (mode === 'control-move' && !node) return;
    const { primary, brush } = useStore.getState();
    const g: Gesture = {
      mode,
      pointerId: e.pointerId,
      element,
      object, bezier,
      layerId: layer.id,
      base,
      radius,
      start: pt,
      density,
      stroke: { color: { ...primary }, width: brush.size },
      node,
      last: pt,
      working: base,
      samples: mode === 'draw' || mode === 'redraw-line' || mode === 'redraw-width'
        ? [{ ...pt, pressure: samplePressure(mode, e.nativeEvent), t: e.timeStamp }]
        : [],
    };
    if (mode === 'width-thicken' || mode === 'width-narrow') widen(g, pt);
    gesture.current = g;
    try { element.setPointerCapture(e.pointerId); } catch { /* 捕捉できなくても window で追える */ }
    listen(g);
    setView({
      preview: g.working === base ? null : g.working,
      guide: g.samples.slice(),
      cursor: localPoint(e, element),
      node,
    });
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (gesture.current) return;
    const cursor = localPoint(e, e.currentTarget);
    const pt = NODE_HOVER_MODES.has(mode) ? docPoint(e, e.currentTarget) : null;
    const node = pt ? nearestNode(data, pt, hitRadiusFor(viewport.zoom)) : null;
    if (mode === 'control-move' && node && !(e.target as SVGElement).dataset.bezier
      && (node.si !== anchor?.si || node.pi !== anchor.pi)) setAnchor(node);
    setView((v) => ({ ...v, cursor, node }));
  };

  const onPointerLeave = () => {
    if (!gesture.current) setView((v) => ({ ...v, cursor: null, node: null }));
  };

  const onWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    e.stopPropagation();
    forwardToCanvas(e.currentTarget, e.nativeEvent);
  };

  const adjustAnchor = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (mode !== 'control-move' || gesture.current || isModalOpen() || e.nativeEvent.isComposing
      || e.ctrlKey || e.metaKey || (e.target as Element).closest('.vc-pill')
      || editableVectorLayer(useStore.getState().doc)?.vectorData !== data) return;
    if (e.key === 'PageDown' || e.key === 'PageUp') {
      const nodes = data.subpaths.flatMap((sp, si) => sp.path.points.map((_, pi) => ({ si, pi })));
      if (!nodes.length) return;
      const index = nodes.findIndex(n => n.si === anchor?.si && n.pi === anchor.pi);
      const step = e.key === 'PageDown' ? 1 : -1;
      setAnchor(nodes[(nodes.length + (index < 0 && step < 0 ? 0 : index) + step) % nodes.length]);
    } else {
      const arrow = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].indexOf(e.key);
      if (arrow < 0 || !anchor) return;
      const { si, pi } = anchor;
      const p = data.subpaths[si]?.path.points[pi];
      if (!p) return;
      const dx = [-1, 1, 0, 0][arrow], dy = [0, 0, -1, 1][arrow];
      const side = (e.target as SVGElement).dataset.bezier ?? (e.altKey ? 'out' : undefined);
      if (side === 'in' || side === 'out') {
        const x = p[`${side}X`] ?? p.x, y = p[`${side}Y`] ?? p.y;
        // 右・下は時計回り、左・上は反時計回り。引き出し前は矢印方向に動かす。
        const target = e.shiftKey && (x !== p.x || y !== p.y)
          ? applyMatToPoint(aroundPivot(rotationMat((dx + dy) * Math.PI / 12), p.x, p.y), x, y)
          : { x: x + dx, y: y + dy };
        onCommit(moveBezierHandle(data, si, pi, side, target.x, target.y, { breakSymmetry: e.altKey }));
      } else onCommit(moveControlPoint(data, si, pi, dx, dy));
    }
    e.stopPropagation();
    e.preventDefault();
  };

  if (!stage) return null;
  const shown = view.preview ?? data;
  const zoom = safeZoom(viewport.zoom);
  const box = mode === 'object-select' ? objectBox(shown, selected, zoom) : null;
  const point = anchor && shown.subpaths[anchor.si]?.path.points[anchor.pi];
  const label = VECTOR_CORRECTION_MODES.find((item) => item.id === mode)?.label;

  return createPortal(
    <div
      className="vector-correction-overlay"
      tabIndex={mode === 'object-select' || mode === 'control-move' ? 0 : undefined}
      role="group"
      onKeyDown={adjustAnchor}
      aria-label={label}
      aria-description={mode === 'object-select'
        ? 'PageUp・PageDown で線を選択、矢印で移動、+ と - で拡縮、[ と ] で回転'
        : mode === 'control-move' ? 'PageUp・PageDown で制御点を選択、Tab でハンドルに移動、矢印で調整' : undefined}
      data-vc-mode={mode}
      data-pan={panTool || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
      onWheel={onWheel}
    >
      <svg className="vc-svg" aria-hidden={mode !== 'control-move'} focusable="false">
        {shown.subpaths.map((sp, si) => (
          (mode === 'width-thicken' || mode === 'width-narrow') && sp.stroke && sp !== data.subpaths[si]
            ? <path key={`w${si}`} className="vc-width" d={widthOutlineD(sp, viewport)} />
            : null
        ))}
        {shown.subpaths.map((sp, si) => <path key={si} className="vc-line" data-selected={mode === 'object-select' && selection.has(si) || undefined} d={subpathD(sp, viewport)} />)}
        {view.guide.length > 1 && (
          <polyline
            className="vc-guide"
            points={view.guide.map((p) => {
              const s = docToScreen(p.x, p.y, viewport);
              return `${s.x},${s.y}`;
            }).join(' ')}
          />
        )}
        {box && <ObjectFrame box={box} viewport={viewport} />}
        {mode === 'control-move' && point && <BezierHandles point={point} viewport={viewport} />}
        {mode !== 'object-select' && shown.subpaths.map((sp, si) => sp.path.points.map((p, pi) => {
          const s = docToScreen(p.x, p.y, viewport);
          const id = `${si}-${pi}`;
          const active = view.node ?? (mode === 'control-move' ? anchor : null);
          if (active?.si === si && active.pi === pi) {
            return <circle key={id} className="vc-node" data-node={id} data-active="true" cx={s.x} cy={s.y} r={5.5} />;
          }
          return isCornerPoint(p)
            ? <rect key={id} className="vc-node" data-node={id} x={s.x - 3.5} y={s.y - 3.5} width={7} height={7} />
            : <circle key={id} className="vc-node" data-node={id} cx={s.x} cy={s.y} r={4} />;
        }))}
        {view.cursor && RADIUS_MODES.has(mode) && (
          <circle className="vc-radius" cx={view.cursor.x} cy={view.cursor.y} r={radius * zoom} />
        )}
      </svg>
      <div className="vc-pill">
        <span role="status">線修正: {label}（Escで終了）</span>
        <span aria-live="polite">
          {mode === 'object-select' && selected.length > 0 && `線 ${selected[selected.length - 1] + 1}/${data.subpaths.length}`}
          {mode === 'object-select' && ` · ${selected.length} 本 ${view.preview
            ? gesture.current?.object?.handle === 'rotate' ? '回転中' : gesture.current?.object?.handle ? '拡縮中' : '移動中'
            : 'Shift で複数選択'}`}
          {mode === 'control-move' && ' · Alt で独立・引き出し / Shift で15°刻み'}
        </span>
        <button type="button" className="vc-exit" onClick={onExit}>終了</button>
      </div>
    </div>,
    stage,
  );
}
