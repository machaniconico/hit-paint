import { useStore } from '../state/store';
import { undoRedoWithOrder } from './layer-groups';

export default function HistoryButtons() {
  const canUndo = useStore((state) => state.canUndo);
  const canRedo = useStore((state) => state.canRedo);
  return (
    <>
      <button className="icon-button" aria-label="元に戻す" title="元に戻す" onClick={() => undoRedoWithOrder('undo')} disabled={!canUndo}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14L4 9l5-5M4 9h11a5 5 0 010 10h-4" /></svg>
      </button>
      <button className="icon-button" aria-label="やり直し" title="やり直し" onClick={() => undoRedoWithOrder('redo')} disabled={!canRedo}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 14l5-5-5-5M20 9H9a5 5 0 000 10h4" /></svg>
      </button>
    </>
  );
}
