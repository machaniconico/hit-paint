import { ROTATE_90_CHARS, CORNER_PUNCT_CHARS } from './japanese-punctuation';
export { parseJapaneseText, type JapaneseTextToken } from './japanese-parser';
export * from './japanese-cells';

/**
 * Gap 2: Professional Japanese Vertical Typesetting Engine (Headless-Pure).
 * Supports:
 * - Ruby furigana parsing: `｜漢字《かんじ》` and `漢字《かんじ》`
 * - Kinsoku shori (行頭禁則 / 行末禁則)
 * - Tatechuyoko (縦中横: 2-digit numbers & `!?`, `!!`, `?!`)
 * - Vertical punctuation rotation (`ー`, `…`, `「」`, `（）`, etc.) & corner offset (`。`, `、`)
 * - Kerning / letter-spacing / line-height layout coordinates
 */

export interface RubyToken {
  readonly base: string;
  readonly ruby?: string;
  readonly isTatechuyoko: boolean;
}

export interface VerticalTypesetOptions {
  readonly fontSizePx: number;
  readonly maxColumnHeightPx: number;
  readonly lineSpacingPx?: number;
  readonly letterSpacingPx?: number;
  readonly rubyScale?: number;
  readonly enableKinsoku?: boolean;
  readonly enableTatechuyoko?: boolean;
}

export interface PlacedGlyph {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly fontSizePx: number;
  readonly rotateDeg: number;
  readonly isRuby: boolean;
  readonly isTatechuyoko: boolean;
  readonly columnIndex: number;
}

export interface VerticalTypesetLayout {
  readonly glyphs: readonly PlacedGlyph[];
  readonly columnCount: number;
  readonly totalWidthPx: number;
  readonly totalHeightPx: number;
}

const LINE_START_FORBIDDEN = new Set(
  '。、，．」』】）！？ーぁぃぅぇぉっゃゅょァィゥェォッャュョ…‥・:;'.split(''),
);
const LINE_END_FORBIDDEN = new Set('「『【（〔〈《'.split(''));
const GLYPH_CLUSTER = /[^\n]\p{M}*|\n/uy;
const KANJI_START = /^[\p{Unified_Ideograph}々]/u;

function readGlyph(text: string, index: number): string {
  GLYPH_CLUSTER.lastIndex = index;
  return GLYPH_CLUSTER.exec(text)?.[0] ?? '';
}

export function splitGlyphs(text: string): string[] {
  const glyphs: string[] = [];
  for (let i = 0; i < text.length;) {
    const glyph = readGlyph(text, i);
    glyphs.push(glyph);
    i += glyph.length;
  }
  return glyphs;
}

/**
 * Parse Japanese text with optional ruby syntax (`｜漢字《ふりがな》` or `漢字《ふりがな》`)
 * and automatic 2-char tatechuyoko clusters (`12`, `!?`, `!!`, `?!`).
 */
export function parseRubyText(input: string, enableTatechuyoko = true): RubyToken[] {
  const tokens: RubyToken[] = [];
  let i = 0;
  let kanjiRunEnd = 0;

  while (i < input.length) {
    const glyph = readGlyph(input, i);
    // Explicit ruby: ｜base《ruby》
    if (input[i] === '｜' || input[i] === '|') {
      const open = input.indexOf('《', i + 1);
      const close = open >= 0 ? input.indexOf('》', open + 1) : -1;
      if (open > i + 1 && close > open + 1) {
        const base = input.slice(i + 1, open);
        const ruby = input.slice(open + 1, close);
        tokens.push({ base, ruby, isTatechuyoko: false });
        i = close + 1;
        continue;
      }
    }

    // Implicit kanji ruby: 漢字《ruby》
    if (i >= kanjiRunEnd && KANJI_START.test(glyph)) {
      let j = i + glyph.length;
      while (j < input.length) {
        const kanji = readGlyph(input, j);
        if (!KANJI_START.test(kanji)) break;
        j += kanji.length;
      }
      kanjiRunEnd = j;
      if (input[j] === '《') {
        const close = input.indexOf('》', j + 1);
        if (close > j + 1) {
          tokens.push({ base: input.slice(i, j), ruby: input.slice(j + 1, close), isTatechuyoko: false });
          i = close + 1;
          continue;
        }
      }
    }

    // Tatechuyoko: 2-digit numbers or !? / !! / ?!
    if (enableTatechuyoko && glyph.length === 1 && i + 1 < input.length) {
      const pair = input.slice(i, i + 2);
      const prevIsDigit = i > 0 && /[0-9]/.test(input[i - 1]);
      const nextIsDigit = i + 2 < input.length && /[0-9]/.test(input[i + 2]);
      if (((/^[0-9]{2}$/.test(pair) && !prevIsDigit && !nextIsDigit) || /^[!?]{2}$/.test(pair))
        && readGlyph(input, i + 1).length === 1) {
        tokens.push({ base: pair, isTatechuyoko: true });
        i += 2;
        continue;
      }
    }

    tokens.push({ base: glyph, isTatechuyoko: false });
    i += glyph.length;
  }

  return tokens;
}

/**
 * Compute right-to-left vertical Japanese manga typesetting layout with ruby,
 * kinsoku shori (line-start & line-end forbidden rules), and tatechuyoko.
 */
