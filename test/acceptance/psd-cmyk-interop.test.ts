import { readPsd, writePsd } from 'ag-psd';
import { supportedColorModes } from 'ag-psd/dist/psdReader';
import { describe, expect, it } from 'vitest';
import {
  analyzeCmykTac,
  CMYK_PRINT_PROFILES,
  rgbaToDeviceCmykBytes,
  rgbToCmyk,
  type CmykPrintProfileId,
} from '../../src/color/cmyk';
import { createDocument } from '../../src/core/document';
import { createTextLayer } from '../../src/domain/layer-factories';
import {
  exportCmykPressPSD,
  exportPSDWithReport,
  importPSD,
} from '../../src/io/psd';
import { createTextLayerData } from '../../src/text/text-layer';

const BLUE = { r: 0, g: 0, b: 255, a: 255 };

describe('PSD vertical text editable export', () => {
  it('preserves vertical textData when verticalTextMode is editable and still rasterizes by default', async () => {
    const doc = createDocument(24, 24);
    const vertical = createTextLayer(
      24,
      24,
      createTextLayerData({ text: '縦書き', vertical: true, x: 10, y: 2, color: BLUE }),
      'Vertical title',
    );
    doc.layers.push(vertical);

    const editable = exportPSDWithReport(doc, { verticalTextMode: 'editable' });
    expect(editable.report.verticalTextEditableCount).toBe(1);
    expect(editable.report.verticalTextRasterizedCount).toBe(0);
    expect(editable.report.warnings).toEqual([]);

    const editablePsd = readPsd(editable.buffer, { useImageData: true });
    const agVertical = editablePsd.children?.find(({ name }) => name === vertical.name);
    expect(agVertical?.text?.orientation).toBe('vertical');
    expect(agVertical?.text?.text).toBe('縦書き');
    expect(agVertical?.imageData).toBeDefined();

    const firstImport = await importPSD(editable.buffer);
    expect(firstImport.warnings).toEqual([]);
    const importedVertical = firstImport.doc.layers.find(({ name }) => name === vertical.name);
    expect(importedVertical?.textData?.vertical).toBe(true);
    expect(importedVertical?.pixels).toEqual(vertical.pixels);

    const defaultMode = exportPSDWithReport(doc);
    expect(defaultMode.report.verticalTextRasterizedCount).toBe(1);
    expect(defaultMode.report.verticalTextEditableCount).toBe(0);
    const defaultPsd = readPsd(defaultMode.buffer, { useImageData: true });
    expect(defaultPsd.children?.find(({ name }) => name === vertical.name)?.text).toBeUndefined();
    const rasterImport = await importPSD(defaultMode.buffer);
    expect(rasterImport.doc.layers.find(({ name }) => name === vertical.name)?.textData).toBeUndefined();
  });
});

