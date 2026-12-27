import { existsSync } from 'node:fs';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import tauriConfig from '../../src-tauri/tauri.conf.json';
import { createMemoryAtomicStorage, saveHitbookAtomic } from '../../src/io/opfs-storage';
import * as browserStorage from '../../src/platform/browser/opfs-hitbook';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';
import { createDocument } from '../../src/core/document';
import { deserializePaintBook, serializePaintBook } from '../../src/io/book';
import { exportPSD } from '../../src/io/psd';
import {
  clearCurrentFile,
  clearRecentFiles,
  getCurrentFileFormat,
  getCurrentFilePath,
  getRecentFiles,
  handleDroppedFiles,
  isDocumentDirty,
  markClean,
  markDocumentSaved,
  openRecentFileEntry,
  recordRecentFile,
  resetDesktopSessionForTest,
  saveCurrentDocumentOverwrite,
  setActiveFile,
  setCurrentFile,
  type RecentFileEntry,
} from '../../src/ui/desktop-session';
import { fileExistsNative } from '../../src/platform/browser/tauri-bridge';
import { useStore } from '../../src/state/store';
import { FileMenus } from '../../src/ui/FileMenus';
import { StudioShell } from '../../src/ui/StudioShell';

const pickFileMock = vi.hoisted(() => vi.fn());
const downloadBlobMock = vi.hoisted(() => vi.fn());
const importImageFileMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/io/files', async (original) => ({
  ...(await original<typeof import('../../src/io/files')>()),
  downloadBlob: downloadBlobMock,
  pickFile: pickFileMock,
}));

vi.mock('../../src/io/png', async (original) => ({
  ...(await original<typeof import('../../src/io/png')>()),
  importImageFile: importImageFileMock,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type TauriWindow = { __TAURI_INTERNALS__?: { invoke: Invoke } };
type ToastDetail = { message: string; tone: string };

function installTauri(invoke: Invoke): void {
  (window as unknown as TauriWindow).__TAURI_INTERNALS__ = { invoke };
}

function removeTauri(): void {
  delete (window as unknown as TauriWindow).__TAURI_INTERNALS__;
}

let toastCleanups: (() => void)[] = [];

function captureToasts(): ToastDetail[] {
  const seen: ToastDetail[] = [];
  const listener = (event: Event) => {
    event.preventDefault();
    seen.push((event as CustomEvent<ToastDetail>).detail);
  };
  window.addEventListener('hit:toast', listener);
  toastCleanups.push(() => window.removeEventListener('hit:toast', listener));
  return seen;
}

function bytesOf(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

function fakeFile(name: string, bytes: ArrayBuffer | Uint8Array): File {
  const buffer = bytes instanceof Uint8Array ? bytes.slice().buffer as ArrayBuffer : bytes;
  return {
    name,
    size: buffer.byteLength,
    arrayBuffer: async () => buffer,
  } as unknown as File;
}

const flush = (ms = 0) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const projectsDir = '/home/user/HITPaintProjects';
const discardWarning: ToastDetail = {
  message: '未保存の変更があります。破棄して開くにはもう一度同じ操作を行ってください',
  tone: 'warn',
};

function mockNativeSaves(existing: string[] = []) {
  const saved: string[] = [];
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'get_default_projects_dir') return projectsDir;
    if (cmd === 'file_exists') return existing.includes(String(args?.path)) || saved.includes(String(args?.path));
    if (cmd === 'save_binary_file') {
      saved.push(String(args?.path));
      return (args?.bytes as number[]).length;
    }
    return null;
  });
  installTauri(invoke);
  captureToasts();
  return { invoke, saved };
}

function pressCtrlS(): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
  act(() => { window.dispatchEvent(event); });
  return event;
}

