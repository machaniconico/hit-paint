import { useMemo, useState } from 'react';
import { compositeAuto } from '../../core/gpu-compositor';
import { useStore } from '../../state/store';
import { computeColorRangeMask, type ColorRangePreset } from '../../tools/color-range';
import type { RGBA } from '../../types';
import { toHex } from '../../color/swatches';
import { Preview, previewFrame, SelectionDialog, Slider, type View } from './SelectionControls';

const presets: Record<ColorRangePreset, string> = {
  sampled: '指定色域', reds: 'レッド', yellows: 'イエロー', greens: 'グリーン', cyans: 'シアン',
  blues: 'ブルー', magentas: 'マゼンタ', highlights: 'ハイライト', midtones: '中間調', shadows: 'シャドウ', opacity: '不透明度',
};

export default function ColorRangeDialog({ close }: { close: () => void }) {
  const doc = useStore(s => s.doc);
  const source = useMemo(() => compositeAuto(doc), [doc]);
  const frame = useMemo(() => previewFrame(source), [source]);
  const [view, change] = useState<View>('overlay');
  const [preset, choose] = useState<ColorRangePreset>('sampled');
  const [samples, include] = useState<RGBA[]>([]);
  const [excludedSamples, exclude] = useState<RGBA[]>([]);
  const [fuzziness, adjust] = useState(40);
  const [invert, flip] = useState(false);
  const options = useMemo(() => ({ preset, samples, excludedSamples, fuzziness, invert }),
    [preset, samples, excludedSamples, fuzziness, invert]);
  const mask = useMemo(() => computeColorRangeMask(frame.data, frame.width, frame.height, options), [frame, options]);
  const sampled = preset === 'sampled';
  const { width, height, data } = source;
  function pick(u: number, v: number, add: boolean, remove: boolean) {
    const pos = (n: number, size: number) => Math.min(size - 1, Math.max(0, Math.floor(n * size) || 0));
    const x = pos(u, width), y = pos(v, height);
    const i = (y * width + x) * 4;
    const color = { r: data[i], g: data[i+1], b: data[i+2], a: data[i+3] };
    if (remove) exclude([...excludedSamples, color]);
    else if (add) include([...samples, color]);
    else { include([color]); exclude([]); }
  }
  return <SelectionDialog title="色域指定" close={close} disabled={sampled && !samples.length}
    apply={() => useStore.getState().setSelection({ width, height,
      mask: frame.scale === 1 ? mask : computeColorRangeMask(data, width, height, options) })}
    preview={<Preview {...{ frame, view, change, mask }} sample={sampled ? pick : undefined} hint={sampled && <p>クリックで採取　Shift で追加　Alt で除外</p>} />}>
    <label>選択色<select value={preset} onChange={e => choose(e.target.value as ColorRangePreset)}>
      {Object.entries(presets).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select></label>
    {preset !== 'opacity' && <Slider label="許容量" value={fuzziness} max={200} change={adjust} />}
    <label className="check"><input type="checkbox" checked={invert} onChange={() => flip(!invert)} />反転</label>
    {sampled && <>
      {[samples, excludedSamples].map((list, i) => <div className="sample-row" key={i}>
        {i ? '除外色' : '採取色'} ({list.length})
        {list.map((c, j) => <span key={j} title={toHex(c)} aria-label={toHex(c)} style={{ background: toHex(c) }} />)}
      </div>)}
      <button className="mini" type="button" disabled={!samples.length && !excludedSamples.length}
        onClick={() => { include([]); exclude([]); }}>サンプルをクリア</button>
    </>}
  </SelectionDialog>;
}
