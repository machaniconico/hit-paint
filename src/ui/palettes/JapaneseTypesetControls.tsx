import { useState } from 'react';
import type { BoutenStyle, JapaneseTypesetOptions, TextLayerData } from '../../types';

function NumericSetting({
  label,
  value,
  min,
  max,
  step = 1,
  disabled,
  commit,
}: {
  label: string;
  value?: number;
  min: number;
  max: number;
  step?: number;
  disabled: boolean;
  commit(value?: number): void;
}) {
  const [draft, setDraft] = useState<string>();
  function submit(input: HTMLInputElement) {
    if (draft === undefined) return;
    setDraft(undefined);
    if (disabled || input.validity.badInput) return;
    if (draft === '') return commit(undefined);
    const n = input.valueAsNumber;
    if (Number.isFinite(n) && n >= min && n <= max && (step !== 1 || Number.isInteger(n))) commit(n);
  }
  return (
    <label>
      {label}
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        placeholder={value === undefined ? '無制限' : undefined}
        value={draft ?? value ?? ''}
        onInput={(e) => setDraft(e.currentTarget.value)}
        onBlur={(e) => submit(e.currentTarget)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            submit(e.currentTarget);
          } else if (e.key === 'Escape') setDraft(undefined);
        }}
      />
    </label>
  );
}

export function JapaneseTypesetControls({
  data,
  change,
}: {
  data: TextLayerData;
  change(options: JapaneseTypesetOptions): void;
}) {
  const options = data.japaneseTypeset;
  const enabled = !!options && options.enabled !== false;
  const vertical = enabled && data.vertical === true;
  function set<K extends keyof JapaneseTypesetOptions>(key: K, value: JapaneseTypesetOptions[K]) {
    const next = { ...options };
    if (value === undefined) delete next[key];
    else next[key] = value;
    change(next);
  }
  return (
    <>
      <label className="check">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => set('enabled', e.target.checked ? undefined : false)}
        />
        日本語組版
      </label>
      <label className="check">
        <input
          type="checkbox"
          disabled={!enabled}
          checked={options?.ruby ?? true}
          onChange={(e) => set('ruby', e.target.checked)}
        />
        ルビ
      </label>
      <NumericSetting
        label="ルビ倍率"
        min={0.25}
        max={0.8}
        step={0.01}
        disabled={!enabled}
        value={options?.rubyScale ?? 0.45}
        commit={(v) => set('rubyScale', v)}
      />
      <NumericSetting
        label="ルビ位置補正（px）"
        min={-32}
        max={32}
        disabled={!enabled}
        value={options?.rubyOffsetPx ?? 0}
        commit={(v) => set('rubyOffsetPx', v)}
      />
      <label className="check">
        <input
          type="checkbox"
          disabled={!vertical}
          checked={options?.autoTatechuyoko ?? true}
          onChange={(e) => set('autoTatechuyoko', e.target.checked)}
        />
        縦中横（自動）
      </label>
      <NumericSetting
        label="最大列高（px）"
        min={1}
        max={16384}
        disabled={!vertical}
        value={options?.maxColumnHeightPx}
        commit={(v) => set('maxColumnHeightPx', v)}
      />
      <label className="check">
        <input
          type="checkbox"
          disabled={!enabled}
          checked={options?.kinsoku ?? true}
          onChange={(e) => set('kinsoku', e.target.checked)}
        />
        禁則処理
      </label>
      <label>
        圏点スタイル
        <select
          disabled={!enabled}
          value={options?.boutenStyle ?? 'none'}
          onChange={(e) => set('boutenStyle', e.target.value as BoutenStyle)}
        >
          <option value="none">なし</option>
          <option value="sesame">ごま（﹅）</option>
          <option value="dot">点（・）</option>
          <option value="circle">白丸（○）</option>
          <option value="filled-circle">黒丸（●）</option>
          <option value="triangle">三角（▲）</option>
          <option value="double-circle">二重丸（◎）</option>
        </select>
      </label>
    </>
  );
}
