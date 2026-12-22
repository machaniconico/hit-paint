import type { Clip, ClipboardSlice, InsertSelection } from '../selection-contract';
import type { GetAppState } from '../state-publication';

export function createClipboardSlice(get: GetAppState, insert: InsertSelection): ClipboardSlice {
  let clipboard: Clip | undefined;
  const action = (name: keyof ClipboardSlice) => async () => {
    const { doc, rev, quickMaskMode } = get();
    const { edit } = await import('../selection-clipboard');
    const state = get();
    if (state.doc === doc && state.rev === rev && state.quickMaskMode === quickMaskMode && !state.isStroking) {
      edit(name, state, insert, clipboard, layer => { clipboard = layer; });
    }
  };
  return {
    copySelection: action('copySelection'),
    copyMergedSelection: action('copyMergedSelection'),
    cutSelection: action('cutSelection'),
    pasteSelection: action('pasteSelection'),
    duplicateSelectionToLayer: action('duplicateSelectionToLayer'),
    cutSelectionToLayer: action('cutSelectionToLayer'),
    deleteSelectionPixels: action('deleteSelectionPixels'),
  };
}
