import { japaneseEqual, readJapanese, validJapanesePatch } from '../../domain/manga/japanese-options';
import type { Layer, LayerId, PaintDocument, RGBA, TextLayerData } from '../../types';
import { activeLayer } from '../../core/document';
import { createTextLayer, createShapeLayer, createVectorLayer } from '../../domain/layer-factories';
import { createTextLayerData, rasterizeTextLayer, updateTextLayerData } from '../../text/text-layer';
import { renderText } from '../../text';
import { cloneTextLayerData, clonePathInput } from '../layer-snapshots';
import { editableRasterLayer } from './layer-slice';
import { createShapeData, fitsShapeVertexBudget, rasterizeShape, updateShapeData, type ShapeData } from '../../vector/shape';
import {
  createVectorLayerData,
  rasterizeVectorLayer,
  updateVectorLayerData,
  type VectorLayerData,
  type VectorSubpath,
} from '../../vector/vector-layer';
import { pointsAlong } from '../../vector/path-measure';
import { strokeToOutline, type StrokeOutlineOptions as StrokeContourOptions } from '../../vector/stroke-outline';
import {
  applyMatrixToPath,
  rotatePath,
  skewPath,
  mirrorPath,
  type Mat2x3,
} from '../../vector/path-transform';
import { flattenPath, type PathPoint, type VectorPath } from '../../vector/path';

// ---------------------------------------------------------------------------
// Wave43 US-4504 — ベクター配線の純粋ヘルパ(副作用無し・決定論)
//
// 設計判断:
// - 等間隔配置/アウトライン化/パス変換の核ロジックを store のアクションから切り出し、
//   副作用(set/commitEdit)を持たない純粋関数として export する。jsdom では canvas API が
//   使えないため、これら純粋ヘルパだけを配列ロジックで検証できるようにする。
// - 各ヘルパは US-4501(path-measure)/US-4502(stroke-outline)/US-4503(path-transform)へ
//   薄く委譲し、戻り値が単体 export と完全一致することをテストで担保する。
// - Date.now()/Math.random() は一切使わない。
// ---------------------------------------------------------------------------

/** パスに沿って spacing 間隔の点列(各 angle 付き)を返す。US-4501 pointsAlong へ委譲。 */
export function pointsAlongPath(
  path: VectorPath,
  spacing: number,
  offset = 0,
): { x: number; y: number; angle: number }[] {
  return pointsAlong(path, spacing, offset);
}

/**
 * ベクターパスをアウトライン化し、塗り可能な閉 VectorPath を返す。
 * パスを flattenPath で折れ線化 → US-4502 strokeToOutline で外周リング点列を得て、
 * それを直線アンカーのみの closed=true な VectorPath に詰め直す(制御点なし)。
 * リングが 3 点未満(退化)なら null。
 */
export function strokeToOutlinePath(
  path: VectorPath,
  opts: StrokeContourOptions,
  steps?: number,
): VectorPath | null {
  const polyline = flattenPath(path, steps);
  const ring = strokeToOutline(polyline, opts);
  if (ring.length < 3) return null;
  const points: PathPoint[] = ring.map((p) => ({ x: p.x, y: p.y }));
  return { points, closed: true };
}

/**
 * 選択 subpath(既定は全 subpath)をアウトライン化した新しい VectorLayerData を返す。
 * 各 subpath の stroke.width をアウトライン太さに採用(無ければ既定 1)。
 * アウトラインは塗り(元 stroke 色 or 元 fill 色)付き subpath として追加する。
 * 元データは不変。退化 subpath はスキップ(元のまま保持)。
 */
export function outlineVectorData(
  data: VectorLayerData,
  opts?: { cap?: StrokeContourOptions['cap']; join?: StrokeContourOptions['join']; replace?: boolean },
): VectorLayerData {
  const cap = opts?.cap;
  const join = opts?.join;
  const replace = opts?.replace ?? false;
  const subpaths: VectorSubpath[] = [];
  for (const sub of data.subpaths) {
    const width = sub.stroke?.width ?? 1;
    const outline = strokeToOutlinePath(sub.path, { width, cap, join });
    if (!outline) {
      // 退化:元 subpath をそのまま残す。
      subpaths.push(sub);
      continue;
    }
    const fill = sub.stroke?.color ?? sub.fill ?? { r: 0, g: 0, b: 0, a: 255 };
    const outlineSub: VectorSubpath = { path: outline, fill, stroke: null };
    if (replace) {
      subpaths.push(outlineSub);
    } else {
      subpaths.push(sub, outlineSub);
    }
  }
  return updateVectorLayerData(data, { subpaths });
}

