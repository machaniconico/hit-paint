import { readPsd } from 'ag-psd';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { SqlValue } from 'sql.js';
import { describe, expect, it } from 'vitest';
import { createAdjustmentLayer, createDocument, createGroupLayer, createLayerMask, createRasterLayer } from '../../src/core/document';
import { createShapeLayer, createTextLayer } from '../../src/domain/layer-factories';
import { exportCLIP, importCLIP } from '../../src/io/clip';
import { encodeTilePng } from '../../src/io/hitbook-codecs';
import { exportPSD, exportPSDWithReport, importPSD } from '../../src/io/psd';
import { getSQL } from '../../src/io/sqlite';
import { parseSutBrush, sutToBrushSettings } from '../../src/io/sut';
import { useStore } from '../../src/state/store';
import { createTextLayerData } from '../../src/text/text-layer';
import type { Layer } from '../../src/types';
import { AssetLibraryPanel, ASSET_LIBRARY_STORAGE_KEY } from '../../src/ui/palettes/AssetLibraryPanel';

const RED = { r: 255, g: 0, b: 0, a: 255 };
const BLUE = { r: 0, g: 0, b: 255, a: 255 };

async function sut(wet: 0 | 1, values: [SqlValue, SqlValue, SqlValue] = [null, null, null]) {
  const { Database } = await getSQL();
  const db = new Database();
  try {
    db.run(`
      CREATE TABLE Manager (ToolType INTEGER, Version INTEGER);
      INSERT INTO Manager VALUES (0, 145);
      CREATE TABLE Node (NodeName TEXT);
      INSERT INTO Node VALUES ('Acceptance watercolor');
      CREATE TABLE Variant (
        BrushUseWaterColor INTEGER, BrushPaintAmount REAL, BrushPaintDensity REAL, BrushColorStretch REAL,
        BrushSize REAL, Opacity INTEGER, BrushFlow INTEGER, BrushHardness INTEGER,
        BrushInterval REAL, AntiAlias INTEGER
      );
    `);
    db.run('INSERT INTO Variant VALUES (?, ?, ?, ?, 1, 100, 100, 100, 100, 0)', [wet, ...values]);
    return db.export();
  } finally {
    db.close();
  }
}

function paintOverBlue(xs: number[], transparentAfterStart = false) {
  const { doc } = useStore.getState();
  const layer = createRasterLayer(doc.width, doc.height, 'Blue ground', BLUE);
  if (transparentAfterStart) layer.pixels!.fill(0, (8 * doc.width + xs[0] + 1) * 4);
  useStore.setState({ doc: { ...doc, layers: [layer], activeLayerId: layer.id } });
  useStore.getState().beginStroke({ x: xs[0] + 0.5, y: 8.5, pressure: 1, t: 0 });
  for (const [index, x] of xs.slice(1).entries()) {
    useStore.getState().extendStroke({ x: x + 0.5, y: 8.5, pressure: 1, t: index + 1 });
  }
  useStore.getState().endStroke();
  const pixels = useStore.getState().doc.layers[0].pixels!;
  const offset = (8 * doc.width + xs[xs.length - 1]) * 4;
  return Array.from(pixels.subarray(offset, offset + 4));
}

