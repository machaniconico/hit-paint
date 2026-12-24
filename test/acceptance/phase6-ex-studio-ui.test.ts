// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  DEFAULT_TOOL_SHORTCUTS,
  ShortcutService,
  TEMP_TOOL_HOLD_MS,
} from '../../src/ui/input/shortcut-service';
import { EX_PALETTES, ExStudioDock } from '../../src/ui/palettes/ExStudioDock';
import { App } from '../../src/App';
import { BLEND_MODES, type ToolId } from '../../src/types';

describe('Phase 6: EX Studio UI, ShortcutService & 12-Palette Integration', () => {
  it('ShortcutService supports 250ms temporary tool switch, IME auto-disable, and JSON customization', () => {
    let tool: ToolId = 'brush';
    let clock = 1000;
    const svc = new ShortcutService(
      () => tool,
      (t) => { tool = t; },
      DEFAULT_TOOL_SHORTCUTS,
      () => clock,
    );

    // 1. IME composing event MUST be ignored
    expect(svc.handleKeyDown({ key: 'e', isComposing: true })).toBe(false);
    expect(tool).toBe('brush');
    expect(svc.handleKeyDown({ key: 'Process', keyCode: 229 })).toBe(false);
    expect(tool).toBe('brush');

    // 2. Hold >= 250ms -> temporary switch, restores previous tool on keyup
    expect(svc.handleKeyDown({ key: 'e' })).toBe(true);
    expect(tool).toBe('eraser');
    clock += TEMP_TOOL_HOLD_MS + 10;
    expect(svc.handleKeyUp({ key: 'e' })).toBe(true);
    expect(tool).toBe('brush');

    // 3. Tap < 250ms -> permanent switch
    expect(svc.handleKeyDown({ key: 'e' })).toBe(true);
    expect(tool).toBe('eraser');
    clock += 80;
    expect(svc.handleKeyUp({ key: 'e' })).toBe(true);
    expect(tool).toBe('eraser');

    // 4. JSON customization roundtrip
    const customJson = JSON.stringify({ q: 'liquify', b: 'brush' });
    svc.deserializeShortcuts(customJson);
    expect(svc.shortcuts.q).toBe('liquify');
    expect(JSON.parse(svc.serializeShortcuts()).q).toBe('liquify');
  });

  it('ExStudioDock exposes all 12 CLIP STUDIO PAINT EX palettes and full 29 blend modes', () => {
    expect(EX_PALETTES.length).toBe(12);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(createElement(ExStudioDock));
      });
      const tabs = container.querySelectorAll('[role="tab"]');
      expect(tabs.length).toBe(12);

      // Switch to Layers tab and verify all 29 blend modes (28 + pass-through) are rendered
      const layersTab = Array.from(tabs).find((el) => el.textContent === 'レイヤー') as HTMLButtonElement;
      expect(layersTab).toBeDefined();
      act(() => {
        layersTab.click();
      });
      const options = container.querySelectorAll('select[aria-label="EX Blend Mode"] option');
      expect(options.length).toBe(BLEND_MODES.length);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('App renders inside StudioShell with EX Studio toggle button', () => {
    const fakeCtx = new Proxy(
      {
        putImageData: vi.fn(),
        drawImage: vi.fn(),
        clearRect: vi.fn(),
        fillRect: vi.fn(),
        strokeRect: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        setTransform: vi.fn(),
        translate: vi.fn(),
        scale: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        stroke: vi.fn(),
        setLineDash: vi.fn(),
      },
      { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : vi.fn()) },
    );
    const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      fakeCtx as unknown as CanvasRenderingContext2D,
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(createElement(App));
      });
      const toggle = container.querySelector('button[aria-label="EX Studio パレット切替"]');
      expect(toggle).not.toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
      spy.mockRestore();
    }
  });
});
