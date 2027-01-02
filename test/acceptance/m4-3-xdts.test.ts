// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { TimelineV3 } from '../../src/domain/anim/cel-bank';
import * as xdts from '../../src/io/xdts';

interface Diagnostic { code: string; path: string; message: string }
interface Summary {
  scene: string;
  cut: string;
  name: string;
  duration: number;
  trackCount: number;
  exposureCount: number;
  maxFrame: number | null;
}

type Validate = (input: unknown, options?: unknown) => {
  valid: boolean;
  errors: Diagnostic[];
  warnings: Diagnostic[];
  summary: Summary;
};

type Result = ReturnType<Validate>;

function validator(): Validate {
  const api: { validateXdts?: Validate } = xdts as typeof xdts & { validateXdts?: Validate };
  const validate = api.validateXdts;
  if (typeof validate !== 'function') throw new Error('Missing export validateXdts in src/io/xdts.ts');
  return validate;
}

const header = 'exchangeDigitalTimeSheet Save Data\n';
const limitBytes = 4_194_304;
const T = '$.timeTables[0]';
const C = `${T}.fields[0]`;
const K = `${C}.tracks[0]`;
const blank: Summary = { scene: '', cut: '', name: '', duration: 0, trackCount: 0, exposureCount: 0, maxFrame: null };
const summary: Summary = { scene: '01', cut: '02', name: '主表', duration: 4, trackCount: 1, exposureCount: 2, maxFrame: 2 };
const row = (index: number) => `${K}.frames[${index}]`;

const F = (frame: number, ...values: string[]) => ({ frame, data: [{ id: 0, values }] });
function fixture() {
  const track = { trackNo: 0, frames: [F(0, '1'), F(2, '2a')] };
  const field = { fieldId: 0, tracks: [track] };
  const names = { fieldId: 0, names: ['A'] };
  const table = { name: '主表', duration: 4, timeTableHeaders: [names], fields: [field] };
  return { track, field, names, table, B: { version: 5, header: { scene: '01', cut: '02' }, timeTables: [table] } };
}

const wire = (obj: unknown) => header + JSON.stringify(obj);
const diag = (code: string, path = '$') => ({ code, path });
const locations = (diagnostics: Diagnostic[]) => diagnostics.map(({ code, path }) => ({ code, path }));

function exact(result: Result, errors: ReturnType<typeof diag>[], warnings: ReturnType<typeof diag>[] = []) {
  expect(locations(result.errors)).toEqual(errors);
  expect(locations(result.warnings)).toEqual(warnings);
  expect(result.valid).toBe(errors.length === 0);
  for (const { path, message } of [...result.errors, ...result.warnings]) {
    expect(message.trim().length).toBeGreaterThan(0);
    expect(path.length).toBeLessThanOrEqual(512);
  }
}

function includes(result: Result, kind: 'errors' | 'warnings', code: string, path: string) {
  expect(locations(result[kind])).toContainEqual(diag(code, path));
  expect(result.valid).toBe(result.errors.length === 0);
  expect(result[kind].find(item => item.code === code && item.path === path)?.message.trim()).toBeTruthy();
  for (const item of [...result.errors, ...result.warnings]) expect(item.path.length).toBeLessThanOrEqual(512);
}

function defense(result: Result, code: string, path = '$') {
  exact(result, [diag(code, path)]);
  expect(result.summary).toEqual(blank);
}