export function layoutVerticalJapanese(
  text: string,
  opts: VerticalTypesetOptions,
): VerticalTypesetLayout {
  const fontSize = Math.max(8, opts.fontSizePx);
  const stepY = fontSize + (opts.letterSpacingPx ?? 0);
  const rubyScale = opts.rubyScale ?? 0.45;
  const rubyFontSize = Math.max(6, Math.round(fontSize * rubyScale));
  const colStepX = fontSize + (opts.lineSpacingPx ?? Math.round(fontSize * 0.65));
  const maxHeight = Math.max(stepY, opts.maxColumnHeightPx);
  const enableKinsoku = opts.enableKinsoku ?? true;
  const enableTatechuyoko = opts.enableTatechuyoko ?? true;

  const rawTokens = parseRubyText(text, enableTatechuyoko);
  // Keep clusters intact when expanding ruby base spans into glyphs.
  interface Unit {
    chars: string[];
    ruby?: string;
    isTatechuyoko: boolean;
    newline: boolean;
  }
  const units: Unit[] = [];
  for (const tok of rawTokens) {
    if (tok.base === '\n') {
      units.push({ chars: [], isTatechuyoko: false, newline: true });
    } else if (tok.isTatechuyoko) {
      units.push({ chars: [tok.base], ruby: tok.ruby, isTatechuyoko: true, newline: false });
    } else {
      units.push({ chars: tok.ruby ? splitGlyphs(tok.base) : [tok.base], ruby: tok.ruby, isTatechuyoko: false, newline: false });
    }
  }

  // Group into vertical columns with kinsoku rules
  const columns: Unit[][] = [[]];
  let colHeight = 0;

  for (let idx = 0; idx < units.length; idx++) {
    const unit = units[idx];
    if (unit.newline) {
      columns.push([]);
      colHeight = 0;
      continue;
    }
    const unitH = unit.chars.length * stepY;
    const curCol = columns[columns.length - 1];

    if (curCol.length > 0 && colHeight + unitH > maxHeight) {
      const firstChar = unit.chars[0] ?? '';
      // 行頭禁則: hang punctuation onto current column instead of starting next column with it
      if (enableKinsoku && unit.chars.length === 1 && LINE_START_FORBIDDEN.has(firstChar)) {
        curCol.push(unit);
        columns.push([]);
        colHeight = 0;
        continue;
      }
      // 行末禁則: if the previous char in curCol is an opening bracket, push it to the new column
      const lastPrev = curCol[curCol.length - 1];
      if (
        enableKinsoku &&
        lastPrev &&
        lastPrev.chars.length === 1 &&
        LINE_END_FORBIDDEN.has(lastPrev.chars[0])
      ) {
        curCol.pop();
        columns.push([lastPrev, unit]);
        colHeight = (lastPrev.chars.length + unit.chars.length) * stepY;
        continue;
      }
      columns.push([unit]);
      colHeight = unitH;
    } else {
      curCol.push(unit);
      colHeight += unitH;
    }
  }

  const columnCount = columns.length;
  const totalWidthPx = columnCount * colStepX;
  const glyphs: PlacedGlyph[] = [];
  let maxObservedHeight = 0;

  // Columns flow right-to-left (column 0 is rightmost)
  for (let c = 0; c < columnCount; c++) {
    const col = columns[c];
    const colX = (columnCount - 1 - c) * colStepX + fontSize * 0.5;
    let y = fontSize * 0.5;

    for (const unit of col) {
      const startY = y;
      for (const ch of unit.chars) {
        const rotateDeg = !unit.isTatechuyoko && ROTATE_90_CHARS.has(ch) ? 90 : 0;
        const offsetX = CORNER_PUNCT_CHARS.has(ch) ? fontSize * 0.28 : 0;
        const offsetY = CORNER_PUNCT_CHARS.has(ch) ? -fontSize * 0.25 : 0;
        glyphs.push({
          text: ch,
          x: colX + offsetX,
          y: y + offsetY,
          fontSizePx: unit.isTatechuyoko ? Math.round(fontSize * 0.85) : fontSize,
          rotateDeg,
          isRuby: false,
          isTatechuyoko: unit.isTatechuyoko,
          columnIndex: c,
        });
        y += stepY;
      }

      if (unit.ruby) {
        const rubyChars = splitGlyphs(unit.ruby);
        const spanH = Math.max(stepY, y - startY);
        const rubyStep = Math.min(rubyFontSize, spanH / Math.max(1, rubyChars.length));
        const rubyStartY = startY + (spanH - rubyStep * rubyChars.length) * 0.5;
        const rubyX = colX + fontSize * 0.68;
        for (let r = 0; r < rubyChars.length; r++) {
          glyphs.push({
            text: rubyChars[r],
            x: rubyX,
            y: rubyStartY + r * rubyStep,
            fontSizePx: rubyFontSize,
            rotateDeg: ROTATE_90_CHARS.has(rubyChars[r]) ? 90 : 0,
            isRuby: true,
            isTatechuyoko: false,
            columnIndex: c,
          });
        }
      }
    }
    maxObservedHeight = Math.max(maxObservedHeight, y);
  }

  return {
    glyphs,
    columnCount,
    totalWidthPx,
    totalHeightPx: maxObservedHeight,
  };
}
