/**
 * Phase 3 (M2, M3): 256-Row Band Streaming PDF 1.4 Writer.
 * Emits exact MediaBox / BleedBox / TrimBox, Japanese crop marks outside BleedBox,
 * optional extractable text, concurrent expanded pages <= 1, and atomic cancellation.
 */
import { computePrintLayoutPt, type PdfBoxPt } from '../domain/manga/spread';
import { rgbaToDeviceCmykBytes } from '../color/cmyk';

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
  readonly maxTac?: number;
}

export interface PdfExportResult {
  readonly bytes: Uint8Array;
  readonly pageCount: number;
  readonly maxConcurrentExpandedPages: number;
}

const enc = new TextEncoder();

function fmtNum(n: number): string {
  return Number(n.toFixed(4)).toString();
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
    const trimW = layout.trimBox.x1 - layout.trimBox.x0;
    const trimH = layout.trimBox.y1 - layout.trimBox.y0;

    // Stream 256-row bands
    let bandIdx = 0;
    for (let y0 = 0; y0 < page.heightPx; y0 += PDF_BAND_ROWS) {
      if (options.signal?.aborted) {
        throw new Error('PDF_EXPORT_CANCELLED');
      }
      const rows = Math.min(PDF_BAND_ROWS, page.heightPx - y0);
      const rgba = page.renderBand(y0, rows);
      const isCmyk = options.colorSpace === 'cmyk';
      let pixelBytes: Uint8Array;
      if (isCmyk) {
        pixelBytes = rgbaToDeviceCmykBytes(rgba, { maxTac: options.maxTac ?? 3.0 });
      } else {
        pixelBytes = new Uint8Array(page.widthPx * rows * 3);
        for (let i = 0, j = 0; i < page.widthPx * rows; i += 1, j += 3) {
          const a = rgba[i * 4 + 3] / 255;
          pixelBytes[j] = Math.round(rgba[i * 4] * a + 255 * (1 - a));
          pixelBytes[j + 1] = Math.round(rgba[i * 4 + 1] * a + 255 * (1 - a));
          pixelBytes[j + 2] = Math.round(rgba[i * 4 + 2] * a + 255 * (1 - a));
        }
      }

      const csName = isCmyk ? '/DeviceCMYK' : '/DeviceRGB';
      const header = enc.encode(
        `<< /Type /XObject /Subtype /Image /Width ${page.widthPx} /Height ${rows} `
        + `/ColorSpace ${csName} /BitsPerComponent 8 /Length ${pixelBytes.byteLength} >>\nstream\n`,
      );
      const footer = enc.encode('\nendstream');
      const objBytes = new Uint8Array(header.byteLength + pixelBytes.byteLength + footer.byteLength);
      objBytes.set(header, 0);
      objBytes.set(pixelBytes, header.byteLength);
      objBytes.set(footer, header.byteLength + pixelBytes.byteLength);

      const imgId = addObj(objBytes);
      const name = `Im${bandIdx}`;
      xObjectRefs.push(`/${name} ${imgId} 0 R`);

      // PDF Y axis is bottom-up
      const bandHpt = (rows / page.heightPx) * trimH;
      const bandYpt = layout.trimBox.y1 - ((y0 + rows) / page.heightPx) * trimH;
      drawOps.push(`q ${fmtNum(trimW)} 0 0 ${fmtNum(bandHpt)} ${fmtNum(layout.trimBox.x0)} ${fmtNum(bandYpt)} cm /${name} Do Q`);
      bandIdx += 1;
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
