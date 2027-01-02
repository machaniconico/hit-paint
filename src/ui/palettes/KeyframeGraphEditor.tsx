import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { clampCamera, type CameraKeyframe, type CameraTrack } from '../../domain/anim/camera2d';
import {
  cameraCurvePoint, clampCameraFrame, deleteCameraKey, duplicateCameraKey, insertCameraKey, moveCameraKey,
  normalizeBezier, presets, sampleCameraCurve, setCameraBezier, type CameraChannel, type CurveMode,
  type EditResult, type PresetId,
} from '../../domain/anim/graph-editor';
import { markEscapeHandled } from '../menu-popover';
import './keyframe-graph-editor.css';

interface Props {
  keys: readonly CameraKeyframe[];
  track: CameraTrack;
  frame: number;
  count: number;
  candidate: number | null;
  collision: boolean;
  notice: string;
  seek: (target: number) => boolean;
  commit: (result: EditResult, follow?: boolean) => boolean;
  begin: (source: number | null, release: () => void) => ((result: EditResult, finish: boolean) => boolean) | undefined;
  cancel: () => void;
}
const channels = { x: 'パンX', y: 'パンY', zoom: 'ズーム', rotationDeg: '回転' };
const names = Object.keys(channels) as CameraChannel[];
const labels = { linear: 'リニア', ease: 'イーズ', easeIn: 'イーズイン', easeOut: 'イーズアウト',
  easeInOut: 'イーズインアウト', overshoot: 'オーバーシュート' };
