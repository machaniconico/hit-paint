import { expect, it } from 'vitest';
import { composite } from '../src/core/compositor';
import { createDocument, createGroupLayer, createLayerMask, createRasterLayer } from '../src/core/document';

function compositeBytes(doc: Parameters<typeof composite>[0]): Buffer {
  return Buffer.from(composite(doc).data);
}

it('composites normal layers identically with and without a fully covering mask', () => {
  const width = 256;
  const height = 256;
  const backdrop = createRasterLayer(width, height);
  const foreground = createRasterLayer(width, height);
  for (let pixel = 0; pixel < width * height; pixel++) {
    const sourceAlpha = pixel % width;
    const backdropAlpha = Math.floor(pixel / width);
    const offset = pixel * 4;
    backdrop.pixels!.set([backdropAlpha, 255 - sourceAlpha, 127, backdropAlpha], offset);
    foreground.pixels!.set([255 - backdropAlpha, sourceAlpha, 128, sourceAlpha], offset);
  }

  const group = createGroupLayer('Group', [foreground.id]);
  const doc = { ...createDocument(width, height), layers: [backdrop, foreground, group] };
  const flatDoc = { ...doc, layers: [backdrop, foreground] };
  const mask = createLayerMask(width, height);
  const maskedBackdrop = { ...backdrop, mask };
  const maskedForeground = { ...foreground, mask };

  const references = [
    [flatDoc, { ...doc, layers: [maskedBackdrop, maskedForeground] }],
    [doc, { ...doc, layers: [maskedBackdrop, maskedForeground, { ...group, mask }] }],
  ];
  for (const [actual, reference] of references) {
    expect(compositeBytes(actual).equals(compositeBytes(reference))).toBe(true);
  }
});

it.each([[0, 127], [255, 127], [127, 255]])(
  'matches masked compositing at backdrop alpha %i and source alpha %i for every pair of color values',
  (backdropAlpha, sourceAlpha) => {
    const width = 256;
    const height = 256;
    const backdrop = createRasterLayer(width, height);
    const foreground = createRasterLayer(width, height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const offset = (y * width + x) * 4;
        backdrop.pixels!.set([y, 255 - y, y, backdropAlpha], offset);
        foreground.pixels!.set([x, x, 255 - x, sourceAlpha], offset);
      }
    }

    const doc = { ...createDocument(width, height), layers: [backdrop, foreground] };
    const mask = createLayerMask(width, height);
    const reference = { ...doc, layers: [{ ...backdrop, mask }, { ...foreground, mask }] };
    expect(compositeBytes(doc).equals(compositeBytes(reference))).toBe(true);
  },
);
