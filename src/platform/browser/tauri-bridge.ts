/**
 * Pillar 4: Native Rust / Tauri v2 IPC Bridge.
 * Automatically detects when running inside the Rust Tauri desktop shell
 * (`window.__TAURI_INTERNALS__`) and invokes native atomic file I/O commands,
 * falling back cleanly to browser download/upload when running in a standard web browser.
 */

interface TauriInternalsLike {
  transformCallback?(callback: (event: { payload: unknown }) => void): number;
  unregisterCallback?(id: number): void;
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
}

function getTauriInternals(): TauriInternalsLike | null {
  if (typeof window === 'undefined') return null;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: TauriInternalsLike }).__TAURI_INTERNALS__;
  return internals && typeof internals.invoke === 'function' ? internals : null;
}

export function isTauriDesktop(): boolean {
  return getTauriInternals() !== null;
}

export interface DesktopAppInfo {
  readonly name: string;
  readonly version: string;
  readonly os: string;
  readonly arch: string;
  readonly runtime: string;
}

export async function getDesktopAppInfo(): Promise<DesktopAppInfo | null> {
  const tauri = getTauriInternals();
  if (!tauri) return null;
  return tauri.invoke<DesktopAppInfo>('app_info');
}

export async function saveBinaryFileNative(path: string, bytes: Uint8Array): Promise<number | null> {
  const tauri = getTauriInternals();
  if (!tauri) return null;
  return tauri.invoke<number>('save_binary_file', { path, bytes: Array.from(bytes) });
}

export async function readBinaryFileNative(path: string): Promise<Uint8Array | null> {
  const tauri = getTauriInternals();
  if (!tauri) return null;
  const arr = await tauri.invoke<number[]>('read_binary_file', { path });
  return new Uint8Array(arr);
}

export async function nativeSha256(bytes: Uint8Array): Promise<string | null> {
  const tauri = getTauriInternals();
  if (!tauri) return null;
  return tauri.invoke<string>('native_sha256', { bytes: Array.from(bytes) });
}

export async function getDefaultProjectsDirNative(): Promise<string | null> {
  const tauri = getTauriInternals();
  if (!tauri) return null;
  return tauri.invoke<string>('get_default_projects_dir');
}

export async function fileExistsNative(path: string): Promise<boolean> {
  const tauri = getTauriInternals();
  if (!tauri) return false;
  return tauri.invoke<boolean>('file_exists', { path });
}

export async function exportTimelapseFolderNative(
  dir: string,
  frames: ReadonlyArray<{ name: string; data: Uint8Array }>,
): Promise<number | null> {
  const tauri = getTauriInternals();
  if (!tauri) return null;
  return tauri.invoke<number>('export_timelapse_folder', {
    dir,
    frames: frames.map((f) => [f.name, Array.from(f.data)]),
  });
}

export async function checkFfmpegAvailableNative(): Promise<boolean> {
  const tauri = getTauriInternals();
  if (!tauri) return false;
  return tauri.invoke<boolean>('check_ffmpeg_available');
}

export async function encodeVideoNative(params: {
  framePattern: string;
  audioWavPath?: string;
  outputPath: string;
  fpsNum: number;
  fpsDen: number;
  format: 'mp4' | 'mov';
}): Promise<string | null> {
  const tauri = getTauriInternals();
  if (!tauri) return null;
  return tauri.invoke<string>('encode_video_native', {
    framePattern: params.framePattern,
    audioWavPath: params.audioWavPath ?? null,
    outputPath: params.outputPath,
    fpsNum: params.fpsNum,
    fpsDen: params.fpsDen,
    format: params.format,
  });
}

export async function listNativeSystemFonts(): Promise<string[] | null> {
  const tauri = getTauriInternals();
  if (!tauri) return null;
  return tauri.invoke<string[]>('list_system_fonts_cmd');
}

export async function takeLaunchFilesNative(): Promise<string[]> {
  return getTauriInternals()?.invoke<string[]>('take_launch_files') ?? [];
}

export function listenNativeMenuAction(handler: (action: string) => void): Promise<() => void> {
  return listenNativeEvent('hitpaint://menu-action', ({ payload }) => {
    if (typeof payload === 'string') handler(payload);
  });
}

export function listenNativeOpenFiles(handler: () => void): Promise<() => void> {
  return listenNativeEvent('hitpaint://open-files', handler);
}

async function listenNativeEvent(
  event: string, handler: (event: { payload: unknown }) => void,
): Promise<() => void> {
  const tauri = getTauriInternals();
  if (!tauri?.transformCallback) return () => {};
  const callback = tauri.transformCallback(handler);
  try {
    const eventId = await tauri.invoke<number>('plugin:event|listen', {
      event, target: { kind: 'Any' }, handler: callback,
    });
    return () => {
      const plugin = (window as Window & {
        __TAURI_EVENT_PLUGIN_INTERNALS__?: { unregisterListener(event: string, id: number): void };
      }).__TAURI_EVENT_PLUGIN_INTERNALS__;
      if (plugin) plugin.unregisterListener(event, eventId);
      else tauri.unregisterCallback?.(callback);
      void tauri.invoke('plugin:event|unlisten', { event, eventId }).catch(console.error);
    };
  } catch (error) {
    tauri.unregisterCallback?.(callback);
    throw error;
  }
}