function beforeUnloadIsBlocked(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  act(() => { window.dispatchEvent(event); });
  return event.defaultPrevented;
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  removeTauri();
  useStore.getState().newDocument(64, 64, 'desk');
  resetDesktopSessionForTest();
  downloadBlobMock.mockReset();
  pickFileMock.mockReset();
  importImageFileMock.mockReset();
  toastCleanups = [];
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  toastCleanups.forEach((cleanup) => cleanup());
  toastCleanups = [];
  removeTauri();
  clearRecentFiles();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('desktop session recent files and dirty tracking', () => {
  it('keeps the desktop session in the UI layer', () => {
    expect(existsSync('src/ui/desktop-session.ts')).toBe(true);
    expect(existsSync('src/platform/browser/desktop-session.ts')).toBe(false);
  });

  it('records, deduplicates, caps at 10 and clears recent files', () => {
    const entries: RecentFileEntry[] = [];
    for (let i = 0; i < 12; i += 1) {
      const entry = { name: `book${i}.hitbook`, path: `/tmp/book${i}.hitbook`, format: 'hitbook', openedAt: i };
      recordRecentFile(entry);
      entries.push(entry);
    }
    expect(getRecentFiles()).toHaveLength(10);
    expect(getRecentFiles()[0].name).toBe('book11.hitbook');
    expect(getRecentFiles()[9].name).toBe('book2.hitbook');

    recordRecentFile({ name: 'renamed.hitbook', path: '/tmp/book5.hitbook', format: 'hitbook', openedAt: 100 });
    const deduped = getRecentFiles();
    expect(deduped.filter((entry) => entry.path === '/tmp/book5.hitbook')).toHaveLength(1);
    expect(deduped[0]).toMatchObject({ name: 'renamed.hitbook', path: '/tmp/book5.hitbook', openedAt: 100 });

    recordRecentFile({ name: 'clip.clip', format: 'clip', openedAt: 1 });
    recordRecentFile({ name: 'clip.clip', format: 'clip', openedAt: 2 });
    expect(getRecentFiles().filter((entry) => entry.name === 'clip.clip')).toHaveLength(1);
    expect(getRecentFiles()[0]).toMatchObject({ name: 'clip.clip', openedAt: 2 });

    clearRecentFiles();
    expect(getRecentFiles()).toEqual([]);
  });

  it('survives storage errors and malformed stored data', () => {
    localStorage.setItem('hitpaint.recentFiles.v1', '{broken');
    expect(getRecentFiles()).toEqual([]);

    localStorage.setItem('hitpaint.recentFiles.v1', JSON.stringify([{ nope: true }, 'x', {
      name: 'ok.json', format: 'json', openedAt: 5,
    }]));
    expect(getRecentFiles()).toEqual([{ name: 'ok.json', format: 'json', openedAt: 5 }]);

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    expect(() => recordRecentFile({ name: 'fallback.json', format: 'json', openedAt: 7 })).not.toThrow();
    expect(getRecentFiles()[0]).toMatchObject({ name: 'fallback.json', openedAt: 7 });

    vi.restoreAllMocks();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('private'); });
    expect(() => getRecentFiles()).not.toThrow();
    vi.restoreAllMocks();
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('private'); });
    expect(() => clearRecentFiles()).not.toThrow();
  });

  it('tracks dirty state against saved revisions and active file metadata', () => {
    useStore.setState({ rev: 3 });
    markDocumentSaved(3);
    expect(isDocumentDirty()).toBe(false);
    expect(isDocumentDirty(3)).toBe(false);
    expect(isDocumentDirty(4)).toBe(true);
    expect(isDocumentDirty(0)).toBe(false);

    setCurrentFile('/tmp/page.hitbook');
    expect(getCurrentFilePath()).toBe('/tmp/page.hitbook');
    expect(getCurrentFileFormat()).toBe('hitbook');
    expect(isDocumentDirty(useStore.getState().rev)).toBe(false);

    setActiveFile('/tmp/page.psd');
    expect(getCurrentFilePath()).toBe('/tmp/page.psd');
    expect(getCurrentFileFormat()).toBe('psd');

    markClean(8);
    expect(isDocumentDirty(8)).toBe(false);
    clearCurrentFile();
    expect(getCurrentFilePath()).toBeNull();
    expect(getCurrentFileFormat()).toBeNull();
  });
});

