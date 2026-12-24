import { useMemo, useState } from 'react';
import { activeLayer, createRasterLayer } from '../../core/document';
import { compositeAuto } from '../../core/gpu-compositor';
import { useStore } from '../../state/store';
import { refineSelectionMask } from '../../tools/select-and-mask';
import { Preview, previewFrame, SelectionDialog, Slider, type View } from './SelectionControls';

const outputs = { selection: '選択範囲', 'layer-mask': 'レイヤーマスク',
  'new-layer': '新規レイヤー', 'new-layer-with-mask': 'レイヤーマスクのある新規レイヤー' };
const controls = [
  ['edgeRadius', 'エッジの検出半径 (px)', 0, 50], ['smooth', '滑らかに', 0, 50],
  ['feather', 'ぼかし (px)', 0, 100], ['contrast', 'コントラスト (%)', 0, 100],
  ['shiftEdge', 'エッジをシフト (%)', -100, 100],
] as const;

export default function SelectAndMaskDialog({ close }: { close: () => void }) {
  const doc = useStore(s => s.doc);
  const { width, height, selection } = doc;
  const layer = activeLayer(doc);
  const data = useMemo(() => layer?.pixels ?? compositeAuto(doc).data, [doc, layer]);
  const frame = useMemo(() => previewFrame({ width, height, data }, selection?.mask), [doc, data]);
  const [view, change] = useState<View>('overlay');
  const [output, choose] = useState<keyof typeof outputs>('selection');
  const [params, update] = useState({ edgeRadius: 0, smooth: 0, feather: 0, contrast: 0, shiftEdge: 0, invert: false });
  const mask = useMemo(() => frame.mask && refineSelectionMask(
    frame.data, frame.mask, frame.width, frame.height, params, frame.scale,
  ), [frame, params]);
  if (!selection || !mask) return null;
  const apply = () => {
    const state = useStore.getState();
    const result = frame.scale === 1 ? mask : refineSelectionMask(data, selection.mask, width, height, params);
    const refined = { width, height, mask: result };
    if (output === 'selection') return state.setSelection(refined);
    if (output === 'layer-mask') return state.createMaskFromSelection(true, refined);
    const copy = createRasterLayer(width, height, (layer?.name ?? doc.name) + ' のコピー');
    copy.pixels!.set(data);
    if (output === 'new-layer-with-mask') copy.mask = result;
    else for (let i = 0; i < result.length; i++) copy.pixels![i*4+3] *= result[i] / 255;
    state.insertSelectionLayer(copy);
  };
  return <SelectionDialog title="選択とマスク" close={close} apply={apply}
    preview={<Preview {...{ frame, mask, view, change }} />}>
    {controls.map(([id, label, min, max]) => <Slider key={id} {...{ label, min, max }}
      value={params[id]} change={n => update({ ...params, [id]: n })} />)}
    <label className="check"><input type="checkbox" checked={params.invert}
      onChange={() => update({ ...params, invert: !params.invert })} />反転</label>
    <label>出力先<select value={output} onChange={e => choose(e.target.value as keyof typeof outputs)}>
      {Object.entries(outputs).map(([id, name]) => <option key={id} value={id}
        disabled={id === 'layer-mask' && (!layer || layer.locked)}>{name}</option>)}
    </select></label>
  </SelectionDialog>;
}
