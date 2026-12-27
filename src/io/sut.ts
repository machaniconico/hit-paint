/**
 * CLIP STUDIO subtool (.sut) import helpers.
 *
 * A .sut file is a SQLite database. CLIP STUDIO's full schema is proprietary,
 * so this module reads the stable scalar brush settings we can map into HIT
 * Paint's BrushSettings and preserves the scalar values in `raw`.
 */

import type { Database, SqlValue } from 'sql.js';

import type { BrushSettings } from '../types';
import { getSQL } from './sqlite';

export interface SutBrush {
  name: string;
  toolType: number | null;
  version: number | null;
  size: number;
  opacity: number;
  flow: number;
  hardness: number;
  interval: number;
  antiAlias: number;
  rotation: number;
  useSpray: boolean;
  spraySize: number;
  sprayDensity: number;
  useWaterColor: boolean;
  waterColorAmount?: number;
  waterColorDensity?: number;
  waterColorStretch?: number;
  useIn: boolean;
  inLength: number;
  useOut: boolean;
  outLength: number;
  raw: Record<string, number | string | null>;
}

interface ColumnInfo {
  name: string;
  type: string;
}

const VARIANT_COLUMNS = [
  'Opacity',
  'AntiAlias',
  'CompositeMode',
  'BrushSize',
  'BrushSizeUnit',
  'BrushFlow',
  'BrushHardness',
  'BrushInterval',
  'BrushThickness',
  'BrushRotation',
  'BrushUseSpray',
  'BrushSpraySize',
  'BrushSprayDensity',
  'BrushUseWaterColor',
  'BrushPaintAmount',
  'BrushWaterColorAmount',
  'BrushPaintDensity',
  'BrushWaterColorDensity',
  'BrushColorStretch',
  'BrushUseIn',
  'BrushInLength',
  'BrushUseOut',
  'BrushOutLength',
  'BrushContinuousPlot',
  'BrushQuality',
  'UseDualBrush',
] as const;

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function listColumns(db: Database, table: string): ColumnInfo[] {
  try {
    const res = db.exec(`PRAGMA table_info(${quoteIdentifier(table)});`);
    if (res.length === 0) return [];
    const columns: ColumnInfo[] = [];
    for (const row of res[0].values) {
      const name = row[1];
      const type = row[2];
      if (typeof name === 'string') {
        columns.push({ name, type: typeof type === 'string' ? type : '' });
      }
    }
    return columns;
  } catch {
    return [];
  }
}

function isBlobColumn(column: ColumnInfo): boolean {
  return column.type.toUpperCase().includes('BLOB');
}

function isRawValue(value: SqlValue): value is number | string | null {
  return value === null || typeof value === 'number' || typeof value === 'string';
}

function readFirstScalarRow(
  db: Database,
  table: string,
  requestedColumns?: readonly string[],
): Record<string, number | string | null> {
  const tableColumns = listColumns(db, table);
  if (tableColumns.length === 0) return {};

  const allowed = requestedColumns ? new Set(requestedColumns) : null;
  const columns = tableColumns.filter((column) => {
    if (isBlobColumn(column)) return false;
    if (column.name.endsWith('Effector')) return false;
    return allowed ? allowed.has(column.name) : true;
  });
  if (columns.length === 0) return {};

  try {
    const select = columns.map((column) => quoteIdentifier(column.name)).join(', ');
    const res = db.exec(`SELECT ${select} FROM ${quoteIdentifier(table)} LIMIT 1;`);
    if (res.length === 0 || res[0].values.length === 0) return {};

    const row = res[0].values[0];
    const values: Record<string, number | string | null> = {};
    for (let i = 0; i < columns.length; i++) {
      const value = row[i];
      if (isRawValue(value)) {
        values[columns[i].name] = value;
      }
    }
    return values;
  } catch {
    return {};
  }
}

