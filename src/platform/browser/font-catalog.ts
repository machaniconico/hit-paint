import { listNativeSystemFonts } from './tauri-bridge';
import { clearGlyphCache } from './native-glyph';
import {
  cssFamily, DEFAULT_JAPANESE_MANGA_FONTS, displayFamily, familyKey, GLYPH_FAMILIES,
  mergeFontFamilies, unsafeFamily,
} from './font-family-css';

export { DEFAULT_JAPANESE_MANGA_FONTS, mergeFontFamilies };

export type CustomFontFormat = 'ttf' | 'otf' | 'woff' | 'woff2';
export type CustomFont = Readonly<{ family: string; format: CustomFontFormat; byteLength: number }>;
export type FontCatalogError =
  | 'unsupported' | 'invalid-name' | 'duplicate-family' | 'invalid-extension'
  | 'invalid-font' | 'too-large' | 'capacity' | 'read-failed' | 'load-failed'
  | 'not-found' | 'remove-failed';
export type FontResult<T> = { ok: true; value: T } | { ok: false; code: FontCatalogError };

const MiB = 1024 * 1024;
const registered = new Map<string, { info: CustomFont; face: FontFace; fontSet: FontFaceSet }>();
const orphaned = new Map<string, { face: FontFace; fontSet: FontFaceSet; byteLength: number }>();
const pending = new Map<string, number>();
const listeners = new Set<() => void>();
let snapshot: readonly CustomFont[] = Object.freeze([]);
const reserved = new Set([
  ...DEFAULT_JAPANESE_MANGA_FONTS, ...GLYPH_FAMILIES, 'inherit', 'initial', 'unset', 'revert',
  'revert-layer', 'default', 'serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif',
  'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'emoji', 'math', 'fangsong',
].map(familyKey));
let knownSystem = new Set<string>();

function supportedSet() {
  try {
    if (typeof FontFace !== 'function' || typeof document === 'undefined') return;
    const set = document.fonts;
    if (typeof set?.add === 'function' && typeof set.delete === 'function' && typeof set.has === 'function') return set;
  } catch { /* Font access may be restricted. */ }
}

