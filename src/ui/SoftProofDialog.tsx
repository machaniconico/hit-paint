import { useEffect, useRef, useState } from 'react';
import { rgbaToHex, hexToRgba } from '../color/color';
import { CMYK_PRINT_PROFILES } from '../color/print-profiles';
import { createSoftProofTransform } from '../color/soft-proof';
import { importSoftProofIcc, MAX_SOFT_PROOF_ICC_BYTES as cap } from '../color/soft-proof-icc';
import { proofIntents } from '../color/soft-proof-settings';
import { useStore } from '../state/store';

const intents = ['知覚的', '相対的な色域を維持', '彩度', '絶対的な色域を維持'];
const count = new Intl.NumberFormat('ja-JP');
const percent = (n: number) => (n * 100).toFixed(1) + '%';

function Diagnostics() {
  const frame = useStore(s => s.softProofPreview);
  if (frame.kind !== 'ready') return <p>{frame.kind === 'off' ? '表示はオフ'
    : frame.kind === 'pending' ? '準備中' : 'プレビューを表示できません'}</p>;
  const s = frame.summary;
  return <dl className="tabular-nums">
    <dt>色域外画素</dt><dd>{count.format(s.outOfGamutPixels)}</dd>
    <dt>総インキ量超過画素</dt><dd>{count.format(s.tacExceedingPixels)}</dd>
    <dt>対象画素</dt><dd>{count.format(s.totalOpaquePixels)}</dd>
    <dt>最大総インキ量</dt><dd>{percent(s.maxObservedTac)}</dd>
    <dt>色域外率</dt><dd>{percent(s.outOfGamutRatio)}</dd>
  </dl>;
}

