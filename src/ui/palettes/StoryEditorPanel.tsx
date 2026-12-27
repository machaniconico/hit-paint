import { useEffect, useMemo, useState } from 'react';
import { applyStoryEdits, extractStoryEntries, replaceStoryText, storyEntryKey } from '../../domain/manga/story-editor';
import { useStore } from '../../state/store';
import { rasterizeTextLayer } from '../../text/text-layer';
import type { Layer } from '../../types';
import { renderBalloonWithText } from './balloon-render';

function rasterizeStoryLayer(layer: Layer, width: number, height: number): Uint8ClampedArray {
  const balloon = layer.balloonData;
  return balloon
    ? renderBalloonWithText(balloon, width, height, balloon.fontFamily)
    : rasterizeTextLayer(layer.textData!, width, height);
}

type Draft = { bookId: string; originalText: string; value: string };

export function useStoryDrafts(bookId: string) {
  const state = useState<Record<string, Draft>>({});
  const [, setDrafts] = state;
  useEffect(() => setDrafts({}), [bookId]);
  return state;
}

export function StoryEditorPanel({ storyDrafts }: { storyDrafts?: ReturnType<typeof useStoryDrafts> }) {
  const project = useStore((state) => state.project);
  const entries = useMemo(() => extractStoryEntries(project), [project]);
  const localDrafts = useState<Record<string, Draft>>({});
  const [drafts, setDrafts] = storyDrafts ?? localDrafts;
  const [search, setSearch] = useState('');
  const [replacement, setReplacement] = useState('');
  const [status, setStatus] = useState('');

  useEffect(() => {
    setDrafts((previous) => {
      const next: typeof previous = {};
      for (const entry of entries) {
        const key = storyEntryKey(entry.pageId, entry.layerId);
        const draft = previous[key];
        if (draft?.bookId === project.id && draft.originalText === entry.text) next[key] = draft;
      }
      return Object.keys(next).length === Object.keys(previous).length ? previous : next;
    });
  }, [entries, project.id, setDrafts]);

  const handleApply = () => {
    const patches = entries.flatMap(({ pageId, layerId, text }) => {
      const draft = drafts[storyEntryKey(pageId, layerId)];
      return draft?.bookId === project.id && draft.originalText === text ? [{ pageId, layerId, text: draft.value }] : [];
    });
    const { book, updatedCount } = applyStoryEdits(project, patches, rasterizeStoryLayer);
    if (updatedCount > 0 && !useStore.getState().commitStoryBook(project, book)) {
      setStatus('ストーリーを反映できませんでした。もう一度お試しください。');
      return;
    }
    setDrafts({});
    setStatus(`一括反映: ${updatedCount}件更新`);
  };

  const handleReplace = () => {
    if (!search) return;
    const { book, updatedCount } = replaceStoryText(project, search, replacement, rasterizeStoryLayer);
    if (updatedCount > 0 && !useStore.getState().commitStoryBook(project, book)) {
      setStatus('ストーリーを置換できませんでした。もう一度お試しください。');
      return;
    }
    setStatus(`一括置換: ${updatedCount}件更新`);
  };

  return (
    <div className="ex-card">
      <h4>ストーリーエディター</h4>
      <div className="ex-row" style={{ gap: 4 }}>
        <input
          type="text"
          aria-label="検索語"
          placeholder="検索語"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          style={{ minWidth: 0, flex: 1 }}
        />
        <input
          type="text"
          aria-label="置換後"
          placeholder="置換後"
          value={replacement}
          onChange={(event) => setReplacement(event.target.value)}
          style={{ minWidth: 0, flex: 1 }}
        />
        <button type="button" className="ex-btn" onClick={handleReplace}>一括置換</button>
      </div>

      {entries.length === 0 ? (
        <div className="ex-status">テキスト・フキダシレイヤーがありません</div>
      ) : (
        <>
          <div className="ex-status">全{entries.length}件</div>
          {entries.map((entry) => {
            const key = storyEntryKey(entry.pageId, entry.layerId);
            const label = `P${entry.pageIndex + 1} ${entry.layerName}`;
            const draft = drafts[key];
            return (
              <label key={key} style={{ display: 'grid', gap: 2 }}>
                <span className="ex-status">{label}</span>
                <textarea
                  aria-label={label}
                  rows={2}
                  value={draft?.bookId === project.id && draft.originalText === entry.text ? draft.value : entry.text}
                  onChange={(event) => {
                    const value = event.target.value;
                    setDrafts((previous) => ({
                      ...previous,
                      [key]: { bookId: project.id, originalText: entry.text, value },
                    }));
                  }}
                  style={{ width: '100%', resize: 'vertical' }}
                />
              </label>
            );
          })}
          <button type="button" className="ex-btn primary" onClick={handleApply}>一括反映</button>
        </>
      )}

      {status && <div className="ex-status" role="status">{status}</div>}
    </div>
  );
}

export default StoryEditorPanel;