export const supportsCustomFonts = () => !!supportedSet();
export const getCustomFonts = () => snapshot;
export function subscribeCustomFonts(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish() {
  snapshot = Object.freeze(Array.from(registered.values(), entry => entry.info));
  clearGlyphCache();
  for (const notify of [...listeners]) {
    try { notify(); } catch (error) { console.error(error); }
  }
}

const headerSize = { ttf: 12, otf: 12, woff: 44, woff2: 48 };
function validHeader(buffer: ArrayBuffer, format: CustomFontFormat) {
  const view = new DataView(buffer);
  const signature = view.getUint32(0);
  const tt = 0x00010000, otto = 0x4f54544f;
  if (format === 'ttf' || format === 'otf') {
    const count = view.getUint16(4);
    return (signature === tt || (format === 'otf' && signature === otto)) &&
      count > 0 && buffer.byteLength >= 12 + 16 * count;
  }
  const flavor = view.getUint32(4), count = view.getUint16(12), size = view.getUint32(16);
  const minimumSize = format === 'woff'
    ? headerSize.woff + 20 * count
    : headerSize.woff2 + count + view.getUint32(20); // WOFF2 totalCompressedSize
  return signature === (format === 'woff' ? 0x774f4646 : 0x774f4632) &&
    (flavor === tt || flavor === otto) && view.getUint32(8) === buffer.byteLength &&
    count > 0 && size >= 12 + count * 16 && size <= 64 * MiB && buffer.byteLength >= minimumSize;
}

function detach(set: FontFaceSet, face: FontFace) {
  try { set.delete(face); } catch { /* Verify final membership even if deletion threw. */ }
  try { return !set.has(face); } catch { return false; }
}

export async function importCustomFont(file: File, name?: string): Promise<FontResult<CustomFont>> {
  const fontSet = supportedSet();
  if (!fontSet) return { ok: false, code: 'unsupported' };
  const extension = /\.(ttf|otf|woff2?)$/i.exec(file.name);
  if (!extension) return { ok: false, code: 'invalid-extension' };
  const format = extension[1].toLowerCase() as CustomFontFormat;
  const size = file.size;
  if (size > 20 * MiB) return { ok: false, code: 'too-large' };
  if (!Number.isSafeInteger(size) || size < headerSize[format]) return { ok: false, code: 'invalid-font' };
  const raw = name ?? file.name.slice(0, extension.index);
  const family = displayFamily(raw);
  if (unsafeFamily.test(raw) || !/^[\p{L}\p{M}\p{N} _.()・-]{1,80}$/u.test(family) ||
      !/[\p{L}\p{N}]/u.test(family)) return { ok: false, code: 'invalid-name' };
  const key = familyKey(family);
  if (reserved.has(key) || knownSystem.has(key) || registered.has(key) || pending.has(key))
    return { ok: false, code: 'duplicate-family' };
  const orphan = orphaned.get(key);
  if (orphan) {
    if (!detach(orphan.fontSet, orphan.face)) return { ok: false, code: 'load-failed' };
    orphaned.delete(key);
  }
  let used = snapshot.reduce((sum, item) => sum + item.byteLength, 0);
  for (const entry of orphaned.values()) used += entry.byteLength;
  for (const bytes of pending.values()) used += bytes;
  if (registered.size + pending.size + orphaned.size >= 32 || used + size > 128 * MiB)
    return { ok: false, code: 'capacity' };

  const info = Object.freeze({ family, format, byteLength: size });
  pending.set(key, size);
  try {
    let buffer: ArrayBuffer;
    try { buffer = await file.arrayBuffer(); } catch { return { ok: false, code: 'read-failed' }; }
    if (buffer.byteLength > 20 * MiB) return { ok: false, code: 'too-large' };
    if (buffer.byteLength !== size || !validHeader(buffer, format)) return { ok: false, code: 'invalid-font' };
    const descriptor = cssFamily(family)!;
    const face = new FontFace(descriptor, buffer);
    await face.load();
    // Chromium can retain descriptor quotes literally, preventing canvas family matching.
    if (face.family === descriptor && face.status === 'loaded') face.family = family;
    try {
      fontSet.add(face);
      if (!fontSet.has(face)) return { ok: false, code: 'load-failed' };
    } catch {
      if (!detach(fontSet, face)) orphaned.set(key, { face, fontSet, byteLength: size });
      return { ok: false, code: 'load-failed' };
    }
    registered.set(key, { info, face, fontSet });
  } catch {
    return { ok: false, code: 'load-failed' };
  } finally {
    pending.delete(key);
  }
  publish();
  return { ok: true, value: info };
}

export function removeCustomFont(family: string): FontResult<CustomFont> {
  const key = familyKey(family);
  const entry = registered.get(key);
  if (!entry) return { ok: false, code: 'not-found' };
  if (!detach(entry.fontSet, entry.face)) return { ok: false, code: 'remove-failed' };
  registered.delete(key);
  publish();
  return { ok: true, value: entry.info };
}

function systemList(names: string[], limit: number) {
  const unique = mergeFontFamilies(names.filter(name => typeof name === 'string' && cssFamily(name)), []);
  if (unique.length) knownSystem = new Set(unique.map(familyKey));
  return unique.slice(0, limit);
}

export async function listJapaneseSystemFonts(): Promise<string[]> {
  try {
    const native = await listNativeSystemFonts();
    if (Array.isArray(native)) {
      const families = systemList(native, 400);
      if (families.length) return families;
    }
  } catch { /* Continue with the browser API. */ }
  try {
    const win = window as Window & { queryLocalFonts?: () => Promise<{ family: string }[]> };
    const fonts = await win.queryLocalFonts?.();
    if (fonts) {
      const families = systemList(fonts.map(font => font.family), 80);
      if (families.length) return families;
    }
  } catch { /* Permission denied or unavailable. */ }
  return [...DEFAULT_JAPANESE_MANGA_FONTS];
}

export async function listAvailableJapaneseFonts(): Promise<string[]> {
  return mergeFontFamilies(await listJapaneseSystemFonts(), snapshot.map(font => font.family));
}