it('M43-09 validates the exact v5 envelope with BOM CRLF and headerless policy', () => {
  const validate = validator();
  const { B } = fixture();
  expect(xdts.XDTS_HEADER).toBe(header);
  for (const input of [
    wire(B), '\uFEFF' + (header + JSON.stringify(B, null, 2)).replaceAll('\n', '\r\n'),
    B, '\uFEFF' + wire(B), header + ' \t\r\n' + JSON.stringify(B) + '\r\n',
  ]) {
    const result = validate(input);
    exact(result, []);
    expect(result.summary).toEqual(summary);
  }
  exact(validate(wire(B), null), []);
  exact(validate(wire(B), { unused: true, allowMissingSignature: undefined, outOfRange: undefined }), []);
  for (const options of [5, [], () => {}, 'warning', { outOfRange: true }, { allowMissingSignature: 'true' }]) {
    defense(validate(wire(B), options), 'INVALID_OPTIONS');
  }
  for (const input of [undefined, null, 1, false, 5n, Symbol('input')]) defense(validate(input), 'INVALID_INPUT');

  const body = JSON.stringify(B);
  const missing = validate(' \t\r\n' + body);
  exact(missing, [diag('MISSING_SIGNATURE')]);
  expect(missing.summary).toEqual(summary);
  exact(validate(body, { allowMissingSignature: true }), [], [diag('MISSING_SIGNATURE')]);
  includes(validate('{"version":"5","timeTables":[]}', { allowMissingSignature: true }), 'errors', 'INVALID_VERSION', '$.version');
  for (const input of [
    'A Different Header\n' + body, header.trimEnd() + ' suffix\n' + body, header.trimEnd(),
    header.trimEnd() + body, '\uFEFF\uFEFF' + wire(B), '\u00A0' + body,
  ]) defense(validate(input), 'INVALID_SIGNATURE');
  for (const input of [header, header + '{]', ' \r\n\t']) {
    const result = validate(input);
    exact(result, [diag('INVALID_JSON')]);
    expect(result.summary).toEqual(blank);
  }
  for (const input of [header + '[]', []]) exact(validate(input), [diag('INVALID_ROOT')]);

  const { version, header: metadata, ...rest } = B;
  for (const input of [rest, ...['5', 5.5].map(value => ({ ...B, version: value }))]) {
    includes(validate(wire(input)), 'errors', 'INVALID_VERSION', '$.version');
  }
  includes(validate(wire({ ...B, version: 10 })), 'errors', 'UNSUPPORTED_VERSION', '$.version');
  const noMetadata = validate(wire({ ...rest, version }));
  exact(noMetadata, []);
  expect(noMetadata.summary).toEqual({ ...summary, scene: '', cut: '' });
  includes(validate(wire({ ...B, header: { ...metadata, cut: 1 } })), 'errors', 'INVALID_HEADER', '$.header.cut');
});

