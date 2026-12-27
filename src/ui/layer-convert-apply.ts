/**
 * レイヤー変換の実行。変換結果は元レイヤーの直上へ履歴付きの既存アクションで作る。
 * 呼び出し側が例外を通知する。
 */
import { useStore } from '../state/store';
import type { Layer, PaintDocument } from '../types';
import {
  rasterizeVectorToPixels, traceRasterToVector,
  type RasterToVectorOptions, type RasterToVectorResult,
} from '../vector/layer-convert';
import { addBesideActive } from './add-beside-active';
import { applyLayerOrder, layerOrder } from './layer-groups';
import {
  convertDirection, convertTargetProblem, type ConvertDirection, type ConvertTarget,
} from './layer-convert-kind';

type PixelLayer = Layer & { pixels: Uint8ClampedArray };

/** 用紙寸法と一致する現在の画素。レイヤー効果などの画素編集はここにしか無い。 */
export function currentPixels(layer: Layer, width: number, height: number): Uint8ClampedArray | null {
  return layer.pixels?.length === width * height * 4 ? layer.pixels : null;
}

/**
 * 実行直前の再検証。ダイアログ表示中の削除・切替・種類の変化で壊さない。
 * target(押した時点の対象)があれば、同じ ID の別文書・別ページ・別フレームでは何も作らず断る。
 */
function sourceLayer(id: string, direction: ConvertDirection, target?: ConvertTarget): Layer {
  const state = useStore.getState();
  const problem = target && (target.layer.id === id ? convertTargetProblem(target, state) : '元のレイヤーが違います。');
  if (problem) throw new Error(problem);
  const { doc } = state;
  const layer = doc.layers.find((l) => l.id === id);
  if (!layer) throw new Error('元のレイヤーが見つかりません。');
  if (convertDirection(layer) !== direction) throw new Error('元のレイヤーの種類が変わりました。');
  if (layer.locked) throw new Error('元のレイヤーがロックされています。');
  return layer;
}

/**
 * レイヤーが描かれる並び(コンポジタの 1 段分)。フォルダー内は children の順、最上位は
 * doc.layers の平らな並び(フォルダーの子も含む。最上位ではそれらを描かずに飛ばす)。
 */
function compositeFrame(doc: PaintDocument, id: string): { layers: Layer[]; skipped: Set<string> } {
  const group = doc.layers.find((l) => l.kind === 'group' && l.children?.includes(id));
  if (group) {
    const byId = new Map(doc.layers.map((l) => [l.id, l]));
    return { layers: (group.children ?? []).flatMap((child) => byId.get(child) ?? []), skipped: new Set() };
  }
  return { layers: doc.layers, skipped: new Set(doc.layers.flatMap((l) => (l.kind === 'group' && l.children) || [])) };
}

/**
 * クリッピングの土台。compositor.ts の findClipMask と同じ規則で、同じ並びを下へたどり
 * 最初の「クリッピングでなく画素を持つ」レイヤーを返す。表示/非表示や種類は問わないので、
 * 画素の無いフォルダー・調整レイヤーは通り抜け、非表示のレイヤーも土台になる。
 */
export function clippingBaseIndex(layers: readonly Layer[], index: number): number {
  for (let k = index - 1; k >= 0; k--) {
    if (!layers[k].clipping && layers[k].pixels) return k;
  }
  return -1;
}

/** 並び frame の中で、id のレイヤーを土台にしているクリッピングレイヤー(下から順)。 */
function clippedOn({ layers, skipped }: ReturnType<typeof compositeFrame>, id: string): Layer[] {
  const at = layers.findIndex((l) => l.id === id);
  return layers.filter((l, k) => l.clipping && !skipped.has(l.id) && clippingBaseIndex(layers, k) === at);
}

/**
 * 全クリッピングレイヤーの土台(最上位の走査と各フォルダー内の走査、何段の入れ子でも)を並べた文字列。
 * skip のレイヤー自身の行は除く(変換結果がクリッピングでも、既存の土台だけを比べる)。
 */
function clipBases(doc: PaintDocument, skip: string): string {
  const byId = new Map(doc.layers.map((l) => [l.id, l]));
  const frames = [compositeFrame(doc, ''), ...doc.layers.flatMap((g) => (g.kind === 'group'
    ? [{ layers: (g.children ?? []).flatMap((id) => byId.get(id) ?? []), skipped: new Set<string>() }] : []))];
  return frames.flatMap(({ layers, skipped }) => layers.flatMap((l, k) => (l.clipping && l.id !== skip && !skipped.has(l.id)
    ? `${l.id}>${layers[clippingBaseIndex(layers, k)]?.id}` : []))).join();
}

/** id のレイヤーを anchor と同じ並び(フォルダーなら children、最上位なら配列)の直上/直下へ移し、平らな並びを作り直す。 */
function placeAt(doc: PaintDocument, anchor: string, below: boolean, id: string): PaintDocument {
  const put = (ids: string[]) => {
    const out = ids.filter((x) => x !== id);
    out.splice(out.indexOf(anchor) + (below ? 0 : 1), 0, id);
    return out;
  };
  const byId = new Map(doc.layers.map((l) => [l.id, l]));
  const group = doc.layers.find((l) => l.kind === 'group' && l.children?.includes(anchor));
  const layers = group
    ? doc.layers.map((l) => (l === group ? { ...l, children: put(l.children!) } : l))
    : put(doc.layers.map((l) => l.id)).map((x) => byId.get(x)!);
  return { ...doc, layers: [...new Set(layerOrder(layers).rows.map((row) => row.layer))] };
}