describe('Tauri overwrite save and browser fallback', () => {
  it.each(['Open', 'Open Book', 'New Document'])('does not overwrite A after %s and Ctrl+S', async (action) => {
    const { saved } = mockNativeSaves();
    await act(async () => { root.render(createElement(FileMenus)); });
    await flush();
    const original = useStore.getState();
    const originalPath = `${projectsDir}/desk.hitpaint-book.json`;
    expect(pressCtrlS().defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(getCurrentFilePath()).toBe(originalPath));
    if (action === 'New Document') {
      act(() => useStore.getState().newDocument(8, 8, 'replacement'));
    } else {
      // Opening an external copy can retain both persisted IDs.
      const doc = { ...original.doc, name: 'replacement' };
      const json = serializePaintBook({ ...original.project, name: doc.name, pages: [doc] });
      if (action === 'Open') {
        pickFileMock.mockResolvedValue({ name: 'replacement.json', buffer: bytesOf(json) });
        act(() => { Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.startsWith('開く'))!.click(); });
      } else {
        const input = host.querySelector<HTMLInputElement>('[aria-label="作品を開く"]')!;
        Object.defineProperty(input, 'files', { value: [{ text: async () => json }] });
        act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
      }
      await vi.waitFor(() => expect(useStore.getState().doc.name).toBe('replacement'));
      await flush();
    }
    expect(getCurrentFilePath()).toBeNull();
    pressCtrlS();
    await vi.waitFor(() => expect(saved).toEqual([originalPath, `${projectsDir}/replacement.hitpaint-book.json`]));
  });

  it.each(['psd', 'clip', 'json'])('clears a single-page .%s path when the active page changes', (format) => {
    const firstId = useStore.getState().doc.id;
    useStore.getState().addPage({ name: 'second' });
    const bookId = useStore.getState().project.id;
    setCurrentFile(`/tmp/page.${format}`);
    expect(useStore.getState().selectPage(firstId)).toBe(true);
    expect(useStore.getState().project.id).toBe(bookId);
    expect(getCurrentFilePath()).toBeNull();
    expect(getCurrentFileFormat()).toBeNull();
  });

  it.each(['hitbook', 'hitpaint-book.json'])('retains a book .%s path across page switches', (extension) => {
    const path = `/tmp/book.${extension}`;
    setCurrentFile(path);
    useStore.getState().addPage();
    expect(getCurrentFilePath()).toBe(path);
  });

  it.each(['psd', 'clip', 'json'])('saves both pages as a book after expanding a bound .%s', async (format) => {
    const path = `/tmp/a.${format}`;
    const { invoke, saved } = mockNativeSaves([path]);
    const { doc, addPage, addLayer, selectPage } = useStore.getState();
    setCurrentFile(path);
    const secondId = addPage({ name: 'second' });
    const originalLayerCount = useStore.getState().doc.layers.length;
    addLayer();
    const editedLayerId = useStore.getState().doc.activeLayerId;
    expect(selectPage(doc.id)).toBe(true);
    expect(isDocumentDirty()).toBe(true);

    expect(await saveCurrentDocumentOverwrite()).toBe(true);

    const bookPath = `${projectsDir}/desk.hitpaint-book.json`;
    expect(saved).toEqual([bookPath]);
    const write = invoke.mock.calls.find(([cmd]) => cmd === 'save_binary_file')![1]!;
    const book = deserializePaintBook(new TextDecoder().decode(new Uint8Array(write.bytes as number[])));
    expect(book.activePageId).toBe(doc.id);
    expect(book.pages.map(({ id }) => id)).toEqual([doc.id, secondId]);
    expect(book.pages[1].layers).toHaveLength(originalLayerCount + 1);
    expect(book.pages[1].layers.map(({ id }) => id)).toContain(editedLayerId);
    expect(getCurrentFilePath()).toBe(bookPath);
    expect(isDocumentDirty()).toBe(false);
  });

  it.each([
    ['../../outside\\escape<>:"|?*\u0000\u001f', '-outside-escape-'],
    ['  ... . ', 'untitled'],
    ['CON', '_CON'],
    ['NUL', '_NUL'],
    ['com1.sketch', '_com1.sketch'],
    ['con .a', '_con .a'],
    ['LPT² .a', '_LPT² .a'],
    ['con' + ' '.repeat(100) + 'draft', '_con'],
    [`con .${'a'.repeat(120)}`, `_con .${'a'.repeat(94)}`],
  ])('sanitizes the first-save base name %j', async (name, safeName) => {
    const { invoke, saved } = mockNativeSaves();
    useStore.getState().newDocument(8, 8, name);
    expect(await saveCurrentDocumentOverwrite()).toBe(true);
    const expected = `${projectsDir}/${safeName}.hitpaint-book.json`;
    expect(saved).toEqual([expected]);
    expect(invoke).toHaveBeenCalledWith('file_exists', { path: expected });
  });

  it('finds the first free suffix and then overwrites only that file', async () => {
    const paths = ['', '-2', '-3'].map((suffix) => `${projectsDir}/desk${suffix}.hitpaint-book.json`);
    const { invoke, saved } = mockNativeSaves(paths.slice(0, 2));
    expect(await saveCurrentDocumentOverwrite()).toBe(true);
    expect(await saveCurrentDocumentOverwrite()).toBe(true);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'file_exists')).toEqual(
      paths.map((path) => ['file_exists', { path }]),
    );
    expect(saved).toEqual([paths[2], paths[2]]);
    expect(getCurrentFilePath()).toBe(paths[2]);
  });

  it('fails without writing when all first-save candidates are occupied', async () => {
    const toasts = captureToasts();
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'get_default_projects_dir') return projectsDir;
      if (cmd === 'file_exists') return true;
      throw new Error(`Unexpected command: ${cmd}`);
    });
    installTauri(invoke);
    useStore.getState().addPage();
    expect(await saveCurrentDocumentOverwrite()).toBe(false);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'file_exists')).toHaveLength(1000);
    expect(invoke).not.toHaveBeenCalledWith('save_binary_file', expect.anything());
    expect(isDocumentDirty()).toBe(true);
    expect(getCurrentFilePath()).toBeNull();
    expect(toasts[0].tone).toBe('error');
  });

  it('overwrites an active .hitbook path with a native hitbook archive', async () => {
    const saved: { path: string; bytes: number[] }[] = [];
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'save_binary_file') {
        const record = { path: String(args?.path), bytes: args?.bytes as number[] };
        saved.push(record);
        return record.bytes.length;
      }
      return null;
    });
    installTauri(invoke);
    const toasts = captureToasts();
    useStore.setState({ rev: 11 });
    setCurrentFile('/tmp/book.hitbook');

    await saveCurrentDocumentOverwrite();

    expect(saved).toHaveLength(1);
    expect(saved[0].path).toBe('/tmp/book.hitbook');
    expect(saved[0].bytes.slice(0, 4)).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(isDocumentDirty(11)).toBe(false);
    expect(toasts.some((toast) => toast.message.includes('上書き保存しました'))).toBe(true);
  });

  it('overwrites an active .json path with UTF-8 book JSON', async () => {
    captureToasts();
    const saved: { path: string; bytes: number[] }[] = [];
    installTauri(vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'save_binary_file') {
        saved.push({ path: String(args?.path), bytes: args?.bytes as number[] });
        return (args?.bytes as number[]).length;
      }
      return null;
    }));
    useStore.setState({ rev: 5 });
    setCurrentFile('/tmp/book.json');

    await saveCurrentDocumentOverwrite();

    expect(saved).toHaveLength(1);
    expect(saved[0].path).toBe('/tmp/book.json');
    const parsed = JSON.parse(new TextDecoder().decode(new Uint8Array(saved[0].bytes))) as { version?: number; name?: string };
    expect(parsed.version).toBe(2);
    expect(parsed.name).toBe(useStore.getState().project.name);
    expect(isDocumentDirty(5)).toBe(false);
  });

  it('falls back to the default projects directory and records the new path', async () => {
    captureToasts();
    const saved: string[] = [];
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_default_projects_dir') return '/home/user/HITPaintProjects';
      if (cmd === 'save_binary_file') {
        saved.push(String(args?.path));
        return (args?.bytes as number[]).length;
      }
      return null;
    });
    installTauri(invoke);
    clearCurrentFile();
    useStore.setState({ rev: 6 });

    await saveCurrentDocumentOverwrite();

    const expectedPath = '/home/user/HITPaintProjects/desk.hitpaint-book.json';
    expect(saved).toEqual([expectedPath]);
    expect(getCurrentFilePath()).toBe(expectedPath);
    expect(getCurrentFileFormat()).toBe('json');
    expect(getRecentFiles()[0]).toMatchObject({
      name: 'desk.hitpaint-book.json', path: expectedPath, format: 'json',
    });
    expect(isDocumentDirty(6)).toBe(false);
  });

  it('downloads the book JSON and marks clean in a browser', async () => {
    const toasts = captureToasts();
    const state = useStore.getState();
    useStore.setState({ project: { ...state.project, name: 'BrowserBook' }, rev: 9 });
    setCurrentFile(null);

    await saveCurrentDocumentOverwrite();

    expect(downloadBlobMock).toHaveBeenCalledTimes(1);
    const [blob, filename] = downloadBlobMock.mock.calls[0] as [Blob, string];
    expect(filename).toBe('BrowserBook.hitpaint-book.json');
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('application/json');
    expect(blob.size).toBeGreaterThan(0);
    expect(isDocumentDirty(9)).toBe(false);
    expect(toasts.some((toast) => toast.message === '作品を保存しました')).toBe(true);
  });

  it('reports save failures and keeps the document dirty', async () => {
    installTauri(vi.fn(async (cmd: string) => {
      if (cmd === 'save_binary_file') throw new Error('disk full');
      return null;
    }));
    const toasts = captureToasts();
    setCurrentFile('/tmp/broken.json');
    useStore.setState({ rev: 12 });

    const ok = await saveCurrentDocumentOverwrite();

    expect(ok).toBe(false);
    expect(isDocumentDirty(12)).toBe(true);
    expect(toasts[0]).toMatchObject({
      message: '上書き保存に失敗しました: disk full', tone: 'error',
    });
  });
});

