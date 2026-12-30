import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import pkg from '../../package.json';
import config from '../../src-tauri/tauri.conf.json';
import { reorderChildren } from '../../src/core/group-ops';
import { addBesideActive } from '../../src/ui/add-beside-active';
import * as decoder from '../../src/ui/decode-file';
import { applyLayerOrder } from '../../src/ui/layer-groups';
import { useStore } from '../../src/state/store';
import {
  checkForAppUpdates, clearCurrentFile, compareSemver, getCurrentFilePath, getRecentFiles,
  handleNativeMenuAction, initDesktopIntegration, openLaunchFilesOnStartup, resetDesktopSessionForTest,
  setCurrentFile,
} from '../../src/ui/desktop-session';
import { notifyStudio } from '../../src/ui/studio-notify';
import { FileMenus } from '../../src/ui/FileMenus';
import { listenNativeMenuAction, listenNativeOpenFiles, takeLaunchFilesNative } from '../../src/platform/browser/tauri-bridge';

vi.mock('../../src/ui/studio-notify', () => ({ notifyStudio: vi.fn() }));

const invoke = vi.fn();
const original = useStore.getState();
beforeEach(() => {
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
  resetDesktopSessionForTest();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  invoke.mockReset();
  useStore.setState(original, true);
  resetDesktopSessionForTest();
  document.body.replaceChildren();
});

it('registers editor formats and keeps v0.4.0 aligned across manifests', () => {
  const associations = config.bundle.fileAssociations;
  expect(associations.flatMap(a => a.ext).sort()).toEqual(['clip', 'hitbook', 'hitproj', 'psd', 'sut']);
  for (const a of associations) {
    expect(a.role).toBe('Editor');
    expect(a.name && a.description).toBeTruthy();
  }
  const cargo = readFileSync('src-tauri/Cargo.toml', 'utf8');
  expect([pkg.version, config.version, /^version = "([^"]+)"/m.exec(cargo)?.[1]])
    .toEqual(['0.4.0', '0.4.0', '0.4.0']);
});

it('imports brushes and opens documents in order across a rejected non-regular file', async () => {
  const brush = vi.fn().mockResolvedValue(undefined);
  useStore.setState({ importSutBrush: brush });
  const bytes = Array.from(new TextEncoder().encode(original.saveBookJson()));
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'take_launch_files') return ['a.sut', 'x.pdf', 'C:\\Art\\first.HITPROJ', 'pipe.clip', 'c.SUT'];
    if (args.path === 'pipe.clip') throw new Error('NOT_A_REGULAR_FILE');
    return args.path.endsWith('HITPROJ') ? bytes : [1, 2];
  });
  await openLaunchFilesOnStartup();
  expect(getCurrentFilePath()).toBe('C:\\Art\\first.HITPROJ');
  expect(getRecentFiles().map(f => f.name)).toEqual(['c.SUT', 'first.HITPROJ', 'a.sut']);
  expect(brush).toHaveBeenCalledTimes(2);
  expect(brush).toHaveBeenCalledWith(new Uint8Array([1, 2]));
  expect(notifyStudio).toHaveBeenCalledWith(expect.stringContaining('NOT_A_REGULAR_FILE'), 'error');
  expect(invoke).toHaveBeenCalledTimes(5);
});

it('opens both documents queued by separate signals during a slow brush import', async () => {
  let finishBrush!: () => void;
  const brush = vi.fn(() => new Promise<void>(resolve => { finishBrush = resolve; }));
  useStore.setState({ importSutBrush: brush });
  const pending = ['slow.sut'];
  const drain = vi.fn(() => pending.splice(0));
  invoke.mockImplementation(async cmd => cmd === 'take_launch_files' ? drain() : [1]);
  vi.spyOn(decoder, 'decodeFile').mockImplementation(async ({ name }) => ({
    doc: { ...original.doc, name }, warnings: [],
  }));

  const first = openLaunchFilesOnStartup();
  await vi.waitFor(() => expect(brush).toHaveBeenCalledOnce());
  pending.push('a.psd');
  const second = openLaunchFilesOnStartup();
  pending.push('b.clip');
  const third = openLaunchFilesOnStartup();
  finishBrush();
  await Promise.all([first, second, third]);

  expect(drain.mock.results.map(result => result.value)).toEqual([['slow.sut'], ['a.psd', 'b.clip'], []]);
  expect(pending).toEqual([]);
  expect(getRecentFiles().map(file => file.name)).toEqual(['b.clip', 'a.psd', 'slow.sut']);
  expect(getCurrentFilePath()).toBe('b.clip');
  expect(useStore.getState().doc.name).toBe('b.clip');
});

it('protects unsaved work when processing launch arguments', async () => {
  clearCurrentFile(true);
  invoke.mockResolvedValueOnce(['a.psd', 'b.clip']);
  await openLaunchFilesOnStartup();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(notifyStudio).toHaveBeenCalledWith(expect.stringContaining('未保存'), 'warn');
});

