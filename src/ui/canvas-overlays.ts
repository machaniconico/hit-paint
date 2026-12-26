/**
 * Phase A: Lazy-loaded canvas overlays & Zero-Readback GPU presenter bridge.
 * Kept in a separate chunk so initial JS gzip stays <= 125 KB.
 */
import type { PaintDocument, Selection, ToolId, Viewport } from '../types';
import {
  createZeroReadbackPresenter,
  type ZeroReadbackViewportPresenter,
} from '../platform/browser/viewport-presenter';

export type { ZeroReadbackViewportPresenter };

const contourCache = new WeakMap<Selection, Float32Array>();

/**
 * Extract merged horizontal & vertical boundary edge segments of a selection mask.
 * Returns packed [x0, y0, x1, y1, ...] segments in document coordinates.
 */
export function extractSelectionContour(sel: Selection): Float32Array {
  const cached = contourCache.get(sel);
  if (cached) return cached;

  const { mask, width, height } = sel;
  // 不正な寸法(非整数・Infinity・負・mask 不足)はループが止まらないので空で返す。
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || mask.length < width * height) {
    return new Float32Array(0);
  }
  const segs: number[] = [];

  // Horizontal edges (top and bottom of selected pixels)
  for (let y = 0; y <= height; y += 1) {
    let runStart = -1;
    for (let x = 0; x <= width; x += 1) {
      const above = y > 0 && x < width && mask[(y - 1) * width + x] > 0;
      const below = y < height && x < width && mask[y * width + x] > 0;
      const edge = above !== below;
      if (edge && runStart < 0) {
        runStart = x;
      } else if (!edge && runStart >= 0) {
        segs.push(runStart, y, x, y);
        runStart = -1;
      }
    }
  }

  // Vertical edges (left and right of selected pixels)
  for (let x = 0; x <= width; x += 1) {
    let runStart = -1;
    for (let y = 0; y <= height; y += 1) {
      const left = x > 0 && y < height && mask[y * width + (x - 1)] > 0;
      const right = x < width && y < height && mask[y * width + x] > 0;
      const edge = left !== right;
      if (edge && runStart < 0) {
        runStart = y;
      } else if (!edge && runStart >= 0) {
        segs.push(x, runStart, x, y);
        runStart = -1;
      }
    }
  }

  const packed = new Float32Array(segs);
  contourCache.set(sel, packed);
  return packed;
}

/** 全ループを 1 本の配列に詰めた形。i 本目は coords の ends[i-1](0 本目は 0)から ends[i] まで。 */
interface PackedLoops {
  readonly coords: Float32Array;
  readonly ends: Int32Array;
  /** extractSelectionLoops が呼ばれたときだけ作る subarray の一覧。 */
  views?: Float32Array[];
}

const loopCache = new WeakMap<Selection, PackedLoops>();

/**
 * 境界の単位辺がこれを超えるマスクは外接矩形で代用して OOM を防ぐ(頂点は最大でも辺の 1.25 倍)。
 * 1024x1024 の市松(約 210 万辺)は正確に辿れる。
 */
const MAX_BOUNDARY_EDGES = 4_000_000;

// 有向境界辺の向き。画面座標(y 下向き)で時計回りの順: 東・南・西・北。
const STEP_X = [1, 0, -1, 0];
const STEP_Y = [0, 1, 0, -1];

/** 辺を辿ってループにする。out が null なら頂点とループを数えるだけ。 */
function traceLoops(edges: Uint8Array, stride: number, out: PackedLoops | null) {
  let length = 0;
  let count = 0;
  const push = (x: number, y: number) => {
    if (out) {
      out.coords[length] = x;
      out.coords[length + 1] = y;
    }
    length += 2;
  };
  for (let start = 0; start < edges.length; start += 1) {
    for (let startDir = 0; startDir < 4; startDir += 1) {
      if ((edges[start] & (0x11 << startDir)) !== 1 << startDir) continue;

      let x = start % stride;
      let y = Math.floor(start / stride);
      let v = start;
      let dir = startDir;
      // 走査順で最初に当たる頂点は必ず角なので、始点でのマージは不要。
      push(x, y);
      for (;;) {
        edges[v] |= 0x10 << dir;
        x += STEP_X[dir];
        y += STEP_Y[dir];
        v = y * stride + x;
        // 右折 → 直進 → 左折の順で選ぶ。サドル点(出辺 2 本)では常に右折するので、
        // 後続辺が一意に定まり、対角に接する画素は別ループになる。
        let next = (dir + 1) & 3;
        if (!(edges[v] & (1 << next))) next = dir;
        if (!(edges[v] & (1 << next))) next = (dir + 3) & 3;
        // 消費済みの後続辺は始点の辺だけ(= ループが閉じた)。
        if (edges[v] & (0x10 << next)) break;
        if (next !== dir) push(x, y);
        dir = next;
      }
      push(x, y);
      if (out) out.ends[count] = length;
      count += 1;
    }
  }
  return { length, count };
}

