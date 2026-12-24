/**
 * ツールバー / ツール設定 / インスペクタ / EX ドックの幅の範囲・クランプ・永続化。
 * 保存するのはユーザーが変えたパネルだけ。未指定のパネルは CSS の既定幅のまま。
 */
export type PanelId = 'toolbar' | 'left' | 'right' | 'ex';
export type PanelWidths = Partial<Record<PanelId, number>>;

export const PANEL_LIMITS: Record<PanelId, { readonly def: number; readonly min: number; readonly max: number }> = {
  toolbar: { def: 52, min: 52, max: 200 },
  left: { def: 248, min: 200, max: 420 },
  right: { def: 276, min: 200, max: 520 },
  ex: { def: 268, min: 220, max: 480 },
};
/** ドラッグや画面縮小の後も .stage に残す最小幅。 */
export const STAGE_MIN_WIDTH = 240;
/** この幅以上でツールアイコンを複数列に折り返す。 */
export const TOOLBAR_WIDE_WIDTH = 88;
export const PANEL_STORAGE_KEY = 'hitpaint.panelWidths.v1';

const PANEL_IDS = Object.keys(PANEL_LIMITS) as PanelId[];
/** 画面が狭いときに縮める順。 */
const SHRINK_ORDER: readonly PanelId[] = ['ex', 'right', 'left', 'toolbar'];

/** 広げたツールバーの列数(1〜4)。1 列 = ボタン 36px + 間隔 2px、左右余白 12px。 */
export function toolbarColumns(width: number): number {
  return Math.max(1, Math.min(4, Math.floor((width - 12) / 38)));
}

/** 保存値を読む。不正 JSON・数値以外・範囲外は黙って捨てる(= 既定幅)。 */
export function loadPanelWidths(): PanelWidths {
  const widths: PanelWidths = {};
  try {
    const data: unknown = JSON.parse(localStorage.getItem(PANEL_STORAGE_KEY) ?? 'null');
    if (typeof data !== 'object' || data === null) return widths;
    for (const id of PANEL_IDS) {
      const value = (data as Record<string, unknown>)[id];
      const { min, max } = PANEL_LIMITS[id];
      if (typeof value === 'number' && value >= min && value <= max) widths[id] = value;
    }
  } catch {
    // localStorage が使えない・壊れている場合は既定幅。
  }
  return widths;
}

export function savePanelWidths(widths: PanelWidths): void {
  try {
    localStorage.setItem(PANEL_STORAGE_KEY, JSON.stringify(widths));
  } catch {
    // 容量超過・プライベートモード。今のセッションの幅はそのまま使える。
  }
}

export const PANEL_RESET_EVENT = 'hitpaint:reset-panel-widths';

/** 全パネルを既定幅へ戻す。表示中の幅は読込済みのスプリッターがイベントを受けて更新する。 */
export function resetAllPanelWidths(): void {
  savePanelWidths({});
  window.dispatchEvent(new Event(PANEL_RESET_EVENT));
}

/** others(他の表示中パネルの幅の合計)とステージ最小幅を引いた上限。下限は割らない。 */
export function maxPanelWidth(id: PanelId, viewport: number, others: number, stageMin = STAGE_MIN_WIDTH): number {
  const { min, max } = PANEL_LIMITS[id];
  return Math.max(min, Math.min(max, viewport - stageMin - others));
}

/**
 * 表示中の幅を決める。ステージ最小幅を割る分は、ユーザーが広げたパネルを下限まで縮める。
 * 保存値は書き換えないので、画面が広がれば元の幅に戻る。
 */
export function fitPanelWidths(
  preferred: PanelWidths,
  viewport: number,
  visible: readonly PanelId[],
  stageMin = STAGE_MIN_WIDTH,
): Record<PanelId, number> {
  const widths = {} as Record<PanelId, number>;
  for (const id of PANEL_IDS) widths[id] = preferred[id] ?? PANEL_LIMITS[id].def;
  let excess = visible.reduce((sum, id) => sum + widths[id], stageMin - viewport);
  for (const id of SHRINK_ORDER) {
    if (excess <= 0) break;
    if (preferred[id] === undefined || !visible.includes(id)) continue;
    const cut = Math.min(excess, widths[id] - PANEL_LIMITS[id].min);
    widths[id] -= cut;
    excess -= cut;
  }
  return widths;
}