it('routes save, history, new and open and ignores unknown actions', async () => {
  const undo = vi.fn(), redo = vi.fn();
  useStore.setState({ undo, redo });
  setCurrentFile('book.json');
  const onNew = vi.fn(), onOpen = vi.fn();
  window.addEventListener('hitpaint:native-new', onNew, { once: true });
  window.addEventListener('hitpaint:native-open', onOpen, { once: true });
  for (const action of ['save', 'undo', 'redo', 'new', 'open']) {
    expect(await handleNativeMenuAction(action)).toBe(true);
  }
  expect(invoke).toHaveBeenCalledWith('save_binary_file', expect.objectContaining({ path: 'book.json' }));
  for (const handler of [undo, redo, onNew, onOpen]) expect(handler).toHaveBeenCalledOnce();
  expect(await handleNativeMenuAction('unknown')).toBe(false);
});

it('keeps layer order aligned with reordered group children after native undo and redo', async () => {
  const state = useStore.getState;
  state().newDocument(8, 8, 'group history');
  const child = state().doc.activeLayerId!;
  state().addGroup();
  const group = state().doc.activeLayerId!;
  state().selectLayer(child);
  addBesideActive(state().addLayer);
  const added = state().doc.activeLayerId!;
  applyLayerOrder(reorderChildren(state().doc, group, 1, 0));

  const ids = () => state().doc.layers.map(layer => layer.id);
  const children = () => state().doc.layers.find(layer => layer.id === group)!.children;
  const reordered = ids();
  expect(children()).toEqual([added, child]);
  await handleNativeMenuAction('undo');
  expect(ids()).toEqual(reordered.filter(id => id !== added));
  await handleNativeMenuAction('redo');
  expect(children()).toEqual([added, child]);
  expect(ids()).toEqual(reordered);
  expect(ids().filter(id => children()!.includes(id))).toEqual(children());
});

it('requires a click in the native Open dialog before launching the file picker', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
    this.dispatchEvent(new Event('change'));
  });
  const dialog = () => host.querySelector<HTMLDialogElement>('dialog[aria-label="ファイルを開く"]');
  const button = (label: string) => Array.from(dialog()!.querySelectorAll('button'))
    .find(item => item.textContent === label)!;
  const open = () => act(async () => { expect(await handleNativeMenuAction('open')).toBe(true); });
  try {
    await act(async () => { root.render(createElement(FileMenus)); });

    await open();
    expect(dialog()?.getAttribute('aria-modal')).toBe('true');
    expect(click).not.toHaveBeenCalled();
    await act(async () => {
      button('ファイルを選択').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(dialog()).toBeNull();

    await open();
    await act(async () => { button('キャンセル').click(); });
    expect(dialog()).toBeNull();
    expect(click).not.toHaveBeenCalled();

    await open();
    await act(async () => { button('ファイルを選択').click(); });
    expect(click).toHaveBeenCalledOnce();
    expect(click.mock.contexts[0]).toHaveProperty('type', 'file');
    expect(dialog()).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it('zooms around the stage center and fits the document', async () => {
  const stage = document.createElement('div');
  stage.className = 'stage';
  const { doc } = original;
  Object.defineProperties(stage, {
    clientWidth: { value: doc.width / 2 + 32 }, clientHeight: { value: doc.height / 2 + 32 },
  });
  document.body.append(stage);
  original.setViewport({ zoom: 1, rotation: 0 });
  for (const [action, zoom] of [['zoom-in', 1.25], ['zoom-out', 1], ['zoom-fit', 0.5]] as const) {
    await handleNativeMenuAction(action);
    expect(useStore.getState().viewport.zoom).toBeCloseTo(zoom);
  }
});

it('registers once and cleans up even if registration resolves after disposal', async () => {
  const callbacks: Array<(event: { payload: unknown }) => void> = [];
  const transformCallback = (fn: (typeof callbacks)[number]) => callbacks.push(fn);
  const unregisterListener = vi.fn();
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke, transformCallback });
  vi.stubGlobal('__TAURI_EVENT_PLUGIN_INTERNALS__', { unregisterListener });
  invoke.mockResolvedValue(undefined).mockResolvedValueOnce(8).mockResolvedValueOnce(9);
  const undo = vi.fn();
  useStore.setState({ undo });
  const dispose = initDesktopIntegration();
  expect(initDesktopIntegration()).toBe(dispose);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenCalledWith('plugin:event|listen', {
    event: 'hitpaint://open-files', target: { kind: 'Any' }, handler: 1,
  });
  expect(invoke).toHaveBeenCalledWith('plugin:event|listen', {
    event: 'hitpaint://menu-action', target: { kind: 'Any' }, handler: 2,
  });
  callbacks[1]({ payload: 'undo' });
  dispose();
  callbacks[1]({ payload: 'undo' });
  callbacks[0]({ payload: null });
  expect(undo).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(unregisterListener).toHaveBeenCalledWith('hitpaint://menu-action', 9));
  expect(unregisterListener).toHaveBeenCalledWith('hitpaint://open-files', 8);
  expect(invoke).toHaveBeenCalledWith('plugin:event|unlisten', { event: 'hitpaint://menu-action', eventId: 9 });
  expect(invoke).toHaveBeenCalledWith('plugin:event|unlisten', { event: 'hitpaint://open-files', eventId: 8 });
  expect(invoke).not.toHaveBeenCalledWith('take_launch_files');
});

