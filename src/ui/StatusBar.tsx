/**
 * 下部ステータスバー。必要な値だけをプリミティブで購読し、ストローク中は再レンダーしない。
 * カーソル座標はポインタ移動ごとに ref 経由で textContent を直接書き換える。
 */
import { useEffect, useRef } from 'react';
import { useStore } from '../state/store';
import { screenToDoc } from './screen-to-doc';
import { TOOL_GROUPS } from './Toolbar';
import type { ToolId } from '../types';

const NO_COORDS = 'X: ---  Y: ---';
/** Canvas のホイール拡縮と同じ範囲(store は倍率を制限しない)。 */
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 32;

const finiteOr = (value: number | undefined, fallback: number) =>
  value !== undefined && Number.isFinite(value) ? value : fallback;
const isZoom = (value: number) => Number.isFinite(value) && value > 0;

const SELECT_HINT = 'Shift: 追加 / Alt: 除外 / Shift+Alt: 交差';
const PAN_HINT = 'Shift+ドラッグ: 表示移動';
const SELECTION_TOOLS: readonly ToolId[] = ['select-rect', 'select-ellipse', 'select-lasso', 'select-polygon', 'select-magnetic', 'quick-select', 'select-row', 'select-col', 'magic-wand'];
/** App がポインタを横取りする、または Shift+ドラッグで動かないツール。実在しない操作は案内しない。 */
const NO_PAN_HINT: readonly ToolId[] = ['gradient', 'pen', 'text'];
const FIT_MARGIN = 16;
const ROTATE_STEP = Math.PI / 12;

/**
 * ステージ中央のドキュメント座標を動かさずに倍率・回転を変える。
 * 壊れた view(zoom が非正・非有限など)からでも NaN を store へ渡さない。未計測のステージでは何も書かない。
 */
export function viewAroundCenter(
  next: { zoom?: number; rotation?: number },
  anchor?: { x: number; y: number },
  allowSubMinZoom = false,
): void {
  const { viewport, setViewport } = useStore.getState();
  const stage = document.querySelector('.stage');
  const sw = stage?.clientWidth ?? 0;
  const sh = stage?.clientHeight ?? 0;
  if (!(sw > 0 && sh > 0)) return;
  const cx = sw / 2;
  const cy = sh / 2;
  const usable = isZoom(viewport.zoom);
  const current = {
    zoom: usable ? viewport.zoom : 1,
    rotation: finiteOr(viewport.rotation, 0),
    panX: finiteOr(viewport.panX, 0),
    panY: finiteOr(viewport.panY, 0),
  };
  const requested = next.zoom ?? current.zoom;
  const minZoom = allowSubMinZoom ? 0 : Math.min(MIN_ZOOM, current.zoom);
  const zoom = isZoom(requested) ? Math.min(MAX_ZOOM, Math.max(minZoom, requested)) : 1;
  const rotation = finiteOr(next.rotation, current.rotation);
  const p = anchor ?? screenToDoc(cx, cy, current);
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const panX = cx - (p.x * cos - p.y * sin) * zoom;
  const panY = cy - (p.x * sin + p.y * cos) * zoom;
  // 倍率が壊れていて anchor も無い場合は中心を復元できないので、原点へ戻す(fit は anchor を渡して中央揃えで直接計算する)。
  const keepCentre = (usable || anchor !== undefined) && Number.isFinite(panX) && Number.isFinite(panY);
  setViewport({ zoom, rotation, panX: keepCentre ? panX : 0, panY: keepCentre ? panY : 0 });
}

/** 回転を保ったまま文書全体を 16px の余白つきでステージ中央へ収める。未計測のステージでは何も書かない。 */
function fitToView(): void {
  const { doc, viewport } = useStore.getState();
  const stage = document.querySelector('.stage');
  const sw = stage?.clientWidth ?? 0;
  const sh = stage?.clientHeight ?? 0;
  if (!(sw > 0 && sh > 0)) return;
  const rotation = finiteOr(viewport.rotation, 0);
  const cos = Math.abs(Math.cos(rotation));
  const sin = Math.abs(Math.sin(rotation));
  const boundsW = doc.width * cos + doc.height * sin;
  const boundsH = doc.width * sin + doc.height * cos;
  const fit = Math.min((sw - FIT_MARGIN * 2) / boundsW, (sh - FIT_MARGIN * 2) / boundsH);
  viewAroundCenter({ zoom: isZoom(fit) ? fit : MIN_ZOOM, rotation }, { x: doc.width / 2, y: doc.height / 2 }, true);
}

