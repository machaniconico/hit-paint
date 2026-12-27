import { useStore } from '../state/store';

type Workspace = ReturnType<typeof useStore.getState>;

export function documentSaveSnapshot({ project, rev }: Workspace) {
  const structure = JSON.stringify([
    project.id, project.name, project.activePageId,
    project.pages.map(({ id, name }) => [id, name]),
  ]);
  return { rev, structure, selections: project.pages.map((page) => page.savedSelections ?? []) };
}

let saved = documentSaveSnapshot(useStore.getState());

export function setSavedSnapshot(snapshot: typeof saved): void {
  saved = snapshot;
}

export function markDocumentSaved(rev: number = useStore.getState().rev): void {
  setSavedSnapshot({ ...documentSaveSnapshot(useStore.getState()), rev });
}

export function isDocumentDirty(rev: number = useStore.getState().rev): boolean {
  if (rev > 0 && rev !== saved.rev) return true;
  const { structure, selections } = documentSaveSnapshot(useStore.getState());
  return structure !== saved.structure || selections.some((page, i) => {
    const previous = saved.selections[i];
    return page.length !== previous.length || page.some((selection, j) => selection !== previous[j]);
  });
}
