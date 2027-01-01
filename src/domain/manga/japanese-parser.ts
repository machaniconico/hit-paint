import { splitGraphemes } from 'unicode-segmenter/grapheme';

export type JapaneseTextToken =
  | { readonly kind: 'literal'; readonly graphemes: readonly string[] }
  | { readonly kind: 'ruby'; readonly base: readonly string[]; readonly reading: readonly string[] }
  | {
      readonly kind: 'tatechuyoko';
      readonly graphemes: readonly string[];
      readonly source: 'explicit' | 'auto';
    }
  | { readonly kind: 'break' };

// Unicode 16.0 White_Space and Unified_Ideograph (plus the iteration mark).
export const isWhitespace = (text: string) =>
  /^[\u0009-\u000d \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/.test(text);
const ideograph =
  /^[々\u3400-\u4dbf\u4e00-\u9fff﨎﨏﨑﨓﨔﨟﨡﨣﨤﨧﨨﨩\u{20000}-\u{2a6df}\u{2a700}-\u{2b739}\u{2b740}-\u{2b81d}\u{2b820}-\u{2cea1}\u{2ceb0}-\u{2ebe0}\u{2ebf0}-\u{2ee5d}\u{30000}-\u{3134a}\u{31350}-\u{323af}]/u;
const reserved = new Set(['|', '｜', '《', '》', '{', '}']);
const digit = (g: string) => /^[0-9]$/.test(g);
const bang = (g: string) => g === '!' || g === '?';

export function parseJapaneseText(
  text: string,
  options?: { readonly autoTatechuyoko?: boolean },
): readonly JapaneseTextToken[] {
  const auto = options?.autoTatechuyoko !== false;
  const tokens: JapaneseTextToken[] = [];

  const literal = (g: string) => tokens.push({ kind: 'literal', graphemes: [g] });

  // Decode escapes once, keeping the original spelling for opaque failed spans.
  const lines = text.split(/\r\n|[\r\n]/);
  for (const [lineIndex, line] of lines.entries()) {
    if (lineIndex) tokens.push({ kind: 'break' });
    // Unpaired UTF-16 surrogates are standalone cells, even next to combining marks.
    const raw = /[\ud800-\udfff]/u.test(line)
      ? line.split(/([\ud800-\udfff])/u).flatMap((s, i) => (i % 2 ? [s] : [...splitGraphemes(s)]))
      : [...splitGraphemes(line)];
    const chars: string[] = [];
    const syntax: string[] = [];
    const source: number[] = [];
    for (let i = 0; i < raw.length; i++) {
      source.push(i);
      const escaped = raw[i] === '\\' && (reserved.has(raw[i + 1]) || raw[i + 1] === '\\');
      if (escaped) i++;
      chars.push(raw[i]);
      syntax.push(escaped ? '' : raw[i]);
    }
    source.push(raw.length);
    const n = chars.length;
    function fallback(start: number, end: number) {
      for (let j = source[start]; j < source[end]; j++) literal(raw[j]);
    }

    for (let i = 0; i < n;) {
      const g = syntax[i];
      if (g === '{' && syntax[i + 1] === '{') {
        let j = i + 2;
        while (j < n && !(syntax[j] === '}' && syntax[j + 1] === '}')) j++;
        const end = Math.min(n, j + 2);
        if (j < n && j > i + 2 && j <= i + 6 && syntax.slice(i + 2, j).every((c) => /^[A-Za-z0-9!?]$/.test(c))) {
          tokens.push({ kind: 'tatechuyoko', source: 'explicit', graphemes: chars.slice(i + 2, j) });
        } else fallback(i, end);
        i = end;
        continue;
      }
      const pipe = g === '|' || g === '｜';
      if (pipe || ideograph.test(g)) {
        const start = pipe ? i + 1 : i;
        let open = start;
        // A failed pipe lookahead stops before any other possible explicit opener.
        while (open < n && (pipe ? !reserved.has(syntax[open]) : ideograph.test(syntax[open]))) open++;
        if (syntax[open] !== '《') {
          if (pipe) literal(chars[i++]);
          else while (i < open) literal(chars[i++]);
          continue;
        }
        let close = open + 1;
        let valid = true;
        while (close < n && syntax[close] !== '》') {
          if (reserved.has(syntax[close])) valid = false;
          close++;
        }
        const base = chars.slice(start, open);
        const reading = chars.slice(open + 1, close);
        const end = Math.min(n, close + 1);
        if (
          valid &&
          close < n &&
          base.length <= 64 &&
          reading.length <= 128 &&
          !base.every(isWhitespace) &&
          !reading.every(isWhitespace)
        ) {
          tokens.push({ kind: 'ruby', base, reading });
        } else fallback(i, end);
        i = end;
        continue;
      }
      if (auto && digit(g)) {
        let end = i + 1;
        while (end < n && digit(syntax[end])) end++;
        if (end - i !== 2) {
          while (i < end) literal(chars[i++]);
          continue;
        }
      } else if (!(auto && bang(g) && bang(syntax[i + 1]))) {
        literal(chars[i++]);
        continue;
      }
      tokens.push({ kind: 'tatechuyoko', source: 'auto', graphemes: chars.slice(i, i + 2) });
      i += 2;
    }
  }
  return tokens;
}
