import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { registerNativeGlyphRasterizer } from '../src/text/native-glyph';
import { createTextLayerData, rasterizeTextLayer } from '../src/text/text-layer';
import { rasterizeNativeGlyph } from '../src/platform/browser/native-glyph';

afterEach(() => {
  registerNativeGlyphRasterizer(rasterizeNativeGlyph);
  vi.unstubAllGlobals();
});

const layouts = [
  {}, { align: 'center' as const, maxWidth: 50 }, { vertical: true },
  { pathPoints: [{ x: 0, y: 5 }, { x: 60, y: 5 }] },
  { vertical: true, text: '|漫《ま》A{{12}}', japaneseTypeset: { ruby: true, boutenStyle: 'dot' as const } },
];
const render = (options: Parameters<typeof createTextLayerData>[0]) =>
  rasterizeTextLayer(createTextLayerData({ text: 'A漫1', scale: 2, ...options }), 64, 64,
    new Uint8ClampedArray(4096).fill(128));
const digest = (pixels: Uint8ClampedArray) => createHash('sha256').update(pixels).digest('hex');

it('M32-03 preserves masked legacy pixels and three-argument native calls', () => {
  const provider = vi.fn((_char: string, width: number, height: number) =>
    ({ width, height, sampleAlpha: () => 133 }));
  registerNativeGlyphRasterizer(provider);
  const hashes = layouts.map(layout => digest(render(layout)));
  expect(layouts.map(layout => digest(render({ ...layout, fontFamily: ' ', bold: false, italic: false })))).toEqual(hashes);
  expect(provider.mock.calls.every(call => call.length === 3 && /[漫ま]/u.test(call[0]))).toBe(true);
  expect(hashes).toMatchInlineSnapshot(`
    [
      "dfb0a7dbb5b93eb5873696c6933da25712d8b05edf1da87e54a07e7b9382018f",
      "757dbd49980a07335351e8cafdd713b5701f4ef3eff32993104a704e2b752da6",
      "fa138d010ca439ff0badbe1ace46036658e0a120aaaa7e2c0e44266c0cda1304",
      "53865849905c232e3e3d81415dd3b3d099209a73e4c0eb6ddcb6fca440d91416",
      "427e12ba383c5fd8760edc12fb305ae0872c6cf0a6930668ccfcd215b6adf747",
    ]
  `);
  registerNativeGlyphRasterizer(() => null);
  expect(layouts.map(layout => digest(render(layout)))).toMatchInlineSnapshot(`
    [
      "88009b53850626f7375b7c24e29d4232b2a6239cbdcd10a398803431a772ef17",
      "4976a1f874f160bf25cbef06ba1edc5bda2dd94289ae5f7e9f00ac23d8ac6914",
      "2e18209e68a1fc21e5b1610c6719407be7fe3e8a169cad5559493a89bcff829d",
      "fc80c4bc2b0337c849af5c72a44a87a20fc3cfcd91047ae466c4aa8d079cbaf3",
      "196ed029d7fc7bb85414960d94185c04d982a5124075b6306fa49e9627eb2d14",
    ]
  `);
});

it('routes explicit styles to Latin, Japanese, ruby and paired digits while retaining bitmap fallbacks', () => {
  const style = { fontFamily: '漫画', bold: true, italic: true };
  const provider = vi.fn(() => null);
  registerNativeGlyphRasterizer(provider);
  for (const layout of layouts) {
    const fallback = render(layout);
    provider.mockClear();
    expect(digest(render({ ...layout, ...style }))).toBe(digest(fallback));
    const calls = provider.mock.calls as unknown as [string, number, number, typeof style][];
    expect(calls.map(call => call[0])).toEqual('japaneseTypeset' in layout ? ['漫', 'A', '1', '2', 'ま'] : ['A', '漫', '1']);
    for (const call of calls) expect(call[3]).toEqual(style);
  }
  provider.mockClear();
  render({ ...style, text: ' \t　' });
  expect(provider).not.toHaveBeenCalled();
});

it('M32-02 / M32-04 isolates canvas family tokens and enforces scratch, count and byte limits', async () => {
  const { renderBalloonWithText } = await import('../src/ui/palettes/balloon-render');
  const { clearGlyphCache } = await import('../src/platform/browser/native-glyph');
  const fonts: string[] = [];
  const context = {
    font: '', clearRect() {}, beginPath() {}, ellipse() {}, clip() {}, putImageData() {},
    createImageData: (w: number, h: number) => new ImageData(w, h),
    measureText: () => ({}), fillText() { fonts.push(this.font); },
    getImageData: (_x: number, _y: number, w: number, h: number) => new ImageData(w, h),
  };
  vi.stubGlobal('OffscreenCanvas', class { getContext() { return context; } });
  const color = { r: 0, g: 0, b: 0, a: 255 };
  const balloon = (name: string) => renderBalloonWithText({
    id: 'b', shape: 'ellipse', cx: 50, cy: 50, rx: 48, ry: 48, tails: [], fillColor: color,
    strokeColor: color, strokeWidth: 1, text: 'A', vertical: false,
  }, 100, 100, name);
  const stack = '"Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic", YuGothic, Meiryo, "Noto Sans CJK JP", "Noto Sans JP", "MS Gothic", sans-serif';
  rasterizeNativeGlyph('字', 10, 12);
  expect(fonts.pop()).toBe('9px ' + stack);
  const fontFamily = 'a"\\,<tag>()';
  const token = '"a\\22 \\5C ,<tag>()"';
  balloon(fontFamily);
  expect(fonts.pop()).toContain('px ' + token + ', sans-serif');
  for (const name of ['字\u2028', 'x\u0000', 'a\u2066', 'a'.repeat(257), '\udfff', '']) {
    balloon(name);
    expect(fonts.pop()).toMatch(/px sans-serif$/);
    clearGlyphCache();
    rasterizeNativeGlyph('字', 10, 12, { fontFamily: name, bold: true });
    expect(fonts.pop()).toBe('bold 9px ' + stack);
  }
  for (const style of [{ fontFamily }, { fontFamily: 'b' }, { fontFamily, bold: true },
    { fontFamily, italic: true }, { fontFamily, bold: true, italic: true }]) {
    for (let i = 0; i < 2; i++) rasterizeNativeGlyph('A', 10, 12, style);
  }
  expect(fonts).toHaveLength(5);
  expect(fonts[4]).toBe('italic bold 9px ' + token + ', ' + stack);
  rasterizeNativeGlyph('A', 11, 12, { fontFamily });
  expect(fonts).toHaveLength(6);
  for (const [limit, size] of [[512, 2], [4, 2048]]) {
    clearGlyphCache();
    fonts.length = 0;
    for (let i = 0; i < limit; i++) rasterizeNativeGlyph('A', size, size, { fontFamily: 'F' + i });
    rasterizeNativeGlyph('A', size, size, { fontFamily: 'F0' });
    expect(fonts).toHaveLength(limit);
    if (size === 2048) expect(fonts[0]).toContain('942px');
    rasterizeNativeGlyph('A', size, size, { fontFamily: 'extra' });
    rasterizeNativeGlyph('A', size, size, { fontFamily: 'F0' });
    expect(fonts).toHaveLength(limit + 2);
  }
});