function toNumber(value: number | string | null | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function numberOrDefault(
  row: Record<string, number | string | null>,
  column: string,
  fallback: number,
): number {
  return toNumber(row[column]) ?? fallback;
}

function nullableNumber(row: Record<string, number | string | null>, column: string): number | null {
  return toNumber(row[column]);
}

function firstClampedHundred(
  row: Record<string, number | string | null>,
  columns: readonly string[],
): number | undefined {
  for (const column of columns) {
    const value = toNumber(row[column]);
    if (value !== null) return clamp(value, 0, 100);
  }
  return undefined;
}

function clampedHundred(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? clamp(value, 0, 100) : undefined;
}

function booleanOrDefault(
  row: Record<string, number | string | null>,
  column: string,
  fallback: boolean,
): boolean {
  const value = row[column];
  if (typeof value === 'number' && Number.isFinite(value)) return value !== 0;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed !== 0;
    return value.length > 0;
  }
  return fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export async function parseSutBrush(bytes: Uint8Array): Promise<SutBrush> {
  const SQL = await getSQL();
  const db: Database = new SQL.Database(bytes);

  try {
    const manager = readFirstScalarRow(db, 'Manager', ['ToolType', 'Version']);
    const node = readFirstScalarRow(db, 'Node', ['NodeName']);
    const variant = readFirstScalarRow(db, 'Variant', VARIANT_COLUMNS);
    const raw: Record<string, number | string | null> = {
      ...manager,
      ...node,
      ...variant,
    };
    const useWaterColor = booleanOrDefault(variant, 'BrushUseWaterColor', false);

    return {
      name: typeof node.NodeName === 'string' ? node.NodeName : '',
      toolType: nullableNumber(manager, 'ToolType'),
      version: nullableNumber(manager, 'Version'),
      size: numberOrDefault(variant, 'BrushSize', 1),
      opacity: numberOrDefault(variant, 'Opacity', 100),
      flow: numberOrDefault(variant, 'BrushFlow', 100),
      hardness: numberOrDefault(variant, 'BrushHardness', 100),
      interval: numberOrDefault(variant, 'BrushInterval', 10),
      antiAlias: numberOrDefault(variant, 'AntiAlias', 0),
      rotation: numberOrDefault(variant, 'BrushRotation', 0),
      useSpray: booleanOrDefault(variant, 'BrushUseSpray', false),
      spraySize: numberOrDefault(variant, 'BrushSpraySize', 0),
      sprayDensity: numberOrDefault(variant, 'BrushSprayDensity', 0),
      useWaterColor,
      waterColorAmount: useWaterColor ? firstClampedHundred(variant, ['BrushPaintAmount', 'BrushWaterColorAmount']) : undefined,
      waterColorDensity: useWaterColor ? firstClampedHundred(variant, ['BrushPaintDensity', 'BrushWaterColorDensity']) : undefined,
      waterColorStretch: useWaterColor ? firstClampedHundred(variant, ['BrushColorStretch']) : undefined,
      useIn: booleanOrDefault(variant, 'BrushUseIn', false),
      inLength: numberOrDefault(variant, 'BrushInLength', 0),
      useOut: booleanOrDefault(variant, 'BrushUseOut', false),
      outLength: numberOrDefault(variant, 'BrushOutLength', 0),
      raw,
    };
  } finally {
    db.close();
  }
}

export function sutToBrushSettings(brush: SutBrush): BrushSettings {
  const size = Math.max(1, brush.size);
  const settings: BrushSettings = {
    shape: brush.antiAlias > 0 ? 'soft' : 'pixel',
    size,
    opacity: clamp(brush.opacity / 100, 0, 1),
    flow: clamp(brush.flow / 100, 0, 1),
    hardness: clamp(brush.hardness / 100, 0, 1),
    spacing: Math.max(0.01, brush.interval / 100),
    pressureSize: true,
    pressureOpacity: true,
  };

  // --- Wave37: tip 描き味の任意フィールド(意味がある時だけ付与し後方互換を保つ) ---

  // BrushRotation は CLIP 上の度数表記とみなしラジアンへ変換する。
  // 0(既定)のときは undefined のまま残し、従来挙動と区別しない。
  if (brush.rotation !== 0 && Number.isFinite(brush.rotation)) {
    settings.tipAngle = (brush.rotation * Math.PI) / 180;
  }

  // tipFollowStroke(進行方向追従)は CLIP のスカラー設定からは確実に判別
  // できないため、ここでは付与しない(既定 false 扱い。将来拡張で判別予定)。

  // spraySize<=0 のスプレーは散布半径ゼロで意味を持たないため、
  // 「意味がある時のみ付与」の方針に合わせて両フィールドとも未設定のまま残す(US-4002)。
  if (brush.useSpray && brush.spraySize > 0) {
    // BrushSpraySize の単位は不定(粒子径 or 散布幅らしき値が混在)なので、
    // 散布半径として「ブラシ径の 2 倍まで」を上限に px へそのまま写像する。
    // ブラシ径を大きく超える散布は HIT Paint 側では破綻しやすいための保守的上限。
    settings.tipScatter = clamp(brush.spraySize, 0, size * 2);

    // BrushSprayDensity も単位不定(粒子数 or % らしき値)。1 打点あたりの
    // スタンプ数として 2..16 へ丸める。下限が 2 なのはエンジン側の散布条件が
    // 「tipScatter>0 かつ density>1」であり、1 に丸めると spray ON の .sut でも
    // 散布が一切効かなくなるため(US-4002)。16 はスタンプ連打コストの実用上限。
    settings.tipScatterDensity = Math.max(2, Math.min(16, Math.round(brush.sprayDensity)));
  }

  // --- Stroke taper: BrushUseIn/Out が有効かつ長さが正の有限値のときだけ付与 ---
  // 単位は不定だが、HIT Paint 側では document px として扱う前提でそのまま写像する。
  // 無効側は 0(従来はテーパー無し)。両側とも無効なら taper 自体を付けず、
  // 既存 .sut の出力オブジェクトを完全に後方互換に保つ。
  const taperInLength =
    brush.useIn && Number.isFinite(brush.inLength) && brush.inLength > 0
      ? brush.inLength
      : 0;
  const taperOutLength =
    brush.useOut && Number.isFinite(brush.outLength) && brush.outLength > 0
      ? brush.outLength
      : 0;
  if (taperInLength > 0 || taperOutLength > 0) {
    settings.taper = { inLength: taperInLength, outLength: taperOutLength };
  }

  const wet = brush.useWaterColor === true;
  if (wet) settings.waterColor = true;
  settings.waterColorAmount = wet ? clampedHundred(brush.waterColorAmount) : undefined;
  settings.waterColorDensity = wet ? clampedHundred(brush.waterColorDensity) : undefined;
  settings.waterColorStretch = wet ? clampedHundred(brush.waterColorStretch) : undefined;
  return settings;
}

export interface SutBrushReadOptions {
  decodeTip?: (
    png: Uint8Array,
  ) => Promise<{ data: Uint8ClampedArray; width: number; height: number } | null>;
  /** Prepare a private multiresolution snapshot when a tip is decoded. */
  tipMinification?: 'mip';
}

export async function readSutBrushSettings(bytes: Uint8Array, opts?: SutBrushReadOptions) {
  const mode = opts?.tipMinification;
  if (mode !== undefined && mode !== 'mip') {
    throw new RangeError('Unknown tip minification mode');
  }

  const sut = await parseSutBrush(bytes);
  const settings = sutToBrushSettings(sut);

  if (opts?.decodeTip) {
    try {
      const { extractPngFromBlob, pngRgbaToTipAlpha } = await import('./sut-tip');
      const png = extractPngFromBlob(bytes);
      if (png) {
        const decoded = await opts.decodeTip(png);
        if (decoded && mode === 'mip') {
          const { createMipTip, validateTipDimensions } = await import('../engine/tip-mip-chain');
          const { width, height, data } = decoded;
          validateTipDimensions(width, height, data.length, 4);
          settings.tip = createMipTip(pngRgbaToTipAlpha(data, width, height));
        } else if (decoded && decoded.width > 0 && decoded.height > 0) {
          settings.tip = pngRgbaToTipAlpha(decoded.data, decoded.width, decoded.height);
        }
      }
    } catch (error) {
      if (mode === 'mip') throw error;
      // Keep the untextured brush when optional legacy tip decoding fails.
    }
  }

  // 筆圧カーブを抽出。選択ロジック(厳密 Effector 抽出 + 従来署名走査への
  // フォールバック、偽陽性/恒等カーブのガード)は selectBrushPressureCurves に
  // 集約されている(US-4003/US-4004)。
  // normalize:true で、厳密 Effector 経路は (x,y) ペアを等間隔再サンプルした
  // 正規化カーブを返す(US-4101/US-4104)。x が非一様なカーブで形状を歪めない。
  // フォールバック経路(findPressureCurves)は normalize に依らず挙動不変なので、
  // Effector を持たない従来 .sut(=実サンプルの大半)ではバイト同一を維持する。
  try {
    const { selectBrushPressureCurves } = await import('./sut-pressure');
    const curves = selectBrushPressureCurves(bytes, { normalize: true });
    if (curves.length >= 2) {
      settings.pressureSizeCurve = curves[0];
      settings.pressureFlowCurve = curves[1];
    } else if (curves.length === 1) {
      settings.pressureSizeCurve = curves[0];
    }
  } catch {
    // カーブ抽出失敗は無視。
  }
  return { settings, name: sut.name };
}
