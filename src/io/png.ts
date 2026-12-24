/**
 * HIT Paint — PNG import / export.
 *
 * flattenRGBA is pure (testable without a browser). The canvas/DOM half lives
 * in src/platform/browser/canvas-io.ts; this module remains the stable IO
 * facade used by the frozen UI.
 */

import type { BlobPayload, ImportResult, PaintDocument } from '../types';
import { composite, flattenToRGBA } from '../core/compositor';
import { createDocument, createRasterLayer } from '../core/document';
import { getRasterImageCodecLoader } from './raster-image-codecs';

export { registerRasterImageCodecs } from './raster-image-codecs';

export function flattenRGBA(doc: PaintDocument): {
  data: Uint8ClampedArray;
  width: number;
  height: number;
} {
  return {
    data: flattenToRGBA(doc),
    width: doc.width,
    height: doc.height,
  };
}

/**
 * Export a PaintDocument as a PNG Blob. Composite layers headlessly, then hand
 * the pixel frame to the browser canvas adapter for encoding.
 */
export async function exportPNG(doc: PaintDocument): Promise<BlobPayload> {
  const loadCodecs = getRasterImageCodecLoader();
  if (!loadCodecs) throw new Error('exportPNG はブラウザ環境でのみ使用できます (document が存在しません)。');
  const frame = composite(doc);
  return (await loadCodecs()).encodePng(frame);
}

/**
 * Import a raster image (PNG, JPEG, …) via the browser decode adapter, then
 * build a PaintDocument whose single layer holds those pixels.
 */
export async function importImageFile(
  buffer: ArrayBuffer,
  mime: string,
  name: string,
): Promise<ImportResult> {
  const warnings: string[] = [];
  const loadCodecs = getRasterImageCodecLoader();
  if (!loadCodecs) throw new Error('画像のインポートはブラウザ環境でのみ使用できます。');
  const imageCodecs = await loadCodecs();
  const decoded = await imageCodecs.decodeImage(buffer, mime);
  const { width, height } = decoded;

  const doc = createDocument(width, height, name);
  const importedLayer = createRasterLayer(width, height, 'インポート');
  importedLayer.pixels!.set(decoded.data);

  doc.layers = [importedLayer];
  doc.activeLayerId = importedLayer.id;

  if (width * height > 4096 * 4096) {
    warnings.push(
      `画像サイズ (${width}×${height}) が大きいため、処理に時間がかかる場合があります。`,
    );
  }

  return { doc, warnings };
}
