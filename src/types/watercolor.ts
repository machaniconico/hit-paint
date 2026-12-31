import type { BrushSettings } from './index';

export interface PaintRect { x: number; y: number; width: number; height: number }
export interface StrokePatch extends PaintRect { data: Uint8ClampedArray }

export interface PaintTile extends PaintRect {
  ink: Uint8ClampedArray;
  destination: Uint8ClampedArray;
  edge?: NonNullable<BrushSettings['watercolorEdge']>;
  // Per pixel: unquantized alpha, selection, first contribution, count.
  inputs: Float32Array;
  contributions: Float32Array;
}