/** 全 subpath の path を f で写した新しい VectorLayerData を返す(不変)。 */
function mapVectorPaths(data: VectorLayerData, f: (path: VectorPath) => VectorPath): VectorLayerData {
  return updateVectorLayerData(data, { subpaths: data.subpaths.map((sub) => ({ ...sub, path: f(sub.path) })) });
}

/** 全 subpath に行列を適用した新しい VectorLayerData を返す(不変)。US-4503 applyMatrixToPath へ委譲。 */
export function transformVectorData(data: VectorLayerData, mat: Mat2x3): VectorLayerData {
  return mapVectorPaths(data, (path) => applyMatrixToPath(path, mat));
}

/** 全 subpath を中心(既定=各パス重心)周りで回転した VectorLayerData。US-4503 rotatePath へ委譲。 */
export function rotateVectorData(data: VectorLayerData, angle: number, cx?: number, cy?: number): VectorLayerData {
  return mapVectorPaths(data, (path) => rotatePath(path, angle, cx, cy));
}

/** 全 subpath を中心周りでスキューした VectorLayerData。US-4503 skewPath へ委譲。 */
export function skewVectorData(data: VectorLayerData, kx: number, ky: number, cx?: number, cy?: number): VectorLayerData {
  return mapVectorPaths(data, (path) => skewPath(path, kx, ky, cx, cy));
}

/** 全 subpath を軸に対し鏡映した VectorLayerData。US-4503 mirrorPath へ委譲。 */
export function mirrorVectorData(
  data: VectorLayerData,
  axis: 'x' | 'y',
  pivot?: { x: number; y: number },
): VectorLayerData {
  return mapVectorPaths(data, (path) => mirrorPath(path, axis, pivot));
}

function shapeOrVectorDataEquals(a: ShapeData | VectorLayerData, b: ShapeData | VectorLayerData): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * US-4604 純粋ヘルパ: 既存 TextLayerData にレイアウト系 patch(align/maxWidth/vertical/pathPoints)を
 * 適用した新しい TextLayerData を返す(副作用なし・決定論)。
 * - undefined の値は「クリア」として明示反映する(patch にキーが含まれていれば上書き)。
 * - 互いに排他なモードでも値はそのまま保持し、描画優先順位は rasterizeTextLayer 側に委ねる。
 */
export type TextLayoutPatch = Pick<TextLayerData, 'align' | 'maxWidth' | 'vertical' | 'pathPoints' | 'japaneseTypeset'>;

export function buildTextLayoutData(
  base: TextLayerData,
  patch: TextLayoutPatch,
): TextLayerData {
  const next = cloneTextLayerData(base);
  if (!validJapanesePatch(patch)) return next;
  if (Object.prototype.hasOwnProperty.call(patch, 'japaneseTypeset')) {
    const options = readJapanese(patch);
    if (options) next.japaneseTypeset = options;
    else delete next.japaneseTypeset;
  }
  if ('align' in patch) next.align = patch.align;
  if ('maxWidth' in patch) next.maxWidth = patch.maxWidth;
  if ('vertical' in patch) next.vertical = patch.vertical;
  if ('pathPoints' in patch) {
    next.pathPoints = patch.pathPoints === undefined ? undefined : clonePathInput(patch.pathPoints);
  }
  return next;
}

function textLayerDataEquals(a: TextLayerData, b: TextLayerData): boolean {
  return (
    japaneseEqual(a.japaneseTypeset, b.japaneseTypeset)
    && a.text === b.text
    && a.x === b.x
    && a.y === b.y
    && a.scale === b.scale
    && a.letterSpacing === b.letterSpacing
    && a.fontFamily === b.fontFamily
    && a.fontSize === b.fontSize
    && a.lineHeight === b.lineHeight
    && a.bold === b.bold
    && a.italic === b.italic
    && a.color.r === b.color.r
    && a.color.g === b.color.g
    && a.color.b === b.color.b
    && a.color.a === b.color.a
    // US-4604 拡張フィールドの一致も判定(JSON 比較で pathPoints/align/maxWidth/vertical を含める)。
    && a.align === b.align
    && a.maxWidth === b.maxWidth
    && a.vertical === b.vertical
    && JSON.stringify(a.pathPoints ?? null) === JSON.stringify(b.pathPoints ?? null)
  );
}

