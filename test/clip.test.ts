// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import initSqlJs from 'sql.js';

import * as documentFactories from '../src/core/document';
import {
  createAdjustmentLayer,
  createDocument,
  createGroupLayer,
  createRasterLayer,
} from '../src/core/document';
import { createTextLayer } from '../src/domain/layer-factories';
import { exportCLIP, importCLIP } from '../src/io/clip';
import { crc32, encodeTilePng } from '../src/io/hitbook-codecs';
import { createTextLayerData } from '../src/text/text-layer';

/** SQLite file header magic: "SQLite format 3\0" (16 bytes). */
const SQLITE_MAGIC = 'SQLite format 3\x00';

async function createCspClip({
  width = 2,
  height = 2,
  dpi = 350,
  dpiColumn = 'CanvasResolution',
  unit,
  preview,
  names,
  nameColumn = 'LayerName',
}: {
  width?: number | null;
  height?: number | null;
  dpi?: number | null;
  dpiColumn?: 'CanvasResolution' | 'Resolution' | 'Dpi';
  unit?: number | string | null;
  preview?: Uint8Array;
  names?: string[];
  nameColumn?: 'LayerName' | 'Name' | 'Other';
} = {}): Promise<ArrayBuffer> {
  const SQL = await initSqlJs({
    locateFile: () => path.join(process.cwd(), 'node_modules/sql.js/dist/sql-wasm.wasm'),
  });
  const db = new SQL.Database();
  try {
    db.run(`CREATE TABLE Canvas (CanvasWidth INT, CanvasHeight INT, ${dpiColumn} REAL);`);
    db.run('INSERT INTO Canvas VALUES (?, ?, ?);', [width, height, dpi]);
    if (unit !== undefined) {
      db.run('ALTER TABLE Canvas ADD COLUMN CanvasUnit INTEGER;');
      db.run('UPDATE Canvas SET CanvasUnit = ?;', [unit]);
    }
    if (preview) {
      db.run('CREATE TABLE CanvasPreview (ImageData BLOB);');
      db.run('INSERT INTO CanvasPreview VALUES (?);', [preview]);
    }
    if (names) {
      db.run(`CREATE TABLE Layer (${nameColumn} TEXT);`);
      for (const name of names) db.run('INSERT INTO Layer VALUES (?);', [name]);
    }
    return db.export().buffer as ArrayBuffer;
  } finally {
    db.close();
  }
}

function wrapCspClip(database: ArrayBuffer): ArrayBuffer {
  const firstChunk = 24;
  const sqliteChunk = 43;
  const bytes = Buffer.alloc(sqliteChunk + 16 + database.byteLength + 16);
  bytes.write('CSFCHUNK', 0, 'ascii');
  bytes.writeBigUInt64BE(BigInt(bytes.length), 8);
  bytes.writeBigUInt64BE(BigInt(firstChunk), 16);
  bytes.write('CHNKHead', firstChunk, 'ascii');
  bytes.writeBigUInt64BE(BigInt(sqliteChunk - firstChunk - 16), firstChunk + 8);
  bytes.write('CHNKSQLi', sqliteChunk, 'ascii');
  bytes.writeBigUInt64BE(BigInt(database.byteLength), sqliteChunk + 8);
  bytes.set(new Uint8Array(database), sqliteChunk + 16);
  bytes.write('CHNKFoot', bytes.length - 16, 'ascii');
  return bytes.buffer as ArrayBuffer;
}

function cspTag(name: string): Buffer {
  const tag = Buffer.alloc(4 + name.length * 2);
  tag.writeUInt32BE(name.length);
  for (let i = 0; i < name.length; i++) tag.writeUInt16BE(name.charCodeAt(i), 4 + i * 2);
  return tag;
}

function cspTile(index: number, pixels?: Uint8Array): Buffer {
  const begin = cspTag('BlockDataBeginChunk');
  const end = cspTag('BlockDataEndChunk');
  const compressed = pixels ? deflateSync(pixels) : null;
  const header = Buffer.alloc(compressed ? 28 : 20);
  header.writeUInt32BE(index);
  header.writeUInt32BE(pixels?.length ?? 0, 4);
  header.writeUInt32BE(256, 8);
  header.writeUInt32BE(256, 12);
  if (compressed) {
    header.writeUInt32BE(1, 16);
    header.writeUInt32BE(compressed.length + 4, 20);
    header.writeUInt32LE(compressed.length, 24);
  }
  const size = Buffer.alloc(4);
  size.writeUInt32BE(size.length + begin.length + header.length + (compressed?.length ?? 0) + end.length);
  return Buffer.concat([size, begin, header, ...(compressed ? [compressed] : []), end]);
}

function cspTrailer(name: string, count: number): Buffer {
  const header = Buffer.alloc(12 + count * 4);
  header.writeUInt32BE(12);
  header.writeUInt32BE(count, 4);
  header.writeUInt32BE(4, 8);
  return Buffer.concat([cspTag(name), header]);
}

function cspExternal(id: string, data: Buffer, native = false): Buffer {
  const nameLength = Buffer.alloc(8);
  nameLength.writeBigUInt64BE(BigInt(id.length));
  const dataLength = Buffer.alloc(8);
  dataLength.writeBigUInt64BE(BigInt(data.length));
  return Buffer.concat([nameLength, Buffer.from(id, 'ascii'), ...(native ? [dataLength] : []), data]);
}

function cspChunk(name: string, data: Uint8Array): Buffer {
  const header = Buffer.alloc(16);
  header.write(name, 'ascii');
  header.writeBigUInt64BE(BigInt(data.length), 8);
  return Buffer.concat([header, data]);
}

function cspOffscreenAttribute(width: number, height: number): Buffer {
  const attribute = Buffer.alloc(118);
  attribute.writeUInt32BE(16);
  attribute.writeUInt32BE(102, 4);
  cspTag('Parameter').copy(attribute, 16);
  attribute.writeUInt32BE(width, 38);
  attribute.writeUInt32BE(height, 42);
  attribute.writeUInt32BE(Math.ceil(width / 256), 46);
  attribute.writeUInt32BE(Math.ceil(height / 256), 50);
  attribute.writeUInt32BE(33, 54);
  attribute.writeUInt32BE(4, 62);
  attribute.writeUInt32BE(5, 66);
  return attribute;
}

