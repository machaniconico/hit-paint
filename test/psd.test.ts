/**
 * PSD round-trip tests.
 *
 * Pure array logic only — no canvas, no getContext, no toBlob.
 * ImageData is polyfilled by test/setup.ts via the global ImageDataPolyfill.
 */

import { describe, it, expect } from 'vitest';
import { readPsd, writePsd } from 'ag-psd';
import { createDocument, createLayerMask } from '../src/core/document';
import { createPaintBook, serializePaintBook } from '../src/io/book';
import { exportCLIP, importCLIP } from '../src/io/clip';
import { deserializeProject, serializeProject } from '../src/io/project';
import { exportPSD, importPSD } from '../src/io/psd';
import { useStore } from '../src/state/store';

describe('PSD import/export round-trip', () => {
  it('preserves document dimensions', async () => {
    const doc = createDocument(16, 16);
    const buf = exportPSD(doc);
    const result = await importPSD(buf);
    expect(result.doc.width).toBe(16);
    expect(result.doc.height).toBe(16);
  });

  it('round-trips at least 2 layers', async () => {
    const doc = createDocument(16, 16);
    // createDocument produces 2 layers (背景 + レイヤー 1)
    expect(doc.layers.length).toBe(2);
    const buf = exportPSD(doc);
    const result = await importPSD(buf);
    expect(result.doc.layers.length).toBeGreaterThanOrEqual(2);
  });

  it('preserves painted pixel RGBA within tolerance', async () => {
    const doc = createDocument(16, 16);

    // Paint a known pixel into layers[1] (the draw layer, index=1 = top in our list)
    const drawLayer = doc.layers[1];
    expect(drawLayer.pixels).toBeDefined();

    // Pixel at (3, 5) in a 16-wide image: index = (5 * 16 + 3) * 4
    const pixelIdx = (5 * 16 + 3) * 4;
    drawLayer.pixels![pixelIdx] = 200;     // R
    drawLayer.pixels![pixelIdx + 1] = 100; // G
    drawLayer.pixels![pixelIdx + 2] = 50;  // B
    drawLayer.pixels![pixelIdx + 3] = 255; // A

    const buf = exportPSD(doc);
    const result = await importPSD(buf);

    // After round-trip, find the layer that was originally layers[1].
    // Our export reverses (top-first) then import reverses back (bottom-first),
    // so layers[1] in the original corresponds to layers[1] in the result.
    const roundTrippedLayer = result.doc.layers[1];
    expect(roundTrippedLayer).toBeDefined();
    expect(roundTrippedLayer.pixels).toBeDefined();

    const px = roundTrippedLayer.pixels!;
    const tolerance = 2; // allow minor codec rounding
    expect(Math.abs(px[pixelIdx] - 200)).toBeLessThanOrEqual(tolerance);
    expect(Math.abs(px[pixelIdx + 1] - 100)).toBeLessThanOrEqual(tolerance);
    expect(Math.abs(px[pixelIdx + 2] - 50)).toBeLessThanOrEqual(tolerance);
    expect(Math.abs(px[pixelIdx + 3] - 255)).toBeLessThanOrEqual(tolerance);
  });

  it('round-trips vertical Japanese text as an editable PSD layer with its pixels', async () => {
    const doc = createDocument(16, 16);
    const layer = doc.layers[1];
    layer.textData = {
      text: '縦書き\n日本語',
      x: 3.25,
      y: 5.5,
      vertical: true,
      fontFamily: 'KozGoPr6N-Regular',
      fontSize: 21,
      scale: 3,
      color: { r: 40, g: 95, b: 171, a: 152 },
      align: 'center',
      letterSpacing: 1,
      lineHeight: 28.5,
      bold: true,
      italic: false,
    };
    layer.pixels!.set([40, 95, 171, 152], (5 * 16 + 3) * 4);

    const buffer = exportPSD(doc);
    const psd = readPsd(buffer, { useImageData: true });
    expect(psd.children?.[0].text).toMatchObject({
      text: '縦書き\n日本語',
      orientation: 'vertical',
      transform: [1, 0, 0, 1, 35.25, 39],
      style: { font: { name: 'KozGoPr6N-Regular' }, fontSize: 21, fauxBold: true, autoLeading: false },
      paragraphStyle: { justification: 'center' },
    });

    const result = await importPSD(buffer);
    expect(result.warnings).toEqual([]);
    expect(result.doc.layers[1].kind).toBe('raster');
    expect(result.doc.layers[1].textData).toEqual(layer.textData);
    expect(result.doc.layers[1].pixels).toEqual(layer.pixels);
  });

  it('round-trips horizontal text and derives PSD font size from bitmap scale', async () => {
    const doc = createDocument(16, 16);
    const layer = doc.layers[1];
    layer.textData = {
      text: 'First\r\nSecond\rThird',
      x: 2,
      y: 4,
      vertical: false,
      color: { r: 240, g: 80, b: 3, a: 255 },
      scale: 2,
      align: 'right',
      maxWidth: 12,
      letterSpacing: -1,
      italic: true,
    };

    const result = await importPSD(exportPSD(doc));
    expect(result.doc.layers[1].textData).toMatchObject({
      ...layer.textData,
      text: 'First\nSecond\nThird',
      fontSize: 14,
    });
  });

  it('imports a PSD type layer without image data using the first style runs and layer offsets', async () => {
    const buffer = writePsd({
      width: 8,
      height: 8,
      children: [{
        name: 'Editable',
        left: 2,
        top: 3,
        text: {
          text: 'Type',
          transform: [1, 0, 0, 1, NaN, Infinity],
          style: { font: { name: 'MyriadPro-Regular' } },
          styleRuns: [
            { length: 2, style: { fontSize: 21, fillColor: { r: 12, g: 34, b: 56 } } },
            { length: 2, style: { fontSize: 28, fillColor: { r: 255, g: 255, b: 255 } } },
          ],
          paragraphStyleRuns: [
            { length: 2, style: { justification: 'right' } },
            { length: 2, style: { justification: 'left' } },
          ],
        },
      }],
    });
    expect(readPsd(buffer, { useImageData: true }).children?.[0].imageData).toBeUndefined();

    const result = await importPSD(buffer);
    expect(result.warnings).toEqual([]);
    expect(result.doc.layers[0]).toMatchObject({
      kind: 'raster',
      pixels: new Uint8ClampedArray(8 * 8 * 4),
      textData: {
        text: 'Type',
        x: 2,
        y: 3,
        vertical: false,
        fontFamily: 'MyriadPro-Regular',
        fontSize: 21,
        color: { r: 12, g: 34, b: 56, a: 255 },
        align: 'right',
      },
    });
  });

  it('updates font size and clears stale leading after scaling imported editable text', async () => {
    const { doc } = await importPSD(writePsd({
      width: 16,
      height: 16,
      children: [{ text: { text: 'A\nB', style: { fontSize: 21, leading: 24, autoLeading: false } } }],
    }));
    expect(doc.layers[0].textData).toMatchObject({ fontSize: 21, scale: 3, lineHeight: 24 });

    useStore.getState().loadDocument(doc);
    useStore.getState().updateActiveTextLayer({ scale: 5 });
    expect(useStore.getState().doc.layers[0].textData).not.toHaveProperty('lineHeight');
    const psd = readPsd(exportPSD(useStore.getState().doc), { useImageData: true });
    expect(psd.children?.[0].text?.style?.fontSize).toBe(35);
  });

  it.each([
    { linear: [2, 0, 0, 2], size: 28, warning: false },
    { linear: [0, 2, -2, 0], size: 28, warning: true },
    { linear: [-1, 0, 0, -1], size: 14, warning: true },
    { linear: [-1, 0, 0, 1], size: 14, warning: true },
    { linear: [1, 0, 0, -1], size: 14, warning: true },
    { linear: [1, 0, 0, 3], size: 28, warning: true },
    { linear: [1, 0, 3, 4], size: 42, warning: true },
  ])('applies text transform $linear to font size and reports approximations', async ({ linear, size, warning }) => {
    const buffer = writePsd({
      width: 64,
      height: 64,
      children: [{
        name: 'Scaled',
        text: { text: 'Type', transform: [...linear, 20, 25], style: { fontSize: 14 } },
      }],
    });
    const result = await importPSD(buffer);
    expect(result.doc.layers[0].textData).toMatchObject({ fontSize: size, scale: size / 7 });
    if (warning) expect(result.warnings).toEqual([expect.stringMatching(/Scaled.*回転.*傾き.*非均一/)]);
    else expect(result.warnings).toEqual([]);
  });

  it.each([
    { orientation: 'horizontal', align: 'left', x: 30.25, y: 33.5 },
    { orientation: 'horizontal', align: 'center', x: 24.75, y: 33.5 },
    { orientation: 'horizontal', align: 'right', x: 19.25, y: 33.5 },
    { orientation: 'vertical', align: 'left', x: 25.25, y: 40.5 },
    { orientation: 'vertical', align: 'center', x: 25.25, y: 32.5 },
    { orientation: 'vertical', align: 'right', x: 25.25, y: 24.5 },
  ] as const)('converts the $orientation $align point-text anchor in both directions', async ({ orientation, align, x, y }) => {
    const transform = [1, 0, 0, 1, 30.25, 40.5];
    const { doc } = await importPSD(writePsd({
      width: 64,
      height: 64,
      children: [{
        text: { text: 'AB', orientation, transform, style: { fontSize: 7, tracking: 1000 / 7 }, paragraphStyle: { justification: align } },
      }],
    }));
    expect(doc.layers[0].textData).toMatchObject({ x, y, align, vertical: orientation === 'vertical' });
    const exported = exportPSD(doc);
    expect(readPsd(exported, { useImageData: true }).children?.[0].text?.transform).toEqual(transform);
    expect((await importPSD(exported)).doc.layers[0].textData).toMatchObject({ x, y, align });
  });

  it('uses PSD text bounds in text space ahead of raster offsets', async () => {
    const px = (value: number) => ({ value, units: 'Pixels' as const });
    const result = await importPSD(writePsd({
      width: 64,
      height: 64,
      children: [{
        left: 2,
        top: 3,
        text: {
          text: 'AB',
          transform: [2, 0, 0, 2, 30, 40],
          boundingBox: { left: px(-4), top: px(-9.25), right: px(6), bottom: px(1) },
        },
      }],
    }));
    expect(result.doc.layers[0].textData).toMatchObject({ x: 22, y: 21.5 });
  });

  it('normalizes Photoshop soft breaks in imported and exported text', async () => {
    const { doc } = await importPSD(writePsd({
      width: 16,
      height: 16,
      children: [{ text: { text: 'One\u0003Two\r\nThree\rFour' } }],
    }));
    expect(doc.layers[0].textData?.text).toBe('One\nTwo\nThree\nFour');
    doc.layers[0].textData!.text = 'One\u0003Two\r\nThree\rFour';
    expect(readPsd(exportPSD(doc), { useImageData: true }).children?.[0].text?.text).toBe('One\nTwo\nThree\nFour');
  });

  it('falls back on malformed PSD text options and validates them in projects and books', () => {
    const doc = createDocument(16, 16);
    doc.layers[1].textData = {
      text: 'A', x: 3, y: 2, color: { r: 0, g: 0, b: 0, a: 255 },
      scale: 2, fontFamily: 42, fontSize: Infinity, lineHeight: '20', bold: 'yes', italic: 1, vertical: 'false',
    } as unknown as NonNullable<typeof doc.layers[1]['textData']>;

    const psd = readPsd(exportPSD(doc), { useImageData: true });
    expect(psd.children?.[0].text).toMatchObject({
      orientation: 'horizontal',
      style: { font: { name: 'MyriadPro-Regular' }, fontSize: 14, fauxBold: false, fauxItalic: false },
    });
    expect(() => serializePaintBook(createPaintBook(doc))).toThrow('Invalid book: malformed text layer data');
    expect(() => deserializeProject(serializeProject(doc))).toThrow('textData has malformed text options');
  });

  it('preserves vertical PSD typography and text layout through a CLIP round-trip', async () => {
    const { doc } = await importPSD(writePsd({
      width: 64,
      height: 64,
      children: [{
        text: {
          text: '縦書き\u0003日本語',
          orientation: 'vertical',
          transform: [1, 0, 0, 1, 3.25, 4.5],
          shapeType: 'box',
          boxBounds: [0, 0, 24, 64],
          style: { font: { name: 'KozGoPr6N-Regular' }, fontSize: 21, leading: 28.5, autoLeading: false, tracking: 100, fauxBold: true, fauxItalic: true },
          paragraphStyle: { justification: 'right' },
        },
      }],
    }));
    const data = doc.layers[0].textData!;
    data.pathPoints = { closed: false, points: [{ x: 1, y: 2, outX: 3, outY: 4 }, { x: 5, y: 6 }] };
    const clip = await importCLIP(await exportCLIP(doc));
    expect(clip.warnings).toEqual([]);
    expect(clip.doc.layers[0].textData).toEqual(data);

    const psd = readPsd(exportPSD(clip.doc), { useImageData: true });
    expect(psd.children?.[0].text).toMatchObject({
      text: '縦書き\n日本語',
      orientation: 'vertical',
      transform: [1, 0, 0, 1, 3.25, 4.5],
      style: { font: { name: 'KozGoPr6N-Regular' }, fontSize: 21, leading: 28.5, autoLeading: false, tracking: 100, fauxBold: true, fauxItalic: true },
      paragraphStyle: { justification: 'right' },
      boxBounds: [0, 0, 24, 64],
    });
  });

  it('bakes layer mask coverage into exported PSD layer alpha', async () => {
    const doc = createDocument(2, 1);
    const layer = doc.layers[1];
    expect(layer.pixels).toBeDefined();

    layer.pixels!.set([
      255, 0, 0, 200,
      0, 0, 255, 200,
    ]);
    layer.mask = new Uint8ClampedArray([0, 128]);

    const buf = exportPSD(doc);
    const result = await importPSD(buf);
    const px = result.doc.layers[1].pixels!;

    expect(px[3]).toBe(0);
    expect(Math.abs(px[7] - 100)).toBeLessThanOrEqual(2);
  });

  it('round-trips unmasked layer alpha without mask baking changes', async () => {
    const doc = createDocument(2, 1);
    const layer = doc.layers[1];
    expect(layer.pixels).toBeDefined();

    layer.pixels!.set([
      40, 80, 120, 64,
      160, 120, 80, 255,
    ]);

    const buf = exportPSD(doc);
    const result = await importPSD(buf);
    const px = result.doc.layers[1].pixels!;

    expect(Math.abs(px[3] - 64)).toBeLessThanOrEqual(2);
    expect(Math.abs(px[7] - 255)).toBeLessThanOrEqual(2);
  });

  it('exports pixel-less masked layers safely', () => {
    const doc = createDocument(2, 1);
    doc.layers.push({
      id: 'group-with-mask',
      name: 'group with mask',
      kind: 'group',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      clipping: false,
      mask: createLayerMask(2, 1, 0),
      children: [],
    });

    expect(() => exportPSD(doc)).not.toThrow();
  });

  it('emits no fatal warnings for a clean document', async () => {
    const doc = createDocument(16, 16);
    const buf = exportPSD(doc);
    const result = await importPSD(buf);
    // A clean doc should have no warnings (blend modes are all 'normal')
    expect(result.warnings.length).toBe(0);
  });

  it('preserves layer visibility and opacity', async () => {
    const doc = createDocument(16, 16);
    doc.layers[1].visible = false;
    doc.layers[1].opacity = 0.5;

    const buf = exportPSD(doc);
    const result = await importPSD(buf);

    const layer = result.doc.layers[1];
    expect(layer.visible).toBe(false);
    // Opacity round-trips through 0-255 integer; allow up to 1/255 (~0.004) of rounding error.
    expect(Math.abs(layer.opacity - 0.5)).toBeLessThan(0.01);
  });

  it('exportPSD returns an ArrayBuffer', () => {
    const doc = createDocument(16, 16);
    const buf = exportPSD(doc);
    expect(buf).toBeInstanceOf(ArrayBuffer);
    expect(buf.byteLength).toBeGreaterThan(0);
  });
});
