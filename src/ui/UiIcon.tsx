// UI 部品用の 16px 線画アイコン。記号グリフの代わりに使う(装飾なので aria-hidden)。
const PATHS = {
  swap: 'M4 6h9M10 3l3 3-3 3M12 10H3M6 7l-3 3 3 3',
  reset: 'M3 3h10v10H3zM3 13L13 3',
  close: 'M4 4l8 8M12 4l-8 8',
  chevron: 'M4 6l4 4 4-4',
  check: 'M3 8.5l3.5 3.5L13 4.5',
  prev: 'M10 3L5 8l5 5',
  next: 'M6 3l5 5-5 5',
  plus: 'M8 3v10M3 8h10',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M5 4.5l.5 8.5h5l.5-8.5',
  grip: 'M6 3.5v0M10 3.5v0M6 8v0M10 8v0M6 12.5v0M10 12.5v0',
  detach: 'M9.5 3H13v3.5M13 3L8 8M11 9.5V13H3V5h3.5',
  dock: 'M2.5 3h11v10h-11zM6.5 3v10',
} as const;

export type UiIconName = keyof typeof PATHS;

export function UiIcon({ name }: { name: UiIconName }) {
  return (
    <svg className="ui-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor"
      strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={PATHS[name]} />
    </svg>
  );
}