export function StatusBar() {
  const tool = useStore((s) => s.tool);
  const layerName = useStore((s) => s.doc.layers.find((l) => l.id === s.doc.activeLayerId)?.name);
  const maskEditMode = useStore((s) => s.maskEditMode);
  const hasSelection = useStore((s) => Boolean(s.doc.selection));
  const width = useStore((s) => s.doc.width);
  const height = useStore((s) => s.doc.height);
  const zoom = useStore((s) => s.viewport.zoom);
  const rotation = useStore((s) => s.viewport.rotation);
  const coords = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const show = (text: string) => {
      if (coords.current) coords.current.textContent = text;
    };
    const onMove = (e: PointerEvent) => {
      const stage = e.target instanceof Element ? e.target.closest('.stage') : null;
      if (!stage) return show(NO_COORDS);
      const rect = stage.getBoundingClientRect();
      const p = screenToDoc(e.clientX - rect.left, e.clientY - rect.top, useStore.getState().viewport);
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return show(NO_COORDS);
      show(`X: ${Math.floor(p.x)}  Y: ${Math.floor(p.y)}`);
    };
    const onOut = (e: PointerEvent) => {
      if (!e.relatedTarget) show(NO_COORDS);
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerout', onOut, true);
    return () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerout', onOut, true);
    };
  }, []);

  const toolLabel = TOOL_GROUPS.flat().find((t) => t.id === tool)?.label ?? tool;
  // MAX_VALUE 級でも Infinity / NaN を出さないよう、角度は atan2 で [-π, π] に正規化し、倍率はクランプする。
  // 表示も ±15° 回転もこの正規化値を基準にする(剰余だと巨大値で誤差が出て +15° が正確にならない)。
  const finiteRotation = finiteOr(rotation, 0);
  const rad = Math.atan2(Math.sin(finiteRotation), Math.cos(finiteRotation));
  const rawDegrees = ((Math.round((rad * 180) / Math.PI) % 360) + 360) % 360;
  const degrees = Number.isFinite(rawDegrees) ? rawDegrees : 0;
  const safeZoom = isZoom(zoom) ? Math.min(MAX_ZOOM, zoom) : 1;
  const percent = Math.round(safeZoom * 100);
  const atMin = isZoom(zoom) && zoom <= MIN_ZOOM;
  const atMax = isZoom(zoom) && zoom >= MAX_ZOOM;
  const quick = useStore(s => s.quickMaskMode);
  const hint = SELECTION_TOOLS.includes(tool) ? SELECT_HINT : NO_PAN_HINT.includes(tool) ? '' : PAN_HINT;

  return (
    <footer className="statusbar" aria-label="ステータスバー">
      <div className="status-left">
        <span className="status-tool">{toolLabel}</span>
        <span className="status-layer" title={layerName}>{layerName}</span>
        <span className="status-hint">{hint}</span>
        {quick && <span className="status-pill warn" role="status">クイックマスク</span>}
        {!quick && maskEditMode && <span className="status-pill warn" role="status">MASK編集中</span>}
        {hasSelection && <span className="status-pill">選択範囲あり</span>}
      </div>
      <div className="status-center tabular-nums">
        <span ref={coords} className="status-coords">{NO_COORDS}</span>
        <span>{width}×{height} px</span>
      </div>
      <div className="status-right tabular-nums">
        <button type="button" aria-label="縮小" title="縮小" disabled={atMin} onClick={() => viewAroundCenter({ zoom: zoom / 1.25 })}>−</button>
        <button type="button" className="status-zoom" aria-label={`表示倍率 ${percent}%、100%に戻す`} title="100%表示"
          onClick={() => viewAroundCenter({ zoom: 1 })}>{percent}%</button>
        <button type="button" aria-label="拡大" title="拡大" disabled={atMax} onClick={() => viewAroundCenter({ zoom: zoom * 1.25 })}>＋</button>
        <button type="button" aria-label="全体表示" title="全体表示" onClick={fitToView}>全体</button>
        <button type="button" aria-label="左に15°回転" title="左に15°回転"
          onClick={() => viewAroundCenter({ rotation: rad - ROTATE_STEP })}>↺</button>
        <button type="button" className="status-rotation" aria-label={`回転 ${degrees}°、0°に戻す`} title="回転リセット"
          onClick={() => viewAroundCenter({ rotation: 0 })}>{degrees}°</button>
        <button type="button" aria-label="右に15°回転" title="右に15°回転"
          onClick={() => viewAroundCenter({ rotation: rad + ROTATE_STEP })}>↻</button>
      </div>
    </footer>
  );
}