function IccControls() {
  const p = useStore(s => s.softProof);
  const session = useStore(s => s.pageSession);
  const ticket = useRef(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const fallback = p.customIcc && createSoftProofTransform(p, p.customIcc).target === 'builtin-fallback';
  useEffect(() => {
    setPending(false);
    setError('');
    return () => { ticket.current++; };
  }, [session]);

  function choose() {
    const id = ++ticket.current;
    const current = () => id === ticket.current && session === useStore.getState().pageSession;
    setError('');
    setPending(true);
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.icc,.icm';
    input.oncancel = () => { if (current()) setPending(false); };
    input.onchange = async () => {
      if (!current()) return;
      try {
        const file = input.files?.[0];
        if (!file) return;
        if (file.size > cap) throw new Error('4 MiB 以下のファイルを選択してください。');
        const bytes = await file.slice(0, cap + 1).arrayBuffer();
        if (!current()) return;
        const result = importSoftProofIcc(new Uint8Array(bytes), file.name);
        if (result.ok) useStore.getState().setSoftProofCustomIcc(result.profile);
        else setError(result.reason === 'unsupported-color-space' ? 'RGB または CMYK のプロファイルを選択してください。'
          : 'ICCファイルの形式とサイズ（4 MiB 以下）を確認してください。');
      } catch (err) {
        if (current()) setError('読み込めませんでした。' + (err instanceof Error ? err.message : ''));
      } finally {
        if (current()) setPending(false);
      }
    };
    input.click();
  }

  return <section>
    <button type="button" className="mini" onClick={choose}>ICCプロファイルを読み込む</button>
    <button type="button" className="mini" disabled={!pending && !p.customIcc} onClick={() => {
      ticket.current++;
      setPending(false);
      setError('');
      useStore.getState().setSoftProofCustomIcc(null);
    }}>ICCを解除</button>
    {pending && <p role="status">読み込み中…</p>}
    {error && <p role="alert">{error}</p>}
    {p.customIcc && <p>{p.customIccName}（{p.customIcc.colorSpace}）<br />
      {fallback ? 'ICC未対応のため内蔵プロファイルで表示' : 'ICC変換 · プレビューのみ'}</p>}
  </section>;
}

export function SoftProofDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const p = useStore(s => s.softProof);
  const patch = useStore(s => s.setSoftProofSettings);
  const flags = useStore(s => s.setSoftProofFlags);
  const [draft, setDraft] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const absolute = p.intent === 'absolute-colorimetric';
  const color = p.warningColor;
  const session = useStore(s => s.pageSession);
  useEffect(() => { setDraft(undefined); setInvalid(false); }, [session, p.gamutThreshold]);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal?.();
    dialog.querySelector('input')?.focus();
    return () => dialog.close?.();
  }, []);
  function close() {
    ref.current?.close?.();
    onClose();
  }
  function commit(input: HTMLInputElement) {
    const n = input.valueAsNumber;
    const valid = n >= 0 && n <= 442;
    if (valid) patch({ gamutThreshold: n });
    setInvalid(!valid);
    setDraft(undefined);
  }
  return <dialog ref={ref} role="dialog" aria-modal="true" aria-label="ソフトプルーフ設定"
    className="panel selection-dialog proof-dialog" onCancel={e => { e.preventDefault(); close(); }}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      if (e.key === 'Tab') {
        const items = e.currentTarget.querySelectorAll<HTMLElement>('input:enabled, select:enabled, button:enabled');
        const first = items[0], last = items[items.length - 1];
        if (e.target === (e.shiftKey ? first : last)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
    }}>
    <h3>ソフトプルーフ設定</h3>
    <label>CMYKソフトプルーフ表示<input type="checkbox" checked={p.enabled} onChange={e => flags({ enabled: e.target.checked })} /></label>
    <label><span>印刷プロファイル</span><select value={p.profileId} onChange={e => patch({ profileId: e.target.value as typeof p.profileId })}>
      {Object.values(CMYK_PRINT_PROFILES).map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </select></label>
    <p>内蔵プロファイルは近似表示と CMYK 書き出しに使用します。</p>
    <label><span>レンダリングインテント</span><select value={p.intent} onChange={e => patch({ intent: e.target.value as typeof p.intent })}>
      {proofIntents.map((id, i) => <option key={id} value={id}>{intents[i]}</option>)}
    </select></label>
    <label>用紙色をシミュレート<input type="checkbox" checked={absolute || p.simulatePaperWhite} disabled={absolute}
      onChange={e => patch({ simulatePaperWhite: e.target.checked })} /></label>
    <label>黒点をシミュレート<input type="checkbox" checked={p.simulateBlackPoint} onChange={e => patch({ simulateBlackPoint: e.target.checked })} /></label>
    <section>
      <label>色域外警告<input type="checkbox" checked={p.gamutWarning} onChange={e => flags({ gamutWarning: e.target.checked })} /></label>
      <label>総インキ量警告<input type="checkbox" checked={p.tacWarning} onChange={e => flags({ tacWarning: e.target.checked })} /></label>
      <label>色域外判定しきい値<input type="number" min={0} max={442} step="any" value={draft ?? p.gamutThreshold}
        aria-describedby="proof-threshold" onChange={e => { setDraft(e.target.value); setInvalid(false); }}
        onBlur={e => commit(e.currentTarget)} onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); commit(e.currentTarget); }
        }} /></label>
      <p id="proof-threshold" role={invalid ? 'alert' : undefined}>{invalid ? '0〜442 の数値を入力してください。' : 'RGB 値の距離（0〜442）'}</p>
      <label>警告色<input type="color" value={rgbaToHex(color)}
        onChange={e => patch({ warningColor: hexToRgba(e.target.value, useStore.getState().softProof.warningColor.a) })} /></label>
      <label><span>警告色の不透明度</span><input aria-label="警告色の不透明度" type="range" min={0} max={255} step={1} value={color.a}
        onChange={e => patch({ warningColor: { ...useStore.getState().softProof.warningColor, a: e.target.valueAsNumber } })} />
        <span className="tabular-nums">{color.a}</span></label>
    </section>
    <IccControls />
    <section><h4>印刷診断</h4><Diagnostics /></section>
    <button type="button" className="mini" onClick={close}>閉じる</button>
  </dialog>;
}
