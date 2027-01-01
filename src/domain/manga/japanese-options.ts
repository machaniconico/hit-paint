import type { BoutenStyle, JapaneseTypesetOptions, TextLayerData } from '../../types';

const keys: readonly (keyof JapaneseTypesetOptions)[] = [
  'enabled',
  'ruby',
  'rubyScale',
  'rubyOffsetPx',
  'autoTatechuyoko',
  'kinsoku',
  'boutenStyle',
  'maxColumnHeightPx',
];
const styles: readonly BoutenStyle[] = [
  'none',
  'sesame',
  'dot',
  'circle',
  'filled-circle',
  'triangle',
  'double-circle',
];
export function isBoutenStyle(value: unknown): value is BoutenStyle {
  return styles.includes(value as BoutenStyle);
}

export function isJapaneseTypesetOptions(value: unknown): value is JapaneseTypesetOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return false;
  return Reflect.ownKeys(value).every((key) => {
    if (!keys.includes(key as keyof JapaneseTypesetOptions)) return false;
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d?.enumerable || !('value' in d)) return false;
    const v = d.value;
    if (v === undefined) return true;
    switch (key) {
      case 'rubyScale':
        return Number.isFinite(v) && v >= 0.25 && v <= 0.8;
      case 'rubyOffsetPx':
        return Number.isInteger(v) && v >= -32 && v <= 32;
      case 'maxColumnHeightPx':
        return Number.isInteger(v) && v >= 1 && v <= 16384;
      case 'boutenStyle':
        return isBoutenStyle(v);
      default:
        return typeof v === 'boolean';
    }
  });
}

export function validJapanesePatch(data: object): boolean {
  const d = Object.getOwnPropertyDescriptor(data, 'japaneseTypeset');
  return !d || (!!d.enumerable && 'value' in d && (d.value === undefined || isJapaneseTypesetOptions(d.value)));
}

// Unchecked render inputs may contain inherited properties or getters.
export function readJapanese(data: object): JapaneseTypesetOptions | undefined {
  const raw = Object.getOwnPropertyDescriptor(data, 'japaneseTypeset')?.value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries: [string, unknown][] = [];
  for (const k of keys) {
    const value = Object.getOwnPropertyDescriptor(raw, k)?.value;
    if (value !== undefined) entries.push([k, value]);
  }
  return Object.fromEntries(entries);
}

export function japaneseEqual(a?: JapaneseTypesetOptions, b?: JapaneseTypesetOptions): boolean {
  return a === b || (!!a && !!b && keys.every((k) => a[k] === b[k]));
}

export function copyTextData(data: TextLayerData, patch: Partial<TextLayerData> = {}): TextLayerData {
  const next = { ...data, ...patch };
  const options = readJapanese(Object.prototype.hasOwnProperty.call(patch, 'japaneseTypeset') ? patch : data);
  if (options) next.japaneseTypeset = options;
  else delete next.japaneseTypeset;
  return next;
}
