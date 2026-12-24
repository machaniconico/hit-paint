import type { BlobPayload, PixelFrame } from '../types';

interface RasterImageCodecs {
  encodePng(frame: PixelFrame): Promise<BlobPayload>;
  decodeImage(buffer: ArrayBuffer, mime: string): Promise<PixelFrame>;
}

type RasterImageCodecLoader = () => RasterImageCodecs | Promise<RasterImageCodecs>;

let loadImageCodecs: RasterImageCodecLoader | undefined;

export function registerRasterImageCodecs(codecs: RasterImageCodecs): void {
  registerRasterImageCodecLoader(() => codecs);
}

export function registerRasterImageCodecLoader(load: RasterImageCodecLoader): void {
  loadImageCodecs = load;
}

export function getRasterImageCodecLoader(): RasterImageCodecLoader | undefined {
  return loadImageCodecs;
}