export interface EditableLayerSlice {
  createTextLayerAt: (x: number, y: number, text: string) => void;
  placeTextAt: (x: number, y: number, text: string) => void;
  updateActiveTextLayer: (patch: Partial<TextLayerData>) => void;
  /** US-4604: アクティブテキストの整列/最大幅/縦書き/パス追従を設定し commitEdit する。 */
  setActiveTextLayout: (
    patch: TextLayoutPatch,
  ) => void;
  addShapeLayer: (data?: Partial<ShapeData>) => void;
  addVectorLayer: (data?: Partial<VectorLayerData>) => void;
  updateActiveShapeLayer: (patch: Partial<ShapeData>) => void;
  updateActiveVectorLayer: (patch: Partial<VectorLayerData>) => void;
  /** アクティブベクターレイヤーの全 subpath をアウトライン化(塗り化)して commitEdit する。 */
  outlineActiveVectorLayer: (opts?: { cap?: StrokeContourOptions['cap']; join?: StrokeContourOptions['join']; replace?: boolean }) => void;
  /** アクティブベクターレイヤーへ回転/スキュー/鏡映を適用し commitEdit する。 */
  transformActiveVectorLayer: (op:
    | { kind: 'rotate'; angle: number; cx?: number; cy?: number }
    | { kind: 'skew'; kx: number; ky: number; cx?: number; cy?: number }
    | { kind: 'mirror'; axis: 'x' | 'y'; pivot?: { x: number; y: number } }
  ) => void;
  /** アクティブベクターレイヤーの最初の stroke subpath に沿った等間隔点列(angle 付き)を返す(副作用なし)。 */
  vectorPointsAlong: (spacing: number, offset?: number) => { x: number; y: number; angle: number }[];
}

type EditableLayerState = EditableLayerSlice & {
  doc: PaintDocument;
  primary: RGBA;
  commitEdit: (label: string, layerId: LayerId, before: Uint8ClampedArray) => void;
};
interface EditableLayerSliceDeps<State, Owner> {
  frameOwner: (state: State) => Owner | undefined;
  insertLayer: (label: string, layer: Layer, owner: Owner) => void;
  recordLayerEdit: (
    label: string,
    layerId: LayerId,
    before: {
      sourceDims?: { width: number; height: number };
      shapeData?: ShapeData;
      vectorData?: VectorLayerData;
      textData?: TextLayerData;
      pixels?: Uint8ClampedArray;
    },
    changed?: Pick<Layer, 'pixels' | 'textData' | 'shapeData' | 'vectorData'>,
    finishStroke?: boolean,
  ) => void;
  pixelsEqual: (a: Uint8ClampedArray | undefined, b: Uint8ClampedArray | undefined) => boolean;
}

