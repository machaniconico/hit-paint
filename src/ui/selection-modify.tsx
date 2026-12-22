import { lazy } from 'react';
import { LazyPart } from './LazyPart';
import type { Modify as Basic } from './selection-commands';
export { runCommand, modifiers } from './selection-commands';

export type Modify = Basic | 'color-range' | 'select-and-mask' | 'transform' | 'save' | 'load';
const SelectionModifyDialog = lazy(() => import('./dialogs/SelectionModifyDialog'));
const ColorRangeDialog = lazy(() => import('./dialogs/ColorRangeDialog'));
const SelectAndMaskDialog = lazy(() => import('./dialogs/SelectAndMaskDialog'));
const SelectionTransformOverlay = lazy(() => import('./SelectionTransformOverlay'));
const SaveLoadSelectionDialog = lazy(() => import('./dialogs/SaveLoadSelectionDialog'));

export function ModifyDialog({ op, close }: { op: Modify; close: () => void }) {
  return <LazyPart fallback={<span role="status">読み込み中…</span>}>
    {op === 'color-range' ? <ColorRangeDialog close={close} />
      : op === 'select-and-mask' ? <SelectAndMaskDialog close={close} />
      : op === 'transform' ? <SelectionTransformOverlay close={close} />
      : op === 'save' || op === 'load' ? <SaveLoadSelectionDialog mode={op} close={close} />
      : <SelectionModifyDialog op={op} close={close} />}
  </LazyPart>;
}
