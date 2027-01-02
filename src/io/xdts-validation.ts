import { checkBytes, checkDepth, checkDuplicateKeys, checkTree, InputFailure, isRecord } from './xdts-input';

export interface XdtsValidationOptions {
  allowMissingSignature?: boolean;
  outOfRange?: 'warning' | 'error';
}
export interface XdtsDiagnostic { code: string; path: string; message: string }
export interface XdtsValidationResult {
  valid: boolean;
  errors: XdtsDiagnostic[];
  warnings: XdtsDiagnostic[];
  summary: ReturnType<typeof emptySummary>;
}
function emptySummary() {
  return { scene: '', cut: '', name: '', duration: 0, trackCount: 0, exposureCount: 0, maxFrame: null as number | null };
}
type RecordValue = Record<string, unknown>;

function checkCounts(root: RecordValue, flat: boolean) {
  const groups: { tracks: unknown[]; path: string }[] = [];
  if (flat && Array.isArray(root.tracks)) groups.push({ tracks: root.tracks, path: '$.tracks' });
  if (!flat && Array.isArray(root.timeTables)) {
    if (root.timeTables.length > 32) throw new InputFailure('LIMIT_TABLES', '$.timeTables');
    root.timeTables.forEach((table, i) => {
      if (!isRecord(table)) return;
      const path = '$.timeTables[' + i + ']';
      for (const key of ['timeTableHeaders', 'fields']) {
        const rows = table[key];
        if (Array.isArray(rows) && rows.length > 16) throw new InputFailure('LIMIT_FIELDS', path + '.' + key);
      }
      if (Array.isArray(table.fields)) table.fields.forEach((field, j) => {
        if (isRecord(field) && Array.isArray(field.tracks)) groups.push({ tracks: field.tracks, path: path + '.fields[' + j + '].tracks' });
      });
    });
  }
  let tracksTotal = 0;
  let exposures = 0;
  for (const { tracks, path } of groups) {
    tracksTotal += tracks.length;
    if (tracksTotal > 4096) throw new InputFailure('LIMIT_TRACKS', path);
  }
  const key = flat ? 'exposures' : 'frames';
  for (const { tracks, path } of groups) tracks.forEach((track, i) => {
    if (!isRecord(track) || !Array.isArray(track[key])) return;
    exposures += track[key].length;
    if (exposures > 100_000) throw new InputFailure('LIMIT_EXPOSURES', path + '[' + i + '].' + key);
  });
}

const messages: Record<string, string> = {
  INVALID_INPUT: 'XDTS の文字列またはデータを指定してください。',
  INVALID_HEADER: 'シーンとカットを文字列で指定してください。',
  INVALID_DURATION: '長さは 0 以上の整数で指定してください。',
  INVALID_FRAME: 'コマ番号は 0 以上の整数で指定してください。',
  INVALID_TRACK_NO: 'トラック番号は 0 から 4095 の整数で指定してください。',
  DUPLICATE_KEY: '同じオブジェクトに重複したキーがあります。',
  DUPLICATE_FIELD_ID: 'フィールド番号が重複しています。',
  DUPLICATE_TRACK_NO: '同じフィールドに同一番号のトラックがあります。',
  UNSUPPORTED_FIELD_ID: 'セル、台詞、カメラ以外のフィールドです。',
  MISSING_TABLE_NAME: 'シート名がありません。',
  INVALID_SYMBOL_CONTEXT: 'この位置では記号を使用できません。',
  INVALID_VALUE_COUNT: 'フィールドの種類と値の個数が一致しません。',
  INVALID_VALUES: '値は文字列で指定してください。',
  INVALID_SIGNATURE: 'XDTS の識別行が正しくありません。',
  MISSING_SIGNATURE: 'XDTS の識別行がありません。',
  INVALID_JSON: 'JSON の構文を確認してください。',
  INVALID_VERSION: 'バージョンは整数で指定してください。',
  UNSUPPORTED_VERSION: 'バージョン 5 のみ検証できます。',
  MULTIPLE_TABLES: '集計は先頭のシートのみです。',
  MISSING_TRACK_NAMES: 'トラック名の一覧がありません。',
  MISSING_TRACK_NAME: '番号に対応するトラック名がありません。',
  NON_CANONICAL_CELL: '旧形式のセル表記です。',
  FRAME_OUT_OF_RANGE: 'コマ番号がシートの長さを超えています。',
  DUPLICATE_FRAME: 'コマ番号が重複しています。',
  NON_MONOTONIC_FRAME: 'コマ番号が前の行より小さくなっています。',
  LEADING_HOLD: '保持する直前の指示がありません。',
  UNKNOWN_SYMBOL: '未定義の記号です。',
  PARTIAL_VALIDATION: '展開済みの露出情報のみ検証しました。',
  LIMIT_DIAGNOSTICS: '診断が多いため検証を中断しました。',
};
function diagnostic(code: string, path: string): XdtsDiagnostic {
  const message = messages[code] ?? (code.startsWith('LIMIT_') ? '検証できる上限を超えています。'
    : code.startsWith('EMPTY_') || code === 'NO_TRACKS' ? '内容が空です。' : 'この項目の形式または値を確認してください。');
  return { code, path, message };
}

