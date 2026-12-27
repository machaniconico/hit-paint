// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_LIGHT_TABLE_SLOTS,
  addLightTableSlot,
  createLightTableState,
  removeLightTableSlot,
  renderLightTableComposite,
  resetLightTableSlotTransform,
  setLightTableEnabled,
  updateLightTableSlot,
} from '../../src/domain/anim/light-table';
import { useStore } from '../../src/state/store';
import type { RGBA } from '../../src/types';
import { DocumentTabsPanel } from '../../src/ui/palettes/DocumentTabsPanel';
import { LightTablePanel } from '../../src/ui/palettes/LightTablePanel';
import { clearCurrentFile } from '../../src/ui/desktop-session';
import * as workspaceTabs from '../../src/ui/workspace-tabs';
import {
  closeSplitView,
  closeTab,
  getActiveTabId,
  getSplitViewState,
  getTabCompositeFrame,
  getWorkspaceTabs,
  openNewTab,
  resetWorkspaceTabsForTest,
  setSplitView,
  setSplitViewLayout,
  switchToTab,
  toggleSplitViewportSync,
} from '../../src/ui/workspace-tabs';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RED: RGBA = { r: 255, g: 0, b: 0, a: 255 };
const GREEN: RGBA = { r: 0, g: 255, b: 0, a: 255 };
const BLUE: RGBA = { r: 0, g: 0, b: 255, a: 255 };

function paintPixel(x: number, y: number, color: RGBA): void {
  const state = useStore.getState();
  const layer = state.doc.layers.find(({ id }) => id === state.doc.activeLayerId);
  if (!layer?.pixels) throw new Error('No active raster layer');
  const before = layer.pixels.slice();
  const offset = (y * state.doc.width + x) * 4;
  layer.pixels[offset] = color.r;
  layer.pixels[offset + 1] = color.g;
  layer.pixels[offset + 2] = color.b;
  layer.pixels[offset + 3] = color.a;
  state.commitEdit('テスト描画', layer.id, before);
}

function rgbaAt(data: Uint8ClampedArray, width: number, x: number, y: number): number[] {
  const offset = (y * width + x) * 4;
  return Array.from(data.slice(offset, offset + 4));
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((done) => setTimeout(done, 0));
  });
}

