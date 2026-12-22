import { NumericInput } from '../NumericInput';
import { useStore } from '../../state/store';

export function SelectionOptions() {
  const tool = useStore(s => s.tool);
  const o = useStore(s => s.selectionOptions);
  const update = useStore(s => s.setSelectionOptions);
  const number = (field: 'feather' | 'fixedWidth' | 'fixedHeight' | 'ratioWidth' | 'ratioHeight' | 'wandTolerance',
    label: string, min = 1, max = 32768) => (
    <label>{label}
      <NumericInput key={field} min={min} max={max} value={o[field]} commit={v => update({ [field]: v })} />
    </label>
  );
  const check = (field: 'antiAlias' | 'wandContiguous' | 'wandSampleAllLayers', label: string) => (
    <label className="check"><input type="checkbox" checked={o[field]}
      onChange={e => update({ [field]: e.target.checked })} />{label}</label>
  );
  return (
    <section className="panel" aria-label="選択ツール設定">
      <h3>選択範囲</h3>
      <label>モード
        <select value={o.mode} onChange={e => update({ mode: e.target.value as typeof o.mode })}>
          <option value="replace">置換</option><option value="add">追加</option>
          <option value="subtract">除外</option><option value="intersect">交差</option>
        </select>
      </label>
      {number('feather', 'ぼかし (px)', 0, 250)}
      {tool !== 'select-rect' && check('antiAlias', 'アンチエイリアス')}
      {tool === 'magic-wand' && <>
        {number('wandTolerance', '許容値', 0, 255)}
        {check('wandContiguous', '隣接ピクセルのみ')}
        {check('wandSampleAllLayers', '全レイヤーを参照')}
        <label>サンプル範囲
          <select value={o.wandSampleSize} onChange={e => update({ wandSampleSize: Number(e.target.value) as 1 | 3 | 5 })}>
            {[1, 3, 5].map(n => <option key={n} value={n}>{n} × {n}</option>)}
          </select>
        </label>
      </>}
      {(tool === 'select-rect' || tool === 'select-ellipse') && <>
        <label>スタイル
          <select value={o.marqueeStyle} onChange={e => update({ marqueeStyle: e.target.value as typeof o.marqueeStyle })}>
            <option value="normal">標準</option><option value="fixed-ratio">縦横比を固定</option>
            <option value="fixed-size">サイズを固定</option>
          </select>
        </label>
        {o.marqueeStyle === 'fixed-size' && <>{number('fixedWidth', '幅 (px)')}{number('fixedHeight', '高さ (px)')}</>}
        {o.marqueeStyle === 'fixed-ratio' && <>{number('ratioWidth', '幅の比率')}{number('ratioHeight', '高さの比率')}</>}
        <small>ドラッグ中に Shift で正方形・正円、Alt で中心から描画、Space で移動</small>
      </>}
    </section>
  );
}