describe('SUT watercolor interop', () => {
  it('imports controls, changes painted pixels, and clears the controls when switching brushes', async () => {
    useStore.getState().newDocument(32, 16, 'SUT acceptance');
    useStore.getState().setTool('brush');
    useStore.getState().setPrimary(RED);

    await useStore.getState().importSutBrush(await sut(1));
    const presets = useStore.getState().brushPresets.presets;
    const defaultPreset = presets[presets.length - 1];
    expect(paintOverBlue([8])).toEqual([128, 0, 128, 255]);
    const defaultSweep = paintOverBlue([8, 12]);

    const custom = await sut(1, [40, 60, 20]);
    expect(await parseSutBrush(custom)).toMatchObject({
      name: 'Acceptance watercolor',
      useWaterColor: true,
      waterColorAmount: 40,
      waterColorDensity: 60,
      waterColorStretch: 20,
    });
    await useStore.getState().importSutBrush(custom);
    const [red, green, blue, alpha] = paintOverBlue([8]);
    expect(red).toBeGreaterThan(128);
    expect(blue).toBeGreaterThan(0);
    expect(blue).toBeLessThan(128);
    expect([green, alpha]).toEqual([0, 255]);

    for (const values of [[40, 100, 100], [100, 60, 100], [100, 100, 20]] as const) {
      await useStore.getState().importSutBrush(await sut(1, [...values]));
      const sweep = paintOverBlue([8, 12]);
      expect(sweep[2]).toBeGreaterThan(0);
      expect(sweep[2]).toBeLessThan(defaultSweep[2]);
      expect(sweep[3]).toBe(255);
    }

    useStore.getState().applyBrushPreset(defaultPreset.id);
    expect(paintOverBlue([8, 12])).toEqual(defaultSweep);

    await useStore.getState().importSutBrush(custom);
    const dry = await sut(0, [40, 60, 20]);
    expect(await parseSutBrush(dry)).toMatchObject({
      useWaterColor: false,
      waterColorAmount: undefined,
      waterColorDensity: undefined,
      waterColorStretch: undefined,
    });
    await useStore.getState().importSutBrush(dry);
    expect(useStore.getState().brush).toMatchObject({
      waterColorAmount: undefined,
      waterColorDensity: undefined,
      waterColorStretch: undefined,
    });
    expect(useStore.getState().brush.waterColor).toBeUndefined();
    expect(paintOverBlue([8, 12])).toEqual([255, 0, 0, 255]);
  });

  it('replaces SUT controls with only the watercolor values supplied by a brush asset', async () => {
    await useStore.getState().importSutBrush(await sut(1, [40, 60, 20]));
    const controls = { waterColorAmount: 90, waterColorDensity: 30, waterColorStretch: 0 };
    const assets = [{}, controls].map((values, index) => ({
      id: `wet-${index}`, name: `Wet ${index}`, category: 'brush', tags: [], createdAt: 1,
      payload: { waterColor: true, ...values },
    }));
    const previous = localStorage.getItem(ASSET_LIBRARY_STORAGE_KEY);
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      localStorage.setItem(ASSET_LIBRARY_STORAGE_KEY, JSON.stringify(assets));
      flushSync(() => root.render(createElement(AssetLibraryPanel)));
      const apply = (name: string) => {
        const label = Array.from(host.querySelectorAll('span')).find((item) => item.textContent === name);
        flushSync(() => label!.parentElement!.querySelector('button')!.click());
      };
      apply('Wet 0');
      expect(useStore.getState().brush).toMatchObject({
        waterColorAmount: undefined, waterColorDensity: undefined, waterColorStretch: undefined,
      });
      apply('Wet 1');
      expect(useStore.getState().brush).toMatchObject(controls);
    } finally {
      root.unmount();
      if (previous === null) localStorage.removeItem(ASSET_LIBRARY_STORAGE_KEY);
      else localStorage.setItem(ASSET_LIBRARY_STORAGE_KEY, previous);
    }
  });

  it('drops pigment on the first transparent dab at zero stretch and retains it by default', async () => {
    useStore.getState().newDocument(32, 16, 'Transparent ground');
    useStore.getState().setTool('brush');
    useStore.getState().setPrimary(RED);
    for (const [stretch, red, blue] of [[null, 128, 128], [50, 191, 64], [0, 255, 0]] as const) {
      await useStore.getState().importSutBrush(await sut(1, [100, 100, stretch]));
      expect(paintOverBlue([8, 9], true)).toEqual([red, 0, blue, 255]);
    }
  });

  it('clamps finite percentages and ignores non-finite or malformed values', async () => {
    const brush = await parseSutBrush(await sut(1, [-5, 150, 'Infinity']));
    expect(sutToBrushSettings(brush)).toMatchObject({
      waterColor: true, waterColorAmount: 0, waterColorDensity: 100, waterColorStretch: undefined,
    });
    const malformed = await parseSutBrush(await sut(1, [' ', 'NaN', null]));
    expect(sutToBrushSettings(malformed)).toMatchObject({
      waterColorAmount: undefined, waterColorDensity: undefined, waterColorStretch: undefined,
    });
  });
});

