import type { Layer, Selection } from '../types';
import type { AppState } from './app-state';

function valueChanged(before: unknown, after: unknown): boolean {
  return before !== after && !Object.is(before, after);
}

function fieldsChanged<T>(before: T | null, after: T | null, fields: readonly (keyof T)[]): boolean {
  return before !== after && (!before || !after || fields.some((field) => valueChanged(before[field], after[field])));
}

export function selectionChanged(before: Selection | null, after: Selection | null): boolean {
  return fieldsChanged(before, after, ['mask', 'width', 'height']);
}

function orderChanged<T>(
  before: readonly T[] | undefined,
  after: readonly T[] | undefined,
  equal: (a: T, b: T) => boolean = Object.is,
): boolean {
  return before !== after && (
    !before || !after || before.length !== after.length || before.some((item, index) => !equal(item, after[index]))
  );
}

const sameId = (before: { id: string }, after: { id: string }) => before.id === after.id;

function sameLayer(before: Layer, after: Layer): boolean {
  return !fieldsChanged(before, after, ['id', 'kind', 'name', 'visible', 'opacity', 'blendMode', 'locked', 'clipping']) &&
    Boolean(before.mask) === Boolean(after.mask) && !orderChanged(before.children, after.children);
}

export function structureChanged(before: AppState, after: AppState): boolean {
  const { doc, project, timeline } = before;
  const { doc: nextDoc, project: nextProject, timeline: nextTimeline } = after;
  // Shared references let previews skip metadata scans, including the layer list.
  return valueChanged(before.pageSession, after.pageSession) ||
    fieldsChanged(doc, nextDoc, ['id', 'width', 'height', 'activeLayerId']) ||
    orderChanged(doc.layers, nextDoc.layers, sameLayer) ||
    fieldsChanged(project, nextProject, ['id', 'activePageId']) ||
    orderChanged(project.pages, nextProject.pages, sameId) ||
    valueChanged(timeline.currentIndex, nextTimeline.currentIndex) ||
    orderChanged(timeline.frames, nextTimeline.frames, sameId);
}
