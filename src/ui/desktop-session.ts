import { isModalOpen } from './menu-popover';
import { fitToView, viewAroundCenter } from './StatusBar';
import { undoRedoWithOrder } from './layer-groups';
import type { PickedFile } from '../types';
import { useStore } from '../state/store';
import {
  commitDocumentSave,
  documentSaveSnapshot,
  isDocumentDirty,
  markDocumentSaved as markSaved,
  restoreDocumentDirty,
  setSavedSnapshot,
} from './document-dirty';
import { notifyStudio } from './studio-notify';
import {
  fileExistsNative,
  getDefaultProjectsDirNative,
  isTauriDesktop,
  listenNativeMenuAction,
  listenNativeOpenFiles,
  takeLaunchFilesNative,
  readBinaryFileNative,
  saveBinaryFileNative,
} from '../platform/browser/tauri-bridge';

export type DesktopFileFormat = 'hitbook' | 'hitproj' | 'psd' | 'clip' | 'json';

export interface RecentFileEntry {
  name: string;
  path?: string;
  format: string;
  openedAt: number;
}

const RECENT_STORAGE_KEY = 'hitpaint.recentFiles.v1';
const MAX_RECENT_FILES = 10;
const MAX_SAVE_CANDIDATES = 1000;
const BOOK_JSON_SUFFIX = '.hitpaint-book.json';
const SUPPORTED_DROP = /\.(hitbook|hitproj|json|psd|clip|png|jpe?g|webp|gif|sut)$/i;

type Workspace = ReturnType<typeof useStore.getState>;

interface FileBinding {
  path: string;
  format: DesktopFileFormat;
  projectId: string;
  docId?: string;
}

let currentFile: FileBinding | null = null;
let bindingRevision = 0;
let saving = false;
let volatileRecent: RecentFileEntry[] | null = null;
let armedDiscard: { key: string; expiresAt: number } | null = null;

function formatFromPath(path: string): DesktopFileFormat | null {
  const ext = extensionOf(path);
  return ext === 'hitbook' || ext === 'hitproj' || ext === 'psd'
    || ext === 'clip' || ext === 'json' ? ext : null;
}

export function extensionOf(name: string): string {
  const lower = name.toLowerCase();
  const at = lower.lastIndexOf('.');
  return at >= 0 ? lower.slice(at + 1) : '';
}

function sanitizeRecent(value: unknown): RecentFileEntry[] {
  if (!Array.isArray(value)) return [];
  const out: RecentFileEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const { name, path, format, openedAt } = item as Record<string, unknown>;
    if (typeof name !== 'string' || !name) continue;
    out.push({
      name,
      ...(typeof path === 'string' && path ? { path } : {}),
      format: typeof format === 'string' ? format : 'json',
      openedAt: typeof openedAt === 'number' && Number.isFinite(openedAt) ? openedAt : 0,
    });
  }
  return out;
}

function cloneEntries(entries: readonly RecentFileEntry[]): RecentFileEntry[] {
  return entries.map((entry) => ({ ...entry }));
}

function activeFile({ project, doc }: Workspace): FileBinding | null {
  if (currentFile && (currentFile.projectId !== project.id
    || (currentFile.docId !== undefined && (currentFile.docId !== doc.id || project.pages.length > 1)))) {
    currentFile = null;
  }
  return currentFile;
}

export function getCurrentFilePath(): string | null {
  return activeFile(useStore.getState())?.path ?? null;
}

export function getCurrentFileFormat(): DesktopFileFormat | null {
  return activeFile(useStore.getState())?.format ?? null;
}

export { isDocumentDirty } from './document-dirty';
export { markDocumentSaved as markClean };

export function markDocumentSaved(rev?: number): void {
  armedDiscard = null;
  markSaved(rev);
}

export function confirmDiscardDirty(key: string, dirty = isDocumentDirty()): boolean {
  if (!dirty) {
    armedDiscard = null;
    return true;
  }
  const now = Date.now();
  if (armedDiscard && armedDiscard.key === key && now <= armedDiscard.expiresAt) {
    armedDiscard = null;
    return true;
  }
  armedDiscard = { key, expiresAt: now + 8000 };
  const action = key.startsWith('close:') ? '閉じる' : '開く';
  notifyStudio(`未保存の変更があります。破棄して${action}にはもう一度同じ操作を行ってください`, 'warn');
  return false;
}