describe('PSD export diagnostics', () => {
  it('writes 600 DPI, reports emitted features, and preserves the raster appearance on import', async () => {
    const doc = createDocument(24, 24);
    const vertical = createTextLayer(24, 24, createTextLayerData({
      text: 'Hi', vertical: true, x: 10, y: 2, color: BLUE,
    }), 'Vertical title');
    const horizontal = createTextLayer(24, 24, createTextLayerData({ text: 'AB' }), 'Horizontal title');
    const masked = doc.layers[0];
    masked.mask = createLayerMask(24, 24, 160);
    const adjustment = createAdjustmentLayer('invert', undefined, 'Invert tones');
    doc.layers.push(vertical, horizontal, adjustment);

    const { buffer, report } = exportPSDWithReport(doc, { dpi: 600 });
    expect(report).toEqual({
      width: 24, height: 24, dpi: 600, colorProfile: 'sRGB', colorMode: 'rgb',
      verticalTextRasterizedCount: 1, verticalTextEditableCount: 0,
      adjustmentLayerCount: 1, maskCount: 1, smartObjectCount: 0,
      warnings: [expect.stringMatching(/縦書き.*Vertical title/)],
    });
    const psd = readPsd(buffer, { useImageData: true });
    expect(psd.imageResources?.resolutionInfo).toEqual({
      horizontalResolution: 600, horizontalResolutionUnit: 'PPI', widthUnit: 'Inches',
      verticalResolution: 600, verticalResolutionUnit: 'PPI', heightUnit: 'Inches',
    });
    expect(psd.children?.find(({ name }) => name === vertical.name)?.text).toBeUndefined();
    expect(psd.children?.find(({ name }) => name === horizontal.name)?.text?.text).toBe('AB');

    const imported = await importPSD(buffer);
    expect(imported.warnings).toEqual([]);
    expect(imported.doc.dpi).toBe(600);
    expect(imported.doc.layers.map(({ name }) => name)).toEqual(doc.layers.map(({ name }) => name));
    expect(imported.doc.layers[0].pixels?.[3]).toBe(160);
    expect(masked.pixels?.[3]).toBe(255);
    expect(vertical.pixels?.some((value, index) => index % 4 === 3 && value > 0)).toBe(true);
    expect(imported.doc.layers[2].pixels).toEqual(vertical.pixels);
    expect(imported.doc.layers[2].textData).toBeUndefined();
    expect(imported.doc.layers[4].adjustment).toEqual({ type: 'invert' });

    const legacy = readPsd(exportPSD(doc), { useImageData: true });
    expect(legacy.imageResources?.resolutionInfo).toBeUndefined();
    expect(legacy.children?.find(({ name }) => name === vertical.name)?.text?.orientation).toBe('vertical');
  });

  it.each([NaN, Infinity, -1, 0, Number.MAX_VALUE, Number.MIN_VALUE])('falls back to 300 DPI for %s', async (dpi) => {
    const { buffer, report } = exportPSDWithReport(createDocument(2, 2), { dpi });
    expect(report.dpi).toBe(300);
    expect(report.warnings).toEqual([expect.stringContaining('300 DPI')]);
    expect((await importPSD(buffer)).doc.dpi).toBe(300);
  });

  it('excludes masks and adjustments that were skipped', () => {
    const doc = createDocument(2, 2);
    const unsupported = createAdjustmentLayer('grayscale', undefined, 'Grayscale');
    unsupported.mask = createLayerMask(2, 2);
    doc.layers.push(unsupported);
    const { report } = exportPSDWithReport(doc);
    expect(report).toMatchObject({ adjustmentLayerCount: 0, maskCount: 0, verticalTextRasterizedCount: 0 });
    expect(report.warnings).toEqual([
      expect.stringMatching(/Grayscale.*マスク/),
      expect.stringMatching(/Grayscale.*設定/),
    ]);
  });
});

