import { beforeEach, expect, it, vi } from 'vitest';
import type { PickedFile } from '../src/types';

let files: typeof import('../src/io/files');

beforeEach(async () => {
  vi.resetModules();
  files = await import('../src/io/files');
});

function mockPicker() {
  return {
    pickFile: vi.fn(async (_accept: string): Promise<PickedFile | null> => null),
  };
}

function deferredPicker() {
  const picker = mockPicker();
  let resolve!: (loaded: typeof picker) => void;
  const ready = new Promise<typeof picker>((done) => { resolve = done; });
  const loader = vi.fn(() => ready);
  files.registerFilePickerLoader(loader);
  return { loader, picker, finish: () => resolve(picker) };
}

it('waits for a shared loader before opening the file picker and caches the picker', async () => {
  const { loader, picker, finish } = deferredPicker();
  const picked = { name: 'drawing.png', buffer: new ArrayBuffer(0) };
  picker.pickFile.mockResolvedValueOnce(picked);
  const first = files.pickFile('image/png');
  const second = files.pickFile('image/jpeg');

  await Promise.resolve();
  expect(loader).toHaveBeenCalledTimes(1);
  expect(picker.pickFile).not.toHaveBeenCalled();

  finish();
  await expect(first).resolves.toEqual(picked);
  await expect(second).resolves.toBeNull();
  const third = files.pickFile('image/webp');
  expect(picker.pickFile.mock.calls).toEqual([['image/png'], ['image/jpeg'], ['image/webp']]);
  await expect(third).resolves.toBeNull();
  expect(loader).toHaveBeenCalledTimes(1);
});

it('opens a registered picker synchronously until a new loader replaces it', async () => {
  const picker = mockPicker();
  files.registerFilePicker(picker);
  const first = files.pickFile('image/png');
  expect(picker.pickFile).toHaveBeenCalledWith('image/png');
  await expect(first).resolves.toBeNull();

  const replacement = deferredPicker();
  const second = files.pickFile('image/jpeg');
  expect(replacement.loader).toHaveBeenCalledTimes(1);
  replacement.finish();
  await expect(second).resolves.toBeNull();
  expect(replacement.picker.pickFile).toHaveBeenCalledWith('image/jpeg');
});

it('preloads without opening a dialog and opens synchronously once ready', async () => {
  const picker = mockPicker();
  const ready = Promise.resolve(picker);
  files.registerFilePickerLoader(() => ready);
  files.preloadFilePicker();
  await ready;
  expect(picker.pickFile).not.toHaveBeenCalled();

  const result = files.pickFile('image/png');
  expect(picker.pickFile).toHaveBeenCalledWith('image/png');
  await expect(result).resolves.toBeNull();
});

it('retries the loader after a rejected import', async () => {
  const picker = mockPicker();
  const loader = vi.fn(async () => picker).mockRejectedValueOnce(new Error('404'));
  files.registerFilePickerLoader(loader);

  await expect(files.pickFile('image/png')).rejects.toThrow('404');
  await expect(files.pickFile('image/png')).resolves.toBeNull();
  expect(loader).toHaveBeenCalledTimes(2);
  expect(picker.pickFile).toHaveBeenCalledTimes(1);
});

it('reports an unconfigured file service', async () => {
  await expect(files.pickFile('image/png')).rejects.toThrow('ブラウザ専用です。');
  expect(() => files.downloadBlob(new Blob(), 'image.png')).toThrow('ブラウザ専用です。');
  expect(() => files.downloadBytes(new Uint8Array(), 'image/gif', 'image.gif')).toThrow('ブラウザ専用です。');
  expect(() => files.downloadText('text', 'text/plain', 'note.txt')).toThrow('ブラウザ専用です。');
});

it('runs every download synchronously without loading the picker', () => {
  const { loader } = deferredPicker();
  const services = { downloadBlob: vi.fn(), downloadBytes: vi.fn(), downloadText: vi.fn() };
  files.registerFileServices(services);
  const blob = new Blob(['picture']);
  const bytes = new Uint8Array([1, 2]);
  files.downloadBlob(blob, 'picture.png');
  files.downloadText('text', 'text/plain', 'note.txt');
  files.downloadBytes(bytes, 'image/gif', 'animation.gif');
  expect(services.downloadBlob).toHaveBeenCalledWith(blob, 'picture.png');
  expect(services.downloadText).toHaveBeenCalledWith('text', 'text/plain', 'note.txt');
  expect(services.downloadBytes).toHaveBeenCalledWith(bytes, 'image/gif', 'animation.gif');
  expect(loader).not.toHaveBeenCalled();
});

it('propagates download failures to the save caller immediately', () => {
  files.registerFileServices({
    downloadBlob: vi.fn(),
    downloadBytes: vi.fn(),
    downloadText() { throw new Error('save failed'); },
  });
  expect(() => files.downloadText('text', 'text/plain', 'note.txt')).toThrow('save failed');
});
