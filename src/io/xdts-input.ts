export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type Segment = string | number;
const known = new Set('version header scene cut subversion timeTables name duration fields fieldId timeTableHeaders names tracks trackNo frames exposures frame label data id values options extra'.split(' '));

function formatPath(parts: Segment[]) {
  let path = '$';
  for (const part of parts) {
    if (typeof part === 'number') path += '[' + part + ']';
    else if (known.has(part)) path += '.' + part;
    else {
      const key = part.slice(0, 64).replace(/["\\\x00-\x1f\x7f-\x9f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/gu,
        c => c === '"' || c === '\\' ? '\\' + c : '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
      path += '["' + key + '"]';
    }
    if (path.length > 512) return path.slice(0, 511) + '…';
  }
  return path;
}

export class InputFailure {
  constructor(readonly code: string, readonly path = '$') {}
}

export function checkBytes(raw: string) {
  const max = 4_194_304;
  if (raw.length > max) throw new InputFailure('LIMIT_BYTES');
  let bytes = 0;
  for (const char of raw) {
    const cp = char.codePointAt(0)!;
    bytes += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    if (bytes > max) throw new InputFailure('LIMIT_BYTES');
  }
}

function stringEnd(body: string, start: number) {
  let i = start + 1;
  while (i < body.length && body[i] !== '"') i += body[i] === '\\' ? 2 : 1;
  return i;
}

export function checkDepth(body: string) {
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '"') i = stringEnd(body, i);
    else if (c === '}' || c === ']') depth = Math.max(0, depth - 1);
    else if ((c === '{' || c === '[') && ++depth > 32) throw new InputFailure('LIMIT_DEPTH');
  }
}

// Called only after syntax validation. Decode key escapes, skipping scalar values.
export function checkDuplicateKeys(body: string) {
  const stack: { keys?: Set<string>; next: Segment }[] = [];
  const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    const parent = stack[stack.length - 1];
    if (c === '{') stack.push({ keys: new Set(), next: '' });
    else if (c === '[') stack.push({ next: 0 });
    else if (c === '}' || c === ']') stack.pop();
    else if (c === ',' && typeof parent.next === 'number') parent.next++;
    else if (c === '"') {
      const start = i + 1;
      i = stringEnd(body, i);
      let j = i + 1;
      while (j < body.length && /\s/.test(body[j])) j++;
      if (body[j] !== ':' || !parent?.keys) continue;
      const key = body.slice(start, i).replace(/\\(u[\da-fA-F]{4}|.)/g, (_, s: string) =>
        s.length === 5 ? String.fromCharCode(parseInt(s.slice(1), 16)) : escapes[s] ?? s);
      if (parent.keys.has(key)) throw new InputFailure('DUPLICATE_KEY', formatPath(stack.slice(0, -1).map(p => p.next)));
      parent.keys.add(key);
      parent.next = key;
    }
  }
}

function numeric(parts: Segment[], flat: boolean) {
  const field = parts.map(p => typeof p === 'number' ? '#' : p).join('/');
  if (parts.some(p => typeof p === 'string' && !known.has(p))) return false;
  return flat ? /^(duration|tracks\/#\/(trackNo|exposures\/#\/frame))$/.test(field)
    : /^(version|timeTables\/#\/(duration|(fields|timeTableHeaders)\/#\/fieldId|fields\/#\/tracks\/#\/(trackNo|frames\/#\/(frame|data\/#\/id))))$/.test(field);
}

export function checkTree(input: unknown, raw: boolean) {
  const ancestors = new Set<object>();
  const path: Segment[] = [];
  let nodes = 1;
  let flat = false;
  let failure: InputFailure | undefined;
  function fail(code: string): never {
    failure = new InputFailure(code, formatPath(path));
    throw failure;
  }
  function visit(value: unknown) {
    if (value === null || typeof value === 'boolean') return;
    if (typeof value === 'string') {
      if (value.length > 4096) fail('LIMIT_STRING');
      return;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value) && !numeric(path, flat)) fail('UNSAFE_OBJECT');
      return;
    }
    if (typeof value !== 'object') fail('UNSAFE_OBJECT');
    if (ancestors.has(value)) fail('CYCLIC_INPUT');
    if (path.length >= 32) fail('LIMIT_DEPTH');
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== null && proto !== Object.prototype) fail('UNSAFE_OBJECT');
    const length = array ? Object.getOwnPropertyDescriptor(value, 'length')!.value : 0;
    if (length > 100_000) fail('LIMIT_ARRAY');
    ancestors.add(value);
    const keys = Reflect.ownKeys(value);
    if (!raw && !path.length) flat = keys.includes('tracks') && !keys.some(k => k === 'header' || k === 'version' || k === 'timeTables');
    let index = 0;
    for (const key of keys) {
      if (typeof key !== 'string') fail('UNSAFE_OBJECT');
      if (array && key === 'length') continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        path.push(key);
        fail('FORBIDDEN_KEY');
      }
      if (key.length > 4096) fail('LIMIT_STRING');
      if (array && key !== String(index)) {
        path.push(index < length ? index : key);
        fail('UNSAFE_OBJECT');
      }
      path.push(array ? index++ : key);
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc?.enumerable || !('value' in desc)) fail('UNSAFE_OBJECT');
      if (++nodes > 1_000_000) fail('LIMIT_NODES');
      visit(desc.value);
      path.pop();
    }
    if (index < length) {
      path.push(index);
      fail('UNSAFE_OBJECT');
    }
    ancestors.delete(value);
  }
  try { visit(input); }
  catch {
    // A reflection trap may even throw a revoked proxy. Never inspect it.
    throw failure ?? new InputFailure('UNSAFE_OBJECT', formatPath(path));
  }
  return flat;
}
