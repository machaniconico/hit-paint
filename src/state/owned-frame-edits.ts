import { japaneseEqual } from '../domain/manga/japanese-options';
import type { AppState, LayerEditDataSnapshot } from './app-state';
import type { DirtyRect } from './dirty-rect-hint';
import { createRasterLayer, findLayer, layerIndex } from '../core/document';
import { HISTORY_CONFLICT, SOURCE_DIMS_DECLINED, HistoryPublication } from '../core/history';
import { markPixelsChanged } from '../core/pixel-revisions';
import type { TextLayerData } from '../text/text-layer';
import type { Layer, LayerId, PaintBook, PaintDocument } from '../types';
import {
  cloneLayerSnapshot, cloneShapeData, cloneTextLayerData, cloneVectorLayerData,
  layerContentEquals, pixelsEqual, validActiveLayerId, withLayerPatch,
} from './layer-snapshots';
import {
  sameDimensions, type FrameOwner, type GetAppState, type MaskViews, type PageHistory, type SetAppState,
  type StoreStage,
} from './state-publication';

function cloneBalloonData(data: Layer['balloonData']): Layer['balloonData'] {
  return data && {
    ...data,
    tails: data.tails.map((tail) => ({ ...tail })),
    fillColor: { ...data.fillColor },
    strokeColor: { ...data.strokeColor },
  };
}

interface FrameChange {
  layers: Layer[];
  activeLayerId?: LayerId | null;
  project?: PaintBook;
  stage?: Pick<StoreStage, 'commit' | 'dirtyRect'>;
}

interface LayerSnapshot {
  layer: Layer;
  blankPixelLength?: number;
}

function hasInk(pixels: Uint8ClampedArray): boolean {
  for (let i = 0; i < pixels.length; i++) if (pixels[i] !== 0) return true;
  return false;
}

function captureLayer(layer: Layer, knownBlank = false): LayerSnapshot {
  const { pixels } = layer;
  if (layer.kind === 'raster' && pixels && (knownBlank || !hasInk(pixels))) {
    return { layer: cloneLayerSnapshot({ ...layer, pixels: undefined }), blankPixelLength: pixels.length };
  }
  return { layer: cloneLayerSnapshot(layer) };
}

function restoreLayer({ layer, blankPixelLength }: LayerSnapshot): Layer {
  const restored = cloneLayerSnapshot(layer);
  if (blankPixelLength !== undefined) restored.pixels = new Uint8ClampedArray(blankPixelLength);
  return restored;
}

function matchesLayer(layer: Layer, { layer: saved, blankPixelLength }: LayerSnapshot): boolean {
  if (blankPixelLength === undefined) return layerContentEquals(layer, saved);
  return layer.pixels?.length === blankPixelLength && !hasInk(layer.pixels)
    && layerContentEquals({ ...layer, pixels: undefined }, saved);
}

