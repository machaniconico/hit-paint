// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import {
  BUILTIN_SUB_TOOLS,
  createCustomSubTool,
  encodeCustomSubTools,
  decodeCustomSubTools,
  saveCustomSubTools,
  loadCustomSubTools,
  resolveSubToolBrushSettings,
  CUSTOM_SUB_TOOLS_STORAGE_KEY,
} from '../../src/engine/sub-tools';
import {
  normalizePaperTexture,
  normalizeRibbon,
  normalizeMultiTip,
} from '../../src/engine/normalize-brush-textures';
import { DEFAULT_BRUSH } from '../../src/types';
import { useStore } from '../../src/state/store';
import { getSQL } from '../../src/io/sqlite';

const get = useStore.getState;
const ribbon = BUILTIN_SUB_TOOLS.find((p) => p.id === 'ex-ribbon-stripe')!.settings.ribbon!;
const paperTexture = BUILTIN_SUB_TOOLS.find((p) => p.id === 'ex-paper-dry')!.settings.paperTexture!;
const multiTip = BUILTIN_SUB_TOOLS.find((p) => p.id === 'ex-multi-tip-cycle')!.settings.multiTip!;
const groups = { ribbon, paperTexture, multiTip };
const dualBrush = {
  mode: 'min' as const,
  secondaryWidth: 1,
  secondaryHeight: 1,
  secondary: new Float32Array([0.5]),
  strength: 1,
};
const custom = createCustomSubTool(
  'all',
  'brush',
  { ...DEFAULT_BRUSH, ...groups, dualBrush, tip: multiTip.tips[0] },
  'all',
);
const keys = ['ribbon', 'paperTexture', 'multiTip'] as const;
it('retains canonical references at creation and after typed storage round trip', () => {
  const previous = localStorage.getItem(CUSTOM_SUB_TOOLS_STORAGE_KEY);
  try {
    expect(saveCustomSubTools([custom])).toBe(true);
    for (const key of keys) expect(custom.settings[key]).toBe(groups[key]);
    for (const [tool] of [loadCustomSubTools(), decodeCustomSubTools(encodeCustomSubTools([custom]))]) {
      expect(tool).toEqual(custom);
      const s = tool.settings;
      expect(s.ribbon?.texture.pixels).toBeInstanceOf(Uint8ClampedArray);
      expect(s.multiTip?.tips[0].data).toBeInstanceOf(Float32Array);
      expect(s.dualBrush?.secondary).toBeInstanceOf(Float32Array);
      expect(s.paperTexture?.data).toBeInstanceOf(Float32Array);
      const resolved = resolveSubToolBrushSettings(s);
      for (const key of keys) expect(resolved[key]).toBe(s[key]);
    }
  } finally {
    if (previous === null) localStorage.removeItem(CUSTOM_SUB_TOOLS_STORAGE_KEY);
    else localStorage.setItem(CUSTOM_SUB_TOOLS_STORAGE_KEY, previous);
  }
});
it('retains old f32 tags and rejects corrupt storage and malformed bytes', () => {
  const raw = JSON.parse(encodeCustomSubTools([custom]));
  const bytes = raw[0].settings.ribbon.texture.pixels.__u8c;
  for (const bad of [
    { __u8c: bytes, extra: true },
    { __u8c: [-1, ...bytes.slice(1)] },
    { __u8c: [256, ...bytes.slice(1)] },
    { __u8c: [0.3, ...bytes.slice(1)] },
    bytes,
    { __u8c: bytes.slice(1) },
  ]) {
    raw[0].settings.ribbon.texture.pixels = bad;
    const s = decodeCustomSubTools(JSON.stringify(raw))[0].settings;
    expect(s.ribbon).toBeUndefined();
    expect(s.tip).toEqual(multiTip.tips[0]);
  }
  expect(decodeCustomSubTools('{')).toEqual([]);
  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('quota');
  });
  try {
    expect(saveCustomSubTools([custom])).toBe(false);
  } finally {
    spy.mockRestore();
  }
});
it('rejects invalid dimensions, lengths, array classes and nonfinite masks', () => {
  for (const width of [0, 1.5, Infinity, 1025]) {
    expect(normalizeRibbon({ ...ribbon, texture: { ...ribbon.texture, width } })).toBeUndefined();
    expect(normalizePaperTexture({ ...paperTexture, width })).toBeUndefined();
    expect(normalizeMultiTip({ ...multiTip, tips: [{ ...multiTip.tips[0], width }] })).toBeUndefined();
  }
  for (const pixels of [
    new Uint8Array(16),
    new Uint8ClampedArray(),
    new Uint8ClampedArray(15),
    new Uint8ClampedArray(17),
  ])
    expect(normalizeRibbon({ ...ribbon, texture: { ...ribbon.texture, pixels } })).toBeUndefined();
  for (const data of [
    new Float64Array(4),
    new Float32Array(),
    new Float32Array(3),
    new Float32Array(5),
    new Float32Array([NaN, 0, 0, 0]),
    new Float32Array([0, Infinity, 0, 0]),
    [1, 1, 1, 1],
  ]) {
    expect(normalizePaperTexture({ ...paperTexture, data })).toBeUndefined();
    expect(normalizeMultiTip({ ...multiTip, tips: [{ ...multiTip.tips[0], data }] })).toBeUndefined();
  }
  expect(normalizeRibbon({ ...ribbon, colorMode: 'rgb' })).toBeUndefined();
  expect(normalizePaperTexture({ ...paperTexture, mode: 'min' })).toBeUndefined();
  expect(normalizeMultiTip({ ...multiTip, mode: 'manual' })).toBeUndefined();
});
it('clamps without mutating, filters only 16 entries and defaults invalid scalars', () => {
  const data = new Float32Array([-1, 0.25, 0.75, 2]);
  const raw = { ...paperTexture, data, scale: 0, strength: -1, invert: 1 };
  expect(normalizePaperTexture(raw)).toMatchObject({
    scale: 1 / 16,
    strength: 0,
    invert: false,
    data: new Float32Array([0, 0.25, 0.75, 1]),
  });
  expect([...data]).toEqual([-1, 0.25, 0.75, 2]);
  expect(normalizePaperTexture({ ...raw, scale: Infinity, strength: 'bad' })).toMatchObject({
    scale: 1,
    strength: 1,
  });
  expect(normalizeRibbon({ texture: ribbon.texture, repeatPx: Infinity })).toMatchObject({
    colorMode: 'rgba',
    repeatPx: undefined,
  });
  expect(normalizeRibbon({ ...ribbon, repeatPx: 5000 })?.repeatPx).toBe(4096);
  expect(normalizeMultiTip({ ...multiTip, seed: -1.9 })?.seed).toBe(4294967295);
  const tips = [null, ...multiTip.tips, ...Array(13).fill(null), multiTip.tips[0]];
  expect(normalizeMultiTip({ ...multiTip, tips, seed: NaN })).toEqual(multiTip);
  const zero = new Float32Array(4);
  expect(normalizeMultiTip({ ...multiTip, tips: [{ ...multiTip.tips[0], data: zero }] })?.tips[0].data).toBe(
    zero,
  );
  for (const fn of [normalizeRibbon, normalizeMultiTip, normalizePaperTexture]) expect(fn(null)).toBeNull();
});
it('clears omitted features at preset boundaries, retaining unrelated patches', async () => {
  const empty = () => keys.forEach((k) => expect(get().brush[k]).toBeUndefined());
  for (const [i, preset] of BUILTIN_SUB_TOOLS.slice(-3).entries()) {
    get().setBrush(resolveSubToolBrushSettings(preset.settings));
    expect(get().brush[keys[i]]).toBe(groups[keys[i]]);
    get().setBrush(resolveSubToolBrushSettings(BUILTIN_SUB_TOOLS[0].settings));
    empty();
  }
  get().setBrush(groups);
  get().setBrush({ size: 17 });
  for (const k of keys) expect(get().brush[k]).toBe(groups[k]);
  get().setBrush({ ribbon: null, paperTexture: undefined, multiTip: { ...multiTip, tips: [] } });
  expect(get().brush.ribbon).toBeNull();
  expect(get().brush.multiTip).toBeUndefined();
  expect(get().brush.paperTexture).toBeUndefined();
  get().setBrush(groups);
  useStore.setState({ brushPresets: { presets: [{ id: 'plain', name: 'Plain', settings: DEFAULT_BRUSH }] } });
  get().applyBrushPreset('plain');
  empty();
  get().setBrush(groups);
  const { Database } = await getSQL();
  const db = new Database();
  try {
    db.run(
      "CREATE TABLE Manager(ToolType INTEGER, Version INTEGER); INSERT INTO Manager VALUES(0,145); CREATE TABLE Node(NodeName TEXT); INSERT INTO Node VALUES('plain'); CREATE TABLE Variant(BrushSize REAL,Opacity INTEGER); INSERT INTO Variant VALUES(8,100);",
    );
    await get().importSutBrush(db.export());
    empty();
  } finally {
    db.close();
  }
});
