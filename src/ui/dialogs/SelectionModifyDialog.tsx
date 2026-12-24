import { useEffect, useRef, useState } from 'react';
import { useStore } from '../../state/store';
import { NumericInput } from '../NumericInput';
import { modifiers, runCommand, type Modify } from '../selection-commands';
import type { StrokeLocation } from '../../tools/selection-ops';

export default function SelectionModifyDialog({ op, close }: { op: Modify; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [operation, setOperation] = useState(op);
  const [location, setLocation] = useState<StrokeLocation>('center');
  const [size, setSize] = useState(1);
  const stroke = operation === 'strokeSelection';
  const title = stroke ? '境界線を描く' : '選択範囲を変更';
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal?.();
    dialog.querySelector('input')?.select();
    return () => dialog.close?.();
  }, []);

  return (
    <dialog ref={ref} className="panel selection-dialog" role="dialog" aria-modal="true"
      aria-label={title} onCancel={close} onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Escape') { e.preventDefault(); close(); }
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
          e.preventDefault();
          e.target.form?.requestSubmit();
        }
      }}>
      <form noValidate onSubmit={e => {
        e.preventDefault();
        const input = e.currentTarget.querySelector('input')!;
        const px = Math.round(Math.max(1, Math.min(250, input.value === '' ? size : input.valueAsNumber)));
        const state = useStore.getState();
        runCommand(() => operation === 'strokeSelection'
          ? state.strokeSelection(px, state.primary, location) : state[operation](px));
        close();
      }}>
        <h3>{title}</h3>
        {!stroke && <label>変更方法
          <select value={operation} onChange={e => setOperation(e.target.value as Modify)}>
            {Object.entries(modifiers).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>}
        <label>{stroke || operation === 'borderSelectionBy' ? '幅' : '半径'} (px)
          <NumericInput min={1} max={250} value={size} commit={setSize} />
        </label>
        {stroke && <label>位置（描画色を使用）
          <select value={location} onChange={e => setLocation(e.target.value as StrokeLocation)}>
            <option value="inside">内側</option><option value="center">中央</option><option value="outside">外側</option>
          </select>
        </label>}
        <button className="mini" type="button" onClick={close}>キャンセル</button>
        <button className="mini" type="submit">適用</button>
      </form>
    </dialog>
  );
}
