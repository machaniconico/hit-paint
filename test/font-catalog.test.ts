import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DEFAULT_JAPANESE_MANGA_FONTS, getCustomFonts, importCustomFont, listAvailableJapaneseFonts,
  listJapaneseSystemFonts, removeCustomFont, subscribeCustomFonts, supportsCustomFonts,
} from '../src/platform/browser/font-catalog';
import { rasterizeNativeGlyph } from '../src/platform/browser/native-glyph';

const tt = 65536, otto = 0x4f54544f;
const signatures = { ttf: tt, otf: otto, woff: 0x774f4646, woff2: 0x774f4632 };
const MiB = 1024 * 1024;
function file(format: keyof typeof signatures = 'ttf', signature = signatures[format], size = 64) {
  const buffer = new ArrayBuffer(size);
  const view = new DataView(buffer);
  view.setUint32(0, signature);
  if (format.startsWith('woff')) {
    view.setUint32(4, otto);
    view.setUint32(8, size);
    view.setUint16(12, 1);
    view.setUint32(16, 28);
  } else view.setUint16(4, 1);
  const arrayBuffer = vi.fn(async () => buffer);
  return { input: { name: '漫画.' + format.toUpperCase(), size, arrayBuffer } as unknown as File, view, arrayBuffer };
}
const faces = new Set<FontFace>();
const load = vi.fn(async () => {});
const notify = vi.fn();
let unsubscribe: () => void;
beforeEach(() => {
  vi.stubGlobal('FontFace', class {
    load = load;
    constructor(public family: string) {}
  });
  Object.defineProperty(document, 'fonts', { configurable: true, value: faces });
  unsubscribe = subscribeCustomFonts(notify);
});
afterEach(() => {
  unsubscribe();
  vi.restoreAllMocks();
  for (const face of getCustomFonts()) removeCustomFont(face.family);
  Reflect.deleteProperty(document, 'fonts');
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([['ttf', tt], ['otf', tt], ['otf', otto], ['woff', signatures.woff], ['woff2', signatures.woff2]] as const)(
  'M32-01 registers %s %i exactly once', async (format, signature) => {
    const before = getCustomFonts();
    const result = await importCustomFont(file(format, signature).input);
    expect(result).toEqual({ ok: true, value: { family: '漫画', format, byteLength: 64 } });
    expect(getCustomFonts()).not.toBe(before);
    expect(Object.isFrozen(getCustomFonts())).toBe(true);
    expect([...faces].map(f => f.family)).toEqual(['"漫画"']);
    expect(load).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(removeCustomFont('漫画').ok).toBe(true);
    expect(removeCustomFont('漫画')).toEqual({ ok: false, code: 'not-found' });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(faces.size).toBe(0);
  });

it('M32-02 validates size, signature, directory, flavor and compressed metadata before decode', async () => {
  const { input, arrayBuffer } = file();
  for (const size of [0, 11, 20 * MiB + 1]) {
    expect(await importCustomFont({ ...input, size } as File)).toMatchObject({ code: size > 11 ? 'too-large' : 'invalid-font' });
  }
  expect(await importCustomFont({ ...input, name: 'bad.ttc' } as File)).toMatchObject({ code: 'invalid-extension' });
  expect(arrayBuffer).not.toHaveBeenCalled();
  for (const invalid of [file('ttf', otto), file('otf', 0x74746366), file('ttf', tt, 27), file('woff2', tt)]) {
    expect(await importCustomFont(invalid.input)).toMatchObject({ code: 'invalid-font' });
  }
  for (const [offset, value] of [[4, 0], [8, 63], [12, 0], [16, 27], [16, 64 * MiB + 1]]) {
    const woff = file('woff');
    woff.view.setUint32(offset, value);
    expect(await importCustomFont(woff.input)).toMatchObject({ code: 'invalid-font' });
  }
  expect(load).not.toHaveBeenCalled();
  expect((await importCustomFont(file('ttf', tt, 20 * MiB).input)).ok).toBe(true);
});

it.each([
  ['woff', 44, 0],
  ['woff', 63, 0],
  ['woff2', 48, 0],
  ['woff2', 64, 16],
] as const)('M32-02 rejects truncated %s (%i bytes, %i compressed bytes) before decode', async (format, size, totalCompressedSize) => {
  const { input, view } = file(format, signatures[format], size);
  view.setUint32(4, tt);
  if (format === 'woff2') view.setUint32(20, totalCompressedSize);

  expect(await importCustomFont(input)).toEqual({ ok: false, code: 'invalid-font' });
  expect(load).not.toHaveBeenCalled();
});

it('M32-02 keeps reservations private, normalizes names and rejects reserved families', async () => {
  const { input } = file();
  const before = getCustomFonts();
  const first = importCustomFont(input, ' Ａ　 B・書体 (2) ');
  expect(getCustomFonts()).toBe(before);
  for (const name of ['a b・書体 (2)', 'Yu Gothic', 'YuGothic', 'ＳＥＲＩＦ', 'inherit', 'ui-rounded']) {
    expect(await importCustomFont(input, name)).toMatchObject({ code: 'duplicate-family' });
  }
  for (const name of ['', '...', 'x\n', '字\u202e', '\ud800A', 'a"b', 'Ｐ，', '字'.repeat(81)]) {
    expect(await importCustomFont(input, name)).toMatchObject({ code: 'invalid-name' });
  }
  expect(await first).toMatchObject({ value: { family: 'A B・書体 (2)' } });
  expect(notify).toHaveBeenCalledTimes(1);
});

it('counts pending bytes and slots', async () => {
  const large = file('ttf', tt, 16 * MiB).input;
  const small = file().input;
  const batch = Array.from({ length: 8 }, (_, i) => importCustomFont(large, 'Font' + i));
  expect(await importCustomFont(small)).toMatchObject({ code: 'capacity' });
  await Promise.all(batch);
  removeCustomFont('Font0');
  const rest = Array.from({ length: 25 }, (_, i) => importCustomFont(small, 'Small' + i));
  expect(await importCustomFont(small)).toMatchObject({ code: 'capacity' });
  await Promise.all(rest);
  expect(getCustomFonts()).toHaveLength(32);
});

it('rolls back failed reads, loads and partial adds and verifies deletion', async () => {
  const { input, arrayBuffer } = file();
  arrayBuffer.mockRejectedValueOnce(Error());
  expect(await importCustomFont(input)).toMatchObject({ code: 'read-failed' });
  load.mockRejectedValueOnce(Error());
  expect(await importCustomFont(input)).toMatchObject({ code: 'load-failed' });
  vi.spyOn(faces, 'add').mockImplementationOnce(face => { Set.prototype.add.call(faces, face); throw Error(); });
  expect(await importCustomFont(input)).toMatchObject({ code: 'load-failed' });
  expect(faces.size).toBe(0);
  expect(notify).not.toHaveBeenCalled();
  expect((await importCustomFont(input)).ok).toBe(true);
  vi.spyOn(faces, 'delete').mockReturnValueOnce(false);
  expect(removeCustomFont('漫画')).toMatchObject({ code: 'remove-failed' });
  expect(notify).toHaveBeenCalledTimes(1);
  expect(getCustomFonts()).toHaveLength(1);
});

it('M32-02 blocks duplicate live faces until a failed add can be rolled back', async () => {
  const { input } = file();
  const add = vi.spyOn(faces, 'add').mockImplementationOnce(face => {
    Set.prototype.add.call(faces, face);
    throw Error('failed after insertion');
  });
  vi.spyOn(faces, 'delete').mockReturnValueOnce(false).mockReturnValueOnce(false);
  expect(await importCustomFont(input, 'Custom')).toMatchObject({ code: 'load-failed' });
  expect(faces.size).toBe(1);
  const retry = await importCustomFont(input, 'CUSTOM');
  expect(faces.size).toBe(1);
  expect(retry).toMatchObject({ code: 'load-failed' });
  expect(load).toHaveBeenCalledTimes(1);
  expect(add).toHaveBeenCalledTimes(1);
  expect(getCustomFonts()).toHaveLength(0);
  expect(notify).not.toHaveBeenCalled();
  expect((await importCustomFont(input, 'Custom')).ok).toBe(true);
  expect(faces.size).toBe(1);
  expect(getCustomFonts()).toHaveLength(1);
});

it('M32-02 reserves bytes and a slot for an orphan until cleanup succeeds', async () => {
  const large = file('ttf', tt, 16 * MiB).input;
  const small = file().input;
  vi.spyOn(faces, 'add').mockImplementationOnce(face => {
    Set.prototype.add.call(faces, face);
    throw Error('failed after insertion');
  });
  vi.spyOn(faces, 'delete').mockImplementationOnce(() => { throw Error('still attached'); });
  expect(await importCustomFont(large, 'Orphan')).toMatchObject({ code: 'load-failed' });
  for (let i = 0; i < 7; i++) expect((await importCustomFont(large, 'Large' + i)).ok).toBe(true);
  expect(await importCustomFont(small)).toMatchObject({ code: 'capacity' });
  removeCustomFont('Large0');
  for (let i = 0; i < 25; i++) expect((await importCustomFont(small, 'Small' + i)).ok).toBe(true);
  expect(await importCustomFont(small)).toMatchObject({ code: 'capacity' });
  expect((await importCustomFont(small, 'Orphan')).ok).toBe(true);
  expect(faces.size).toBe(32);
  expect(getCustomFonts()).toHaveLength(32);
});

it('merges the latest custom snapshot beyond caps and restores system collisions', async () => {
  const local = vi.fn(async () => Array.from({ length: 90 }, (_, i) => ({ family: 'Local' + i })));
  vi.stubGlobal('queryLocalFonts', local);
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke: async () => Array.from({ length: 410 }, (_, i) => 'Native' + i) });
  await importCustomFont(file().input, 'LOCAL1');
  expect(local).not.toHaveBeenCalled();
  expect(await listAvailableJapaneseFonts()).toHaveLength(401);
  expect(local).not.toHaveBeenCalled();
  vi.stubGlobal('__TAURI_INTERNALS__', undefined);
  const options = await listAvailableJapaneseFonts();
  expect(options).toHaveLength(80);
  expect(options).toContain('LOCAL1');
  expect(options).not.toContain('Local1');
  removeCustomFont('local1');
  expect(await listAvailableJapaneseFonts()).toContain('Local1');
  expect(await importCustomFont(file().input, 'LOCAL1')).toMatchObject({ code: 'duplicate-family' });
  local.mockRejectedValueOnce(Error());
  expect(await listJapaneseSystemFonts()).toEqual(DEFAULT_JAPANESE_MANGA_FONTS);
});

it('keeps listing available without registration support', async () => {
  vi.stubGlobal('FontFace', undefined);
  expect(supportsCustomFonts()).toBe(false);
  expect(await importCustomFont(file().input)).toMatchObject({ code: 'unsupported' });
  expect(await listAvailableJapaneseFonts()).toEqual(DEFAULT_JAPANESE_MANGA_FONTS);
});

it('M32-04 invalidates both caches before publishing only successful mutations', async () => {
  const fillText = vi.fn();
  vi.stubGlobal('OffscreenCanvas', class {
    getContext() { return { fillText, clearRect() {}, getImageData: () => new ImageData(5, 7) }; }
  });
  function render() {
    rasterizeNativeGlyph('漫', 5, 7);
    rasterizeNativeGlyph('A', 5, 7, { fontFamily: '漫画' });
  }
  const stop = subscribeCustomFonts(render);
  render();
  await importCustomFont(file().input);
  await listJapaneseSystemFonts();
  await importCustomFont(file().input);
  render();
  expect(fillText).toHaveBeenCalledTimes(4);
  removeCustomFont('漫画');
  await importCustomFont(file().input);
  stop();
  expect(fillText).toHaveBeenCalledTimes(8);
});
