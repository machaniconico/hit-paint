import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

import { ExStudioToggle, StudioShell } from '../src/ui/StudioShell';

// EX ドックのチャンク取得失敗(再デプロイ後の 404)を再現する。
vi.mock('../src/ui/palettes/ExStudioDock', () => {
  throw new Error('chunk 404');
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('StudioShell', () => {
  it('keeps the canvas mounted when the EX dock chunk fails to load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    try {
      act(() => root.render(createElement(StudioShell, null,
        createElement('canvas'),
        createElement(ExStudioToggle),
      )));
      const canvas = host.querySelector('canvas');
      const toggle = host.querySelector<HTMLButtonElement>('[aria-label="EX Studio パレット切替"]')!;

      act(() => toggle.click());
      await vi.waitFor(async () => {
        await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
        expect(host.querySelector('[role="alert"]')?.textContent).toContain('読込に失敗しました');
      });
      // 同じ DOM ノードのまま = 再マウントされておらず、描いた内容が残る。
      expect(host.querySelector('canvas')).toBe(canvas);

      act(() => toggle.click());
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(host.querySelector('canvas')).toBe(canvas);
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.restoreAllMocks();
    }
  });
});
