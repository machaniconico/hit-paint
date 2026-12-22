import { activeLayer } from '../core/document';
import { compositeAuto } from '../core/gpu-compositor';
import { useStore } from '../state/store';
import { singleColMask, singleRowMask, type Point } from '../tools/marquee';
import { featherSelection, type SelectionCombineMode } from '../tools/selection-core';
import { PolygonalLasso } from '../tools/polygonal-lasso';
import { MagneticLasso } from '../tools/magnetic-lasso';
import { QuickSelect } from '../tools/quick-select';

export function createSelectionSession(redraw: () => void) {
  let path: PolygonalLasso | undefined;
  let brush: QuickSelect | undefined;
  let mode: SelectionCombineMode;
  let pointer: number | undefined;
  function cancel() {
    path = undefined;
    brush = undefined;
    pointer = undefined;
    redraw();
  }

  function commit() {
    const { doc, selectionOptions: o, setSelection } = useStore.getState();
    const selection = brush?.finish(o.feather, o.antiAlias) ?? path?.close(doc.width, doc.height, o);
    if (selection) setSelection(selection, mode);
    cancel();
  }

  return {
    cancel,
    down(p: Point, id: number, combine: SelectionCombineMode, shift: boolean) {
      const { tool, doc, selectionOptions: o, viewport, setSelection } = useStore.getState();
      const { width, height } = doc;
      if (tool === 'select-row' || tool === 'select-col') {
        const mask = tool === 'select-row' ? singleRowMask(width, height, p.y) : singleColMask(width, height, p.x);
        const sel = { width, height, mask };
        setSelection(o.feather ? featherSelection(sel, o.feather) : sel, combine);
        return;
      }
      if (brush) return;
      if (!path) {
        mode = combine;
        if (tool === 'select-polygon') path = new PolygonalLasso();
        else {
          const pixels = o.wandSampleAllLayers ? compositeAuto(doc).data : activeLayer(doc)?.pixels;
          if (!pixels) return;
          if (tool === 'quick-select') {
            pointer = id;
            brush = new QuickSelect(pixels, width, height, o.quickSize / 2);
            brush.drag(p);
            redraw();
            return;
          }
          path = new MagneticLasso(pixels, width, height, o.magneticWidth, o.magneticContrast, o.magneticInterval);
        }
      }
      if (path.click(p, shift, 5 / viewport.zoom)) commit();
      else redraw();
    },
    move(p: Point, id: number, shift: boolean) {
      if (brush && pointer === id) brush.drag(p);
      path?.move(p, shift);
      redraw();
    },
    up(p: Point, id: number) {
      if (brush && pointer === id) {
        brush.drag(p);
        commit();
      }
    },
    key(key: string) {
      if (key === 'Escape') cancel();
      else if (path && key === 'Enter') commit();
      else if (path && (key === 'Backspace' || key === 'Delete')) {
        path.undo();
        if (!path.vertices.length) cancel();
        else redraw();
      }
    },
    get active() { return !!path || !!brush; },
    get brush() { return brush; },
    draw(ctx: CanvasRenderingContext2D, zoom: number) {
      if (!path?.vertices.length) return;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(path.vertices[0].x, path.vertices[0].y);
      for (const p of path.vertices) ctx.lineTo(p.x, p.y);
      if (path.cursor) ctx.lineTo(path.cursor.x, path.cursor.y);
      ctx.lineWidth = 3 / zoom;
      ctx.strokeStyle = '#16181c';
      ctx.stroke();
      ctx.lineWidth = 1 / zoom;
      ctx.strokeStyle = '#fff';
      ctx.stroke();
      ctx.fillStyle = '#4c9eff';
      const r = 2.5 / zoom;
      for (const p of path.vertices) ctx.fillRect(p.x-r, p.y-r, r*2, r*2);
      ctx.restore();
    },
  };
}
