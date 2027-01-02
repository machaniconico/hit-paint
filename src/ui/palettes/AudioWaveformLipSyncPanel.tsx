import { memo, useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { AudioClipSpec } from '../../domain/anim/audio-sync';
import { waveformSteps, type Analysis, type WaveformPeak } from '../../domain/anim/audio-waveform';
import { frameToSeconds, type RationalRate } from '../../domain/anim/cel-bank';
import {
  buildLipSheetRows, estimateSteps, featureSteps, formatLipSheetCsv, formatLipSheetText,
  lipLimits, mouthLabels, normalizeLipSyncSettings, resolveLipFrame,
  type LipPins, type LipSyncSettings, type MouthShape,
} from '../../domain/anim/lip-sync';
import { downloadBlob } from '../../io/files';
import { markEscapeHandled } from '../menu-popover';
import './audio-waveform-panel.css';

interface Props {
  clip?: AudioClipSpec;
  rate: RationalRate;
  frame: number;
  count: number;
  settings?: LipSyncSettings;
  pins?: LipPins;
  seek: (target: number) => boolean;
  pin: (index?: number, shape?: MouthShape) => boolean;
  configure: (settings: LipSyncSettings) => void;
}

const defaults = normalizeLipSyncSettings();
const noPins: LipPins = new Map();
const shapes = Object.keys(mouthLabels) as MouthShape[];
const composing = (e: KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229 || e.key === 'Process';

// The factory identity is the generation. Never expose a prior result, even on
// the first render after a change, before the old timer has been cleaned up.
function useAnalysis<T>(start: () => Analysis<T> | undefined) {
  const [result, setResult] = useState<{ start: typeof start; data?: readonly T[]; failed?: boolean }>();
  useLayoutEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    let steps: Analysis<T> | undefined;
    function run() {
      if (cancelled) return;
      try {
        steps ??= start();
        if (!steps) { setResult(undefined); return; }
        const until = performance.now() + 4;
        // A coarse or paused clock must still yield on very long clips.
        let chunks = 0;
        do {
          const next = steps.next();
          if (next.done) { setResult({ start, data: next.value }); return; }
        } while (++chunks < 8 && performance.now() < until);
        timer = setTimeout(run, 0);
      } catch {
        setResult({ start, failed: true });
      }
    }
    run();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [start]);
  return result?.start === start ? result : undefined;
}

function moveKey(e: KeyboardEvent, frame: number, count: number) {
  if (composing(e) || e.ctrlKey || e.metaKey || e.altKey || count <= 1) return;
  const step = e.shiftKey ? 10 : 1;
  const target = {
    ArrowLeft: frame - step, ArrowDown: frame - step, ArrowRight: frame + step, ArrowUp: frame + step,
    Home: 0, End: count - 1,
  }[e.key];
  if (target === undefined) return;
  e.preventDefault();
  return Math.max(0, Math.min(count - 1, target));
}

const Trace = memo(function Trace({ peaks }: { peaks: readonly WaveformPeak[] }) {
  const x = (i: number) => (i + .5) * 1024 / peaks.length;
  const y = (value: number) => 40 - value * 36;
  const rms = 'M0 ' + y(peaks[0].rms) +
    peaks.map((p, i) => 'L' + x(i) + ' ' + y(p.rms)).join('') + 'H1024';
  return <>
    <path className="aw-peak" strokeLinecap="round"
      d={peaks.map((p, i) => 'M' + x(i) + ' ' + y(p.max) + 'V' + y(p.min)).join(' ')} />
    <path className="aw-outline" strokeDasharray="4 3" d={rms} />
    <path className="aw-rms" strokeDasharray="4 3" d={rms} />
  </>;
});

function Waveform({ frame, rate, count, seek, peaks }: Pick<Props, 'frame' | 'rate' | 'count' | 'seek'> & {
  peaks?: readonly WaveformPeak[];
}) {
  const head = count ? (frame + .5) * 1024 / count : 0;
  const time = (i: number) => frameToSeconds(i, rate).toFixed(3) + ' 秒';
  const current = (count ? frame + 1 : 0) + ' / ' + count + ' コマ';
  return <>
    <div className="aw-row"><strong>現在 {current}</strong><span>{time(frame)}</span></div>
    <div role="slider" aria-label="音声波形" aria-valuemin={count ? 1 : 0} aria-valuemax={count}
      aria-valuenow={count ? frame + 1 : 0} aria-valuetext={current + '、' + time(frame)}
      aria-disabled={count <= 1} tabIndex={count > 1 ? 0 : -1}
      onClick={e => {
        const { left, width } = e.currentTarget.getBoundingClientRect();
        if (count <= 1 || width <= 0 || ![width, left, e.clientX].every(Number.isFinite)) return;
        const u = Math.max(0, Math.min(1, (e.clientX - left) / width));
        seek(Math.min(count - 1, Math.floor(u * count)));
      }}
      onKeyDown={e => {
        const target = moveKey(e, frame, count);
        if (target !== undefined) seek(target);
      }}>
      <svg aria-hidden="true" viewBox="0 0 1024 80" preserveAspectRatio="none">
        <path className="aw-axis" d="M0 40H1024 M256 36v8 M512 36v8 M768 36v8" />
        {!!peaks?.length && <Trace peaks={peaks} />}
        {count > 0 && <path className="aw-outline" d={'M' + head + ' 0V80'} />}
        {count > 0 && <line className="aw-head" x1={head} x2={head} y1="0" y2="80" />}
      </svg>
    </div>
    <div className="aw-row aw-note"><span>0 秒</span><span>{time(count)}</span></div>
    <div className="aw-row aw-note"><span>ピーク（実線）</span><span>実効値（破線）</span></div>
  </>;
}

function Strip({ auto, pins, frame, seek, edit }: {
  auto: readonly MouthShape[]; pins: LipPins; frame: number; seek: Props['seek']; edit: Props['pin'];
}) {
  const group = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(1);
  const [browse, setBrowse] = useState<number>();
  const [focused, setFocused] = useState<number>();
  const followFocus = useRef(false);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setSize(Math.max(1, Math.floor((entry.contentRect.width + 4) / 48))));
    observer.observe(group.current!);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => setBrowse(undefined), [frame]);
  const start = Math.floor((focused ?? browse ?? frame) / size) * size;
  const end = Math.min(auto.length, start + size);
  const entry = focused ?? (frame >= start && frame < end ? frame : start);
  useLayoutEffect(() => {
    if (!followFocus.current) return;
    group.current?.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus();
    followFocus.current = false;
  });
  return <>
    <div className="aw-row">
      <button type="button" className="ex-btn" disabled={!start} onClick={() => setBrowse(start - size)}>前へ</button>
      <span>{start + 1 === end ? end : (start + 1) + '〜' + end} コマ</span>
      <button type="button" className="ex-btn" disabled={end === auto.length} onClick={() => setBrowse(end)}>次へ</button>
    </div>
    <div className="aw-strip" ref={group} role="group" aria-label="口パク帯"
      onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget)) { setFocused(undefined); setBrowse(undefined); }
      }}>
      {Array.from({ length: end - start }, (_, j) => {
        const i = start + j;
        const { shape, source } = resolveLipFrame(auto, pins, i)!;
        const label = source === 'manual' ? '手動' : '自動';
        const cycle = () => edit(i, shapes[(shapes.indexOf(shape) + 1) % shapes.length]);
        return <button type="button" className="ex-btn" key={i} aria-current={i === frame ? 'true' : undefined}
          aria-label={i + 1 + 'コマ、' + mouthLabels[shape] + '、' + label} tabIndex={entry === i ? 0 : -1}
          onFocus={() => setFocused(i)} onClick={cycle}
          onKeyDown={e => {
            if (composing(e)) return;
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); cycle(); return; }
            const next = moveKey(e, i, auto.length);
            if (next !== undefined && seek(next)) {
              followFocus.current = next !== i;
              setFocused(next);
            }
          }}>
          <span>{i + 1}</span><strong>{mouthLabels[shape]}</strong>
          <span className={source === 'manual' ? 'aw-manual' : undefined}>{label}</span>
        </button>;
      })}
    </div>
  </>;
}

