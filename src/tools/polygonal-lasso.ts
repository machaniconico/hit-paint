import { polygonMask, type Point } from './marquee';
import type { SelectionToolOptions } from '../types';
import { lassoSelection, featherSelection } from './selection-core';

export const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

export function snapAngle(origin: Point, point: Point): Point {
  const step = Math.PI / 4;
  const angle = Math.round(Math.atan2(point.y - origin.y, point.x - origin.x) / step) * step;
  const r = distance(origin, point);
  return { x: origin.x + r * Math.cos(angle), y: origin.y + r * Math.sin(angle) };
}

export class PolygonalLasso {
  readonly vertices: Point[] = [];
  cursor?: Point;

  move(point: Point, shift = false) {
    const last = this.vertices[this.vertices.length - 1];
    this.cursor = shift && last ? snapAngle(last, point) : point;
  }

  click(point: Point, shift = false, closeRadius = 0) {
    if (this.vertices.length >= 3 && distance(point, this.vertices[0]) <= closeRadius) return true;
    this.move(point, shift);
    const last = this.vertices[this.vertices.length - 1];
    if (!last || distance(last, this.cursor!) > .01) this.vertices.push(this.cursor!);
    return false;
  }

  undo() {
    this.vertices.pop();
    this.cursor = undefined;
  }

  close(width: number, height: number, options: Pick<SelectionToolOptions, 'antiAlias' | 'feather'>) {
    if (this.vertices.length < 3) return null;
    if (options.antiAlias) return { width, height, mask: polygonMask(width, height, this.vertices, options) };
    const sel = lassoSelection(width, height, this.vertices);
    return options.feather ? featherSelection(sel, options.feather) : sel;
  }
}
