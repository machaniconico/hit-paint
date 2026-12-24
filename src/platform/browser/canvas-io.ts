import type { PixelFrame } from '../../types';
import { cpuStageRenderPort, type PresentSurface } from '../../render/stage-port';
import { createCanvasImageData } from './image-data';

export async function encodePng(frame: PixelFrame): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = frame.width;
  canvas.height = frame.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('PNG エクスポート: 2D コンテキストを取得できませんでした。');
  }

  const surface: PresentSurface = {
    width: frame.width,
    height: frame.height,
    present(next) {
      ctx.putImageData(createCanvasImageData(next), 0, 0);
    },
  };
  cpuStageRenderPort.present(surface, frame);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('PNG エクスポート: Blob の生成に失敗しました。'));
    }, 'image/png');
  });
}

export async function decodeImage(buffer: ArrayBuffer, mime: string): Promise<PixelFrame> {
  if (typeof document === 'undefined' || typeof createImageBitmap === 'undefined') {
    throw new Error('画像のインポートはブラウザ環境でのみ使用できます。');
  }

  const blob = new Blob([buffer], { type: mime });
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    throw new Error(
      `画像のデコードに失敗しました (MIME: ${mime})。対応フォーマットか確認してください。`,
    );
  }

  try {
    const { width, height } = bitmap;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('画像インポート: 2D コンテキストを取得できませんでした。');
    }
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(0, 0, width, height);
  } finally {
    bitmap.close();
  }
}