type LayeredCspVariant = 'native' | 'gap' | 'scale' | 'unlinked' | 'partial' | 'corrupt tile' | 'corrupt external length'
  | 'corrupt name length' | 'cycle' | 'unknown BlockData' | 'bare SQLite' | 'raster attempt budget'
  | 'empty tiles and vector' | 'paper with empty tiles' | 'paper without block';

async function createLayeredCsp(variant?: LayeredCspVariant, { keepVector = false } = {}): Promise<ArrayBuffer> {
  const hasPaper = variant === 'paper with empty tiles' || variant === 'paper without block';
  const SQL = await initSqlJs({
    locateFile: () => path.join(process.cwd(), 'node_modules/sql.js/dist/sql-wasm.wasm'),
  });
  const db = new SQL.Database();
  let sqlite: Uint8Array;
  try {
    const levelTable = variant === 'native' ? 'MipmapInfo' : 'MipmapStoring';
    const baseLevel = variant === 'native' ? 'BaseMipmapInfo' : 'BaseMipmapStoring';
    db.run(`
      CREATE TABLE Canvas (CanvasWidth INT, CanvasHeight INT, CanvasRootFolder INT);
      CREATE TABLE CanvasPreview (ImageData BLOB);
      CREATE TABLE Layer (MainId INT, LayerName TEXT, LayerType INT, LayerFolder INT,
        LayerFirstChildIndex INT, LayerNextIndex INT, LayerRenderMipmap INT, LayerOpacity INT,
        LayerVisibility INT, LayerComposite INT, LayerClip INT, LayerLock INT,
        LayerOffsetX INT, LayerRenderOffscrOffsetX INT, LayerMainColor INT);
      CREATE TABLE Mipmap (MainId INT, ${baseLevel} INT);
      CREATE TABLE ${levelTable} (MainId INT, Offscreen INT);
      CREATE TABLE Offscreen (MainId INT, BlockData BLOB, Attribute BLOB, PixelFormat TEXT);
      INSERT INTO Layer VALUES
        (10,'ルート',256,1,90,0,0,256,1,0,0,0,0,0,0),
        (20,'フォルダ',0,17,30,0,0,192,1,30,0,0,0,0,0),
        (30,'線画',1,0,0,40,102,128,0,2,1,16,-1,2,0),
        (40,'内側',0,1,50,0,0,256,1,0,0,0,0,0,0),
        (50,'単色',1,0,0,60,103,256,1,999,0,0,0,0,0x123456),
        (60,'グレー',1,0,0,70,104,256,1,8,0,0,0,0,0),
        (70,'ベクター',8,0,0,0,102,256,1,0,0,0,0,0,0),
        (90,'背景',1,0,0,20,101,256,1,0,0,0,0,0,0);
      INSERT INTO Mipmap VALUES (101,201), (102,202), (103,203), (104,204);
      INSERT INTO ${levelTable} VALUES (201,301), (202,302), (203,303), (204,304);
    `);
    db.run('INSERT INTO Canvas VALUES (?, 2, 10)', [variant === 'scale' ? 16384 : 515]);
    const preview = encodeTilePng(Uint8Array.of(17, 34, 51, 255), { width: 1, height: 1, channels: 4 });
    db.run('INSERT INTO CanvasPreview VALUES (?)', [preview]);
    db.run('INSERT INTO Offscreen VALUES (301, ?, NULL, ?), (302, ?, ?, NULL), (303, ?, NULL, ?), (304, ?, NULL, ?)', [
      'bottom', variant === 'native' ? 'RGBA' : 'BGRA', Buffer.from('linework', 'ascii'), cspOffscreenAttribute(2, 2),
      'alpha', 'alpha', 'gray', 'grayscale',
    ]);
    if (variant === 'cycle') db.run('UPDATE Layer SET LayerNextIndex = 90 WHERE MainId = 20');
    if (variant === 'unknown BlockData') db.run("UPDATE Offscreen SET BlockData = 'missing'");
    if (variant === 'unlinked') {
      db.run('ALTER TABLE Layer DROP COLUMN LayerFirstChildIndex; ALTER TABLE Layer DROP COLUMN LayerNextIndex');
      db.run('ALTER TABLE Layer RENAME COLUMN LayerName TO Name');
    }
    if (variant === 'raster attempt budget' || variant === 'empty tiles and vector' || hasPaper) {
      db.run('UPDATE Canvas SET CanvasRootFolder = 0; DELETE FROM Layer WHERE MainId NOT IN (70, 90);');
      db.run('UPDATE Layer SET LayerNextIndex = 0;');
    }
    if (variant === 'raster attempt budget') {
      db.run('UPDATE Canvas SET CanvasWidth = 8192, CanvasHeight = 8192; DELETE FROM Layer WHERE MainId = 70;');
      for (let id = 100; id < 132; id++) {
        db.run('INSERT INTO Layer (MainId, LayerName, LayerType, LayerRenderMipmap) VALUES (?, ?, 1, 102)', [id, `破損 ${id}`]);
      }
    }
    if (hasPaper) {
      const attribute = Buffer.alloc(152);
      cspOffscreenAttribute(515, 2).copy(attribute);
      cspTag('InitColor').copy(attribute, 118);
      attribute.writeUInt32BE(1, 144);
      attribute.writeUInt32BE(0xc0d0e0ff, 148);
      if (!keepVector) db.run('DELETE FROM Layer WHERE MainId = 70;');
      db.run('UPDATE Layer SET LayerType = 1584 WHERE MainId = 90;');
      db.run('UPDATE Offscreen SET Attribute = ?, BlockData = ? WHERE MainId = 301', [
        attribute, variant === 'paper without block' ? null : 'bottom',
      ]);
    }
    sqlite = db.export();
  } finally {
    db.close();
  }
  if (variant === 'bare SQLite') return sqlite.buffer as ArrayBuffer;

  const tilePixels = 256 ** 2;
  const bg0 = new Uint8Array(tilePixels * 4);
  const bg1 = new Uint8Array(tilePixels * 4);
  const line = new Uint8Array(tilePixels * 5);
  const alpha = new Uint8Array(tilePixels);
  const gray = new Uint8Array(tilePixels);
  bg0.set([30, 20, 10, 255, 33, 22, 11, 255]);
  bg0.set([36, 24, 12, 255], (256 + 1) * 4);
  bg1.set([90, 80, 70, 200, 99, 88, 77, 200]);
  bg1.set([96, 86, 76, 200], (256 + 1) * 4);
  if (variant === 'native') {
    bg0.set([10, 20, 30, 255, 11, 22, 33, 255]);
    bg1.set([70, 80, 90, 200]);
  }
  line[0] = 111;
  line.set([60, 50, 40, 222], tilePixels);
  alpha[0] = 99;
  gray[0] = 150;
  const blocks = [
    cspExternal('bottom', Buffer.concat([cspTile(0, bg0), cspTile(1, bg1), cspTile(2)])),
    cspExternal('linework', Buffer.concat([cspTile(0, line), cspTrailer('BlockStatus', 1), cspTrailer('BlockCheckSum', 1)]), true),
    cspExternal('alpha', cspTile(0, alpha)),
    cspExternal('gray', cspTile(0, gray)),
  ];
  if (variant === 'raster attempt budget') {
    // The first tile decodes and allocates a raster before the invalid trailer fails.
    blocks[1] = cspExternal('linework', Buffer.concat([cspTile(0, line), cspTrailer('BlockStatus', 0)]));
  }
  if (variant === 'empty tiles and vector' || hasPaper) blocks[0] = cspExternal('bottom', cspTile(0));
  for (const [i, id] of ['bottom', 'linework', 'alpha', 'gray'].entries()) {
    if (variant !== 'corrupt tile' && !(variant === 'partial' && id === 'alpha')) continue;
    const brokenTile = cspTile(0, alpha);
    brokenTile[74] = 0; // First byte of the zlib header.
    blocks[i] = cspExternal(id, brokenTile);
  }
  if (variant === 'corrupt name length') {
    for (const block of blocks) block.writeBigUInt64BE(0xffff_ffff_ffff_ffffn);
  }
  const externals = blocks.map((block) => cspChunk('CHNKExta', block));
  if (variant === 'corrupt external length') {
    for (const external of externals) external.writeBigUInt64BE(0xffff_ffff_ffff_ffffn, 8);
  }
  // Exercise external chunks on both sides of the SQLite chunk.
  const body = Buffer.concat([
    ...(variant === 'gap' ? [Buffer.alloc(5)] : []),
    externals[0], externals[1], cspChunk('CHNKSQLi', sqlite), ...externals.slice(2),
  ]);
  const bytes = Buffer.alloc(24 + body.length);
  bytes.write('CSFCHUNK', 'ascii');
  bytes.writeBigUInt64BE(BigInt(bytes.length), 8);
  bytes.writeBigUInt64BE(variant === 'gap' ? 29n : 24n, 16);
  body.copy(bytes, 24);
  return bytes.buffer as ArrayBuffer;
}

