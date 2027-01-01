import { validJapanesePatch } from '../domain/manga/japanese-options';
import type { TextLayerData } from '../types';

export function isTextAlign(value: unknown): value is NonNullable<TextLayerData['align']> {
  return value === 'left' || value === 'center' || value === 'right' || value === 'justify';
}

export function validTextOptions(data: Record<string, unknown>): boolean {
  const proto = Object.getPrototypeOf(data);
  if ((proto !== null && proto !== Object.prototype) || !validJapanesePatch(data)) return false;
  for (const key of ['__proto__', 'prototype', 'constructor']) {
    if (Object.prototype.hasOwnProperty.call(data, key)) return false;
  }
  const descriptors = Object.getOwnPropertyDescriptors(data);
  if (Object.values(descriptors).some((d) => !('value' in d))) return false;
  const own = (key: string) => descriptors[key]?.value;
  return (
    [own('scale'), own('letterSpacing'), own('maxWidth'), own('fontSize'), own('lineHeight')].every(
      (value) => value === undefined || Number.isFinite(value),
    ) &&
    [own('vertical'), own('bold'), own('italic')].every(
      (value) => value === undefined || typeof value === 'boolean',
    ) &&
    (own('fontFamily') === undefined || typeof own('fontFamily') === 'string') &&
    (own('align') === undefined || isTextAlign(own('align')))
  );
}

/** Check the raw record before generic JSON conversion can erase descriptors. */
export function checkLayerTextOptions(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const layers = Object.getOwnPropertyDescriptor(value, 'layers')?.value;
  if (!Array.isArray(layers)) return;
  layers.forEach((layer, index) => {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) return;
    const data = Object.getOwnPropertyDescriptor(layer, 'textData')?.value;
    if (data && typeof data === 'object' && !Array.isArray(data) && !validTextOptions(data)) {
      throw new Error(`Invalid project: layers[${index}].textData has malformed text options`);
    }
  });
}
