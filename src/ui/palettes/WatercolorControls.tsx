import { normalizeWatercolor } from '../../engine/watercolor';
import { useStore } from '../../state/store';

export function WatercolorControls() {
  const brush = useStore(s => s.brush);
  const setBrush = useStore(s => s.setBrush);
  const { watercolorEdge: edge, waterColorMixMode } = normalizeWatercolor(brush);
  return <>
    <label className="ex-row">混色方式
      <select disabled={!brush.waterColor} value={waterColorMixMode ?? 'linear'}
        onKeyDown={e => {
          if (e.altKey || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
          e.preventDefault();
          setBrush({ waterColorMixMode: e.key === 'ArrowDown' ? 'subtractive' : 'linear' });
        }}
        onChange={e => setBrush({ waterColorMixMode: e.target.value === 'linear' ? 'linear' : 'subtractive' })}>
        <option value="linear">リニア</option>
        <option value="subtractive">減法</option>
      </select>
    </label>
    <label className="ex-row">水彩境界
      <input type="checkbox" checked={!!edge} onChange={e => setBrush({
        watercolorEdge: e.target.checked ? normalizeWatercolor({ watercolorEdge: {} }).watercolorEdge : null,
      })} />
    </label>
    {edge && ([
      ['rangePx', '範囲'], ['darkness', '暗さ'], ['opacityBoost', '不透明度ブースト'],
    ] as const).map(([field, label]) => {
      const px = field === 'rangePx';
      const scale = px ? 1 : 100;
      const value = Math.round(edge[field] * scale);
      return <label key={field}>
        <span className="ex-row">{label}<span>{value}{px ? ' px' : '%'}</span></span>
        <input type="range" aria-label={label} min={px ? 1 : 0} max={px ? 10 : 100} step={1}
          value={value} onChange={e => setBrush({ watercolorEdge: {
            ...edge, [field]: Number(e.target.value) / scale,
          } })} />
      </label>;
    })}
  </>;
}
