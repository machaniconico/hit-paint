// @vitest-environment node
/// <reference types="vite/client" />
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { gzipSync, inflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PaintBook, PaintDocument, RGBA, TextLayerData } from '../../src/types';

type Style = 'none' | 'sesame' | 'dot' | 'circle' | 'filled-circle' | 'triangle' | 'double-circle';
type Settings = {
  enabled?: boolean; ruby?: boolean; rubyScale?: number; rubyOffsetPx?: number;
  autoTatechuyoko?: boolean; kinsoku?: boolean; boutenStyle?: Style; maxColumnHeightPx?: number;
};
type Data = TextLayerData & { japaneseTypeset?: Settings };
type Direction = 'horizontal' | 'vertical';
type Rect = { x: number; y: number; width: number; height: number };
type Item = Rect & { trackIndex: number } & (
  { kind: 'base' | 'ruby' | 'tatechuyoko'; text: string; rotateDeg: 0 | 90 } |
  { kind: 'bouten'; style: Exclude<Style, 'none'> }
);
type Layout = {
  items: readonly Item[];
  tracks: readonly { baseText: string; mainOffsetPx: number; mainExtentPx: number }[];
  width: number; height: number;
};
type CellOptions = Omit<Settings, 'enabled' | 'maxColumnHeightPx'> & {
  direction: Direction; cellWidthPx: number; cellHeightPx: number;
  letterSpacingPx?: number; wrapLimitPx?: number; align?: TextLayerData['align'];
};
type Token = ReturnType<typeof literal | typeof ruby | typeof pair> | { kind: 'break' };
type Parse = (input: string, options?: { autoTatechuyoko?: boolean }) => readonly Token[];
type Place = (input: string, options: CellOptions) => Layout;
type Stamp = (pixels: Uint8ClampedArray, width: number, height: number, box: Rect,
  item: { kind: 'glyph'; text: string; rotateDeg: 0 | 90 } |
    { kind: 'bouten'; style: Exclude<Style, 'none'> },
  color: RGBA, alpha: number, mask: Uint8ClampedArray | null) => void;

const ink = { r: 19, g: 37, b: 53, a: 255 };
const black = { r: 0, g: 0, b: 0, a: 255 };
const directions = ['horizontal', 'vertical'] as const;
const textApi = () => import('../../src/text/text-layer');
const literal = (grapheme: string) => ({ kind: 'literal' as const, graphemes: [grapheme] });
const literals = (source: string) => [...source].map(literal);
const ruby = (base: string[], reading: string[]) => ({ kind: 'ruby' as const, base, reading });
const pair = (source: 'auto' | 'explicit', payload: string) =>
  ({ kind: 'tatechuyoko' as const, source, graphemes: [...payload] });
const hardBreak = { kind: 'break' } as const;
const bases = (layout: Layout) => layout.tracks.map(t => t.baseText);
const size = ({ width, height }: { width: number; height: number }) => [width, height];
const box = ({ x, y, width, height }: Rect) => [x, y, width, height];
const glyph = (kind: 'base' | 'ruby' | 'tatechuyoko', text: string, x: number, y: number,
  width: number, height: number, trackIndex = 0, rotateDeg: 0 | 90 = 0): Item =>
  ({ kind, text, x, y, width, height, trackIndex, rotateDeg });
const mark = (style: Exclude<Style, 'none'>, x: number, y: number, d: number): Item =>
  ({ kind: 'bouten', style, x, y, width: d, height: d, trackIndex: 0 });
const legacy = (text: string, extra: Partial<Data> = {}): Data =>
  ({ text, x: 0, y: 0, color: ink, scale: 1, ...extra });
const active = (text: string, japaneseTypeset: Settings = {}, extra: Partial<Data> = {}): Data =>
  legacy(text, { japaneseTypeset, ...extra });

function requiredFunction<T>(module: object, name: string): T {
  const value: unknown = Reflect.get(module, name);
  expect(value, `public export ${name}`).toBeTypeOf('function');
  return value as T;
}

async function parser() {
  return requiredFunction<Parse>(await import('../../src/domain/manga/japanese-typeset'), 'parseJapaneseText');
}

async function layoutEngine() {
  const layout = requiredFunction<Place>(
    await import('../../src/domain/manga/japanese-typeset'), 'layoutJapaneseCells',
  );
  return (source: string, direction: Direction = 'horizontal', options: Partial<CellOptions> = {}) =>
    layout(source, { direction, cellWidthPx: 5, cellHeightPx: 7, ...options });
}

const stampBox = async () => requiredFunction<Stamp>(await import('../../src/text/index'), 'drawTypesetGlyphBox');

async function usingProvider(run: (register: typeof import('../../src/text/native-glyph')['registerNativeGlyphRasterizer']) => void | Promise<void>) {
  const native = await import('../../src/text/native-glyph');
  const { installBrowserCapabilities } = await import('../../src/browser-bootstrap');
  native.registerNativeGlyphRasterizer(() => null);
  try {
    await run(native.registerNativeGlyphRasterizer);
  } finally {
    installBrowserCapabilities();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Parser and segmentation', () => {
  it('M3-1-01 / C-02 parses explicit, implicit and escaped ruby', async () => {
    const parse = await parser();
    expect(parse('｜超電磁砲《レールガン》｜A\\|B《a\\》b》かな𠮷々《よし》')).toEqual([
      ruby([...'超電磁砲'], [...'レールガン']), ruby(['A', '|', 'B'], ['a', '》', 'b']),
      literal('か'), literal('な'), ruby(['𠮷', '々'], ['よ', 'し']),
    ]);
    expect(parse('|A《a》')).toEqual([ruby(['A'], ['a'])]);
    expect(parse('\\｜A\\《a\\》')).toEqual(literals('｜A《a》'));
    expect(parse('かな《か》ABC《a》')).toEqual(literals('かな《か》ABC《a》'));
    expect(parse('|12《!?》')).toEqual([ruby(['1', '2'], ['!', '?'])]);
    expect(parse('\\|\\{\\}\\\\')).toEqual(literals('|{}\\'));
    expect(parse('<b>Ａ&amp;</b>')).toEqual(literals('<b>Ａ&amp;</b>'));
  });

  it('M3-1-02 preserves failed candidates and recovers after real CRLF, CR and LF', async () => {
    const parse = await parser();
    const failed = '｜漢字《》{{12345}}漢字《x《y》';
    expect(parse(failed + '\r\n{{A1}}\r42\n!?')).toEqual([
      ...literals(failed), hardBreak, pair('explicit', 'A1'), hardBreak, pair('auto', '42'),
      hardBreak, pair('auto', '!?'),
    ]);
    for (const source of ['｜字《12', '{{A1', '\\q', '{{}}', '{{Ａ}}', 'A\\',
      '｜ 《r》', '|A《　》', '|A《x|y》', '|A《x\\》12', '{{{12}}}', '{{A B}}', '{{A\\!}}',
      '《字》', '{A}', '|A《{{12}}》']) {
      expect(parse(source), source).toEqual(literals(source));
    }
    expect(parse('{{1\u0301}}')).toEqual([
      literal('{'), literal('{'), literal('1\u0301'), literal('}'), literal('}'),
    ]);
    expect(parse('\\\\')).toEqual([literal('\\')]);
    expect(parse('|{{12}}')).toEqual([literal('|'), pair('explicit', '12')]);
    expect(parse('\\{{12}}')).toEqual([literal('{'), literal('{'), pair('auto', '12'), ...literals('}}')]);
    expect(parse('｜\u0301A《x》')).toEqual([literal('｜\u0301'), ...literals('A《x》')]);
    expect(parse('|A《\u0301x》')).toEqual([literal('|'), literal('A'), literal('《\u0301'), ...literals('x》')]);
    expect(parse('|字《12\n{{A1}}')).toEqual([...literals('|字《12'), hardBreak, pair('explicit', 'A1')]);
  });

  it('M3-1-03 / C-13 segments Unicode 16 deterministically in bases, readings and wrapping', async () => {
    const parse = await parser();
    const layout = await layoutEngine();
    const clusters = ['A\u0301', 'か\u3099', '𠮷\u{E0100}', '👩🏽‍🚀', '🇯🇵', '1️⃣',
      '\u1100\u1161\u11A8', '\u0915\u094D\u0937', 'A\u200D'];
    const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
    const forbiddenSegmenter = vi.fn(() => { throw new Error('Uses host segmentation'); });
    try {
      for (const value of [forbiddenSegmenter, undefined]) {
        Object.defineProperty(Intl, 'Segmenter', { configurable: true, value });
        for (const cluster of clusters) {
          expect(parse(cluster)).toEqual([literal(cluster)]);
          expect(parse(`|${cluster}《${cluster}》`)).toEqual([ruby([cluster], [cluster])]);
          for (const direction of directions) {
            expect(bases(layout(cluster + 'B', direction, {
              wrapLimitPx: direction === 'horizontal' ? 5 : 7,
            }))).toEqual([cluster, 'B']);
          }
        }
        expect(parse('🇯🇵🇺🇸🇨')).toEqual(['🇯🇵', '🇺🇸', '🇨'].map(literal));
        expect(parse('🇯🇵🇺')).toEqual(['🇯🇵', '🇺'].map(literal));
        expect(parse('𠮷\u{E0100}《よし》')).toEqual([ruby(['𠮷\u{E0100}'], ['よ', 'し'])]);
      }
    } finally {
      if (descriptor) Object.defineProperty(Intl, 'Segmenter', descriptor);
      else Reflect.deleteProperty(Intl, 'Segmenter');
    }
    expect(forbiddenSegmenter).not.toHaveBeenCalled();

    const whitespace = '\u0009\u000A\u000B\u000C\u000D\u0020\u0085\u00A0\u1680' +
      '\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000';
    expect([...whitespace]).toHaveLength(25);
    for (const space of whitespace) {
      if (space === '\r' || space === '\n') continue;
      expect(parse(space)).toEqual([literal(space)]);
      expect(layout(space, 'horizontal', { boutenStyle: 'dot' })).toEqual({
        items: [], tracks: [{ baseText: space, mainOffsetPx: 0, mainExtentPx: 5 }], width: 5, height: 7,
      });
    }
    for (const nonWhitespace of ['\u200B', '\uFEFF', ' \u0301']) {
      expect(layout(nonWhitespace, 'horizontal', { boutenStyle: 'dot' }).items.map(i => i.kind))
        .toEqual(['base', 'bouten']);
    }
  });

  it('M3-1-04 bounds ruby grammar and scanning over 100,000 code units', async () => {
    const parse = await parser();
    const boundary = 'A\u0301'.repeat(64);
    const reading = 'か\u3099'.repeat(128);
    expect(parse(`|${boundary}《${reading}》`)).toEqual([
      ruby(Array(64).fill('A\u0301'), Array(128).fill('か\u3099')),
    ]);
    for (const source of [
      `|${'A'.repeat(65)}《x》`, `|A《${'x'.repeat(129)}》`, `${'字'.repeat(65)}《12》`,
    ]) expect(parse(source)).toEqual(literals(source));
    expect(parse(`${'字'.repeat(64)}《x》`)).toEqual([ruby(Array(64).fill('字'), ['x'])]);

    // Count explicit string work as well as checking complete output. Adversarial inputs
    // also exercise index-based scanners under the test timeout.
    for (const source of ['｜'.repeat(100_000), '{'.repeat(100_000), '漢《'.repeat(50_000)]) {
      const codePointAt = String.prototype.codePointAt;
      const indexOf = String.prototype.indexOf;
      let visits = 0;
      const points = vi.spyOn(String.prototype, 'codePointAt').mockImplementation(function (this: string, pos) {
        visits += 1;
        return codePointAt.call(this, pos);
      });
      const search = vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (this: string, value, from = 0) {
        const found = indexOf.call(this, value, from);
        visits += Math.max(0, (found < 0 ? this.length : found) - from) + 1;
        return found;
      });
      let decoded: readonly Token[];
      let elapsed: number;
      try {
        const start = performance.now();
        decoded = parse(source);
        elapsed = performance.now() - start;
      } finally {
        points.mockRestore();
        search.mockRestore();
      }
      expect(visits).toBeLessThanOrEqual(32 * source.length);
      expect(elapsed).toBeLessThan(5_000);
      expect(decoded).toHaveLength(100_000);
      expect(decoded.map((token, i) => token.kind === 'literal' &&
        token.graphemes.length === 1 && token.graphemes[0] === source[i]).every(Boolean)).toBe(true);
    }
  }, 20_000);

  it('M3-1-05 groups automatic pairs and explicit spans without rescanning payloads', async () => {
    const parse = await parser();
    const layout = await layoutEngine();
    const source = '12 123 １２ 1 42 !?? ?? ?! !! {{A12}}';
    const space = literal(' ');
    expect(parse(source)).toEqual([
      pair('auto', '12'), ...literals(' 123 １２ 1 '), pair('auto', '42'), space,
      pair('auto', '!?'), literal('?'), space, pair('auto', '??'), space,
      pair('auto', '?!'), space, pair('auto', '!!'), space, pair('explicit', 'A12'),
    ]);
    expect(parse(source, { autoTatechuyoko: false })).toEqual([
      ...literals(source.slice(0, -7)), pair('explicit', 'A12'),
    ]);
    expect(parse('1{{A}}2 1️⃣2 1２ 12\n34 {{aZ!?}}')).toEqual([
      literal('1'), pair('explicit', 'A'), literal('2'), space, literal('1️⃣'), literal('2'),
      ...literals(' 1２ '), pair('auto', '12'), hardBreak, pair('auto', '34'), space, pair('explicit', 'aZ!?'),
    ]);
    expect(layout('{{A12}}', 'horizontal', { wrapLimitPx: 11 }).items).toEqual([
      glyph('base', 'A', 0, 0, 5, 7), glyph('base', '1', 6, 0, 5, 7),
      glyph('base', '2', 0, 9, 5, 7, 1),
    ]);
    expect(bases(layout('12{{!?}}', 'vertical', { wrapLimitPx: 7, autoTatechuyoko: false })))
      .toEqual(['1', '2!?']);
    expect(layout('|12《!?》', 'vertical', { ruby: false }).items.map(i => i.kind)).toEqual(['base', 'base']);
    expect(layout('12!?', 'horizontal', { autoTatechuyoko: true }).items.map(i => i.kind))
      .toEqual(['base', 'base', 'base', 'base']);
  });
});

