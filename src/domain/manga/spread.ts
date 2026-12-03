/**
 * Phase 3 (M1, M2): Manga Spread & Print Coordinate System.
 * Exact mm <-> px <-> pt transforms (< 1e-7 mm roundtrip error),
 * reversible two-page spread merge/split, and MediaBox/BleedBox/TrimBox + crop marks.
 */

export type BindingDirection = 'rtl' | 'ltr';

export interface PrintPageSpec {
  readonly pageId: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly dpi: number;
  readonly bleedMm: number;
  readonly innerFrameMm: number;
}

export interface SpreadSpec {
  readonly id: string;
  readonly binding: BindingDirection;
  readonly gutterMm: number;
  readonly firstPage: PrintPageSpec; // reading order 1st (right in RTL, left in LTR)
  readonly secondPage: PrintPageSpec; // reading order 2nd (left in RTL, right in LTR)
}

export interface Affine2D {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly tx: number;
  readonly ty: number;
}

export interface PdfBoxPt {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

export interface CropMarkSegmentPt {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

export interface PrintLayoutPt {
  readonly mediaBox: PdfBoxPt;
  readonly bleedBox: PdfBoxPt;
  readonly trimBox: PdfBoxPt;
  readonly cropMarks: readonly CropMarkSegmentPt[];
}

export const MM_PER_INCH = 25.4;
export const PT_PER_INCH = 72;
export const PT_PER_MM = PT_PER_INCH / MM_PER_INCH;

export function pxToMm(px: number, dpi: number): number {
  return (px / dpi) * MM_PER_INCH;
}

export function mmToPx(mm: number, dpi: number): number {
  return (mm / MM_PER_INCH) * dpi;
}

export function mmToPt(mm: number): number {
  return mm * PT_PER_MM;
}

export function pxToPt(px: number, dpi: number): number {
  return (px / dpi) * PT_PER_INCH;
}

export function applyAffine(m: Affine2D, x: number, y: number): { x: number; y: number } {
  return {
    x: m.a * x + m.c * y + m.tx,
    y: m.b * x + m.d * y + m.ty,
  };
}

export function invertAffine(m: Affine2D): Affine2D {
  const det = m.a * m.d - m.b * m.c;
  if (Math.abs(det) < 1e-18) throw new Error('Singular affine transform');
  const inv = 1 / det;
  return {
    a: m.d * inv,
    b: -m.b * inv,
    c: -m.c * inv,
    d: m.a * inv,
    tx: (m.c * m.ty - m.d * m.tx) * inv,
    ty: (m.b * m.tx - m.a * m.ty) * inv,
  };
}

/**
 * Compute exact physical-mm transform from a page's local pixel coordinates into
 * spread-mm space (and its exact inverse).
 */
export function getSpreadPageTransforms(spread: SpreadSpec): {
  leftPage: PrintPageSpec;
  rightPage: PrintPageSpec;
  leftPxToSpreadMm: Affine2D;
  rightPxToSpreadMm: Affine2D;
  spreadWidthMm: number;
  spreadHeightMm: number;
} {
  // In RTL (Japanese manga), reading-order 1st page is on the RIGHT, 2nd on the LEFT.
  const leftPage = spread.binding === 'rtl' ? spread.secondPage : spread.firstPage;
  const rightPage = spread.binding === 'rtl' ? spread.firstPage : spread.secondPage;

  const leftW = pxToMm(leftPage.widthPx, leftPage.dpi);
  const leftH = pxToMm(leftPage.heightPx, leftPage.dpi);
  const rightW = pxToMm(rightPage.widthPx, rightPage.dpi);
  const rightH = pxToMm(rightPage.heightPx, rightPage.dpi);

  const spreadWidthMm = leftW + spread.gutterMm + rightW;
  const spreadHeightMm = Math.max(leftH, rightH);

  const leftScale = MM_PER_INCH / leftPage.dpi;
  const rightScale = MM_PER_INCH / rightPage.dpi;

  const leftPxToSpreadMm: Affine2D = {
    a: leftScale,
    b: 0,
    c: 0,
    d: leftScale,
    tx: 0,
    ty: (spreadHeightMm - leftH) / 2,
  };

  const rightPxToSpreadMm: Affine2D = {
    a: rightScale,
    b: 0,
    c: 0,
    d: rightScale,
    tx: leftW + spread.gutterMm,
    ty: (spreadHeightMm - rightH) / 2,
  };

  return {
    leftPage,
    rightPage,
    leftPxToSpreadMm,
    rightPxToSpreadMm,
    spreadWidthMm,
    spreadHeightMm,
  };
}

/**
 * Reversible spread canvas merge & split.
 * Keeps a single unified spread RGBA buffer and extracts independent left/right
 * clipped page buffers at each page's native DPI with zero phase drift.
 */
export interface MergedSpreadCanvas {
  readonly spec: SpreadSpec;
  readonly spreadDpi: number;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly pixels: Uint8ClampedArray;
}

export function mergePagesToSpread(
  spec: SpreadSpec,
  firstPixels: Uint8ClampedArray,
  secondPixels: Uint8ClampedArray,
): MergedSpreadCanvas {
  const { leftPage, rightPage, leftPxToSpreadMm, rightPxToSpreadMm, spreadWidthMm, spreadHeightMm } =
    getSpreadPageTransforms(spec);
  const spreadDpi = Math.max(leftPage.dpi, rightPage.dpi);
  const widthPx = Math.max(1, Math.round(mmToPx(spreadWidthMm, spreadDpi)));
  const heightPx = Math.max(1, Math.round(mmToPx(spreadHeightMm, spreadDpi)));
  const pixels = new Uint8ClampedArray(widthPx * heightPx * 4);

  const leftSrc = spec.binding === 'rtl' ? secondPixels : firstPixels;
  const rightSrc = spec.binding === 'rtl' ? firstPixels : secondPixels;

  const blitPage = (page: PrintPageSpec, src: Uint8ClampedArray, toSpreadMm: Affine2D) => {
    const inv = invertAffine(toSpreadMm);
    const x0 = Math.max(0, Math.floor(mmToPx(toSpreadMm.tx, spreadDpi)));
    const x1 = Math.min(widthPx, Math.ceil(mmToPx(toSpreadMm.tx + pxToMm(page.widthPx, page.dpi), spreadDpi)));
    const y0 = Math.max(0, Math.floor(mmToPx(toSpreadMm.ty, spreadDpi)));
    const y1 = Math.min(heightPx, Math.ceil(mmToPx(toSpreadMm.ty + pxToMm(page.heightPx, page.dpi), spreadDpi)));

    for (let y = y0; y < y1; y += 1) {
      const mmY = pxToMm(y + 0.5, spreadDpi);
      for (let x = x0; x < x1; x += 1) {
        const mmX = pxToMm(x + 0.5, spreadDpi);
        const p = applyAffine(inv, mmX, mmY);
        const sx = Math.floor(p.x);
        const sy = Math.floor(p.y);
        if (sx < 0 || sx >= page.widthPx || sy < 0 || sy >= page.heightPx) continue;
        const si = (sy * page.widthPx + sx) * 4;
        const di = (y * widthPx + x) * 4;
        pixels[di] = src[si];
        pixels[di + 1] = src[si + 1];
        pixels[di + 2] = src[si + 2];
        pixels[di + 3] = src[si + 3];
      }
    }
  };

  blitPage(leftPage, leftSrc, leftPxToSpreadMm);
  blitPage(rightPage, rightSrc, rightPxToSpreadMm);

  return { spec, spreadDpi, widthPx, heightPx, pixels };
}

export function splitSpreadToPages(merged: MergedSpreadCanvas): {
  firstPageId: string;
  secondPageId: string;
  firstPixels: Uint8ClampedArray;
  secondPixels: Uint8ClampedArray;
} {
  const { spec, spreadDpi, widthPx, heightPx, pixels } = merged;
  const { leftPage, rightPage, leftPxToSpreadMm, rightPxToSpreadMm } = getSpreadPageTransforms(spec);

  const extractPage = (page: PrintPageSpec, toSpreadMm: Affine2D): Uint8ClampedArray => {
    const out = new Uint8ClampedArray(page.widthPx * page.heightPx * 4);
    for (let y = 0; y < page.heightPx; y += 1) {
      for (let x = 0; x < page.widthPx; x += 1) {
        const mm = applyAffine(toSpreadMm, x + 0.5, y + 0.5);
        const sx = Math.floor(mmToPx(mm.x, spreadDpi));
        const sy = Math.floor(mmToPx(mm.y, spreadDpi));
        if (sx < 0 || sx >= widthPx || sy < 0 || sy >= heightPx) continue;
        const si = (sy * widthPx + sx) * 4;
        const di = (y * page.widthPx + x) * 4;
        out[di] = pixels[si];
        out[di + 1] = pixels[si + 1];
        out[di + 2] = pixels[si + 2];
        out[di + 3] = pixels[si + 3];
      }
    }
    return out;
  };

  const leftOut = extractPage(leftPage, leftPxToSpreadMm);
  const rightOut = extractPage(rightPage, rightPxToSpreadMm);

  return spec.binding === 'rtl'
    ? {
        firstPageId: spec.firstPage.pageId,
        secondPageId: spec.secondPage.pageId,
        firstPixels: rightOut,
        secondPixels: leftOut,
      }
    : {
        firstPageId: spec.firstPage.pageId,
        secondPageId: spec.secondPage.pageId,
        firstPixels: leftOut,
        secondPixels: rightOut,
      };
}

/**
 * Compute PDF MediaBox, BleedBox, TrimBox, and Japanese crop marks (トンボ)
 * strictly outside BleedBox (M2 gate: < 0.01 pt accuracy).
 */
export function computePrintLayoutPt(
  trimWidthPx: number,
  trimHeightPx: number,
  dpi: number,
  bleedMm = 3,
  includeCropMarks = true,
): PrintLayoutPt {
  const trimW = pxToPt(trimWidthPx, dpi);
  const trimH = pxToPt(trimHeightPx, dpi);
  const bleedPt = mmToPt(bleedMm);
  const markMarginPt = includeCropMarks ? mmToPt(12) : 0; // outer margin for crop marks
  const markGapPt = mmToPt(1); // strictly outside BleedBox

  const originX = markMarginPt + bleedPt;
  const originY = markMarginPt + bleedPt;

  const trimBox: PdfBoxPt = {
    x0: originX,
    y0: originY,
    x1: originX + trimW,
    y1: originY + trimH,
  };

  const bleedBox: PdfBoxPt = {
    x0: trimBox.x0 - bleedPt,
    y0: trimBox.y0 - bleedPt,
    x1: trimBox.x1 + bleedPt,
    y1: trimBox.y1 + bleedPt,
  };

  const mediaBox: PdfBoxPt = {
    x0: 0,
    y0: 0,
    x1: bleedBox.x1 + markMarginPt,
    y1: bleedBox.y1 + markMarginPt,
  };

  const cropMarks: CropMarkSegmentPt[] = [];
  if (includeCropMarks) {
    const len = markMarginPt - markGapPt;
    // 4 corners: outer marks strictly outside BleedBox (never entering BleedBox)
    const corners: Array<{ bx: number; by: number; dx: number; dy: number }> = [
      { bx: bleedBox.x0, by: bleedBox.y0, dx: -1, dy: -1 },
      { bx: bleedBox.x1, by: bleedBox.y0, dx: 1, dy: -1 },
      { bx: bleedBox.x0, by: bleedBox.y1, dx: -1, dy: 1 },
      { bx: bleedBox.x1, by: bleedBox.y1, dx: 1, dy: 1 },
    ];
    for (const c of corners) {
      // Horizontal mark outside bleed
      cropMarks.push({
        x1: c.bx + c.dx * markGapPt,
        y1: c.by,
        x2: c.bx + c.dx * (markGapPt + len),
        y2: c.by,
      });
      // Vertical mark outside bleed
      cropMarks.push({
        x1: c.bx,
        y1: c.by + c.dy * markGapPt,
        x2: c.bx,
        y2: c.by + c.dy * (markGapPt + len),
      });
    }
  }

  return { mediaBox, bleedBox, trimBox, cropMarks };
}
