import type { ToolId } from '../types';

// 24x24 の線画。1 ツール = 1 path にして gzip が効くようにする。
export const TOOL_ICON_PATHS: Record<ToolId, string> = {
  brush: 'M20 4c-3 1.5-6.5 5-8.5 7.5l1 1C15 10.5 18.5 7 20 4zM9 13c-2 0-3 1.5-3 3s-1 2.7-2 3c1 .7 2.3 1 3.5 1 2.5 0 4-1.6 4-3.8C11.5 14.5 10.5 13 9 13z',
  eraser: 'M14 4l6 6-9 9H7l-3-3a1.5 1.5 0 010-2zM9 9l6 6M11 19h9',
  fill: 'M5 11l7-7 7 7-7 7zM9 7L6 4M5 11h14M20 15c1 1.5 2 2.7 2 3.7a2 2 0 01-4 0c0-1 1-2.2 2-3.7z',
  gradient: 'M4 4h16v16H4zM6.5 4v16M9 4v16M12.5 4v16',
  pen: 'M12 3l6 9-3 6H9l-3-6zM12 3v8M12 11a1.5 1.5 0 100 3 1.5 1.5 0 100-3M9 21h6',
  eyedropper: 'M12 6l6 6M14 8l3.5-3.5a2.1 2.1 0 013 3L17 11M14 8l-8.5 8.5L4 20l3.5-1.5L16 10',
  text: 'M5 7V4h14v3M12 4v16M9 20h6',
  shape: 'M12 3l4.5 8h-9zM4 14h6v6H4zM17 14a3 3 0 100 6 3 3 0 100-6',
  liquify: 'M3 7c3-3 6 3 9 0s6-3 9 0M3 12c3-3 6 3 9 0s6-3 9 0M3 17c3-3 6 3 9 0s6-3 9 0',
  'select-rect': 'M4 7V4h3M10.5 4h3M17 4h3v3M20 10.5v3M20 17v3h-3M13.5 20h-3M7 20H4v-3M4 13.5v-3',
  'select-ellipse': 'M10.2 3.7a8.5 8.5 0 013.6 0M16.6 4.9a8.5 8.5 0 012.5 2.5M20.3 10.2a8.5 8.5 0 010 3.6M19.1 16.6a8.5 8.5 0 01-2.5 2.5M13.8 20.3a8.5 8.5 0 01-3.6 0M7.4 19.1a8.5 8.5 0 01-2.5-2.5M3.7 13.8a8.5 8.5 0 010-3.6M4.9 7.4a8.5 8.5 0 012.5-2.5',
  'select-lasso': 'M12 4c5 0 9 2.5 9 6s-4 6-9 6-9-2.5-9-6 4-6 9-6zM7 15c-2 1-2 3 0 3.5s1 2.5-1 2.5',
  'select-polygon': 'M4 6l12-3 5 10-9 7-9-5zM6 16q-3 4 2 5',
  'select-magnetic': 'M4 4v9a8 8 0 0016 0V4h-5v9a3 3 0 01-6 0V4zM4 8h5m6 0h5',
  'quick-select': 'M4 20q4 0 6-2a3 3 0 00-4-4q-1 1-2 6zM8 13L18 3q3-1 2 2L11 16M3 10V7m2-3h3m9 16h3v-3',
  'select-row': 'M3 10h18v4H3zM5 6h2m4 0h2m4 0h2M5 18h2m4 0h2m4 0h2',
  'select-col': 'M10 3h4v18h-4zM6 5v2m0 4v2m0 4v2M18 5v2m0 4v2m0 4v2',
  'magic-wand': 'M4 20L15 9M12.5 7.5l4 4M18 3v4M16 5h4M9 3v4M7 5h4M19 13v4M17 15h4',
  move: 'M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3',
  transform: 'M7 5h10M19 7v10M17 19H7M5 17V7M3 3h4v4H3zM17 3h4v4h-4zM3 17h4v4H3zM17 17h4v4h-4z',
  pan: 'M8 13V6a1.5 1.5 0 013 0v5V4.5a1.5 1.5 0 013 0V11V6a1.5 1.5 0 013 0v6V9a1.5 1.5 0 013 0v6c0 3.5-2.5 6-6 6h-1c-2.5 0-4-1-5.5-3L4 14.5a1.6 1.6 0 012.5-2L8 14',
};

export function ToolIcon({ tool }: { tool: ToolId }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={TOOL_ICON_PATHS[tool]} />
    </svg>
  );
}