describe('CLIP STUDIO PAINT external raster layers', () => {
  it.each([undefined, 'native', 'gap'] as const)('restores the layer tree and the original pixels (%s)', async (variant) => {
    const { doc, warnings } = await importCLIP(await createLayeredCsp(variant));
    expect(doc.layers.map((layer) => layer.name)).toEqual(['背景', '線画', '単色', 'グレー', '内側', 'フォルダ']);
    const [bottom, line, alpha, gray, inner, folder] = doc.layers;
    expect(line).toMatchObject({ kind: 'raster', visible: false, opacity: 0.5, blendMode: 'multiply', clipping: true, locked: true });
    expect(bottom).toMatchObject({ visible: true, opacity: 1, blendMode: 'normal', clipping: false, locked: false });
    expect(inner).toMatchObject({ kind: 'group', children: [alpha.id, gray.id] });
    expect(folder).toMatchObject({ kind: 'group', children: [line.id, inner.id], opacity: 0.75, blendMode: 'pass-through' });
    expect(alpha.blendMode).toBe('normal');
    expect(gray.blendMode).toBe('screen');
    expect([...bottom.pixels!.slice(0, 8)]).toEqual([10, 20, 30, 255, 11, 22, 33, 255]);
    expect([...bottom.pixels!.slice(256 * 4, 256 * 4 + 4)]).toEqual([70, 80, 90, 200]);
    expect([...bottom.pixels!.slice(512 * 4, 512 * 4 + 4)]).toEqual([0, 0, 0, 0]);
    expect([...line.pixels!.slice(0, 8)]).toEqual([0, 0, 0, 0, 40, 50, 60, 111]);
    expect([...alpha.pixels!.slice(0, 4)]).toEqual([18, 52, 86, 99]);
    expect([...gray.pixels!.slice(0, 4)]).toEqual([150, 150, 150, 255]);
    expect(warnings).toEqual([expect.stringContaining('ベクター')]);
  });

  it('samples neighboring external tiles in the resized canvas coordinate space', async () => {
    const { doc, warnings } = await importCLIP(await createLayeredCsp('scale'));
    expect(doc).toMatchObject({ width: 8192, height: 1 });
    const pixels = doc.layers[0].pixels!;
    expect([...pixels.slice(0, 4)]).toEqual([12, 24, 36, 255]);
    expect([...pixels.slice(128 * 4, 128 * 4 + 4)]).toEqual([76, 86, 96, 200]);
    expect(warnings).toContainEqual(expect.stringContaining('上限を超えている'));
  });

  it('uses MainId order and the Name column without layer links', async () => {
    const { doc } = await importCLIP(await createLayeredCsp('unlinked'));
    expect(doc.layers.map((layer) => layer.name)).toEqual(['フォルダ', '線画', '内側', '単色', 'グレー', '背景']);
  });

  it('keeps intact layers in their folders when one raster stream is corrupt', async () => {
    const { doc, warnings } = await importCLIP(await createLayeredCsp('partial'));
    expect(doc.layers.map((layer) => layer.name)).toEqual(['背景', '線画', 'グレー', '内側', 'フォルダ']);
    expect(doc.layers[3].children).toEqual([doc.layers[2].id]);
    expect(warnings).toContainEqual(expect.stringContaining('単色'));
  });

  it('bounds raster allocation attempts across many corrupt layers', async () => {
    const clip = await createLayeredCsp('raster attempt budget');
    const allocate = createRasterLayer;
    // Observe full-canvas allocation requests without reserving 256 MiB each.
    const createRaster = vi.spyOn(documentFactories, 'createRasterLayer')
      .mockImplementation((_width, _height, name, fill) => allocate(1, 1, name, fill));
    try {
      const { doc } = await importCLIP(clip);
      expect(doc).toMatchObject({ width: 8192, height: 8192 });
      expect(doc.layers.map((layer) => layer.name)).toEqual(['背景']);
      expect(createRaster.mock.calls.map(([width, height, name]) => [width, height, name])).toEqual([
        [8192, 8192, '背景'], [8192, 8192, '破損 100'], [8192, 8192, '破損 101'], [8192, 8192, '破損 102'],
      ]);
    } finally {
      createRaster.mockRestore();
    }
  });

  it('falls back to the merged preview when only empty tiles and a vector layer are present', async () => {
    const { doc, warnings } = await importCLIP(await createLayeredCsp('empty tiles and vector'));
    expect(doc.layers.map((layer) => layer.name)).toEqual(['統合プレビュー']);
    expect([...doc.layers[0].pixels!.slice(0, 4)]).toEqual([17, 34, 51, 255]);
    expect(warnings).toContain('CSPのレイヤー構造は復元できません。');
  });

  it.each(['paper with empty tiles', 'paper without block'] as const)(
    'falls back to the merged preview for %s and an unsupported vector layer', async (variant) => {
      const { doc } = await importCLIP(await createLayeredCsp(variant, { keepVector: true }));
      expect(doc.layers.map((layer) => layer.name)).toEqual(['統合プレビュー']);
      expect([...doc.layers[0].pixels!.slice(0, 4)]).toEqual([17, 34, 51, 255]);
    },
  );

  it.each(['paper with empty tiles', 'paper without block'] as const)('restores the initial color for %s', async (variant) => {
    const { doc, warnings } = await importCLIP(await createLayeredCsp(variant));
    expect(doc.layers.map((layer) => layer.name)).toEqual(['背景']);
    expect([...doc.layers[0].pixels!.slice(0, 4)]).toEqual([192, 208, 224, 255]);
    expect(warnings).toEqual([]);
  });

  it.each([
    'corrupt tile', 'corrupt external length', 'corrupt name length', 'cycle', 'unknown BlockData', 'bare SQLite',
  ] as const)('falls back to the merged preview for %s', async (variant) => {
    const { doc, warnings } = await importCLIP(await createLayeredCsp(variant));
    expect(doc.layers.map((layer) => layer.name)).toEqual(['統合プレビュー']);
    expect([...doc.layers[0].pixels!.slice(0, 4)]).toEqual([17, 34, 51, 255]);
    expect(warnings).toContain('CSPのレイヤー構造は復元できません。');
  });
});

