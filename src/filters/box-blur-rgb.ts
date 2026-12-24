import { clampCoord, rgbIndex } from './pixel-utils';

type BoxBlurSource = Uint8ClampedArray | Float64Array;

export function boxBlurRgb(
  source: BoxBlurSource,
  width: number,
  height: number,
  radius: number,
  sourceStride: 3 | 4,
): Float64Array {
  const span = radius * 2 + 1;
  const horizontal = new Float64Array(width * height * 3);
  const blurred = new Float64Array(width * height * 3);

  for (let y = 0; y < height; y++) {
    const sourceRow = y * width;
    for (let channel = 0; channel < 3; channel++) {
      let sum = source[(sourceRow + 0) * sourceStride + channel] * (radius + 1);

      for (let offset = 1; offset <= radius; offset++) {
        const sx = clampCoord(offset, width - 1);
        sum += source[(sourceRow + sx) * sourceStride + channel];
      }

      for (let x = 0; x < width; x++) {
        horizontal[rgbIndex(x, y, width) + channel] = sum / span;

        if (x < width - 1) {
          const removeX = clampCoord(x - radius, width - 1);
          const addX = clampCoord(x + radius + 1, width - 1);
          sum += source[(sourceRow + addX) * sourceStride + channel]
            - source[(sourceRow + removeX) * sourceStride + channel];
        }
      }
    }
  }

  for (let x = 0; x < width; x++) {
    for (let channel = 0; channel < 3; channel++) {
      let sum = horizontal[rgbIndex(x, 0, width) + channel] * (radius + 1);

      for (let offset = 1; offset <= radius; offset++) {
        const sy = clampCoord(offset, height - 1);
        sum += horizontal[rgbIndex(x, sy, width) + channel];
      }

      for (let y = 0; y < height; y++) {
        blurred[rgbIndex(x, y, width) + channel] = sum / span;

        if (y < height - 1) {
          const removeY = clampCoord(y - radius, height - 1);
          const addY = clampCoord(y + radius + 1, height - 1);
          sum += horizontal[rgbIndex(x, addY, width) + channel] - horizontal[rgbIndex(x, removeY, width) + channel];
        }
      }
    }
  }

  return blurred;
}
