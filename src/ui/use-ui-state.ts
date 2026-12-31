import { useEffect, useState } from 'react';
import { useStore } from '../state/store';

// All panels observe the same immutable Zustand snapshot. Strip transient
// stroke fields and compare the remaining keys once per publication.
type State = ReturnType<typeof useStore.getState>;
let last: State | undefined;
let panel: Omit<State, 'previewRev' | 'isStroking'>;
function panelState(snapshot: State) {
  if (snapshot === last) return panel;
  const previous = last;
  last = snapshot;
  if (previous) {
    const keys = Object.keys(snapshot) as (keyof State)[];
    if (keys.length === Object.keys(previous).length && keys.every(key =>
      key === 'previewRev' || key === 'isStroking' || Object.is(snapshot[key], previous[key]))) return panel;
  }
  const { previewRev, isStroking, ...next } = snapshot;
  panel = next;
  return panel;
}

/** パネル用の全状態購読。ストローク中だけ変わる previewRev / isStroking は除外し、描画中の再レンダーを防ぐ。 */
export function useUiState() {
  return useStore(panelState);
}

/** CSS のブレークポイントと同じ条件を購読する。matchMedia が無い環境では常に false。 */
export function useMediaQuery(query: string): boolean {
  const read = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
  const [matches, setMatches] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const list = window.matchMedia(query);
    const sync = () => setMatches(list.matches);
    sync();
    list.addEventListener('change', sync);
    return () => list.removeEventListener('change', sync);
  }, [query]);
  return matches;
}
