/**
 * レイヤー変換の対象判定。メニュー(FileMenus)とレイヤードック(LayerControls)が
 * 変換本体を読み込まずに使うため、依存を持たない小さなモジュールに置く。
 */
import type { Layer, PaintDocument } from '../types';

export type ConvertDirection = 'rasterize' | 'trace';

export function convertDirection(layer: Layer | undefined): ConvertDirection | null {
  if (layer?.kind !== 'raster') return null;
  if (layer.vectorData) return 'rasterize';
  return layer.pixels && !layer.shapeData && !layer.textData ? 'trace' : null;
}

export function canConvertLayer(layer: Layer | undefined): boolean {
  return !layer?.locked && convertDirection(layer) !== null;
}

interface ConvertState {
  doc: PaintDocument;
  pageSession: number;
  timeline: { frames: readonly { id: string }[]; currentIndex: number };
}

/**
 * 開始時点の文書・ページ・フレーム・元レイヤー。待ちをはさむ変換は実行直前にこれと照合する。
 * ダイアログは React.lazy の読み込みを待つので、押した瞬間に取って渡す(開いた時点では遅い)。
 */
export function captureConvertTarget(state: ConvertState, layerId: string | null) {
  const layer = state.doc.layers.find((l) => l.id === layerId);
  if (!layer) return null;
  return {
    docId: state.doc.id,
    pageSession: state.pageSession,
    frameId: state.timeline.frames[state.timeline.currentIndex]?.id,
    layer,
    pixels: layer.pixels,
  };
}

export type ConvertTarget = NonNullable<ReturnType<typeof captureConvertTarget>>;

/** 対象が開始時点と同じなら null、違えば理由。同じ ID の別レイヤーは画素バッファの同一性で見分ける。 */
export function convertTargetProblem(
  target: ConvertTarget,
  state: ConvertState,
): string | null {
  if (state.doc.id !== target.docId || state.pageSession !== target.pageSession) return 'ページが切り替わりました。';
  if (state.timeline.frames[state.timeline.currentIndex]?.id !== target.frameId) return 'フレームが切り替わりました。';
  const now = captureConvertTarget(state, target.layer.id);
  if (!now) return '元のレイヤーが見つかりません。';
  const same = target.pixels ? now.pixels === target.pixels : now.layer === target.layer;
  return same ? null : '元のレイヤーが変更されました。';
}