const fields = { silenceGate: '無音ゲート（RMS）', sensitivity: '感度（倍率）', minHoldFrames: '最小ホールド（コマ）' };
function Setting({ field, value, apply }: {
  field: keyof LipSyncSettings; value: number; apply: (n: number) => void;
}) {
  const [text, setText] = useState<string>();
  const id = useId();
  const { min, max, step, digits } = lipLimits[field];
  const label = fields[field];
  const invalid = text !== undefined && (!text.trim() || !Number.isFinite(Number(text)));
  const commit = () => {
    if (text !== undefined && !invalid) apply(Number(text));
    setText(undefined);
  };
  return <div className="aw-setting">
    <label htmlFor={id}>{label}</label>
    <input aria-label={label + ' スライダー'} type="range" min={min} max={max} step={step} value={value}
      onChange={e => { setText(undefined); apply(e.target.valueAsNumber); }} />
    <input id={id} type="number" aria-label={label} min={min} max={max} step={step} value={text ?? value.toFixed(digits)}
      data-audio-editing={text !== undefined} aria-invalid={invalid} aria-describedby={invalid ? id + '-error' : undefined}
      onChange={e => setText(e.target.value)} onBlur={commit}
      onKeyDown={e => {
        if (composing(e) || e.defaultPrevented) return;
        if (e.key === 'Enter') { e.preventDefault(); if (!invalid) commit(); }
        if (e.key === 'Escape' && text !== undefined) {
          e.preventDefault();
          markEscapeHandled(e.nativeEvent);
          setText(undefined);
        }
      }} />
    {invalid && <span id={id + '-error'}>数値を入力してください。Escで元に戻せます。</span>}
  </div>;
}