describe('PSD Smart Object round-trip', () => {
  it('preserves placedLayer and linkedFiles metadata through import -> export -> import', async () => {
    const id = '20953ddb-9391-11ec-b4f1-c15674f50bc4';
    const placedId = '20953ddc-9391-11ec-b4f1-c15674f50bc4';
    const fileBytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 7, 8, 9);
    const pixels = new Uint8ClampedArray(8 * 8 * 4);
    pixels.set([10, 20, 30, 255], (2 * 8 + 3) * 4);

    const sourceBuffer = writePsd({
      width: 8,
      height: 8,
      children: [{
        name: 'Smart Object',
        imageData: { width: 8, height: 8, data: pixels },
        placedLayer: {
          id,
          placed: placedId,
          type: 'raster',
          transform: [0, 0, 8, 0, 8, 8, 0, 8],
          width: 6,
          height: 5,
        },
      }],
      linkedFiles: [{ id, name: 'art.png', type: 'png', data: fileBytes }],
    }, { generateThumbnail: false });

    const first = await importPSD(sourceBuffer);
    expect(first.warnings).toEqual([]);
    const firstLayer = first.doc.layers.find(({ name }) => name === 'Smart Object');
    expect(firstLayer?.smartObjectData).toMatchObject({
      id,
      placedId,
      type: 'raster',
      width: 6,
      height: 5,
      fileName: 'art.png',
      fileType: 'png',
    });
    expect(firstLayer?.smartObjectData?.fileData).toEqual(fileBytes);
    const pixelOffset = (2 * 8 + 3) * 4;
    expect(firstLayer?.pixels?.slice(pixelOffset, pixelOffset + 4)).toEqual(
      new Uint8ClampedArray([10, 20, 30, 255]),
    );

    const exported = exportPSDWithReport(first.doc, { dpi: 300 });
    expect(exported.report.smartObjectCount).toBe(1);
    const exportedPsd = readPsd(exported.buffer, { useImageData: true });
    expect(exportedPsd.children?.[0].placedLayer).toMatchObject({ id, placed: placedId, type: 'raster' });
    expect(exportedPsd.linkedFiles?.[0].name).toBe('art.png');
    expect(exportedPsd.linkedFiles?.map(({ id: fileId }) => fileId)).toEqual([id]);

    const second = await importPSD(exported.buffer);
    const secondLayer = second.doc.layers.find(({ name }) => name === 'Smart Object');
    expect(secondLayer?.smartObjectData).toEqual(firstLayer?.smartObjectData);
    expect(secondLayer?.smartObjectData?.fileData).toEqual(fileBytes);
    expect(secondLayer?.pixels?.slice(pixelOffset, pixelOffset + 4)).toEqual(
      new Uint8ClampedArray([10, 20, 30, 255]),
    );

    const withDuplicate = createDocument(8, 8);
    withDuplicate.layers[0].smartObjectData = firstLayer?.smartObjectData;
    withDuplicate.layers[1].smartObjectData = firstLayer?.smartObjectData;
    const deduped = exportPSDWithReport(withDuplicate);
    expect(deduped.report.smartObjectCount).toBe(2);
    expect(readPsd(deduped.buffer, { useImageData: true }).linkedFiles).toHaveLength(1);
  });

  it.each([
    { state: 'missing', data: undefined },
    { state: 'empty', data: new Uint8Array(0) },
  ])('merges lower Smart Object bytes when upper data is $state', async ({ data }) => {
    const doc = createDocument(4, 4);
    const id = '20953ddb-9391-11ec-b4f1-c15674f50bc4';
    const fileData = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
    doc.layers[0].smartObjectData = { id, type: 'raster', fileName: 'art.png', fileType: 'png', fileData };
    doc.layers[1].smartObjectData = { id, type: 'raster', fileData: data };

    const { buffer, report } = exportPSDWithReport(doc);
    expect(report.smartObjectCount).toBe(2);
    const parsed = readPsd(buffer, { useImageData: true });
    // ag-psd defaults an omitted placement GUID to the object id.
    expect(parsed.children?.map(layer => layer.placedLayer?.placed)).toEqual([id, id]);
    expect(parsed.linkedFiles).toMatchObject([
      { id, name: 'art.png', type: 'png', data: fileData },
    ]);

    const imported = await importPSD(buffer);
    expect(imported.doc.layers).toHaveLength(2);
    for (const layer of imported.doc.layers) {
      expect(layer.smartObjectData).toMatchObject({ id, fileName: 'art.png', fileType: 'png', fileData });
    }
  });
});

