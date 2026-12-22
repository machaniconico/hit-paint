import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../state/store';

/** パネル用の全状態購読。ストローク中だけ変わる previewRev / isStroking は除外し、描画中の再レンダーを防ぐ。 */
export function useUiState() {
  return useStore(useShallow(({ previewRev: _previewRev, isStroking: _isStroking, ...state }) => state));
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