/**
 * 元を残す時に変換レイヤーを置く場所。候補位置へ仮に置いた文書で、既存の全クリッピングの土台が
 * 変換前と一致する最初の候補を選ぶ。候補は順に、元を土台にするクリッピングの一番上の直上(同じ並び)、
 * 元の直下、最上位で元を土台にするクリッピングの一番上の直上。元がクリッピングなら最初の候補は元の直上。
 */
function insertionSpot(source: Layer): { anchor: string; below: boolean } {
  const { doc } = useStore.getState();
  const want = clipBases(doc, '');
  // 仮のレイヤー。元と同じクリッピングで、画素を持つ(土台になりうる)。
  const probe = { ...source, id: '\0', pixels: new Uint8ClampedArray(0) };
  const probed = { ...doc, layers: [...doc.layers, probe] };
  const spot = [
    { anchor: clippedOn(compositeFrame(doc, source.id), source.id).pop()?.id ?? source.id, below: false },
    { anchor: source.id, below: true },
    { anchor: clippedOn(compositeFrame(doc, ''), source.id).pop()?.id ?? source.id, below: false },
  ].find(({ anchor, below }) => clipBases(placeAt(probed, anchor, below, probe.id), probe.id) === want);
  if (!spot) throw new Error('クリッピング先を変えずに置ける場所がありません。');
  return spot;
}

/**
 * 途中で失敗したら withRollback が doc と履歴(Undo/Redo の両スタック)を開始前へ戻す。
 * Undo でたどる・removeLayer で消す方式では、Redo や断られた Undo で作りかけが戻ってしまう。
 */
function placeBeside(
  source: Layer,
  keepSource: boolean,
  suffix: string,
  add: () => void,
  fill: (added: PixelLayer) => void,
): void {
  useStore.withRollback(() => {
    const before = new Set(useStore.getState().doc.layers.map((l) => l.id));
    const want = clipBases(useStore.getState().doc, '');
    const { anchor, below } = keepSource ? insertionSpot(source) : { anchor: source.id, below: false };
    useStore.getState().selectLayer(anchor);
    addBesideActive(add);
    const { doc } = useStore.getState();
    const added = doc.layers.find((l) => l.id === doc.activeLayerId);
    if (!added?.pixels || before.has(added.id)) throw new Error('レイヤーを追加できませんでした。');
    if (keepSource) applyLayerOrder(placeAt(doc, anchor, below, added.id));
    fill(added as PixelLayer);
    const { name, opacity, blendMode, clipping, visible, mask } = source;
    useStore.getState().setLayerProps(added.id, {
      name: keepSource ? `${name}（${suffix}）` : name,
      opacity, blendMode, clipping, visible,
      ...(mask && { mask: mask.slice() }),
    });
    // 実際の配置(clipping 反映後)でも土台が一つも変わっていないこと。変わっていれば作りかけごと戻す。
    if (keepSource && clipBases(useStore.getState().doc, added.id) !== want) throw new Error('クリッピング先が変わるため変換できません。');
    // removeLayer は最後の 1 枚を消さない。
    if (!keepSource) useStore.getState().removeLayer(source.id);
  });
}

export function rasterizeLayer(sourceId: string, keepSource: boolean, target?: ConvertTarget): void {
  const source = sourceLayer(sourceId, 'rasterize', target);
  const { width, height } = useStore.getState().doc;
  // 画素が使える時は見た目をそのまま写す。欠損・寸法不一致の時だけベクターから描き直す。
  const pixels = currentPixels(source, width, height)?.slice()
    ?? rasterizeVectorToPixels(source.vectorData!, width, height);
  if (pixels.length !== width * height * 4) throw new Error('この画像サイズは変換できません。');
  placeBeside(source, keepSource, 'ラスター', () => useStore.getState().addLayer(), (added) => {
    const blank = added.pixels.slice();
    added.pixels.set(pixels);
    useStore.getState().commitEdit('レイヤーをラスタライズ', added.id, blank);
  });
}

export function traceLayer(
  sourceId: string,
  options: RasterToVectorOptions,
  keepSource: boolean,
  target?: ConvertTarget,
): RasterToVectorResult {
  const source = sourceLayer(sourceId, 'trace', target);
  const { width, height } = useStore.getState().doc;
  const pixels = currentPixels(source, width, height);
  if (!pixels) throw new Error('元のレイヤーの画素が用紙サイズと一致しません。');
  const result = traceRasterToVector(pixels, width, height, options);
  if (!result.pathCount) {
    throw new Error('線や塗りが見つかりません。しきい値を上げるか、「白い背景を無視」を切り替えてください。');
  }
  placeBeside(source, keepSource, 'ベクター', () => useStore.getState().addVectorLayer(), () => {
    useStore.getState().updateActiveVectorLayer({ subpaths: result.vectorData.subpaths });
  });
  return result;
}