function packSelectionLoops(sel: Selection): PackedLoops {
  const cached = loopCache.get(sel);
  if (cached) return cached;

  const { mask, width, height } = sel;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || mask.length < width * height) {
    return { coords: new Float32Array(0), ends: new Int32Array(0) };
  }
  const stride = width + 1;
  // 頂点ごとに 1 バイト: 下位 4bit = 出辺あり、上位 4bit = 消費済み(向きごと)。
  const edges = new Uint8Array(stride * (height + 1));
  const selected = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < width && y < height && mask[y * width + x] > 0;

  let total = 0;
  let minX = width;
  let minY = height;
  let maxX = 0;
  let maxY = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!selected(x, y)) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + 1);
      maxY = Math.max(maxY, y + 1);
      if (!selected(x, y - 1)) { edges[y * stride + x] |= 1; total += 1; }
      if (!selected(x + 1, y)) { edges[y * stride + x + 1] |= 2; total += 1; }
      if (!selected(x, y + 1)) { edges[(y + 1) * stride + x + 1] |= 4; total += 1; }
      if (!selected(x - 1, y)) { edges[(y + 1) * stride + x] |= 8; total += 1; }
    }
  }

  let packed: PackedLoops;
  if (total > MAX_BOUNDARY_EDGES) {
    packed = {
      coords: new Float32Array([minX, minY, maxX, minY, maxX, maxY, minX, maxY, minX, minY]),
      ends: new Int32Array([10]),
    };
  } else {
    // 1 回目で大きさを数え、ちょうどの配列を確保して 2 回目で書き込む。
    const { length, count } = traceLoops(edges, stride, null);
    for (let v = 0; v < edges.length; v += 1) edges[v] &= 0x0f;
    packed = { coords: new Float32Array(length), ends: new Int32Array(count) };
    traceLoops(edges, stride, packed);
  }

  loopCache.set(sel, packed);
  return packed;
}

/**
 * 選択マスクの境界を閉ループに連結する。各ループは [x0, y0, x1, y1, ..., x0, y0]
 * (ドキュメント座標、同一直線上の辺はマージ済み)。選択画素は進行方向の右側にある。
 * 不正な寸法は空配列、境界が多すぎるマスクは外接矩形 1 本になる。
 */
export function extractSelectionLoops(sel: Selection): Float32Array[] {
  const packed = packSelectionLoops(sel);
  packed.views ??= Array.from(packed.ends, (end, i) =>
    packed.coords.subarray(i === 0 ? 0 : packed.ends[i - 1], end),
  );
  return packed.views;
}

/**
 * Draw real contour marching-ants outline for any selection shape (rect, ellipse, lasso, wand).
 */
export function drawMarchingAnts(
  ctx: CanvasRenderingContext2D,
  sel: Selection,
  zoom: number,
  phasePx = 0,
): void {
  const { coords, ends } = packSelectionLoops(sel);
  if (ends.length === 0) return;

  const invZ = 1 / Math.max(zoom, 0.05);
  const dash = 4 * invZ;
  const offset = (phasePx % 8) * invZ;

  ctx.save();
  ctx.lineWidth = invZ;
  ctx.beginPath();
  // moveTo は破線位相をリセットするので、閉ループ 1 本につき 1 回だけ呼ぶ。
  let i = 0;
  for (let loop = 0; loop < ends.length; loop += 1) {
    ctx.moveTo(coords[i], coords[i + 1]);
    for (i += 2; i < ends[loop]; i += 2) ctx.lineTo(coords[i], coords[i + 1]);
  }
  ctx.setLineDash([dash, dash]);
  ctx.lineDashOffset = -offset;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();

  ctx.lineDashOffset = dash - offset;
  ctx.strokeStyle = '#000000';
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();
}

/**
 * Draw dual-contrast CSP-style brush cursor outline scaled to brush size & viewport zoom.
 */
