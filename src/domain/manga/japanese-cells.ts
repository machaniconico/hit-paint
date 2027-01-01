import type { BoutenStyle, TextAlign } from '../../types';
import { parseJapaneseText, isWhitespace } from './japanese-parser';
import { isBoutenStyle } from './japanese-options';
import { ROTATE_90_CHARS, CORNER_PUNCT_CHARS } from './japanese-punctuation';

export interface JapaneseCellLayoutOptions {
  readonly direction: 'horizontal' | 'vertical';
  readonly cellWidthPx: number;
  readonly cellHeightPx: number;
  readonly letterSpacingPx?: number;
  readonly wrapLimitPx?: number;
  readonly align?: TextAlign;
  readonly ruby?: boolean;
  readonly rubyScale?: number;
  readonly rubyOffsetPx?: number;
  readonly autoTatechuyoko?: boolean;
  readonly kinsoku?: boolean;
  readonly boutenStyle?: BoutenStyle;
}

export interface JapaneseCellRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type JapaneseLayoutItem = JapaneseCellRect &
  (
    | {
        readonly kind: 'base' | 'ruby' | 'tatechuyoko';
        readonly text: string; // one grapheme per raster box, including inside a 縦中横 cluster
        readonly rotateDeg: 0 | 90;
        readonly trackIndex: number;
      }
    | {
        readonly kind: 'bouten';
        readonly style: Exclude<BoutenStyle, 'none'>;
        readonly trackIndex: number;
      }
  );

export interface JapaneseCellLayout {
  readonly items: readonly JapaneseLayoutItem[];
  readonly tracks: readonly {
    readonly baseText: string;
    readonly mainOffsetPx: number;
    readonly mainExtentPx: number;
  }[];
  readonly width: number;
  readonly height: number;
}

const startForbidden = new Set('。、，．」』】）！？ーぁぃぅぇぉっゃゅょァィゥェォッャュョ…‥・:;〕〉》)]}!?.,');
const endForbidden = new Set('「『【（〔〈《([{');
const { max, min, floor, round } = Math;
function integer(v: number | undefined, low: number, high: number, fallback: number) {
  return v !== undefined && Number.isFinite(v) ? max(low, min(high, Math.trunc(v))) : fallback;
}

interface Unit {
  base: readonly string[];
  combined: boolean;
  reading: readonly string[];
  extent: number;
  inset: number;
  rubyMain: number;
  rubyCross: number;
}
interface Row {
  units: Unit[];
  extent: number;
  continues: boolean;
}

// Prefix advances and the start of the current opening suffix let a break
// carry arbitrarily many opening brackets forward without scanning them again.
function wrap(units: Unit[], rows: Row[], limit: number, gap: number, kinsoku: boolean) {
  const prefix = [0];
  let start = 0,
    end = 0,
    suffix = 0;
  function emit(stop: number) {
    rows.push({
      units: units.slice(start, stop),
      extent: max(0, prefix[stop] - prefix[start] - gap),
      continues: stop < units.length,
    });
    start = stop;
  }
  function take() {
    const { base, extent } = units[end++];
    prefix.push(prefix[end - 1] + extent + gap);
    if (!endForbidden.has(base[base.length - 1][0])) suffix = end;
  }
  const hangs = () => end < units.length && startForbidden.has(units[end].base[0][0]);
  while (end < units.length) {
    if (end === start || prefix[end] - prefix[start] + units[end].extent <= limit) take();
    else if (kinsoku && hangs()) {
      while (hangs()) take();
      emit(end);
    } else {
      const stop = kinsoku ? max(start, suffix) : end;
      if (stop > start) emit(stop);
      take();
    }
  }
  if (start < end || !end) emit(end);
}

function glyphBox(
  kind: 'base' | 'ruby',
  text: string,
  vertical: boolean,
  trackIndex: number,
  x: number,
  y: number,
  width: number,
  height: number,
): JapaneseLayoutItem {
  const rotate = vertical && ROTATE_90_CHARS.has(text[0]);
  if (rotate) {
    const w = max(1, min(width, floor((7 * height) / 5)));
    const h = max(1, min(height, floor((5 * w) / 7)));
    x += floor((width - w) / 2);
    y += floor((height - h) / 2);
    width = w;
    height = h;
  } else if (vertical && kind === 'base' && CORNER_PUNCT_CHARS.has(text[0])) {
    const w = Math.ceil(width * 0.72);
    x += width - w;
    width = w;
    height = Math.ceil(height * 0.75);
  }
  return { kind, text, trackIndex, x, y, width, height, rotateDeg: rotate ? 90 : 0 };
}