it('drains paths queued before registration and serializes later open-files signals', async () => {
  let onOpenFiles!: (event: { payload: unknown }) => void;
  let finishRegistration!: (id: number) => void;
  const registration = new Promise<number>(resolve => { finishRegistration = resolve; });
  let finishFirstBrush!: () => void;
  const firstBrush = new Promise<void>(resolve => { finishFirstBrush = resolve; });
  const brush = vi.fn().mockReturnValueOnce(firstBrush).mockResolvedValue(undefined);
  useStore.setState({ importSutBrush: brush });
  const callbacks: Array<typeof onOpenFiles> = [];
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke, transformCallback: (fn: typeof onOpenFiles) => callbacks.push(fn) });
  const queuedPaths = ['first.sut'];
  const drain = vi.fn(() => queuedPaths.splice(0));
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'plugin:event|listen') {
      if (args.event === 'hitpaint://open-files') {
        onOpenFiles = callbacks[args.handler - 1];
        return registration;
      }
      return 9;
    }
    if (cmd === 'take_launch_files') return drain();
    if (cmd === 'read_binary_file') return args.path === 'first.sut' ? [1] : [2];
  });
  const dispose = initDesktopIntegration();
  try {
    queuedPaths.push('before-listener.sut');
    expect(drain).not.toHaveBeenCalled();
    finishRegistration(8);
    await vi.waitFor(() => expect(brush).toHaveBeenCalledOnce());
    expect(brush).toHaveBeenCalledWith(new Uint8Array([1]));

    queuedPaths.push('later.sut');
    onOpenFiles({ payload: null });
    onOpenFiles({ payload: null });
    await Promise.resolve();
    expect(drain).toHaveBeenCalledOnce();
    expect(brush).toHaveBeenCalledOnce();

    finishFirstBrush();
    await vi.waitFor(() => expect(drain).toHaveBeenCalledTimes(3));
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'read_binary_file')).toEqual([
      ['read_binary_file', { path: 'first.sut' }],
      ['read_binary_file', { path: 'before-listener.sut' }],
      ['read_binary_file', { path: 'later.sut' }],
    ]);
    expect(brush).toHaveBeenCalledTimes(3);
  } finally {
    finishRegistration(8);
    finishFirstBrush();
    dispose();
  }
});

it('degrades safely outside the desktop shell', async () => {
  vi.unstubAllGlobals();
  expect(await takeLaunchFilesNative()).toEqual([]);
  (await listenNativeMenuAction(vi.fn()))();
  (await listenNativeOpenFiles(vi.fn()))();
  initDesktopIntegration()();
  expect(invoke).not.toHaveBeenCalled();
});

const url = 'https://github.com/machaniconico/hit-paint/releases/tag/v0.10.0';
function release(tag_name: string) {
  return vi.fn().mockResolvedValue({ ok: true, json: async () => ({ tag_name, html_url: url }) });
}

it('checks GitHub from the menu and displays the newer release URL', async () => {
  const fetchImpl = release('v0.10.0');
  vi.stubGlobal('fetch', fetchImpl);
  await handleNativeMenuAction('check-updates');
  expect(fetchImpl).toHaveBeenCalledWith('https://api.github.com/repos/machaniconico/hit-paint/releases/latest');
  expect(notifyStudio).toHaveBeenCalledWith(expect.stringContaining(url), 'info');
  expect(compareSemver('v0.10.0', '0.3.9')).toBe(1);
});

it('reports the current release and handles network errors', async () => {
  await checkForAppUpdates({ currentVersion: '0.4.0', fetchImpl: release('v0.4.0') });
  expect(notifyStudio).toHaveBeenCalledWith(expect.stringContaining('最新'), 'info');
  await checkForAppUpdates({ fetchImpl: vi.fn().mockRejectedValue(new Error('offline')) });
  expect(notifyStudio).toHaveBeenLastCalledWith(expect.stringContaining('失敗'), 'error');
});

it('keeps desktop startup lazy and enforces the 125,000 byte gzip budget', async () => {
  const shell = readFileSync('src/ui/StudioShell.tsx', 'utf8');
  expect(shell).toContain("import('./desktop-session')");
  expect(shell).not.toMatch(/from ['"].*(desktop-session|tauri-bridge)['"]/);
  expect(readFileSync('scripts/check-initial-js.mjs', 'utf8')).toContain('const limit = 125_000');
  // Release CI also runs the budget script after building on a clean checkout.
  if (existsSync('dist/.vite/manifest.json')) {
    await promisify(execFile)(process.execPath, ['scripts/check-initial-js.mjs']);
  }
});