describe('open recent files and dropped files', () => {
  it('uses the native path extension for a recent file and for subsequent overwrites', async () => {
    const path = 'C:\\Paint\\a.PSD';
    const documentBytes = Array.from(new Uint8Array(exportPSD(createDocument(2, 2, 'a'))));
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'read_binary_file') return documentBytes;
      if (cmd === 'save_binary_file') return (args?.bytes as number[]).length;
      return null;
    });
    installTauri(invoke);
    captureToasts();
    localStorage.setItem('hitpaint.recentFiles.v1', JSON.stringify([
      { name: 'mislabelled.json', path, format: 'json', openedAt: 1 },
    ]));

    expect(await openRecentFileEntry(getRecentFiles()[0])).toBe(true);
    expect(getCurrentFilePath()).toBe(path);
    expect(getCurrentFileFormat()).toBe('psd');
    expect(getRecentFiles()[0].format).toBe('psd');
    expect(await saveCurrentDocumentOverwrite()).toBe(true);
    const overwrite = invoke.mock.calls.find(([cmd]) => cmd === 'save_binary_file')![1]!;
    expect(overwrite.path).toBe(path);
    expect((overwrite.bytes as number[]).slice(0, 4)).toEqual([56, 66, 80, 83]); // 8BPS

    setCurrentFile('/tmp/image.png');
    expect(getCurrentFilePath()).toBeNull();
    expect(getCurrentFileFormat()).toBeNull();
  });

  it.each(['recent', 'drop'])('lets the later %s open win when the earlier decoder finishes last', async (source) => {
    const slowDecode = deferred<{ doc: ReturnType<typeof createDocument>; warnings: string[] }>();
    importImageFileMock.mockReturnValueOnce(slowDecode.promise);
    installTauri(vi.fn(async (cmd: string) => cmd === 'read_binary_file' ? [1] : null));
    captureToasts();
    const first = source === 'recent'
      ? openRecentFileEntry({ name: 'slow.png', path: '/tmp/slow.png', format: 'png', openedAt: 1 })
      : handleDroppedFiles([fakeFile('slow.png', new Uint8Array([1]))]);
    await vi.waitFor(() => expect(importImageFileMock).toHaveBeenCalledOnce());

    const fast = bytesOf(useStore.getState().saveBookJson());
    if (source === 'recent') {
      const original = useStore.getState().project;
      const json = serializePaintBook({ ...original, name: 'Fast Book' });
      installTauri(vi.fn(async () => Array.from(new Uint8Array(bytesOf(json)))));
      expect(await openRecentFileEntry({ name: 'fast.json', path: '/tmp/fast.json', format: 'json', openedAt: 2 })).toBe(true);
    } else {
      expect(await handleDroppedFiles([fakeFile('fast.json', fast)])).toBe(true);
    }
    useStore.setState(({ project }) => ({ project: { ...project, name: 'Edited after the fast open' } }));
    const editedProject = useStore.getState().project;
    slowDecode.resolve({ doc: createDocument(2, 2, 'stale'), warnings: [] });

    expect(await first).toBe(false);
    expect(useStore.getState().project).toBe(editedProject);
    expect(getCurrentFilePath()).toBe(source === 'recent' ? '/tmp/fast.json' : null);
    expect(getRecentFiles().map(({ name }) => name)).toEqual(['fast.json']);
    expect(isDocumentDirty()).toBe(true);
  });

  it('opens a recent Tauri file via read_binary_file and updates active state', async () => {
    const state = useStore.getState();
    useStore.setState({ project: { ...state.project, name: 'RecentBook' } });
    const json = useStore.getState().saveBookJson();
    useStore.getState().newDocument(32, 32, 'scratch');
    markDocumentSaved();
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'read_binary_file') return Array.from(new TextEncoder().encode(json));
      return null;
    });
    installTauri(invoke);

    const ok = await openRecentFileEntry({
      name: 'recent.json', path: '/tmp/recent.json', format: 'json', openedAt: 1,
    });

    expect(ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith('read_binary_file', { path: '/tmp/recent.json' });
    expect(useStore.getState().project.name).toBe('RecentBook');
    expect(getCurrentFilePath()).toBe('/tmp/recent.json');
    expect(getCurrentFileFormat()).toBe('json');
    expect(isDocumentDirty(useStore.getState().rev)).toBe(false);
  });

  it('opens a recent Tauri file only after retrying it within eight seconds when dirty', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const { project: savedProject } = useStore.getState();
    const bytes = new TextEncoder().encode(serializePaintBook({ ...savedProject, name: 'RecentBook' }));
    const invoke = vi.fn(async () => Array.from(bytes));
    installTauri(invoke);
    const toasts = captureToasts();
    setCurrentFile('/tmp/current.hitbook');
    useStore.getState().addLayer();
    const { project } = useStore.getState();
    const entry: RecentFileEntry = {
      name: 'recent.json', path: '/tmp/recent.json', format: 'json', openedAt: 1,
    };

    expect(await openRecentFileEntry(entry)).toBe(false);
    expect(toasts).toEqual([discardWarning]);
    expect(invoke).not.toHaveBeenCalled();
    expect(useStore.getState().project).toBe(project);
    expect(getCurrentFilePath()).toBe('/tmp/current.hitbook');
    expect(isDocumentDirty()).toBe(true);

    clock.mockReturnValue(9000);
    expect(await openRecentFileEntry(entry)).toBe(true);
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith('read_binary_file', { path: entry.path });
    expect(useStore.getState().project.name).toBe('RecentBook');
    expect(getCurrentFilePath()).toBe(entry.path);
    expect(isDocumentDirty()).toBe(false);
    expect(toasts).toEqual([discardWarning]);
  });

  it('asks browser users to use Ctrl+O or drag-and-drop for recent entries without native access', async () => {
    const toasts = captureToasts();
    const ok = await openRecentFileEntry({
      name: 'recent.json', path: '/tmp/recent.json', format: 'json', openedAt: 1,
    });
    expect(ok).toBe(false);
    expect(toasts[0].message).toContain('Ctrl+O');
    expect(toasts[0].message).toContain('ドラッグ');
  });

  it('loads a dropped .json file into the store and records it', async () => {
    const state = useStore.getState();
    useStore.setState({ project: { ...state.project, name: 'DroppedBook' } });
    const json = useStore.getState().saveBookJson();
    useStore.getState().newDocument(16, 16, 'before-drop');
    markDocumentSaved();
    const toasts = captureToasts();

    const ok = await handleDroppedFiles([fakeFile('dropped.json', bytesOf(json))]);

    expect(ok).toBe(true);
    expect(useStore.getState().project.name).toBe('DroppedBook');
    expect(getRecentFiles()[0]).toMatchObject({ name: 'dropped.json', format: 'json' });
    expect(isDocumentDirty(useStore.getState().rev)).toBe(false);
    expect(toasts.some((toast) => toast.message.includes('読み込みました'))).toBe(true);
  });

  it('loads a dropped .png image through the image importer', async () => {
    importImageFileMock.mockResolvedValue({
      doc: createDocument(2, 2, 'from-png'),
      warnings: [],
    });
    const toasts = captureToasts();

    const ok = await handleDroppedFiles([fakeFile('art.png', new Uint8Array([1, 2, 3]))]);

    expect(ok).toBe(true);
    expect(importImageFileMock).toHaveBeenCalledTimes(1);
    expect(useStore.getState().doc.name).toBe('from-png');
    expect(getRecentFiles()[0]).toMatchObject({ name: 'art.png', format: 'png' });
    expect(toasts.some((toast) => toast.message.includes('art.png'))).toBe(true);
  });

  it('opens the same dropped file on the second attempt within eight seconds when dirty', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    importImageFileMock.mockResolvedValue({ doc: createDocument(2, 2, 'from-ref'), warnings: [] });
    const toasts = captureToasts();
    setCurrentFile('/tmp/current.hitbook');
    useStore.getState().addLayer();
    const { project } = useStore.getState();
    const file = fakeFile('ref.png', new Uint8Array([1, 2, 3]));

    expect(await handleDroppedFiles([file])).toBe(false);
    expect(toasts).toEqual([discardWarning]);
    expect(importImageFileMock).not.toHaveBeenCalled();
    expect(useStore.getState().project).toBe(project);
    expect(getCurrentFilePath()).toBe('/tmp/current.hitbook');
    expect(isDocumentDirty()).toBe(true);

    clock.mockReturnValue(8999);
    expect(await handleDroppedFiles([file])).toBe(true);
    expect(importImageFileMock).toHaveBeenCalledOnce();
    expect(useStore.getState().doc.name).toBe('from-ref');
    expect(isDocumentDirty()).toBe(false);
  });

  it('requires a fresh drop warning after expiry, a size mismatch, or saving', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const toasts = captureToasts();
    useStore.getState().addLayer();
    const first = fakeFile('ref.png', new Uint8Array([1, 2, 3]));
    const second = fakeFile('ref.png', new Uint8Array([1, 2]));

    expect(await handleDroppedFiles([first])).toBe(false);
    clock.mockReturnValue(9001);
    expect(await handleDroppedFiles([first])).toBe(false);
    expect(await handleDroppedFiles([second])).toBe(false);
    markDocumentSaved();
    useStore.getState().addLayer();
    expect(await handleDroppedFiles([second])).toBe(false);
    expect(toasts).toEqual(Array(4).fill(discardWarning));
    expect(importImageFileMock).not.toHaveBeenCalled();
    expect(isDocumentDirty()).toBe(true);
  });

  it.each(['drop', 'recent'])('imports a .sut brush preset via %s on the first try and preserves dirty changes', async (source) => {
    const original = useStore.getState().importSutBrush;
    const importer = vi.fn(async (_bytes: Uint8Array): Promise<void> => {});
    setCurrentFile('/tmp/current.hitbook');
    useStore.getState().addLayer();
    const book = useStore.getState().project;
    useStore.setState({ importSutBrush: importer });
    try {
      const toasts = captureToasts();
      const bytes = new Uint8Array([4, 5, 6]);
      installTauri(vi.fn(async () => Array.from(bytes)));
      const ok = source === 'drop'
        ? await handleDroppedFiles([fakeFile('pen.sut', bytes)])
        : await openRecentFileEntry({ name: 'pen.sut', path: '/tmp/pen.sut', format: 'json', openedAt: 1 });
      expect(ok).toBe(true);
      expect(importer).toHaveBeenCalledTimes(1);
      expect(Array.from(importer.mock.calls[0][0])).toEqual([4, 5, 6]);
      expect(getRecentFiles()[0]).toMatchObject({ name: 'pen.sut', format: 'sut' });
      expect(toasts).toEqual([{ message: 'ブラシを読み込みました: pen.sut', tone: 'info' }]);
      expect(getCurrentFilePath()).toBe('/tmp/current.hitbook');
      expect(useStore.getState().project).toBe(book);
      expect(isDocumentDirty()).toBe(true);
    } finally {
      useStore.setState({ importSutBrush: original });
    }
  });

  it('warns about unsupported dropped files without changing the document', async () => {
    const before = useStore.getState().doc;
    const toasts = captureToasts();
    const ok = await handleDroppedFiles([fakeFile('notes.txt', bytesOf('hello'))]);
    expect(ok).toBe(false);
    expect(useStore.getState().doc).toBe(before);
    expect(getRecentFiles()).toEqual([]);
    expect(toasts[0]).toMatchObject({ tone: 'warn' });
    expect(toasts[0].message).toContain('対応していない');
  });
});

