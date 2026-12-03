/**
 * Manga Panel Auto-Layout & Linked Gutter Adjustment Engine.
 * - Template generation (4koma, 5panel, 6panel, grid)
 * - Auto-equalization within inner frame bounds
 * - Linked adjacent gutter adjustment (moving a shared border shrinks/grows neighbors while keeping gutter invariant)
 * - One-click bleed extension (断ち切り)
 * - Crisp panel border rasterization onto RGBA pixel buffers
 */
import type { RGBA } from '../../types';
import type { PanelPolygon, Vec2 } from './panel-folder';

export type PanelTemplateId = '4koma' | '5panel' | '6panel' | 'grid';

export interface PanelLayoutOptions {
  readonly width: number;
  readonly height: number;
  readonly template: PanelTemplateId;
  /** Margin from canvas edge to inner frame (fraction 0..0.3, default 0.08). */
  readonly marginRatio?: number;
  readonly gutterX?: number;
  readonly gutterY?: number;
  readonly borderWidth?: number;
  /** Used when template === 'grid'. */
  readonly rows?: number;
  readonly cols?: number;
}

export interface RectPanel {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly borderWidth: number;
}

export function rectPanelToPolygon(p: RectPanel, outlineRev = 1): PanelPolygon {
  return {
    id: p.id,
    outer: [
      { x: p.x, y: p.y },
      { x: p.x + p.w, y: p.y },
      { x: p.x + p.w, y: p.y + p.h },
      { x: p.x, y: p.y + p.h },
    ],
    holes: [],
    borderWidth: p.borderWidth,
    outlineRev,
  };
}

/**
 * Generate an auto-aligned manga panel layout fitted cleanly inside the page inner frame.
 */
export function generatePanelLayout(opts: PanelLayoutOptions): RectPanel[] {
  const marginRatio = Math.max(0.02, Math.min(0.3, opts.marginRatio ?? 0.08));
  const gx = Math.max(2, opts.gutterX ?? Math.round(opts.width * 0.02));
  const gy = Math.max(2, opts.gutterY ?? Math.round(opts.height * 0.02));
  const bw = Math.max(1, opts.borderWidth ?? Math.max(2, Math.round(Math.min(opts.width, opts.height) * 0.004)));

  const frameX = Math.round(opts.width * marginRatio);
  const frameY = Math.round(opts.height * marginRatio);
  const frameW = Math.max(20, opts.width - frameX * 2);
  const frameH = Math.max(20, opts.height - frameY * 2);

  if (opts.template === '4koma') {
    const colW = Math.round(frameW * 0.62);
    const colX = frameX + Math.round((frameW - colW) / 2);
    const panelH = (frameH - gy * 3) / 4;
    return Array.from({ length: 4 }, (_, i) => ({
      id: `panel-${i + 1}`,
      x: colX,
      y: frameY + i * (panelH + gy),
      w: colW,
      h: panelH,
      borderWidth: bw,
    }));
  }

  if (opts.template === '5panel') {
    // Classic 3-row manga page: Row 1 (full width), Row 2 (2 cols: 60%/40%), Row 3 (2 cols: 45%/55%)
    const rowH = (frameH - gy * 2) / 3;
    const r2LeftW = (frameW - gx) * 0.6;
    const r2RightW = frameW - gx - r2LeftW;
    const r3LeftW = (frameW - gx) * 0.45;
    const r3RightW = frameW - gx - r3LeftW;
    return [
      { id: 'panel-1', x: frameX, y: frameY, w: frameW, h: rowH, borderWidth: bw },
      { id: 'panel-2', x: frameX, y: frameY + rowH + gy, w: r2LeftW, h: rowH, borderWidth: bw },
      { id: 'panel-3', x: frameX + r2LeftW + gx, y: frameY + rowH + gy, w: r2RightW, h: rowH, borderWidth: bw },
      { id: 'panel-4', x: frameX, y: frameY + 2 * (rowH + gy), w: r3LeftW, h: rowH, borderWidth: bw },
      { id: 'panel-5', x: frameX + r3LeftW + gx, y: frameY + 2 * (rowH + gy), w: r3RightW, h: rowH, borderWidth: bw },
    ];
  }

  const rows = opts.template === '6panel' ? 3 : Math.max(1, Math.min(8, Math.round(opts.rows ?? 3)));
  const cols = opts.template === '6panel' ? 2 : Math.max(1, Math.min(6, Math.round(opts.cols ?? 2)));
  const cellW = (frameW - gx * (cols - 1)) / cols;
  const cellH = (frameH - gy * (rows - 1)) / rows;

  const panels: RectPanel[] = [];
  let idx = 1;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      panels.push({
        id: `panel-${idx++}`,
        x: frameX + c * (cellW + gx),
        y: frameY + r * (cellH + gy),
        w: cellW,
        h: cellH,
        borderWidth: bw,
      });
    }
  }
  return panels;
}

/**
 * Linked Gutter Adjustment (隣接コマ連動調整):
 * Moves a shared horizontal or vertical gutter by `deltaPx`, automatically growing
 * one side and shrinking the opposite side while keeping the gutter width strictly constant
 * and preventing any panel from collapsing below `minSizePx`.
 */
