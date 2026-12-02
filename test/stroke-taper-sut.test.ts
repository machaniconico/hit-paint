// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import initSqlJs from 'sql.js';

import { parseSutBrush, sutToBrushSettings, type SutBrush } from '../src/io/sut';
import { addPreset, createPresetLibrary } from '../src/engine/brush-presets';
import { useStore } from '../src/state/store';
import { DEFAULT_BRUSH, type BrushSettings } from '../src/types';

function locateWasm(): string {
  return path.join(process.cwd(), 'node_modules/sql.js/dist/sql-wasm.wasm');
}

interface TaperFixtureOptions {
  name?: string;
  useIn?: number | null;
  inLength?: number | null;
  useOut?: number | null;
  outLength?: number | null;
}

/** BrushUseIn/BrushInLength/BrushUseOut/BrushOutLength を持つ合成 .sut。 */
async function createTaperSut(options: TaperFixtureOptions = {}): Promise<Uint8Array> {
  const {
    name = 'taper-brush',
    useIn = 0,
    inLength = 0,
    useOut = 0,
    outLength = 0,
  } = options;

  const SQL = await initSqlJs({ locateFile: locateWasm });
  const db = new SQL.Database();

  try {
    db.run('CREATE TABLE Manager (ToolType INTEGER, Version INTEGER);');
    db.run('INSERT INTO Manager (ToolType, Version) VALUES (?, ?);', [0, 145]);
    db.run('CREATE TABLE Node (NodeName TEXT);');
    db.run('INSERT INTO Node (NodeName) VALUES (?);', [name]);
    db.run(
      'CREATE TABLE Variant (' +
        'Opacity INT, BrushSize REAL, BrushFlow INT, BrushHardness INT, BrushInterval REAL, AntiAlias INT, ' +
        'BrushUseIn INT, BrushInLength REAL, BrushUseOut INT, BrushOutLength REAL);',
    );
    db.run(
      'INSERT INTO Variant (Opacity, BrushSize, BrushFlow, BrushHardness, BrushInterval, AntiAlias, ' +
        'BrushUseIn, BrushInLength, BrushUseOut, BrushOutLength) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);',
      [80, 60, 90, 50, 20, 3, useIn, inLength, useOut, outLength],
    );
    return db.export();
  } finally {
    db.close();
  }
}

const legacySettings: BrushSettings = {
  ...DEFAULT_BRUSH,
  size: 11,
  opacity: 0.5,
};

describe('stroke taper staging: .sut mapping', () => {
  it('in だけ有効なら inLength を写像し outLength は 0', async () => {
    const brush: SutBrush = await parseSutBrush(
      await createTaperSut({ useIn: 1, inLength: 12, useOut: 0, outLength: 99 }),
    );
    const settings = sutToBrushSettings(brush);

    expect(settings.taper).toEqual({ inLength: 12, outLength: 0 });
  });

  it('out だけ有効なら outLength を写像し inLength は 0', async () => {
    const brush: SutBrush = await parseSutBrush(
      await createTaperSut({ useIn: 0, inLength: 99, useOut: 1, outLength: 7.5 }),
    );
    const settings = sutToBrushSettings(brush);

    expect(settings.taper).toEqual({ inLength: 0, outLength: 7.5 });
  });

  it('両方有効なら両方を写像する', async () => {
    const brush: SutBrush = await parseSutBrush(
      await createTaperSut({ useIn: 1, inLength: 4, useOut: 1, outLength: 9 }),
    );
    const settings = sutToBrushSettings(brush);

    expect(settings.taper).toEqual({ inLength: 4, outLength: 9 });
  });

  it('両方無効なら taper を付与せずレガシー出力と完全一致', async () => {
    const brush: SutBrush = await parseSutBrush(
      await createTaperSut({ useIn: 0, inLength: 8, useOut: 0, outLength: 6 }),
    );
    const settings = sutToBrushSettings(brush);

    expect('taper' in settings).toBe(false);
    expect(settings).toEqual({
      shape: 'soft',
      size: 60,
      opacity: 0.8,
      flow: 0.9,
      hardness: 0.5,
      spacing: 0.2,
      pressureSize: true,
      pressureOpacity: true,
    });
  });

  it('有効フラグでも長さが不正(NULL/0/負)ならその側は 0 で、両側不正なら taper 無し', async () => {
    const nullLength = sutToBrushSettings(
      await parseSutBrush(await createTaperSut({ useIn: 1, inLength: null })),
    );
    expect(nullLength.taper).toBeUndefined();

    const zeroLength = sutToBrushSettings(
      await parseSutBrush(await createTaperSut({ useOut: 1, outLength: 0 })),
    );
    expect(zeroLength.taper).toBeUndefined();

    const negative = sutToBrushSettings(
      await parseSutBrush(await createTaperSut({ useIn: 1, inLength: -3, useOut: 1, outLength: 6 })),
    );
    expect(negative.taper).toEqual({ inLength: 0, outLength: 6 });
  });
});

describe('stroke taper staging: import/preset clearing', () => {
  beforeEach(() => {
    useStore.getState().newDocument(8, 8, 'stroke taper staging');
    useStore.setState({
      brush: { ...DEFAULT_BRUSH },
      brushPresets: createPresetLibrary(),
    });
  });

  it('taper 付き import は brush/preset に反映される', async () => {
    await useStore.getState().importSutBrush(
      await createTaperSut({ useIn: 1, inLength: 10, useOut: 1, outLength: 5 }),
    );

    const state = useStore.getState();
    expect(state.brush.taper).toEqual({ inLength: 10, outLength: 5 });
    expect(state.brushPresets.presets[0].settings.taper).toEqual({ inLength: 10, outLength: 5 });
  });

  it('taper を省略した import は継承中の taper を消す(他フィールドは通常マージ)', async () => {
    await useStore.getState().importSutBrush(
      await createTaperSut({ useIn: 1, inLength: 10, useOut: 1, outLength: 5 }),
    );
    await useStore.getState().importSutBrush(await createTaperSut({ name: 'legacy', useIn: 0, useOut: 0 }));

    const state = useStore.getState();
    expect(state.brush.taper).toBeUndefined();
    expect('taper' in state.brush).toBe(false);
    expect(state.brush.size).toBe(60);
    expect(state.brushPresets.presets).toHaveLength(2);
  });

  it('taper を省略した preset の適用は継承中の taper を消す', () => {
    const library = addPreset(createPresetLibrary(), {
      name: 'legacy preset',
      settings: legacySettings,
    });
    useStore.setState({
      brush: { ...DEFAULT_BRUSH, taper: { inLength: 3, outLength: 4 } },
      brushPresets: library,
    });

    useStore.getState().applyBrushPreset(library.presets[0].id);

    const next = useStore.getState().brush;
    expect(next.taper).toBeUndefined();
    expect('taper' in next).toBe(false);
    expect(next.size).toBe(legacySettings.size);
    expect(next.opacity).toBe(legacySettings.opacity);
  });

  it('taper 付き preset の適用は taper を復元する', () => {
    const tapered: BrushSettings = {
      ...legacySettings,
      taper: { inLength: 2, outLength: 6 },
    };
    const library = addPreset(createPresetLibrary(), { name: 'tapered', settings: tapered });
    useStore.setState({ brush: { ...DEFAULT_BRUSH }, brushPresets: library });

    useStore.getState().applyBrushPreset(library.presets[0].id);

    expect(useStore.getState().brush.taper).toEqual({ inLength: 2, outLength: 6 });
  });
});
