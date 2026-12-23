import type { PaintDocument } from '../../types';
import type { BindingDirection, SpreadSpec } from '../../domain/manga/spread';

export type KnifeDirection = 'horizontal' | 'vertical' | 'diagonal';

type SpreadRecord = Pick<PaintDocument, 'width' | 'height' | 'dpi'> & { spec: SpreadSpec };

// Keep only layout metadata for the session, across dock mounts and repeated splits.
export const spreadRecords = new Map<string, SpreadRecord>();

interface MmFieldProps {
  label: string;
  max: number;
  value: string;
  normalized: number;
  onChange(value: string): void;
}

function MmField({ label, max, value, normalized, onChange }: MmFieldProps) {
  return (
    <label className="ex-row">
      <span>{label}</span>
      <input type="number" className="tabular-nums" style={{ inlineSize: '5.5rem' }}
        min={0} max={max} step={0.1} value={value}
        onChange={(event) => onChange(event.target.value)} onBlur={() => onChange(String(normalized))} />
    </label>
  );
}

interface SpreadControlsProps {
  binding: BindingDirection;
  onBindingChange(binding: BindingDirection): void;
  gutter: Omit<MmFieldProps, 'label' | 'max'>;
  canMerge: boolean;
  canSplit: boolean;
  onMerge(): void;
  onSplit(): void;
}

export function SpreadControls({ binding, onBindingChange, gutter, canMerge, canSplit, onMerge, onSplit }: SpreadControlsProps) {
  return (
    <div className="ex-card">
      <h4>見開き結合・分割</h4>
      <label className="ex-row">
        <span>綴じ方向</span>
        <select value={binding} onChange={(event) => onBindingChange(event.target.value as BindingDirection)}>
          <option value="rtl">右綴じ</option>
          <option value="ltr">左綴じ</option>
        </select>
      </label>
      <MmField label="ノド幅 (mm)" max={30} {...gutter} />
      <button type="button" className="ex-btn" disabled={!canMerge} onClick={onMerge}>隣接2Pを見開き結合</button>
      <button type="button" className="ex-btn" disabled={!canSplit} onClick={onSplit}>見開きを2Pに分割</button>
      <div className="ex-status">結合・分割は元のページを残し、結果を作品の末尾に追加します。分割ページは表示中のレイヤーを統合します。</div>
    </div>
  );
}

interface KnifeControlsProps {
  direction: KnifeDirection;
  onDirectionChange(direction: KnifeDirection): void;
  canSplit: boolean;
  onSplit(): void;
}

export function KnifeControls({ direction, onDirectionChange, canSplit, onSplit }: KnifeControlsProps) {
  return (
    <>
      <label className="ex-row">
        <span>分割方向</span>
        <select value={direction} onChange={(event) => onDirectionChange(event.target.value as KnifeDirection)}>
          <option value="horizontal">水平</option>
          <option value="vertical">垂直</option>
          <option value="diagonal">斜め</option>
        </select>
      </label>
      <button type="button" className="ex-btn" disabled={!canSplit} onClick={onSplit}>コマをナイフ分割</button>
    </>
  );
}

interface PdfPrintControlsProps {
  bleed: Omit<MmFieldProps, 'label' | 'max'>;
  includeCropMarks: boolean;
  onCropMarksChange(enabled: boolean): void;
  spreadMode: boolean;
  onSpreadModeChange(enabled: boolean): void;
}

export function PdfPrintControls({ bleed, includeCropMarks, onCropMarksChange, spreadMode, onSpreadModeChange }: PdfPrintControlsProps) {
  return (
    <>
      <MmField label="断ち切り (mm)" max={15} {...bleed} />
      <label className="ex-row">
        <span>トンボ出力</span>
        <input type="checkbox" checked={includeCropMarks} onChange={(event) => onCropMarksChange(event.target.checked)} />
      </label>
      <label className="ex-row">
        <span>見開きPDFモード</span>
        <input type="checkbox" checked={spreadMode} onChange={(event) => onSpreadModeChange(event.target.checked)} />
      </label>
    </>
  );
}
