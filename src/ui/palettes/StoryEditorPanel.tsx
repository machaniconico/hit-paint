import { useEffect, useMemo, useState } from 'react';
import {
  applyStoryEdits, applyStoryFontFamily, extractStoryEntries, replaceStoryText, sameStoryEntryValues,
  storyEntryKey, storyEntryValues, type StoryEditPatch, type StoryEntry,
} from '../../domain/manga/story-editor';
import { useStore } from '../../state/store';
import { rasterizeTextLayer } from '../../text/text-layer';
import type { Layer, PaintBook, PaintDocument } from '../../types';
import { renderBalloonWithText } from './balloon-render';
import { FontOptions } from './CustomFontControls';
import { fontOptions, useJapaneseFontCatalog } from './useJapaneseFontCatalog';

function rasterizeStoryLayer(layer: Layer, width: number, height: number): Uint8ClampedArray {
  const balloon = layer.balloonData;
  return balloon
    ? renderBalloonWithText(balloon, width, height, balloon.fontFamily, { throwOnError: true })
    : rasterizeTextLayer(layer.textData!, width, height);
}

type Changes = Omit<StoryEditPatch, 'pageId' | 'layerId'>;
type Draft = { bookId: string; base: ReturnType<typeof storyEntryValues>; changes: Changes };
type Session = { bookId: string; drafts: Map<string, Draft>; status: string };
const keyOf = (entry: StoryEntry) => storyEntryKey(entry.pageId, entry.layerId);
const newSession = (bookId: string): Session => ({ bookId, drafts: new Map(), status: '' });
const cleared = (count: number) => count ? `変更または削除された行の下書きを${count}件解除しました。` : '';
const stale = '作品の状態が変わりました。内容を確認してから再試行してください';
const missing = '対象のページまたはレイヤーが見つかりません';
const unavailable = '書体を再登録するか、別の書体を選んでください。';
const unselected = ' ';
const labelOf = (entry: StoryEntry) => `P${entry.pageIndex + 1} ${entry.layerName}`;

function reconcile(session: Session, book: PaintBook): Session {
  if (session.bookId !== book.id) return newSession(book.id);
  if (!session.drafts.size) return session;
  const drafts = new Map<string, Draft>();
  for (const entry of extractStoryEntries(book)) {
    const key = keyOf(entry);
    const draft = session.drafts.get(key);
    if (draft?.bookId === book.id && sameStoryEntryValues(draft.base, storyEntryValues(entry))) drafts.set(key, draft);
  }
  const removed = session.drafts.size - drafts.size;
  return removed ? { ...session, drafts, status: cleared(removed) } : session;
}

export function useStoryDrafts(book: PaintBook) {
  const [session, setSession] = useState(() => newSession(book.id));
  const current = useMemo(() => reconcile(session, book), [session, book]);
  useEffect(() => {
    if (current !== session) setSession(previous => reconcile(previous, book));
  }, [book, session, current]);
  return { ...current, setSession };
}

type DraftState = ReturnType<typeof useStoryDrafts>;

export function StoryEditorPanel({ storyDrafts }: { storyDrafts?: DraftState }) {
  const project = useStore(state => state.project);
  return storyDrafts
    ? <StoryPanel key={project.id} project={project} session={storyDrafts} />
    : <StandaloneStory key={project.id} project={project} />;
}

function StandaloneStory({ project }: { project: PaintBook }) {
  const session = useStoryDrafts(project);
  return <StoryPanel project={project} session={session} />;
}

function busyMessage(state: ReturnType<typeof useStore.getState>) {
  if (state.isStroking) return '描画中です。描画を終えてから再試行してください。';
  if (state.quickMaskMode) return 'クイックマスクを解除してから再試行してください。';
  return '';
}

function hasTarget(page: PaintDocument, entry: StoryEntry) {
  const layers = page.layers.filter(layer => layer.id === entry.layerId);
  return page.id === entry.pageId && layers.length === 1 && !!(layers[0].balloonData ?? layers[0].textData);
}

