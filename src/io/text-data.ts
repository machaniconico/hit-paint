import type { TextLayerData } from '../types';

export function isTextAlign(value: unknown): value is NonNullable<TextLayerData['align']> {
  return value === 'left' || value === 'center' || value === 'right' || value === 'justify';
}

export function validTextOptions(data: Record<string, unknown>): boolean {
  return [data.scale, data.letterSpacing, data.maxWidth, data.fontSize, data.lineHeight]
    .every((value) => value === undefined || Number.isFinite(value))
    && [data.vertical, data.bold, data.italic].every((value) => value === undefined || typeof value === 'boolean')
    && (data.fontFamily === undefined || typeof data.fontFamily === 'string')
    && (data.align === undefined || isTextAlign(data.align));
}