export const createEditableLayerSlice = <State extends EditableLayerState, Owner>(
  get: () => State,
  deps: EditableLayerSliceDeps<State, Owner>,
): EditableLayerSlice => ({
  createTextLayerAt: (x, y, text) => {
    const state = get();
    const { doc, primary } = state;
    const owner = deps.frameOwner(state);
    if (!owner || text.length === 0) return;
    const data = createTextLayerData({ text, x, y, color: { ...primary }, scale: 2 });
    const layer = createTextLayer(doc.width, doc.height, data, 'テキスト');
    deps.insertLayer('テキストレイヤー作成', layer, owner);
  },
  placeTextAt: (x, y, text) => {
    const { doc, primary } = get();
    const layer = editableRasterLayer(doc);
    if (!layer?.visible) return;
    if (text.length === 0) return;

    const before = layer.pixels.slice();
    renderText(layer.pixels, doc.width, doc.height, {
      text,
      x,
      y,
      color: primary,
      scale: 2,
      mask: doc.selection?.mask ?? null,
    });

    if (!deps.pixelsEqual(before, layer.pixels)) {
      get().commitEdit('テキスト', layer.id, before);
    }
  },
  updateActiveTextLayer: (patch) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || !layer.textData || !validJapanesePatch(patch)) return;

    const textData = updateTextLayerData(layer.textData, patch);
    if ('scale' in patch && textData.scale !== layer.textData.scale) {
      // Imported PSD font size and leading describe the previous bitmap scale.
      if (!('fontSize' in patch)) delete textData.fontSize;
      if (!('lineHeight' in patch)) delete textData.lineHeight;
    }
    const pixels = rasterizeTextLayer(textData, doc.width, doc.height);
    if (textLayerDataEquals(layer.textData, textData) && deps.pixelsEqual(layer.pixels, pixels)) return;

    deps.recordLayerEdit('テキスト編集', layer.id, layer, { textData, pixels });
  },
  setActiveTextLayout: (patch) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || !layer.textData || !validJapanesePatch(patch)) return;

    // 純粋部分(TextLayerData 構築)を buildTextLayoutData に分離。
    const textData = buildTextLayoutData(layer.textData, patch);
    const pixels = rasterizeTextLayer(textData, doc.width, doc.height);
    if (textLayerDataEquals(layer.textData, textData) && deps.pixelsEqual(layer.pixels, pixels)) return;

    deps.recordLayerEdit('テキストレイアウト', layer.id, layer, { textData, pixels });
  },
  addShapeLayer: (data) => {
    const state = get();
    const { doc } = state;
    const owner = deps.frameOwner(state);
    if (!owner) return;
    const shapeData = createShapeData(data);
    if (!fitsShapeVertexBudget(shapeData, doc.height)) return;
    const layer = createShapeLayer(doc.width, doc.height, shapeData, 'シェイプ');
    deps.insertLayer('シェイプレイヤー作成', layer, owner);
  },
  addVectorLayer: (data) => {
    const state = get();
    const { doc } = state;
    const owner = deps.frameOwner(state);
    if (!owner) return;
    const vectorData = createVectorLayerData(data);
    const layer = createVectorLayer(doc.width, doc.height, vectorData, 'ベクター');
    deps.insertLayer('ベクターレイヤー作成', layer, owner);
  },
  updateActiveShapeLayer: (patch) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || !layer.shapeData) return;

    const shapeData = updateShapeData(layer.shapeData, patch);
    if (!fitsShapeVertexBudget(shapeData, doc.height)) return;
    const pixels = rasterizeShape(shapeData, doc.width, doc.height);
    if (shapeOrVectorDataEquals(layer.shapeData, shapeData) && deps.pixelsEqual(layer.pixels, pixels)) return;

    deps.recordLayerEdit('シェイプ編集', layer.id, layer, { shapeData, pixels });
  },
  updateActiveVectorLayer: (patch) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || !layer.vectorData) return;

    const vectorData = updateVectorLayerData(layer.vectorData, patch);
    const pixels = rasterizeVectorLayer(vectorData, doc.width, doc.height);
    if (shapeOrVectorDataEquals(layer.vectorData, vectorData) && deps.pixelsEqual(layer.pixels, pixels)) return;

    deps.recordLayerEdit('ベクター編集', layer.id, layer, { vectorData, pixels });
  },
  outlineActiveVectorLayer: (opts) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || !layer.vectorData) return;

    const vectorData = outlineVectorData(layer.vectorData, opts);
    const pixels = rasterizeVectorLayer(vectorData, doc.width, doc.height);
    if (shapeOrVectorDataEquals(layer.vectorData, vectorData) && deps.pixelsEqual(layer.pixels, pixels)) return;

    deps.recordLayerEdit('アウトライン化', layer.id, layer, { vectorData, pixels });
  },
  transformActiveVectorLayer: (op) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.pixels || !layer.vectorData) return;

    let vectorData: VectorLayerData;
    let label: string;
    if (op.kind === 'rotate') {
      vectorData = rotateVectorData(layer.vectorData, op.angle, op.cx, op.cy);
      label = 'ベクター回転';
    } else if (op.kind === 'skew') {
      vectorData = skewVectorData(layer.vectorData, op.kx, op.ky, op.cx, op.cy);
      label = 'ベクタースキュー';
    } else {
      vectorData = mirrorVectorData(layer.vectorData, op.axis, op.pivot);
      label = 'ベクター鏡映';
    }
    const pixels = rasterizeVectorLayer(vectorData, doc.width, doc.height);
    if (shapeOrVectorDataEquals(layer.vectorData, vectorData) && deps.pixelsEqual(layer.pixels, pixels)) return;

    deps.recordLayerEdit(label, layer.id, layer, { vectorData, pixels });
  },
  vectorPointsAlong: (spacing, offset) => {
    const { doc } = get();
    const layer = activeLayer(doc);
    if (!layer?.vectorData) return [];
    const sub = layer.vectorData.subpaths.find((s) => s.stroke) ?? layer.vectorData.subpaths[0];
    if (!sub) return [];
    return pointsAlongPath(sub.path, spacing, offset);
  },
});
