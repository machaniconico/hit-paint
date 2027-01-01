import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { normalizeMultiTip, normalizePaperTexture, normalizeRibbon, type Ribbon } from '../../engine/normalize-brush-textures';
import { BUILTIN_SUB_TOOLS } from '../../engine/sub-tools';
import { normalizeWatercolor } from '../../engine/watercolor';
import { useStore } from '../../state/store';
import type { BrushSettings, TipAlpha } from '../../types';
import { markEscapeHandled } from '../menu-popover';
import { useMediaQuery } from '../use-ui-state';
import { detailResetPatch, type DetailCategory } from './sub-tool-detail-settings';
import './sub-tool-detail.css';

function isImeComposing(e: KeyboardEvent) {
  return e.nativeEvent.isComposing || e.keyCode === 229 || e.key === 'Process';
}

const labels = {
  watercolor: '水彩・厚塗り', ribbon: 'リボン', paper: '紙質',
  'multi-tip': '複数ブラシ先端', correction: '入り抜き・補正', guides: '定規・対称',
};
const categories = Object.keys(labels) as DetailCategory[];
const preset = (id: string) => BUILTIN_SUB_TOOLS.find(p => p.id === id)?.settings;
const stripe = normalizeRibbon(preset('ex-ribbon-stripe')?.ribbon);
const dry = normalizePaperTexture(preset('ex-paper-dry')?.paperTexture);
const masks = normalizeMultiTip(preset('ex-multi-tip-cycle')?.multiTip)?.tips ?? [];
const dimensions = ({ width, height }: { width: number; height: number }) => `${width} × ${height} px`;
const percent = (v: number) => Number((100 * v).toPrecision(14));
type Editor = { b: BrushSettings; set: (patch: Partial<BrushSettings>) => void };

function Numeric({ label, value, unit = '', min = 0, max = 100, step = 1, disabled, resetKey, change, clear }: {
  label: string; value: number | undefined; unit?: string; min?: number; max?: number; step?: number;
  disabled?: boolean; resetKey?: number; change: (v: number) => void; clear?: () => void;
}) {
  const id = useId();
  const [draft, edit] = useState<string>();
  const [invalid, warn] = useState(false);
  useLayoutEffect(() => {
    if (disabled) {
      edit(undefined);
      warn(false);
    }
  }, [disabled]);
  useLayoutEffect(() => {
    edit(undefined);
    warn(false);
  }, [value, resetKey]);

  function commit(input: HTMLInputElement) {
    if (draft === undefined) return;
    if (input.validity.badInput || (!Number.isFinite(input.valueAsNumber) && !(clear && draft === ''))) {
      warn(true);
      return;
    }
    if (draft === '') clear?.();
    else change(Math.max(min, Math.min(max, Math.round(input.valueAsNumber / step) * step)));
    edit(undefined);
    warn(false);
  }
  const attrs = { min, max, step, disabled };
  return <div className="detail-row">
    <label htmlFor={id}>{label}</label>
    <input {...attrs} type="range" aria-label={label} value={value ?? min}
      aria-valuetext={value === undefined ? '既定' : `${value} ${unit}`.trim()}
      onChange={e => { edit(undefined); warn(false); change(e.target.valueAsNumber); }} />
    <input {...attrs} type="number" id={id} aria-label={label} value={draft ?? value ?? ''}
      placeholder={clear ? '既定' : undefined} aria-invalid={invalid} aria-describedby={invalid ? id + '-error' : undefined}
      onInput={e => { edit(e.currentTarget.value); warn(false); }}
      onBlur={e => commit(e.currentTarget)} onKeyDown={e => {
        if (e.key === 'Enter' && !isImeComposing(e)) commit(e.currentTarget);
      }} />
    <span>{unit}</span>
    {invalid && <span role="alert" id={id + '-error'}>有効な数値を入力してください。</span>}
  </div>;
}

