import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useStore } from '../src/state/store';
import type { ToolId } from '../src/types';
import { TOOL_ICON_PATHS } from '../src/ui/ToolIcon';
import { TOOL_GROUPS, Toolbar } from '../src/ui/Toolbar';

const EXPECTED: readonly ToolId[] = [
  'brush', 'eraser', 'fill', 'gradient', 'pen', 'text', 'shape', 'eyedropper', 'liquify',
  'select-rect', 'select-ellipse', 'select-lasso', 'select-polygon', 'select-magnetic', 'quick-select', 'select-row', 'select-col', 'move', 'magic-wand', 'transform', 'pan',
];
const sorted = (ids: readonly string[]) => [...ids].sort();

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('tool icon definitions', () => {
  it('defines exactly one non-empty, unique path per tool', () => {
    expect(sorted(Object.keys(TOOL_ICON_PATHS))).toEqual(sorted(EXPECTED));
    const paths = Object.values(TOOL_ICON_PATHS);
    expect(new Set(paths).size).toBe(EXPECTED.length);
    for (const d of paths) expect(d).toMatch(/^M[\d\s.\-MmLlHhVvCcSsQqTtAaZz]+$/);
  });

  it('places every tool in the rail exactly once', () => {
    expect(sorted(TOOL_GROUPS.flat().map((t) => t.id))).toEqual(sorted(EXPECTED));
  });
});

describe('Toolbar', () => {
  let host: HTMLDivElement;
  let root: Root;

  const button = (id: ToolId) => host.querySelector<HTMLButtonElement>(`button[data-tool="${id}"]`)!;
  const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>('button[data-tool]'));
  const press = (key: string) =>
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });

  beforeEach(() => {
    useStore.getState().setTool('brush');
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    act(() => root.render(createElement(Toolbar)));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('renders a labelled vertical toolbar with three separators', () => {
    const rail = host.querySelector('aside.toolbar')!;
    expect(rail.getAttribute('role')).toBe('toolbar');
    expect(rail.getAttribute('aria-label')).toBe('ツール');
    expect(rail.getAttribute('aria-orientation')).toBe('vertical');
    expect(rail.querySelectorAll('hr.tool-sep')).toHaveLength(3);
  });

  it('renders each tool as an icon-only button with accessible attributes', () => {
    expect(buttons()).toHaveLength(EXPECTED.length);
    for (const tool of TOOL_GROUPS.flat()) {
      const el = button(tool.id);
      expect(el.type).toBe('button');
      expect(el.getAttribute('aria-label')).toBe(tool.label);
      expect(el.title).toBe(tool.key ? `${tool.label} (${tool.key})` : tool.label);
      expect(el.textContent).toBe('');
      const svg = el.querySelector('svg')!;
      expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
      expect(svg.getAttribute('stroke-width')).toBe('1.75');
      expect(svg.getAttribute('stroke-linecap')).toBe('round');
      expect(svg.getAttribute('stroke-linejoin')).toBe('round');
      expect(svg.getAttribute('aria-hidden')).toBe('true');
      expect(svg.querySelector('path')!.getAttribute('d')).toBe(TOOL_ICON_PATHS[tool.id]);
    }
    expect(button('select-lasso').title).toBe('投げ縄選択 (L)');
    expect(button('liquify').title).toBe('液状化');
  });

  it('selects a tool on click and follows external tool changes', () => {
    act(() => button('fill').click());
    expect(useStore.getState().tool).toBe('fill');
    expect(button('fill').getAttribute('aria-pressed')).toBe('true');
    expect(button('brush').getAttribute('aria-pressed')).toBe('false');

    act(() => useStore.getState().setTool('pan'));
    expect(button('pan').getAttribute('aria-pressed')).toBe('true');
    expect(buttons().filter((el) => el.getAttribute('aria-pressed') === 'true')).toHaveLength(1);
  });

  it('keeps one tab stop and moves focus with arrow keys without selecting', () => {
    const tabStops = () => buttons().filter((el) => el.tabIndex === 0);
    expect(tabStops()).toEqual([button('brush')]);

    act(() => button('brush').focus());
    press('ArrowUp');
    expect(document.activeElement).toBe(button('pan'));
    press('ArrowDown');
    press('ArrowDown');
    expect(document.activeElement).toBe(button('eraser'));
    expect(tabStops()).toEqual([button('eraser')]);
    press('End');
    expect(document.activeElement).toBe(button('pan'));
    press('Home');
    expect(document.activeElement).toBe(button('brush'));
    press('ArrowDown');
    expect(useStore.getState().tool).toBe('brush');

    act(() => (document.activeElement as HTMLElement).blur());
    expect(tabStops()).toEqual([button('brush')]);
  });
});
