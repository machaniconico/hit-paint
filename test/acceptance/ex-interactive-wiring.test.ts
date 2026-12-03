// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';
import { useStore } from '../../src/state/store';

describe('EX Interactive Wiring: Animation EX, 3D Pose/LT, and Auto Timelapse UI', () => {
  it('adds animation frames and exposes rational FPS & 2D camera controls in Animation tab', () => {
    useStore.getState().newDocument(32, 32, 'Anim UI');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => root.render(createElement(ExStudioDock)));
      const animTab = Array.from(container.querySelectorAll('[role="tab"]')).find(
        (el) => el.textContent === 'アニメ',
      ) as HTMLButtonElement;
      act(() => animTab.click());

      const beforeCount = useStore.getState().timeline.frames.length;
      const addBtn = Array.from(container.querySelectorAll('button')).find(
        (el) => el.textContent === '＋ セル追加',
      ) as HTMLButtonElement;
      act(() => addBtn.click());
      expect(useStore.getState().timeline.frames.length).toBe(beforeCount + 1);
      expect(container.querySelector('select[aria-label="アニメFPS"]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('outputs 3D LT lineart and tone bands with pose controls in 3D/LT tab', async () => {
    useStore.getState().newDocument(64, 64, '3D Pose LT');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => root.render(createElement(ExStudioDock)));
      const tab3d = Array.from(container.querySelectorAll('[role="tab"]')).find(
        (el) => el.textContent === '3D/LT',
      ) as HTMLButtonElement;
      act(() => tab3d.click());

      expect(container.querySelector('input[aria-label="3D左腕"]')).not.toBeNull();
      const ltBtn = Array.from(container.querySelectorAll('button')).find(
        (el) => el.textContent === 'LT線画出力',
      ) as HTMLButtonElement;
      await act(async () => {
        ltBtn.click();
        await new Promise((r) => setTimeout(r, 40));
      });
      const ltLayer = useStore.getState().doc.layers.find((l) => l.role === 'scene3d');
      expect(ltLayer).toBeDefined();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('auto-captures Timelapse frames on rev increment when enabled', async () => {
    useStore.getState().newDocument(32, 32, 'Timelapse UI');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => root.render(createElement(ExStudioDock)));
      const macroTab = Array.from(container.querySelectorAll('[role="tab"]')).find(
        (el) => el.textContent === 'マクロ',
      ) as HTMLButtonElement;
      act(() => macroTab.click());

      const toggle = container.querySelector('input[aria-label="タイムラプス自動録画"]') as HTMLInputElement;
      await act(async () => {
        toggle.click();
        await new Promise((r) => setTimeout(r, 30));
      });
      await act(async () => {
        useStore.getState().bump();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(container.textContent).toContain('記録フレーム: 2');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