function makePreviewPng(colorType: number, depth: number, samples: number[], extraChunks: [string, number[]][] = []) {
  function chunk(type: string, data: Uint8Array): Buffer {
    const output = Buffer.alloc(data.length + 12);
    output.writeUInt32BE(data.length, 0);
    output.write(type, 4, 'ascii');
    output.set(data, 8);
    output.writeUInt32BE(crc32(output.subarray(4, -4)), output.length - 4);
    return output;
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(1, 4);
  header[8] = depth;
  header[9] = colorType;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    ...extraChunks.map(([type, data]) => chunk(type, Uint8Array.from(data))),
    chunk('IDAT', deflateSync(Uint8Array.from([0, ...samples]))),
    chunk('IEND', new Uint8Array()),
  ]);
}

describe('genuine CSP SQLite .clip import', () => {
  it('imports exact flattened RGBA pixels and CanvasResolution headlessly', async () => {
    const pixels = Uint8Array.from([10, 20, 30, 40, 50, 60, 70, 255, 80, 90, 100, 0, 110, 120, 130, 72]);
    const preview = encodeTilePng(pixels, { width: 2, height: 2, channels: 4 });
    const { doc, warnings } = await importCLIP(await createCspClip({ preview }));
    expect(doc).toMatchObject({ width: 2, height: 2, dpi: 350 });
    expect(doc.layers).toHaveLength(1);
    expect(doc.activeLayerId).toBe(doc.layers[0].id);
    expect(doc.layers[0].pixels).toEqual(new Uint8ClampedArray(pixels));
    expect(warnings).toContain('統合プレビュー画像を読み込みました。');
  });

  it.each([
    [0, 10, 20, 300, 10, 20],
    [1, 2.55, 5.08, 100, 100, 200],
    [2, 210, 297, 600, 4961, 7016],
    [3, 1.25, 2.5, 90, 113, 225],
    [5, 10.5, 20.25, 144, 21, 41],
    [4, 10, 20, 300, 10, 20],
    ['bad', 10, 20, 300, 10, 20],
    [null, 10, 20, 300, 10, 20],
    [undefined, 10, 20, 300, 10, 20],
  ] as const)('imports CanvasUnit %s, %s×%s at %s DPI as %s×%s px', async (unit, width, height, dpi, w, h) => {
    const { doc } = await importCLIP(await createCspClip({ unit, width, height, dpi }));
    expect(doc).toMatchObject({ width: w, height: h, dpi });
  });

  it.each([-2, 0, 0.001, Infinity])('uses the preview when an inch width of %s is unusable', async (width) => {
    const preview = makePreviewPng(2, 8, [10, 20, 30, 40, 50, 60]);
    const { doc } = await importCLIP(await createCspClip({ unit: 3, width, height: 2, dpi: 100, preview }));
    expect(doc).toMatchObject({ width: 2, height: 1 });
  });

  it('applies the canvas side limit after converting inches to pixels', async () => {
    const { doc, warnings } = await importCLIP(await createCspClip({ unit: 3, width: 100, height: 1, dpi: 100 }));
    expect(doc).toMatchObject({ width: 8192, height: 82 });
    expect(warnings).toContainEqual(expect.stringContaining('10000×100'));
  });

  it('bilinearly scales a 4×4 flattened preview into an 8×8 canvas', async () => {
    const pixels = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) pixels.set([x * 80, y * 80, 25, 255], (y * 4 + x) * 4);
    }
    const preview = encodeTilePng(pixels, { width: 4, height: 4, channels: 4 });
    const { doc, warnings } = await importCLIP(await createCspClip({ width: 8, height: 8, preview }));
    const scaled = doc.layers[0].pixels!;
    const pixel = (x: number, y: number) => [...scaled.subarray((y * 8 + x) * 4, (y * 8 + x) * 4 + 4)];
    expect(scaled).toHaveLength(8 * 8 * 4);
    expect(pixel(0, 0)).toEqual([0, 0, 25, 255]);
    expect(pixel(1, 2)).toEqual([20, 60, 25, 255]);
    expect(pixel(7, 7)).toEqual([240, 240, 25, 255]);
    expect(warnings).toContain('統合プレビュー画像（4×4）をキャンバスサイズに拡縮して読み込みました。');
  });

  it('scales a one-row preview without blending hidden RGB into visible pixels', async () => {
    const pixels = Uint8Array.from([255, 0, 0, 255, 0, 0, 255, 0]);
    const preview = encodeTilePng(pixels, { width: 2, height: 1, channels: 4 });
    const { doc } = await importCLIP(await createCspClip({ width: 4, height: 2, preview }));
    expect([...doc.layers[0].pixels!.subarray(4, 8)]).toEqual([255, 0, 0, 191]);
    expect(doc.layers[0].pixels!.subarray(0, 16)).toEqual(doc.layers[0].pixels!.subarray(16));
  });

  it('loads previews larger than the tile decoder’s 256 px limit', async () => {
    const pixels = new Uint8Array(300 * 300 * 4).fill(180);
    const preview = encodeTilePng(pixels, { width: 300, height: 300, channels: 4 });
    const { doc } = await importCLIP(await createCspClip({ width: 300, height: 300, preview }));
    expect(doc.layers[0].pixels).toEqual(new Uint8ClampedArray(pixels));
  });

  it.each([
    ['RGB', makePreviewPng(2, 8, [10, 20, 30, 40, 50, 60]), [10, 20, 30, 255, 40, 50, 60, 255]],
    ['grayscale', makePreviewPng(0, 8, [19, 123]), [19, 19, 19, 255, 123, 123, 123, 255]],
    ['grayscale with transparency', makePreviewPng(0, 4, [0x5f], [['tRNS', [0, 5]]]),
      [85, 85, 85, 0, 255, 255, 255, 255]],
    ['grayscale+alpha', makePreviewPng(4, 8, [19, 135, 123, 211]), [19, 19, 19, 135, 123, 123, 123, 211]],
    ['indexed with transparency', makePreviewPng(3, 1, [0x40], [
      ['PLTE', [1, 2, 3, 4, 5, 6]], ['tRNS', [170]],
    ]), [1, 2, 3, 170, 4, 5, 6, 255]],
  ] as const)('converts %s previews to RGBA', async (_, preview, expected) => {
    const { doc } = await importCLIP(await createCspClip({ height: 1, preview }));
    expect([...doc.layers[0].pixels!]).toEqual(expected);
  });

  it.each(['LayerName', 'Name'] as const)('reports detected layers and their %s values', async (nameColumn) => {
    const { doc, warnings } = await importCLIP(await createCspClip({ nameColumn, names: ['線画', '背景'] }));
    expect(doc.layers).toHaveLength(1);
    expect(warnings).toContain('元のCSPファイルでレイヤーを 2 件検出しました（線画、背景）。');
  });

  it('reports layer count when the name column is unrecognized', async () => {
    const { warnings } = await importCLIP(await createCspClip({ nameColumn: 'Other', names: ['線画'] }));
    expect(warnings).toContain('元のCSPファイルでレイヤーを 1 件検出しました。');
  });

  it.each([
    ['CanvasResolution', null, 72],
    ['CanvasResolution', -100, 72],
    ['CanvasResolution', Infinity, 72],
    ['Resolution', 125, 125],
    ['Dpi', 0.5, 1],
    ['Dpi', 4200, 2400],
  ] as const)('normalizes %s DPI of %s to %s', async (dpiColumn, dpi, expected) => {
    const { doc } = await importCLIP(await createCspClip({ dpiColumn, dpi }));
    expect(doc.dpi).toBe(expected);
  });

  it.each([
    ['corrupt', makePreviewPng(2, 8, [1, 2, 3, 4, 5, 6]).subarray(0, -1)],
    ['unsupported', makePreviewPng(6, 16, new Array(16).fill(0))],
  ] as const)('keeps a blank layer and warns about a %s preview PNG', async (_, preview) => {
    const { doc, warnings } = await importCLIP(await createCspClip({ preview }));
    expect(doc.layers[0].pixels).toEqual(new Uint8ClampedArray(16));
    expect(warnings).toContain('プレビューPNGが破損しているか、対応していない形式のため読み込めませんでした。');
  });

  it.each([
    ['A4 at 600 DPI', 4961, 7016],
    ['maximum square', 8192, 8192],
  ])('opens %s at its native size', async (_, width, height) => {
    const { doc } = await importCLIP(await createCspClip({ width, height, dpi: 600 }));
    expect(doc).toMatchObject({ width, height, dpi: 600 });
    expect(doc.layers[0].pixels).toHaveLength(width * height * 4);
  });

  it.each([
    [16_000, 8_000, 8192, 4096],
    [6071, 8598, 5784, 8192], // JIS B4 at 600 DPI
    [1_000_000_000, 500_000_000, 8192, 4096],
    [16_384, 2, 8192, 1], // Exceeds only the side limit.
  ])('scales %i×%i to %i×%i', async (width, height, scaledWidth, scaledHeight) => {
    const { doc, warnings } = await importCLIP(await createCspClip({ width, height, dpi: 600 }));
    expect(doc).toMatchObject({ width: scaledWidth, height: scaledHeight, dpi: 600 });
    expect(doc.layers[0].pixels).toHaveLength(scaledWidth * scaledHeight * 4);
    expect(warnings).toContainEqual(expect.stringContaining('上限を超えている'));
  });

  it.each([[null, null], [0, 0], [2, -3]])('uses a portrait preview with Canvas dimensions %s×%s', async (width, height) => {
    const pixels = Uint8Array.from({ length: 24 }, (_, index) => index + 10);
    const preview = encodeTilePng(pixels, { width: 2, height: 3, channels: 4 });
    const { doc } = await importCLIP(await createCspClip({ width, height, preview }));
    expect(doc).toMatchObject({ width: 2, height: 3, dpi: 350 });
    expect(doc.layers[0].pixels).toEqual(new Uint8ClampedArray(pixels));
  });

  it('uses the default canvas when dimensions and preview are unusable', async () => {
    const { doc } = await importCLIP(await createCspClip({ width: 0, height: 0, preview: Uint8Array.of(1) }));
    expect(doc).toMatchObject({ width: 1280, height: 720, dpi: 350 });
  });

  it.each([24n, 29n, 0xffff_ffff_ffff_ffffn])('extracts a CSFCHUNK database with header offset %s', async (offset) => {
    const pixels = Uint8Array.from([10, 20, 30, 40, 50, 60, 70, 255]);
    const preview = encodeTilePng(pixels, { width: 2, height: 1, channels: 4 });
    const container = wrapCspClip(await createCspClip({ height: 1, dpi: 600, preview }));
    new DataView(container).setBigUint64(16, offset);
    const { doc, warnings } = await importCLIP(container);
    expect(doc).toMatchObject({ width: 2, height: 1, dpi: 600 });
    expect(doc.layers[0].pixels).toEqual(new Uint8ClampedArray(pixels));
    expect(warnings).toContain('統合プレビュー画像を読み込みました。');
  });

  it.each(['overflowing chunk length', 'chunk outside declared size', 'invalid SQLite header'])(
    'rejects a CSFCHUNK with an %s', async (defect) => {
      const container = wrapCspClip(await createCspClip());
      const view = new DataView(container);
      const sqliteChunk = 43;
      if (defect === 'overflowing chunk length') view.setBigUint64(sqliteChunk + 8, 0xffff_ffff_ffff_ffffn);
      if (defect === 'chunk outside declared size') view.setBigUint64(8, BigInt(container.byteLength - 17));
      if (defect === 'invalid SQLite header') view.setUint8(sqliteChunk + 16, 0);
      const { warnings } = await importCLIP(container);
      expect(warnings).toContainEqual(expect.stringContaining('CSFCHUNK has no valid CHNKSQLi payload'));
    },
  );
});

