import { useState } from 'react';
import { useStore } from '../state/store';
import { NumericInput } from './NumericInput';
import { ModifyDialog, runCommand, type Modify } from './selection-modify';
import '../styles/selection-bar.css';

const modes = { replace: '置換', add: '追加', subtract: '除外', intersect: '交差' } as const;

export default function SelectionOptionsBar() {
  const tool = useStore(s => s.tool);
  const quick = useStore(s => s.quickMaskMode);
  const selected = useStore(s => !!s.doc.selection);
  const o = useStore(s => s.selectionOptions);
  const update = useStore(s => s.setSelectionOptions);
  const [modify, open] = useState<Modify | null>(null);
  const number = (field: 'feather' | 'fixedWidth' | 'fixedHeight' | 'ratioWidth' | 'ratioHeight' |
    'wandTolerance' | 'quickSize' | 'magneticWidth' | 'magneticContrast' | 'magneticInterval',
    label: string, min = 1, max = 32768) => (
    <label>{label}<NumericInput key={field} min={min} max={max} value={o[field]}
      commit={value => update({ [field]: value })} /></label>
  );
  const check = (field: 'antiAlias' | 'wandContiguous' | 'wandSampleAllLayers', label: string) => (
    <label><input type="checkbox" checked={o[field]} onChange={e => update({ [field]: e.target.checked })} />{label}</label>
  );
  const modeButton = (mode: keyof typeof modes, label: string) =>
    <button key={mode} type="button" aria-pressed={o.mode === mode} onClick={() => update({ mode })}>{label}</button>;

  return <div className="selection-bar" role="group" aria-label="選択オプション">
    <div className="selection-fields">
      <div role="group" aria-label="選択モード">
        {(Object.keys(modes) as (keyof typeof modes)[]).map(id => modeButton(id, modes[id]))}
      </div>
      {number('feather', 'ぼかし (px)', 0, 250)}
      {check('antiAlias', 'アンチエイリアス')}
      {(tool === 'select-rect' || tool === 'select-ellipse') && <>
        <label>スタイル
          <select value={o.marqueeStyle} onChange={e => update({ marqueeStyle: e.target.value as typeof o.marqueeStyle })}>
            <option value="normal">標準</option><option value="fixed-ratio">縦横比固定</option>
            <option value="fixed-size">固定サイズ</option>
          </select>
        </label>
        {o.marqueeStyle === 'fixed-ratio' && <>{number('ratioWidth', 'W')}{number('ratioHeight', 'H')}</>}
        {o.marqueeStyle === 'fixed-size' && <>{number('fixedWidth', 'W (px)')}{number('fixedHeight', 'H (px)')}</>}
      </>}
      {tool === 'magic-wand' && <>
        {number('wandTolerance', '許容値', 0, 255)}
        {check('wandContiguous', '隣接')}
        <label>サンプル
          <select value={o.wandSampleSize} onChange={e => update({ wandSampleSize: Number(e.target.value) as 1 | 3 | 5 })}>
            {[1, 3, 5].map(n => <option key={n} value={n}>{n}×{n}</option>)}
          </select>
        </label>
      </>}
      {tool === 'quick-select' && number('quickSize', 'サイズ', 1, 1000)}
      {(tool === 'quick-select' || tool === 'magic-wand') && check('wandSampleAllLayers', '全レイヤー対象')}
      {tool === 'select-magnetic' && <>
        {number('magneticWidth', '幅', 1, 100)}
        {number('magneticContrast', 'コントラスト (%)', 0, 100)}
        {number('magneticInterval', '間隔', 1, 250)}
      </>}
    </div>
    <div className="selection-actions">
      <button disabled={!selected && !quick} onClick={() => open('growSelectionBy')}>変更...</button>
      <button disabled={!selected || quick} onClick={() => open('strokeSelection')}>境界線...</button>
      <button disabled={!selected || quick} onClick={() => open('select-and-mask')}>選択とマスク...</button>
      <button aria-pressed={quick} onClick={() => runCommand(useStore.getState().toggleQuickMaskMode)}>クイックマスク (Q)</button>
    </div>
    {modify && <ModifyDialog op={modify} close={() => open(null)} />}
  </div>;
}
