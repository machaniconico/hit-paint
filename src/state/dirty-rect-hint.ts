import type { LayerId, PaintDocument } from '../types';
import type { PaintRect } from '../types/watercolor';

export type DirtyRect = PaintRect & { tiles?: PaintRect[] };
type DirtyRectHint = { rev: number; docId: string; layerId: LayerId; rect: DirtyRect };

let hint: DirtyRectHint | null = null;

export function setDirtyRectHint(next: DirtyRectHint | null): void {
  hint = next;
}

export function getDirtyRectHint(rev: number, doc: PaintDocument): DirtyRect | null {
  return hint && hint.rev === rev && hint.docId === doc.id && hint.layerId === doc.activeLayerId
    ? hint.rect : null;
}