function bindFile(path: string | null, { project, doc }: Workspace): void {
  bindingRevision += 1;
  const format = path ? formatFromPath(path) : null;
  const singlePage = format === 'psd' || format === 'clip'
    || (format === 'json' && !path?.toLowerCase().endsWith(BOOK_JSON_SUFFIX));
  currentFile = path && format
    ? { path, format, projectId: project.id, docId: singlePage ? doc.id : undefined }
    : null;
}

export function setCurrentFile(path: string | null): void {
  bindFile(path, useStore.getState());
  armedDiscard = null;
  restoreDocumentDirty(false);
}

export const setActiveFile = setCurrentFile;

export function clearCurrentFile(dirty = false): void {
  bindFile(null, useStore.getState());
  armedDiscard = null;
  restoreDocumentDirty(dirty);
}

export function getRecentFiles(): RecentFileEntry[] {
  if (volatileRecent) return cloneEntries(volatileRecent);
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    return sanitizeRecent(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function recordRecentFile(entry: RecentFileEntry): void {
  const normalized: RecentFileEntry = {
    name: entry.name,
    ...(entry.path ? { path: entry.path } : {}),
    format: entry.format,
    openedAt: typeof entry.openedAt === 'number' && Number.isFinite(entry.openedAt)
      ? entry.openedAt
      : Date.now(),
  };
  const key = normalized.path ?? normalized.name;
  const next = [
    normalized,
    ...getRecentFiles().filter((item) => (item.path ?? item.name) !== key),
  ].slice(0, MAX_RECENT_FILES);
  volatileRecent = next;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
      volatileRecent = null;
    }
  } catch {
    volatileRecent = next;
  }
}

export function clearRecentFiles(): void {
  volatileRecent = null;
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(RECENT_STORAGE_KEY);
  } catch {
    volatileRecent = [];
  }
}

export function resetDesktopSessionForTest(): void {
  clearCurrentFile();
  clearRecentFiles();
}

async function serializeCurrent(state: Workspace, format: DesktopFileFormat): Promise<Uint8Array> {
  if (format === 'psd') {
    const { exportPSD } = await import('../io/psd');
    return new Uint8Array(exportPSD(state.doc));
  }
  if (format === 'clip') {
    const { exportCLIP } = await import('../io/clip');
    return new Uint8Array(await exportCLIP(state.doc));
  }
  if (format === 'hitbook') {
    const { serializeHitbook } = await import('../io/hitbook');
    return serializeHitbook(state.project, { revision: Date.now() }).archive;
  }
  return new TextEncoder().encode(state.saveBookJson());
}