function Check({ label, checked, change, disabled }: {
  label: string; checked: boolean; change: (v: boolean) => void; disabled?: boolean;
}) {
  return <label className="detail-check"><input type="checkbox" aria-label={label} checked={checked}
    disabled={disabled} onChange={e => change(e.target.checked)} />{label}</label>;
}

function Choice<T extends string>({ label, options, value, change, disabled, arrowKeys }: {
  label: string; options: Record<T, string>; arrowKeys?: boolean; value: T; change: (v: T) => void; disabled?: boolean;
}) {
  return <label className="detail-row">{label}
    <select aria-label={label} value={value} disabled={disabled} onChange={e => change(e.target.value as T)}
      onKeyDown={e => {
        if (isImeComposing(e) || !arrowKeys || e.altKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        const keys = Object.keys(options) as T[];
        change(keys[e.key === 'ArrowDown' ? keys.length - 1 : 0]);
      }}>
      {Object.keys(options).map(k => <option key={k} value={k}>{options[k as T]}</option>)}
    </select>
  </label>;
}

function Watercolor({ b, set }: Editor) {
  const { watercolorEdge: edge, waterColorMixMode } = normalizeWatercolor(b);
  return <>
    <Check label="水彩混色" checked={!!b.waterColor} change={v => set({ waterColor: v || undefined })} />
    <Choice arrowKeys label="混色方式" options={{ linear: 'リニア', subtractive: '減法' }} disabled={!b.waterColor}
      value={waterColorMixMode ?? 'linear'} change={v => set({ waterColorMixMode: v })} />
    {([['waterColorAmount', '絵具量'], ['waterColorDensity', '絵具濃度'], ['waterColorStretch', '色伸び']] as const)
      .map(([key, label]) => <Numeric key={key} label={label} value={b[key]} unit="%" disabled={!b.waterColor}
        change={v => set({ [key]: v })} clear={() => set({ [key]: undefined })} />)}
    {!b.waterColor && <p>水彩混色をオンにすると混色方式と絵具を調整できます。</p>}
    <Check label="水彩境界" checked={!!edge} change={v => set({
      watercolorEdge: v ? normalizeWatercolor({ watercolorEdge: {} }).watercolorEdge : null,
    })} />
    {edge && ([['rangePx', '範囲'], ['darkness', '暗さ'], ['opacityBoost', '不透明度ブースト']] as const)
      .map(([key, label]) => {
        const px = key === 'rangePx';
        return <Numeric key={key} label={label} min={px ? 1 : 0} max={px ? 10 : 100} unit={px ? 'px' : '%'}
          value={px ? edge[key] : percent(edge[key])}
          change={v => set({ watercolorEdge: { ...edge, [key]: px ? v : v / 100 } })} />;
      })}
  </>;
}

function RibbonControls({ b, set, saved, remember }: Editor & { saved?: Ribbon; remember: (r: Ribbon) => void }) {
  const [fitCount, bumpFit] = useState(0);
  const r = normalizeRibbon(b.ribbon);
  const diameter = Number.isFinite(b.size) ? Math.min(1000, Math.max(1, b.size)) : 1;
  const repeat = r?.repeatPx ?? diameter;
  return <>
    <Check label="リボンを使う" checked={!!r} disabled={!r && !saved && !stripe} change={on => {
      if (r) remember(r);
      set({ ribbon: on ? saved ?? stripe : null });
    }} />
    {r ? <>
      <p>素材 {dimensions(r.texture)}　幅 {diameter} px　縦横比 {Number((repeat / diameter).toFixed(4))}</p>
      <Choice label="色モード" options={{ rgba: '素材色（RGBA）', alpha: '描画色（アルファ）' }}
        value={r.colorMode} change={colorMode => set({ ribbon: { ...r, colorMode } })} />
      <Check label="自動（ブラシサイズ）" checked={r.repeatPx === undefined}
        change={auto => set({ ribbon: { ...r, repeatPx: auto ? undefined : Math.round(diameter) } })} />
      <Numeric label="繰り返し間隔" unit="px" min={1} max={4096} value={repeat} disabled={r.repeatPx === undefined}
        resetKey={fitCount} change={repeatPx => set({ ribbon: { ...r, repeatPx } })} />
      <button onClick={() => {
        const repeatPx = Math.max(1, Math.min(4096, Math.round(diameter * r.texture.width / r.texture.height)));
        set({ ribbon: { ...r, repeatPx } });
        bumpFit(count => count + 1);
      }}>素材の比率に合わせる</button>
      <p>リボン使用中は水彩と複数ブラシ先端を一時停止します。</p>
    </> : <p>{saved || stripe ? 'オフ' : '使用できる素材がありません。'}</p>}
  </>;
}

function Paper({ b, set }: Editor) {
  const p = normalizePaperTexture(b.paperTexture);
  const current = p && p.data !== dry?.data;
  const options: Record<string, string> = { none: 'なし' };
  if (current) options.current = '現在の紙質';
  if (dry) options.dry = '紙目のかすれ';
  return <>
    <Choice label="紙質パターン" options={options} value={!p ? 'none' : current ? 'current' : 'dry'}
      change={v => set({ paperTexture: v === 'none' ? null : v === 'dry' && dry
        ? { ...dry, ...p, width: dry.width, height: dry.height, data: dry.data } : p })} />
    <p>{p ? dimensions(p) : '紙質パターンを選ぶと調整できます。'}</p>
    <Numeric label="拡大率" unit="px/texel" min={1/16} step={1/16} max={64} value={p?.scale ?? 1}
      disabled={!p} change={scale => p && set({ paperTexture: { ...p, scale } })} />
    <Numeric label="濃度" unit="%" value={percent(p?.strength ?? 1)} disabled={!p}
      change={v => p && set({ paperTexture: { ...p, strength: v / 100 } })} />
    <Check label="反転" checked={!!p?.invert} disabled={!p} change={invert => p && set({ paperTexture: { ...p, invert } })} />
    <Choice label="合成モード" options={{ multiply: '乗算', 'height-compare': '高さ比較' }}
      value={p?.mode ?? 'multiply'} disabled={!p} change={mode => p && set({ paperTexture: { ...p, mode } })} />
  </>;
}

function Tips({ b, set, announce }: Editor & { announce: (message: string) => void }) {
  const multi = normalizeMultiTip(b.multiTip);
  const tips = multi?.tips ?? [];
  const current = normalizeMultiTip({ mode: 'cycle', tips: [b.tip] })?.tips[0];
  const choices = current ? [current, ...masks] : masks;
  const list = useRef<HTMLDivElement>(null);
  const add = useRef<HTMLSelectElement>(null);
  const focus = useRef<number>();
  useLayoutEffect(() => {
    if (focus.current === undefined) return;
    const row = list.current?.children[focus.current];
    (row?.querySelector<HTMLButtonElement>('button:enabled') ?? add.current)?.focus();
    focus.current = undefined;
  }, [multi]);
  function update(next: TipAlpha[]) {
    set({ multiTip: next.length ? { mode: 'cycle', seed: 1, ...multi, tips: next } : null });
  }
  function action(i: number, delta: number, label: string) {
    const target = i + delta;
    return <button aria-label={`先端${i + 1}を${label}`} disabled={target < 0 || target >= tips.length}
      onClick={() => {
        const next = [...tips];
        const [tip] = next.splice(i, 1);
        if (delta) next.splice(target, 0, tip);
        focus.current = Math.min(target, next.length - 1);
        update(next);
        announce(`先端${i + 1}を${delta ? (target + 1) + '番目に移動' : '削除'}しました（${next.length}個）`);
      }}>{label}</button>;
  }
  return <>
    <label className="detail-row">先端を追加
      <select ref={add} aria-label="先端を追加" value="" disabled={tips.length >= 16 || !choices.length}
        onChange={e => update([...tips, choices[+e.target.value]])}>
        <option value="" disabled>{tips.length} / 16 個</option>
        {choices.map((t, i) => <option key={i} value={i}>
          {i === 0 && current ? '現在の先端' : '交互スタンプ ' + (current ? i : i + 1)}（{dimensions(t)}）
        </option>)}
      </select>
    </label>
    <div ref={list}>
      {tips.map((tip, i) => <div className="detail-tip" key={i}>
        <span>{i + 1}.　{dimensions(tip)}</span>
        {action(i, -1, '上へ')}{action(i, 1, '下へ')}{action(i, 0, '削除')}
      </div>)}
    </div>
    {!multi && <p>なし。先端を追加すると順序を選べます。</p>}
    <Choice label="順序" options={{ cycle: 'リスト順', random: 'ランダム', pressure: '筆圧' }}
      disabled={!multi} value={multi?.mode ?? 'cycle'} change={mode => multi && set({ multiTip: { ...multi, mode } })} />
    {multi && multi.mode !== 'random' && <p>乱数シードはランダムのときに設定できます。</p>}
    <Numeric label="乱数シード" max={4294967295} value={multi?.seed ?? 1} disabled={multi?.mode !== 'random'}
      change={seed => multi && set({ multiTip: { ...multi, seed } })} />
  </>;
}

function Correction({ b, set, eraser }: Editor & { eraser: boolean }) {
  const taper = b.taper ?? { inLength: 0, outLength: 0 };
  return <>
    {(['inLength', 'outLength'] as const).map(key => <Numeric key={key} label={key === 'inLength' ? '入り' : '抜き'}
      value={taper[key]} unit="px" max={4096} change={v => {
        const next = { ...taper, [key]: v };
        set({ taper: next.inLength || next.outLength ? next : undefined });
      }} />)}
    <Numeric label="手ブレ補正" value={b.stabilizer ?? 0} change={stabilizer => set({ stabilizer })} />
    <Numeric label="後補正" value={b.postCorrection ?? 0} disabled={eraser} change={postCorrection => set({ postCorrection })} />
    <p>{eraser ? '消しゴムでは後補正を使えません。' : '後補正はストロークの確定時に適用されます。'}</p>
  </>;
}

function Guides() {
  const ruler = useStore(s => s.specialRuler);
  const snap = useStore(s => s.perspSnapOn);
  const { mode, slices } = useStore(s => s.symmetry);
  const kinds = { parallel: '平行線', radial: '放射線', concentric: '同心円', focus: '集中線', curve: '曲線' };
  const modes = { horizontal: '水平', vertical: '垂直', both: '両方', radial: `放射（${slices ?? 6}分割）` };
  return <>
    <div role="status">
      {ruler.enabled && ruler.spec && <p>特殊定規　{kinds[ruler.spec.kind]}</p>}
      {snap && <p>パース定規スナップ設定オン</p>}
      {mode !== 'none' && <p>対称　{modes[mode]}</p>}
      {!ruler.enabled && !snap && mode === 'none' && <p>なし</p>}
    </div>
    <p>定規は EX の「ツール」、対称は「対称」インスペクターで変更できます。</p>
  </>;
}

type Props = { initialCategory: DetailCategory; opener: HTMLButtonElement; onReady: () => void; onClose: () => void };

export default function SubToolDetailDialog({ initialCategory, opener, onReady, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const ready = useRef(false);
  const id = useId();
  const narrow = useMediaQuery('(max-width: 600px)');
  const [category, select] = useState(initialCategory);
  const [saved, remember] = useState<Ribbon>();
  const [resetCount, setResetCount] = useState(0);
  const [message, announce] = useState('');
  const b = useStore(s => s.brush);
  const eraser = useStore(s => s.tool === 'eraser');
  const set = useStore(s => s.setBrush);
  const editor = { b, set };
  const reason = (category === 'watercolor' || category === 'multi-tip') && normalizeRibbon(b.ribbon)
    ? 'リボン使用中は設定できません。' : category === 'watercolor' && eraser ? '消しゴムでは水彩を使えません。' : '';
  const patch = category === 'guides' ? null : detailResetPatch(category);
  const dirty = category === 'correction'
    ? !!(b.taper?.inLength || b.taper?.outLength || b.stabilizer || b.postCorrection)
    : patch && Object.keys(patch).some(key => b[key as keyof BrushSettings] !== undefined);

  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    node.querySelector<HTMLButtonElement>('[aria-selected=true]')?.focus();
    if (!ready.current) {
      ready.current = true;
      onReady();
    }
    return () => {
      node.close();
      queueMicrotask(() => {
        if (node.open) return;
        if (opener.isConnected && !opener.closest('[hidden]') && getComputedStyle(opener).visibility !== 'hidden') {
          opener.focus();
        }
        if (document.activeElement !== opener) document.querySelector<HTMLButtonElement>('button.tool.active')?.focus();
      });
    };
  }, [opener]);

  function keyboard(e: KeyboardEvent<HTMLDialogElement>) {
    if (isImeComposing(e) || e.defaultPrevented) return;
    if (e.key === 'Escape') {
      markEscapeHandled(e.nativeEvent);
      e.preventDefault();
      onClose();
    } else if (e.key === 'Tab') {
      const items = [...e.currentTarget.querySelectorAll<HTMLElement>('button:enabled,input:enabled,select:enabled')]
        .filter(el => el.tabIndex >= 0 && !el.closest('[hidden],fieldset:disabled'));
      if (document.activeElement === items[e.shiftKey ? 0 : items.length - 1]) {
        e.preventDefault();
        items[e.shiftKey ? items.length - 1 : 0].focus();
      }
    }
  }
  function activate(next: DetailCategory) {
    select(next);
    announce('');
    const tab = document.getElementById(id + next);
    tab?.focus();
    tab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  return createPortal(<dialog lang="ja" ref={dialog} className="sub-tool-detail" role="dialog" aria-modal="true"
    aria-labelledby={id} onCancel={e => { e.preventDefault(); onClose(); }} onKeyDown={keyboard}>
    <h2 id={id}>サブツール詳細</h2>
    <div role="tablist" aria-label="サブツール詳細カテゴリ" aria-orientation={narrow ? 'horizontal' : 'vertical'}
      onKeyDown={e => {
        if (isImeComposing(e)) return;
        const i = categories.indexOf(category);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? categories.length - 1 :
          e.key === (narrow ? 'ArrowLeft' : 'ArrowUp') ? i - 1 : e.key === (narrow ? 'ArrowRight' : 'ArrowDown') ? i + 1 : null;
        if (next === null) return;
        e.preventDefault();
        activate(categories[(next + categories.length) % categories.length]);
      }}>
      {categories.map(c => <button key={c} role="tab" id={id + c} aria-controls={id + '-panel-' + c}
        aria-selected={category === c} tabIndex={category === c ? 0 : -1} onClick={() => activate(c)}>{labels[c]}</button>)}
    </div>
    {categories.map(c => <div role="tabpanel" key={c} hidden={category !== c} id={id + '-panel-' + c} aria-labelledby={id + c}>
      {category === c && <>
        <h3>{labels[c]}</h3>
        {reason && <p>{reason}</p>}
        <fieldset key={resetCount} disabled={!!reason}>
          {c === 'watercolor' && <Watercolor {...editor} />}
          {c === 'ribbon' && <RibbonControls {...editor} saved={saved} remember={remember} />}
          {c === 'paper' && <Paper {...editor} />}
          {c === 'multi-tip' && <Tips {...editor} announce={announce} />}
          {c === 'correction' && <Correction {...editor} eraser={eraser} />}
          {c === 'guides' && <Guides />}
        </fieldset>
      </>}
    </div>)}
    <footer>
      <span role="status" aria-atomic="true">{message}</span>
      {patch && <button disabled={!dirty || !!reason} onClick={() => {
        if (category === 'ribbon') remember(undefined);
        set(patch);
        setResetCount(n => n + 1);
        document.getElementById(id + category)?.focus();
        announce(labels[category] + 'を初期化しました');
      }}>このカテゴリを初期化</button>}
      <button onClick={onClose}>閉じる</button>
    </footer>
  </dialog>, document.body);
}