describe('split view state machine', () => {
  beforeEach(() => {
    resetWorkspaceTabsForTest();
    useStore.getState().newDocument(4, 4, 'Alpha');
    useStore.getState().resetViewport();
    clearCurrentFile();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects invalid targets and exposes layout, sync and close controls', () => {
    expect(getSplitViewState()).toEqual({
      enabled: false,
      secondaryTabId: null,
      layout: 'horizontal',
      syncViewport: false,
    });

    const first = getActiveTabId()!;
    expect(setSplitView(first)).toBe(false);
    expect(setSplitView('missing')).toBe(false);

    const second = openNewTab({ width: 4, height: 4, name: 'Beta' })!;
    expect(setSplitView(getActiveTabId()!)).toBe(false);
    expect(setSplitView('missing')).toBe(false);
    expect(setSplitView(first, 'vertical')).toBe(true);
    expect(getSplitViewState()).toEqual({
      enabled: true,
      secondaryTabId: first,
      layout: 'vertical',
      syncViewport: false,
    });

    setSplitViewLayout('horizontal');
    expect(getSplitViewState().layout).toBe('horizontal');
    expect(toggleSplitViewportSync()).toBe(true);
    expect(getSplitViewState().syncViewport).toBe(true);
    expect(toggleSplitViewportSync()).toBe(false);
    expect(getSplitViewState().syncViewport).toBe(false);

    closeSplitView();
    expect(getSplitViewState()).toEqual({
      enabled: false,
      secondaryTabId: null,
      layout: 'horizontal',
      syncViewport: false,
    });
    expect(setSplitView(first)).toBe(true);
    resetWorkspaceTabsForTest();
    expect(getSplitViewState()).toEqual({
      enabled: false,
      secondaryTabId: null,
      layout: 'horizontal',
      syncViewport: false,
    });
    expect(second).toBeTruthy();
  });

  it('swaps the secondary tab when switching to the tab shown in the split view', () => {
    const first = getActiveTabId()!;
    const second = openNewTab({ width: 4, height: 4, name: 'Beta' })!;
    const third = openNewTab({ width: 4, height: 4, name: 'Gamma' })!;
    expect(setSplitView(first)).toBe(true);
    expect(switchToTab(first)).toBe(true);
    expect(getActiveTabId()).toBe(first);
    expect(getSplitViewState()).toMatchObject({ enabled: true, secondaryTabId: third });

    expect(switchToTab(second)).toBe(true);
    expect(getActiveTabId()).toBe(second);
    expect(getSplitViewState()).toMatchObject({ enabled: true, secondaryTabId: third });

    expect(switchToTab(third)).toBe(true);
    expect(getActiveTabId()).toBe(third);
    expect(getSplitViewState()).toMatchObject({ enabled: true, secondaryTabId: second });
    expect(getSplitViewState().secondaryTabId).not.toBe(getActiveTabId());
  });

  it('closes split view when the secondary or final pair disappears', () => {
    const first = getActiveTabId()!;
    const second = openNewTab({ width: 4, height: 4, name: 'Beta' })!;
    expect(setSplitView(first)).toBe(true);
    expect(closeTab(first)).toBe(true);
    expect(getSplitViewState()).toEqual({
      enabled: false,
      secondaryTabId: null,
      layout: 'horizontal',
      syncViewport: false,
    });
    expect(getWorkspaceTabs().map(({ id }) => id)).toEqual([second]);

    const third = openNewTab({ width: 4, height: 4, name: 'Gamma' })!;
    const fourth = openNewTab({ width: 4, height: 4, name: 'Delta' })!;
    expect(setSplitView(third)).toBe(true);
    expect(closeTab(third)).toBe(true);
    expect(getSplitViewState().enabled).toBe(false);
    expect(getSplitViewState().secondaryTabId).toBeNull();
    expect(fourth).toBeTruthy();
    expect(second).toBeTruthy();
  });

  it('composites active and inactive tab pages from live state and snapshots', () => {
    const first = getActiveTabId()!;
    paintPixel(0, 0, RED);
    const second = openNewTab({ width: 4, height: 4, name: 'Beta' })!;
    paintPixel(0, 0, BLUE);

    const active = getTabCompositeFrame(second)!;
    expect(active.width).toBe(4);
    expect(active.height).toBe(4);
    expect(rgbaAt(active.data, 4, 0, 0)).toEqual([0, 0, 255, 255]);

    const inactive = getTabCompositeFrame(first)!;
    expect(rgbaAt(inactive.data, 4, 0, 0)).toEqual([255, 0, 0, 255]);
    expect(getTabCompositeFrame('missing')).toBeNull();

    paintPixel(1, 1, GREEN);
    expect(rgbaAt(getTabCompositeFrame(second)!.data, 4, 1, 1)).toEqual([0, 255, 0, 255]);
    expect(rgbaAt(getTabCompositeFrame(first)!.data, 4, 1, 1)).toEqual([255, 255, 255, 255]);
  });
});