describe('CLIP fidelity', () => {
  it('round-trips layer effects, expression colors, reference flags and roles', async () => {
    const doc = createDocument(2, 2);
    const layer = doc.layers[0];
    layer.borderEffect = { enabled: true, width: 2.5, color: BLUE };
    layer.expressionColor = 'monochrome';
    layer.isReference = true;
    layer.role = 'screentone';
    const group = createGroupLayer('Panels', [layer.id]);
    group.role = 'panel-folder';
    group.isReference = false;
    doc.layers.push(group);
    const result = await importCLIP(await exportCLIP(doc));
    expect(result.fidelity).toBe('exact');
    expect(result.warnings).toEqual([]);
    expect(result.doc.layers).toStrictEqual(doc.layers);
  });

  it.each([
    ['blend', 'bogus', 'blend'],
    ['opacity', 'bad', 'opacity'],
    ['opacity', Infinity, 'opacity'],
    ['opacity', 5, 'opacity'],
    ['opacity', -1, 'opacity'],
    ['children', '{', 'children'],
    ['children', '["valid", 2]', 'children'],
    ['metadata', '{', 'metadata'],
    ['metadata', '{"role":"unknown"}', 'role'],
    ['metadata', '{"expressionColor":"rgb"}', 'expressionColor'],
    ['metadata', '{"isReference":1}', 'isReference'],
    ['metadata', '{"borderEffect":{"enabled":true,"width":1,"color":{}}}', 'borderEffect'],
  ] as const)('reports corrupt %s = %s as partial', async (column, value, field) => {
    const doc = createDocument(2, 2);
    const group = createGroupLayer('Panels');
    doc.layers.push(group);
    const { Database } = await getSQL();
    const db = new Database(new Uint8Array(await exportCLIP(doc)));
    try {
      db.run(`UPDATE hitpaint_layers SET ${column} = ? WHERE id = ?`, [value, group.id]);
      const result = await importCLIP(db.export().buffer as ArrayBuffer);
      expect(result.fidelity).toBe('partial');
      expect(result.warnings).toEqual([expect.stringMatching(new RegExp(`Panels.*${field}`))]);
      expect(result.doc.layers).toStrictEqual(doc.layers);
    } finally {
      db.close();
    }
  });

  it('round-trips DPI, editable text, shape and balloon data with exact fidelity', async () => {
    const doc = createDocument(32, 24, 'Editable comic', 600.5);
    doc.colorProfile = 'sRGB';
    doc.mannequinData = { pose: [0, 5, 10] };
    const text = createTextLayer(32, 24, createTextLayerData({
      text: 'Hi!', x: 16, y: 2, vertical: true, fontFamily: 'Comic', bold: true,
    }));
    const shape = createShapeLayer(32, 24, {
      shape: 'star', x: 1, y: 2, width: 12, height: 15, sides: 5, innerRatio: 0.4,
      style: { fill: BLUE, stroke: { color: RED, width: 2 } },
    });
    const balloon = createRasterLayer(32, 24, 'Balloon');
    const balloonData: NonNullable<Layer['balloonData']> = {
      id: 'speech', shape: 'ellipse', cx: 10, cy: 9, rx: 8, ry: 6,
      tails: [{ style: 'curved', tipX: 15, tipY: 21, baseAngleRad: 1.2, baseWidthPx: 3, curveOffset: 2 }],
      fillColor: RED, strokeColor: BLUE, strokeWidth: 1, text: 'セリフ', vertical: true, fontFamily: 'Comic',
    };
    balloon.balloonData = balloonData;
    balloon.mannequinData = { id: 'pose-layer' };
    doc.layers.push(balloon, text, shape);

    const buffer = await exportCLIP(doc);
    const imported = await importCLIP(buffer);
    expect(imported.fidelity).toBe('exact');
    expect(imported.warnings).toEqual([]);
    expect(imported.doc).toMatchObject({
      name: doc.name, width: doc.width, height: doc.height, dpi: 600.5,
      colorProfile: doc.colorProfile, mannequinData: doc.mannequinData,
    });
    expect(imported.doc.layers).toStrictEqual(doc.layers);

    const { Database } = await getSQL();
    const db = new Database(new Uint8Array(buffer));
    try {
      db.run('UPDATE hitpaint_layers SET balloonData = ? WHERE id = ?', ['{"rx":-1}', balloon.id]);
      const damaged = await importCLIP(db.export().buffer as ArrayBuffer);
      expect(damaged.fidelity).toBe('partial');
      expect(damaged.warnings).toEqual([expect.stringContaining(balloon.name)]);
      expect(damaged.doc.layers[2].balloonData).toBeUndefined();
      expect(damaged.doc.layers[3].textData).toEqual(text.textData);
    } finally {
      db.close();
    }
  });

  it.each([[true, 'preview-only'], [false, 'partial']] as const)(
    'classifies a CSP database with preview=%s as %s', async (hasPreview, fidelity) => {
      const { Database } = await getSQL();
      const db = new Database();
      try {
        db.run('CREATE TABLE Canvas (CanvasWidth INT, CanvasHeight INT, CanvasResolution REAL)');
        db.run('INSERT INTO Canvas VALUES (1, 1, 350)');
        if (hasPreview) {
          const preview = encodeTilePng(Uint8Array.of(1, 2, 3, 255), { width: 1, height: 1, channels: 4 });
          db.run('CREATE TABLE CanvasPreview (ImageData BLOB)');
          db.run('INSERT INTO CanvasPreview VALUES (?)', [preview]);
        }
        const result = await importCLIP(db.export().buffer as ArrayBuffer);
        expect(result.fidelity).toBe(fidelity);
        expect(result.doc.dpi).toBe(350);
        if (hasPreview) expect(result.doc.layers[0].pixels).toEqual(Uint8ClampedArray.of(1, 2, 3, 255));
      } finally {
        db.close();
      }
    },
  );
});