describe('Integer layout', () => {
  it('M3-1-06 lays out right-to-left columns and top-to-bottom rows and preserves empty tracks', async () => {
    const layout = await layoutEngine();
    const horizontal = layout('A\r\n\rB\n');
    const vertical = layout('A\r\n\rB\n', 'vertical');
    for (const result of [horizontal, vertical]) expect(bases(result)).toEqual(['A', '', 'B', '']);
    expect(horizontal.items).toEqual([
      glyph('base', 'A', 0, 0, 5, 7), glyph('base', 'B', 0, 18, 5, 7, 2),
    ]);
    expect(vertical.items).toEqual([
      glyph('base', 'A', 21, 0, 5, 7), glyph('base', 'B', 7, 0, 5, 7, 2),
    ]);
    expect(size(horizontal)).toEqual([5, 34]);
    expect(size(vertical)).toEqual([26, 7]);
    for (const direction of directions) {
      expect(layout('', direction)).toEqual({ items: [], tracks: [], width: 0, height: 0 });
      const empty = layout('\n\n', direction, { boutenStyle: 'circle', align: 'right', wrapLimitPx: 100 });
      expect(empty.tracks).toEqual(Array(3).fill({ baseText: '', mainOffsetPx: 0, mainExtentPx: 0 }));
      expect(empty.items).toEqual([]);
      expect(size(empty)).toEqual(direction === 'horizontal' ? [0, 25] : [19, 0]);
    }
  });

  it('M3-1-07 / C-07 hangs exactly the start-forbidden set on soft wraps', async () => {
    const layout = await layoutEngine();
    const start = '。、，．」』】）！？ーぁぃぅぇぉっゃゅょァィゥェォッャュョ…‥・:;〕〉》)]}!?.,';
    for (const direction of directions) {
      const h = direction === 'horizontal';
      const wrapLimitPx = h ? 11 : 15;
      const result = layout('あい。、う', direction, { wrapLimitPx });
      expect(bases(result)).toEqual(['あい。、', 'う']);
      expect(result.tracks[0].mainExtentPx).toBe(h ? 23 : 31);
      expect(h ? result.width : result.height).toBe(h ? 23 : 31);
      expect(bases(layout('あい。、う', direction, { wrapLimitPx, kinsoku: false })))
        .toEqual(['あい', '。、', 'う']);
      expect(bases(layout('あい\n。う', direction, { wrapLimitPx }))).toEqual(['あい', '。う']);
      for (const char of start) {
        expect(bases(layout(`あい${char}う`, direction, { wrapLimitPx })), char)
          .toEqual([`あい${char}`, 'う']);
      }
      for (const char of ['–', '-', '〜', '：', '；', '｀', '　', '\t']) {
        expect(bases(layout(`あい${char}う`, direction, { wrapLimitPx })), char)
          .toEqual(['あい', `${char}う`]);
      }
      expect(bases(layout('あい、\u0301う', direction, { wrapLimitPx }))).toEqual(['あい、\u0301', 'う']);
      expect(bases(layout('あい|、A《x》う', direction, { wrapLimitPx }))).toEqual(['あい、A', 'う']);
      expect(bases(layout('あい| A《、》う', direction, { wrapLimitPx }))).toEqual(['あい', ' A', 'う']);
      expect(bases(layout('あい {{!?}}う', direction, { wrapLimitPx })))
        .toEqual(['あい', ' !?', 'う']);
    }
    expect(bases(layout('あい{{!?}}う', 'vertical', { wrapLimitPx: 15 }))).toEqual(['あい!?', 'う']);
    expect(bases(layout('あい{{A!}}う', 'vertical', { wrapLimitPx: 15 }))).toEqual(['あい', 'A!う']);
  });

  it('M3-1-08 / C-07 moves maximal opening suffixes and keeps oversized and empty-fit units whole', async () => {
    const layout = await layoutEngine();
    for (const direction of directions) {
      const h = direction === 'horizontal';
      const m = h ? 5 : 7;
      const wrapLimitPx = 2 * m + 1;
      expect(bases(layout('あ「い', direction, { wrapLimitPx }))).toEqual(['あ', '「い']);
      expect(bases(layout('あ「い', direction, { wrapLimitPx, kinsoku: false }))).toEqual(['あ「', 'い']);
      for (const open of '「『【（〔〈《([{') {
        expect(bases(layout(`あ${open}い`, direction, { wrapLimitPx })), open).toEqual(['あ', open + 'い']);
      }
      expect(bases(layout('あ「『いう', direction, { wrapLimitPx: 3 * m + 2 })))
        .toEqual(['あ', '「『い', 'う']);
      expect(bases(layout('あ「い', direction, { wrapLimitPx: m }))).toEqual(['あ', '「い']);
      expect(bases(layout('「い', direction, { wrapLimitPx: m }))).toEqual(['「い']);
      const onlyOpeners = '「'.repeat(128) + 'い';
      expect(bases(layout(onlyOpeners, direction, { wrapLimitPx: m }))).toEqual([onlyOpeners]);
      expect(bases(layout('|ABC《x》Z', direction, { wrapLimitPx: m }))).toEqual(['ABC', 'Z']);
      expect(bases(layout('AB', direction, { wrapLimitPx: 0 }))).toEqual(['A', 'B']);
      expect(bases(layout('あ「\nい', direction, { wrapLimitPx }))).toEqual(['あ「', 'い']);
      expect(bases(layout('あ「 い', direction, { wrapLimitPx }))).toEqual(['あ', '「 ', 'い']);
      expect(bases(layout('あ|A「《x》い', direction, { wrapLimitPx: 3 * m + 2 })))
        .toEqual(['あ', 'A「い']);
      expect(bases(layout('あ|「 《x》い', direction, { wrapLimitPx: 3 * m + 2 })))
        .toEqual(['あ「 ', 'い']);
      expect(bases(layout('あ「。い', direction, { wrapLimitPx }))).toEqual(['あ「。', 'い']);
    }
  });

  it('M3-1-09 aligns and justifies only continuing soft rows with eligible ASCII spaces', async () => {
    const layout = await layoutEngine();
    for (const [align, offset, width] of [['center', 8, 13], ['right', 16, 21], ['left', 0, 5]] as const) {
      const result = layout('A', 'horizontal', { wrapLimitPx: 21, align });
      expect(result.items[0].x).toBe(offset);
      expect(result.tracks).toEqual([{ baseText: 'A', mainOffsetPx: offset, mainExtentPx: 5 }]);
      expect(result.width).toBe(width);
    }
    const justify = (input: string, wrapLimitPx: number) => layout(input, 'horizontal', { align: 'justify', wrapLimitPx });
    expect(justify('A BC', 21)).toEqual({
      items: [glyph('base', 'A', 0, 0, 5, 7), glyph('base', 'B', 16, 0, 5, 7), glyph('base', 'C', 0, 9, 5, 7, 1)],
      tracks: [
        { baseText: 'A B', mainOffsetPx: 0, mainExtentPx: 21 },
        { baseText: 'C', mainOffsetPx: 0, mainExtentPx: 5 },
      ], width: 21, height: 16,
    });
    expect(justify('A B CD', 32).items.map(i => i.x)).toEqual([0, 14, 27, 0]);
    expect(justify('A B\nC', 21).items.map(i => i.x)).toEqual([0, 12, 0]);
    expect(justify(' A　BC', 21).items.map(i => i.x)).toEqual([6, 0, 6]);
    expect(justify('AB C', 17).tracks[0].mainExtentPx).toBe(17);
    expect(layout('ABC\nA', 'horizontal', { align: 'center' }).tracks[1].mainOffsetPx).toBe(6);
    expect(layout('A\nB', 'vertical', { align: 'right', wrapLimitPx: 30 }))
      .toEqual(layout('A\nB', 'vertical', { wrapLimitPx: 30 }));
    expect(layout('A', 'horizontal', { align: 'right', wrapLimitPx: 21.9 }).items[0].x).toBe(16);
    expect(layout('A', 'horizontal', { align: 'unknown' as CellOptions['align'], wrapLimitPx: 21 }).items[0].x).toBe(0);
  });

  it('M3-1-10 / C-01 / C-02 places base, ruby and bouten lanes at exact half-open rectangles', async () => {
    const layout = await layoutEngine();
    const opts = { cellWidthPx: 10, cellHeightPx: 14, boutenStyle: 'circle' } as const;
    const run = (direction: Direction, rubyOffsetPx?: number) => layout('|A《x》', direction, { ...opts, rubyOffsetPx });
    expect(run('horizontal').items).toEqual([
      glyph('base', 'A', 0, 16, 10, 14), glyph('ruby', 'x', 2, 7, 5, 6), mark('circle', 2, 0, 6),
    ]);
    expect(size(run('horizontal'))).toEqual([10, 30]);
    expect(run('vertical').items).toEqual([
      glyph('base', 'A', 0, 0, 10, 14), glyph('ruby', 'x', 12, 4, 5, 6), mark('circle', 18, 5, 4),
    ]);
    expect(size(run('vertical'))).toEqual([22, 14]);
    expect(run('vertical', 2).items.map(box)).toEqual([[0, 0, 10, 14], [14, 4, 5, 6], [20, 5, 4, 4]]);
    expect(size(run('vertical', 2))).toEqual([24, 14]);
    expect(run('vertical', -999).items[1].x).toBe(11);
    expect(run('horizontal', -999).items[0].y - run('horizontal', -999).items[1].y - 6).toBe(1);
    expect(layout('|A《x》\nB', 'vertical', opts).items.map(i => i.trackIndex)).toEqual([0, 0, 0, 1, 1]);
    expect(layout('|A《 x》 ', 'horizontal', opts).items.map(i => i.kind)).toEqual(['base', 'ruby', 'bouten']);
    expect(layout('{{A}}', 'vertical', { ...opts, boutenStyle: 'unlisted' as Style }).items.map(i => i.kind))
      .toEqual(['tatechuyoko']);
  });

  it('M3-1-11 / C-01 / C-02 fits crowded readings and normalizes direct inputs', async () => {
    const layout = await layoutEngine();
    const source = '|A《abcdefghijkl》';
    const crowded = layout(source);
    expect(size(crowded)).toEqual([12, 10]);
    expect(crowded.tracks).toEqual([{ baseText: 'A', mainOffsetPx: 0, mainExtentPx: 12 }]);
    expect(crowded.items).toEqual([
      glyph('base', 'A', 3, 3, 5, 7),
      ...[...'abcdefghijkl'].map((char, index) => glyph('ruby', char, index, 0, 1, 2)),
    ]);
    expect(layout(source, 'horizontal', { ruby: false })).toEqual(layout('A'));
    expect(bases(layout('|AB《r》', 'horizontal', { ruby: false, wrapLimitPx: 5 }))).toEqual(['A', 'B']);
    expect(bases(layout('|AB《》', 'horizontal', { ruby: false }))).toEqual(['|AB《》']);
    const opts = { cellWidthPx: 10, cellHeightPx: 14 };
    for (const direction of directions) {
      for (const [rubyScale, width, height] of [[0.25, 3, 4], [0.8, 8, 11]]) {
        const result = layout('|A《x》', direction, { ...opts, rubyScale });
        expect(size(result.items[1])).toEqual([width, height]);
      }
      expect(layout(source, direction, { ...opts, rubyScale: -2, rubyOffsetPx: -33.2 }))
        .toEqual(layout(source, direction, { ...opts, rubyScale: 0.25, rubyOffsetPx: -32 }));
      expect(layout(source, direction, { ...opts, rubyScale: 2, rubyOffsetPx: 40 }))
        .toEqual(layout(source, direction, { ...opts, rubyScale: 0.8, rubyOffsetPx: 32 }));
      expect(layout(source, direction, { rubyScale: NaN, rubyOffsetPx: Infinity, wrapLimitPx: -Infinity }))
        .toEqual(layout(source, direction));
      expect(layout('AB', direction, { cellWidthPx: NaN, cellHeightPx: Infinity, letterSpacingPx: NaN }))
        .toEqual(layout('AB', direction));
      expect(layout('AB', direction, { cellWidthPx: 2.9, cellHeightPx: -2, letterSpacingPx: -1, wrapLimitPx: -2 }))
        .toEqual(layout('AB', direction, {
          cellWidthPx: direction === 'vertical' ? 4 : 2, cellHeightPx: 1, letterSpacingPx: 0, wrapLimitPx: 0,
        }));
      expect(layout('AB', direction, { cellWidthPx: 1000, cellHeightPx: 1000, letterSpacingPx: 2048 }))
        .toEqual(layout('AB', direction, { cellWidthPx: 896, cellHeightPx: 896, letterSpacingPx: 1024 }));
    }
    // RC*m/RM is 1.5 in this squeezed horizontal reading.
    expect(size(layout('|A《abc》', 'horizontal', { cellWidthPx: 4, cellHeightPx: 6, rubyScale: 0.5 }).items[1]))
      .toEqual([1, 2]);
    expect(size(layout('|A《x》', 'horizontal', { cellWidthPx: 50, cellHeightPx: 14, rubyScale: 0.29 }).items[1]))
      .toEqual([14, 4]);
    expect(layout('|A《x》', 'horizontal', { rubyOffsetPx: 2.9 })).toEqual(layout('|A《x》', 'horizontal', { rubyOffsetPx: 2 }));
    expect(layout('A'.repeat(20), 'horizontal', { ...opts, cellWidthPx: 896, wrapLimitPx: 20_000 }))
      .toEqual(layout('A'.repeat(20), 'horizontal', { ...opts, cellWidthPx: 896, wrapLimitPx: 16_384 }));
  });
});