export function drawBrushCursor(
  ctx: CanvasRenderingContext2D,
  pt: { x: number; y: number },
  size: number,
  zoom: number,
  tool: ToolId,
  tipAngleRad = 0,
): void {
  if (tool !== 'brush' && tool !== 'eraser' && tool !== 'liquify') return;
  const radius = Math.max(0.5, size / 2);
  const invZ = 1 / Math.max(zoom, 0.05);

  ctx.save();
  ctx.translate(pt.x, pt.y);

  // Outer black halo for contrast on white canvas
  ctx.lineWidth = 2 * invZ;
  ctx.strokeStyle = 'rgba(0,0,0,0.75)';
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.stroke();

  // Inner crisp white ring
  ctx.lineWidth = invZ;
  ctx.strokeStyle = tool === 'eraser' ? '#f8fafc' : '#ffffff';
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.stroke();

  // Center crosshair dot when brush is large enough
  if (radius * zoom >= 6) {
    const cross = 2.5 * invZ;
    ctx.beginPath();
    ctx.moveTo(-cross, 0);
    ctx.lineTo(cross, 0);
    ctx.moveTo(0, -cross);
    ctx.lineTo(0, cross);
    ctx.strokeStyle = 'rgba(0,0,0,0.65)';
    ctx.lineWidth = 1.5 * invZ;
    ctx.stroke();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 0.75 * invZ;
    ctx.stroke();
  }

  // Optional tip angle tick when rotated
  if (Math.abs(tipAngleRad) > 0.001 && radius * zoom >= 8) {
    const tickLen = Math.min(radius, 6 * invZ);
    const cos = Math.cos(tipAngleRad);
    const sin = Math.sin(tipAngleRad);
    ctx.beginPath();
    ctx.moveTo(cos * (radius - tickLen), sin * (radius - tickLen));
    ctx.lineTo(cos * radius, sin * radius);
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.5 * invZ;
    ctx.stroke();
  }

  ctx.restore();
}

type GuidePoint = { x: number; y: number };
type GuideView = { panX: number; panY: number; zoom: number; rotation: number };

export interface StageDragGuide {
  /** from / to はドキュメント座標。 */
  update(from: GuidePoint, to: GuidePoint, view: GuideView): void;
  remove(): void;
}

/** ドキュメント座標からステージ座標へ(screenToDoc の逆変換)。 */
function normalizeRotation(rotation: number): number {
  return Number.isFinite(rotation) ? rotation % (Math.PI * 2) : 0;
}

function docToStage(p: GuidePoint, view: GuideView): GuidePoint {
  const x = p.x * view.zoom;
  const y = p.y * view.zoom;
  const rotation = normalizeRotation(view.rotation);
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  return { x: x * cos - y * sin + view.panX, y: x * sin + y * cos + view.panY };
}

/**
 * グラデーションと楕円選択のドラッグ中ガイド。React を通さず属性を直接書き換えるので、
 * pointermove で App は再レンダーしない。明暗 2 重線にして、どんな絵の上でも見えるようにする。
 */
export function createStageDragGuide(stage: HTMLElement, kind: 'gradient' | 'ellipse'): StageDragGuide {
  const make = (name: string, className?: string) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    if (className) node.setAttribute('class', className);
    return node;
  };
  const svg = make('svg', 'stage-drag-overlay');
  svg.setAttribute('aria-hidden', 'true');
  const group = make('g');
  const shape = kind === 'gradient' ? 'line' : 'ellipse';
  const strokes = [make(shape, 'guide-dark'), make(shape, 'guide-light')];
  const handles = kind === 'gradient' ? [make('circle', 'guide-handle'), make('circle', 'guide-handle')] : [];
  for (const handle of handles) handle.setAttribute('r', '4');
  group.append(...strokes, ...handles);
  svg.append(group);
  stage.append(svg);

  const set = (node: Element, attrs: Record<string, number>) => {
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  };
  return {
    update(from, to, view) {
      if (kind === 'gradient') {
        const a = docToStage(from, view);
        const b = docToStage(to, view);
        for (const line of strokes) set(line, { x1: a.x, y1: a.y, x2: b.x, y2: b.y });
        set(handles[0], { cx: a.x, cy: a.y });
        set(handles[1], { cx: b.x, cy: b.y });
        return;
      }
      // 楕円はドキュメント空間で軸平行なので、回転はグループの transform で写す。
      const rot = normalizeRotation(view.rotation);
      const rotationDeg = (rot * 180) / Math.PI;
      group.setAttribute('transform', `translate(${view.panX} ${view.panY}) rotate(${(rotationDeg)})`);
      const ellipse = {
        cx: ((from.x + to.x) / 2) * view.zoom,
        cy: ((from.y + to.y) / 2) * view.zoom,
        rx: (Math.abs(to.x - from.x) * view.zoom) / 2,
        ry: (Math.abs(to.y - from.y) * view.zoom) / 2,
      };
      for (const node of strokes) set(node, ellipse);
    },
    remove() {
      svg.remove();
    },
  };
}