it('M43-10 validates every timetable field and track identity at its own scope', () => {
  const validate = validator();
  const { B, table } = fixture();
  table.fields.push(
    { fieldId: 3, tracks: [{ trackNo: 0, frames: [F(1, '話者', '本文')] }] },
    { fieldId: 5, tracks: [{ trackNo: 0, frames: [F(3, 'PAN')] }] },
  );
  table.timeTableHeaders.push({ fieldId: 3, names: ['S0'] }, { fieldId: 5, names: ['Cam'] });
  const valid = validate(wire(B));
  exact(valid, []);
  expect(valid.summary).toEqual({ ...summary, trackCount: 3, exposureCount: 4, maxFrame: 3 });

  const cases: [string, string, (f: ReturnType<typeof fixture>) => void][] = [
    ['DUPLICATE_FIELD_ID', `${T}.fields[1].fieldId`, ({ table, field }) => { table.fields.push(structuredClone(field)); }],
    ['DUPLICATE_TRACK_NO', `${C}.tracks[1].trackNo`, ({ field, track }) => { field.tracks.push(structuredClone(track)); }],
    ['UNSUPPORTED_FIELD_ID', `${C}.fieldId`, ({ field }) => { field.fieldId = 8; }],
    ['INVALID_FIELD_ID', `${C}.fieldId`, ({ field }) => { Reflect.deleteProperty(field, 'fieldId'); }],
    ['INVALID_TRACK_NO', `${K}.trackNo`, ({ track }) => { track.trackNo = -1; }],
    ['INVALID_TRACK_NO', `${K}.trackNo`, ({ track }) => { Object.assign(track, { trackNo: '0' }); }],
    ['INVALID_FIELDS', `${T}.fields`, ({ table }) => { Object.assign(table, { fields: {} }); }],
    ['INVALID_TRACKS', `${C}.tracks`, ({ field }) => { Object.assign(field, { tracks: null }); }],
    ['INVALID_TRACK', K, ({ field }) => { Object.assign(field, { tracks: [null] }); }],
    ['INVALID_FIELD', C, ({ table }) => { Object.assign(table, { fields: [null] }); }],
    ['INVALID_TIMETABLE', '$.timeTables', ({ B }) => { B.timeTables = []; }],
    ['INVALID_TIMETABLE', T, ({ B }) => { Object.assign(B, { timeTables: [null] }); }],
    ['DUPLICATE_FIELD_ID', `${T}.timeTableHeaders[1].fieldId`, ({ table, names }) => { table.timeTableHeaders.push({ ...names }); }],
    ['INVALID_TABLE_HEADERS', `${T}.timeTableHeaders`, ({ table }) => { Object.assign(table, { timeTableHeaders: {} }); }],
  ];
  for (const [code, path, change] of cases) {
    const f = fixture();
    change(f);
    includes(validate(wire(f.B)), 'errors', code, path);
  }

  const unnamed = fixture();
  unnamed.names.names = [];
  includes(validate(wire(unnamed.B)), 'warnings', 'MISSING_TRACK_NAME', `${K}.trackNo`);
  Reflect.deleteProperty(unnamed.table, 'timeTableHeaders');
  includes(validate(wire(unnamed.B)), 'warnings', 'MISSING_TRACK_NAMES', `${T}.timeTableHeaders`);
  const sparse = fixture();
  sparse.track.trackNo = 2;
  sparse.names.names = ['', '', ''];
  exact(validate(sparse.B), []);
  sparse.field.tracks = [];
  includes(validate(sparse.B), 'warnings', 'NO_TRACKS', `${T}.fields`);
  Reflect.deleteProperty(sparse.table, 'name');
  includes(validate(sparse.B), 'warnings', 'MISSING_TABLE_NAME', `${T}.name`);

  const multiple = fixture();
  multiple.B.timeTables.push({ ...fixture().table, duration: -1, fields: [] });
  const result = validate(wire(multiple.B));
  includes(result, 'warnings', 'MULTIPLE_TABLES', '$.timeTables');
  includes(result, 'errors', 'INVALID_DURATION', '$.timeTables[1].duration');
  expect(result.summary).toEqual(summary);
});

it('M43-11 reports duplicate descending and out-of-duration frames without repair', () => {
  const validate = validator();
  const { B, table, track } = fixture();
  track.frames = [F(0, '1'), F(3, '2'), F(1, '3'), F(3, '4'), F(4, 'SYMBOL_NULL_CELL')];
  const original = structuredClone(B);
  const result = validate(B);
  includes(result, 'errors', 'NON_MONOTONIC_FRAME', row(2) + '.frame');
  includes(result, 'errors', 'DUPLICATE_FRAME', row(3) + '.frame');
  includes(result, 'warnings', 'FRAME_OUT_OF_RANGE', row(4) + '.frame');
  expect(result.summary).toEqual({ ...summary, exposureCount: 5, maxFrame: 4 });
  expect(B).toEqual(original);
  const strict = validate(wire(B), { outOfRange: 'error' });
  includes(strict, 'errors', 'FRAME_OUT_OF_RANGE', row(4) + '.frame');
  expect(locations(strict.warnings)).not.toContainEqual(diag('FRAME_OUT_OF_RANGE', row(4) + '.frame'));

  track.frames = [F(0, '1'), F(4, 'SYMBOL_NULL_CELL')];
  exact(validate(wire(B)), [], [diag('FRAME_OUT_OF_RANGE', row(1) + '.frame')]);
  exact(validate(wire(B), { outOfRange: 'error' }), [diag('FRAME_OUT_OF_RANGE', row(1) + '.frame')]);

  for (const frame of [-1, 1.5, '0', NaN, Infinity]) {
    track.frames = [F(0, '1')];
    Object.assign(track.frames[0], { frame });
    const bad = validate(B);
    includes(bad, 'errors', 'INVALID_FRAME', row(0) + '.frame');
    expect(bad.summary).toMatchObject({ exposureCount: 0, maxFrame: null });
    expect(bad.errors.filter(item => item.path === row(0) + '.frame')).toHaveLength(1);
    expect(bad.warnings.filter(item => item.path === row(0) + '.frame')).toHaveLength(0);
  }
  table.duration = 0;
  track.frames = [F(0, '1')];
  const empty = validate(wire(B));
  includes(empty, 'warnings', 'EMPTY_DURATION', T + '.duration');
  includes(empty, 'warnings', 'FRAME_OUT_OF_RANGE', row(0) + '.frame');
  table.duration = -1;
  expect(locations(validate(B).warnings)).not.toContainEqual(diag('FRAME_OUT_OF_RANGE', row(0) + '.frame'));

  table.duration = 4;
  track.frames = [F(3, 'a'), F(1, 'b'), F(2, 'c'), F(1, 'd')];
  expect(locations(validate(B).errors)).toEqual([
    diag('NON_MONOTONIC_FRAME', row(1) + '.frame'), diag('DUPLICATE_FRAME', row(3) + '.frame'),
  ]);
});