describe('native file_exists bridge and desktop UI wiring', () => {
  it('lets the main WebView handle HTML file drops', () => {
    expect(tauriConfig.app.windows[0].dragDropEnabled).toBe(false);
  });

  it('marks saved selection additions and deletions dirty without a revision change', () => {
    useStore.getState().selectAllArea();
    markDocumentSaved();
    const { rev } = useStore.getState();
    act(() => root.render(createElement(StudioShell, null, createElement('main'))));
    expect(beforeUnloadIsBlocked()).toBe(false);

    act(() => { useStore.getState().saveSelection('outline'); });
    expect(useStore.getState().rev).toBe(rev);
    expect(isDocumentDirty()).toBe(true);
    expect(beforeUnloadIsBlocked()).toBe(true);

    markDocumentSaved();
    expect(isDocumentDirty()).toBe(false);
    const [selection] = useStore.getState().doc.savedSelections!;
    act(() => { useStore.getState().deleteSavedSelection(selection.id); });
    expect(useStore.getState().rev).toBe(rev);
    expect(isDocumentDirty()).toBe(true);
    expect(beforeUnloadIsBlocked()).toBe(true);
  });

  it('marks a saved selection replacement dirty without a revision change', () => {
    const { selectAllArea, selectRect, saveSelection } = useStore.getState();
    selectAllArea();
    saveSelection('outline');
    const { doc, rev } = useStore.getState();
    const [outline] = doc.savedSelections!;
    markDocumentSaved();

    selectRect({ x: 1, y: 1, w: 4, h: 4 }, 'replace');
    expect(isDocumentDirty()).toBe(false);
    saveSelection('outline', outline.id, 'replace');

    expect(useStore.getState().rev).toBe(rev);
    expect(isDocumentDirty()).toBe(true);
  });

  it('unbinds the desktop file when restoring a browser snapshot with the same project ID', async () => {
    const { project } = useStore.getState();
    const storage = createMemoryAtomicStorage();
    await saveHitbookAtomic(project, 1, storage);
    vi.spyOn(browserStorage, 'openBrowserHitbookStorage').mockResolvedValue({
      ...storage,
      list: async () => [{ id: project.id, name: project.name, revision: 1 }],
    });
    useStore.getState().addPage();
    const path = `${projectsDir}/desk.hitpaint-book.json`;
    setCurrentFile(path);
    act(() => root.render(createElement(ExStudioDock)));
    const click = async (label: string) => {
      const button = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === label)!;
      await act(async () => { button.click(); });
    };
    await click('作品/コマ');
    await click('ブラウザー保存を一覧表示');
    expect(getCurrentFilePath()).toBe(path);
    await click('選んだ作品を開く');
    expect(useStore.getState().project.id).toBe(project.id);
    expect(useStore.getState().project.pages).toHaveLength(1);
    expect(getCurrentFilePath()).toBeNull();

    const { saved } = mockNativeSaves([path]);
    expect(await saveCurrentDocumentOverwrite()).toBe(true);
    expect(saved).toEqual([`${projectsDir}/desk-2.hitpaint-book.json`]);
  });

  it('blocks unload immediately after book-only changes', () => {
    const firstPageId = useStore.getState().doc.id;
    useStore.getState().addPage();
    markDocumentSaved();
    act(() => root.render(createElement(StudioShell, null, createElement('main'))));
    expect(beforeUnloadIsBlocked()).toBe(false);

    const { rev } = useStore.getState();
    act(() => { expect(useStore.getState().movePage(0, 1)).toBe(true); });
    expect(useStore.getState().rev).toBe(rev);
    expect(beforeUnloadIsBlocked()).toBe(true);

    markDocumentSaved();
    act(() => { expect(useStore.getState().removePage(firstPageId)).toBe(true); });
    expect(useStore.getState().rev).toBe(rev);
    expect(beforeUnloadIsBlocked()).toBe(true);

    markDocumentSaved();
    act(() => useStore.setState(({ project }) => ({ project: { ...project, name: 'Renamed' } })));
    expect(useStore.getState().rev).toBe(rev);
    expect(beforeUnloadIsBlocked()).toBe(true);

    markDocumentSaved();
    act(() => { useStore.getState().addPage(); });
    expect(beforeUnloadIsBlocked()).toBe(true);
    markDocumentSaved();
    expect(beforeUnloadIsBlocked()).toBe(false);
  });

  it('invokes the native file_exists command and returns false in browsers', async () => {
    expect(await fileExistsNative('/tmp/a.hitbook')).toBe(false);
    const invoke = vi.fn(async (cmd: string) => cmd === 'file_exists');
    installTauri(invoke);
    expect(await fileExistsNative('/tmp/a.hitbook')).toBe(true);
    expect(invoke).toHaveBeenCalledWith('file_exists', { path: '/tmp/a.hitbook' });
  });

  it('FileMenus lists recent files, clears them and wires Ctrl+S overwrite save', async () => {
    const saved: string[] = [];
    installTauri(vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'save_binary_file') {
        saved.push(String(args?.path));
        return (args?.bytes as number[]).length;
      }
      return null;
    }));
    captureToasts();
    recordRecentFile({ name: 'history.hitbook', path: '/tmp/history.hitbook', format: 'hitbook', openedAt: 1 });
    setCurrentFile('/tmp/history.hitbook');
    useStore.setState({ rev: 20 });

    act(() => root.render(createElement(FileMenus)));
    await flush(20);
    await vi.waitFor(async () => {
      await flush();
      expect(host.textContent).toContain('上書き保存');
      expect(host.textContent).toContain('history.hitbook');
      expect(host.textContent).toContain('履歴をクリア');
    });

    const clear = Array.from(host.querySelectorAll('button'))
      .find((button) => button.textContent === '履歴をクリア')!;
    act(() => { clear.click(); });
    await vi.waitFor(async () => {
      await flush();
      expect(host.textContent).toContain('履歴なし');
    });
    expect(getRecentFiles()).toEqual([]);

    const event = new KeyboardEvent('keydown', {
      key: 's', ctrlKey: true, bubbles: true, cancelable: true,
    });
    act(() => { window.dispatchEvent(event); });
    await vi.waitFor(async () => {
      await flush();
      expect(saved).toEqual(['/tmp/history.hitbook']);
    });
    expect(event.defaultPrevented).toBe(true);
  });

  it('StudioShell handles file drags in protected mode and guards beforeunload when dirty', async () => {
    markDocumentSaved(1);
    useStore.setState({ rev: 2 });
    act(() => root.render(createElement(StudioShell, null, createElement('main'))));
    await flush(20);

    const dirtyEvent = new Event('beforeunload', { cancelable: true });
    act(() => { window.dispatchEvent(dirtyEvent); });
    expect(dirtyEvent.defaultPrevented).toBe(true);

    markDocumentSaved(2);
    const cleanEvent = new Event('beforeunload', { cancelable: true });
    act(() => { window.dispatchEvent(cleanEvent); });
    expect(cleanEvent.defaultPrevented).toBe(false);

    const state = useStore.getState();
    useStore.setState({ project: { ...state.project, name: 'ShellDropBook' } });
    const json = useStore.getState().saveBookJson();
    useStore.getState().newDocument(16, 16, 'shell-before');
    markDocumentSaved();
    const file = fakeFile('shell-drop.json', bytesOf(json));
    const dragOver = new Event('dragover', { bubbles: true, cancelable: true });
    Object.defineProperty(dragOver, 'dataTransfer', { value: { types: ['Files'], files: [] } });
    act(() => { host.querySelector('.studio-shell')!.dispatchEvent(dragOver); });
    expect(dragOver.defaultPrevented).toBe(true);

    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [file] } });
    act(() => { host.querySelector('.studio-shell')!.dispatchEvent(drop); });
    await vi.waitFor(async () => {
      await flush();
      expect(useStore.getState().project.name).toBe('ShellDropBook');
    });
  });
});