async function createLegacyClipWithoutKindOrAdjustment(): Promise<ArrayBuffer> {
  const SQL = await initSqlJs({
    locateFile: () => path.join(process.cwd(), 'node_modules/sql.js/dist/sql-wasm.wasm'),
  });
  const db = new SQL.Database();
  try {
    db.run('CREATE TABLE hitpaint_meta (width INT, height INT, dpi REAL, name TEXT);');
    db.run(
      'CREATE TABLE hitpaint_layers (' +
        'idx INT, id TEXT, name TEXT, visible INT, opacity REAL, blend TEXT, ' +
        'clipping INT, locked INT, w INT, h INT, rgba BLOB, mask BLOB, children TEXT);',
    );
    db.run('INSERT INTO hitpaint_meta (width, height, dpi, name) VALUES (?, ?, ?, ?);', [
      2,
      1,
      144,
      'legacy',
    ]);
    db.run(
      'INSERT INTO hitpaint_layers ' +
        '(idx, id, name, visible, opacity, blend, clipping, locked, w, h, rgba, mask, children) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);',
      [
        0,
        'legacy-layer',
        'legacy raster',
        1,
        0.75,
        'screen',
        1,
        0,
        2,
        1,
        new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]),
        new Uint8Array([255, 128]),
        null,
      ],
    );
    const bytes = db.export();
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  } finally {
    db.close();
  }
}

