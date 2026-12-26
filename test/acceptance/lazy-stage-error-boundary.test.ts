// PaintStage のレンダー例外からページ切替で回復することを確認する。
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { App } from '../../src/App';
import { useStore } from '../../src/state/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const renderError = new Error('Test PaintStage render error');

vi.mock('../../src/ui/PaintStage', () => ({
  default: function PaintStage({ state }: Parameters<typeof import('../../src/ui/PaintStage').default>[0]) {
    if (state.doc.name === 'Broken') throw renderError;
    return createElement('canvas', { 'aria-label': state.doc.name });
  },
}));

it('recovers the stage from a render error when the page session changes', async () => {
  const store = useStore.getState();
  store.newDocument(8, 8, 'Healthy');
  store.addPage({ name: 'Broken' });
  const { pageSession } = useStore.getState();

  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  const handleError = (event: ErrorEvent) => {
    if (event.error === renderError) event.preventDefault();
  };
  window.addEventListener('error', handleError);
  try {
    await act(async () => root.render(createElement(App)));
    const stage = host.querySelector('.stage')!;
    const healthyPage = await vi.waitFor(async () => {
      await act(() => vi.dynamicImportSettled());
      expect(stage.querySelector('.load-error[role="alert"]')).not.toBeNull();
      const tab = host.querySelector<HTMLButtonElement>('.page-tabs button[aria-label="ページ 1 Healthy"]');
      expect(tab).not.toBeNull();
      return tab!;
    });

    await act(async () => healthyPage.click());

    expect(useStore.getState().pageSession).toBe(pageSession + 1);
    expect(host.querySelector('.stage')).toBe(stage);
    expect(stage.querySelector('[role="alert"]')).toBeNull();
    expect(stage.querySelector('canvas[aria-label="Healthy"]')).not.toBeNull();
  } finally {
    await act(async () => {
      root.unmount();
      await vi.dynamicImportSettled();
    });
    host.remove();
    window.removeEventListener('error', handleError);
    consoleError.mockRestore();
  }
});