let browserPresenter: ReturnType<typeof createZeroReadbackPresenter> = null;
let presenterInUse = false;

/**
 * Lazily instantiate a Zero-Readback WebGL2 presenter on a dedicated canvas.
 */
export function createBrowserZeroReadbackPresenter(): ZeroReadbackViewportPresenter | null {
  if (typeof document === 'undefined') return null;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return null;
  if (presenterInUse) return null;
  try {
    if (browserPresenter) browserPresenter.resume();
    else browserPresenter = createZeroReadbackPresenter(document.createElement('canvas'));
    presenterInUse = browserPresenter !== null;
    return browserPresenter;
  } catch {
    return null;
  }
}

export function watchPresenterContext(canvas: HTMLCanvasElement, onChange: () => void): () => void {
  canvas.addEventListener('webglcontextlost', onChange);
  canvas.addEventListener('webglcontextrestored', onChange);
  return () => {
    canvas.removeEventListener('webglcontextlost', onChange);
    canvas.removeEventListener('webglcontextrestored', onChange);
  };
}

export function syncPresenterMount(
  gpu: HTMLCanvasElement,
  overlay: HTMLCanvasElement,
  doc: Pick<PaintDocument, 'width' | 'height'>,
  viewport: Viewport,
  ready: boolean,
): void {
  const area = overlay.parentElement;
  if (!area) return;
  if (!ready) {
    area.style.removeProperty('--paint-stage-bg');
    gpu.style.display = 'none';
    return;
  }

  if (gpu.nextElementSibling !== overlay) {
    gpu.className = 'paint-gpu-canvas';
    gpu.style.setProperty('--paint-paper-bg', '#ffffff');
    area.insertBefore(gpu, overlay);
  }
  const { panX, panY, rotation, zoom } = viewport;
  const { style } = gpu;
  if (!area.style.getPropertyValue('--paint-stage-bg')) area.style.setProperty('--paint-stage-bg', '#2b2b2b');
  style.display = '';
  style.width = `${doc.width}px`;
  style.height = `${doc.height}px`;
  style.imageRendering = zoom >= 1 ? 'pixelated' : 'auto';
  // Flip the WebGL output in document coordinates before applying the viewport.
  style.transform = `translate(${panX}px, ${panY}px) rotate(${rotation}rad) scale(${zoom}, ${zoom}) translate(0px, ${doc.height}px) scale(1, -1)`;
}

export function unmountPresenter(presenter: ZeroReadbackViewportPresenter): void {
  const { canvas } = presenter;
  canvas.parentElement?.style.removeProperty('--paint-stage-bg');
  canvas.remove();
  if (presenter === browserPresenter) {
    browserPresenter.suspend();
    // Release the large drawing buffer and retain the context for the next page session.
    canvas.width = canvas.height = 1;
    presenterInUse = false;
  } else {
    presenter.dispose();
  }
}

export function tintEraserPreview(
  mask: CanvasRenderingContext2D, overlay: HTMLCanvasElement, width?: number, height?: number,
): void {
  // The 2D fallback erases toward the stage color. Blend that color over the GPU canvas.
  mask.save();
  mask.globalCompositeOperation = 'source-in';
  mask.fillStyle = getComputedStyle(overlay).getPropertyValue('--studio-bg').trim();
  mask.fillRect(0, 0, width ?? mask.canvas.width, height ?? mask.canvas.height);
  mask.restore();
}

const rubylith = new WeakMap<Uint8ClampedArray, { canvas: HTMLCanvasElement; image: ImageData; revision: number }>();

export function drawQuickMask(ctx: CanvasRenderingContext2D, mask: Uint8ClampedArray,
  width: number, height: number, revision: number) {
  let overlay = rubylith.get(mask);
  if (!overlay) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    overlay = { canvas, image: new ImageData(width, height), revision: -1 };
    rubylith.set(mask, overlay);
  }
  if (revision !== overlay.revision) {
    const { data } = overlay.image;
    for (let i = 0; i < mask.length; i++) {
      data[4*i] = 255;
      data[4*i+3] = (255-mask[i]) * .45;
    }
    overlay.canvas.getContext('2d')!.putImageData(overlay.image, 0, 0);
    overlay.revision = revision;
  }
  ctx.drawImage(overlay.canvas, 0, 0);
}