function readOptions(options: XdtsValidationOptions | null | undefined): XdtsValidationOptions {
  if (options == null) return {};
  try {
    const proto = Object.getPrototypeOf(options);
    if (typeof options === 'object' && (proto === null || proto === Object.prototype) && !Array.isArray(options)) {
      const read = (key: string) => {
        const desc = Object.getOwnPropertyDescriptor(options, key);
        if (desc && !('value' in desc)) throw new InputFailure('INVALID_OPTIONS');
        return desc?.value;
      };
      const allowMissingSignature = read('allowMissingSignature');
      const outOfRange = read('outOfRange');
      if ((allowMissingSignature === undefined || typeof allowMissingSignature === 'boolean')
        && (outOfRange === undefined || outOfRange === 'warning' || outOfRange === 'error')) return { allowMissingSignature, outOfRange };
    }
  } catch { /* invalid option object */ }
  throw new InputFailure('INVALID_OPTIONS');
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

const cellSymbols = new Set(['SYMBOL_NULL_CELL', 'SYMBOL_TICK_1', 'SYMBOL_TICK_2']);
const legacyCells = new Set(['', '×', 'x', '-', 'ー', '○', '●']);

export function validateSheet(input: unknown, signature: string, options?: XdtsValidationOptions | null): XdtsValidationResult {
  const errors: XdtsDiagnostic[] = [];
  const warnings: XdtsDiagnostic[] = [];
  const summary = emptySummary();
  let flat = false;
  let strict = false;
  function report(code: string, path: string, warning = false) {
    if (errors.length + warnings.length >= 99) throw new InputFailure('LIMIT_DIAGNOSTICS');
    (warning ? warnings : errors).push(diagnostic(code, path));
  }
  function strings(value: unknown, path: string, code: string) {
    if (!Array.isArray(value)) { report(code, path); return; }
    value.forEach((item, i) => { if (typeof item !== 'string') report(code, path + '[' + i + ']'); });
    return value.length;
  }
  function frames(rows: unknown, path: string, field: number | undefined, duration: number | undefined, count: boolean) {
    if (!Array.isArray(rows)) return report('INVALID_FRAMES', path);
    if (!rows.length) report('EMPTY_TRACK', path, true);
    const seen = new Set<number>();
    let previous = -1;
    let instruction = false;
    function label(value: unknown, at: string, length: number) {
      if (typeof value !== 'string') return report('INVALID_VALUES', at);
      if (field === undefined) return;
      const hold = value === 'SYMBOL_HYPHEN';
      if (hold || cellSymbols.has(value)) {
        if (length !== 1 || (!hold && field !== 0)) return report('INVALID_SYMBOL_CONTEXT', at);
        if (hold && !instruction) return report('LEADING_HOLD', at, true);
      } else if (value.startsWith('SYMBOL_')) return report('UNKNOWN_SYMBOL', at, true);
      else if (field === 0 && legacyCells.has(value)) report('NON_CANONICAL_CELL', at, true);
      instruction = true;
    }
    rows.forEach((row, i) => {
      const p = path + '[' + i + ']';
      if (!isRecord(row)) return report('INVALID_FRAME', p);
      const f = row.frame;
      const at = p + '.frame';
      if (!integer(f)) report('INVALID_FRAME', at);
      else {
        if (f > 999_999) throw new InputFailure('LIMIT_FRAME_INDEX', at);
        if (seen.has(f)) report('DUPLICATE_FRAME', at);
        else if (f < previous) report('NON_MONOTONIC_FRAME', at);
        seen.add(f);
        previous = f;
        if (duration !== undefined && f >= duration) report('FRAME_OUT_OF_RANGE', at, !strict);
        if (count) {
          summary.exposureCount++;
          summary.maxFrame = Math.max(summary.maxFrame ?? 0, f);
        }
      }
      if (flat) return label(row.label, p + '.label', 1);
      if (!Array.isArray(row.data)) return report('INVALID_DATA', p + '.data');
      if (!row.data.length) report('EMPTY_DATA', p + '.data', true);
      row.data.forEach((item, j) => {
        const d = p + '.data[' + j + ']';
        if (!isRecord(item)) return report('INVALID_DATA', d);
        if (item.id !== 0) report('INVALID_DATA_ID', d + '.id');
        const values = item.values;
        if (!Array.isArray(values)) report('INVALID_VALUES', d + '.values');
        else {
          if (!values.length) report('EMPTY_VALUES', d + '.values', true);
          if (field !== undefined && values.length > (field === 3 ? 2 : 1)) report('INVALID_VALUE_COUNT', d + '.values');
          values.forEach((value, k) => label(value, d + '.values[' + k + ']', values.length));
        }
        if (item.options !== undefined) strings(item.options, d + '.options', 'INVALID_EXTENSION');
      });
    });
  }

  function table(value: unknown, path: string, count: boolean) {
    if (!isRecord(value)) return report('INVALID_TIMETABLE', path);
    if (!flat && value.name === undefined) report('MISSING_TABLE_NAME', path + '.name', true);
    else if (typeof value.name !== 'string') report('INVALID_TIMETABLE', path + '.name');
    else if (count) summary.name = value.name;
    const duration = integer(value.duration) ? value.duration : undefined;
    if (duration === undefined) report('INVALID_DURATION', path + '.duration');
    else {
      if (duration > 1_000_000) throw new InputFailure('LIMIT_DURATION', path + '.duration');
      if (!duration) report('EMPTY_DURATION', path + '.duration', true);
      if (count) summary.duration = duration;
    }

    const names = new Map<number, number | undefined>();
    const headers = path + '.timeTableHeaders';
    const fields = path + '.fields';
    const seen = new Set<number>();
    function fieldId(id: unknown, p: string, header: boolean) {
      if (!integer(id) || !Number.isSafeInteger(id)) {
        report(header ? 'INVALID_TABLE_HEADERS' : 'INVALID_FIELD_ID', p);
        return;
      }
      if (seen.has(id)) report('DUPLICATE_FIELD_ID', p);
      seen.add(id);
      if (id === 0 || id === 3 || id === 5) return id;
      report('UNSUPPORTED_FIELD_ID', p);
    }
    let total = 0;
    function tracks(list: unknown, p: string, field?: number) {
      if (!Array.isArray(list)) return report('INVALID_TRACKS', p);
      total += list.length;
      const numbers = new Set<number>();
      const length = field === undefined ? undefined : names.get(field);
      if (!flat && list.length && field !== undefined && !names.has(field)) {
        report('MISSING_TRACK_NAMES', headers, true);
        names.set(field, undefined);
      }
      list.forEach((track, i) => {
        const t = p + '[' + i + ']';
        if (!isRecord(track)) return report('INVALID_TRACK', t);
        const n = track.trackNo;
        const valid = integer(n) && n <= 4095;
        if (!valid) report('INVALID_TRACK_NO', t + '.trackNo');
        else {
          if (numbers.has(n)) report('DUPLICATE_TRACK_NO', t + '.trackNo');
          numbers.add(n);
          if (typeof length === 'number' && n >= length) report('MISSING_TRACK_NAME', t + '.trackNo', true);
          if (count) summary.trackCount++;
        }
        const key = flat ? 'exposures' : 'frames';
        frames(track[key], t + '.' + key, field, duration, count && valid);
      });
    }
    if (flat) tracks(value.tracks, '$.tracks', 0);
    else {
      if (Array.isArray(value.timeTableHeaders)) value.timeTableHeaders.forEach((entry, i) => {
        const h = headers + '[' + i + ']';
        if (!isRecord(entry)) return report('INVALID_TABLE_HEADERS', h);
        const id = fieldId(entry.fieldId, h + '.fieldId', true);
        const length = strings(entry.names, h + '.names', 'INVALID_TABLE_HEADERS');
        if (id !== undefined) names.set(id, length);
      });
      else if (value.timeTableHeaders !== undefined) report('INVALID_TABLE_HEADERS', headers);
      seen.clear();
      if (Array.isArray(value.fields)) value.fields.forEach((entry, i) => {
        const p = fields + '[' + i + ']';
        if (!isRecord(entry)) return report('INVALID_FIELD', p);
        tracks(entry.tracks, p + '.tracks', fieldId(entry.fieldId, p + '.fieldId', false));
      });
      else if (value.fields !== undefined) report('INVALID_FIELDS', fields);
    }
    if (!total) report('NO_TRACKS', flat ? '$.tracks' : fields, true);
  }

  function validate() {
    if (typeof input !== 'string' && (!input || typeof input !== 'object')) throw new InputFailure('INVALID_INPUT');
    const opts = readOptions(options);
    strict = opts.outOfRange === 'error';
    let root: unknown = input;
    if (typeof input === 'string') {
      checkBytes(input);
      let body = input.replace(/^\uFEFF/, '');
      const crlf = signature.replace('\n', '\r\n');
      if (body.startsWith(signature)) body = body.slice(signature.length);
      else if (body.startsWith(crlf)) body = body.slice(crlf.length);
      else if (/^[ \t\r\n]*[\[{]/.test(body)) report('MISSING_SIGNATURE', '$', opts.allowMissingSignature);
      else if (/[^ \t\r\n]/.test(body)) throw new InputFailure('INVALID_SIGNATURE');
      checkDepth(body);
      try { root = JSON.parse(body); }
      catch { return report('INVALID_JSON', '$'); }
      checkDuplicateKeys(body);
    }
    flat = checkTree(root, typeof input === 'string');
    if (!isRecord(root)) return report('INVALID_ROOT', '$');
    checkCounts(root, flat);
    if (flat) report('PARTIAL_VALIDATION', '$', true);
    else {
      if (!Number.isSafeInteger(root.version)) report('INVALID_VERSION', '$.version');
      else if (root.version !== 5) report('UNSUPPORTED_VERSION', '$.version');
      if (root.subversion !== undefined && typeof root.subversion !== 'string') report('INVALID_EXTENSION', '$.subversion');
    }
    const header = flat ? root : root.header;
    if (isRecord(header)) {
      for (const key of ['scene', 'cut'] as const) {
        if (typeof header[key] === 'string') summary[key] = header[key];
        else if (flat || header[key] !== undefined) report('INVALID_HEADER', (flat ? '$.' : '$.header.') + key);
      }
    } else if (header !== undefined) report('INVALID_HEADER', '$.header');
    if (flat) return table(root, '$', true);
    if (!Array.isArray(root.timeTables) || !root.timeTables.length) return report('INVALID_TIMETABLE', '$.timeTables');
    if (root.timeTables.length > 1) report('MULTIPLE_TABLES', '$.timeTables', true);
    root.timeTables.forEach((item, i) => table(item, '$.timeTables[' + i + ']', i === 0));
  }

  try { validate(); }
  catch (error) {
    const { code, path } = error instanceof InputFailure ? error : new InputFailure('UNSAFE_OBJECT');
    if (code !== 'LIMIT_DIAGNOSTICS') errors.length = warnings.length = 0;
    errors.push(diagnostic(code, path));
    return { valid: false, errors, warnings, summary: emptySummary() };
  }
  return { valid: !errors.length, errors, warnings, summary };
}