export function createOwnedFrameEdits(
  getPublishedState: GetAppState,
  getHistory: () => PageHistory,
  frameOwner: (state: AppState) => FrameOwner | undefined,
  setWithStrokeRecovery: (set: SetAppState, patch: Partial<AppState>, stage?: StoreStage) => void,
  maskViews: MaskViews,
) {
  // Keep missing (-1) and duplicated (-2) IDs distinct for replay preconditions.
  function uniqueOwnerIndex(items: { id: string }[], id: string): number {
    const index = items.findIndex((item) => item.id === id);
    return items.some((item, i) => i > index && item.id === id) ? -2 : index;
  }

  function resolveOwnedFrame(state: AppState, owner: FrameOwner) {
    const { doc, timeline } = state;
    if (getHistory() !== owner.pageHistory || doc.id !== owner.pageId) return HISTORY_CONFLICT;
    const index = uniqueOwnerIndex(timeline.frames, owner.frameId);
    if (index < 0) return HISTORY_CONFLICT;
    if (!sameDimensions(doc, owner) || (owner.space && owner.space !== getHistory().space)) return SOURCE_DIMS_DECLINED;
    const active = index === timeline.currentIndex;
    return { index, active, layers: active ? doc.layers : timeline.frames[index].layers };
  }

  function prepareHistoryPublication(
    set: SetAppState,
    pageHistory: PageHistory,
    patch: Partial<AppState>,
    stage?: StoreStage,
  ): HistoryPublication {
    const state = getPublishedState();
    return new HistoryPublication(() => {
      setWithStrokeRecovery(set, patch, { ...stage, pageHistory });
    }, () => getPublishedState() !== state);
  }

  function prepareOwnedFrame(
    get: GetAppState,
    set: SetAppState,
    owner: FrameOwner,
    prepare: (layers: Layer[], doc: PaintDocument, active: boolean) => FrameChange | null | typeof HISTORY_CONFLICT,
  ): HistoryPublication | typeof HISTORY_CONFLICT | typeof SOURCE_DIMS_DECLINED {
    const state = get();
    const target = resolveOwnedFrame(state, owner);
    if (typeof target !== 'object') return target;
    const change = prepare(target.layers, state.doc, target.active);
    if (change === HISTORY_CONFLICT) return HISTORY_CONFLICT;
    const historyNotice = target.active ? null : { pageId: owner.pageId, frameId: owner.frameId };
    const patch: Partial<AppState> = { rev: state.rev + 1, historyNotice };
    if (change) {
      if (change.project) patch.project = change.project;
      if (target.active && (change.layers !== target.layers || change.activeLayerId !== undefined)) {
        const { layers, activeLayerId = state.doc.activeLayerId } = change;
        patch.doc = { ...state.doc, layers, activeLayerId };
      } else if (!target.active) {
        const frames = [...state.timeline.frames];
        frames[target.index] = { ...frames[target.index], layers: change.layers };
        patch.timeline = { ...state.timeline, frames };
      }
    }
    return prepareHistoryPublication(set, owner.pageHistory, patch, change?.stage);
  }

  function saveRemovedLayer(removed: Layer, save: (snapshot: LayerSnapshot) => void): () => void {
    const snapshot = captureLayer(removed);
    return () => save(snapshot);
  }

  function publishLayerChange(
    owner: FrameOwner,
    label: string,
    apply: (undo: boolean) => ReturnType<typeof prepareOwnedFrame>,
    publication = apply(false),
  ): void {
    if (typeof publication !== 'object') return;
    owner.pageHistory.push({ label, ownerFrame: owner.frameId, undo: () => apply(true), redo: () => apply(false) }, publication);
  }

  /** Initial application and history replay use the same ID-addressed patch. */
  function insertLayer(get: GetAppState, set: SetAppState, label: string, layer: Layer, owner: FrameOwner,
    clipboard?: { cut?: { before: Uint8ClampedArray; after: Uint8ClampedArray } },
    freshBlank = false,
  ): void {
    const { doc } = get();
    const cut = clipboard?.cut;
    const previousActiveLayerId = doc.activeLayerId;
    const anchorIndex = previousActiveLayerId === null ? -1 : layerIndex(doc, previousActiveLayerId);
    const insertAt = anchorIndex >= 0 ? anchorIndex + 1 : doc.layers.length;
    // Only addLayer transfers an unexposed layer. Replay only captures the snapshot.
    let snapshot = captureLayer(layer, freshBlank);
    const { id } = layer;

    const apply = (undo: boolean, initial?: Layer) => prepareOwnedFrame(get, set, owner, (layers, currentDoc, active) => {
      // Keep clipboard siblings in the same groups on insert, undo and redo.
      if (clipboard && previousActiveLayerId) {
        layers = layers.map(group => {
          if (group.kind !== 'group' || !group.children?.includes(undo ? id : previousActiveLayerId)) return group;
          const children = group.children.filter(child => child !== id);
          if (!undo) children.splice(children.indexOf(previousActiveLayerId) + 1, 0, id);
          return { ...group, children };
        });
      }
      // Cut-to-layer changes both buffers in a single frame publication.
      if (cut && previousActiveLayerId !== null) {
        const source = uniqueOwnerIndex(layers, previousActiveLayerId);
        if (source < 0 || layers[source].pixels?.length !== cut.before.length) return HISTORY_CONFLICT;
        layers = layers.slice();
        layers[source] = { ...layers[source], pixels: (undo ? cut.before : cut.after).slice() };
      }
      const index = uniqueOwnerIndex(layers, id);
      if (index === -2) return HISTORY_CONFLICT;
      if (index >= 0) {
        if (!undo) return matchesLayer(layers[index], snapshot) ? null : HISTORY_CONFLICT;
        const next = layers.filter((_, itemIndex) => itemIndex !== index);
        const activeLayerId = active && currentDoc.activeLayerId === id
          ? previousActiveLayerId === null ? null : validActiveLayerId(next, previousActiveLayerId)
          : undefined;
        return {
          layers: next,
          activeLayerId,
          stage: { commit: saveRemovedLayer(layers[index], (saved) => { snapshot = saved; }) },
        };
      }
      if (undo) return HISTORY_CONFLICT;
      const anchor = layers.findIndex((item) => item.id === previousActiveLayerId);
      const next = [...layers];
      next.splice(anchor >= 0 ? anchor + 1 : Math.min(insertAt, layers.length), 0, initial ?? restoreLayer(snapshot));
      return { layers: next, activeLayerId: id };
    });

    publishLayerChange(owner, label, apply, apply(false, freshBlank ? layer : undefined));
  }

  function replaceOwnedLayer(
    get: GetAppState,
    set: SetAppState,
    owner: FrameOwner,
    layerId: LayerId,
    prepare: (layer: Layer) => Layer | undefined,
    rect?: DirtyRect,
  ): HistoryPublication | typeof HISTORY_CONFLICT | typeof SOURCE_DIMS_DECLINED {
    return prepareOwnedFrame(get, set, owner, (layers, _doc, active) => {
      const index = uniqueOwnerIndex(layers, layerId);
      if (index < 0) return HISTORY_CONFLICT;
      const layer = prepare(layers[index]);
      if (!layer) return HISTORY_CONFLICT;
      const next = [...layers];
      next[index] = layer;
      return { layers: next, stage: active && rect ? { dirtyRect: { layerId, rect } } : undefined };
    });
  }

  function recordLayerEdit(
    get: GetAppState,
    set: SetAppState,
    label: string,
    layerId: LayerId,
    before: LayerEditDataSnapshot & { pixels?: Uint8ClampedArray; textData?: TextLayerData },
    changed?: Partial<Pick<Layer, 'pixels' | 'textData' | 'shapeData' | 'vectorData' | 'balloonData' | 'name' | 'role'>>,
    finishStroke?: boolean,
  ): void {
    const state = get();
    const owner = frameOwner(state);
    const layer = changed ?? findLayer(state.doc, layerId);
    const source = before.sourceDims;
    if (
      !owner || !layer?.pixels || before.pixels?.length !== layer.pixels.length
      || (source && !sameDimensions(source, owner))
    ) return;

    const hasText = !!(before.textData && layer.textData);
    const hasShape = !!(before.shapeData && layer.shapeData);
    const hasVector = !!(before.vectorData && layer.vectorData);
    const hasBalloon = 'balloonData' in before && (!changed || 'balloonData' in changed);
    const hasName = hasBalloon && before.name !== undefined && layer.name !== undefined && before.name !== layer.name;
    const hasRole = hasBalloon && 'role' in before && (!changed || 'role' in changed) && before.role !== layer.role;
    const snapshot = (pixels: Uint8ClampedArray, data: LayerEditDataSnapshot & { textData?: TextLayerData }) => ({
      pixels: pixels.slice(),
      textData: hasText && data.textData ? cloneTextLayerData(data.textData) : undefined,
      shapeData: hasShape && data.shapeData ? cloneShapeData(data.shapeData) : undefined,
      vectorData: hasVector && data.vectorData ? cloneVectorLayerData(data.vectorData) : undefined,
      balloonData: hasBalloon ? cloneBalloonData(data.balloonData) : undefined,
      name: hasName ? data.name : undefined,
      role: hasRole ? data.role : undefined,
    });
    const old = snapshot(before.pixels, before);
    const updated = snapshot(layer.pixels, layer);
    const rect = hasText || hasShape || hasVector || hasBalloon ? undefined
      : { x: 0, y: 0, width: state.doc.width, height: state.doc.height };
    const apply = (saved: typeof updated) => replaceOwnedLayer(get, set, owner, layerId, (target) => {
      if (target.pixels?.length !== saved.pixels.length) return undefined;
      const next = { ...target, pixels: saved.pixels.slice() };
      if (saved.textData) next.textData = cloneTextLayerData(saved.textData);
      if (saved.shapeData) next.shapeData = cloneShapeData(saved.shapeData);
      if (saved.vectorData) next.vectorData = cloneVectorLayerData(saved.vectorData);
      if (hasBalloon) next.balloonData = cloneBalloonData(saved.balloonData);
      if (saved.name !== undefined) next.name = saved.name;
      if (hasRole) next.role = saved.role;
      return next;
    }, rect);
    const pixels = layer.pixels;
    const publication = changed ? apply(updated) : prepareHistoryPublication(set, owner.pageHistory, {
      rev: state.rev + 1,
      ...(finishStroke && { isStroking: false }),
    }, rect ? { dirtyRect: { layerId, rect } } : { commit: () => markPixelsChanged(pixels) });
    if (typeof publication !== 'object') return;
    owner.pageHistory.push({
      label,
      ownerFrame: owner.frameId,
      undo: () => apply(old),
      redo: () => apply(updated),
    }, publication);
  }

  function createLayerActions(
    get: GetAppState, set: SetAppState,
  ): Pick<AppState, 'addLayer' | 'removeLayer' | 'setLayerProps' | 'commitStoryBook'> {
    return {
      commitStoryBook: (previous, updated) => {
        const state = get();
        const owner = frameOwner(state);
        if (!owner || state.project !== previous || state.isStroking || state.quickMaskMode) return false;
        const snapshot = (layer: Pick<Layer, 'pixels' | 'textData' | 'balloonData'>) => ({
          pixels: layer.pixels?.slice(),
          textData: layer.textData && cloneTextLayerData(layer.textData),
          balloonData: cloneBalloonData(layer.balloonData),
        });
        const edits = updated.pages.flatMap((page, i) => {
          const old = previous.pages[i];
          if (old === page) return [];
          const changes = page.layers.flatMap((layer, j) => {
            const before = old.layers[j];
            return layer === before ? [] : [{ id: layer.id, before: snapshot(before), after: snapshot(layer) }];
          });
          return [{ id: page.id, width: page.width, height: page.height, changes }];
        });
        if (!edits.length) return false;

        // The owning frame may be parked. Other pages live in the current book.
        const apply = (direction?: 'undo' | 'redo') => prepareOwnedFrame(get, set, owner, (layers) => {
          const { project } = get();
          let pages = project.pages;
          let ownerLayers = layers;
          for (const edit of edits) {
            const index = uniqueOwnerIndex(pages, edit.id);
            if (index < 0 || !sameDimensions(pages[index], edit)) {
              if (!direction) return HISTORY_CONFLICT;
              continue;
            }
            const page = pages[index];
            const current = page.id === owner.pageId ? layers : page.layers;
            let next = current;
            for (const change of edit.changes) {
              const j = uniqueOwnerIndex(current, change.id);
              if (j < 0) {
                if (!direction) return HISTORY_CONFLICT;
                continue;
              }
              const layer = current[j];
              const undo = direction === 'undo';
              const expected = undo ? change.after : change.before;
              if (direction && (layer.textData?.text !== expected.textData?.text
                || !japaneseEqual(layer.textData?.japaneseTypeset, expected.textData?.japaneseTypeset)
                || layer.balloonData?.text !== expected.balloonData?.text
                || !pixelsEqual(layer.pixels, expected.pixels))) continue;
              if (next === current) next = current.slice();
              next[j] = { ...layer, ...snapshot(undo ? change.before : change.after) };
            }
            if (next === current) continue;
            if (page.id === owner.pageId) {
              ownerLayers = next;
            } else {
              if (pages === project.pages) pages = pages.slice();
              pages[index] = { ...page, layers: next };
            }
          }
          // A fully skipped replay still publishes and advances the history cursor.
          if (pages === project.pages && ownerLayers === layers) return null;
          return { layers: ownerLayers, project: pages === project.pages ? undefined : { ...project, pages } };
        });
        const publication = apply();
        if (typeof publication !== 'object') return false;
        owner.pageHistory.push({
          label: 'ストーリー編集',
          ownerFrame: owner.frameId,
          undo: () => apply('undo'),
          redo: () => apply('redo'),
        }, publication);
        return true;
      },
      addLayer: () => {
        const state = get();
        const { doc } = state;
        const owner = frameOwner(state);
        if (!owner) return;
        const layer = createRasterLayer(doc.width, doc.height, 'レイヤー ' + doc.layers.length);
        insertLayer(get, set, 'レイヤー作成', layer, owner, undefined, true);
      },
      removeLayer: (id) => {
        const state = get();
        const { doc } = state;
        const owner = frameOwner(state);
        const index = layerIndex(doc, id);
        if (!owner || index < 0 || doc.layers.length <= 1) return;
        let snapshot: LayerSnapshot;
        const beforeId = doc.layers[index - 1]?.id;
        const afterId = doc.layers[index + 1]?.id;
        const wasActive = doc.activeLayerId === id;
        const fallbackId = (doc.layers[doc.layers.length - 1].id === id
          ? doc.layers[doc.layers.length - 2] : doc.layers[doc.layers.length - 1]).id;

        const apply = (undo: boolean) => prepareOwnedFrame(get, set, owner, (layers, currentDoc, active) => {
          const currentIndex = uniqueOwnerIndex(layers, id);
          if (currentIndex === -2) return HISTORY_CONFLICT;
          if (undo) {
            if (currentIndex >= 0) return matchesLayer(layers[currentIndex], snapshot) ? null : HISTORY_CONFLICT;
            const anchor = layers.findIndex((layer) => layer.id === beforeId);
            const successor = layers.findIndex((layer) => layer.id === afterId);
            const restored = [...layers];
            const insertAt = anchor >= 0 ? anchor + 1 : successor >= 0 ? successor : Math.min(index, layers.length);
            restored.splice(insertAt, 0, restoreLayer(snapshot));
            const activeLayerId = active && wasActive && currentDoc.activeLayerId === fallbackId ? id : undefined;
            return { layers: restored, activeLayerId };
          }
          if (currentIndex < 0 || layers.length <= 1) return HISTORY_CONFLICT;
          const current = layers[currentIndex];
          const blankPixelLength = snapshot?.blankPixelLength;
          const reuseSnapshot = blankPixelLength !== undefined && matchesLayer(current, snapshot);
          if (!reuseSnapshot && blankPixelLength !== undefined
            && (current.pixels?.length !== blankPixelLength || hasInk(current.pixels))) return HISTORY_CONFLICT;
          const remaining = layers.filter((_, i) => i !== currentIndex);
          const activeLayerId = active && currentDoc.activeLayerId === id ? remaining[remaining.length - 1].id : undefined;
          return {
            layers: remaining,
            activeLayerId,
            stage: reuseSnapshot ? undefined : {
              commit: saveRemovedLayer(current, (saved) => { snapshot = saved; }),
            },
          };
        });

        publishLayerChange(owner, 'レイヤー削除', apply);
      },
      setLayerProps: (id, patch) => {
        // History addresses a layer by its ID for the life of its frame.
        if ('id' in patch && patch.id !== id) return;
        const state = get();
        const { doc } = state;
        const layer = findLayer(doc, id);
        // Tagged masks in a live property patch are previews, never mask writes.
        if (patch.mask && maskViews.has(patch.mask)) patch = { ...patch, mask: layer?.mask };
        const owner = frameOwner(state);
        const name = patch.name;
        // Balloon renders use commitEdit for pixels and their accompanying metadata.
        const balloonRender = patch.pixels && 'balloonData' in patch;
        if (!owner || !layer || name === undefined || name === layer.name || balloonRender) {
          set({ doc: withLayerPatch(doc, layer, patch), rev: state.rev + 1 });
          return;
        }

        // Renaming tracks metadata independently of the coordinate space.
        owner.space = undefined;
        const previousName = layer.name;
        const publication = replaceOwnedLayer(get, set, owner, id, (target) => ({ ...target, ...patch }));
        if (typeof publication !== 'object') return;
        const apply = (expected: string, nextName: string) => replaceOwnedLayer(
          get, set, owner, id,
          (target) => target.name === expected ? { ...target, name: nextName } : undefined,
        );
        owner.pageHistory.push({
          label: 'レイヤー名変更',
          ownerFrame: owner.frameId,
          undo: () => apply(name, previousName),
          redo: () => apply(previousName, name),
        }, publication);
      },
    };
  }

  return { prepareHistoryPublication, insertLayer, replaceOwnedLayer, recordLayerEdit, createLayerActions };
}
