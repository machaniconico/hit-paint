import type { PixelFrame } from '../../types';

export function createCanvasImageData(frame: PixelFrame): ImageData {
  return new ImageData(frame.data, frame.width, frame.height, { colorSpace: frame.colorSpace });
}