it('M43-12 preserves sparse blanks holds and marks while reporting partial input', () => {
  const validate = validator();
  const { B, table, field, track, names } = fixture();
  const labels = ['SYMBOL_HYPHEN', 'A1', 'SYMBOL_TICK_1', 'SYMBOL_TICK_2', 'SYMBOL_NULL_CELL',
    '', '×', 'x', '-', '○', 'SYMBOL_VENDOR'];
  table.duration = 11;
  track.frames = labels.map((label, frame) => F(frame, label));
  field.tracks.push({ trackNo: 1, frames: [] });
  names.names.push('B');
  const raw = wire(B);
  const result = validate(raw);
  expect(result.errors).toEqual([]);
  const valuePath = (frame: number) => row(frame) + '.data[0].values[0]';
  includes(result, 'warnings', 'LEADING_HOLD', valuePath(0));
  for (let frame = 5; frame <= 9; frame++) includes(result, 'warnings', 'NON_CANONICAL_CELL', valuePath(frame));
  includes(result, 'warnings', 'UNKNOWN_SYMBOL', valuePath(10));
  includes(result, 'warnings', 'EMPTY_TRACK', C + '.tracks[1].frames');
  expect(result.summary).toEqual({ ...summary, duration: 11, trackCount: 2, exposureCount: 11, maxFrame: 10 });
  const parsed = xdts.parseXdts(raw);
  expect(parsed.tracks[0].exposures.map(exposure => exposure.label)).toEqual(labels);
  expect(parsed.tracks[1].exposures).toEqual([]);
  const flat = validate(parsed);
  includes(flat, 'warnings', 'PARTIAL_VALIDATION', '$');
  expect(flat.summary).toEqual(result.summary);

  const tests: [number, unknown, 'errors' | 'warnings', string, string][] = [
    [3, F(0, 'SYMBOL_NULL_CELL'), 'errors', 'INVALID_SYMBOL_CONTEXT', row(0) + '.data[0].values[0]'],
    [0, F(2, '1', '2'), 'errors', 'INVALID_VALUE_COUNT', row(0) + '.data[0].values'],
    [5, F(1, 'PAN', 'ZOOM'), 'errors', 'INVALID_VALUE_COUNT', row(0) + '.data[0].values'],
    [3, F(1, 'PAN', 'SYMBOL_HYPHEN'), 'errors', 'INVALID_SYMBOL_CONTEXT', row(0) + '.data[0].values[1]'],
    [0, { frame: 0, data: [{ id: 0, values: ['1'] }, { id: 0, values: [2] }] },
      'errors', 'INVALID_VALUES', row(0) + '.data[1].values[0]'],
    [0, { frame: 0, data: [{ id: 1, values: ['1'] }] }, 'errors', 'INVALID_DATA_ID', row(0) + '.data[0].id'],
    [0, { frame: 0, data: [] }, 'warnings', 'EMPTY_DATA', row(0) + '.data'],
    [0, F(0), 'warnings', 'EMPTY_VALUES', row(0) + '.data[0].values'],
    [0, { frame: 0, data: null }, 'errors', 'INVALID_DATA', row(0) + '.data'],
  ];
  for (const [id, frame, kind, code, path] of tests) {
    const f = fixture();
    f.field.fieldId = f.names.fieldId = id;
    Object.assign(f.track, { frames: [frame] });
    includes(validate(wire(f.B)), kind, code, path);
  }

  const extended = fixture();
  Object.assign(extended.B, { subversion: 'vendor' });
  Object.assign(extended.track.frames[0].data[0], { options: ['x', '日本語'] });
  exact(validate(wire(extended.B)), []);
  Object.assign(extended.B, { subversion: 2 });
  Object.assign(extended.track.frames[0].data[0], { options: null });
  includes(validate(wire(extended.B)), 'errors', 'INVALID_EXTENSION', '$.subversion');
  const flatBad = { ...parsed, tracks: [{ trackNo: 0, exposures: [{ frame: 0, label: 1 }] }] };
  includes(validate(flatBad), 'errors', 'INVALID_VALUES', '$.tracks[0].exposures[0].label');
});