const presetIds = Object.keys(labels) as PresetId[];
const arrows: Record<string, [number, number]> = {
  ArrowUp: [0, 1], ArrowDown: [0, -1], ArrowLeft: [-1, 0], ArrowRight: [1, 0],
};
function consume(e: KeyboardEvent) {
  e.preventDefault();
  e.stopPropagation();
  if (e.key === 'Escape') markEscapeHandled(e.nativeEvent);
}
const composing = (e: KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;
const format = (v: number | null) => v === null ? '未定義' :
  Math.abs(v) > 1e12 ? (v < 0 ? '−…' : '+…') : String(Number(v.toPrecision(6)));

function Field({ label, value, disabled, apply, action }: {
  label: string; value: number; disabled?: boolean; apply: (n: number) => void; action?: string;
}) {
  const [text, setText] = useState<string>();
  const id = useId();
  useLayoutEffect(() => setText(undefined), [value, disabled]);
  const invalid = text !== undefined && (!text.trim() || !Number.isFinite(Number(text)));
  const save = () => {
    if (invalid || disabled) return;
    apply(Number(text ?? value));
    setText(undefined);
  };
  return <div className="kg-field">
    <label>{label}
      <input aria-label={label} type="number" step="any" disabled={disabled} value={text ?? value}
        aria-invalid={invalid} aria-describedby={invalid ? id : undefined} data-camera-editing={text !== undefined}
        onChange={e => setText(e.target.value)}
        onBlur={() => { if (!action && text !== undefined) save(); }}
        onKeyDown={e => {
          if (composing(e)) return;
          if (e.key === 'Enter') { consume(e); save(); }
          if (e.key === 'Escape' && text !== undefined) { consume(e); setText(undefined); }
        }} />
    </label>
    {action && <button type="button" className="ex-btn" disabled={disabled || invalid} onClick={save}>{action}</button>}
    {invalid && <span id={id} aria-live="polite">有限の数値を入力してください</span>}
  </div>;
}

function axis(values: number[], padding: number, bottom: number, limit = 1e12) {
  let min = Infinity, max = -Infinity;
  for (const v of values) {
    const n = clampCamera(v, -limit, limit);
    min = Math.min(min, n);
    max = Math.max(max, n);
  }
  if (!values.length) min = max = 0;
  if (max === min) { min -= padding; max += padding; }
  // Scale before subtracting opposite, near-maximum finite Bezier handles.
  const divisor = Number.isFinite(max - min) ? 1 : 2;
  const scale = (bottom - 14) / (max / divisor - min / divisor);
  return { min, max, scale: scale / divisor,
    y: (n: number) => bottom - (clampCamera(n, min, max) / divisor - min / divisor) * scale };

}
function inverse(svg: SVGSVGElement) {
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  try {
    const m = svg.getScreenCTM()?.inverse();
    if (!m || m.a * m.d === m.b * m.c || ![m.a, m.b, m.c, m.d, m.e, m.f].every(Number.isFinite)) return;
    return (x: number, y: number) => ({ x: x * m.a + y * m.c + m.e, y: x * m.b + y * m.d + m.f });
  } catch { return; }
}
interface Drag {
  id: number;
  source: number | null;
  raf?: number;
  axis: ReturnType<typeof axis>;
  update: (x: number, y: number, finish: boolean) => void;
}

export default function KeyframeGraphEditor({ keys, track, frame, count, candidate, collision, notice,
  seek, commit, begin, cancel }: Props) {
  const id = useId();
  const [channel, setChannel] = useState<CameraChannel>('x');
  const [mode, setMode] = useState<CurveMode>('value');
  const velocity = mode === 'velocity';
  const unit = (channel === 'zoom' ? '×' : channel === 'rotationDeg' ? '°' : 'px') + (velocity ? '/コマ' : '');
  const plot = useRef<SVGSVGElement>(null);
  const drag = useRef<Drag>();
  const [active, setActive] = useState(false);
  const focusFrame = useRef<number>();
  const capturedClick = useRef(false);
  const focusedKey = useRef<number>();
  const [width, setWidth] = useState(200);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(plot.current!);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => () => cancel(), []);
  const last = Math.max(0, count - 1);
  const x = (f: number) => 14 + 172 * f / Math.max(1, last);
  const runs = useMemo(() => sampleCameraCurve(track, channel, mode, [0, last],
    Math.min(1024, Math.max(128, Math.ceil(width * 2)))), [track, channel, mode, last, width]);
  const range = useMemo(() => {
    const values = runs.flatMap(r => r.samples.flatMap(s => s.value === null ? [] : [s.value]));
    if (velocity) values.push(0);
    return axis(values, channel === 'zoom' ? 0.25 : 10, 118);
  }, [runs, channel, velocity]);
  const yAxis = drag.current && drag.current.source !== null ? drag.current.axis : range;
  const visible = useMemo(() => track.keys.filter(k => k.frame < count), [track, count]);
  const selected = candidate ?? frame;
  const key = visible.find(k => k.frame === selected);
  const valueAt = (f: number) => cameraCurvePoint(track, channel, 'value', f)!;
  const markers = useMemo(() => visible.map(k => {
    const value = valueAt(k.frame);
    return { frame: k.frame, value, x: x(k.frame), y: velocity ? 135 : yAxis.y(value) };
  }), [visible, channel, last, velocity, yAxis]);
  const [start, setStart] = useState<number>();
  const current = keys.find(k => k.frame === frame && frame < count);
  useLayoutEffect(() => {
    if (current) setStart(frame);
    else if (start !== undefined && (!keys.some(k => k.frame === start) || start >= count)) setStart(undefined);
    if (focusedKey.current !== undefined && !active && !visible.some(k => k.frame === focusedKey.current)) {
      focusedKey.current = undefined;
      if (document.activeElement === document.body) plot.current?.focus({ preventScroll: true });
    }
    if (focusFrame.current !== undefined) {
      const marker = plot.current?.querySelector<SVGGElement>(`[data-frame="${focusFrame.current}"]`);
      (marker ?? plot.current)?.focus({ preventScroll: true });
      focusFrame.current = undefined;
    }
  }, [keys, frame, count, current, start, active]);
  const segment = visible.find(k => k.frame === (candidate ?? current?.frame ?? start));
  const editable = !!segment && segment !== visible[visible.length - 1];
  const bezier = normalizeBezier(segment?.bezier);
  const preset = presetIds.find(p => presets[p].every((n, i) => n === bezier[i]));
  const bezAxis = drag.current?.source === null ? drag.current.axis : axis([0, 1, bezier[1], bezier[3]], 1, 102, Number.MAX_VALUE);
  const bx = (v: number) => 14 + 172 * v;
  const by = bezAxis.y;
  const controls = (i: number, a: number, b: number) => {
    const tuple = [...bezier];
    tuple[i] = a;
    tuple[i + 1] = b;
    return setCameraBezier(keys, segment!.frame, count, tuple);
  };
  const duplicate = useMemo(() => {
    if (!current) return null;
    const taken = new Set(keys.map(k => k.frame));
    for (let i = frame + 1; i < count; i++) if (!taken.has(i)) return i;
    for (let i = frame - 1; i >= 0; i--) if (!taken.has(i)) return i;
    return null;
  }, [keys, frame, count, current]);
  const follow = (result: EditResult) => {
    if (!active && commit(result, true)) {
      focusFrame.current = result.selectedFrame ?? -1;
      if (result.status === 'unchanged') focusFrame.current = undefined;
    }
  };
  const move = (to: number, value?: number) => follow(moveCameraKey(keys, frame, to, count,
    value === undefined ? undefined : { channel, value }));
  const remove = () => follow(deleteCameraKey(keys, frame, count));

  function down(e: PointerEvent<SVGGElement>, handle?: number) {
    if (drag.current || e.button !== 0 || e.isPrimary === false) return;
    const svg = e.currentTarget.ownerSVGElement!;
    const convert = inverse(svg);
    if (!convert) return;
    const p = convert(e.clientX, e.clientY);
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    const distance = (m: typeof markers[number]) => Math.hypot(p.x - m.x, p.y - m.y);
    const focused = document.activeElement?.getAttribute('data-frame');
    const hit = markers.filter(m => distance(m) <= 12).sort((a, b) =>
      Number(String(b.frame) === focused) - Number(String(a.frame) === focused) ||
      distance(a) - distance(b) || a.frame - b.frame)[0];
    const source = handle === undefined ? hit?.frame ?? Number(e.currentTarget.dataset.frame) : null;
    const target = source === null ? e.currentTarget : svg.querySelector<SVGGElement>(`[data-frame="${source}"]`)!;
    e.preventDefault();
    const pointer = e.pointerId;
    try { svg.setPointerCapture(pointer); } catch { return; }
    const release = () => {
      const old = drag.current;
      drag.current = undefined;
      if (old?.raf !== undefined) cancelAnimationFrame(old.raf);
      if (svg.hasPointerCapture(pointer)) svg.releasePointerCapture(pointer);
      if (target.isConnected && svg.closest('.keyframe-graph-editor')?.contains(document.activeElement)) {
        target.focus({ preventScroll: true });
      }
      setActive(false);
    };
    capturedClick.current = source !== null;
    // Blur may save the focused field synchronously. begin rejects a stale key snapshot.
    target.focus({ preventScroll: true });
    const publish = begin(source, release);
    if (!publish) { release(); return; }
    setActive(true);
    drag.current = { id: pointer, source, axis: source === null ? bezAxis : yAxis,
      update(clientX, clientY, finish) {
        const q = convert(clientX, clientY);
        if (!Number.isFinite(q.x) || !Number.isFinite(q.y)) { cancel(); return; }
        const dx = (q.x - p.x) / 172, dy = p.y - q.y;
        const result = handle !== undefined
          ? controls(handle, bezier[handle] + dx, bezier[handle + 1] + dy / bezAxis.scale)
          : moveCameraKey(keys, source!, source! + dx * last, count,
            velocity || !dy ? undefined : { channel, value: valueAt(source!) + dy / yAxis.scale });
        const ok = publish(result, finish);
        if (finish && source !== null) focusFrame.current = ok ? result.selectedFrame ?? source : source;
      },
    };
  }
  const abort = (e: PointerEvent) => { if (drag.current?.id === e.pointerId) cancel(); };
  const events = {
    onPointerCancel: abort, onLostPointerCapture: abort,
    onPointerMove(e: PointerEvent) {
      const d = drag.current;
      if (!d || d.id !== e.pointerId) return;
      if (d.raf !== undefined) cancelAnimationFrame(d.raf);
      d.raf = requestAnimationFrame(() => {
        if (drag.current === d) d.update(e.clientX, e.clientY, false);
      });
    },
    onPointerUp(e: PointerEvent) {
      const d = drag.current;
      if (!d || d.id !== e.pointerId) return;
      if (d.raf !== undefined) cancelAnimationFrame(d.raf);
      d.update(e.clientX, e.clientY, true);
    },
  };
  function keyDown(e: KeyboardEvent<SVGSVGElement>) {
    if (composing(e) || active) return;
    const f = (e.target as SVGElement).dataset.frame;
    if (f !== undefined && (e.key === 'Enter' || e.key === ' ')) { consume(e); seek(Number(f)); return; }
    if (!key || (f !== undefined && Number(f) !== frame)) return;
    if (e.key === 'Delete') { consume(e); remove(); return; }
    const dir = arrows[e.key];
    if (!dir || (velocity && dir[1]) || (count <= 1 && dir[0])) return;
    consume(e);
    const step = e.shiftKey ? 10 : 1;
    move(frame + dir[0] * step, dir[1] ? valueAt(frame) + dir[1] * step * (channel === 'zoom' ? 0.01 : 1) : undefined);
  }
  const path = useMemo(() => runs.map((r, i) => {
    let pen = 'M';
    const commands = r.samples.map(s => {
      if (s.value === null) { pen = 'M'; return ''; }
      const command = pen + x(s.frame).toFixed(2) + ' ' + yAxis.y(s.value).toFixed(2);
      pen = 'L';
      return command;
    });
    const end = r.samples[r.samples.length - 1];
    if (r.jumpAfter) commands.push('L' + x(end.frame) + ' ' + yAxis.y(valueAt(end.frame)));
    return <path key={i} className="kg-curve" d={commands.join(' ')} />;
  }), [runs, yAxis]);
  const clipped = useMemo(() => {
    let low = false, high = false;
    for (const run of runs) for (const { value } of run.samples) {
      if (value !== null && value > 1e12) high = true;
      if (value !== null && value < -1e12) low = true;
    }
    return { low, high };
  }, [runs]);
  const read = cameraCurvePoint(track, channel, mode, frame);
  return <div className="keyframe-graph-editor" data-camera-editing={active}
    data-graph-delete-scope={active ? '' : undefined}
    onKeyDownCapture={e => {
      if (active && e.key === 'Escape' && !composing(e)) { consume(e); cancel(); }
    }}
    onKeyDown={e => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      const target = e.target as Element;
      if ((drag.current || target.closest('[data-graph-delete-scope]')) &&
          !target.closest('input, textarea, select, [contenteditable]')) consume(e);
    }}>
    <div role="tablist" aria-label="カメラチャンネル">
      {names.map((ch, i) => <button type="button" className="ex-btn" key={ch} id={id + ch} role="tab"
        aria-selected={channel === ch} aria-controls={id} tabIndex={channel === ch ? 0 : -1}
        onClick={() => { cancel(); setChannel(ch); }}
        onKeyDown={e => {
          if (composing(e)) return;
          const index = { ArrowLeft: (i + 3) % 4, ArrowRight: (i + 1) % 4, Home: 0, End: 3 }[e.key];
          if (index === undefined) return;
          consume(e);
          cancel();
          setChannel(names[index]);
          document.getElementById(id + names[index])?.focus();
        }}>{channels[ch]}</button>)}
    </div>
    <div role="tabpanel" id={id} aria-labelledby={id + channel}>
      <div className="kg-modes">{(['value', 'velocity'] as const).map(m =>
        <label key={m}><input type="radio" name={id} checked={mode === m}
          onChange={() => { cancel(); setMode(m); }} />{m === 'value' ? '値グラフ' : '速度グラフ'}</label>)}</div>
      <div className="kg-row"><strong>{count ? frame + 1 : 0} コマ</strong><span>{format(read)} {unit}</span></div>
      <svg ref={plot} viewBox="0 0 200 156" role="group" aria-label={channels[channel] + (velocity ? '速度グラフ' : '値グラフ')}
        data-graph-delete-scope="" tabIndex={0} onKeyDown={keyDown} {...events}
        onPointerDownCapture={() => { if (!drag.current) capturedClick.current = false; }}
        onClick={e => {
          if (capturedClick.current && e.detail) return;
          if (active || !count || (e.target as Element).closest('[data-frame]')) return;
          const p = inverse(e.currentTarget)?.(e.clientX, e.clientY);
          if (p && Number.isFinite(p.x)) seek(clampCameraFrame((p.x - 14) / 172 * last, count)!);
        }}>
        {[0,1,2,3,4].map(i => <path className="kg-grid" key={i} d={`M${14+i*43} 14V118 M14 ${14+i*26}H186`} />)}
        {yAxis.min <= 0 && yAxis.max >= 0 &&
          <line className="kg-zero" x1="14" x2="186" y1={yAxis.y(0)} y2={yAxis.y(0)} />}
        {path}
        {count > 0 && read !== null && (velocity || !current) &&
          <circle cx={x(frame)} cy={yAxis.y(read)} r="3" fill="var(--studio-warn)" />}
        <line x1={x(frame)} x2={x(frame)} y1="4" y2="150" stroke="var(--studio-warn)" />
        {markers.map(m => <g key={m.frame === candidate ? drag.current?.source ?? m.frame : m.frame}
          transform={`translate(${m.x} ${m.y})`} role="button" data-frame={m.frame}
          tabIndex={m.frame === (key?.frame ?? visible[0]?.frame) ? 0 : -1}
          aria-pressed={m.frame === selected} aria-label={`${channels[channel]} ${m.frame + 1} コマ ${format(m.value)}`}
          onFocus={() => { focusedKey.current = m.frame; }}
          onPointerDown={e => down(e)} onClick={e => { if (!e.detail) seek(m.frame); }}>
          <circle r="12" fill="transparent" />
          {m.frame === selected && <circle r="9" className="kg-ring" />}
          <path d="M0 -6L6 0 0 6 -6 0Z" />
        </g>)}
      </svg>
      <div className="kg-row"><span>{clipped.low ? '−…' : format(yAxis.min)} 〜 {clipped.high ? '+…' : format(yAxis.max)} {unit}</span></div>
      <div className="kg-row kg-notice">
        {active && <><span>{collision ? '使用済み (occupied)' :
          candidate !== null ? `移動先 ${candidate + 1} コマ` : '編集中'}</span>
          <button className="ex-btn" type="button" onClick={cancel}>取消</button></>}
        <div aria-live="polite">{active ? '' : notice}</div>
      </div>
      <Field label="移動先コマ" value={frame + 1} action="移動" disabled={count <= 1 || active}
        apply={n => seek(clampCameraFrame(n - 1, count)!)} />
      <button className="ex-btn" type="button" disabled={!count || !!key || active}
        onClick={() => follow(insertCameraKey(keys, frame, count))}>現在コマにキーを追加</button>
      {key && <>
        <div className="kg-grid-fields" key={channel + selected}>
          <Field label="キーのコマ" value={selected + 1} disabled={count <= 1 || active} apply={n => move(n - 1)} />
          {!velocity && <Field label={channels[channel] + 'の値'} value={valueAt(selected)} disabled={active} apply={n => move(frame, n)} />}
        </div>
        <Field label="複製先コマ" value={(duplicate ?? frame) + 1} action="選択キーを複製"
          disabled={duplicate === null || active} apply={n => follow(duplicateCameraKey(keys, frame, n - 1, count))} />
        <button className="ex-btn" type="button" disabled={active} onClick={remove}>選択キーを削除</button>
      </>}
      {segment && <strong className="kg-segment">{segment.frame + 1} コマからの区間</strong>}
      {!editable ? <span className="kg-muted">区間を編集できる次のキーがありません</span> : <>
        <label>ベジェプリセット
          <select aria-label="ベジェプリセット" disabled={active}
            value={segment.easing === 'cubic-bezier' ? preset ?? 'custom' : ''}
            onChange={e => commit(setCameraBezier(keys, segment.frame, count, presets[e.target.value as PresetId]))}>
            <option value="" disabled>プリセットを選択</option>
            <option value="custom" disabled>カスタム</option>
            {presetIds.map(p => <option key={p} value={p}>{labels[p]}</option>)}
          </select>
        </label>
        {segment.easing === 'cubic-bezier' && <>
          <svg viewBox="0 0 200 116" role="group" aria-label="ベジェ制御点" {...events}>
            <path className="kg-grid" d={`M14 ${by(0)}H186V${by(1)}H14Z`} />
            <path className="kg-curve" d={`M14 ${by(0)} C${bx(bezier[0])} ${by(bezier[1])} ${bx(bezier[2])} ${by(bezier[3])} 186 ${by(1)}`} />
            {[0, 2].map(i => <g key={i}>
              <line x1={bx(i/2)} y1={by(i/2)} x2={bx(bezier[i])} y2={by(bezier[i+1])} stroke="var(--studio-muted)" />
              <g role="button" tabIndex={0} data-graph-delete-scope="" aria-label={'ハンドル' + (1+i/2)} onPointerDown={e => down(e, i)}
                onKeyDown={e => {
                  if (active || composing(e) || !arrows[e.key]) return;
                  consume(e);
                  const [dx, dy] = arrows[e.key], step = e.shiftKey ? 0.1 : 0.01;
                  commit(controls(i, bezier[i] + dx * step, bezier[i+1] + dy * step));
                }}>
                <circle cx={bx(bezier[i])} cy={by(bezier[i+1])} r="12" fill="transparent" />
                <circle cx={bx(bezier[i])} cy={by(bezier[i+1])} r="5" />
              </g>
            </g>)}
          </svg>
          <div className="kg-grid-fields" key={segment.frame}>
            {['x1','y1','x2','y2'].map((label, i) => <Field key={label} label={label} value={bezier[i]} disabled={active}
              apply={n => commit(setCameraBezier(keys, segment.frame, count, bezier.map((v, j) => i === j ? n : v)))} />)}
          </div>
        </>}
      </>}
    </div>
  </div>;
}