describe('CMYK print profiles and TAC analysis', () => {
  it('exposes the four press profiles with id, label, GCR and maxTac', () => {
    const ids: CmykPrintProfileId[] = [
      'JapanColor2001Coated',
      'JapanColor2002Newspaper',
      'SWOPv2',
      'FOGRA39',
    ];
    expect(Object.keys(CMYK_PRINT_PROFILES).sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const profile = CMYK_PRINT_PROFILES[id];
      expect(profile.id).toBe(id);
      expect(typeof profile.label).toBe('string');
      expect(profile.label.length).toBeGreaterThan(0);
      expect(profile.gcr).toBeGreaterThanOrEqual(0);
      expect(profile.gcr).toBeLessThanOrEqual(1);
      expect(profile.maxTac).toBeGreaterThan(1.5);
      expect(profile.maxTac).toBeLessThanOrEqual(4);
    }
  });

  it('measures rich black TAC versus white and clamps output ink coverage', () => {
    const white = analyzeCmykTac(Uint8ClampedArray.of(255, 255, 255, 255));
    expect(white).toEqual({ maxObservedTac: 0, exceedingPixels: 0, totalOpaquePixels: 1 });

    const richBlack = Uint8ClampedArray.of(1, 1, 1, 255, 255, 255, 255, 255, 0, 0, 0, 0);
    const rich = analyzeCmykTac(richBlack);
    expect(rich.totalOpaquePixels).toBe(2);
    expect(rich.maxObservedTac).toBeGreaterThan(3);
    expect(rich.exceedingPixels).toBe(1);

    const clamped = rgbToCmyk(1, 1, 1, { gcr: 0.75, maxTac: 2.4 });
    expect(clamped.c + clamped.m + clamped.y + clamped.k).toBeCloseTo(2.4, 5);

    const relaxed = analyzeCmykTac(Uint8ClampedArray.of(1, 1, 1, 255), { gcr: 0.75, maxTac: 4.0 });
    expect(relaxed.exceedingPixels).toBe(0);

    const newspaper = CMYK_PRINT_PROFILES.JapanColor2002Newspaper;
    const newspaperResult = analyzeCmykTac(
      Uint8ClampedArray.of(1, 1, 1, 255),
      { gcr: newspaper.gcr, maxTac: newspaper.maxTac },
    );
    expect(newspaperResult.exceedingPixels).toBe(1);
  });

  it('limits black ink and measures unclamped coverage against low TAC thresholds', () => {
    expect(rgbToCmyk(2, 2, 2, { maxTac: 0.5 })).toEqual({ c: 0, m: 0, y: 0, k: 0.5 });
    const { c, m, y, k } = rgbToCmyk(2, 2, 2, { maxTac: 1.4 });
    expect(c + m + y + k).toBeCloseTo(1.4, 10);

    const rgba = Uint8ClampedArray.of(0, 140, 255, 255); // TAC ~1.45
    expect(analyzeCmykTac(rgba, { maxTac: 1.4 }).exceedingPixels).toBe(1);
    expect(analyzeCmykTac(rgba, { maxTac: 1.5 }).exceedingPixels).toBe(0);
  });

  it.each([
    [CMYK_PRINT_PROFILES.JapanColor2001Coated.maxTac, 765],
    [1.5, 382],
    [1.4, 357],
    [1, 255],
    [0, 0],
    [-1, 0],
    [NaN, 765],
    [Infinity, 765],
    [-Infinity, 765],
  ])('enforces the integer ink ceiling for maxTac %s after rounding', (maxTac, maxTacBytes) => {
    const { gcr } = CMYK_PRINT_PROFILES.JapanColor2001Coated;
    const bytes = rgbaToDeviceCmykBytes(Uint8ClampedArray.of(2, 2, 2, 255), { gcr, maxTac });

    expect(bytes.reduce((total, channel) => total + channel, 0)).toBe(maxTacBytes);
    expect(bytes[3]).toBe(Math.round(rgbToCmyk(2, 2, 2, { gcr, maxTac }).k * 255));
  });
});