async function createLegacyClipWithoutTextData(): Promise<ArrayBuffer> {
  const SQL = await initSqlJs({
    locateFile: () => path.join(process.cwd(), 'node_modules/sql.js/dist/sql-wasm.wasm'),
  });
  const db = new SQL.Database();
  try {
    db.run('CREATE TABLE hitpaint_meta (width INT, height INT, dpi REAL, name TEXT);');
    db.run(
      'CREATE TABLE hitpaint_layers (' +
        'idx INT, id TEXT, name TEXT, kind TEXT, visible INT, opacity REAL, blend TEXT, ' +
        'clipping INT, locked INT, w INT, h INT, rgba BLOB, mask BLOB, children TEXT, adjustment TEXT);',
    );
    db.run('INSERT INTO hitpaint_meta (width, height, dpi, name) VALUES (?, ?, ?, ?);', [
      2,
      2,
      72,
      'legacy textData',
    ]);
    db.run(
      'INSERT INTO hitpaint_layers ' +
        '(idx, id, name, kind, visible, opacity, blend, clipping, locked, w, h, rgba, mask, children, adjustment) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);',
      [
        0,
        'legacy-raster',
        'legacy raster',
        'raster',
        1,
        1,
        'normal',
        0,
        0,
        2,
        2,
        new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
        new Uint8Array(0),
        null,
        null,
      ],
    );
    db.run(
      'INSERT INTO hitpaint_layers ' +
        '(idx, id, name, kind, visible, opacity, blend, clipping, locked, w, h, rgba, mask, children, adjustment) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);',
      [
        1,
        'legacy-group',
        'legacy group',
        'group',
        1,
        1,
        'normal',
        0,
        0,
        2,
        2,
        new Uint8Array(0),
        new Uint8Array(0),
        JSON.stringify(['legacy-raster']),
        null,
      ],
    );
    const bytes = db.export();
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  } finally {
    db.close();
  }
}

