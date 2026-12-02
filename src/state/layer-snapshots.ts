import type { Layer, LayerId } from '../types';
import type { TextLayerData } from '../text/text-layer';
import type { ShapeData } from '../vector/shape';
import { createVectorLayerData, type VectorLayerData } from '../vector/vector-layer';

export function cloneTextLayerData(data: TextLayerData): TextLayerData {
  return {
    ...data,
    color: { ...data.color },
    // US-4604: pathPoints は VectorPath か PathPoint[] のいずれか。参照共有を避け deep clone。
    pathPoints: data.pathPoints === undefined ? undefined : clonePathInput(data.pathPoints),
  };
}

/** TextLayerData.pathPoints (VectorPath | PathPoint[]) を deep clone する。 */
export function clonePathInput(input: NonNullable<TextLayerData['pathPoints']>): NonNullable<TextLayerData['pathPoints']> {
  if (Array.isArray(input)) return input.map((p) => ({ ...p }));
  return { points: input.points.map((p) => ({ ...p })), closed: input.closed };
}

export function cloneShapeData(data: ShapeData): ShapeData {
  return {
    ...data,
    style: {
      fill: data.style.fill ? { ...data.style.fill } : data.style.fill,
      stroke: data.style.stroke ? {
        color: { ...data.style.stroke.color },
        width: data.style.stroke.width,
      } : data.style.stroke,
    },
  };
}

export function cloneVectorLayerData(data: VectorLayerData): VectorLayerData {
  return createVectorLayerData(data);
}

export function cloneLayerSnapshot(layer: Layer): Layer {
  return {
    ...layer,
    pixels: layer.pixels?.slice(),
    mask: layer.mask?.slice(),
    textData: layer.textData ? cloneTextLayerData(layer.textData) : undefined,
    shapeData: layer.shapeData ? cloneShapeData(layer.shapeData) : undefined,
    vectorData: layer.vectorData ? cloneVectorLayerData(layer.vectorData) : undefined,
    children: layer.children ? [...layer.children] : undefined,
    adjustment: layer.adjustment ? { ...layer.adjustment, opts: layer.adjustment.opts ? { ...layer.adjustment.opts } : undefined } : undefined,
  };
}

export function cloneLayerSnapshots(layers: Layer[]): Layer[] {
  return layers.map(cloneLayerSnapshot);
}

export function validActiveLayerId(layers: Layer[], preferred: LayerId | null): LayerId | null {
  if (preferred && layers.some((layer) => layer.id === preferred)) return preferred;
  return layers[layers.length - 1]?.id ?? null;
}
