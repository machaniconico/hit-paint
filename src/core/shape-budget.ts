import type { ShapeData } from '../types';

// The fill rasterizer visits each edge on every canvas scanline.
export function Vmax(canvasHeight: number): number {
  return Math.min(65535, Math.floor(268435456 / canvasHeight));
}

export function Smax(canvasHeight: number, isStar: boolean): number {
  return Math.floor(Vmax(canvasHeight) / (isStar ? 2 : 1));
}

export function regularSides(data: Pick<ShapeData, 'shape' | 'sides'>): number {
  return Math.max(3, Math.floor(data.sides ?? (data.shape === 'star' ? 5 : 3)));
}

export function shapeVertexCount(data: Pick<ShapeData, 'shape' | 'sides'>): number | null {
  if (data.sides !== undefined && !Number.isFinite(data.sides)) return NaN;
  if (data.shape !== 'polygon' && data.shape !== 'star') return null;
  if (data.sides !== undefined && !Number.isSafeInteger(Math.floor(data.sides))) return NaN;
  return regularSides(data) * (data.shape === 'star' ? 2 : 1);
}

export function fitsShapeVertexBudget(data: Pick<ShapeData, 'shape' | 'sides'>, canvasHeight: number): boolean {
  const vertices = shapeVertexCount(data);
  return vertices === null || vertices <= Vmax(canvasHeight);
}
