import { copyTextData } from './manga/japanese-options';
import type { Layer, ShapeData, TextLayerData, VectorLayerData } from '../types';
import { rasterizeTextLayer } from '../text/text-layer';
import { rasterizeShape } from '../vector/shape';
import { rasterizeVectorLayer } from '../vector/vector-layer';
import { uid } from '../core/document';

export function createTextLayer(
  width: number,
  height: number,
  data: TextLayerData,
  name = 'テキスト',
): Layer {
  return {
    id: uid('text'),
    name,
    kind: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    clipping: false,
    pixels: rasterizeTextLayer(data, width, height),
    textData: copyTextData(data),
  };
}

export function createShapeLayer(
  width: number,
  height: number,
  data: ShapeData,
  name = 'シェイプ',
): Layer {
  return {
    id: uid('shape'),
    name,
    kind: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    clipping: false,
    pixels: rasterizeShape(data, width, height),
    shapeData: data,
  };
}

export function createVectorLayer(
  width: number,
  height: number,
  data: VectorLayerData,
  name = 'ベクター',
): Layer {
  return {
    id: uid('vector'),
    name,
    kind: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    clipping: false,
    pixels: rasterizeVectorLayer(data, width, height),
    vectorData: data,
  };
}