describe('DocumentTabsPanel split view UI', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetWorkspaceTabsForTest();
    useStore.getState().newDocument(4, 4, 'Alpha');
    useStore.getState().resetViewport();
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('scales and bounds the same centered pan in both split previews', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const first = getActiveTabId()!;
    openNewTab({ width: 800, height: 400, name: 'Beta' });
    setSplitView(first);
    toggleSplitViewportSync();
    useStore.getState().setViewport({ zoom: 2, panX: 200, panY: -100 });
    act(() => root.render(createElement(DocumentTabsPanel)));

    const panes = host.querySelectorAll<HTMLCanvasElement>('[data-split-pane] canvas');
    expect(panes).toHaveLength(2);
    for (const canvas of panes) {
      expect(canvas.dataset.viewportSynced).toBe('true');
      expect(canvas.parentElement!.style.overflow).toBe('hidden');
      expect(canvas.style.transformOrigin).toBe('center');
      // A quarter-width pan moves a 160px preview by 40px.
      expect(canvas.style.transform).toBe('translate(25%, -25%) scale(2)');
    }
    act(() => useStore.getState().setViewport({ panX: -5000, panY: 5000 }));
    for (const canvas of panes) {
      // At 2x the canvas extends half a pane beyond each edge.
      expect(canvas.style.transform).toBe('translate(-50%, 50%) scale(2)');
    }
  });

  it('uses safe transforms in both synced previews when viewport values are invalid', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const first = getActiveTabId()!;
    openNewTab({ width: 800, height: 400, name: 'Beta' });
    setSplitView(first);
    toggleSplitViewportSync();
    act(() => root.render(createElement(DocumentTabsPanel)));

    const panes = host.querySelectorAll<HTMLCanvasElement>('[data-split-pane] canvas[data-viewport-synced="true"]');
    expect(panes).toHaveLength(2);

    act(() => useStore.getState().setViewport({ zoom: 2, panX: Number.NaN, panY: Number.POSITIVE_INFINITY }));
    for (const canvas of panes) {
      expect(canvas.style.transform).toBe('translate(0%, 0%) scale(2)');
    }

    act(() => useStore.getState().setViewport({ zoom: 0, panX: Number.NaN, panY: Number.POSITIVE_INFINITY }));
    for (const canvas of panes) {
      expect(canvas.style.transform).toBe('translate(0%, 0%) scale(1)');
    }

    for (const zoom of [-2, Number.NaN, Number.POSITIVE_INFINITY]) {
      act(() => useStore.getState().setViewport({ zoom }));
      for (const canvas of panes) {
        expect(canvas.style.transform).toBe('translate(0%, 0%) scale(1)');
      }
    }
  });

  it('pans both synced previews at 1x zoom', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const first = getActiveTabId()!;
    openNewTab({ width: 4, height: 4, name: 'Beta' });
    setSplitView(first);
    toggleSplitViewportSync();
    act(() => root.render(createElement(DocumentTabsPanel)));

    act(() => useStore.getState().setViewport({ zoom: 1, panX: 1, panY: -1 }));

    const panes = host.querySelectorAll<HTMLCanvasElement>('[data-split-pane] canvas[data-viewport-synced="true"]');
    expect(panes).toHaveLength(2);
    for (const canvas of panes) {
      expect(canvas.style.transform).toBe('translate(25%, -25%) scale(1)');
    }
  });

  it.each(['no frame', 'invalid dimensions', 'a drawing error'])(
    'clears the secondary canvas when the new tab preview has %s',
    (failure) => {
      const first = getActiveTabId()!;
      const second = openNewTab({ width: 4, height: 4, name: 'Beta' })!;
      openNewTab({ width: 4, height: 4, name: 'Gamma' });
      setSplitView(second);

      const clearRect = vi.fn();
      const putImageData = vi.fn();
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
        if (!this.closest('[data-split-pane="secondary"]')) return null;
        return {
          clearRect,
          createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
          putImageData,
        } as unknown as CanvasRenderingContext2D;
      });
      act(() => root.render(createElement(DocumentTabsPanel)));

      const secondary = host.querySelector<HTMLCanvasElement>('[data-split-pane="secondary"] canvas')!;
      expect(secondary.getAttribute('aria-label')).toBe('Beta の分割プレビュー');
      expect(putImageData).toHaveBeenCalled();
      expect(clearRect).not.toHaveBeenCalled();

      if (failure === 'a drawing error') {
        putImageData.mockImplementationOnce(() => { throw new Error('Preview drawing failed'); });
      } else {
        const frame = failure === 'no frame' ? null : { width: 0, height: 4, data: new Uint8ClampedArray() };
        const originalGetTabCompositeFrame = getTabCompositeFrame;
        vi.spyOn(workspaceTabs, 'getTabCompositeFrame').mockImplementation((tabId) =>
          tabId === first ? frame : originalGetTabCompositeFrame(tabId),
        );
      }

      act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="Alpha を分割表示"]')!.click(); });

      expect(host.querySelector('canvas[aria-label="Alpha の分割プレビュー"]')).toBe(secondary);
      expect(clearRect).toHaveBeenCalledTimes(1);
      expect(clearRect).toHaveBeenCalledWith(0, 0, 4, 4);
    },
  );

  it('draws both split panes, changes their layout, and follows the active viewport while synced', async () => {
    const first = getActiveTabId()!;
    paintPixel(0, 0, RED);
    const second = openNewTab({ width: 6, height: 5, name: 'Beta' })!;
    paintPixel(0, 0, BLUE);

    const drawn = new Map<HTMLCanvasElement, Uint8ClampedArray>();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return {
        createImageData: (width: number, height: number) => ({
          width,
          height,
          data: new Uint8ClampedArray(width * height * 4),
        }),
        putImageData: (image: { data: Uint8ClampedArray }) => {
          drawn.set(this, new Uint8ClampedArray(image.data));
        },
      } as unknown as CanvasRenderingContext2D;
    });

    act(() => root.render(createElement(DocumentTabsPanel)));
    await flush();

    const splitButton = host.querySelector<HTMLButtonElement>('button[aria-label="Alpha を分割表示"]')!;
    expect(splitButton).toBeTruthy();
    act(() => { splitButton.click(); });
    await flush();

    expect(getSplitViewState()).toMatchObject({
      enabled: true,
      secondaryTabId: first,
      layout: 'horizontal',
    });
    const layout = host.querySelector<HTMLElement>('[data-split-layout]')!;
    expect(layout.dataset.splitLayout).toBe('horizontal');
    expect(layout.style.display).toBe('flex');
    expect(layout.style.flexDirection).toBe('row');
    const activeCanvas = layout.querySelector<HTMLCanvasElement>('[data-split-pane="active"] canvas')!;
    expect(rgbaAt(drawn.get(activeCanvas)!, 6, 0, 0)).toEqual([0, 0, 255, 255]);
    const preview = layout.querySelector('[data-split-preview]')!;
    expect(preview.textContent).toContain('Alpha');
    expect(preview.textContent).toContain('4×4');
    expect(preview.textContent).toContain('1P');
    const secondaryCanvas = preview.querySelector('canvas')!;
    expect(rgbaAt(drawn.get(secondaryCanvas)!, 4, 0, 0)).toEqual([255, 0, 0, 255]);

    act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="上下分割"]')!.click(); });
    expect(getSplitViewState().layout).toBe('vertical');
    expect(host.querySelector('[data-split-preview]')?.getAttribute('data-layout')).toBe('vertical');
    expect(layout.dataset.splitLayout).toBe('vertical');
    expect(layout.style.flexDirection).toBe('column');

    act(() => useStore.getState().setViewport({ zoom: 2, panX: 12, panY: -5 }));
    expect(secondaryCanvas.style.transform).toBe('');
    act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="ズーム/パン同期"]')!.click(); });
    expect(getSplitViewState().syncViewport).toBe(true);
    expect(secondaryCanvas.dataset.viewportSynced).toBe('true');
    expect(secondaryCanvas.style.transform).toBe('translate(50%, -50%) scale(2)');
    act(() => useStore.getState().setViewport({ zoom: 1.5, panX: -4, panY: 9 }));
    expect(secondaryCanvas.style.transform).toBe('translate(-50%, 50%) scale(1.5)');
    act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="ズーム/パン同期"]')!.click(); });
    expect(activeCanvas.style.transform).toBe('');
    expect(secondaryCanvas.dataset.viewportSynced).toBeUndefined();
    expect(secondaryCanvas.style.transform).toBe('');

    act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="分割表示を閉じる"]')!.click(); });
    expect(getSplitViewState().enabled).toBe(false);
    expect(host.querySelector('[data-split-preview]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Alpha を分割表示"]')).toBeTruthy();
    expect(second).not.toBe(first);
  });
});