async function createClipWithInvalidTextData(): Promise<ArrayBuffer> {
  const SQL = await initSqlJs({
    locateFile: () => path.join(process.cwd(), 'node_modules/sql.js/dist/sql-wasm.wasm'),
  });
  const db = new SQL.Database();
  try {
    db.run('CREATE TABLE hitpaint_meta (width INT, height INT, dpi REAL, name TEXT);');
    db.run(
      'CREATE TABLE hitpaint_layers (' +
        'idx INT, id TEXT, name TEXT, kind TEXT, visible INT, opacity REAL, blend TEXT, ' +
        'clipping INT, locked INT, w INT, h INT, rgba BLOB, mask BLOB, children TEXT, adjustment TEXT, textData TEXT);',
    );
    db.run('INSERT INTO hitpaint_meta (width, height, dpi, name) VALUES (?, ?, ?, ?);', [
      1,
      1,
      72,
      'invalid textData',
    ]);
    const insert =
      'INSERT INTO hitpaint_layers ' +
      '(idx, id, name, kind, visible, opacity, blend, clipping, locked, w, h, rgba, mask, children, adjustment, textData) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);';
    db.run(insert, [
      0,
      'bad-json',
      'bad json',
      'raster',
      1,
      1,
      'normal',
      0,
      0,
      1,
      1,
      new Uint8Array([0, 0, 0, 0]),
      new Uint8Array(0),
      null,
      null,
      '{bad json',
    ]);
    db.run(insert, [
      1,
      'bad-shape',
      'bad shape',
      'raster',
      1,
      1,
      'normal',
      0,
      0,
      1,
      1,
      new Uint8Array([0, 0, 0, 0]),
      new Uint8Array(0),
      null,
      null,
      JSON.stringify({ text: 'oops', x: 0, y: Number.POSITIVE_INFINITY, color: { r: 0, g: 0, b: 0, a: 255 } }),
    ]);
    const bytes = db.export();
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  } finally {
    db.close();
  }
}

