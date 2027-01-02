// @vitest-environment jsdom
import * as React from 'react';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

it('M41-08 defers the graph chunk, isolates loading failure and preserves the camera form', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    for (const failure of [false, true]) {
      vi.resetModules();
      vi.doMock('react', () => React);
      let settle!: () => void;
      const gate = new Promise<void>(resolve => { settle = resolve; });
      const loader = vi.fn(async () => {
        await gate;
        if (failure) throw new Error('graph offline');
        return vi.importActual<typeof import('../../src/ui/palettes/KeyframeGraphEditor')>('../../src/ui/palettes/KeyframeGraphEditor');
      });
      vi.doMock('../../src/ui/palettes/KeyframeGraphEditor', loader);
      const { ExStudioDock } = await import('../../src/ui/palettes/ExStudioDock');
      const container = document.createElement('div');
      document.body.append(container);
      const root = createRoot(container);
      const button = (name: string) => [...container.querySelectorAll('button')].find(b => b.textContent === name)!;
      const click = (name: string) => act(() => button(name).click());
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await act(async () => root.render(createElement(ExStudioDock)));
        click('アニメ');
        const toggle = 'グラフエディタ';
        expect(button(toggle).getAttribute('aria-expanded')).toBe('false');
        expect(loader).not.toHaveBeenCalled();
        click(toggle);
        await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(1));
        expect(container.querySelector('[aria-busy="true"]')?.textContent).toContain('グラフを読み込み中…');
        if (!failure) click(toggle);
        await act(async () => { settle(); await vi.dynamicImportSettled(); });
        if (!failure) {
          expect(button(toggle).getAttribute('aria-expanded')).toBe('false');
          expect(container.querySelector('.keyframe-graph-editor')).toBeNull();
          click(toggle);
          expect(container.querySelector('.keyframe-graph-editor')).toBeTruthy();
        } else {
          expect(container.querySelector('[role="alert"]')?.textContent).toContain('作品を保存して再読込');
        }
        expect(loader).toHaveBeenCalledTimes(1);
        click(toggle);
        expect(document.activeElement).toBe(button(toggle));
        click('キー追加/更新');
        expect(button('キー削除').disabled).toBe(false);
      } finally {
        act(() => root.unmount());
        container.remove();
        error.mockRestore();
        vi.doUnmock('../../src/ui/palettes/KeyframeGraphEditor');
        vi.doUnmock('react');
      }
    }
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
}, 20000);