describe('light table slots', () => {
  it('adds slots with defaults, clamps, and enforces the eight-slot limit', () => {
    const initial = createLightTableState();
    expect(initial).toEqual({ enabled: false, slots: [] });
    const enabled = setLightTableEnabled(initial, true);
    expect(enabled.enabled).toBe(true);

    const first = addLightTableSlot(enabled, { frameIndex: -3.7, opacity: 1.8, tint: 'cyan' });
    expect(first.slots).toHaveLength(1);
    expect(first.slots[0]).toMatchObject({
      label: 'Frame 1',
      frameIndex: 0,
      offsetX: 0,
      offsetY: 0,
      scale: 1,
      rotationDeg: 0,
      flipX: false,
      opacity: 1,
      tint: 'cyan',
      visible: true,
    });

    const second = addLightTableSlot(first, { frameIndex: 2.9, label: 'Underlay', opacity: -0.5, tint: 'magenta' });
    expect(second.slots[1]).toMatchObject({
      label: 'Underlay',
      frameIndex: 2,
      opacity: 0,
      tint: 'magenta',
    });
    expect(second.slots[1].id).not.toBe(second.slots[0].id);

    const fallback = addLightTableSlot(second, { frameIndex: Number.NaN, opacity: Number.NaN });
    expect(fallback.slots[2]).toMatchObject({ frameIndex: 0, opacity: 1 });

    let state = fallback;
    for (let i = state.slots.length; i < MAX_LIGHT_TABLE_SLOTS; i += 1) {
      state = addLightTableSlot(state, { frameIndex: i });
    }
    expect(state.slots).toHaveLength(MAX_LIGHT_TABLE_SLOTS);
    const overflow = addLightTableSlot(state, { frameIndex: 99 });
    expect(overflow).toBe(state);
    expect(overflow.slots).toHaveLength(MAX_LIGHT_TABLE_SLOTS);
  });

  it('updates, clamps, resets and removes slots without mutating input state', () => {
    let state = addLightTableSlot(addLightTableSlot(createLightTableState(), { frameIndex: 0 }), { frameIndex: 1 });
    const id = state.slots[0].id;
    const unchanged = updateLightTableSlot(state, 'missing', { scale: 2 });
    expect(unchanged).toBe(state);

    const updated = updateLightTableSlot(state, id, {
      offsetX: 12.5,
      offsetY: -4,
      scale: 20,
      rotationDeg: 45,
      flipX: true,
      opacity: 2,
      tint: 'amber',
      visible: false,
      label: 'Renamed',
      frameIndex: -2.9,
    });
    expect(state.slots[0].scale).toBe(1);
    expect(updated.slots[0]).toMatchObject({
      offsetX: 12.5,
      offsetY: -4,
      scale: 8,
      rotationDeg: 45,
      flipX: true,
      opacity: 1,
      tint: 'amber',
      visible: false,
      label: 'Renamed',
      frameIndex: 0,
    });

    const clampedLow = updateLightTableSlot(updated, id, { scale: 0, opacity: -1 });
    expect(clampedLow.slots[0]).toMatchObject({ scale: 0.1, opacity: 0 });

    const nanFallback = updateLightTableSlot(clampedLow, id, {
      offsetX: Number.NaN,
      offsetY: Number.POSITIVE_INFINITY,
      rotationDeg: Number.NEGATIVE_INFINITY,
      scale: Number.NaN,
      opacity: Number.NaN,
      tint: 'unknown' as never,
    });
    expect(nanFallback.slots[0]).toMatchObject({
      offsetX: 12.5,
      offsetY: -4,
      rotationDeg: 45,
      scale: 0.1,
      opacity: 0,
      tint: 'amber',
    });

    const reset = resetLightTableSlotTransform(nanFallback, id);
    expect(reset.slots[0]).toMatchObject({
      offsetX: 0,
      offsetY: 0,
      scale: 1,
      rotationDeg: 0,
      flipX: false,
      label: 'Renamed',
    });
    expect(reset.slots[1]).toEqual(nanFallback.slots[1]);

    const removed = removeLightTableSlot(reset, id);
    expect(removed.slots).toHaveLength(1);
    expect(removed.slots[0].id).not.toBe(id);
    expect(removeLightTableSlot(removed, id)).toBe(removed);
    expect(resetLightTableSlotTransform(removed, id)).toBe(removed);
  });
});

