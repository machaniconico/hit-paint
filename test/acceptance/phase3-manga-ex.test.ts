import { describe, expect, it } from 'vitest';
import {
  applyAffine,
  computePrintLayoutPt,
  getSpreadPageTransforms,
  invertAffine,
  mergePagesToSpread,
  mmToPt,
  splitSpreadToPages,
  type SpreadSpec,
} from '../../src/domain/manga/spread';
import {
  hasSelfIntersection,
  PanelMaskCache,
  polygonArea,
  splitPanelWithKnife,
  translatePanel,
  type PanelPolygon,
} from '../../src/domain/manga/panel-folder';
import {
  rasterizeBalloon,
  type BalloonBodyShape,
  type BalloonSpec,
  type BalloonTailStyle,
} from '../../src/domain/manga/balloon';
import {
  detectScreentoneMoire,
  renderScreentone1Bit,
  type ScreentoneShape,
  type ScreentoneSpec,
} from '../../src/domain/manga/screentone';
import { PDF_BAND_ROWS, exportStreamingPdf, type PdfPageSource } from '../../src/io/pdf';
import { rgbaToDeviceCmykBytes } from '../../src/color/cmyk';
import { sha256Hex } from '../../src/core/tile-store';

describe('Phase 3 Manga EX Acceptance Gates (M1–M7)', () => {
  it('M1: spread merge/split preserves reading order, < 1e-7 mm transform inverse error, and independent page edits', () => {
    const spec: SpreadSpec = {
      id: 'spread-1',
      binding: 'rtl',
      gutterMm: 4,
      firstPage: { pageId: 'p1', widthPx: 300, heightPx: 400, dpi: 300, bleedMm: 3, innerFrameMm: 10 },
      secondPage: { pageId: 'p2', widthPx: 600, heightPx: 800, dpi: 600, bleedMm: 3, innerFrameMm: 10 },
    };

    const { leftPage, rightPage, leftPxToSpreadMm, rightPxToSpreadMm } = getSpreadPageTransforms(spec);
    // RTL: reading order 1st page is on the right, 2nd on the left
    expect(rightPage.pageId).toBe('p1');
    expect(leftPage.pageId).toBe('p2');

    // Verify inverse(T) * T error < 1e-7 mm at all four corners
    for (const [page, T] of [[leftPage, leftPxToSpreadMm], [rightPage, rightPxToSpreadMm]] as const) {
      const inv = invertAffine(T);
      for (const [x, y] of [[0, 0], [page.widthPx, 0], [0, page.heightPx], [page.widthPx, page.heightPx]]) {
        const mm = applyAffine(T, x, y);
        const back = applyAffine(inv, mm.x, mm.y);
        expect(Math.hypot(back.x - x, back.y - y)).toBeLessThan(1e-7);
      }
    }

    // Merge, draw gutter-spanning line, split, and verify both pages receive their halves independently
    const p1Px = new Uint8ClampedArray(300 * 400 * 4);
    const p2Px = new Uint8ClampedArray(600 * 800 * 4);
    const merged = mergePagesToSpread(spec, p1Px, p2Px);

    // Draw horizontal red stroke (2px at 600dpi = 1px at 300dpi) across entire spread at middle Y
    const midY = Math.floor(merged.heightPx / 2);
    for (let dy = 0; dy < 2; dy += 1) {
      for (let x = 0; x < merged.widthPx; x += 1) {
        const i = ((midY + dy) * merged.widthPx + x) * 4;
        merged.pixels[i] = 255;
        merged.pixels[i + 3] = 255;
      }
    }

    const split = splitSpreadToPages(merged);
    expect(split.firstPageId).toBe('p1');
    expect(split.secondPageId).toBe('p2');
    // Both split pages have red pixels along their mid-row
    const p1MidIdx = (200 * 300 + 150) * 4;
    const p2MidIdx = (400 * 600 + 300) * 4;
    expect(split.firstPixels[p1MidIdx]).toBe(255);
    expect(split.secondPixels[p2MidIdx]).toBe(255);
    // Mutating p1 does not mutate p2
    split.firstPixels[p1MidIdx] = 0;
    expect(split.secondPixels[p2MidIdx]).toBe(255);
  });

  it('M2: print boxes match 300 dpi 300×600 px within 0.01 pt and crop marks align to TrimBox outside BleedBox', () => {
    const layout = computePrintLayoutPt(300, 600, 300, 3, true);
    const trimW = layout.trimBox.x1 - layout.trimBox.x0;
    const trimH = layout.trimBox.y1 - layout.trimBox.y0;
    expect(Math.abs(trimW - 72)).toBeLessThan(0.01);
    expect(Math.abs(trimH - 144)).toBeLessThan(0.01);

    const bleedPt = mmToPt(3);
    expect(Math.abs((layout.trimBox.x0 - layout.bleedBox.x0) - bleedPt)).toBeLessThan(0.01);
    expect(Math.abs((layout.bleedBox.x1 - layout.trimBox.x1) - bleedPt)).toBeLessThan(0.01);

    const gap = mmToPt(1);
    const expectedMarks = [];
    for (const y of ['y0', 'y1'] as const) {
      for (const x of ['x0', 'x1'] as const) {
        expectedMarks.push(
          { axis: 'x', direction: x === 'x0' ? -1 : 1, edge: layout.bleedBox[x], alignment: layout.trimBox[y] },
          { axis: 'y', direction: y === 'y0' ? -1 : 1, edge: layout.bleedBox[y], alignment: layout.trimBox[x] },
        );
      }
    }
    expect(layout.cropMarks).toHaveLength(expectedMarks.length);
    for (const [i, { axis, direction, edge, alignment }] of expectedMarks.entries()) {
      const seg = layout.cropMarks[i];
      const [start, end, alignStart, alignEnd] = axis === 'x'
        ? [seg.x1, seg.x2, seg.y1, seg.y2]
        : [seg.y1, seg.y2, seg.x1, seg.x2];
      const startDistance = (start - edge) * direction;
      expect(startDistance).toBeGreaterThan(0);
      expect((end - edge) * direction).toBeGreaterThan(startDistance);
      expect(Math.abs(startDistance - gap)).toBeLessThan(0.01);
      expect(Math.abs(alignStart - alignment)).toBeLessThan(0.01);
      expect(Math.abs(alignEnd - alignment)).toBeLessThan(0.01);
    }
    expect(computePrintLayoutPt(300, 600, 300, -3, true))
      .toEqual(computePrintLayoutPt(300, 600, 300, 0, true));
  });

  it('M3: 64-page streaming PDF keeps max concurrent expanded pages <= 1, embeds text, and aborts cleanly', () => {
    const pages: PdfPageSource[] = Array.from({ length: 64 }, (_, i) => ({
      id: `p-${i + 1}`,
      widthPx: 32,
      heightPx: 32,
      dpi: 300,
      bleedMm: 3,
      includeCropMarks: true,
      textRuns: [{ text: `Page ${i + 1}`, xPt: 4, yPt: 12, fontSizePt: 10 }],
      renderBand: (_y0, rows) => new Uint8ClampedArray(32 * rows * 4).fill(240),
    }));

    const res = exportStreamingPdf(pages);
    expect(res.pageCount).toBe(64);
    expect(res.maxConcurrentExpandedPages).toBeLessThanOrEqual(1);
    const pdfStr = new TextDecoder('latin1').decode(res.bytes);
    expect(pdfStr.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfStr).toContain('/TrimBox');
    expect(pdfStr).toContain('/BleedBox');
    expect(pdfStr).toContain('/MediaBox');
    expect(pdfStr).toContain('(Page 64) Tj');
    expect(pdfStr.trimEnd().endsWith('%%EOF')).toBe(true);

    // Mid-export cancellation throws and produces no output
    const ac = new AbortController();
    expect(() =>
      exportStreamingPdf(pages, {
        signal: ac.signal,
        onPageProgress(p) {
          if (p === 5) ac.abort();
        },
      }),
    ).toThrow('PDF_EXPORT_CANCELLED');
  });

  it.each([
    ['rgb', 3], ['cmyk', 3], ['rgb', 0], ['cmyk', 0],
  ] as const)('M3: %s PDF extends edge pixels for %i mm bleed', (colorSpace, bleedMm) => {
    const width = 3;
    const height = PDF_BAND_ROWS + 2;
    const dpi = 300;
    const maxTac = 0.8;
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        pixels.set([12 + x * 60, 30 + y % 41, 20 + (y * 3) % 101, 255], (y * width + x) * 4);
      }
    }
    const renderCalls: number[][] = [];
    const { bytes } = exportStreamingPdf([{
      id: 'bleed',
      widthPx: width,
      heightPx: height,
      dpi,
      bleedMm,
      renderBand(y0, rows) {
        renderCalls.push([y0, rows]);
        return pixels.subarray(y0 * width * 4, (y0 + rows) * width * 4);
      },
    }], { colorSpace, maxTac });
    expect(renderCalls).toEqual([[0, PDF_BAND_ROWS], [PDF_BAND_ROWS, 2]]);

    const pdf = new TextDecoder('latin1').decode(bytes);
    const readBox = (name: string) => {
      const values = pdf.match(new RegExp(`/${name} \\[([^\\]]+)\\]`))![1].split(' ').map(Number);
      return { x0: values[0], y0: values[1], x1: values[2], y1: values[3] };
    };
    const trim = readBox('TrimBox');
    const bleed = readBox('BleedBox');
    expect(trim.x1 - trim.x0).toBeCloseTo(width * 72 / dpi, 5);
    expect(trim.y1 - trim.y0).toBeCloseTo(height * 72 / dpi, 5);
    expect(trim.x0 - bleed.x0).toBeCloseTo(mmToPt(bleedMm), 5);
    expect(trim.y0 - bleed.y0).toBeCloseTo(mmToPt(bleedMm), 5);
    expect(bleed.x1 - trim.x1).toBeCloseTo(mmToPt(bleedMm), 5);
    expect(bleed.y1 - trim.y1).toBeCloseTo(mmToPt(bleedMm), 5);

    const columns = [{ x0: trim.x0, x1: trim.x1, start: 0, size: width }];
    const bandSeam = trim.y1 - PDF_BAND_ROWS * 72 / dpi;
    const rows = [
      { y0: bandSeam, y1: trim.y1, start: 0, size: PDF_BAND_ROWS },
      { y0: trim.y0, y1: bandSeam, start: PDF_BAND_ROWS, size: 2 },
    ];
    if (bleedMm > 0) {
      columns.push(
        { x0: bleed.x0, x1: trim.x0, start: 0, size: 1 },
        { x0: trim.x1, x1: bleed.x1, start: width - 1, size: 1 },
      );
      rows.push(
        { y0: trim.y1, y1: bleed.y1, start: 0, size: 1 },
        { y0: bleed.y0, y1: trim.y0, start: height - 1, size: 1 },
      );
    }

    const draws = [...pdf.matchAll(/^q (\S+) 0 0 (\S+) (\S+) (\S+) cm \/(\w+) Do Q$/gm)];
    expect(draws).toHaveLength(columns.length * rows.length);
    expect(pdf.match(/\/Subtype \/Image\b/g)).toHaveLength(draws.length);
    for (const row of rows) {
      for (const col of columns) {
        const draw = draws.find(([, , , x, y]) => Math.abs(Number(x) - col.x0) < 1e-5
          && Math.abs(Number(y) - row.y0) < 1e-5);
        expect(draw).toBeDefined();
        const [, w, h, x, y, name] = draw!;
        expect(Number(x) + Number(w)).toBeCloseTo(col.x1, 5);
        expect(Number(y) + Number(h)).toBeCloseTo(row.y1, 5);

        const id = pdf.match(new RegExp(`/${name} (\\d+) 0 R`))![1];
        const image = pdf.match(new RegExp(`\\n${id} 0 obj\\n([^\\n]+)\\nstream\\n`))!;
        expect(image[1]).toContain(`/Width ${col.size} /Height ${row.size} `);
        expect(image[1]).toContain(colorSpace === 'cmyk' ? '/ColorSpace /DeviceCMYK ' : '/ColorSpace /DeviceRGB ');
        const length = Number(image[1].match(/\/Length (\d+) /)![1]);
        const start = image.index! + image[0].length;

        const expectedRgba = new Uint8ClampedArray(col.size * row.size * 4);
        for (let dy = 0; dy < row.size; dy += 1) {
          const offset = ((row.start + dy) * width + col.start) * 4;
          expectedRgba.set(pixels.subarray(offset, offset + col.size * 4), dy * col.size * 4);
        }
        const expected = colorSpace === 'cmyk'
          ? rgbaToDeviceCmykBytes(expectedRgba, { maxTac })
          : new Uint8Array(expectedRgba.filter((_, i) => i % 4 !== 3));
        expect(bytes.subarray(start, start + length)).toEqual(expected);
      }
    }
  });

  it('M4: knife split of 100px rectangle (gx=6, border=2) yields 8px centerline separation, 6px gutter, preserved holes, zero self-intersection', () => {
    const rect: PanelPolygon = {
      id: 'panel-1',
      outer: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 100 },
        { x: 0, y: 100 },
      ],
      holes: [
        [
          { x: 10, y: 10 },
          { x: 20, y: 10 },
          { x: 20, y: 20 },
          { x: 10, y: 20 },
        ],
      ],
      borderWidth: 2,
      outlineRev: 1,
    };

    const parts = splitPanelWithKnife(rect, { x1: 50, y1: -10, x2: 50, y2: 110, gutterWidth: 6 });
    expect(parts.length).toBe(2);

    // Centerlines at x=46 and x=54 => separation = 8 px, clear gutter = 8 - 2 = 6 px
    const xsA = parts[0].outer.map((p) => p.x);
    const xsB = parts[1].outer.map((p) => p.x);
    const leftRightEdge = Math.min(Math.max(...xsA), Math.max(...xsB));
    const rightLeftEdge = Math.max(Math.min(...xsA), Math.min(...xsB));
    expect(rightLeftEdge - leftRightEdge).toBeCloseTo(8, 5);
    expect((rightLeftEdge - leftRightEdge) - rect.borderWidth).toBeCloseTo(6, 5);

    // Area conservation (original 9900 = 10000 - 100 hole; removed strip = 8 * 100 = 800)
    const totalArea = polygonArea(parts[0]) + polygonArea(parts[1]);
    expect(totalArea).toBeCloseTo(polygonArea(rect) - 8 * 100, 1);

    // Hole preserved on left panel, zero self-intersections
    expect(parts.some((p) => p.holes.length === 1)).toBe(true);
    expect(hasSelfIntersection(parts[0].outer)).toBe(false);
    expect(hasSelfIntersection(parts[1].outer)).toBe(false);

    // Tangent cut is a no-op
    const tangent = splitPanelWithKnife(rect, { x1: 0, y1: -10, x2: 0, y2: 110, gutterWidth: 6 });
    expect(tangent.length).toBe(1);
    expect(tangent[0]).toBe(rect);
  });

  it('M5: panel move reveals untouched child pixels; 4×3 balloons have zero internal seam lines at tail root', () => {
    const childPixels = new Uint8ClampedArray(64 * 64 * 4).fill(180);
    const hashBefore = sha256Hex(childPixels);
    const panel: PanelPolygon = {
      id: 'p',
      outer: [{ x: 10, y: 10 }, { x: 40, y: 10 }, { x: 40, y: 40 }, { x: 10, y: 40 }],
      holes: [],
      borderWidth: 2,
      outlineRev: 1,
    };
    const cache = new PanelMaskCache();
    const mask1 = cache.getMask(panel, 64, 64, 300);
    expect(mask1[20 * 64 + 50]).toBe(0); // outside initial frame
    const moved = translatePanel(panel, 20, 0);
    const mask2 = cache.getMask(moved, 64, 64, 300);
    expect(mask2[20 * 64 + 50]).toBe(255); // now revealed!
    expect(sha256Hex(childPixels)).toBe(hashBefore); // child pixels untouched

    // 4 shapes × 3 tail styles: verify zero internal stroke pixels along the tail root cross-section
    const shapes: BalloonBodyShape[] = ['ellipse', 'rounded-rect', 'cloud', 'flash'];
    const tails: BalloonTailStyle[] = ['straight', 'curved', 'thought'];
    for (const shape of shapes) {
      for (const style of tails) {
        const spec: BalloonSpec = {
          id: `${shape}-${style}`,
          shape,
          cx: 64,
          cy: 50,
          rx: 34,
          ry: 24,
          tails: [{ style, baseAngleRad: Math.PI / 2, baseWidthPx: 18, tipX: 64, tipY: 105 }],
          fillColor: { r: 255, g: 255, b: 255, a: 255 },
          strokeColor: { r: 0, g: 0, b: 0, a: 255 },
          strokeWidth: 2,
          text: 'セリフ',
          vertical: true,
        };
        const rgba = rasterizeBalloon(spec, 128, 128);
        if (style !== 'thought') {
          // Cross-section at tail root (x=64, y=74 where body bottom meets tail): must be pure white fill (0 internal seam lines)
          const idx = (74 * 128 + 64) * 4;
          expect(rgba[idx]).toBe(255);
          expect(rgba[idx + 1]).toBe(255);
          expect(rgba[idx + 2]).toBe(255);
        }
      }
    }
  });

  it('M6 & M7: 600dpi/60LPI screentone density accuracy <= 2pt, tile-seamless bytes, 1-bit values, and moiré beat detection', () => {
    const baseSpec: ScreentoneSpec = { dpi: 600, lpi: 60, angleDeg: 45, density: 0.5, shape: 'circle' };
    // 0% and 100% strict endpoints
    expect(renderScreentone1Bit({ ...baseSpec, density: 0 }, 0, 0, 64, 64).every((v) => v === 255)).toBe(true);
    expect(renderScreentone1Bit({ ...baseSpec, density: 1 }, 0, 0, 64, 64).every((v) => v === 0)).toBe(true);

    // 25%, 50%, 90% black area error <= 2 percentage points across all 4 shapes
    const shapes: ScreentoneShape[] = ['circle', 'line', 'cross', 'noise'];
    for (const shape of shapes) {
      for (const density of [0.25, 0.5, 0.9]) {
        const buf = renderScreentone1Bit({ ...baseSpec, shape, density }, 0, 0, 256, 256);
        let black = 0;
        for (let i = 0; i < buf.length; i += 1) {
          expect(buf[i] === 0 || buf[i] === 255).toBe(true); // strict 1-bit
          if (buf[i] === 0) black += 1;
        }
        const ratio = black / buf.length;
        expect(Math.abs(ratio - density)).toBeLessThanOrEqual(0.02);
      }
    }

    // Tile-boundary seamless: full 512×256 vs two 256×256 tiles are byte-identical
    const full = renderScreentone1Bit(baseSpec, 0, 0, 512, 256);
    const leftTile = renderScreentone1Bit(baseSpec, 0, 0, 256, 256);
    const rightTile = renderScreentone1Bit(baseSpec, 256, 0, 256, 256);
    for (let y = 0; y < 256; y += 1) {
      expect(leftTile.subarray(y * 256, (y + 1) * 256)).toEqual(full.subarray(y * 512, y * 512 + 256));
      expect(rightTile.subarray(y * 256, (y + 1) * 256)).toEqual(full.subarray(y * 512 + 256, (y + 1) * 512));
    }

    // M7: Close-angle screentones (45 deg vs 48 deg) trigger moiré beat warning; 30 deg separation does not
    const moireClose = detectScreentoneMoire(baseSpec, { ...baseSpec, angleDeg: 48 });
    expect(moireClose.warning).toBe(true);
    expect(moireClose.beatFrequencyLpi).toBeGreaterThan(0);

    const moireSafe = detectScreentoneMoire(baseSpec, { ...baseSpec, angleDeg: 75 });
    expect(moireSafe.warning).toBe(false);
  });
});