it('M43-13 bounds raw input nesting duration and exposure work before allocation', () => {
  const validate = validator();
  function withoutParsing(raw: string, code: string) {
    const spy = vi.spyOn(JSON, 'parse');
    let result: Result;
    let calls: number;
    try {
      result = validate(raw);
      calls = spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(0);
    defense(result, code);
  }

  for (const [name, bom] of [['ASCII', ''], ['表', ''], ['表', '\uFEFF'], ['\uD800', '\uFEFF']]) {
    const { B, table } = fixture();
    table.name = name;
    const base = name === '\uD800' ? (bom + wire(B)).replace('\\ud800', name) : bom + wire(B);
    const padded = base + ' '.repeat(limitBytes - Buffer.byteLength(base));
    expect(Buffer.byteLength(padded)).toBe(limitBytes);
    exact(validate(padded), []);
    withoutParsing(padded + ' ', 'LIMIT_BYTES');
  }
  const nested = (count: number) => {
    let extra: unknown = '[[[ { "quoted" } ' + '\\' + ' ]]';
    for (let i = 0; i < count; i++) extra = [extra];
    return { ...fixture().B, extra };
  };
  exact(validate(wire(nested(31))), []);
  withoutParsing(wire(nested(32)), 'LIMIT_DEPTH');
  withoutParsing(JSON.stringify(nested(32)), 'LIMIT_DEPTH');
  withoutParsing(wire(nested(32)).slice(0, -1), 'LIMIT_DEPTH');
  withoutParsing('!'.repeat(limitBytes + 1), 'LIMIT_BYTES');
  defense(validate('Wrong\n' + JSON.stringify(nested(32))), 'INVALID_SIGNATURE');

  const { B, table, track } = fixture();
  table.duration = 1_000_000;
  track.frames = [F(999_999, 'sparse')];
  const atLimit = validate(wire(B));
  exact(atLimit, []);
  expect(atLimit.summary).toEqual({ ...summary, duration: 1_000_000, exposureCount: 1, maxFrame: 999_999 });
  for (const over of [1_000_001, Number.MAX_SAFE_INTEGER + 1]) {
    table.duration = over;
    defense(validate(wire(B)), 'LIMIT_DURATION', T + '.duration');
  }
  table.duration = 1_000_000.5;
  includes(validate(wire(B)), 'errors', 'INVALID_DURATION', T + '.duration');
  includes(validate(wire(B).replace('1000000.5', '1e400')), 'errors', 'INVALID_DURATION', T + '.duration');
  table.duration = 1_000_000;
  for (const over of [1_000_000, Number.MAX_SAFE_INTEGER + 1]) {
    track.frames = [F(over, 'sparse')];
    defense(validate(wire(B), { outOfRange: 'warning' }), 'LIMIT_FRAME_INDEX', row(0) + '.frame');
  }

  const base = fixture();
  defense(validate({ ...base.B, timeTables: Array(33).fill(base.table) }), 'LIMIT_TABLES', '$.timeTables');
  defense(validate({ ...base.B, timeTables: [{ ...base.table, fields: Array(17).fill(base.field) }] }), 'LIMIT_FIELDS', T + '.fields');
  defense(validate({ ...base.B, timeTables: [{ ...base.table, timeTableHeaders: Array(17).fill(base.names) }] }),
    'LIMIT_FIELDS', T + '.timeTableHeaders');
  const tableWithTracks = (count: number) => ({
    ...base.table,
    fields: [{ fieldId: 0, tracks: Array.from({ length: count }, (_, trackNo) => ({ trackNo, frames: [] })) }],
  });
  const secondTrackArray = '$.timeTables[1].fields[0].tracks';
  defense(validate({ ...base.B, timeTables: [tableWithTracks(2048), tableWithTracks(2049)] }), 'LIMIT_TRACKS', secondTrackArray);
  const exposureTable = { ...base.table, fields: [{ fieldId: 0, tracks: [
    { trackNo: 0, frames: Array(50_000).fill(F(0, '1')) },
    { trackNo: 1, frames: Array(50_001).fill(F(0, '1')) },
  ] }] };
  defense(validate({ ...base.B, timeTables: [exposureTable] }), 'LIMIT_EXPOSURES', C + '.tracks[1].frames');

  defense(validate({ ...base.B, extra: Array(100_001).fill(null) }), 'LIMIT_ARRAY', '$.extra');
  const distinctive = 'must-not-appear-in-the-diagnostic';
  const oversize = distinctive.repeat(4097).slice(0, 4097);
  const string = validate({ ...base.B, extra: oversize });
  defense(string, 'LIMIT_STRING', '$.extra');
  expect(string.errors[0].message).not.toContain(distinctive);
  const longKey = validate({ ...base.B, extra: { [oversize]: 0 } });
  defense(longKey, 'LIMIT_STRING', '$.extra');
  expect(longKey.errors[0].path).not.toContain(distinctive);

  const leaf = Array(100_000).fill(null);
  const nodes = validate({ ...base.B, extra: Array(11).fill(leaf) });
  exact(nodes, [diag('LIMIT_NODES', nodes.errors[0]?.path)]);
  expect(nodes.errors[0].path).toMatch(/^\$(?:\["extra"\]|\.extra)\[9\]\[\d+\]$/);
  expect(nodes.summary).toEqual(blank);

  for (const errorCount of [0, 60]) {
    base.track.frames = Array.from({ length: 100 }, (_, i) => F(i < errorCount ? -i - 1 : i + 4, '1'));
    const cap = validate(base.B);
    const indices = Array.from({ length: 99 }, (_, i) => i);
    exact(cap,
      [...indices.slice(0, errorCount).map(i => diag('INVALID_FRAME', row(i) + '.frame')), diag('LIMIT_DIAGNOSTICS')],
      indices.slice(errorCount).map(i => diag('FRAME_OUT_OF_RANGE', row(i) + '.frame')),
    );
    expect(cap.errors).toHaveLength(errorCount + 1);
    expect(cap.summary).toEqual(blank);
  }
}, 15_000);

it('M43-14 rejects cyclic unsafe and prototype-polluting object input without invoking getters', () => {
  const validate = validator();
  const { B } = fixture();
  const xp = '$.extra';
  const withExtra = (extra: unknown) => ({ ...B, extra });
  const cyclic = withExtra(null);
  Object.assign(cyclic, { extra: cyclic });
  defense(validate(cyclic), 'CYCLIC_INPUT', xp);
  const getter = vi.fn(() => { throw new Error('getter ran'); });
  const accessor = Object.defineProperty({ ...B }, 'extra', { enumerable: true, get: getter });
  defense(validate(accessor), 'UNSAFE_OBJECT', xp);
  expect(getter).not.toHaveBeenCalled();

  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const throwing = new Proxy({}, { ownKeys() { throw new Error('input trap'); } });
  const arrayProperty = Object.assign([0], { foo: 1 });
  const hidden = Object.defineProperty({}, 'hidden', { value: 1 });
  for (const [extra, path] of [
    [Array(1), xp + '[0]'], [new Date(0), xp], [Object.create({ inherited: 1 }), xp],
    [revoked.proxy, xp], [throwing, xp], [new Uint8Array(1), xp], [new Number(1), xp],
    [() => {}, xp], [NaN, xp], [Infinity, xp], [1n, xp], [Symbol('extra'), xp],
    [{ a: undefined }, xp + '["a"]'], [hidden, xp + '["hidden"]'], [arrayProperty, xp + '["foo"]'],
  ] as const) {
    const result = validate(withExtra(extra));
    exact(result, [diag('UNSAFE_OBJECT', result.errors[0]?.path)]);
    expect([xp, path]).toContain(result.errors[0].path);
    expect(result.summary).toEqual(blank);
  }
  const symbol = Symbol('hidden');
  defense(validate(withExtra({ [symbol]: 1 })), 'UNSAFE_OBJECT', xp);
  // Reflect.ownKeys visits string keys before symbols, even when inserted later.
  defense(validate(withExtra({ [symbol]: 1, ['__proto__']: 2 })), 'FORBIDDEN_KEY', xp + '["__proto__"]');
  for (const key of ['__proto__', 'prototype', 'constructor']) {
    const child = Object.freeze({ [key]: { polluted: true } });
    defense(validate(withExtra(child)), 'FORBIDDEN_KEY', xp + `["${key}"]`);
    expect(Object.getPrototypeOf(child)).toBe(Object.prototype);
    expect(Reflect.ownKeys(child)).toEqual([key]);
  }
  const forbiddenGetter = Object.defineProperty({}, '__proto__', { get: getter });
  defense(validate(withExtra(forbiddenGetter)), 'FORBIDDEN_KEY', xp + '["__proto__"]');
  expect(getter).not.toHaveBeenCalled();
  defense(validate(wire(withExtra({ ['__proto__']: true })).replace('__proto__', '\\u005f_proto__')),
    'FORBIDDEN_KEY', xp + '["__proto__"]');

  const shared = Object.freeze({ value: 2 });
  exact(validate(withExtra(Object.freeze([shared, shared]))), []);
  exact(validate(Object.assign(Object.create(null), B)), []);
  defense(validate(header + JSON.stringify(withExtra(null)).replace('"extra":null', '"extra":1e400')), 'UNSAFE_OBJECT', xp);
  expect(Object.prototype).not.toHaveProperty('polluted');

  const raw = wire(B);
  defense(validate(raw.replace('"version":5', '"version":5,"version":5')), 'DUPLICATE_KEY');
  const duplicatedCut = raw.replace('"cut":"02"', '"cut":"first","cut":"02"');
  const parsing = vi.spyOn(JSON, 'parse');
  let duplicateResult: Result;
  let parseCalls: number;
  try {
    duplicateResult = validate(duplicatedCut);
    parseCalls = parsing.mock.calls.filter(([input]) => input === duplicatedCut.slice(header.length)).length;
  } finally {
    parsing.mockRestore();
  }
  expect(parseCalls).toBe(1);
  defense(duplicateResult, 'DUPLICATE_KEY', '$.header');
  expect(xdts.parseXdts(duplicatedCut).cut).toBe('02');
  defense(validate(raw.replace('"version":5', '"a":1,"\\u0061":2,"version":5')), 'DUPLICATE_KEY');
  exact(validate(duplicatedCut.slice(0, -1)), [diag('INVALID_JSON')]);
  defense(validate(raw.replace('"version":5', '"version":5,"version":5').slice(header.length)),
    'DUPLICATE_KEY');

  const unsafeKey = 'a\u0000\u001f\u007f\u0085\u2028\u2029\u200e\u200f\u202e\u2066\u2069\ud800b';
  const escaped = validate(withExtra({ [unsafeKey]: undefined }));
  expect(escaped.errors[0].code).toBe('UNSAFE_OBJECT');
  expect(escaped.errors[0].path).toContain(xp);
  for (const char of unsafeKey.slice(1, -1)) {
    expect(escaped.errors[0].path).not.toContain(char);
    expect(escaped.errors[0].path.toLowerCase()).toContain('\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  }
  expect(escaped.errors[0].message).not.toContain(unsafeKey);
  let deep: unknown = undefined;
  const longSegment = 'a'.repeat(64) + 'private-suffix';
  for (let i = 0; i < 12; i++) deep = { [longSegment]: deep };
  const truncated = validate(withExtra(deep));
  expect(truncated.errors[0].path.length).toBeLessThanOrEqual(512);
  expect(truncated.errors[0].path.endsWith('…')).toBe(true);
  expect(truncated.errors[0].path).not.toContain('private-suffix');
});

it('M43-15 round-trips v5 metadata sparse exposures track names and legacy CSV', () => {
  const validate = validator();
  const timeline: TimelineV3 = { version: 3, rate: { num: 24000, den: 1001 }, totalFrames: 5, tracks: [
    { id: 'a', name: '主人公', exposures: new Map([[4, null], [0, '1'], [2, '2a']]) },
    { id: 'b', name: '背景, "夜"', exposures: new Map([[1, '日本語']]) },
  ] };
  const insertionOrder = timeline.tracks.map(track => [...track.exposures]);
  const metadata = { scene: '01', cut: '02', name: '主表' };
  const raw = xdts.exportXdts(timeline, metadata);
  expect(raw.startsWith(header)).toBe(true);
  const payload = JSON.parse(raw.slice(header.length)) as ReturnType<typeof fixture>['B'];
  expect(payload.version).toBe(5);
  expect(payload.header).toEqual({ scene: '01', cut: '02' });
  expect(payload.timeTables).toHaveLength(1);
  const [table] = payload.timeTables;
  expect(table).toMatchObject({ name: '主表', duration: 5, timeTableHeaders: [{ fieldId: 0, names: ['主人公', '背景, "夜"'] }] });
  expect(table.fields).toHaveLength(1);
  const [field] = table.fields;
  expect(field.fieldId).toBe(0);
  expect(field.tracks.map(track => track.trackNo)).toEqual([0, 1]);
  expect(field.tracks.map(track => track.frames.map(row => [row.frame, row.data[0].values[0]])))
    .toEqual([[[0, '1'], [2, '2a'], [4, '']], [[1, '日本語']]]);

  const result = validate(raw);
  exact(result, [], [diag('NON_CANONICAL_CELL', row(2) + '.data[0].values[0]')]);
  expect(result.summary).toEqual({ ...metadata, duration: 5, trackCount: 2, exposureCount: 4, maxFrame: 4 });
  expect(xdts.parseXdts(raw)).toEqual({ ...metadata, duration: 5, tracks: [
    { trackNo: 0, exposures: [{ frame: 0, label: '1' }, { frame: 2, label: '2a' }, { frame: 4, label: '' }] },
    { trackNo: 1, exposures: [{ frame: 1, label: '日本語' }] },
  ] });
  expect(xdts.parseXdts(xdts.exportXdts(timeline))).toMatchObject({ scene: '', cut: '', duration: 5 });
  const { version: _version, ...legacy } = fixture().B;
  expect(xdts.parseXdts(JSON.stringify(legacy))).toEqual(xdts.parseXdts(wire(fixture().B)));
  const alternate = fixture();
  alternate.field.fieldId = 8;
  expect(xdts.parseXdts('\uFEFF' + wire(alternate.B).replaceAll('\n', '\r\n')).tracks)
    .toEqual(xdts.parseXdts(wire(fixture().B)).tracks);
  expect(xdts.exportTimesheetCsv(timeline)).toBe(
    ['Frame,主人公,"背景, ""夜"""', '1,1,', '2,1,日本語', '3,2a,日本語', '4,2a,日本語', '5,,日本語'].join('\r\n'),
  );
  expect(timeline.tracks.map(track => [...track.exposures])).toEqual(insertionOrder);
});
