import type { BlobPayload, PickedFile } from '../types';

interface FileServices {
  downloadBlob(blob: BlobPayload, filename: string): void;
  downloadBytes(bytes: Uint8Array, type: string, filename: string): void;
  downloadText(text: string, type: string, filename: string): void;
}

export interface SizedFile {
  name: string;
  size: number;
  read(maxBytes: number): Promise<ArrayBuffer>;
}

interface FilePicker {
  pickFileHandle?(accept: string): Promise<SizedFile | null>;
  pickFile(accept: string): Promise<PickedFile | null>;
}

let fileServices: FileServices | undefined;
type FilePickerLoader = () => Promise<FilePicker>;
let filePicker: FilePicker | undefined;
let loadFilePicker: FilePickerLoader | undefined;

export function registerFileServices(services: FileServices): void {
  fileServices = services;
}

export function registerFilePicker(picker: FilePicker): void {
  filePicker = picker;
}

export function registerFilePickerLoader(loader: FilePickerLoader): void {
  filePicker = undefined;
  let pending: Promise<FilePicker> | undefined;
  loadFilePicker = () => pending ??= loader().then(
    (picker) => filePicker = picker,
    (error) => {
      pending = undefined;
      throw error;
    },
  );
}

export function preloadFilePicker(): void {
  void loadFilePicker?.().catch(() => {});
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

export function pickFile(accept: string): Promise<PickedFile | null> {
  // Keep input.click() in the user gesture once the picker is ready.
  if (filePicker) return filePicker.pickFile(accept);
  if (!loadFilePicker) return Promise.reject(new Error('ブラウザ専用です。'));
  return loadFilePicker().then((picker) => picker.pickFile(accept));
}

export async function pickFileHandle(accept: string): Promise<SizedFile | null> {
  const picker = filePicker ?? await loadFilePicker?.();
  if (!picker?.pickFileHandle) throw new Error('ファイルを選択できません。');
  return picker.pickFileHandle(accept);
}
