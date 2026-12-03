/**
 * Pillar 4: Native Rust / Tauri v2 IPC Bridge.
 * Automatically detects when running inside the Rust Tauri desktop shell
 * (`window.__TAURI_INTERNALS__`) and invokes native atomic file I/O commands,
 * falling back cleanly to browser download/upload when running in a standard web browser.
 */

interface TauriInternalsLike {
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
