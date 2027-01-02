/**
 * Phase 3 (M2, M3): 256-Row Band Streaming PDF 1.4 Writer.
 * Emits exact MediaBox / BleedBox / TrimBox, Japanese crop marks outside BleedBox,
 * optional extractable text, concurrent expanded pages <= 1, and atomic cancellation.
 */
import { computePrintLayoutPt, type PdfBoxPt } from '../domain/manga/spread';
import { CMYK_PRINT_PROFILES, type CmykPrintProfileId, rgbaToDeviceCmykBytes } from '../color/cmyk';

export const PDF_BAND_ROWS = 256;

export interface PdfPageSource {
  readonly id: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly dpi: number;
  readonly bleedMm?: number;
  readonly includeCropMarks?: boolean;
  readonly textRuns?: readonly { text: string; xPt: number; yPt: number; fontSizePt: number }[];
  /** Lazy band provider: returns RGB/RGBA pixels for rows [y0, y0 + h), keeping memory O(width * 256). */
  renderBand(y0: number, rows: number): Uint8ClampedArray;
}

export interface PdfExportOptions {
  readonly signal?: AbortSignal;
  readonly onPageProgress?: (pageIndex: number, totalPages: number) => void;
  readonly colorSpace?: 'rgb' | 'cmyk';
  readonly profile?: CmykPrintProfileId;
  readonly maxTac?: number;
}

export interface PdfExportResult {
  readonly bytes: Uint8Array;
  readonly pageCount: number;
  readonly maxConcurrentExpandedPages: number;
}

const enc = new TextEncoder();

function roundPt(n: number): number {
  return Number(n.toFixed(6));
}

function fmtNum(n: number): string {
  return roundPt(n).toString();
}

function fmtBox(b: PdfBoxPt): string {
  return `[${fmtNum(b.x0)} ${fmtNum(b.y0)} ${fmtNum(b.x1)} ${fmtNum(b.y1)}]`;
}

