import { copyTextData } from '../domain/manga/japanese-options';
import type { Layer, LayerId, PaintDocument } from '../types';
import type { TextLayerData } from '../text/text-layer';
import type { ShapeData } from '../vector/shape';
import { createVectorLayerData, type VectorLayerData } from '../vector/vector-layer';

export function cloneTextLayerData(data: TextLayerData): TextLayerData {
  return {
    ...copyTextData(data),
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

export function pixelsEqual(a: Uint8ClampedArray | undefined, b: Uint8ClampedArray | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function metadataEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((value, index) => metadataEquals(value, b[index]));
  }
  const first = a as Record<string, unknown>;
  const second = b as Record<string, unknown>;
  const firstKeys = Object.keys(first).filter((key) => first[key] !== undefined);
  const secondKeys = Object.keys(second).filter((key) => second[key] !== undefined);
  return firstKeys.length === secondKeys.length && firstKeys.every((key) =>
    Object.prototype.hasOwnProperty.call(second, key) && metadataEquals(first[key], second[key]),
  );
}

export function layerContentEquals(a: Layer, b: Layer): boolean {
  const { pixels: pixelsA, mask: maskA, ...metadataA } = a;
  const { pixels: pixelsB, mask: maskB, ...metadataB } = b;
  return pixelsEqual(pixelsA, pixelsB) && pixelsEqual(maskA, maskB) && metadataEquals(metadataA, metadataB);
}

export function withLayerPatch(doc: PaintDocument, layer: Layer | undefined, patch: Partial<Layer>): PaintDocument {
  return { ...doc, layers: doc.layers.map((item) => item === layer ? { ...item, ...patch } : item) };
}
