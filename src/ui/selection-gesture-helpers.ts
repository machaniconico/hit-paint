import { useEffect, useRef } from 'react';
import type { Selection, SelectionToolOptions } from '../types';
import { selectionCombineMode } from '../state/slices/selection-slice';

type Point = { x: number; y: number };
type Keys = { shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean };

export function gestureMode(e: Keys, options: SelectionToolOptions) {
  return e.shiftKey || e.altKey ? selectionCombineMode(e) : options.mode;
}

export function movesBoundary(e: Keys, p: Point, sel: Selection | null, o: SelectionToolOptions) {
  if (!sel || o.mode !== 'replace' || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return false;
  const x = Math.floor(p.x), y = Math.floor(p.y);
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < sel.width && y < sel.height &&
    sel.mask[y * sel.width + x] > 0;
  // An exact hit on the outline starts a new marquee. A point strictly
  // inside a selected pixel, including a single-pixel selection, can move it.
  return inside(x, y) && (p.x !== x || inside(x-1, y)) && (p.y !== y || inside(x, y-1));
}

export function useDragSpace(active: () => boolean) {
  const space = useRef(false);
  const current = useRef(active);
  current.current = active;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== ' ' && e.code !== 'Space') return;
      space.current = e.type === 'keydown' && current.current();
      if (space.current) e.preventDefault();
    };
    const reset = () => { space.current = false; };
    window.addEventListener('keydown', key);
    window.addEventListener('keyup', key);
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('keyup', key);
      window.removeEventListener('blur', reset);
    };
  }, []);
  return space;
}

// Modifiers held on pointerdown combine masks. Newly pressed keys change
// geometry. Keep the unconstrained anchor separate from the preview corners.
export function marqueeDrag(p: Point, down: Keys, o: SelectionToolOptions) {
  let x = p.x, y = p.y, last = p;
  let shift = down.shiftKey, alt = down.altKey;
  return (point: Point, keys: Keys, space: boolean) => {
    if (space) {
      x += point.x - last.x;
      y += point.y - last.y;
    }
    last = point;
    shift &&= keys.shiftKey;
    alt &&= keys.altKey;
    const center = keys.altKey && !alt;
    const square = keys.shiftKey && !shift;
    let w = Math.abs(point.x - x), h = Math.abs(point.y - y);
    if (o.marqueeStyle === 'fixed-size') {
      w = o.fixedWidth / (center ? 2 : 1);
      h = o.fixedHeight / (center ? 2 : 1);
    } else if (square || o.marqueeStyle === 'fixed-ratio') {
      const ratio = square ? 1 : o.ratioWidth / o.ratioHeight;
      w = Math.max(w, h * ratio);
      h = w / ratio;
    }
    if (point.x < x) w = -w;
    if (point.y < y) h = -h;
    return { startX: center ? x-w : x, startY: center ? y-h : y, lastX: x+w, lastY: y+h };
  };
}
