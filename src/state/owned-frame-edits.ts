import type { AppState, LayerEditDataSnapshot } from './app-state';
import { createRasterLayer, findLayer, layerIndex } from '../core/document';
import { HISTORY_CONFLICT, SOURCE_DIMS_DECLINED, HistoryPublication } from '../core/history';
import type { TextLayerData } from '../text/text-layer';
import type { Layer, LayerId, PaintDocument } from '../types';
import {
  cloneLayerSnapshot, cloneShapeData, cloneTextLayerData, cloneVectorLayerData,
  layerContentEquals, validActiveLayerId, withLayerPatch,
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
  stage?: Pick<StoreStage, 'commit'>;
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
      if (target.active) {
        const { layers, activeLayerId = state.doc.activeLayerId } = change;
        patch.doc = { ...state.doc, layers, activeLayerId };
      } else {
        const frames = [...state.timeline.frames];
        frames[target.index] = { ...frames[target.index], layers: change.layers };
        patch.timeline = { ...state.timeline, frames };
      }
    }
    return prepareHistoryPublication(set, owner.pageHistory, patch, change?.stage);
  }

  function saveRemovedLayer(removed: Layer, save: (snapshot: Layer) => void): () => void {
    const snapshot = cloneLayerSnapshot(removed);
    return () => save(snapshot);
  }

  function publishLayerChange(
    owner: FrameOwner,
    label: string,
    apply: (undo: boolean) => ReturnType<typeof prepareOwnedFrame>,
  ): void {
    const publication = apply(false);
    if (typeof publication !== 'object') return;
    owner.pageHistory.push({ label, ownerFrame: owner.frameId, undo: () => apply(true), redo: () => apply(false) }, publication);
  }

  /** Initial application and history replay use the same ID-addressed patch. */
  function insertLayer(get: GetAppState, set: SetAppState, label: string, layer: Layer, owner: FrameOwner,
    clipboard?: { cut?: { before: Uint8ClampedArray; after: Uint8ClampedArray } },
  ): void {
    const { doc } = get();
    const cut = clipboard?.cut;
    const previousActiveLayerId = doc.activeLayerId;
    const anchorIndex = previousActiveLayerId === null ? -1 : layerIndex(doc, previousActiveLayerId);
    const insertAt = anchorIndex >= 0 ? anchorIndex + 1 : doc.layers.length;
    let snapshot = cloneLayerSnapshot(layer);

    const apply = (undo: boolean) => prepareOwnedFrame(get, set, owner, (layers, currentDoc, active) => {
      // Keep clipboard siblings in the same groups on insert, undo and redo.
      if (clipboard && previousActiveLayerId) {
        layers = layers.map(group => {
          if (group.kind !== 'group' || !group.children?.includes(undo ? snapshot.id : previousActiveLayerId)) return group;
          const children = group.children.filter(id => id !== snapshot.id);
          if (!undo) children.splice(children.indexOf(previousActiveLayerId) + 1, 0, snapshot.id);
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
      const index = uniqueOwnerIndex(layers, snapshot.id);
      if (index === -2) return HISTORY_CONFLICT;
      if (index >= 0) {
        if (!undo) return layerContentEquals(layers[index], snapshot) ? null : HISTORY_CONFLICT;
        const next = layers.filter((_, itemIndex) => itemIndex !== index);
        const activeLayerId = active && currentDoc.activeLayerId === snapshot.id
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
      next.splice(anchor >= 0 ? anchor + 1 : Math.min(insertAt, layers.length), 0, cloneLayerSnapshot(snapshot));
      return { layers: next, activeLayerId: snapshot.id };
    });

    publishLayerChange(owner, label, apply);
  }

  function replaceOwnedLayer(
    get: GetAppState,
    set: SetAppState,
    owner: FrameOwner,
    layerId: LayerId,
    prepare: (layer: Layer) => Layer | undefined,
  ): HistoryPublication | typeof HISTORY_CONFLICT | typeof SOURCE_DIMS_DECLINED {
    return prepareOwnedFrame(get, set, owner, (layers) => {
      const index = uniqueOwnerIndex(layers, layerId);
      if (index < 0) return HISTORY_CONFLICT;
      const layer = prepare(layers[index]);
      if (!layer) return HISTORY_CONFLICT;
      const next = [...layers];
      next[index] = layer;
      return { layers: next };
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
    });
    const publication = changed ? apply(updated) : prepareHistoryPublication(set, owner.pageHistory, {
      rev: state.rev + 1,
      ...(finishStroke && { isStroking: false }),
    });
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
  ): Pick<AppState, 'addLayer' | 'removeLayer' | 'setLayerProps'> {
    return {
      addLayer: () => {
        const state = get();
        const { doc } = state;
        const owner = frameOwner(state);
        if (!owner) return;
        const layer = createRasterLayer(doc.width, doc.height, 'レイヤー ' + doc.layers.length);
        insertLayer(get, set, 'レイヤー作成', layer, owner);
      },
      removeLayer: (id) => {
        const state = get();
        const { doc } = state;
        const owner = frameOwner(state);
        const index = layerIndex(doc, id);
        if (!owner || index < 0 || doc.layers.length <= 1) return;
        let snapshot = doc.layers[index];
        const beforeId = doc.layers[index - 1]?.id;
        const afterId = doc.layers[index + 1]?.id;
        const wasActive = doc.activeLayerId === id;
        const fallbackId = (doc.layers[doc.layers.length - 1].id === id
          ? doc.layers[doc.layers.length - 2] : doc.layers[doc.layers.length - 1]).id;

        const apply = (undo: boolean) => prepareOwnedFrame(get, set, owner, (layers, currentDoc, active) => {
          const currentIndex = uniqueOwnerIndex(layers, id);
          if (currentIndex === -2) return HISTORY_CONFLICT;
          if (undo) {
            if (currentIndex >= 0) return layerContentEquals(layers[currentIndex], snapshot) ? null : HISTORY_CONFLICT;
            const anchor = layers.findIndex((layer) => layer.id === beforeId);
            const successor = layers.findIndex((layer) => layer.id === afterId);
            const restored = [...layers];
            const insertAt = anchor >= 0 ? anchor + 1 : successor >= 0 ? successor : Math.min(index, layers.length);
            restored.splice(insertAt, 0, cloneLayerSnapshot(snapshot));
            const activeLayerId = active && wasActive && currentDoc.activeLayerId === fallbackId ? id : undefined;
            return { layers: restored, activeLayerId };
          }
          if (currentIndex < 0 || layers.length <= 1) return HISTORY_CONFLICT;
          const remaining = layers.filter((_, i) => i !== currentIndex);
          const activeLayerId = active && currentDoc.activeLayerId === id ? remaining[remaining.length - 1].id : undefined;
          return {
            layers: remaining,
            activeLayerId,
            stage: { commit: saveRemovedLayer(layers[currentIndex], (saved) => { snapshot = saved; }) },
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