describe('light table compositor', () => {
  const base = new Uint8ClampedArray(4 * 4 * 4);
  const twoByTwo = new Uint8ClampedArray([
    1, 0, 0, 255, 2, 0, 0, 255,
    3, 0, 0, 255, 4, 0, 0, 255,
  ]);
  const white = new Uint8ClampedArray([255, 255, 255, 255]);

  function stateWithSlot(overrides: Parameters<typeof updateLightTableSlot>[2] = {}) {
    let state = addLightTableSlot(createLightTableState(), { frameIndex: 0, opacity: 1 });
    state = setLightTableEnabled(state, true);
    if (Object.keys(overrides).length > 0) {
      state = updateLightTableSlot(state, state.slots[0].id, overrides);
    }
    return state;
  }

  function rawSlotState(overrides: Parameters<typeof updateLightTableSlot>[2]) {
    const state = stateWithSlot();
    return { ...state, slots: [{ ...state.slots[0], ...overrides }] };
  }

  it.each([
    [{ scale: 0 }, { scale: 0.1 }],
    [{ scale: -1 }, { scale: 0.1 }],
    [{ scale: 20 }, { scale: 8 }],
    [{ scale: NaN }, { scale: 1 }],
    [{ scale: Infinity }, { scale: 1 }],
    [{ opacity: 3 }, { opacity: 1 }],
    [{ opacity: -1 }, { opacity: 0 }],
    [{ opacity: NaN }, { opacity: 0 }],
    [{ opacity: Infinity }, { opacity: 0 }],
    [{ offsetX: NaN, offsetY: Infinity }, { offsetX: 0, offsetY: 0 }],
  ])('sanitizes raw slot parameters %o', (raw, sanitized) => {
    const filled = new Uint8ClampedArray(3 * 3 * 4).fill(60);
    const source = new Uint8ClampedArray(filled.length);
    source.set([0, 255, 0, 255], 0);
    source.set([255, 180, 30, 120], 4 * 4);
    const result = renderLightTableComposite(filled, 3, 3, rawSlotState(raw), () => source);
    expect(result).toEqual(renderLightTableComposite(filled, 3, 3, rawSlotState(sanitized), () => source));
    expect(filled).toEqual(new Uint8ClampedArray(filled.length).fill(60));
  });

  it.each([
    [Number.MAX_VALUE, 128],
    [-Number.MAX_VALUE, 232],
    [-450, 270],
    [Infinity, 0],
    [NaN, 0],
  ])('normalizes rotation %s during slot updates and rendering', (rotationDeg, normalized) => {
    const state = stateWithSlot({ rotationDeg });
    expect(state.slots[0].rotationDeg).toBe(normalized);

    const filled = new Uint8ClampedArray(twoByTwo.length).fill(30);
    const expected = renderLightTableComposite(filled, 2, 2, rawSlotState({ rotationDeg: normalized }), () => twoByTwo);
    expect(expected).not.toEqual(filled);
    expect(renderLightTableComposite(filled, 2, 2, rawSlotState({ rotationDeg }), () => twoByTwo)).toEqual(expected);
  });

  it('returns an unchanged copy for disabled, empty or degenerate bounds', () => {
    const filled = new Uint8ClampedArray([10, 20, 30, 255]);
    const disabled = { enabled: false, slots: stateWithSlot().slots };
    const copy = renderLightTableComposite(filled, 1, 1, disabled, () => white);
    expect(copy).toEqual(filled);
    expect(copy).not.toBe(filled);

    const enabledNoSlots = setLightTableEnabled(createLightTableState(), true);
    expect(renderLightTableComposite(filled, 1, 1, enabledNoSlots, () => white)).toEqual(filled);
    expect(renderLightTableComposite(filled, 0, 1, stateWithSlot(), () => white)).toEqual(filled);
    expect(renderLightTableComposite(filled, 1, -1, stateWithSlot(), () => white)).toEqual(filled);

    const hidden = updateLightTableSlot(stateWithSlot(), stateWithSlot().slots[0].id, { visible: false });
    expect(renderLightTableComposite(filled, 1, 1, hidden, () => white)).toEqual(filled);
    const transparent = updateLightTableSlot(stateWithSlot(), stateWithSlot().slots[0].id, { opacity: 0 });
    expect(renderLightTableComposite(filled, 1, 1, transparent, () => white)).toEqual(filled);
  });

  it('translates, rotates 90 degrees, and flips horizontally with bilinear sampling', () => {
    const source = new Uint8ClampedArray(3 * 3 * 4);
    source.set([255, 0, 0, 255], 0);
    const baseTransparent = new Uint8ClampedArray(3 * 3 * 4);

    const translated = renderLightTableComposite(
      baseTransparent,
      3,
      3,
      stateWithSlot({ offsetX: 1, offsetY: 0 }),
      () => source,
    );
    expect(rgbaAt(translated, 3, 1, 0)).toEqual([255, 0, 0, 255]);
    expect(rgbaAt(translated, 3, 0, 0)).toEqual([0, 0, 0, 0]);

    const base2 = new Uint8ClampedArray(2 * 2 * 4);
    const rotated = renderLightTableComposite(
      base2,
      2,
      2,
      stateWithSlot({ rotationDeg: 90 }),
      () => twoByTwo,
    );
    expect(rgbaAt(rotated, 2, 0, 0)[0]).toBe(3);
    expect(rgbaAt(rotated, 2, 1, 0)[0]).toBe(1);
    expect(rgbaAt(rotated, 2, 0, 1)[0]).toBe(4);
    expect(rgbaAt(rotated, 2, 1, 1)[0]).toBe(2);

    const flipped = renderLightTableComposite(
      base2,
      2,
      2,
      stateWithSlot({ flipX: true }),
      () => twoByTwo,
    );
    expect(rgbaAt(flipped, 2, 0, 0)[0]).toBe(2);
    expect(rgbaAt(flipped, 2, 1, 0)[0]).toBe(1);
    expect(rgbaAt(flipped, 2, 0, 1)[0]).toBe(4);
    expect(rgbaAt(flipped, 2, 1, 1)[0]).toBe(3);
  });

  it('ignores transparent blue when interpolating a half-pixel red edge', () => {
    const source = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 0]);
    const result = renderLightTableComposite(
      new Uint8ClampedArray(8), 2, 1, stateWithSlot({ offsetX: 0.5 }), () => source,
    );
    expect(rgbaAt(result, 2, 1, 0)).toEqual([255, 0, 0, 128]);
  });

  it('applies tints and blends opacity over the destination buffer', () => {
    const transparent = new Uint8ClampedArray(4);
    const cyan = renderLightTableComposite(transparent, 1, 1, stateWithSlot({ tint: 'cyan' }), () => white);
    expect(rgbaAt(cyan, 1, 0, 0)).toEqual([0, 180, 255, 255]);
    const magenta = renderLightTableComposite(transparent, 1, 1, stateWithSlot({ tint: 'magenta' }), () => white);
    expect(rgbaAt(magenta, 1, 0, 0)).toEqual([255, 64, 180, 255]);
    const amber = renderLightTableComposite(transparent, 1, 1, stateWithSlot({ tint: 'amber' }), () => white);
    expect(rgbaAt(amber, 1, 0, 0)).toEqual([255, 176, 0, 255]);

    const blackSource = new Uint8ClampedArray([0, 0, 0, 255]);
    const tintedBlack = renderLightTableComposite(transparent, 1, 1, stateWithSlot({ tint: 'cyan' }), () => blackSource);
    expect(rgbaAt(tintedBlack, 1, 0, 0)).toEqual([0, 0, 0, 255]);

    const blackBase = new Uint8ClampedArray([0, 0, 0, 255]);
    const half = renderLightTableComposite(blackBase, 1, 1, stateWithSlot({ opacity: 0.5 }), () => white);
    expect(rgbaAt(half, 1, 0, 0)).toEqual([128, 128, 128, 255]);
    expect(rgbaAt(blackBase, 1, 0, 0)).toEqual([0, 0, 0, 255]);

    const skipped = renderLightTableComposite(transparent, 1, 1, stateWithSlot(), () => new Uint8ClampedArray(3));
    expect(rgbaAt(skipped, 1, 0, 0)).toEqual([0, 0, 0, 0]);
    expect(renderLightTableComposite(base, 4, 4, stateWithSlot(), () => null)).toEqual(base);
  });
});

