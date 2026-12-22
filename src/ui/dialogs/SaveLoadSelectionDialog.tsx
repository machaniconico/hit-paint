import { useState } from 'react';
import { useStore } from '../../state/store';
import type { SelectionCombineMode } from '../../tools/selection-core';
import { SelectionDialog } from './SelectionControls';

const modes = { replace: '置換', add: '追加', subtract: '除外', intersect: '交差' };

export default function SaveLoadSelectionDialog({ mode, close }: { mode: 'save' | 'load'; close: () => void }) {
  const save = mode === 'save';
  const doc = useStore(s => s.doc);
  const channels = doc.savedSelections ?? [];
  const [id, select] = useState(save ? '' : channels[0]?.id ?? '');
  const [name, rename] = useState('');
  const [combine, setCombine] = useState<SelectionCombineMode>('replace');
  const [invert, flip] = useState(false);
  const [deleting, confirmDelete] = useState(false);
  const current = channels.find(s => s.id === id);
  const mismatch = current && (current.width !== doc.width || current.height !== doc.height);
  const apply = () => {
    const state = useStore.getState();
    if (deleting) state.deleteSavedSelection(id);
    else if (save) state.saveSelection(name, id || undefined, combine);
    else state.loadSelection(id, combine, invert);
  };
  return <SelectionDialog title={save ? '選択範囲を保存' : '選択範囲を読み込む'} close={close} apply={apply}
    disabled={!deleting && (mismatch || (save ? !name.trim() || !doc.selection : !current))}>
    <label>チャンネル<select value={id} onChange={e => {
      select(e.target.value);
      rename(channels.find(s => s.id === e.target.value)?.name ?? '');
      confirmDelete(false);
      setCombine('replace');
    }}>
      {save && <option value="">新規チャンネル</option>}
      {channels.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
    </select></label>
    {mismatch && <p role="alert">キャンバスのサイズが異なります。</p>}
    {deleting ? <p role="alert">「{current?.name}」を削除しますか？</p> : <>
      {save && <label>名前<input value={name} placeholder="選択範囲名" onChange={e => rename(e.target.value)} /></label>}
      {(save ? current : doc.selection) && <label>操作<select value={combine}
        onChange={e => setCombine(e.target.value as SelectionCombineMode)}>
        {Object.entries(modes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>}
      {!save && <label className="check"><input type="checkbox" checked={invert} onChange={() => flip(!invert)} />反転</label>}
      {current && <button type="button" className="mini" onClick={() => confirmDelete(true)}>チャンネルを削除...</button>}
    </>}
  </SelectionDialog>;
}