function alphaRegion(pixels: Uint8ClampedArray, stride: number, x: number, y: number, width: number, height: number) {
  return Array.from({ length: height }, (_, row) =>
    Array.from({ length: width }, (_, col) => pixels[4 * ((y + row) * stride + x + col) + 3]));
}

const fallbackMask = ['11111', '10001', '10001', '10001', '10001', '10001', '11111'];
const styleMasks = {
  sesame: '00001/00011/00110/01100/10000',
  dot: '00000/00000/00100/00000/00000',
  circle: '01110/10001/10001/10001/01110',
  'filled-circle': '01110/11111/11111/11111/01110',
  triangle: '00100/00100/01110/01110/11111',
  'double-circle': '01110/10001/10101/10001/01110',
} as const;

function sampledMask(rows: readonly string[], width: number, height: number) {
  function sources(p: number, source: number, target: number) {
    if (source <= target) return [Math.floor((p + 0.5) * source / target)];
    return Array.from({ length: source }, (_, i) => i)
      .filter(i => i * target < (p + 1) * source && (i + 1) * target > p * source);
  }
  return Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) =>
    sources(y, rows.length, height).some(sy =>
      sources(x, rows[0].length, width).some(sx => rows[sy][sx] === '1')) ? 255 : 0));
}

function clockwise(alpha: number[][]) {
  return Array.from({ length: alpha[0].length }, (_, y) => alpha.map(row => row[y]).reverse());
}

it('M3-1-12 / C-05 lays out and paints TCY subcells and rotated punctuation', async () => {
  const layout = await layoutEngine();
  const { rasterizeTextLayer } = await textApi();
  const result = layout('{{12}}A', 'vertical', { cellWidthPx: 10, cellHeightPx: 14, boutenStyle: 'dot' });
  expect(result.items).toEqual([
    glyph('tatechuyoko', '1', 0, 4, 4, 5), glyph('tatechuyoko', '2', 5, 3, 5, 7),
    glyph('base', 'A', 0, 15, 10, 14), mark('dot', 11, 5, 4), mark('dot', 11, 20, 4),
  ]);
  const pixels = rasterizeTextLayer(active('{{12}}A', { boutenStyle: 'dot' }, { scale: 2, vertical: true }), 20, 34);
  for (const item of result.items.slice(0, 2)) {
    expect(alphaRegion(pixels, 20, item.x, item.y, item.width, item.height).flat()).toContain(255);
  }
  expect(layout('{{12!?}}', 'vertical', { cellWidthPx: 1 }).items.map(box))
    .toEqual([[0, 3, 1, 1], [1, 3, 1, 1], [2, 3, 1, 1], [3, 3, 1, 1]]);
  expect(layout('(。', 'vertical').items).toEqual([
    glyph('base', '(', 0, 2, 5, 3, 0, 90), glyph('base', '。', 1, 8, 4, 6),
  ]);
  expect(layout('|A《ー》', 'vertical').items[1]).toMatchObject({ kind: 'ruby', text: 'ー', rotateDeg: 90 });
  for (const char of 'ー―～…‥「」『』【】（）〔〕〈〉《》()-=') {
    expect(layout(char, 'vertical').items[0]).toMatchObject({ rotateDeg: 90, width: 5, height: 3 });
  }
  for (const char of '。、，．') expect(box(layout(char, 'vertical').items[0])).toEqual([1, 0, 4, 6]);

  const paint = await stampBox();
  const legacyAscii = rasterizeTextLayer(legacy('('), 5, 7);
  const fontMask = alphaRegion(legacyAscii, 5, 0, 0, 5, 7).map(row => row.map(a => a ? '1' : '0').join(''));
  const rotated = rasterizeTextLayer(active('(', {}, { vertical: true }), 5, 7);
  expect(alphaRegion(rotated, 5, 0, 2, 5, 3)).toEqual(clockwise(sampledMask(fontMask, 3, 5)));
  expect(alphaRegion(rotated, 5, 0, 0, 5, 2).flat().every(a => a === 0)).toBe(true);
  await usingProvider(register => {
    const sampleAlpha = vi.fn((x: number, y: number) => x === 0 && y === 1 ? 173 : 0);
    const provider = vi.fn((_text: string, width: number, height: number) => ({ width, height, sampleAlpha }));
    register(provider);
    const bitmap = rasterizeTextLayer(active('（', {}, { vertical: true }), 5, 7);
    expect(provider).toHaveBeenCalledWith('（', 3, 5);
    expect(alphaRegion(bitmap, 5, 0, 2, 5, 3)).toEqual([
      [0, 0, 0, 173, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0],
    ]);
    const direct = new Uint8ClampedArray(5 * 7 * 4);
    paint(direct, 5, 7, { x: 0, y: 2, width: 5, height: 3 },
      { kind: 'glyph', text: '（', rotateDeg: 90 }, ink, 255, null);
    expect(direct).toEqual(bitmap);
  });
});

it('M3-1-13 paints all six 5×5 bouten masks, skips blanks and suppresses the none lane', async () => {
  const layout = await layoutEngine();
  const { rasterizeTextLayer, measureTextLayer } = await textApi();
  const seen = new Set<string>();
  for (const [style, pattern] of Object.entries(styleMasks) as [keyof typeof styleMasks, string][]) {
    const input = active('A A', { boutenStyle: style }, { vertical: true, scale: 3 });
    const pixels = rasterizeTextLayer(input, 22, 65);
    expect(size(measureTextLayer(input))).toEqual([22, 65]);
    const expected = sampledMask(pattern.split('/'), 6, 6);
    for (const y of [7, 51]) expect(alphaRegion(pixels, 22, 16, y, 6, 6), style).toEqual(expected);
    expect(alphaRegion(pixels, 22, 16, 29, 6, 6).flat()).toEqual(Array(36).fill(0));
    seen.add(JSON.stringify(alphaRegion(pixels, 22, 16, 7, 6, 6)));
    expect(layout('|AB《r》 ？{{12}}{{Ａ}}', 'vertical', { boutenStyle: style }).items
      .filter(i => i.kind === 'bouten')).toHaveLength(9);
  }
  expect(seen.size).toBe(6);
  const none = active('A A', { boutenStyle: 'none' }, { vertical: true, scale: 3 });
  expect(size(measureTextLayer(none))).toEqual([15, 65]);
  expect(alphaRegion(rasterizeTextLayer(none, 22, 65), 22, 15, 0, 7, 65).flat().every(a => a === 0)).toBe(true);
});