describe('LightTablePanel preview', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useStore.getState().newDocument(4, 4, 'Alpha');
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Canvas test browser');
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('applies sequential opacity changes after each input handler returns', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    act(() => root.render(createElement(LightTablePanel)));
    const add = Array.from(host.querySelectorAll('button')).find(button => button.textContent?.includes('スロット追加'))!;
    act(() => add.click());
    const opacity = host.querySelector<HTMLInputElement>('input[type="range"]')!;
    for (const value of [0.5, 0.6]) {
      act(() => {
        opacity.valueAsNumber = value;
        opacity.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(host.textContent).toContain(`不透明度 ${value * 100}%`);
    }
  });

  function mockPreviewContext() {
    const createImageData = vi.fn((width: number, height: number) => ({
      data: new Uint8ClampedArray(width * height * 4),
    }));
    const putImageData = vi.fn();
    const clearRect = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      createImageData, putImageData, clearRect,
    } as unknown as CanvasRenderingContext2D);
    return { createImageData, putImageData, clearRect };
  }

  it('redraws an enabled light table after an in-place pixel edit', () => {
    const { putImageData } = mockPreviewContext();
    act(() => root.render(createElement(LightTablePanel)));
    const add = Array.from(host.querySelectorAll('button')).find(button => button.textContent?.includes('スロット追加'))!;
    act(() => add.click());
    act(() => host.querySelector<HTMLButtonElement>('button[aria-pressed="false"]')!.click());
    expect(host.querySelector('input[aria-label="スロット名"]')).not.toBeNull();
    expect(putImageData).toHaveBeenCalled();
    putImageData.mockClear();

    act(() => paintPixel(0, 0, RED));

    expect(putImageData).toHaveBeenCalledOnce();
    expect(rgbaAt(putImageData.mock.calls[0][0].data, 4, 0, 0)).toEqual([255, 0, 0, 255]);
  });

  it('clears the previous preview for invalid dimensions', () => {
    const { createImageData, putImageData, clearRect } = mockPreviewContext();
    act(() => root.render(createElement(LightTablePanel)));
    expect(createImageData).toHaveBeenCalledWith(4, 4);
    expect(putImageData).toHaveBeenCalledOnce();
    createImageData.mockClear();
    putImageData.mockClear();

    const { doc } = useStore.getState();
    for (const [width, height] of [[0, 0], [-1, 4], [4, -1], [1.5, 4], [4, 1.5]]) {
      act(() => useStore.setState({ doc: { ...doc, width, height } }));
      expect(clearRect).toHaveBeenCalledWith(0, 0, 4, 4);
      clearRect.mockClear();
      expect(createImageData).not.toHaveBeenCalled();
      expect(putImageData).not.toHaveBeenCalled();
    }
  });

  it('clears the preview and keeps the panel mounted when drawing fails', () => {
    const { putImageData, clearRect } = mockPreviewContext();
    putImageData.mockImplementationOnce(() => { throw new DOMException('Invalid image data', 'IndexSizeError'); });

    expect(() => act(() => root.render(createElement(LightTablePanel)))).not.toThrow();
    expect(putImageData).toHaveBeenCalledOnce();
    expect(clearRect).toHaveBeenCalledWith(0, 0, 4, 4);
    expect(host.querySelector('canvas')).not.toBeNull();
  });
});
