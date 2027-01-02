import { useId, useRef, useState } from 'react';
import { extractStoryEntries } from '../../domain/manga/story-editor';
import type { FontCatalogError } from '../../platform/browser/font-catalog';
import { familyKey } from '../../platform/browser/font-family-css';
import { useStore } from '../../state/store';
import { refreshSystemFonts, useJapaneseFontCatalog } from './useJapaneseFontCatalog';

type Options = ReturnType<typeof useJapaneseFontCatalog>;
export function FontOptions({ fonts, value }: { fonts: Options; value?: string }) {
  const option = (name: string) => <option key={name} value={name}>{name}</option>;
  return <>
    {value && !fonts.available.includes(value) && <option disabled value={value}>{value}（一覧外）</option>}
    {!!fonts.custom.length && <optgroup label="カスタム書体">{fonts.custom.map(option)}</optgroup>}
    <optgroup label="標準・端末の書体">{fonts.system.map(option)}</optgroup>
  </>;
}

const errors: Record<FontCatalogError, string> = {
  unsupported: 'この環境ではカスタム書体を追加できません。',
  'invalid-name': '登録名は文字か数字を含む80文字以内にしてください。記号は - _ . ( ) ・ と空白が使えます。',
  'duplicate-family': 'この名前は使用中です。別の登録名にするか、登録済みの書体を削除してください。',
  'invalid-extension': 'TTF、OTF、WOFF、WOFF2 のファイルを選んでください。',
  'invalid-font': '書体の形式やファイルの長さが正しくありません。',
  'too-large': '20 MiB 以下のファイルを選んでください。',
  capacity: '登録上限（32書体、合計128 MiB）です。不要な書体を削除してください。',
  'read-failed': 'ファイルを読み取れませんでした。選び直してください。',
  'load-failed': '書体を読み込めませんでした。ファイルを確認してください。',
  'not-found': 'この書体はすでに削除されています。',
  'remove-failed': '削除できませんでした。再試行してください。',
};

export function CustomFontControls({ fonts }: { fonts: Options }) {
  const { catalog } = fonts;
  const fileInput = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File>();
  const [name, setName] = useState('');
  const [pending, setPending] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const [status, setStatus] = useState('');
  const [error, setError] = useState<FontCatalogError>();
  const errorId = useId();
  const nameError = error === 'invalid-name' || error === 'duplicate-family';

  async function add() {
    if (!file || !catalog || pending) return;
    setPending(true);
    setError(undefined);
    setStatus('');
    const result = await catalog.importCustomFont(file, name);
    if (!fileInput.current) return;
    setPending(false);
    if (!result.ok) {
      setError(result.code);
      const field = ['invalid-name', 'duplicate-family'].includes(result.code) ? nameInput : fileInput;
      requestAnimationFrame(() => field.current?.focus());
      return;
    }
    setStatus(`${result.value.family} を追加しました。`);
    fileInput.current.value = '';
    setFile(undefined);
    setName('');
    requestAnimationFrame(() => fileInput.current?.focus());
  }

  function remove(family: string) {
    if (!catalog) return;
    setError(undefined);
    setStatus('');
    if (confirm !== family && extractStoryEntries(useStore.getState().project)
      .some(entry => entry.fontFamily && familyKey(entry.fontFamily) === familyKey(family))) {
      setConfirm(family);
      return;
    }
    const result = catalog.removeCustomFont(family);
    if (!result.ok) return setError(result.code);
    setConfirm(undefined);
    setStatus(`${family} を削除しました。`);
    fileInput.current?.focus();
  }

  return <div className="font-controls">
    <button type="button" className="mini" disabled={fonts.loading} onClick={() => void refreshSystemFonts()}>端末の書体を取得</button>
    {fonts.message && <span role="status">{fonts.message}</span>}
    <strong>カスタム書体</strong>
    {!catalog ? (fonts.message || '読み込み中…') : !catalog.supportsCustomFonts() ? errors.unsupported : <>
      <span>このセッションのみ。書体ファイルは作品に保存されません。</span>
      <label>書体ファイル
        <input ref={fileInput} type="file" accept=".ttf,.otf,.woff,.woff2" disabled={pending}
          aria-describedby={error && !nameError ? errorId : undefined}
          onChange={e => {
            const next = e.target.files?.[0];
            setFile(next);
            setName(next?.name.replace(/\.[^.]*$/, '') ?? '');
            setError(undefined);
            setStatus('');
          }} />
      </label>
      <label>登録名
        <input ref={nameInput} type="text" value={name} disabled={pending} aria-invalid={nameError}
          aria-describedby={nameError ? errorId : undefined}
          onChange={e => { setName(e.target.value); setError(undefined); }} />
      </label>
      {error && <span id={errorId} role="alert">{errors[error]}</span>}
      <button type="button" className="mini" disabled={!file || pending} onClick={add}>追加</button>
      {(pending || status) && <span role="status">{pending ? '読み込み中…' : status}</span>}
      {fonts.custom.map(family => <div key={family} className="font-actions">
        <span>{family}</span>
        <button type="button" className="mini" aria-label={confirm === family ? 'キャンセル' : family + ' を削除'}
          aria-expanded={confirm === family} onClick={() => confirm === family ? setConfirm(undefined) : remove(family)}>
          {confirm === family ? 'キャンセル' : '削除'}
        </button>
        {confirm === family && <>
          <span>作品で使用中です。書体名と保存済みの画像は残ります。次の編集時には代替書体で描画されます。</span>
          <button type="button" className="mini" onClick={() => remove(family)}>削除</button>
        </>}
      </div>)}
    </>}
  </div>;
}