function StoryPanel({ project, session }: { project: PaintBook; session: DraftState }) {
  const fonts = useJapaneseFontCatalog();
  const entries = useMemo(() => extractStoryEntries(project), [project]);
  const { drafts, setSession, status } = session;
  const [search, setSearch] = useState('');
  const [replacement, setReplacement] = useState('');
  const [batch, setBatch] = useState(unselected);
  const batchMissing = batch !== unselected && !!batch && !fonts.available.includes(batch);
  const affected = entries.filter(e => batch !== unselected &&
    e.fontFamily !== (batch || (e.kind === 'balloon' ? 'sans-serif' : undefined))).length;

  function report(message: string) {
    setSession(previous => ({ ...previous, status: message }));
  }

  function edit(entry: StoryEntry, patch: Changes) {
    const live = useStore.getState().project;
    const key = keyOf(entry);
    const target = extractStoryEntries(live).find(item => keyOf(item) === key);
    const base = storyEntryValues(entry);
    if (live.id !== project.id || !target || !sameStoryEntryValues(base, storyEntryValues(target))) {
      report(stale);
      return;
    }
    setSession(previous => {
      const current = reconcile(previous, live);
      const next = new Map(current.drafts);
      const changes = { ...next.get(key)?.changes, ...patch };
      if (changes.text === entry.text) delete changes.text;
      if (changes.vertical === entry.vertical) delete changes.vertical;
      if (changes.fontFamily === (entry.fontFamily ?? null) ||
          (changes.fontFamily === null && entry.kind === 'balloon' && entry.fontFamily === 'sans-serif'))
        delete changes.fontFamily;
      if (Object.keys(changes).length) next.set(key, { bookId: live.id, base, changes });
      else next.delete(key);
      return { ...current, drafts: next };
    });
  }

  function jump(entry: StoryEntry) {
    const state = useStore.getState();
    const busy = busyMessage(state);
    if (busy) return report(busy);
    const pages = state.project.pages.filter(page => page.id === entry.pageId);
    if (project.id !== state.project.id || pages.length !== 1 || !hasTarget(pages[0], entry)) return report(missing);
    if (state.doc.id !== entry.pageId && !state.selectPage(entry.pageId)) return report(missing);
    const live = useStore.getState();
    if (live.project.id !== project.id || !hasTarget(live.doc, entry)) return report(missing);
    live.selectLayer(entry.layerId);
    report(`${labelOf(entry)} を選択しました。`);
  }

  function commit(command: '一括反映' | '一括置換' | '全ページに書体を適用') {
    const state = useStore.getState();
    const source = state.project;
    if (source.id !== project.id) return report(stale);
    const busy = busyMessage(state);
    if (busy) return report(busy);
    const valid = reconcile(session, source);
    const skipped = drafts.size - valid.drafts.size;
    const patches: StoryEditPatch[] = [];
    const available = fontOptions().available;
    if (command === '一括反映') {
      for (const entry of extractStoryEntries(source)) {
        const changes = valid.drafts.get(keyOf(entry))?.changes;
        if (!changes) continue;
        if (changes.fontFamily && !available.includes(changes.fontFamily)) return report(unavailable);
        patches.push({ pageId: entry.pageId, layerId: entry.layerId, ...changes });
      }
    } else if (command === '全ページに書体を適用' && (batch === unselected || (batch && !available.includes(batch)))) {
      return report(unavailable);
    }
    let result: ReturnType<typeof applyStoryEdits>;
    try {
      result = command === '一括反映' ? applyStoryEdits(source, patches, rasterizeStoryLayer)
        : command === '一括置換' ? replaceStoryText(source, search, replacement, rasterizeStoryLayer)
        : applyStoryFontFamily(source, batch || null, rasterizeStoryLayer);
    } catch {
      return report('文字を描画できませんでした。内容を確認してから再試行してください。');
    }
    const { book, updatedCount } = result;
    const message = `${command}: ${updatedCount}件更新`;
    if (!updatedCount) return report(message + cleared(skipped));
    if (!state.commitStoryBook(source, book)) return report(busyMessage(useStore.getState()) || stale);

    // Rebase only drafts that matched the source and whose expected result is still live.
    const next = new Map(valid.drafts);
    let dropped = 0;
    for (const entry of extractStoryEntries(book)) {
      const key = keyOf(entry);
      const draft = next.get(key);
      if (!draft) continue;
      if (command === '一括反映') {
        next.delete(key);
        continue;
      }
      const base = storyEntryValues(entry);
      if (sameStoryEntryValues(base, draft.base)) continue;
      const field = command === '一括置換' ? 'text' : 'fontFamily';
      const changes = { ...draft.changes };
      if (changes[field] !== undefined) dropped++;
      delete changes[field];
      if (Object.keys(changes).length) next.set(key, { ...draft, base, changes });
      else next.delete(key);
    }
    const feedback = dropped ? `。対象の下書きから${command === '一括置換' ? '本文' : '書体'}の変更を${dropped}件解除しました。` : '';
    const live = reconcile({ bookId: source.id, drafts: next, status: '' }, useStore.getState().project);
    if (live.bookId === source.id) setSession({ ...live, status: message + feedback + cleared(skipped + next.size - live.drafts.size) });
  }

  return (
    <div className="ex-card story-editor">
      <h4>ストーリーエディター</h4>
      <div className="ex-row">
        <input type="text" aria-label="検索語" placeholder="検索語" value={search} onChange={e => setSearch(e.target.value)} />
        <input type="text" aria-label="置換後" placeholder="置換後" value={replacement} onChange={e => setReplacement(e.target.value)} />
        <button type="button" className="ex-btn" disabled={!search} onClick={() => commit('一括置換')}>一括置換</button>
      </div>
      {!entries.length ? <div className="ex-status">テキスト・フキダシレイヤーがありません</div> : <>
        <fieldset className="font-controls">
          <legend>全ページの書体</legend>
          <span>テキスト・フキダシ 全{entries.length}件<span className="story-affected">（変更対象 {affected}件）</span></span>
          <select aria-label="全ページの書体" title={batch === unselected ? '書体を選択' : batch || '既定'}
            value={batch} onChange={e => setBatch(e.target.value)}>
            <option disabled value={unselected}>書体を選択</option>
            <option value="">既定</option>
            <FontOptions fonts={fonts} value={batch === unselected ? undefined : batch} />
          </select>
          {batchMissing && <span role="alert">{unavailable}</span>}
          <button type="button" className="ex-btn" disabled={batch === unselected || batchMissing}
            onClick={() => commit('全ページに書体を適用')}>全ページに書体を適用</button>
        </fieldset>
        {entries.map(entry => {
          const key = keyOf(entry);
          const label = labelOf(entry);
          const changes = drafts.get(key)?.changes;
          const family = changes?.fontFamily === undefined ? entry.fontFamily ?? '' : changes.fontFamily ?? '';
          const vertical = changes?.vertical ?? entry.vertical;
          return <div className="story-row" key={key}>
            <strong>{label}{changes && '（未反映）'}</strong>
            <textarea aria-label={label} rows={2} value={changes?.text ?? entry.text}
              onChange={e => edit(entry, { text: e.target.value })} />
            <label>書体
              <select aria-label={label + ' 書体'} title={family || '既定'} value={family}
                onChange={e => edit(entry, { fontFamily: e.target.value || null })}>
                <option value="">既定</option>
                <FontOptions fonts={fonts} value={family} />
              </select>
            </label>
            {changes?.fontFamily && !fonts.available.includes(changes.fontFamily) && <span role="alert">{unavailable}</span>}
            <div className="font-actions">
              <select aria-label={label + ' 縦書き'} value={vertical ? 'vertical' : 'horizontal'}
                onChange={e => edit(entry, { vertical: e.target.value === 'vertical' })}>
                <option value="horizontal">横書き</option>
                <option value="vertical">縦書き</option>
              </select>
              <button type="button" className="ex-btn" aria-label={label + ' ページを開く'}
                onClick={() => jump(entry)}>ページを開く</button>
            </div>
          </div>;
        })}
        <button type="button" className="ex-btn primary" onClick={() => commit('一括反映')}>一括反映</button>
      </>}
      {status && <div className="ex-status" role="status">{status}</div>}
    </div>
  );
}

export default StoryEditorPanel;