export function adjustSharedGutter(
  panels: readonly RectPanel[],
  axis: 'horizontal' | 'vertical',
  gutterCoord: number,
  deltaPx: number,
  gutterWidth: number,
  minSizePx = 16,
  tolerancePx = 4,
): RectPanel[] {
  if (Math.abs(deltaPx) < 1e-6 || panels.length === 0) return [...panels];

  const halfG = gutterWidth * 0.5;
  const beforeEdge = gutterCoord - halfG;
  const afterEdge = gutterCoord + halfG;

  // Identify all panels touching the before-side and after-side of this gutter
  const beforeIds = new Set<string>();
  const afterIds = new Set<string>();

  for (const p of panels) {
    if (axis === 'horizontal') {
      if (Math.abs((p.y + p.h) - beforeEdge) <= tolerancePx) beforeIds.add(p.id);
      if (Math.abs(p.y - afterEdge) <= tolerancePx) afterIds.add(p.id);
    } else {
      if (Math.abs((p.x + p.w) - beforeEdge) <= tolerancePx) beforeIds.add(p.id);
      if (Math.abs(p.x - afterEdge) <= tolerancePx) afterIds.add(p.id);
    }
  }

  if (beforeIds.size === 0 || afterIds.size === 0) return [...panels];

  // Clamp delta so every affected panel stays >= minSizePx
  let clampedDelta = deltaPx;
  for (const p of panels) {
    const dim = axis === 'horizontal' ? p.h : p.w;
    if (beforeIds.has(p.id)) {
      const minDelta = minSizePx - dim;
      if (clampedDelta < minDelta) clampedDelta = minDelta;
    }
    if (afterIds.has(p.id)) {
      const maxDelta = dim - minSizePx;
      if (clampedDelta > maxDelta) clampedDelta = maxDelta;
    }
  }

  return panels.map((p) => {
    if (axis === 'horizontal') {
      if (beforeIds.has(p.id)) return { ...p, h: p.h + clampedDelta };
      if (afterIds.has(p.id)) return { ...p, y: p.y + clampedDelta, h: p.h - clampedDelta };
    } else {
      if (beforeIds.has(p.id)) return { ...p, w: p.w + clampedDelta };
      if (afterIds.has(p.id)) return { ...p, x: p.x + clampedDelta, w: p.w - clampedDelta };
    }
    return p;
  });
}

/**
 * Auto-equalize row heights (and column widths within each row) inside the outer bounding box
 * while preserving the exact gutter widths.
 */
export function autoEqualizePanels(
  panels: readonly RectPanel[],
  gutterX: number,
  gutterY: number,
): RectPanel[] {
  if (panels.length <= 1) return [...panels];

  const minX = Math.min(...panels.map((p) => p.x));
  const maxX = Math.max(...panels.map((p) => p.x + p.w));
  const minY = Math.min(...panels.map((p) => p.y));
  const maxY = Math.max(...panels.map((p) => p.y + p.h));
  const totalW = maxX - minX;
  const totalH = maxY - minY;

  // Group panels into visual rows by sorting by y center
  const sorted = [...panels].sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: RectPanel[][] = [];
  for (const p of sorted) {
    const lastRow = rows[rows.length - 1];
    if (lastRow && Math.abs(lastRow[0].y - p.y) < Math.max(8, lastRow[0].h * 0.35)) {
      lastRow.push(p);
    } else {
      rows.push([p]);
    }
  }

  const rowH = (totalH - gutterY * (rows.length - 1)) / rows.length;
  const out: RectPanel[] = [];

  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r].sort((a, b) => a.x - b.x);
    const colW = (totalW - gutterX * (row.length - 1)) / row.length;
    const y = minY + r * (rowH + gutterY);
    for (let c = 0; c < row.length; c += 1) {
      out.push({
        ...row[c],
        x: minX + c * (colW + gutterX),
        y,
        w: colW,
        h: rowH,
      });
    }
  }

  return out;
}

/**
 * Extend a panel's edge(s) to the full canvas bleed edge (断ち切り).
 */
export function extendPanelToBleed(
  panel: RectPanel,
  canvasWidth: number,
  canvasHeight: number,
  edges: { left?: boolean; right?: boolean; top?: boolean; bottom?: boolean },
): RectPanel {
  let { x, y, w, h } = panel;
  if (edges.left) {
    w += x;
    x = 0;
  }
  if (edges.right) {
    w = canvasWidth - x;
  }
  if (edges.top) {
    h += y;
    y = 0;
  }
  if (edges.bottom) {
    h = canvasHeight - y;
  }
  return { ...panel, x, y, w, h };
}

/**
 * Rasterize panel border strokes directly onto an RGBA pixel buffer.
 */
export function rasterizePanelBorders(
  panels: readonly RectPanel[],
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  color: RGBA = { r: 0, g: 0, b: 0, a: 255 },
): void {
  const drawSeg = (a: Vec2, b: Vec2, bw: number) => {
    const half = bw * 0.5;
    const minX = Math.max(0, Math.floor(Math.min(a.x, b.x) - half));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(a.x, b.x) + half));
    const minY = Math.max(0, Math.floor(Math.min(a.y, b.y) - half));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(a.y, b.y) + half));
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;

    for (let py = minY; py <= maxY; py += 1) {
      for (let px = minX; px <= maxX; px += 1) {
        const cx = px + 0.5;
        const cy = py + 0.5;
        const t = lenSq > 1e-9 ? Math.max(0, Math.min(1, ((cx - a.x) * dx + (cy - a.y) * dy) / lenSq)) : 0;
        const dist = Math.hypot(cx - (a.x + dx * t), cy - (a.y + dy * t));
        if (dist <= half) {
          const i = (py * width + px) * 4;
          pixels[i] = color.r;
          pixels[i + 1] = color.g;
          pixels[i + 2] = color.b;
          pixels[i + 3] = color.a;
        }
      }
    }
  };

  for (const p of panels) {
    const poly = rectPanelToPolygon(p);
    const ring = poly.outer;
    for (let i = 0; i < ring.length; i += 1) {
      drawSeg(ring[i], ring[(i + 1) % ring.length], p.borderWidth);
    }
  }
}
