import { copyTextData } from './japanese-options';
/**
 * Wave 2: CLIP STUDIO PAINT EX Story Editor (ストーリーエディター).
 * Extracts text and balloon layers across every page of a PaintBook for unified script editing,
 * batch search-and-replace, and immutable page update.
 */
import type { Layer, PaintBook } from '../../types';

export interface StoryEntry {
  readonly pageId: string;
  readonly pageIndex: number;
  readonly pageName: string;
  readonly layerId: string;
  readonly layerName: string;
  readonly text: string;
  readonly kind: 'text' | 'balloon';
  readonly vertical: boolean;
  readonly verticalValue?: boolean;
  readonly fontFamily?: string;
}

export function extractStoryEntries(book: PaintBook): StoryEntry[] {
  const entries: StoryEntry[] = [];
  for (let pi = 0; pi < book.pages.length; pi += 1) {
    const page = book.pages[pi];
    for (const layer of page.layers) {
      const data = layer.balloonData ?? layer.textData;
      if (!data) continue;
      entries.push({
        pageId: page.id,
        pageIndex: pi,
        pageName: page.name,
        layerId: layer.id,
        layerName: layer.name,
        text: data.text,
        kind: layer.balloonData ? 'balloon' : 'text',
        fontFamily: data.fontFamily,
        verticalValue: data.vertical,
        vertical: Boolean(data.vertical),
      });
    }
  }
  return entries;
}

export function storyEntryValues(entry: StoryEntry) {
  return { kind: entry.kind, text: entry.text, vertical: entry.verticalValue, fontFamily: entry.fontFamily };
}

type StoryValues = ReturnType<typeof storyEntryValues>;
export function sameStoryEntryValues(a: StoryValues, b: StoryValues) {
  return a.kind === b.kind && a.text === b.text && a.vertical === b.vertical && a.fontFamily === b.fontFamily;
}

export interface StoryEditPatch {
  readonly pageId: string;
  readonly layerId: string;
  readonly text?: string;
  readonly vertical?: boolean;
  readonly fontFamily?: string | null;
}

export const storyEntryKey = (pageId: string, layerId: string): string => JSON.stringify([pageId, layerId]);

type StoryRasterizer = (layer: Layer, width: number, height: number) => Uint8ClampedArray;

/**
 * Apply one or more story text edits across pages immutably.
 * Returns the updated PaintBook and the count of modified text layers.
 */
export function applyStoryEdits(
  book: PaintBook,
  edits: readonly StoryEditPatch[],
  rasterize?: StoryRasterizer,
): { book: PaintBook; updatedCount: number } {
  if (edits.length === 0) return { book, updatedCount: 0 };
  const editMap = new Map<string, StoryEditPatch>();
  for (const edit of edits) editMap.set(storyEntryKey(edit.pageId, edit.layerId), edit);

  let updatedCount = 0;
  const pages = book.pages.map((page) => {
    let pageChanged = false;
    const layers = page.layers.map((layer) => {
      const data = layer.balloonData ?? layer.textData;
      if (!data) return layer;
      const patch = editMap.get(storyEntryKey(page.id, layer.id));
      if (!patch) return layer;
      const text = patch.text ?? data.text;
      const vertical = patch.vertical ?? data.vertical;
      const fontFamily = patch.fontFamily === null
        ? (layer.balloonData ? 'sans-serif' : undefined)
        : patch.fontFamily?.trim() ? patch.fontFamily : data.fontFamily;
      if (data.text === text && data.vertical === vertical && data.fontFamily === fontFamily) return layer;
      pageChanged = true;
      updatedCount += 1;
      const updated: Layer = { ...layer };
      if (layer.balloonData) {
        updated.balloonData = { ...layer.balloonData, text, vertical: vertical ?? false, fontFamily: fontFamily ?? 'sans-serif' };
      } else if (layer.textData) {
        updated.textData = copyTextData(layer.textData, {
          text,
          ...(vertical !== data.vertical && { vertical }),
          ...(fontFamily !== data.fontFamily && { fontFamily }),
        });
      }
      if (rasterize) updated.pixels = rasterize(updated, page.width, page.height);
      return updated;
    });
    return pageChanged ? { ...page, layers } : page;
  });

  return {
    book: updatedCount > 0 ? { ...book, pages } : book,
    updatedCount,
  };
}

/**
 * Batch search-and-replace across all pages in the book (Story Editor 一括置換).
 */
export function replaceStoryText(
  book: PaintBook,
  search: string,
  replacement: string,
  rasterize?: StoryRasterizer,
): { book: PaintBook; updatedCount: number } {
  if (!search) return { book, updatedCount: 0 };
  const entries = extractStoryEntries(book);
  const patches: StoryEditPatch[] = [];
  for (const e of entries) {
    if (e.text.includes(search)) {
      patches.push({
        pageId: e.pageId,
        layerId: e.layerId,
        text: e.text.split(search).join(replacement),
      });
    }
  }
  return applyStoryEdits(book, patches, rasterize);
}

export function applyStoryFontFamily(book: PaintBook, family: string | null, rasterize?: StoryRasterizer) {
  const patches = extractStoryEntries(book).map(({ pageId, layerId }) => ({ pageId, layerId, fontFamily: family }));
  return applyStoryEdits(book, patches, rasterize);
}
