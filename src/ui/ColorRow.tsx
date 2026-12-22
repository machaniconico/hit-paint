import { useState } from 'react';
import { useStore } from '../state/store';
import { markEscapeHandled } from './menu-popover';
import { hexToRgba, rgbaToHex } from '../color/color';

/** 全角の ＃・０-９・Ａ-Ｆ・ａ-ｆ だけを半角へ変換(NFKC は ①②③ 等まで巻き込むので使わない)。 */
function toHalfWidthHex(text: string): string {
  return text
    .replace(/＃/g, '#')
    .replace(/[０-９Ａ-Ｆａ-ｆ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

/** `#rgb` / `rgb` / `#rrggbb` / `rrggbb`(大小無視・全角可)を `#rrggbb` に正規化。不正値は null。 */
function normalizeHex(text: string): string | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(toHalfWidthHex(text).trim());
  if (!m) return null;
  const digits = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1];
  return `#${digits}`;
}

/** 描画色のチップと HEX 欄。Enter / blur で確定、Escape と不正値の blur で現在色へ戻す。 */
export function ColorRow() {
  const primary = useStore((s) => s.primary);
  const setPrimary = useStore((s) => s.setPrimary);
  const hex = rgbaToHex(primary);
  const [draft, setDraft] = useState<string | null>(null);
  const parsed = draft === null ? null : normalizeHex(draft);

  const commit = () => {
    if (parsed) setPrimary(hexToRgba(parsed));
    setDraft(null);
  };

  return (
    <div className="color-row">
      <input type="color" className="color-chip" aria-label="描画色ピッカー" title="描画色ピッカー"
        value={hex} onChange={(e) => setPrimary(hexToRgba(e.target.value))} />
      <input type="text" className="color-hex" aria-label="描画色 HEX" spellCheck={false} maxLength={7}
        autoComplete="off" value={draft ?? hex} aria-invalid={draft !== null && parsed === null}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          // IME 変換中の Escape は変換の取り消しなので、入力中の draft は破棄しない。
          if (e.key === 'Escape' && (e.nativeEvent.isComposing || e.keyCode === 229)) return;
          if (e.key === 'Escape' && draft !== null) {
            markEscapeHandled(e.nativeEvent);
            setDraft(null);
            return;
          }
          if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (parsed) commit();
        }}
        onBlur={commit} />
    </div>
  );
}

/** 保存済みブラシプリセット。最後に適用した物を aria-pressed で示す(UI ローカル状態)。 */
export function BrushPresetList() {
  const presets = useStore((s) => s.brushPresets.presets);
  const applyBrushPreset = useStore((s) => s.applyBrushPreset);
  const [lastId, setLastId] = useState<string | null>(null);
  if (presets.length === 0) return null;
  return (
    <div className="brush-presets">
      {presets.map((preset) => (
        <button key={preset.id} type="button" className="mini" title={preset.name}
          aria-pressed={lastId === preset.id}
          onClick={() => { applyBrushPreset(preset.id); setLastId(preset.id); }}>
          {preset.name}
        </button>
      ))}
    </div>
  );
}
