import { proofMetadata } from '../color/soft-proof-settings';
import { useStore } from '../state/store';

type Workspace = ReturnType<typeof useStore.getState>;

export function documentSaveSnapshot({ project, rev }: Workspace) {
  const structure = JSON.stringify([
    project.id, project.name, project.activePageId,
    project.pages.map(({ id, name, softProofSettings }) => [id, name, proofMetadata(softProofSettings)]),
  ]);
  return { projectId: project.id, rev, structure, selections: project.pages.map((page) => page.savedSelections ?? []) };
}

export type DocumentSaveSnapshot = ReturnType<typeof documentSaveSnapshot>;
type Listener = (snapshot: DocumentSaveSnapshot) => void;
const listeners = new Set<Listener>();

export function subscribeDocumentSaved(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function commitDocumentSave(snapshot: DocumentSaveSnapshot): void {
  setSavedSnapshot(snapshot);
  for (const listener of [...listeners]) {
    try { listener(snapshot); } catch { /* 保存済みの結果は購読側の失敗に影響されない */ }
  }
}

let saved = documentSaveSnapshot(useStore.getState());
let restoredDirty = false;

export function setSavedSnapshot(snapshot: typeof saved): void {
  saved = snapshot;
  restoredDirty = false;
}

export function markDocumentSaved(rev: number = useStore.getState().rev): void {
  commitDocumentSave({ ...documentSaveSnapshot(useStore.getState()), rev });
}

export function restoreDocumentDirty(dirty: boolean): void {
  setSavedSnapshot(documentSaveSnapshot(useStore.getState()));
  restoredDirty = dirty;
}

export function isDocumentDirty(rev: number = useStore.getState().rev): boolean {
  if (restoredDirty || (rev > 0 && rev !== saved.rev)) return true;
  const { structure, selections } = documentSaveSnapshot(useStore.getState());
  return structure !== saved.structure || selections.some((page, i) => {
    const previous = saved.selections[i];
    return page.length !== previous.length || page.some((selection, j) => selection !== previous[j]);
  });
}

let extraDirty: (() => boolean) | undefined;

export function setExtraDirtyCheck(check: () => boolean): void {
  extraDirty = check;
}

export function hasUnsavedWorkspaceChanges(): boolean {
  return isDocumentDirty() || Boolean(extraDirty?.());
}