function escapePdfString(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Stream pages one at a time in 256-row bands into a valid PDF 1.4 byte buffer.
 * On AbortSignal cancellation, throws `PDF_EXPORT_CANCELLED` and publishes nothing.
 */
export function exportStreamingPdf(
  pages: readonly PdfPageSource[],
  options: PdfExportOptions = {},
): PdfExportResult {
  if (pages.length === 0) {
    throw new Error('PDF_NO_PAGES: at least one page is required');
  }

  const objects: Uint8Array[] = [];
  const addObj = (body: string | Uint8Array): number => {
    const id = objects.length + 1;
    objects.push(typeof body === 'string' ? enc.encode(body) : body);
    return id;
  };

  // Reserve obj 1 (Catalog), obj 2 (Pages), obj 3 (Helvetica Font)
  const catalogId = addObj('');
  const pagesId = addObj('');
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  const pageObjIds: number[] = [];
  const isCmyk = options.colorSpace === 'cmyk';
  const profile = isCmyk && typeof options.profile === 'string'
    && Object.prototype.hasOwnProperty.call(CMYK_PRINT_PROFILES, options.profile)
    ? CMYK_PRINT_PROFILES[options.profile] : undefined;
  const csName = isCmyk ? '/DeviceCMYK' : '/DeviceRGB';
  const channels = isCmyk ? 4 : 3;
  let maxConcurrent = 0;

  for (let pIdx = 0; pIdx < pages.length; pIdx += 1) {
    if (options.signal?.aborted) {
      throw new Error('PDF_EXPORT_CANCELLED');
    }

    maxConcurrent = Math.max(maxConcurrent, 1);
    const page = pages[pIdx];
    const layout = computePrintLayoutPt(
      page.widthPx,
      page.heightPx,
      page.dpi,
      page.bleedMm ?? 3,
      page.includeCropMarks ?? true,
    );

    const xObjectRefs: string[] = [];
    const drawOps: string[] = [];
    const { trimBox, bleedBox } = layout;
    const trimH = trimBox.y1 - trimBox.y0;
    const hasBleed = trimBox.x0 - bleedBox.x0 > 1e-6;
    const rowBytes = page.widthPx * channels;

    const drawImage = (
      pixels: Uint8Array, width: number, height: number,
      x0: number, y0: number, x1: number, y1: number,
    ) => {
      const header = enc.encode(
        `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} `
        + `/ColorSpace ${csName} /BitsPerComponent 8 /Length ${pixels.byteLength} >>\nstream\n`,
      );
      const footer = enc.encode('\nendstream');
      const objBytes = new Uint8Array(header.byteLength + pixels.byteLength + footer.byteLength);
      objBytes.set(header);
      objBytes.set(pixels, header.byteLength);
      objBytes.set(footer, header.byteLength + pixels.byteLength);

      const name = `Im${xObjectRefs.length}`;
      xObjectRefs.push(`/${name} ${addObj(objBytes)} 0 R`);

      // Round shared edges before taking differences so adjacent images meet in PDF coordinates.
      const w = fmtNum(roundPt(x1) - roundPt(x0));
      const h = fmtNum(roundPt(y1) - roundPt(y0));
      drawOps.push(`q ${w} 0 0 ${h} ${fmtNum(x0)} ${fmtNum(y0)} cm /${name} Do Q`);
    };

    const drawBleedRow = (pixels: Uint8Array, y0: number, y1: number) => {
      drawImage(pixels, page.widthPx, 1, trimBox.x0, y0, trimBox.x1, y1);
      drawImage(pixels.subarray(0, channels), 1, 1, bleedBox.x0, y0, trimBox.x0, y1);
      drawImage(pixels.subarray(rowBytes - channels), 1, 1, trimBox.x1, y0, bleedBox.x1, y1);
    };

    // Stream 256-row bands
    for (let y0 = 0; y0 < page.heightPx; y0 += PDF_BAND_ROWS) {
      if (options.signal?.aborted) {
        throw new Error('PDF_EXPORT_CANCELLED');
      }
      const rows = Math.min(PDF_BAND_ROWS, page.heightPx - y0);
      const rgba = page.renderBand(y0, rows);
      let pixelBytes: Uint8Array;
      if (isCmyk) {
        pixelBytes = rgbaToDeviceCmykBytes(rgba, profile ?? { maxTac: options.maxTac ?? 3.0 });
      } else {
        pixelBytes = new Uint8Array(page.widthPx * rows * 3);
        for (let i = 0, j = 0; i < page.widthPx * rows; i += 1, j += 3) {
          const a = rgba[i * 4 + 3] / 255;
          pixelBytes[j] = Math.round(rgba[i * 4] * a + 255 * (1 - a));
          pixelBytes[j + 1] = Math.round(rgba[i * 4 + 1] * a + 255 * (1 - a));
          pixelBytes[j + 2] = Math.round(rgba[i * 4 + 2] * a + 255 * (1 - a));
        }
      }

      // PDF Y axis is bottom-up
      const endRow = y0 + rows;
      const bandTop = trimBox.y1 - (y0 / page.heightPx) * trimH;
      const bandBottom = trimBox.y1 - (endRow / page.heightPx) * trimH;
      drawImage(pixelBytes, page.widthPx, rows, trimBox.x0, bandBottom, trimBox.x1, bandTop);
      if (!hasBleed) continue;

      // Sample the converted band so bleed inherits its color space, alpha flattening and TAC.
      const left = new Uint8Array(rows * channels);
      const right = new Uint8Array(rows * channels);
      for (let row = 0; row < rows; row += 1) {
        const start = row * rowBytes;
        const end = start + rowBytes;
        left.set(pixelBytes.subarray(start, start + channels), row * channels);
        right.set(pixelBytes.subarray(end - channels, end), row * channels);
      }
      drawImage(left, 1, rows, bleedBox.x0, bandBottom, trimBox.x0, bandTop);
      drawImage(right, 1, rows, trimBox.x1, bandBottom, bleedBox.x1, bandTop);
      if (y0 === 0) {
        drawBleedRow(pixelBytes.subarray(0, rowBytes), trimBox.y1, bleedBox.y1);
      }
      if (endRow === page.heightPx) {
        drawBleedRow(pixelBytes.subarray((rows - 1) * rowBytes, rows * rowBytes), bleedBox.y0, trimBox.y0);
      }
    }

    // Crop marks strictly outside BleedBox
    if (layout.cropMarks.length > 0) {
      drawOps.push('q 0 0 0 RG 0.5 w');
      for (const seg of layout.cropMarks) {
        drawOps.push(`${fmtNum(seg.x1)} ${fmtNum(seg.y1)} m ${fmtNum(seg.x2)} ${fmtNum(seg.y2)} l S`);
      }
      drawOps.push('Q');
    }

    // Extractable text runs
    if (page.textRuns && page.textRuns.length > 0) {
      drawOps.push('BT');
      for (const run of page.textRuns) {
        drawOps.push(`/F1 ${fmtNum(run.fontSizePt)} Tf 1 0 0 1 ${fmtNum(layout.trimBox.x0 + run.xPt)} ${fmtNum(layout.trimBox.y1 - run.yPt)} Tm (${escapePdfString(run.text)}) Tj`);
      }
      drawOps.push('ET');
    }

    const contentStr = drawOps.join('\n');
    const contentBytes = enc.encode(contentStr);
    const contentId = addObj(`<< /Length ${contentBytes.byteLength} >>\nstream\n${contentStr}\nendstream`);

    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R `
      + `/MediaBox ${fmtBox(layout.mediaBox)} `
      + `/BleedBox ${fmtBox(layout.bleedBox)} `
      + `/TrimBox ${fmtBox(layout.trimBox)} `
      + `/Resources << /Font << /F1 ${fontId} 0 R >> /XObject << ${xObjectRefs.join(' ')} >> >> `
      + `/Contents ${contentId} 0 R >>`,
    );
    pageObjIds.push(pageId);
    options.onPageProgress?.(pIdx + 1, pages.length);
  }

  objects[catalogId - 1] = enc.encode(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  objects[pagesId - 1] = enc.encode(
    `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>`,
  );

  // Assemble PDF + xref table
  const chunks: Uint8Array[] = [enc.encode('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n')];
  let offset = chunks[0].byteLength;
  const offsets: number[] = [0];

  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(offset);
    const head = enc.encode(`${i + 1} 0 obj\n`);
    const tail = enc.encode('\nendobj\n');
    chunks.push(head, objects[i], tail);
    offset += head.byteLength + objects[i].byteLength + tail.byteLength;
  }

  const xrefStart = offset;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i <= objects.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
  );
  chunks.push(enc.encode(xrefLines.join('')));

  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const pdf = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    pdf.set(c, pos);
    pos += c.byteLength;
  }

  return {
    bytes: pdf,
    pageCount: pages.length,
    maxConcurrentExpandedPages: maxConcurrent,
  };
}