const requireFromTest = createRequire(import.meta.url);
async function inJsdom<T>(run: (window: Window & typeof globalThis) => Promise<T>): Promise<T> {
  const { JSDOM } = requireFromTest('jsdom') as {
    JSDOM: new (html: string, options?: { url: string }) => { window: Window & typeof globalThis };
  };
  const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
  const globals = {
    window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
    HTMLElement: window.HTMLElement, HTMLCanvasElement: window.HTMLCanvasElement,
    Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    for (const [key, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    return await run(window);
  } finally {
    window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

it('M3-1-14 provides deterministic Node/jsdom ruby bytes and clips with mask coverage and alpha', async () => {
  const { rasterizeTextLayer, measureTextLayer } = await textApi();
  const layout = await layoutEngine();
  await usingProvider(async () => {
    expect(typeof document).toBe('undefined');
    const input = active('｜漢字《かな》{{12}}', {}, { scale: 2, vertical: true });
    const pixels = rasterizeTextLayer(input, 24, 48);
    expect(pixels).toEqual(rasterizeTextLayer(input, 24, 48));
    expect(size(measureTextLayer(input))).toEqual([17, 44]);
    const result = layout(input.text, 'vertical', { cellWidthPx: 10, cellHeightPx: 14 });
    expect(result.items.filter(i => i.kind === 'ruby').map(box)).toEqual([[12, 8, 5, 6], [12, 14, 5, 6]]);
    for (const item of result.items) {
      const actual = alphaRegion(pixels, 24, item.x, item.y, item.width, item.height);
      if (item.kind === 'tatechuyoko') {
        const ascii = rasterizeTextLayer(legacy(item.text), 5, 7);
        const rows = alphaRegion(ascii, 5, 0, 0, 5, 7).map(row => row.map(a => a ? '1' : '0').join(''));
        expect(actual).toEqual(sampledMask(rows, item.width, item.height));
      } else {
        expect(actual).toEqual(sampledMask(fallbackMask, item.width, item.height));
      }
    }

    const mask = new Uint8ClampedArray(24 * 48);
    mask[0] = 128;
    const masked = rasterizeTextLayer({ ...input, color: { ...ink, a: 128 } }, 24, 48, mask);
    expect([...masked.slice(0, 8)]).toEqual([19, 37, 53, 64, 0, 0, 0, 0]);
    expect(masked.slice(8).every(a => a === 0)).toBe(true);

    const shifted = { ...input, x: -2.9, y: 1.9 };
    expect(measureTextLayer(shifted)).toEqual(measureTextLayer(input));
    const clipped = rasterizeTextLayer(shifted, 13, 20);
    const crop = new Uint8ClampedArray(clipped.length);
    for (let y = 1; y < 20; y++) {
      const from = 4 * ((y - 1) * 24 + 2);
      crop.set(pixels.subarray(from, from + 13 * 4), y * 13 * 4);
    }
    expect(clipped).toEqual(crop);
    expect(rasterizeTextLayer({ ...input, x: -100_000 }, 2, 2)).toEqual(new Uint8ClampedArray(16));
    await inJsdom(async window => {
      const canvas = vi.spyOn(window.HTMLCanvasElement.prototype, 'getContext')
        .mockImplementation(() => { throw new Error('unexpected canvas'); });
      try {
        expect(rasterizeTextLayer(input, 24, 48)).toEqual(pixels);
        expect(canvas).not.toHaveBeenCalled();
      } finally {
        canvas.mockRestore();
      }
    });
  });
});

it('M3-1-03 / C-03 / C-04 handles native-provider failure and maps lone surrogates only for raster lookup', async () => {
  const { rasterizeTextLayer, measureTextLayer } = await textApi();
  expect(await stampBox()).toBeTypeOf('function');
  const parse = await parser();
  const raw = '\uD800A\uDC00';
  expect(parse(raw)).toEqual([literal('\uD800'), literal('A'), literal('\uDC00')]);
  await usingProvider(register => {
    const expected = sampledMask(fallbackMask, 5, 7);
    const missing = (source: string) => {
      const pixels = rasterizeTextLayer(active(source), 5, 7);
      return alphaRegion(pixels, 5, 0, 0, 5, 7);
    };
    expect(missing('A\u0301')).toEqual(expected);
    expect(missing('A\u0301')).not.toEqual(missing('A'));
    expect(missing('1️⃣')).toEqual(expected);
    expect(missing('1️⃣')).not.toEqual(missing('1'));
    const provider = vi.fn(() => null);
    register(provider);
    const data = active(raw);
    const pixels = rasterizeTextLayer(data, 17, 7);
    expect(size(measureTextLayer(data))).toEqual([17, 7]);
    expect(data.text).toBe(raw);
    expect(provider.mock.calls).toEqual([['�', 5, 7], ['�', 5, 7]]);
    expect(alphaRegion(pixels, 17, 0, 0, 5, 7)).toEqual(expected);
    expect(alphaRegion(pixels, 17, 12, 0, 5, 7)).toEqual(expected);

    register(() => { throw new Error('native font unavailable'); });
    expect(missing('字')).toEqual(expected);
    register((_text, width, height) => ({ width, height, sampleAlpha: null as never }));
    expect(missing('字')).toEqual(expected);
    register((_text, width, height) => ({ width: width + 1, height, sampleAlpha: () => 255 }));
    expect(missing('字')).toEqual(expected);
    const cluster = '👩🏽‍🚀';
    const sample = vi.fn((x: number) => [NaN, -1, 300, Infinity, 93][x]);
    const whole = vi.fn((_text, width, height) => ({ width, height, sampleAlpha: sample }));
    register(whole);
    expect(missing(cluster)).toEqual(Array(7).fill([0, 0, 255, 0, 93]));
    expect(whole).toHaveBeenCalledTimes(1);
    expect(whole).toHaveBeenCalledWith(cluster, 5, 7);
  });
});

const polyline = [{ x: 0, y: 0 }, { x: 19, y: 0 }, { x: 19, y: 16 }];
const pathObject = { points: polyline, closed: false };
const legacyFixtures = {
  horizontal: 'eJzt1UEKwCAMBMD8/9PptYhWKR7EzIAHAwm4KEbAEfK1erUc9KzMuV171pzUY5DRbH+rP/n19rO5t2rfaQ7qvb6vmVXsvn+VsovN+VXLLib5jd7vyn9dMUsAAAAAAAAAAAAAgCM9Y689ww==',
  literal: 'eJzt1UkOgCAMAED//2m9G0Bb1sNM4gWwlEbqdcEx7srYXZmbvXcrp9JYKc9I3F5fe8+qYbR20TxX1bC3ftl6R883Ko8Vd+r9/HknklvmbJm5FTUcdX+jOY06887aleJl6hf9/lpre/8p2fhZu/pfa20p5ruXtPrMrt4HAAAAAAAAAAAAAHCUB1scVKw=',
  aligned: 'eJzt1jsKwCAURUH3v+mX1oiakNsImYE0D2wO8dMaHK26bzarzdq/G9vUw5w7/TLjPq3FnDn/X0a/zK6f/Qvn837+zv2RWXXR7x39MvplnH859y8AAAAAAAAAAMe6AAaLRLw=',
  vertical: 'eJzt2kEKgCAURVH3v2mbRjTI9woSzgE3cPFrhGPAL8zTYs21mYZr9OvMm8Vz9l9Hv45+sC93b8f519GvY3479l9Hv475hf2Z3Zyzr6dfR7+Ofh39cr6fYV/mN+f/y7v0y2mX0y6nXc77KwAA4HMH8Q89ww==',
  path: 'eJzt1TEKwCAMBdDc/9J2LdaoiEPR98DBQJZPQiLgd8rrtWol6eGbQxnUo5PpjVbyq/+9OT1dvaclqbf6YiLn0+2Yv5n6qXbmd1t2Mcgv29/sXrNGduuy+wMAAAAAAAAAAAAA13sADvw9ww==',
  annotatedPath: 'eJzt2EkKgDAQRUHvf+l24SrBoPwITlXgwmH16ETIssAj1eBZDd7R6hsd3dPS71q1czGWzp853cys3zrxzdfN7n9/bjfL/OXsfwBwL//enHY5Zwy5vp2GGf1y1u88/XLa5ZzzAwAAAAAAvNgK34o3yQ==',
};
const legacyBytes = (name: keyof typeof legacyFixtures) =>
  new Uint8ClampedArray(inflateSync(Buffer.from(legacyFixtures[name], 'base64')));

it('M3-1-15 / C-06 dispatches active Japanese mode before the frozen legacy raster and measurement branches', async () => {
  const { measureTextLayer, rasterizeTextLayer } = await textApi();
  const origin = { x: 1, y: 2, color: black };
  const raw = '|A《x》{{12}}';
  const withPath = legacy(raw, { ...origin, pathPoints: polyline });
  const enabled = { ...withPath, japaneseTypeset: {} };
  expect(size(measureTextLayer(enabled))).toEqual([17, 11]);
  expect(rasterizeTextLayer(enabled, 80, 45)).toEqual(
    rasterizeTextLayer(active(raw, {}, origin), 80, 45),
  );
  expect(rasterizeTextLayer(enabled, 80, 45)).not.toEqual(legacyBytes('annotatedPath'));

  // Uncompressed 80×45 RGBA bytes and metrics captured by executing 8b82c3b.
  const cases: [string, Partial<Data>, keyof typeof legacyFixtures, number, number][] = [
    ['ASCII', {}, 'horizontal', 23, 7],
    ['literal markup', { text: raw }, 'literal', 65, 7],
    ['wrapped right', { text: 'AB CD', maxWidth: 17, align: 'right' }, 'aligned', 11, 16],
    ['vertical', { vertical: true }, 'vertical', 5, 34],
    ['path object', { pathPoints: pathObject }, 'path', 23, 7],
    ['path point array', { pathPoints: polyline }, 'path', 23, 7],
    ['vertical plus path', { vertical: true, pathPoints: polyline }, 'vertical', 5, 34],
    ['PSD-derived typography', { fontFamily: 'Example Gothic', fontSize: 21, lineHeight: 26, bold: true, italic: true },
      'horizontal', 23, 7],
    ['annotated path deactivated', { text: raw, pathPoints: polyline }, 'annotatedPath', 65, 7],
  ];
  for (const [label, extra, fixture, width, height] of cases) {
    const input = legacy('AB12', { ...origin, ...extra });
    for (const data of [input, { ...input, japaneseTypeset: { enabled: false, boutenStyle: 'dot' as const } }]) {
      expect(size(measureTextLayer(data)), label).toEqual([width, height]);
      expect(rasterizeTextLayer(data, 80, 45), label).toEqual(legacyBytes(fixture));
    }
  }

  const getter = vi.fn(() => ({}));
  const accessor = Object.defineProperty({ ...withPath }, 'japaneseTypeset', { enumerable: true, get: getter });
  const inherited = Object.assign(Object.create({ japaneseTypeset: {} }), withPath) as Data;
  for (const data of [accessor, inherited, { ...withPath, japaneseTypeset: null }, { ...withPath, japaneseTypeset: [] }]) {
    expect(rasterizeTextLayer(data as Data, 80, 45)).toEqual(legacyBytes('annotatedPath'));
    expect(size(measureTextLayer(data as Data))).toEqual([65, 7]);
  }
  expect(getter).not.toHaveBeenCalled();
  const invalid = { enabled: 'false', ruby: 0, rubyScale: '0.25', rubyOffsetPx: NaN,
    autoTatechuyoko: 'false', kinsoku: 1, boutenStyle: {}, maxColumnHeightPx: [] };
  expect(size(measureTextLayer({ ...enabled, japaneseTypeset: invalid as unknown as Settings } as Data))).toEqual([17, 11]);
  expect(rasterizeTextLayer({ ...enabled, japaneseTypeset: { enabled: 0 } as unknown as Settings } as Data, 80, 45))
    .toEqual(rasterizeTextLayer(enabled, 80, 45));
  const fieldGetter = vi.fn(() => false);
  const options = Object.defineProperty({}, 'enabled', { enumerable: true, get: fieldGetter });
  expect(measureTextLayer({ ...enabled, japaneseTypeset: options } as Data)).toEqual(measureTextLayer(enabled));
  expect(fieldGetter).not.toHaveBeenCalled();
  expect(measureTextLayer({
    ...enabled, japaneseTypeset: Object.assign(Object.create({ arbitrary: true }), { ruby: false }),
  } as Data)).toEqual(measureTextLayer({ ...enabled, japaneseTypeset: { ruby: false } } as Data));
  expect(size(measureTextLayer(active('AB', {}, { scale: 2.9, letterSpacing: -3 })))).toEqual([20, 14]);
  expect(size(measureTextLayer(active('AB', {}, { scale: 999 })))).toEqual([1281, 896]);
  expect(size(measureTextLayer(active('AB', {}, { scale: Infinity })))).toEqual([11, 7]);
  expect(size(measureTextLayer(active('あい。う', {}, { maxWidth: 11, align: 'right' })))).toEqual([17, 16]);
  expect(size(measureTextLayer(active('AB', { maxColumnHeightPx: 7 }, { vertical: true, maxWidth: 999 }))))
    .toEqual([12, 7]);
});

function npm(...args: string[]) {
  const npmCli = process.env.npm_execpath;
  const win = process.platform === 'win32';
  return execFileSync(npmCli ? process.execPath : win ? 'npm.cmd' : 'npm', npmCli ? [npmCli, ...args] : args, {
    encoding: 'utf8', timeout: 110_000, maxBuffer: 3 * 1024 * 1024, shell: win && !npmCli,
  });
}

it('M3-1-16 / C-07 keeps Gap 2 and frozen vertical and horizontal balloon placements and raster', async () => {
  const layout = await layoutEngine();
  expect(bases(layout('漢字《かんじ》12!?。', 'vertical', { wrapLimitPx: 15 })))
    .toEqual(['漢字', '12!?。']);
  const { layoutBalloonText } = await import('../../src/domain/manga/balloon');
  const { renderBalloonWithText } = await import('../../src/ui/palettes/balloon-render');
  const body = {
    id: 'm3-balloon', shape: 'ellipse' as const, cx: 64, cy: 50, rx: 34, ry: 24, tails: [],
    fillColor: { r: 255, g: 255, b: 255, a: 255 }, strokeColor: black, strokeWidth: 2,
  };
  const fixtures = [
    {
      text: '漢字《かんじ》12!?。', vertical: true, placements: [
        ['漢', 68.9592, 41.16, 9.120000000000001, 0, false, false, 0],
        ['字', 68.9592, 50.28, 9.120000000000001, 0, false, false, 0],
        ['か', 75.1608, 41.28, 6, 0, true, false, 0],
        ['ん', 75.1608, 47.28, 6, 0, true, false, 0],
        ['じ', 75.1608, 53.28, 6, 0, true, false, 0],
        ['12', 68.9592, 59.400000000000006, 8, 0, false, true, 0],
        ['!?', 53.8392, 41.16, 8, 0, false, true, 1],
        ['。', 56.3928, 48, 9.120000000000001, 0, false, false, 1],
      ],
    },
    {
      text: 'あいうえお\r\n界', vertical: false, fontSizePx: 10, placements: [
        ['あ', 51.25176470588235, 39.80141176470588, 8.498823529411766, 0, false, false, 0],
        ['い', 59.75058823529412, 39.80141176470588, 8.498823529411766, 0, false, false, 0],
        ['う', 68.24941176470588, 39.80141176470588, 8.498823529411766, 0, false, false, 0],
        ['え', 76.74823529411765, 39.80141176470588, 8.498823529411766, 0, false, false, 0],
        ['お', 64, 50, 8.498823529411766, 0, false, false, 1],
        ['界', 64, 60.19858823529412, 8.498823529411766, 0, false, false, 2],
      ],
    },
  ];
  for (const { text, vertical, fontSizePx, placements } of fixtures) {
    const spec = { ...body, text, vertical };
    expect(layoutBalloonText(spec, fontSizePx === undefined ? undefined : { fontSizePx }).map(g => [
      g.text, g.x, g.y, g.fontSizePx, g.rotateDeg, g.isRuby, g.isTatechuyoko, g.columnIndex,
    ])).toEqual(placements);
    expect(createHash('sha256').update(renderBalloonWithText(spec, 128, 100)).digest('hex'))
      .toBe('012b2338871d6acc87f4e1904da652d31a2d32c4edc249641b90d5796d8ea3fe');
  }
  expect(npm('test', '--', '--no-cache', 'test/acceptance/ex-gaps1-5.test.ts')).toContain('1 passed');
}, 120_000);

const has = (value: object, name: PropertyKey) => Object.prototype.hasOwnProperty.call(value, name);
const japanese = (data: TextLayerData | undefined) => (data as Data | undefined)?.japaneseTypeset;
const sampleSettings: Settings = {
  rubyScale: 0.5, rubyOffsetPx: -1, autoTatechuyoko: false, boutenStyle: 'sesame', maxColumnHeightPx: 96,
};
const persistedRaw = '｜漢字《かんじ》{{A12}}\r\n\\|字\\《\r{{12}}\n';
const io = async () => {
  const [project, book, hitbook, clip, textData] = await Promise.all([
    import('../../src/io/project'), import('../../src/io/book'), import('../../src/io/hitbook'),
    import('../../src/io/clip'), import('../../src/io/text-data'),
  ]);
  return { project, book, hitbook, clip, textData };
};

async function pageWithText(id: string, inputs: readonly Data[], width = 56, height = 64, cached = false) {
  const { createDocument, createLayerMask } = await import('../../src/core/document');
  const { createTextLayer } = await import('../../src/domain/layer-factories');
  const page = { ...createDocument(width, height), id };
  const layers = inputs.map((input, index) => {
    const layer = createTextLayer(width, height, legacy('A'), `Text ${index + 1}`);
    layer.id = `${id}-text-${index + 1}`;
    layer.textData = input;
    if (cached) {
      layer.mask = createLayerMask(width, height, 147);
      layer.pixels = new Uint8ClampedArray(width * height * 4);
      layer.pixels.set([9, 19, 29, 255, 33, 66, 99, 211], 4 * index);
    } else {
      layer.pixels = new Uint8ClampedArray(width * height * 4);
    }
    return layer;
  });
  page.layers = layers;
  page.activeLayerId = layers[0].id;
  return page;
}

async function bookOf(...pages: PaintDocument[]): Promise<PaintBook> {
  const { createPaintBook } = await import('../../src/io/book');
  return { ...createPaintBook(pages[0]), pages };
}

function checkPage(actual: PaintDocument, expected: PaintDocument) {
  expect(actual.layers).toHaveLength(expected.layers.length);
  for (const [index, source] of expected.layers.entries()) {
    const target = actual.layers[index];
    expect(target.textData).toEqual(source.textData);
    expect(has(target.textData!, 'japaneseTypeset')).toBe(has(source.textData!, 'japaneseTypeset'));
    if (japanese(source.textData)) {
      expect(Object.keys(japanese(target.textData)!).sort()).toEqual(Object.keys(japanese(source.textData)!).sort());
    }
    expect(target.pixels).toEqual(source.pixels);
    expect(target.mask).toEqual(source.mask);
  }
}

it('M3-1-17 / C-09 / C-12 round-trips v1 JSON, v1 book import and multi-page v2 without rerasterizing', async () => {
  const { project, book } = await io();
  const { rasterizeTextLayer, measureTextLayer } = await textApi();
  const schema = active('｜漢字《かんじ》{{A12}}', sampleSettings, { x: 12, y: 8, color: black, scale: 2, vertical: true });
  expect(size(measureTextLayer(schema))).toEqual([21, 44]);
  const sample = await pageWithText('one', [
    schema, active(persistedRaw), legacy('old {{12}}', { letterSpacing: -1 }),
  ], 64, 64, true);
  const second = await pageWithText('two', [
    active(persistedRaw, { enabled: false, ruby: false, kinsoku: false }, { pathPoints: pathObject }),
  ], 70, 36, true);
  const v1 = project.serializeProject(sample);
  expect(JSON.parse(v1).version).toBe(1);
  expect(JSON.parse(v1).layers[0].textData.japaneseTypeset).toEqual(sampleSettings);
  expect(JSON.parse(v1).layers[1].textData.japaneseTypeset).toEqual({});
  const v2 = book.serializePaintBook(await bookOf(sample, second));
  expect(JSON.parse(v2).version).toBe(2);
  const v1Project = project.deserializeProject(v1);
  const v1Book = book.deserializePaintBook(v1);
  const v2Book = book.deserializePaintBook(v2);
  const loaded = [v1Project, v1Book.pages[0], v2Book.pages[0], v2Book.pages[1]];
  await usingProvider(() => {
    for (const [index, page] of loaded.entries()) {
      const original = index < 3 ? sample : second;
      checkPage(page, original);
      for (const [layerIndex, layer] of page.layers.entries()) {
        expect(rasterizeTextLayer(layer.textData!, page.width, page.height))
          .toEqual(rasterizeTextLayer(original.layers[layerIndex].textData!, page.width, page.height));
      }
    }
  });
  const old = JSON.parse(project.serializeProject(v1Project)).layers[2];
  expect(old.textData).not.toHaveProperty('japaneseTypeset');
  checkPage(project.deserializeProject(project.serializeProject(v1Project)), sample);
});

async function editClip(buffer: ArrayBuffer, edit: (db: import('sql.js').Database) => void) {
  const { default: initSqlJs } = await import('sql.js');
  const SQL = await initSqlJs({ locateFile: () => requireFromTest.resolve('sql.js/dist/sql-wasm.wasm') });
  const db = new SQL.Database(new Uint8Array(buffer));
  try {
    edit(db);
    return Uint8Array.from(db.export()).buffer;
  } finally {
    db.close();
  }
}

it('M3-1-18 / C-12 preserves bytes, masks, path and exact raw source in v3 and own-schema CLIP', async () => {
  const { hitbook, clip } = await io();
  const { measureTextLayer } = await textApi();
  const page = await pageWithText('own-clip', [
    active(persistedRaw, { ...sampleSettings, ruby: false }, { vertical: true, pathPoints: pathObject }),
    active(persistedRaw, { enabled: false, autoTatechuyoko: false }, { pathPoints: polyline }),
    active(persistedRaw, {}), legacy('legacy raw\r\n'),
  ], 56, 64, true);
  const source = await bookOf(page);
  const { archive } = hitbook.serializeHitbook(source);
  const opened = hitbook.openAnyProject(archive);
  expect(opened.format).toBe('v3-hitbook');
  expect(opened).toMatchObject({ damagedPages: [] });
  checkPage(opened.book.pages[0], page);
  const buffer = await clip.exportCLIP(page);
  const imported = await clip.importCLIP(buffer);
  expect(imported.fidelity).toBe('exact');
  expect(imported.warnings).toEqual([]);
  checkPage(imported.doc, page);
  expect(size(measureTextLayer(imported.doc.layers[2].textData!)))
    .toEqual([29, 38]);

  const old = await pageWithText('legacy-clip', [legacy('old raw\r\n{{12}}')], 56, 64, true);
  const oldBuffer = await clip.exportCLIP(old);
  checkPage((await clip.importCLIP(oldBuffer)).doc, old);
  const noColumn = await editClip(oldBuffer, db => db.run('ALTER TABLE hitpaint_layers DROP COLUMN textData'));
  const fallback = await clip.importCLIP(noColumn);
  expect(fallback.fidelity).toBe('exact');
  expect(fallback.warnings).toEqual([]);
  expect(fallback.doc.layers[0].textData).toBeUndefined();
  expect(fallback.doc.layers[0].pixels).toEqual(old.layers[0].pixels);
  expect(fallback.doc.layers[0].mask).toEqual(old.layers[0].mask);
});

const projectOptionsError = 'Invalid project: layers[0].textData has malformed text options';
const bookOptionsError = 'Invalid book: malformed text layer data';

async function brokenContainers(rawTextData: string) {
  const apis = await io();
  const valid = await pageWithText('valid-page', [active('A', { rubyScale: 0.25 })], 12, 12, true);
  const damaged = await pageWithText('damaged-page', [active('B', { rubyOffsetPx: 32 })], 12, 12, true);
  const source = await bookOf(valid, damaged);
  const marker = '__m3_raw_text_record__';
  const v1 = JSON.parse(apis.project.serializeProject(damaged));
  v1.layers[0].textData = marker;
  const v2 = JSON.parse(apis.book.serializePaintBook(source));
  v2.pages[1].layers[0].textData = marker;
  const replace = (record: unknown) => JSON.stringify(record).replace(JSON.stringify(marker), () => rawTextData);

  const { archive } = apis.hitbook.serializeHitbook(source);
  const entries = apis.hitbook.readZip64(archive);
  const damagedFile = `pages/${damaged.id}.json`;
  const rebuilt = apis.hitbook.writeZip64([...entries.values()].map(entry => {
    if (entry.name !== damagedFile) return { name: entry.name, data: entry.data };
    const metadata = JSON.parse(new TextDecoder().decode(entry.data));
    metadata.layers[0].textData = marker;
    return { name: entry.name, data: new TextEncoder().encode(replace(metadata)) };
  }));
  const clip = await apis.clip.exportCLIP(damaged);
  const brokenClip = await editClip(clip, db => db.run(
    'UPDATE hitpaint_layers SET textData = ? WHERE id = ?', [rawTextData, damaged.layers[0].id],
  ));
  return { apis, v1: replace(v1), v2: replace(v2), rebuilt, brokenClip, valid, damaged };
}

async function assertReadRejection(rawTextData: string) {
  const { apis, v1, v2, rebuilt, brokenClip, valid, damaged } = await brokenContainers(rawTextData);
  expect.soft(() => apis.project.deserializeProject(v1)).toThrow(projectOptionsError);
  expect.soft(() => apis.book.deserializePaintBook(v1)).toThrow(projectOptionsError);
  expect.soft(() => apis.book.deserializePaintBook(v2)).toThrow(projectOptionsError);
  const opened = apis.hitbook.openAnyProject(rebuilt);
  expect(opened.format).toBe('v3-hitbook');
  expect.soft(opened.book.pages.map(page => page.id)).toEqual([valid.id]);
  expect.soft(opened.damagedPages).toEqual([expect.objectContaining({
    pageId: damaged.id, reason: expect.stringMatching(/malformed text/i),
  })]);
  checkPage(opened.book.pages[0], valid);
  const imported = await apis.clip.importCLIP(brokenClip);
  expect.soft(imported.fidelity).toBe('partial');
  expect.soft(imported.warnings.join(' ')).toMatch(/編集用データ|editable/i);
  expect.soft(imported.doc.layers[0].textData).toBeUndefined();
  expect(imported.doc.layers[0].pixels).toEqual(damaged.layers[0].pixels);
  expect(imported.doc.layers[0].mask).toEqual(damaged.layers[0].mask);
}

async function assertWriteRejection(value: Data) {
  const { project, book, hitbook, clip, textData } = await io();
  const page = await pageWithText('bad-options', [value], 12, 12, true);
  const source = await bookOf(page);
  expect.soft(textData.validTextOptions(value as unknown as Record<string, unknown>)).toBe(false);
  expect.soft(() => project.encodeProjectValue(page)).toThrow(projectOptionsError);
  expect.soft(() => project.serializeProject(page)).toThrow(projectOptionsError);
  expect.soft(() => book.serializePaintBook(source)).toThrow(bookOptionsError);
  expect.soft(() => hitbook.serializeHitbook(source)).toThrow();
  const exported = await Promise.resolve().then(() => clip.exportCLIP(page)).then(() => true, () => false);
  expect.soft(exported, 'CLIP writer produced output').toBe(false);
}

describe('Validation and unsafe records', () => {
  const invalid: [string, unknown][] = [
    ['null record', null], ['array', []], ['string', 'enabled'], ['bad enabled', { enabled: 0 }],
    ['bad ruby', { ruby: 'true' }], ['bad auto', { autoTatechuyoko: 1 }], ['bad kinsoku', { kinsoku: null }],
    ['unknown enum', { boutenStyle: 'point' }], ['unknown key', { future: false }],
    ['spans', { spans: [{ start: 0, end: 1 }] }], ['range', { range: {} }],
    ['low scale', { rubyScale: 0.249 }], ['high scale', { rubyScale: 0.801 }],
    ['numeric string', { rubyScale: '0.45' }], ['low offset', { rubyOffsetPx: -33 }],
    ['high offset', { rubyOffsetPx: 33 }], ['fractional offset', { rubyOffsetPx: 1.5 }],
    ['zero height', { maxColumnHeightPx: 0 }], ['high height', { maxColumnHeightPx: 16385 }],
    ['fractional height', { maxColumnHeightPx: 1.5 }],
    ...['enabled', 'ruby', 'rubyScale', 'rubyOffsetPx', 'autoTatechuyoko', 'kinsoku', 'boutenStyle', 'maxColumnHeightPx']
      .map((name): [string, unknown] => [`null ${name}`, { [name]: null }]),
  ];

  it('M3-1-19 / C-11 exposes a pure Japanese options validator with descriptor-safe own keys', async () => {
    // The SPEC fixes the directory and export and leaves the sibling filename open.
    const modules = import.meta.glob<Record<string, unknown>>('../../src/domain/manga/*.ts');
    let validator: unknown;
    for (const load of Object.values(modules)) {
      const module = await load();
      if (typeof module.isJapaneseTypesetOptions === 'function') {
        validator = module.isJapaneseTypesetOptions;
        break;
      }
    }
    expect(validator, 'public export isJapaneseTypesetOptions').toBeTypeOf('function');
    const validate = validator as (value: unknown) => boolean;
    const read = vi.fn(() => true);
    for (const value of [
      [], undefined, ...invalid.map(([, value]) => value),
      Object.create({ enabled: true }), new (class { ruby = true; })(),
      Object.defineProperty({}, 'ruby', { enumerable: true, get: read }),
      Object.defineProperty({}, 'ruby', { enumerable: false, value: true }),
      { [Symbol('ruby')]: true }, JSON.parse('{"__proto__":{"m3Injected":true}}'),
      JSON.parse('{"prototype":{}}'), JSON.parse('{"constructor":{}}'),
    ]) expect(validate(value)).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(has(Object.prototype, 'm3Injected')).toBe(false);
    for (const value of [
      {}, Object.create(null), Object.freeze({ ...sampleSettings }),
      { enabled: undefined, rubyOffsetPx: -0 }, { enabled: false, ruby: false },
    ]) expect(validate(value)).toBe(true);
  });

  it.each(invalid)('M3-1-19 / C-10 rejects %s through each read and write boundary', async (_label, value) => {
    const payload = { ...legacy('A'), japaneseTypeset: value };
    await assertWriteRejection(payload as Data);
    await assertReadRejection(JSON.stringify(payload));
  }, 25_000);

  it('M3-1-19 rejects JSON overflow and non-finite JS numbers before conversion', async () => {
    const raw = JSON.stringify(active('A', { rubyScale: 0.5 })).replace('"rubyScale":0.5', '"rubyScale":1e999');
    await assertReadRejection(raw);
    for (const value of [NaN, Infinity, -Infinity]) {
      for (const key of ['rubyScale', 'rubyOffsetPx', 'maxColumnHeightPx'] as const) {
        await assertWriteRejection(active('A', { [key]: value }));
      }
    }
  }, 25_000);

  it('M3-1-19 accepts exact numeric endpoints, plain null prototypes and known styles', async () => {
    const { project, book, hitbook, clip, textData } = await io();
    const { measureTextLayer } = await textApi();
    expect(size(measureTextLayer(active('|A《x》', { rubyScale: 0.25, maxColumnHeightPx: 1 },
      { scale: 2, vertical: true })))).toEqual([15, 14]);
    const low: Settings = Object.assign(Object.create(null), { rubyScale: 0.25, rubyOffsetPx: -32, maxColumnHeightPx: 1 });
    const high: Settings = { rubyScale: 0.8, rubyOffsetPx: 32, maxColumnHeightPx: 16384 };
    for (const settings of [low, high, { enabled: undefined }, ...['none', ...Object.keys(styleMasks)]
      .map(boutenStyle => ({ boutenStyle }))]) {
      expect(textData.validTextOptions({ ...legacy('A'), japaneseTypeset: settings })).toBe(true);
    }
    const page = await pageWithText('endpoints', [active('A', { ...low }), active('B', high)], 12, 12, true);
    const source = await bookOf(page);
    checkPage(project.deserializeProject(project.serializeProject(page)), page);
    checkPage(book.deserializePaintBook(book.serializePaintBook(source)).pages[0], page);
    checkPage(hitbook.openAnyProject(hitbook.serializeHitbook(source).archive).book.pages[0], page);
    checkPage((await clip.importCLIP(await clip.exportCLIP(page))).doc, page);
  });

  const reserved = ['__proto__', 'constructor', 'prototype'] as const;
  it.each(reserved)('M3-1-20 / C-09 rejects own %s in both raw scopes', async key => {
    const field = `"${key}":{"m3Injected":true}`;
    const root = JSON.stringify(legacy('A')).slice(0, -1);
    for (const raw of [`${root},${field},"japaneseTypeset":{}}`, `${root},"japaneseTypeset":{${field}}}`]) {
      await assertWriteRejection(JSON.parse(raw));
      await assertReadRejection(raw);
      expect(has(Object.prototype, 'm3Injected')).toBe(false);
    }
  }, 25_000);

  it('M3-1-20 / C-09 retains legacy v1 diagnostics and accepts legacy unchecked core fields', async () => {
    const { project } = await io();
    const page = await pageWithText('diagnostics', [active('A')]);
    const v1 = JSON.parse(project.serializeProject(page));
    const raw = { ...v1.layers[0].textData, text: 42, x: 'x', y: null, color: false };
    v1.layers[0].textData = raw;
    expect(project.decodeProjectValue(v1).layers[0].textData).toMatchObject(raw);
    for (const [invalid, diagnostic] of [
      [null, 'root must be an object'], [{}, 'version is required'],
      [{ ...v1, layers: null }, 'document.layers is required'],
      [{ ...v1, layers: [null] }, 'layers[0] must be an object'],
    ] as const) {
      expect.soft(() => project.decodeProjectValue(invalid)).toThrow(`Invalid project: ${diagnostic}`);
    }
    v1.layers[0].textData.japaneseTypeset = { rubyScale: Infinity };
    expect(() => project.decodeProjectValue(v1)).toThrow(projectOptionsError);
    const getter = vi.fn(() => ({ enabled: false }));
    const rawTextRecord = legacy('A');
    for (const textData of [
      { ...rawTextRecord, japaneseTypeset: Object.create({ enabled: false }) },
      Object.defineProperty({ ...rawTextRecord }, 'japaneseTypeset', { enumerable: true, get: getter }),
    ]) {
      v1.layers[0].textData = textData;
      expect.soft(() => project.decodeProjectValue(v1)).toThrow(projectOptionsError);
    }
    expect(getter).not.toHaveBeenCalled();
  });
});

type EditPatch = Partial<Data>;
type EditActions = {
  setActiveTextLayout: (patch: EditPatch) => void;
  updateActiveTextLayer: (patch: EditPatch) => void;
};
const storeApi = async () => (await import('../../src/state/store')).useStore;

async function textSession(raw = '|A《x》12') {
  const store = await storeApi();
  store.getState().newDocument(56, 64, 'M3-1 text');
  store.getState().createTextLayerAt(0, 0, raw);
  const getLayer = () => {
    const { doc } = store.getState();
    const layer = doc.layers.find(l => l.id === doc.activeLayerId);
    expect(layer?.textData).toBeDefined();
    return layer!;
  };
  const edits: EditActions = store.getState();
  return { store, getLayer, edits };
}

function snapshot(layer: PaintDocument['layers'][number]) {
  return { data: JSON.parse(JSON.stringify(layer.textData)), pixels: layer.pixels!.slice() };
}

async function builder() {
  const store = await import('../../src/state/store');
  return requiredFunction<(base: Data, patch: EditPatch) => Data>(store, 'buildTextLayoutData');
}

it('M3-1-20 / C-11 rejects unsafe direct records at all named IO and state boundaries', async () => {
  const build = await builder();
  const { createTextLayerData, updateTextLayerData } = await textApi();
  const { store, getLayer, edits } = await textSession();
  const raw = '|A《x》12';
  const base = active(raw, { ruby: false });
  const getter = vi.fn(() => true);
  const rootGetter = vi.fn(() => ({ ruby: true }));
  const faults: unknown[] = [
    Object.create({ ruby: false, m3Injected: true }),
    new (class { ruby = true; })(),
    Object.defineProperty({}, 'ruby', { enumerable: true, get: getter }),
    Object.defineProperty({}, 'ruby', { enumerable: false, value: true }),
    { [Symbol('ruby')]: true },
  ];
  for (const options of faults) {
    const payload = { ...legacy(raw), japaneseTypeset: options } as Data;
    await assertWriteRejection(payload);
    const patch = { text: 'replacement', vertical: true, japaneseTypeset: options } as EditPatch;
    const result = build(base, patch);
    expect.soft(result).toEqual(base);
    expect.soft(result.japaneseTypeset).not.toBe(base.japaneseTypeset);
    expect.soft(updateTextLayerData(base, patch)).toEqual(base);
    expect.soft(createTextLayerData(payload)).not.toHaveProperty('japaneseTypeset');
    const before = getLayer();
    edits.setActiveTextLayout(patch);
    expect.soft(getLayer()).toBe(before);
    edits.updateActiveTextLayer(patch);
    expect.soft(getLayer()).toBe(before);
  }

  const rootAccessor = Object.defineProperty(legacy(raw), 'japaneseTypeset', { enumerable: true, get: rootGetter });
  await assertWriteRejection(rootAccessor);
  for (const action of [edits.setActiveTextLayout, edits.updateActiveTextLayer]) {
    const before = getLayer();
    action(rootAccessor);
    expect.soft(getLayer()).toBe(before);
  }
  expect.soft(build(base, rootAccessor)).toEqual(base);
  expect.soft(updateTextLayerData(base, rootAccessor)).toEqual(base);
  expect.soft(createTextLayerData(rootAccessor)).not.toHaveProperty('japaneseTypeset');
  expect(getter).not.toHaveBeenCalled();
  expect(rootGetter).not.toHaveBeenCalled();
  expect(has(Object.prototype, 'm3Injected')).toBe(false);
  const id = getLayer().id;
  store.getState().undo();
  expect(store.getState().doc.layers.some(layer => layer.id === id)).toBe(false);
}, 25_000);

it('M3-1-21 / C-08 owns option records and compares known stored scalars', async () => {
  const build = await builder();
  const { createTextLayerData, updateTextLayerData } = await textApi();
  const { createTextLayer } = await import('../../src/domain/layer-factories');
  const base = active('A', { ruby: false }, { pathPoints: pathObject });
  const patch = { japaneseTypeset: { boutenStyle: 'dot', ruby: true } } as const;
  const next = build(base, patch);
  expect(next.japaneseTypeset).toEqual(patch.japaneseTypeset);
  expect(next.japaneseTypeset).not.toBe(patch.japaneseTypeset);
  const owned = { japaneseTypeset: { ruby: true } };
  const ownedNext = build(base, owned);
  owned.japaneseTypeset.ruby = false;
  expect(ownedNext.japaneseTypeset).toEqual({ ruby: true });
  expect(base.japaneseTypeset).toEqual({ ruby: false });
  expect(build(base, {}).japaneseTypeset).not.toBe(base.japaneseTypeset);
  expect(build(base, { japaneseTypeset: undefined })).not.toHaveProperty('japaneseTypeset');
  expect(build(legacy('A'), {})).not.toHaveProperty('japaneseTypeset');
  for (const result of [createTextLayerData(base), updateTextLayerData(base, { text: 'B' }),
    createTextLayer(56, 64, base, 'Owned').textData!]) {
    expect(japanese(result)).toEqual({ ruby: false });
    expect(japanese(result)).not.toBe(base.japaneseTypeset);
  }
  const { resizeCanvas } = await import('../../src/core/doc-ops');
  const page = await pageWithText('resized', [base], 56, 64, true);
  const moved = resizeCanvas(page, { w: 60, h: 70, anchor: 'center' });
  expect(japanese(moved.layers[0].textData)).toEqual({ ruby: false });
});

it.each(['setActiveTextLayout', 'updateActiveTextLayer'] as const)(
  'M3-1-21 / C-08 %s owns values and records only actual pixel or stored-value edits',
  async action => {
    const { store, getLayer, edits } = await textSession('A');
    const apply = edits[action];
    const initial = snapshot(getLayer());
    const external: Settings = {};
    apply({ japaneseTypeset: external });
    const empty = getLayer();
    expect(japanese(empty.textData)).toEqual({});
    expect(japanese(empty.textData)).not.toBe(external);
    external.ruby = false;
    expect(japanese(empty.textData)).toEqual({});
    expect(empty.pixels).toEqual(initial.pixels);

    apply({ japaneseTypeset: { enabled: undefined } });
    expect(snapshot(getLayer())).toEqual(snapshot(empty));
    apply({ japaneseTypeset: { ruby: true, rubyOffsetPx: -0 } });
    const explicit = getLayer();
    expect(japanese(explicit.textData)).toEqual({ ruby: true, rubyOffsetPx: expect.any(Number) });
    expect(explicit.pixels).toEqual(initial.pixels);
    apply({ japaneseTypeset: { rubyOffsetPx: 0, ruby: true } });
    expect(snapshot(getLayer())).toEqual(snapshot(explicit));
    apply({ text: 'unsafe', vertical: true, japaneseTypeset: { rubyScale: 9 } });
    expect(snapshot(getLayer())).toEqual(snapshot(explicit));
    apply({ japaneseTypeset: undefined });
    expect(getLayer().textData).not.toHaveProperty('japaneseTypeset');

    store.getState().undo();
    const restored = getLayer();
    expect(snapshot(restored)).toEqual(snapshot(explicit));
    expect(japanese(restored.textData)).not.toBe(japanese(explicit.textData));
    store.getState().undo();
    expect(snapshot(getLayer())).toEqual(snapshot(empty));
    store.getState().undo();
    expect(snapshot(getLayer())).toEqual(initial);
  },
);

it('M3-1-22 / C-12 undoes and redoes four real Japanese edits with exact raw text and full pixels', async () => {
  const { store, getLayer, edits } = await textSession('｜A《x》12');
  const layerId = getLayer().id;
  const original = snapshot(getLayer());
  const { rasterizeTextLayer } = await textApi();
  const values = [original];
  const records: Settings[] = [{}, {}, { boutenStyle: 'triangle' }, { boutenStyle: 'triangle' }];
  const edited = '｜AB《読\u307F》\\{\r\n{{?!}}\r字\n';
  const steps = [
    () => edits.setActiveTextLayout({ japaneseTypeset: {} }),
    () => edits.setActiveTextLayout({ vertical: true }),
    () => edits.setActiveTextLayout({ japaneseTypeset: { boutenStyle: 'triangle' } }),
    () => edits.updateActiveTextLayer({ text: edited }),
  ];
  for (const [index, step] of steps.entries()) {
    step();
    const layer = getLayer();
    expect(japanese(layer.textData)).toEqual(records[index]);
    expect(layer.textData!.text).toBe(index === 3 ? edited : '｜A《x》12');
    expect(layer.pixels).toEqual(rasterizeTextLayer(layer.textData!, 56, 64));
    expect(layer.pixels).not.toEqual(values[index].pixels);
    values.push(snapshot(layer));
  }
  for (const expected of values.slice(0, -1).reverse()) {
    store.getState().undo();
    expect(snapshot(getLayer())).toEqual(expected);
  }
  expect(getLayer().textData).not.toHaveProperty('japaneseTypeset');
  store.getState().undo();
  expect(store.getState().doc.layers.some(l => l.id === layerId)).toBe(false);
  store.getState().redo();
  for (const expected of values.slice(1)) {
    store.getState().redo();
    expect(snapshot(getLayer())).toEqual(expected);
  }
  expect(store.getState().canRedo).toBe(false);
});

async function mount(
  window: Window & typeof globalThis,
  factory: () => Promise<import('react').ComponentType>,
  run: (host: HTMLElement, act: typeof import('react')['act']) => Promise<void>,
) {
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const Component = await factory();
  const host = window.document.createElement('div');
  window.document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(Component)));
    await run(host, act);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

function labelled<T extends HTMLElement>(host: HTMLElement, label: string): T {
  const direct = Array.from(host.querySelectorAll<T>('[aria-label]'))
    .find(el => el.getAttribute('aria-label') === label);
  const wrapped = Array.from(host.querySelectorAll<HTMLLabelElement>('label')).find(el => {
    const copy = el.cloneNode(true) as HTMLLabelElement;
    copy.querySelectorAll('input, textarea, select, button').forEach(control => control.remove());
    return copy.textContent?.trim() === label;
  })?.control;
  const namedButton = Array.from(host.querySelectorAll('button, [role="switch"]'))
    .find(el => el.textContent?.trim() === label);
  const referenced = Array.from(host.querySelectorAll<T>('[aria-labelledby]')).find(el =>
    el.getAttribute('aria-labelledby')?.split(/\s+/)
      .map(id => host.ownerDocument.getElementById(id)?.textContent?.trim()).join(' ') === label);
  const control = direct ?? wrapped ?? referenced ?? namedButton;
  expect(control, `accessible control ${label}`).toBeDefined();
  return control as T;
}

function changeValue(control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const window = control.ownerDocument.defaultView!;
  const proto = Object.getPrototypeOf(control);
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(control, value);
  control.dispatchEvent(new window.Event(control.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}

it('M3-1-23 / C-08 / C-12 edits raw Story text across pages and guards metadata-only replay conflicts', async () => {
  const store = await storeApi();
  const { rasterizeTextLayer } = await textApi();
  const story = await import('../../src/domain/manga/story-editor');
  const first = await pageWithText('story-one', [active('|A《x》{{12}}', { boutenStyle: 'dot' })], 56, 68);
  const secondRaw = '｜B《x》\\|\r\n{{A1}}\r';
  const second = await pageWithText('story-two', [active(secondRaw, { kinsoku: true }, { vertical: true })], 64, 72);
  const unrelated = { ...first.layers[0], id: 'unrelated', name: 'Unrelated', textData: undefined,
    pixels: new Uint8ClampedArray(56 * 68 * 4) };
  unrelated.pixels.set([4, 5, 6, 255]);
  for (const page of [first, second]) {
    page.layers[0].pixels = rasterizeTextLayer(page.layers[0].textData!, page.width, page.height);
  }
  first.layers.push(unrelated);
  const source = await bookOf(first, second);
  expect(story.extractStoryEntries(source).map(entry => entry.text)).toEqual(['|A《x》{{12}}', secondRaw]);
  const pure = story.applyStoryEdits(source, [{ pageId: first.id, layerId: first.layers[0].id, text: '|C《x》' }]);
  expect(japanese(pure.book.pages[0].layers[0].textData)).toEqual({ boutenStyle: 'dot' });
  expect(japanese(pure.book.pages[0].layers[0].textData)).not.toBe(japanese(first.layers[0].textData));
  const replaced = story.replaceStoryText(source, '《x》', '《z》');
  expect(replaced.book.pages[1].layers[0].textData?.text).toBe(secondRaw.replace('《x》', '《z》'));

  store.getState().newDocument(56, 68, 'Story history');
  store.setState({ project: source, doc: first });
  const current = (i: number) => store.getState().project!.pages[i].layers[0];
  const check = (i: number, raw: string, settings: Settings) => {
    const page = store.getState().project!.pages[i];
    const layer = current(i);
    expect(layer.textData?.text).toBe(raw);
    expect(japanese(layer.textData)).toEqual(settings);
    expect(layer.pixels).toEqual(rasterizeTextLayer(layer.textData!, page.width, page.height));
  };
  const firstBefore = snapshot(current(0));
  const secondBefore = snapshot(current(1));
  const next = '|C《x》{{12}}';
  await inJsdom(async window => {
    await mount(window, async () => (await import('../../src/ui/palettes/StoryEditorPanel')).StoryEditorPanel, async (host, act) => {
      const button = (label: string) => {
        const target = [...host.querySelectorAll('button')].find(el => el.textContent?.trim() === label);
        expect(target, label).toBeDefined();
        return target!;
      };
      const fields = host.querySelectorAll('textarea');
      expect(fields).toHaveLength(2);
      expect(fields[0].value).toBe(firstBefore.data.text);
      await act(async () => changeValue(fields[0], next));
      await act(async () => button('一括反映').click());
      check(0, next, { boutenStyle: 'dot' });
      expect(snapshot(current(1))).toEqual(secondBefore);
      expect(current(0).pixels).not.toEqual(firstBefore.pixels);

      await act(async () => changeValue(labelled<HTMLInputElement>(host, '検索語'), '《x》'));
      await act(async () => changeValue(labelled<HTMLInputElement>(host, '置換後'), '《z》'));
      await act(async () => button('一括置換').click());
      check(0, next.replace('《x》', '《z》'), { boutenStyle: 'dot' });
      check(1, secondRaw.replace('《x》', '《z》'), { kinsoku: true });
      expect(store.getState().project!.pages[0].layers[1]).toEqual(unrelated);
      const after = [snapshot(current(0)), snapshot(current(1))];

      await act(async () => store.getState().undo());
      check(0, next, { boutenStyle: 'dot' });
      expect(snapshot(current(1))).toEqual(secondBefore);
      await act(async () => store.getState().undo());
      expect(snapshot(current(0))).toEqual(firstBefore);
      expect(store.getState().canUndo).toBe(false);
      await act(async () => store.getState().redo());
      await act(async () => store.getState().redo());
      expect([snapshot(current(0)), snapshot(current(1))]).toEqual(after);

      await act(async () => { expect(store.getState().selectPage(second.id)).toBe(true); });
      const edit: EditActions = store.getState();
      await act(async () => edit.setActiveTextLayout({ japaneseTypeset: { kinsoku: false } }));
      const updated = snapshot(current(1));
      expect(updated.data.text).toBe(after[1].data.text);
      expect(updated.pixels).toEqual(after[1].pixels);
      expect(japanese(current(1).textData)).toEqual({ kinsoku: false });
      await act(async () => { expect(store.getState().selectPage(first.id)).toBe(true); });
      await act(async () => store.getState().undo());
      check(0, next, { boutenStyle: 'dot' });
      expect(snapshot(current(1))).toEqual(updated);
      await act(async () => store.getState().redo());
      expect(snapshot(current(0))).toEqual(after[0]);
      expect(snapshot(current(1))).toEqual(updated);
    });
  });
});

it('M3-1-24 exposes and commits Japanese controls in the real text panel', async () => {
  const { store, getLayer } = await textSession('|A《x》{{12}}42');
  const { rasterizeTextLayer } = await textApi();
  store.getState().setTool('text');
  await inJsdom(async window => {
    await mount(window, async () => (await import('../../src/ui/palettes/ToolPropertyPanel')).default, async (host, act) => {
      const control = (name: string) => labelled<HTMLInputElement>(host, name);
      const mode = () => labelled<HTMLInputElement | HTMLButtonElement>(host, '日本語組版');
      const modeOn = () => {
        const field = mode();
        return 'checked' in field ? field.checked :
          (field.getAttribute('aria-checked') ?? field.getAttribute('aria-pressed')) === 'true';
      };
      const settings = () => japanese(getLayer().textData);
      const toggle = async (name: string) => { await act(async () => labelled<HTMLElement>(host, name).click()); };
      const rubyScale = 'ルビ倍率';
      const offset = 'ルビ位置補正（px）';
      const height = '最大列高（px）';
      const auto = '縦中横（自動）';
      const set = async (name: string, value: string) => {
        await act(async () => changeValue(control(name), value));
      };
      const commit = async (name: string, method: 'enter' | 'blur') => {
        const element = control(name);
        await act(async () => {
          if (method === 'enter') {
            element.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
          } else {
            element.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }));
          }
        });
      };

      expect(modeOn()).toBe(false);
      expect(settings()).toBeUndefined();
      const markControl = () => labelled<HTMLSelectElement>(host, '圏点スタイル');
      for (const name of ['ルビ', rubyScale, offset, auto, '禁則処理', height]) expect(control(name).disabled).toBe(true);
      expect(markControl().disabled).toBe(true);
      for (const old of ['文字', 'サイズ', '色', '整列', '最大幅', '縦書き']) labelled(host, old);
      expect(labelled<HTMLTextAreaElement>(host, '文字').tagName).toBe('TEXTAREA');
      expect(host.textContent).toContain('｜漢字《かんじ》');
      expect(host.textContent).toContain('漢字《かんじ》');
      expect(host.textContent).toContain('{{12}}');
      expect(host.textContent).toContain('\\');

      const legacyPixels = getLayer().pixels!.slice();
      await toggle('日本語組版');
      expect(modeOn()).toBe(true);
      expect(settings()).toEqual({});
      expect(getLayer().pixels).not.toEqual(legacyPixels);
      expect(control('ルビ').checked).toBe(true);
      expect(control('禁則処理').checked).toBe(true);
      expect(control(auto).disabled).toBe(true);
      expect(control(height).disabled).toBe(true);
      for (const [name, min, max, step] of [
        [rubyScale, '0.25', '0.80', '0.01'], [offset, '-32', '32', '1'], [height, '1', '16384', '1'],
      ]) {
        const input = control(name);
        expect(Number(input.min)).toBe(Number(min));
        expect(Number(input.max)).toBe(Number(max));
        expect(Number(input.step || '1')).toBe(Number(step));
      }

      await set(rubyScale, '0.451');
      expect(settings()).toEqual({});
      await commit(rubyScale, 'enter');
      expect(settings()).toEqual({ rubyScale: 0.451 });
      const committed = getLayer();
      await commit(rubyScale, 'blur');
      expect(snapshot(getLayer())).toEqual(snapshot(committed));
      await act(async () => store.getState().undo());
      expect(settings()).toEqual({});
      await act(async () => store.getState().redo());
      expect(settings()).toEqual({ rubyScale: 0.451 });

      for (const [name, value] of [[rubyScale, '0.81'], [offset, '1.5'], [offset, '-33']]) {
        const before = snapshot(getLayer());
        const displayed = control(name).value;
        await set(name, value);
        await commit(name, 'blur');
        expect(snapshot(getLayer())).toEqual(before);
        expect(control(name).value).toBe(displayed);
      }
      const currentOffset = control(offset).value;
      const offsetInput = control(offset);
      if (offsetInput.type === 'number') {
        // jsdom sanitizes partial numeric values without setting the browser's badInput flag.
        const validity = vi.spyOn(offsetInput, 'validity', 'get').mockReturnValue({
          badInput: true, valid: false,
        } as ValidityState);
        try {
          await set(offset, '-');
          await commit(offset, 'blur');
        } finally {
          validity.mockRestore();
        }
      } else {
        await set(offset, '-');
        await commit(offset, 'blur');
      }
      expect(settings()).toEqual({ rubyScale: 0.451 });
      expect(control(offset).value).toBe(currentOffset);
      await set(offset, '2');
      await commit(offset, 'blur');
      await toggle('ルビ');
      expect(settings()).toEqual({ rubyScale: 0.451, rubyOffsetPx: 2, ruby: false });
      await toggle('禁則処理');
      await toggle('縦書き');
      expect(getLayer().textData?.vertical).toBe(true);
      expect(control(auto).disabled).toBe(false);
      expect(control(height).disabled).toBe(false);
      expect(control(auto).checked).toBe(true);
      await toggle(auto);
      await set(height, '14');
      await commit(height, 'enter');
      const items = Array.from(markControl().options, item => [item.value, item.textContent?.trim()]);
      expect(items).toEqual([
        ['none', 'なし'], ['sesame', 'ごま（﹅）'], ['dot', '点（・）'], ['circle', '白丸（○）'],
        ['filled-circle', '黒丸（●）'], ['triangle', '三角（▲）'], ['double-circle', '二重丸（◎）'],
      ]);
      await act(async () => changeValue(markControl(), 'circle'));
      const configured: Settings = {
        rubyScale: 0.451, rubyOffsetPx: 2, ruby: false, kinsoku: false,
        autoTatechuyoko: false, maxColumnHeightPx: 14, boutenStyle: 'circle',
      };
      expect(settings()).toEqual(configured);
      const markedLayer = getLayer();
      expect(markedLayer.pixels).toEqual(rasterizeTextLayer(markedLayer.textData!, 56, 64));
      // At the default scale 2, the explicit 12 column starts at x=34 and has one 4x4 mark.
      expect(alphaRegion(markedLayer.pixels!, 56, 45, 5, 4, 4)).toEqual(sampledMask(styleMasks.circle.split('/'), 4, 4));
      for (const value of ['0', '16385', '1.5']) {
        await set(height, value);
        await commit(height, 'enter');
        expect(settings()).toEqual(configured);
        expect(control(height).value).toBe('14');
      }

      await toggle('日本語組版');
      expect(modeOn()).toBe(false);
      expect(settings()).toEqual({ ...configured, enabled: false });
      expect(control(height).disabled).toBe(true);
      expect(markControl().disabled).toBe(true);
      await toggle('日本語組版');
      expect(modeOn()).toBe(true);
      expect(settings()).toEqual(configured);
      expect(getLayer().pixels).toEqual(markedLayer.pixels);
      for (const name of [rubyScale, offset, height]) {
        await set(name, '');
        await commit(name, 'blur');
      }
      expect(settings()).toEqual({ ruby: false, kinsoku: false, autoTatechuyoko: false, boutenStyle: 'circle' });

      await act(async () => changeValue(labelled<HTMLTextAreaElement>(host, '文字'), '|B《z》\r\n{{21}}'));
      expect(getLayer().textData?.text).toBe('|B《z》\n{{21}}');
      await act(async () => store.getState().newDocument(56, 64, 'Raster only'));
      expect([...host.querySelectorAll('[aria-label], label')].some(el =>
        el.getAttribute('aria-label') === '日本語組版' || el.textContent?.trim() === '日本語組版')).toBe(false);
    });
  });
});

it('M3-1-17 / C-15 exchanges raw PSD text and cache with legacy PSD bounds and omits Japanese settings', async () => {
  const { exportPSD, importPSD } = await import('../../src/io/psd');
  const { readPsd } = await import('ag-psd');
  const { measureTextLayer } = await textApi();
  const raw = '｜A《x》{{12}}\\|';
  const typography = { fontFamily: 'Example Gothic', fontSize: 21, lineHeight: 26, bold: true, italic: true };
  const input = active(raw, { ruby: true, boutenStyle: 'dot' }, { ...typography, x: 3, y: 5, scale: 2 });
  expect(size(measureTextLayer(input))).toEqual([43, 30]);
  const page = await pageWithText('psd', [input], 56, 64, true);
  const oldPage = await pageWithText('legacy-psd', [legacy(raw, { ...typography, x: 3, y: 5, scale: 2 })], 56, 64, true);
  delete page.layers[0].mask;
  delete oldPage.layers[0].mask;
  await inJsdom(async () => {
    const buffer = await exportPSD(page);
    const previous = await exportPSD(oldPage);
    const options = { skipLayerImageData: true, skipCompositeImageData: true };
    const currentText = readPsd(buffer, options).children?.[0].text;
    expect(currentText?.text).toBe(raw);
    expect(currentText).toEqual(readPsd(previous, options).children?.[0].text);
    const imported = (await importPSD(buffer)).doc.layers[0];
    expect(imported.textData?.text).toBe(raw);
    expect(imported.textData).not.toHaveProperty('japaneseTypeset');
    expect(imported.textData).toMatchObject(typography);
    expect(imported.pixels).toEqual(page.layers[0].pixels);
  });
});

it('M3-1-25 / C-14 runs the headless compiler, Node parser/layout/raster and acyclic architecture gate', async () => {
  expect(typeof document).toBe('undefined');
  const parse = await parser();
  const layout = await layoutEngine();
  const { rasterizeTextLayer } = await textApi();
  expect(parse('漢字《かんじ》12')).toEqual([
    ruby(['漢', '字'], ['か', 'ん', 'じ']), pair('auto', '12'),
  ]);
  expect(layout('{{!?}}', 'vertical').items.map(item => item.kind)).toEqual(['tatechuyoko', 'tatechuyoko']);
  await usingProvider(() => {
    const pixels = rasterizeTextLayer(active('|字《x》'), 5, 12);
    expect(alphaRegion(pixels, 5, 0, 4, 5, 7)).toEqual(sampledMask(fallbackMask, 5, 7));
  });
  npm('run', 'check:headless');
  expect(npm('run', 'test:arch', '--', '--no-cache')).toContain('1 passed');
}, 120_000);

it('M3-1-26 keeps the production static JavaScript entry closure within 125,000 gzip bytes', async () => {
  const layout = await layoutEngine();
  expect(layout('|字《じ》{{12}}', 'vertical').items.map(item => item.kind))
    .toEqual(['base', 'tatechuyoko', 'tatechuyoko', 'ruby']);

  // Use the production Vite configuration with in-memory output, then apply the same
  // index.html static-import closure and gzip accounting as check:initial-js.
  npm('run', 'typecheck', '--', '--incremental', 'false');
  const { build } = await import('vite');
  const { default: configuration } = await import('../../vite.config');
  const production = await (typeof configuration === 'function'
    ? configuration({ command: 'build', mode: 'production' }) : configuration);
  const output = await build({
    ...production, configFile: false, mode: 'production',
    build: { ...production.build, write: false },
  });
  const outputs = Array.isArray(output) ? output : [output];
  const files = outputs.flatMap(bundle => 'output' in bundle ? bundle.output : []);
  const manifestFile = files.find(file => file.fileName === '.vite/manifest.json');
  expect(manifestFile?.type).toBe('asset');
  if (manifestFile?.type !== 'asset') return;
  type ManifestChunk = { file: string; imports?: string[]; dynamicImports?: string[] };
  const manifest: Record<string, ManifestChunk> = JSON.parse(String(manifestFile.source));
  const visited = new Set<string>();
  const initialScripts = new Set<string>();
  const pending = ['index.html'];
  while (pending.length > 0) {
    const key = pending.pop()!;
    if (visited.has(key)) continue;
    visited.add(key);
    const chunk = manifest[key];
    expect(chunk, `manifest entry ${key}`).toBeDefined();
    if (chunk.file.endsWith('.js')) initialScripts.add(chunk.file);
    pending.push(...(chunk.imports ?? []));
  }
  expect(initialScripts.size).toBeGreaterThan(0);
  let initialBytes = 0;
  for (const name of initialScripts) {
    const file = files.find(candidate => candidate.fileName === name);
    expect(file?.type).toBe('chunk');
    if (file?.type === 'chunk') initialBytes += gzipSync(file.code).length;
  }
  console.info(`[initial-js] Total: ${initialBytes} / 125000 gzip bytes`);
  expect(initialBytes).toBeLessThanOrEqual(125_000);
  for (const [key, chunk] of Object.entries(manifest)) {
    if (!/(japanese.*editor|editor.*japanese)/i.test(key)) continue;
    expect(initialScripts.has(chunk.file)).toBe(false);
    expect(Object.values(manifest).some(entry => entry.dynamicImports?.includes(key))).toBe(true);
  }
}, 120_000);