describe('CLIP (.clip) round-trip', () => {
  it('exports a valid SQLite database and re-imports it losslessly', async () => {
    const doc = createDocument(12, 10, 'テスト', 96);

    // Paint a known pixel on the top (draw) layer so we can assert on it later.
    const draw = doc.layers[doc.layers.length - 1];
    expect(draw.pixels).toBeDefined();
    const pixels = draw.pixels!;
    // Pixel at (x=5, y=3) -> index (3*12 + 5) * 4.
    const idx = (3 * 12 + 5) * 4;
    pixels[idx] = 200;
    pixels[idx + 1] = 100;
    pixels[idx + 2] = 50;
    pixels[idx + 3] = 255;

    // --- export ---
    const buffer = await exportCLIP(doc);
    expect(buffer).toBeInstanceOf(ArrayBuffer);

    // First 16 bytes must be the SQLite 3 file header.
    const head = new Uint8Array(buffer.slice(0, 16));
    let magic = '';
    for (let i = 0; i < 16; i++) magic += String.fromCharCode(head[i]);
    expect(magic).toBe(SQLITE_MAGIC);

    // --- import ---
    const result = await importCLIP(buffer);
    expect(result.doc.width).toBe(12);
    expect(result.doc.height).toBe(10);
    expect(result.doc.name).toBe('テスト');
    expect(result.doc.dpi).toBe(96);

    // Layer count round-trips (background + draw).
    expect(result.doc.layers.length).toBe(doc.layers.length);

    // The known pixel survives the round-trip on the top layer.
    const importedDraw = result.doc.layers[result.doc.layers.length - 1];
    expect(importedDraw.pixels).toBeDefined();
    const ip = importedDraw.pixels!;
    expect(ip[idx]).toBe(200);
    expect(ip[idx + 1]).toBe(100);
    expect(ip[idx + 2]).toBe(50);
    expect(ip[idx + 3]).toBe(255);

    // Metadata round-trips on a layer.
    expect(importedDraw.name).toBe(draw.name);
    expect(importedDraw.blendMode).toBe(draw.blendMode);
  });

  it('round-trips non-default layer properties (visibility, opacity, blend, clipping)', async () => {
    const doc = createDocument(8, 8);
    const top = doc.layers[doc.layers.length - 1];
    top.visible = false;
    top.opacity = 0.42;
    top.blendMode = 'multiply';
    top.clipping = true;

    const buffer = await exportCLIP(doc);
    const result = await importCLIP(buffer);

    const importedTop = result.doc.layers[result.doc.layers.length - 1];
    expect(importedTop.visible).toBe(false);
    expect(importedTop.opacity).toBeCloseTo(0.42, 5);
    expect(importedTop.blendMode).toBe('multiply');
    expect(importedTop.clipping).toBe(true);
  });

  it('round-trips layer masks, missing masks, and group children', async () => {
    const doc = createDocument(3, 2);
    const background = doc.layers[0];
    const masked = doc.layers[1];
    masked.mask = new Uint8ClampedArray([0, 32, 64, 128, 192, 255]);

    const group = createGroupLayer('親グループ', [background.id, masked.id]);
    doc.layers.push(group);
    doc.activeLayerId = group.id;

    const buffer = await exportCLIP(doc);
    const result = await importCLIP(buffer);

    const importedBackground = result.doc.layers.find((layer) => layer.id === background.id);
    const importedMasked = result.doc.layers.find((layer) => layer.id === masked.id);
    const importedGroup = result.doc.layers.find((layer) => layer.id === group.id);

    expect(importedMasked?.mask).toBeDefined();
    expect(Array.from(importedMasked!.mask!)).toEqual(Array.from(masked.mask));
    expect(importedGroup?.children).toEqual([background.id, masked.id]);
    expect(importedBackground?.mask).toBeUndefined();
  });

  it('round-trips adjustment layer kind and settings', async () => {
    const doc = createDocument(4, 3);
    const adjustment = createAdjustmentLayer(
      'brightness-contrast',
      { brightness: 0.125, contrast: -0.5 },
      'tone tweak',
    );
    adjustment.opacity = 0.6;
    doc.layers.push(adjustment);
    doc.activeLayerId = adjustment.id;

    const buffer = await exportCLIP(doc);
    const result = await importCLIP(buffer);

    const importedAdjustment = result.doc.layers.find((layer) => layer.id === adjustment.id);
    expect(importedAdjustment?.kind).toBe('adjustment');
    expect(importedAdjustment?.adjustment?.type).toBe('brightness-contrast');
    expect(importedAdjustment?.adjustment?.opts).toEqual({ brightness: 0.125, contrast: -0.5 });
    expect(importedAdjustment?.adjustment?.opts?.brightness).toBeCloseTo(0.125, 5);
    expect(importedAdjustment?.adjustment?.opts?.contrast).toBeCloseTo(-0.5, 5);
    expect(importedAdjustment?.pixels).toBeUndefined();
  });

  it('round-trips editable text layer data', async () => {
    const doc = createDocument(16, 12);
    const textData = createTextLayerData({
      text: 'HIT',
      x: 3,
      y: 4,
      scale: 2.5,
      color: { r: 12, g: 34, b: 56, a: 200 },
    });
    const textLayer = createTextLayer(doc.width, doc.height, textData, 'editable text');
    doc.layers.push(textLayer);
    doc.activeLayerId = textLayer.id;

    const buffer = await exportCLIP(doc);

    const SQL = await initSqlJs({
      locateFile: () => path.join(process.cwd(), 'node_modules/sql.js/dist/sql-wasm.wasm'),
    });
    const db = new SQL.Database(new Uint8Array(buffer));
    try {
      const columns = db.exec('PRAGMA table_info(hitpaint_layers);');
      expect(columns[0].values.some((row) => row[1] === 'textData' && row[2] === 'TEXT')).toBe(true);
      const stmt = db.prepare('SELECT textData FROM hitpaint_layers WHERE id = ? LIMIT 1;');
      try {
        stmt.bind([textLayer.id]);
        expect(stmt.step()).toBe(true);
        const storedTextData = stmt.get()[0];
        expect(typeof storedTextData).toBe('string');
        expect(JSON.parse(storedTextData as string)).toEqual(textData);
      } finally {
        stmt.free();
      }
    } finally {
      db.close();
    }

    const result = await importCLIP(buffer);
    const importedTextLayer = result.doc.layers.find((layer) => layer.id === textLayer.id);
    expect(importedTextLayer?.textData?.text).toBe('HIT');
    expect(importedTextLayer?.textData?.x).toBe(3);
    expect(importedTextLayer?.textData?.y).toBe(4);
    expect(importedTextLayer?.textData?.scale).toBe(2.5);
    expect(importedTextLayer?.textData?.color).toEqual({ r: 12, g: 34, b: 56, a: 200 });
  });

  it('keeps textData undefined for non-text raster layers', async () => {
    const doc = createDocument(3, 3);
    const plain = createRasterLayer(doc.width, doc.height, 'plain raster');
    doc.layers.push(plain);

    const buffer = await exportCLIP(doc);
    const result = await importCLIP(buffer);

    const importedPlain = result.doc.layers.find((layer) => layer.id === plain.id);
    expect(importedPlain?.textData).toBeUndefined();
  });

  it('ignores invalid textData values without dropping layers', async () => {
    const buffer = await createClipWithInvalidTextData();
    const result = await importCLIP(buffer);

    expect(result.doc.layers).toHaveLength(2);
    expect(result.doc.layers[0].id).toBe('bad-json');
    expect(result.doc.layers[1].id).toBe('bad-shape');
    expect(result.doc.layers[0].textData).toBeUndefined();
    expect(result.doc.layers[1].textData).toBeUndefined();
  });

  it('imports legacy HIT Paint clips without a textData column', async () => {
    const buffer = await createLegacyClipWithoutTextData();
    const result = await importCLIP(buffer);

    expect(result.doc.layers).toHaveLength(2);
    expect(result.doc.layers[0].id).toBe('legacy-raster');
    expect(result.doc.layers[0].textData).toBeUndefined();
    expect(result.doc.layers[1].id).toBe('legacy-group');
    expect(result.doc.layers[1].children).toEqual(['legacy-raster']);
  });

  it('imports legacy HIT Paint clips without kind or adjustment columns', async () => {
    const buffer = await createLegacyClipWithoutKindOrAdjustment();
    const result = await importCLIP(buffer);

    expect(result.doc.width).toBe(2);
    expect(result.doc.height).toBe(1);
    expect(result.doc.dpi).toBe(144);
    expect(result.doc.layers).toHaveLength(1);
    expect(result.doc.layers[0].kind).toBe('raster');
    expect(result.doc.layers[0].blendMode).toBe('screen');
    expect(result.doc.layers[0].opacity).toBeCloseTo(0.75, 5);
    expect(result.doc.layers[0].clipping).toBe(true);
    expect(Array.from(result.doc.layers[0].pixels!)).toEqual([10, 20, 30, 40, 50, 60, 70, 80]);
    expect(Array.from(result.doc.layers[0].mask!)).toEqual([255, 128]);
  });

  it('returns a blank document with a warning for an unreadable file', async () => {
    const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
    const result = await importCLIP(garbage);
    expect(result.doc.layers.length).toBeGreaterThan(0);
    expect(result.warnings.length).toBeGreaterThan(0);
  });
});
