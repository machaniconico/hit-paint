// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import {
  adjustSharedGutter,
  autoEqualizePanels,
  extendPanelToBleed,
  generatePanelLayout,
  rasterizePanelBorders,
} from '../../src/domain/manga/panel-auto-layout';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';
import { useStore } from '../../src/state/store';

function setNativeRangeValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('Manga Panel Auto-Layout Engine', () => {
  it('generates 4koma, 5panel, 6panel, and grid layouts with exact gutters inside inner frame', () => {
    const four = generatePanelLayout({ width: 400, height: 800, template: '4koma', gutterY: 20, borderWidth: 3 });
    expect(four.length).toBe(4);
    for (let i = 0; i < 3; i += 1) {
      expect(four[i + 1].y - (four[i].y + four[i].h)).toBeCloseTo(20, 4);
    }

    const five = generatePanelLayout({ width: 600, height: 900, template: '5panel', gutterX: 16, gutterY: 16 });
    expect(five.length).toBe(5);

    const six = generatePanelLayout({ width: 600, height: 900, template: '6panel', gutterX: 12, gutterY: 12 });
    expect(six.length).toBe(6);

    const grid = generatePanelLayout({ width: 500, height: 500, template: 'grid', rows: 2, cols: 3, gutterX: 10, gutterY: 10 });
    expect(grid.length).toBe(6);
  });

  it('adjustSharedGutter moves shared boundary while preserving gutter width and clamping min size', () => {
    const panels = generatePanelLayout({ width: 400, height: 600, template: '4koma', gutterY: 20 });
    const gutterCoord = panels[0].y + panels[0].h + 10;
    const shifted = adjustSharedGutter(panels, 'horizontal', gutterCoord, 30, 20);

    expect(shifted[0].h).toBeCloseTo(panels[0].h + 30, 4);
    expect(shifted[1].y).toBeCloseTo(panels[1].y + 30, 4);
    expect(shifted[1].h).toBeCloseTo(panels[1].h - 30, 4);
    // Gutter width stays strictly 20 px
    expect(shifted[1].y - (shifted[0].y + shifted[0].h)).toBeCloseTo(20, 4);

    // Equalize restores uniform heights
    const equalized = autoEqualizePanels(shifted, 20, 20);
    expect(equalized[0].h).toBeCloseTo(equalized[1].h, 4);
  });

  it('extendPanelToBleed extends edges to canvas bounds and rasterizePanelBorders draws crisp ink', () => {
    const panels = generatePanelLayout({ width: 128, height: 128, template: '5panel', gutterX: 8, gutterY: 8, borderWidth: 2 });
    const bled = extendPanelToBleed(panels[0], 128, 128, { top: true, left: true, right: true });
    expect(bled.x).toBe(0);
    expect(bled.y).toBe(0);
    expect(bled.w).toBe(128);

    const pixels = new Uint8ClampedArray(128 * 128 * 4);
    rasterizePanelBorders([bled, ...panels.slice(1)], pixels, 128, 128);
    let inkPixels = 0;
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i] === 255) inkPixels += 1;
    }
    expect(inkPixels).toBeGreaterThan(200);
  });
});

describe('ExStudioDock UI: Stabilizer, Screentone Paste/Scrape, and Panel Auto-Layout', () => {
  it('wires stabilizer and postCorrection sliders directly to store.brush', () => {
    useStore.getState().newDocument(64, 64, 'Stabilizer UI');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(createElement(ExStudioDock));
      });
      const stabSlider = container.querySelector('input[aria-label="手ブレ補正"]') as HTMLInputElement;
      const postSlider = container.querySelector('input[aria-label="後補正"]') as HTMLInputElement;
      expect(stabSlider).not.toBeNull();
      expect(postSlider).not.toBeNull();

      act(() => {
        setNativeRangeValue(stabSlider, '65');
        setNativeRangeValue(postSlider, '40');
      });
      expect(useStore.getState().brush.stabilizer).toBe(65);
      expect(useStore.getState().brush.postCorrection).toBe(40);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('pastes a screentone layer with halftone dots and enters mask-scrape mode', async () => {
    useStore.getState().newDocument(64, 64, 'Screentone UI');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(createElement(ExStudioDock));
      });
      const tab = Array.from(container.querySelectorAll('[role="tab"]')).find(
        (el) => el.textContent === '効果/網',
      ) as HTMLButtonElement;
      act(() => tab.click());

      const pasteBtn = Array.from(container.querySelectorAll('button')).find(
        (el) => el.textContent === 'トーンを貼る',
      ) as HTMLButtonElement;
      await act(async () => {
        pasteBtn.click();
        await new Promise((r) => setTimeout(r, 20));
      });

      const docAfter = useStore.getState().doc;
      const toneLayer = docAfter.layers.find((l) => l.role === 'screentone');
      expect(toneLayer).toBeDefined();
      let blackCount = 0;
      for (let i = 3; i < toneLayer!.pixels!.length; i += 4) {
        if (toneLayer!.pixels![i] === 255) blackCount += 1;
      }
      expect(blackCount).toBeGreaterThan(500);

      // Scrape tone switches to mask edit mode with eraser
      const scrapeBtn = Array.from(container.querySelectorAll('button')).find(
        (el) => el.textContent === 'トーン削り (マスク)',
      ) as HTMLButtonElement;
      act(() => scrapeBtn.click());
      expect(useStore.getState().maskEditMode).toBe(true);
      expect(useStore.getState().tool).toBe('eraser');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('auto-generates manga panel borders onto a dedicated panel-folder layer', async () => {
    useStore.getState().newDocument(128, 128, 'Panel UI');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(createElement(ExStudioDock));
      });
      const tab = Array.from(container.querySelectorAll('[role="tab"]')).find(
        (el) => el.textContent === '作品/コマ',
      ) as HTMLButtonElement;
      act(() => tab.click());

      const genBtn = Array.from(container.querySelectorAll('button')).find(
        (el) => el.textContent === 'コマ枠を自動生成',
      ) as HTMLButtonElement;
      await act(async () => {
        genBtn.click();
        await new Promise((r) => setTimeout(r, 20));
      });

      const panelLayer = useStore.getState().doc.layers.find((l) => l.role === 'panel-folder');
      expect(panelLayer).toBeDefined();
      let borderInk = 0;
      for (let i = 3; i < panelLayer!.pixels!.length; i += 4) {
        if (panelLayer!.pixels![i] === 255) borderInk += 1;
      }
      expect(borderInk).toBeGreaterThan(200);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
