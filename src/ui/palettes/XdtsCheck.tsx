import { useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { pickFileHandle } from '../../io/files';
import { useStore } from '../../state/store';

export function XdtsCheck() {
  const pending = useRef<symbol>();
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<ReactElement>();
  const [notice, setNotice] = useState('');
  useLayoutEffect(() => {
    const unsubscribe = useStore.subscribe((state, previous) => {
      if (state.doc.id === previous.doc.id && state.pageSession === previous.pageSession) return;
      pending.current = undefined;
      setBusy(false);
      setReport(undefined);
      setNotice('');
    });
    return () => { pending.current = undefined; unsubscribe(); };
  }, []);

  async function check() {
    if (pending.current) return;
    const token = pending.current = Symbol();
    const current = () => pending.current === token;
    setBusy(true);
    try {
      const [file, { checkSheet, XdtsReport }] = await Promise.all([
        pickFileHandle('.xdts').catch(() => undefined), import('./XdtsReport'),
      ]);
      if (!current() || file === null) return;
      const result = await checkSheet(file, current);
      if (current() && result) {
        setNotice('');
        setReport(<XdtsReport name={file?.name ?? 'ファイル未選択'} result={result} />);
      }
    } catch {
      if (current()) setNotice('検証機能を読み込めませんでした。もう一度お試しください。');
    } finally {
      if (current()) {
        pending.current = undefined;
        setBusy(false);
      }
    }
  }

  return <>
    <button className="ex-btn" type="button" aria-busy={busy} disabled={busy}
      style={{ whiteSpace: 'normal', minHeight: 44 }} onClick={() => void check()}>XDTS検証・読込チェック</button>
    <div aria-live="polite" className="ex-status">{busy ? 'XDTS を確認中…' : notice}</div>
    {report}
  </>;
}
