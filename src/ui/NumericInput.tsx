import { useEffect, useState } from 'react';

export function NumericInput({ value, min, max, commit }: {
  value: number; min: number; max: number; commit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  return <input type="number" min={min} max={max} value={draft}
    onChange={e => {
      const { value: nextDraft, valueAsNumber: parsed } = e.currentTarget;
      setDraft(nextDraft);
      if (Number.isFinite(parsed) && parsed >= min && parsed <= max) commit(parsed);
    }}
    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
    onBlur={() => {
      const next = draft === '' ? value : Math.min(max, Math.max(min, Math.round(Number(draft))));
      setDraft(String(next));
      if (next !== value) commit(next);
    }} />;
}