export default function AudioWaveformLipSyncPanel({ clip, frame, count, rate, settings = defaults,
  pins = noPins, configure, pin, seek }: Props) {
  const empty = !count ? 'コマがありません' : !clip ? 'WAVを読み込んでください' :
    !clip.pcm.length ? '音声サンプルがありません' : '';
  // getAnimAudioClip returns a fresh object on every playback tick.
  const scan = useCallback(() => empty ? undefined :
    waveformSteps(clip, { totalFrames: count, rate }, Math.min(count, 1024)), [
    empty, count, rate.num, rate.den, clip?.pcm, clip?.sampleRate, clip?.offsetSec,
    clip?.trimStartSec, clip?.trimEndSec, clip?.gain,
  ]);
  const wave = useAnalysis(scan);
  const features = useAnalysis(useCallback(() => wave?.data && featureSteps(clip, { totalFrames: count, rate }), [wave]));
  const track = useAnalysis(useCallback(() => features?.data && estimateSteps(features.data, settings), [features, settings]));
  const failed = wave?.failed || features?.failed || track?.failed;
  const auto = track?.data;
  const current = auto && resolveLipFrame(auto, pins, frame);
  const [notice, setNotice] = useState('');
  const [fallback, setFallback] = useState('');
  const [copying, setCopying] = useState(false);
  const pending = useRef<symbol>();
  useLayoutEffect(() => {
    setFallback('');
    setCopying(false);
    setNotice('');
    return () => { pending.current = undefined; };
  }, [auto, clip?.pcm]);
  useLayoutEffect(() => setFallback(''), [pins]);

  const edit: Props['pin'] = (index, shape) => {
    if (!auto || (index !== undefined && !seek(index)) || !pin(index, shape)) {
      setNotice('コマを編集できませんでした');
      return false;
    }
    setNotice(index === undefined ? '手動指定をすべて解除しました' :
      (index + 1) + 'コマを' + (shape ? '「' + mouthLabels[shape] + '」に指定しました' : '自動に戻しました'));
    return true;
  };
  const copy = async () => {
    if (!auto || pending.current) return;
    const text = formatLipSheetText(buildLipSheetRows(auto, pins, rate));
    const token = Symbol();
    pending.current = token;
    setCopying(true);
    setFallback('');
    try {
      await navigator.clipboard.writeText(text);
      if (pending.current === token) setNotice('タイムシートをコピーしました');
    } catch {
      if (pending.current !== token) return;
      setFallback(text);
      setNotice('コピーできませんでした。下の欄を選択してコピーしてください。');
    } finally {
      if (pending.current === token) {
        pending.current = undefined;
        setCopying(false);
      }
    }
  };
  const save = () => {
    if (!auto) return;
    try {
      const csv = formatLipSheetCsv(buildLipSheetRows(auto, pins, rate), rate);
      downloadBlob(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }), 'lip-sync.csv');
      setNotice('CSVを保存しました');
    } catch { setNotice('CSVを保存できませんでした。タイムシートをコピーしてください。'); }
  };
  return <div className="audio-waveform-lip-sync" data-audio-keyboard-scope="">
    <Waveform frame={frame} rate={rate} count={count} seek={seek} peaks={wave?.data} />
    {failed ? <div role="alert">解析に失敗しました。波形・リップシンクを開き直してください。</div> :
      auto ? <Strip auto={auto} frame={frame} pins={pins} seek={seek} edit={edit} /> :
        <div role="status" aria-busy={!empty}>{empty || '解析中…'}</div>}
    <label className="aw-row">現在コマの口形状
      <select aria-label="現在コマの口形状" disabled={!current} value={current?.shape ?? ''}
        onChange={e => edit(frame, e.target.value === 'pin' ? current!.shape : e.target.value as MouthShape)}>
        {!current && <option value="">未確定</option>}
        {current?.source === 'auto' && <option value="pin">「{mouthLabels[current.shape]}」で固定</option>}
        {shapes.map(shape => <option key={shape} value={shape}>{mouthLabels[shape]}</option>)}
      </select>
    </label>
    <button type="button" className="ex-btn" disabled={current?.source !== 'manual'}
      onClick={() => edit(frame)}>このコマを自動に戻す</button>
    <button type="button" className="ex-btn" disabled={!auto || !pins.size}
      onClick={() => edit()}>手動指定をすべて解除（{pins.size}件）</button>
    <strong className="aw-heading">自動推定の設定</strong>
    {(Object.keys(fields) as (keyof LipSyncSettings)[]).map(field =>
      <Setting key={field} field={field} value={settings[field]}
        apply={n => configure(normalizeLipSyncSettings({ ...settings, [field]: n }))} />)}
    <button type="button" className="ex-btn" onClick={() => configure(defaults)}>設定を初期値に戻す</button>
    <strong className="aw-heading">口形状の書き出し</strong>
    <button type="button" className="ex-btn" disabled={!auto || copying} onClick={copy}>
      {copying ? 'コピー中…' : 'タイムシートをコピー'}</button>
    <button type="button" className="ex-btn" disabled={!auto} onClick={save}>CSVを保存</button>
    <div aria-live="polite">{notice}</div>
    {fallback && <textarea aria-label="タイムシート用テキスト" readOnly value={fallback} rows={5}
      onFocus={e => e.target.select()} />}
  </div>;
}