describe('Native CMYK press PSD export', () => {
  it.each([0, -1, 1.5, 30001, NaN, Infinity])('rejects an invalid PSD v1 dimension of %s', (dimension) => {
    const doc = createDocument(1, 1);
    expect(() => exportCmykPressPSD({ ...doc, width: dimension })).toThrow(RangeError);
    expect(() => exportCmykPressPSD({ ...doc, height: dimension })).toThrow(RangeError);
  });

  it.each([[30000, 1], [1, 30000]])('accepts PSD v1 boundary dimensions %s × %s', (width, height) => {
    const { report } = exportCmykPressPSD(createDocument(width, height));
    expect(report).toMatchObject({ width, height });
  });

  it.each(['constructor', '__proto__'])('warns and uses the default profile for %s', (key) => {
    const doc = createDocument(1, 1);
    const profile = key as CmykPrintProfileId;
    const direct = exportCmykPressPSD(doc, { profile });
    const viaReport = exportPSDWithReport(doc, { colorMode: 'cmyk', colorProfile: profile });

    for (const { buffer, report } of [direct, viaReport]) {
      expect(report.colorProfile).toBe('JapanColor2001Coated');
      expect(report.warnings).toEqual([expect.stringContaining(key)]);
      expect(buffer).toEqual(exportCmykPressPSD(doc).buffer);
    }
  });

  it('writes a CMYK PSD header, resolution resource, XMP profile and raw planar data', async () => {
    const doc = createDocument(4, 3, 'Press export');
    const top = doc.layers[1];
    top.pixels!.set([0, 0, 0, 255], 0);

    const { buffer, report } = exportCmykPressPSD(doc, { dpi: 300, profile: 'FOGRA39' });
    expect(report).toMatchObject({
      width: 4,
      height: 3,
      dpi: 300,
      colorProfile: 'FOGRA39',
      colorMode: 'cmyk',
      warnings: [],
    });

    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe('8BPS');
    expect(view.getUint16(4, false)).toBe(1);
    expect(view.getUint16(12, false)).toBe(4);
    expect(view.getUint32(14, false)).toBe(3);
    expect(view.getUint32(18, false)).toBe(4);
    expect(view.getUint16(22, false)).toBe(8);
    expect(view.getUint16(24, false)).toBe(4);

    expect(bytes.some((_, index) =>
      bytes[index] === 0x38 && bytes[index + 1] === 0x42 && bytes[index + 2] === 0x49 &&
      bytes[index + 3] === 0x4d && bytes[index + 4] === 0x03 && bytes[index + 5] === 0xed,
    )).toBe(true);
    expect(bytes.some((_, index) =>
      bytes[index] === 0x38 && bytes[index + 1] === 0x42 && bytes[index + 2] === 0x49 &&
      bytes[index + 3] === 0x4d && bytes[index + 4] === 0x04 && bytes[index + 5] === 0x24,
    )).toBe(true);

    let offset = 26;
    expect(view.getUint32(offset, false)).toBe(0);
    offset += 4;
    const resourceLength = view.getUint32(offset, false);
    offset += 4 + resourceLength;
    expect(view.getUint32(offset, false)).toBe(0);
    offset += 4;
    expect(view.getUint16(offset, false)).toBe(0);
    offset += 2;
    const pixelCount = 4 * 3;
    expect(bytes.length).toBe(offset + pixelCount * 4);
    expect(bytes[offset]).toBe(255);
    expect(bytes[offset + pixelCount]).toBe(255);
    expect(bytes[offset + pixelCount * 2]).toBe(255);
    expect(bytes[offset + pixelCount * 3]).toBe(0);
    expect(bytes[offset + pixelCount * 3 + 1]).toBe(255);

    if (!supportedColorModes.includes(4)) supportedColorModes.push(4);
    const parsed = readPsd(buffer, { skipLayerImageData: true, skipCompositeImageData: true });
    expect(parsed.width).toBe(4);
    expect(parsed.height).toBe(3);
    expect(parsed.channels).toBe(4);
    expect(parsed.bitsPerChannel).toBe(8);
    expect(parsed.colorMode).toBe(4);
    expect(parsed.imageResources?.resolutionInfo).toEqual({
      horizontalResolution: 300,
      horizontalResolutionUnit: 'PPI',
      widthUnit: 'Inches',
      verticalResolution: 300,
      verticalResolutionUnit: 'PPI',
      heightUnit: 'Inches',
    });
    expect(parsed.imageResources?.xmpMetadata).toContain('photoshop:ICCProfile="FOGRA39"');
    expect(parsed.imageResources?.xmpMetadata).toContain('FOGRA39');

    const viaReport = exportPSDWithReport(doc, {
      dpi: 300,
      colorMode: 'cmyk',
      colorProfile: 'SWOPv2',
    });
    expect(viaReport.report).toMatchObject({
      colorMode: 'cmyk',
      colorProfile: 'SWOPv2',
      dpi: 300,
    });
    const parsedReport = readPsd(viaReport.buffer, {
      skipLayerImageData: true,
      skipCompositeImageData: true,
    });
    expect(parsedReport.colorMode).toBe(4);
    expect(parsedReport.imageResources?.xmpMetadata).toContain('SWOPv2');
  });
});