function safeBaseName(name: string): string {
  const base = name.replace(/^[.\s]+|[.\s]+$/g, '')
    .replace(/(?:[\\/<>:"|?*\p{Cc}]|\.{2,})+/gu, '-').slice(0, 100).trimEnd() || 'untitled';
  const reserved = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i.test(base);
  return (reserved ? `_${base}` : base).slice(0, 100).replace(/[\uD800-\uDBFF]$/, '');
}

async function getUnusedBookPath(dir: string, base: string): Promise<{ path: string; name: string }> {
  for (let n = 1; n <= MAX_SAVE_CANDIDATES; n += 1) {
    const name = `${base}${n === 1 ? '' : `-${n}`}${BOOK_JSON_SUFFIX}`;
    const path = `${dir}/${name}`;
    if (!(await fileExistsNative(path))) return { path, name };
  }
  throw new Error('空いている保存ファイル名が見つかりませんでした');
}

export async function saveCurrentDocumentOverwrite(): Promise<boolean> {
  if (saving) return false;
  saving = true;
  try {
    const state = useStore.getState();
    const snapshot = documentSaveSnapshot(state);
    const file = activeFile(state);
    const revision = bindingRevision;
    const stillActive = () => {
      const current = useStore.getState();
      return revision === bindingRevision && current.project.id === state.project.id
        && (file?.docId === undefined || file.docId === current.doc.id);
    };
    const markSnapshotSaved = (wholeBook = true) => {
      armedDiscard = null;
      if (wholeBook) commitDocumentSave(snapshot);
      else setSavedSnapshot(snapshot);
    };
    if (isTauriDesktop() && file) {
      const bytes = await serializeCurrent(state, file.format);
      await saveBinaryFileNative(file.path, bytes);
      if (stillActive()) markSnapshotSaved(file.format !== 'psd' && file.format !== 'clip');
      notifyStudio(`上書き保存しました: ${file.path}`, 'info');
      return true;
    }
    const json = state.saveBookJson();
    if (isTauriDesktop()) {
      const dir = await getDefaultProjectsDirNative();
      if (dir) {
        const { path, name } = await getUnusedBookPath(dir, safeBaseName(state.doc.name));
        await saveBinaryFileNative(path, new TextEncoder().encode(json));
        if (stillActive()) {
          bindFile(path, state);
          markSnapshotSaved();
        }
        recordRecentFile({ name, path, format: 'json', openedAt: Date.now() });
        notifyStudio(`保存しました: ${path}`, 'info');
        return true;
      }
    }
    const { downloadBlob } = await import('../io/files');
    downloadBlob(new Blob([json], { type: 'application/json' }), `${safeBaseName(state.project.name)}${BOOK_JSON_SUFFIX}`);
    if (stillActive()) markSnapshotSaved();
    notifyStudio('作品を保存しました', 'info');
    return true;
  } catch (error) {
    notifyStudio(
      '上書き保存に失敗しました: ' + (error instanceof Error ? error.message : String(error)),
      'error',
    );
    return false;
  } finally {
    saving = false;
  }
}

type DecodeResult = Awaited<ReturnType<(typeof import('./decode-file'))['decodeFile']>>;

export function documentFromDecode(result: DecodeResult) {
  return ('book' in result ? result.book : 'json' in result ? result.json : result.doc) ?? null;
}

async function readPickedBuffer(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') return file.arrayBuffer();
  const text = await (file as Blob).text();
  return new TextEncoder().encode(text).buffer;
}

export async function openRecentFileEntry(entry: RecentFileEntry): Promise<boolean> {
  try {
    if (!isTauriDesktop() || !entry.path) {
      notifyStudio(
        'ブラウザからは最近のファイルを直接開けません。Ctrl+O かドラッグ＆ドロップでファイルを選んでください。',
        'info',
      );
      return false;
    }
    const { path } = entry;
    const format = extensionOf(path);
    if (format !== 'sut' && !confirmDiscardDirty('recent:' + path)) return false;
    const pendingBytes = readBinaryFileNative(path).then((bytes) => {
      if (!bytes) throw new Error('ファイルを読み込めませんでした');
      return bytes;
    });
    if (format === 'sut') {
      await useStore.getState().importSutBrush(await pendingBytes);
      recordRecentFile({ ...entry, format, openedAt: Date.now() });
      notifyStudio(`ブラシを読み込みました: ${entry.name}`, 'info');
      return true;
    }
    const pendingDecode = pendingBytes.then(async (bytes) => {
      const { decodeFile } = await import('./decode-file');
      return decodeFile({ buffer: bytes.slice().buffer, name: path.split(/[\\/]/).pop() ?? path });
    });
    const applied = await useStore.getState().loadDocumentAsync(pendingDecode.then(documentFromDecode));
    if (!applied) return false;
    setCurrentFile(path);
    recordRecentFile({ ...entry, format, openedAt: Date.now() });
    const result = await pendingDecode;
    if (result.warnings.length) {
      notifyStudio('読み込み時の注意:\n' + result.warnings.join('\n'), 'warn');
    }
    return true;
  } catch (error) {
    notifyStudio(
      'ファイルを開けませんでした: ' + (error instanceof Error ? error.message : String(error)),
      'error',
    );
    return false;
  }
}

export async function handleDroppedFiles(files: FileList | File[]): Promise<boolean> {
  const list = Array.from(files as ArrayLike<File>);
  if (list.length === 0) return false;
  const file = list.find((item) => SUPPORTED_DROP.test(item.name));
  if (!file) {
    notifyStudio(`対応していないファイル形式です: ${list[0]?.name ?? ''}`, 'warn');
    return false;
  }
  try {
    const ext = extensionOf(file.name);
    if (ext === 'sut') {
      const bytes = new Uint8Array(await readPickedBuffer(file));
      await useStore.getState().importSutBrush(bytes);
      recordRecentFile({ name: file.name, format: 'sut', openedAt: Date.now() });
      notifyStudio(`ブラシを読み込みました: ${file.name}`, 'info');
      return true;
    }
    if (!confirmDiscardDirty('drop:' + file.name + ':' + file.size)) return false;
    const pendingDecode = readPickedBuffer(file).then(async (buffer) => {
      const picked: PickedFile = { buffer, name: file.name };
      const { decodeFile } = await import('./decode-file');
      return decodeFile(picked);
    });
    const applied = await useStore.getState().loadDocumentAsync(pendingDecode.then(documentFromDecode));
    if (!applied) return false;
    clearCurrentFile();
    recordRecentFile({ name: file.name, format: ext, openedAt: Date.now() });
    const result = await pendingDecode;
    if (result.warnings.length) {
      notifyStudio('読み込み時の注意:\n' + result.warnings.join('\n'), 'warn');
    } else {
      notifyStudio(`読み込みました: ${file.name}`, 'info');
    }
    return true;
  } catch (error) {
    notifyStudio(
      '読み込みに失敗しました: ' + (error instanceof Error ? error.message : String(error)),
      'error',
    );
    return false;
  }
}

let launchFilesQueue = Promise.resolve();

export function openLaunchFilesOnStartup(): Promise<void> {
  const pending = launchFilesQueue.then(drainLaunchFiles);
  launchFilesQueue = pending.catch(() => {});
  return pending;
}

async function drainLaunchFiles(): Promise<void> {
  for (const path of await takeLaunchFilesNative()) {
    if (!SUPPORTED_DROP.test(path)) continue;
    await openRecentFileEntry({
      name: path.split(/[\\/]/).pop() || path, path, format: extensionOf(path), openedAt: Date.now(),
    });
  }
}

function versionParts(value: string): number[] {
  if (!/^v?\d+\.\d+\.\d+$/.test(value)) throw new Error('Invalid version');
  const parts = value.replace(/^v/, '').split('.').map(Number);
  if (!parts.every(Number.isSafeInteger)) throw new Error('Invalid version');
  return parts;
}

export function compareSemver(a: string, b: string): number {
  const left = versionParts(a);
  const right = versionParts(b);
  return Math.sign(left[0] - right[0] || left[1] - right[1] || left[2] - right[2]);
}

declare const __HITPAINT_VERSION__: string;

export async function checkForAppUpdates(
  { currentVersion = __HITPAINT_VERSION__, fetchImpl }: { currentVersion?: string; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  try {
    const response = await (fetchImpl ?? fetch)('https://api.github.com/repos/machaniconico/hit-paint/releases/latest');
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const { tag_name, html_url } = await response.json();
    if (typeof tag_name !== 'string' || typeof html_url !== 'string' || !html_url.trim()) {
      throw new Error('Invalid release');
    }
    const newer = compareSemver(tag_name, currentVersion) > 0;
    notifyStudio(newer
      ? `新しいバージョン ${tag_name} が利用できます。\n${html_url}`
      : `お使いのバージョン（${currentVersion}）は最新です。`, 'info');
    return newer;
  } catch {
    notifyStudio('アップデートの確認に失敗しました。時間をおいて再試行してください。', 'error');
    return false;
  }
}

export async function handleNativeMenuAction(action: string): Promise<boolean> {
  const state = useStore.getState();
  if (state.isStroking || isModalOpen() || document.querySelector('.app')?.closest('[inert]')) return false;
  switch (action) {
    case 'save': return saveCurrentDocumentOverwrite();
    case 'undo':
    case 'redo': undoRedoWithOrder(action); break;
    case 'zoom-in':
    case 'zoom-out':
      viewAroundCenter({ zoom: state.viewport.zoom * (action === 'zoom-in' ? 1.25 : 1 / 1.25) });
      break;
    case 'zoom-fit': fitToView(); break;
    case 'check-updates': await checkForAppUpdates(); break;
    case 'new':
    case 'open':
      if (!confirmDiscardDirty('native:' + action)) return false;
      window.dispatchEvent(new Event('hitpaint:native-' + action));
      break;
    default: return false;
  }
  return true;
}

let disposeDesktop: (() => void) | undefined;

export function initDesktopIntegration(): () => void {
  if (!isTauriDesktop()) return () => {};
  if (disposeDesktop) return disposeDesktop;
  let disposed = false;
  const listeners: Array<() => void> = [];
  const report = (error: unknown) => notifyStudio('デスクトップ連携に失敗しました: ' + String(error), 'error');
  const openFiles = () => {
    if (!disposed) void openLaunchFilesOnStartup().catch(report);
  };
  const keepListener = (stop: () => void) => {
    if (disposed) stop();
    else listeners.push(stop);
  };
  // Register first so the initial drain also covers files queued before the listener was ready.
  void listenNativeOpenFiles(openFiles).then(keepListener).catch(report).then(openFiles);
  void listenNativeMenuAction(action => {
    if (!disposed) void handleNativeMenuAction(action).catch(report);
  }).then(keepListener).catch(report);
  return disposeDesktop = () => {
    if (disposed) return;
    disposed = true;
    disposeDesktop = undefined;
    for (const stop of listeners) stop();
  };
}
