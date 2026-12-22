import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { exportPNG } from '../src/io/png';
import { useStore } from '../src/state/store';
import { FileMenus } from '../src/ui/FileMenus';
import { ExStudioDock } from '../src/ui/palettes/ExStudioDock';
import { StatusBar } from '../src/ui/StatusBar';
import { StudioShell } from '../src/ui/StudioShell';

vi.mock('../src/io/png', () => ({ exportPNG: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const CLOSE = '[aria-label="EX Studio を閉じる"]';

beforeEach(() => {
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) => (target[key] ??= vi.fn()),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const store = useStore.getState();
  store.newDocument(400, 200, 'gate2');
  store.resetViewport();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe('EX dock close button (narrow width)', () => {
  it('renders a close button only when onClose is given, and calls it on click', () => {
    act(() => root.render(createElement(ExStudioDock, {})));
    expect($(CLOSE)).toBeNull();

    const onClose = vi.fn();
    act(() => root.render(createElement(ExStudioDock, { onClose })));
    const button = $<HTMLButtonElement>(CLOSE)!;
    expect(button.type).toBe('button');
    expect(button.textContent).toBe('×');
    click(button);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes the dock inside StudioShell', async () => {
    act(() => root.render(createElement(StudioShell, { showExDockByDefault: true, children: createElement('main') })));
    // lazy の解決は act を抜けるたびに反映されるので、act の外でポーリングする。
    await vi.waitFor(async () => {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      expect($(CLOSE)).not.toBeNull();
    }, { timeout: 10_000 });
    expect($('.ex-dock')).not.toBeNull();
    click($(CLOSE)!);
    expect($('.ex-dock')).toBeNull();
  });
});

describe('StatusBar extreme viewport values', () => {
  const view = () => {
    const zoom = host.querySelector('.status-zoom')!;
    const rotation = host.querySelector('.status-rotation')!;
    return { zoom, rotation };
  };

  beforeEach(() => act(() => root.render(createElement(StatusBar))));

  it.each([
    ['MAX_VALUE', Number.MAX_VALUE],
    ['-MAX_VALUE', -Number.MAX_VALUE],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['0', 0],
    ['-1', -1],
  ])('never shows NaN/Infinity for zoom and rotation = %s', (_name, value) => {
    act(() => useStore.getState().setViewport({ zoom: value, rotation: value }));
    const { zoom, rotation } = view();
    for (const el of [zoom, rotation]) {
      expect(el.textContent).not.toMatch(/NaN|Infinity/);
      expect(el.getAttribute('aria-label')).not.toMatch(/NaN|Infinity/);
    }
    expect(rotation.textContent).toMatch(/^\d+°$/);
  });

  it('clamps a huge zoom to 3200%', () => {
    act(() => useStore.getState().setViewport({ zoom: Number.MAX_VALUE }));
    expect(view().zoom.textContent).toBe('3200%');
    expect(view().zoom.getAttribute('aria-label')).toContain('3200%');
  });
});

describe('PNG export failure', () => {
  it('alerts instead of leaving an unhandled rejection when exportPNG rejects', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      vi.mocked(exportPNG).mockRejectedValue(new Error('toBlob failed'));
      const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
      act(() => root.render(createElement(FileMenus)));
      const button = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'PNG書き出し')!;
      click(button);
      await vi.waitFor(() => expect(alertSpy).toHaveBeenCalledWith('PNG書き出しに失敗しました: toBlob failed'));
      // 未処理拒否は次の macrotask 以降に検出されるので、少し待ってから確認する。
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