export function layoutJapaneseCells(text: string, options: JapaneseCellLayoutOptions): JapaneseCellLayout {
  const items: JapaneseLayoutItem[] = [];
  const tracks: JapaneseCellLayout['tracks'][number][] = [];
  if (!text) return { items, tracks, width: 0, height: 0 };
  const vertical = options.direction === 'vertical';
  const w = integer(options.cellWidthPx, vertical ? 4 : 1, 896, 5);
  const h = integer(options.cellHeightPx, 1, 896, 7);
  const main = vertical ? h : w,
    cross = vertical ? w : h;
  const gap = integer(options.letterSpacingPx, 0, 1024, 1);
  const limit = integer(options.wrapLimitPx, 0, 16384, Infinity);
  const align = vertical ? 'left' : options.align;
  const style = isBoutenStyle(options.boutenStyle) ? options.boutenStyle : 'none';
  const diameter = min(main, max(3, round(cross * 0.4)));
  const scale = Number.isFinite(options.rubyScale) ? max(0.25, min(0.8, options.rubyScale!)) : 0.45;
  const rm = max(1, round(main * scale)),
    rc = max(1, round(cross * scale));
  const rubyGap = max(1, round(cross / 5) + integer(options.rubyOffsetPx, -32, 32, 0));

  const rows: Row[] = [];
  let units: Unit[] = [];
  function add(base: readonly string[], reading: readonly string[] = [], combined = false) {
    const length = combined ? main : base.length * (main + gap) - gap;
    const extent = max(length, reading.length);
    const rubyMain = reading.length ? min(rm, floor(extent / reading.length)) : 0;
    units.push({
      base,
      reading,
      combined,
      extent,
      inset: floor((extent - length) / 2),
      rubyMain,
      rubyCross: rubyMain ? max(1, round((rc * rubyMain) / rm)) : 0,
    });
  }
  function finish() {
    wrap(units, rows, limit, gap, options.kinsoku !== false);
    units = [];
  }
  for (const token of parseJapaneseText(text, { autoTatechuyoko: vertical && options.autoTatechuyoko !== false })) {
    if (token.kind === 'break') finish();
    else if (token.kind === 'ruby' && options.ruby !== false) add(token.base, token.reading);
    else if (token.kind === 'tatechuyoko' && vertical) add(token.graphemes, [], true);
    else for (const g of token.kind === 'ruby' ? token.base : token.graphemes) add([g]);
  }
  finish();

  const reference = Number.isFinite(limit) ? limit : rows.reduce((n, r) => max(n, r.extent), 0);
  let crossSize = -2,
    mainSize = 0;
  const lanes = rows.map((row) => {
    let ruby = 0,
      first = -1,
      last = -1;
    row.units.forEach((u, i) => {
      if (u.rubyCross) ruby = max(ruby, rubyGap + u.rubyCross);
      if (!u.base.every(isWhitespace)) {
        if (first < 0) first = i;
        last = i;
      }
    });
    const marks = first >= 0 && style !== 'none' ? diameter + 1 : 0;
    crossSize += 2 + cross + ruby + marks;
    return { ruby, first, last, end: crossSize };
  });

  rows.forEach((row, trackIndex) => {
    const { ruby, first, last, end } = lanes[trackIndex];
    const baseCross = vertical ? crossSize - end : end - cross;
    const markCross = vertical ? baseCross + cross + ruby + 1 : baseCross - ruby - 1 - diameter;
    const slack = row.units.length ? max(0, reference - row.extent) : 0;
    const offset = align === 'center' ? floor(slack / 2) : align === 'right' ? slack : 0;
    const eligible = (u: Unit, i: number) => i > first && i < last && u.base.length === 1 && u.base[0] === ' ';
    const count = align === 'justify' && row.continues ? row.units.filter(eligible).length : 0;
    const extent = row.extent + (count ? slack : 0);
    tracks.push({
      baseText: row.units.map((u) => u.base.join('')).join(''),
      mainOffsetPx: offset,
      mainExtentPx: extent,
    });
    mainSize = max(mainSize, offset + extent);
    let cursor = offset,
      extra = count ? slack % count : 0;
    const readings: JapaneseLayoutItem[] = [],
      marks: JapaneseLayoutItem[] = [];
    function mark(at: number) {
      if (style === 'none') return;
      const pos = at + floor((main - diameter) / 2);
      marks.push({
        kind: 'bouten',
        style,
        trackIndex,
        width: diameter,
        height: diameter,
        x: vertical ? markCross : pos,
        y: vertical ? pos : markCross,
      });
    }
    row.units.forEach((u, i) => {
      if (u.combined) {
        const n = u.base.length,
          space = w >= 2 * n - 1 ? 1 : 0,
          available = w - (n - 1) * space;
        u.base.forEach((text, j) => {
          const left = floor((j * available) / n);
          const width = floor(((j + 1) * available) / n) - left,
            height = max(1, min(h, floor((7 * width) / 5)));
          items.push({
            kind: 'tatechuyoko',
            trackIndex,
            text,
            rotateDeg: 0,
            width,
            height,
            x: baseCross + left + j * space,
            y: cursor + floor((h - height) / 2),
          });
        });
        mark(cursor);
      } else {
        u.base.forEach((g, j) => {
          if (isWhitespace(g)) return;
          const pos = cursor + u.inset + j * (main + gap);
          items.push(
            glyphBox(
              'base',
              g,
              vertical,
              trackIndex,
              vertical ? baseCross : pos,
              vertical ? pos : baseCross,
              w,
              h,
            ),
          );
          mark(pos);
        });
        const { rubyMain: m, rubyCross: c, reading } = u;
        reading.forEach((g, j) => {
          if (isWhitespace(g)) return;
          const pos = cursor + floor((u.extent - reading.length * m) / 2) + j * m;
          readings.push(
            vertical
              ? glyphBox('ruby', g, true, trackIndex, baseCross + cross + rubyGap, pos, c, m)
              : glyphBox('ruby', g, false, trackIndex, pos, baseCross - rubyGap - c, m, c),
          );
        });
      }
      cursor += u.extent + gap;
      if (count && eligible(u, i)) cursor += floor(slack / count) + (extra-- > 0 ? 1 : 0);
    });
    for (const item of readings) items.push(item);
    for (const item of marks) items.push(item);
  });
  return { items, tracks, width: vertical ? crossSize : mainSize, height: vertical ? mainSize : crossSize };
}
