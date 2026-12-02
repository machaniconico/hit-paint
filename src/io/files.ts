import type { BlobPayload, PickedFile } from '../types';

interface FileServices {
  downloadBlob(blob: BlobPayload, filename: string): void;
  downloadBytes(bytes: Uint8Array, type: string, filename: string): void;
  downloadText(text: string, type: string, filename: string): void;
  pickFile(accept: string): Promise<PickedFile | null>;
}

let fileServices: FileServices | undefined;

export function registerFileServices(services: FileServices): void {
  fileServices = services;
}

function requireFileServices(): FileServices {
  if (!fileServices) throw new Error('ブラウザ専用です。');
  return fileServices;
}

export function downloadBlob(blob: BlobPayload, filename: string): void {
  requireFileServices().downloadBlob(blob, filename);
}

export function downloadBytes(bytes: Uint8Array, type: string, filename: string): void {
  requireFileServices().downloadBytes(bytes, type, filename);
}

export function downloadText(text: string, type: string, filename: string): void {
  requireFileServices().downloadText(text, type, filename);
}

export async function pickFile(accept: string): Promise<PickedFile | null> {
  return requireFileServices().pickFile(accept);
}
