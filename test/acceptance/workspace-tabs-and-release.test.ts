// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stageWindowsRelease } from '../../scripts/stage-windows-release';
import { useStore } from '../../src/state/store';
import type { RGBA } from '../../src/types';
import { StudioShell } from '../../src/ui/StudioShell';
import { DocumentTabsPanel } from '../../src/ui/palettes/DocumentTabsPanel';
import { clearCurrentFile, getCurrentFilePath, setCurrentFile } from '../../src/ui/desktop-session';
import { hasUnsavedWorkspaceChanges, isDocumentDirty, markDocumentSaved } from '../../src/ui/document-dirty';
import {
  closeTab,
  getActiveTabId,
  getWorkspaceTabs,
  openNewTab,
  resetWorkspaceTabsForTest,
  switchToTab,
  syncActiveTabMetadata,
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

function pixelAt(x: number, y: number): number[] {
  const { doc } = useStore.getState();
  const layer = doc.layers.find(({ id }) => id === doc.activeLayerId);
  if (!layer?.pixels) throw new Error('No active raster layer');
  const offset = (y * doc.width + x) * 4;
  return Array.from(layer.pixels.slice(offset, offset + 4));
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((done) => setTimeout(done, 0));
  });
}

describe('workspace tabs: independent multi-canvas documents', () => {
  beforeEach(() => {
    resetWorkspaceTabsForTest();
    useStore.getState().newDocument(4, 4, 'Workspace A');
    useStore.getState().resetViewport();
    clearCurrentFile();
  });

  const warning = vi.fn((event: Event) => event.preventDefault());
  beforeEach(() => {
    warning.mockClear();
    window.addEventListener('hit:toast', warning);
  });
  afterEach(() => {
    window.removeEventListener('hit:toast', warning);
    vi.restoreAllMocks();
  });

  it('cancels beforeunload while only an inactive tab is dirty', () => {
    const first = getActiveTabId()!;
    paintPixel(0, 0, RED);
    expect(openNewTab({ width: 4, height: 4 })).toBeTruthy();
    expect(isDocumentDirty()).toBe(false);
    expect(hasUnsavedWorkspaceChanges()).toBe(true);
    const root = createRoot(document.createElement('div'));
    const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    try {
      act(() => root.render(createElement(StudioShell, { children: null })));
      expect(unload()).toBe(false);
      expect(switchToTab(first)).toBe(true);
      markDocumentSaved();
      expect(unload()).toBe(true);
    } finally {
      act(() => root.unmount());
    }
  });

  it.each([true, false])('requires a second close within eight seconds (active=%s)', (active) => {
    const first = getActiveTabId()!;
    paintPixel(0, 0, RED);
    const second = openNewTab({ width: 4, height: 4 })!;
    if (active) expect(switchToTab(first)).toBe(true);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    expect(closeTab(first)).toBe(false);
    expect(getWorkspaceTabs()).toHaveLength(2);
    expect(warning.mock.calls[0][0]).toMatchObject({ detail: { tone: 'warn' } });
    now.mockReturnValue(9001);
    expect(closeTab(first)).toBe(false);
    expect(closeTab(first)).toBe(true);
    expect(getActiveTabId()).toBe(second);
    expect(hasUnsavedWorkspaceChanges()).toBe(false);
  });

  it('closes a clean active tab immediately', () => {
    const first = getActiveTabId();
    expect(closeTab(openNewTab({ width: 4, height: 4 })!)).toBe(true);
    expect(getActiveTabId()).toBe(first);
    expect(warning).not.toHaveBeenCalled();
  });

  it('keeps active and inactive page frames and independent undo/redo stacks', () => {
    const state = useStore.getState;
    const first = getActiveTabId()!;
    const page = state().doc.id;
    state().addAnimFrame();
    state().setOnionSkin(true);
    const initial = pixelAt(0, 0);
    paintPixel(0, 0, RED);
    state().addPage({ width: 4, height: 4 });
    state().addAnimFrame();
    paintPixel(0, 0, GREEN);
    paintPixel(0, 0, BLUE);
    state().undo();
    const second = openNewTab({ width: 4, height: 4 })!;
    expect(state()).toMatchObject({ canUndo: false, canRedo: false });
    expect(switchToTab(first)).toBe(true);
    expect(state().timeline.frames).toHaveLength(2);
    expect(state()).toMatchObject({ canUndo: true, canRedo: true });
    state().redo();
    expect(pixelAt(0, 0)).toEqual([0, 0, 255, 255]);
    state().undo();
    expect(pixelAt(0, 0)).toEqual([0, 255, 0, 255]);
    expect(state().selectPage(page)).toBe(true);
    expect(state().timeline.frames).toHaveLength(2);
    expect(state()).toMatchObject({ onionSkinEnabled: true, canUndo: true });
    state().undo();
    expect(pixelAt(0, 0)).toEqual(initial);
    expect(switchToTab(second)).toBe(true);
    expect(state().timeline.frames).toHaveLength(1);
    expect(switchToTab(first)).toBe(true);
    expect(state().canRedo).toBe(true);
    state().redo();
    expect(pixelAt(0, 0)).toEqual([255, 0, 0, 255]);
  });

  it('restores all active and saved selection pixels on resize undo across tab switches', () => {
    const state = useStore.getState;
    const first = getActiveTabId()!;
    const expectMasks = (pixels: number) => {
      const { doc } = state();
      const all = new Uint8ClampedArray(pixels).fill(255);
      expect(doc.selection?.mask).toEqual(all);
      expect(doc.savedSelections?.[0].mask).toEqual(all);
    };
    state().selectAllArea();
    state().saveSelection('all');
    state().resizeCanvasTo(2, 2, 'top-left');
    const second = openNewTab()!;
    expect(switchToTab(first)).toBe(true);
    state().undo();
    expectMasks(16);
    state().redo();
    expectMasks(4);
    expect(switchToTab(second)).toBe(true);
    expect(switchToTab(first)).toBe(true);
    state().undo();
    expectMasks(16);
  });

  it('keeps the current workspace on capture failure', () => {
    const first = getActiveTabId()!;
    const second = openNewTab({ width: 4, height: 4 });
    const state = useStore.getState();
    vi.spyOn(globalThis, 'structuredClone').mockImplementation(() => { throw new Error('capture'); });
    expect(switchToTab(first)).toBe(false);
    expect(openNewTab()).toBeNull();
    expect(syncActiveTabMetadata()).toBeNull();
    expect(getActiveTabId()).toBe(second);
    expect(useStore.getState()).toBe(state);
  });

  it('rolls back tool state, Quick Mask draft history and both page histories after a subscriber throws', async () => {
    const state = useStore.getState;
    const first = getActiveTabId()!;
    const second = openNewTab({ width: 4, height: 4 })!;
    const page = state().doc.id;
    state().addAnimFrame();
    paintPixel(0, 0, RED);
    state().addPage();
    state().addAnimFrame();
    const original = pixelAt(0, 0);
    paintPixel(0, 0, BLUE);
    await state().toggleQuickMaskMode();
    state().setSelection({ width: 4, height: 4, mask: new Uint8ClampedArray(16).fill(128) });
    state().setSymmetry({ mode: 'both' });
    useStore.setState({ maskEditMode: true, cloneSourceX: 1, cloneSourceY: 2,
      penPath: { points: [], closed: false } });
    const before = state();
    const off = useStore.subscribe((next) => {
      if (next.project.name === 'Workspace A') throw new Error('subscriber');
    });
    try {
      expect(switchToTab(first)).toBe(false);
    } finally {
      off();
    }
    expect(getActiveTabId()).toBe(second);
    for (const key of ['project', 'doc', 'viewport', 'timeline', 'symmetry', 'maskEditMode',
      'cloneSourceX', 'cloneSourceY', 'penPath', 'quickMaskMode', 'quickMaskBuffer'] as const) {
      expect(state()[key]).toBe(before[key]);
    }
    state().undo();
    expect(state().quickMaskBuffer).toEqual(new Uint8ClampedArray(16));
    expect(state().canRedo).toBe(true);
    state().redo();
    expect(state().quickMaskBuffer?.[0]).toBe(128);
    state().undo();
    await state().toggleQuickMaskMode();
    state().undo();
    expect(pixelAt(0, 0)).toEqual(original);
    expect(state().selectPage(page)).toBe(true);
    expect(state().timeline.frames).toHaveLength(2);
    state().undo();
    expect(pixelAt(0, 0)).toEqual(original);
  });

  it.each([{ width: 0, height: 4 }, { height: -1 }, { width: 1.5 }, { width: 50_000, height: 50_000 }])(
    'leaves the document, active tab and file binding intact for invalid dimensions %j', (size) => {
      const id = getActiveTabId();
      setCurrentFile('/tmp/workspace-a.hitbook');
      paintPixel(0, 0, RED);
      const state = useStore.getState();
      const tabs = getWorkspaceTabs();

      expect(openNewTab(size)).toBeNull();
      expect(useStore.getState()).toBe(state);
      expect(getActiveTabId()).toBe(id);
      expect(getWorkspaceTabs()).toEqual(tabs);
      expect(getCurrentFilePath()).toBe('/tmp/workspace-a.hitbook');
      expect(isDocumentDirty()).toBe(true);
    },
  );

  it('retries initial capture after a snapshot failure', () => {
    const clone = vi.spyOn(globalThis, 'structuredClone').mockImplementationOnce(() => {
      throw new Error('Snapshot failed');
    });
    try {
      expect(() => getWorkspaceTabs()).toThrow('Snapshot failed');
    } finally {
      clone.mockRestore();
    }

    expect(getWorkspaceTabs()).toEqual([expect.objectContaining({ id: getActiveTabId(), name: 'Workspace A' })]);
    expect(openNewTab({ width: 4, height: 4 })).not.toBeNull();
    expect(getWorkspaceTabs()).toHaveLength(2);
  });

  it.each(['switch', 'close'])('rolls back a partially published tab %s', (action) => {
    const firstId = getActiveTabId()!;
    useStore.getState().setViewport({ zoom: 3, panX: -6, panY: 19, rotation: 0.5 });
    const secondId = openNewTab({ width: 5, height: 3, name: 'Workspace B' })!;
    setCurrentFile('/tmp/workspace-b.hitbook');
    paintPixel(0, 0, BLUE);
    useStore.getState().setViewport({ zoom: 2, panX: 10, panY: -8, rotation: -0.25 });
    const { project, doc, viewport } = useStore.getState();
    const attempt = () => action === 'switch' ? switchToTab(firstId) : closeTab(secondId);
    if (action === 'close') expect(attempt()).toBe(false);
    let publishedTarget = false;
    const unsubscribe = useStore.subscribe((state) => {
      if (state.project.name === 'Workspace A' && state.viewport.zoom === 3) {
        publishedTarget = true;
        throw new Error('Viewport publication failed');
      }
    });
    try {
      expect(attempt()).toBe(false);
      expect(publishedTarget).toBe(true);
    } finally {
      unsubscribe();
    }

    expect(useStore.getState()).toMatchObject({ project, doc, viewport, canUndo: true });
    expect(pixelAt(0, 0)).toEqual([0, 0, 255, 255]);
    expect(getActiveTabId()).toBe(secondId);
    expect(getWorkspaceTabs().map(({ id }) => id)).toEqual([firstId, secondId]);
    expect(getCurrentFilePath()).toBe('/tmp/workspace-b.hitbook');
    expect(isDocumentDirty()).toBe(true);
    if (action === 'close') expect(attempt()).toBe(false);
    expect(attempt()).toBe(true);
    expect(getActiveTabId()).toBe(firstId);
  });

  it('restores dirty and saved tabs independently, even when the restored revision is zero', () => {
    const firstId = getActiveTabId()!;
    paintPixel(0, 0, RED);
    expect(isDocumentDirty()).toBe(true);

    const secondId = openNewTab({ width: 4, height: 4, name: 'Workspace B' })!;
    expect(isDocumentDirty()).toBe(false);
    const unsubscribe = useStore.subscribe((state, previous) => {
      if (state.project.id !== previous.project.id) useStore.setState({ rev: 0 });
    });
    try {
      expect(switchToTab(firstId)).toBe(true);
      expect(useStore.getState().rev).toBe(0);
      expect(isDocumentDirty()).toBe(true);
      markDocumentSaved();
      expect(isDocumentDirty()).toBe(false);

      expect(switchToTab(secondId)).toBe(true);
      expect(isDocumentDirty()).toBe(false);
      paintPixel(0, 0, GREEN);
      expect(switchToTab(firstId)).toBe(true);
      expect(isDocumentDirty()).toBe(false);
      expect(switchToTab(secondId)).toBe(true);
      expect(isDocumentDirty()).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it('keeps exact pixels, pages and viewport independent across tabs', () => {
    const store = useStore.getState();
    const firstTabId = getActiveTabId()!;
    const firstPageId = store.doc.id;
    paintPixel(0, 0, RED);
    store.addPage({ width: 4, height: 4, name: 'Page 2' });
    paintPixel(1, 1, GREEN);
    const view1 = { zoom: 1.5, panX: 12, panY: -4, rotation: 0.25 };
    useStore.getState().setViewport(view1);

    setCurrentFile('/tmp/tab-a.hitpaint-book.json');
    const secondTabId = openNewTab({ width: 4, height: 4, name: 'Workspace B' })!;
    expect(secondTabId).toBeTruthy();
    expect(getWorkspaceTabs()).toHaveLength(2);
    expect(getActiveTabId()).toBe(secondTabId);
    expect(getCurrentFilePath()).toBeNull();

    const view2 = { zoom: 2, panX: -7, panY: 22, rotation: -0.5 };
    useStore.getState().setViewport(view2);
    paintPixel(0, 0, BLUE);

    const firstMeta = getWorkspaceTabs().find(({ id }) => id === firstTabId)!;
    expect(firstMeta.pageCount).toBe(2);
    expect(firstMeta.viewport).toEqual(view1);
    expect(firstMeta.name).toBe('Workspace A');

    setCurrentFile('/tmp/tab-b.hitpaint-book.json');
    expect(switchToTab(firstTabId)).toBe(true);
    expect(getCurrentFilePath()).toBeNull();
    expect(useStore.getState().viewport).toEqual(view1);
    expect(useStore.getState().project.pages).toHaveLength(2);
    expect(useStore.getState().doc.name).toBe('Page 2');
    expect(pixelAt(1, 1)).toEqual([0, 255, 0, 255]);
    expect(useStore.getState().selectPage(firstPageId)).toBe(true);
    expect(pixelAt(0, 0)).toEqual([255, 0, 0, 255]);

    expect(switchToTab(secondTabId)).toBe(true);
    expect(useStore.getState().viewport).toEqual(view2);
    expect(pixelAt(0, 0)).toEqual([0, 0, 255, 255]);

    setCurrentFile('/tmp/tab-b.hitpaint-book.json');
    expect(switchToTab(firstTabId)).toBe(true);
    expect(getCurrentFilePath()).toBeNull();
    expect(useStore.getState().viewport).toEqual(view1);
    expect(pixelAt(0, 0)).toEqual([255, 0, 0, 255]);
  });

  it('closes the active tab into an adjacent tab and refuses closing the last tab', () => {
    const firstTabId = getActiveTabId()!;
    const secondTabId = openNewTab({ width: 4, height: 4, name: 'Tab Two' })!;
    paintPixel(0, 0, GREEN);
    const thirdTabId = openNewTab({ width: 4, height: 4, name: 'Tab Three' })!;
    paintPixel(0, 0, BLUE);

    expect(closeTab(thirdTabId)).toBe(false);
    expect(closeTab(thirdTabId)).toBe(true);
    expect(getActiveTabId()).toBe(secondTabId);
    expect(pixelAt(0, 0)).toEqual([0, 255, 0, 255]);

    expect(closeTab(secondTabId)).toBe(false);
    expect(closeTab(secondTabId)).toBe(true);
    expect(getActiveTabId()).toBe(firstTabId);
    expect(getWorkspaceTabs()).toHaveLength(1);
    expect(closeTab(firstTabId)).toBe(false);
    expect(getWorkspaceTabs()).toHaveLength(1);
    expect(getActiveTabId()).toBe(firstTabId);
  });

  it('refuses switching, creating and closing while a stroke is active', () => {
    const firstTabId = getActiveTabId()!;
    const secondTabId = openNewTab({ width: 4, height: 4, name: 'Active Stroke' })!;
    useStore.setState({ isStroking: true });
    try {
      expect(openNewTab({ width: 4, height: 4, name: 'Blocked' })).toBeNull();
      expect(switchToTab(firstTabId)).toBe(false);
      expect(closeTab(secondTabId)).toBe(false);
      expect(getActiveTabId()).toBe(secondTabId);
      expect(getWorkspaceTabs()).toHaveLength(2);
    } finally {
      useStore.setState({ isStroking: false });
    }
  });

  it('caps the workspace at eight tabs and syncs active metadata', () => {
    for (let i = 0; i < 7; i += 1) {
      expect(openNewTab({ width: 2, height: 2, name: `Tab ${i + 2}` })).toBeTruthy();
    }
    expect(getWorkspaceTabs()).toHaveLength(8);
    const active = getActiveTabId();
    expect(openNewTab({ width: 2, height: 2, name: 'Overflow' })).toBeNull();
    expect(getWorkspaceTabs()).toHaveLength(8);
    expect(getActiveTabId()).toBe(active);

    useStore.getState().addPage({ width: 3, height: 5, name: 'Second Page' });
    expect(syncActiveTabMetadata()).not.toBeNull();
    const tab = getWorkspaceTabs().find(({ id }) => id === active)!;
    expect(tab.width).toBe(3);
    expect(tab.height).toBe(5);
    expect(tab.pageCount).toBe(2);
    expect(tab.updatedAt).toBeGreaterThan(0);
  });
});

describe('DocumentTabsPanel', () => {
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

  it('opens over a gradient-map layer and preserves its stops across tab switches', () => {
    const store = useStore.getState();
    store.addAdjustmentLayer('gradient-map');
    const { doc } = useStore.getState();
    const gradient = {
      type: 'gradient-map' as const,
      gradientStops: [{ pos: 0, r: 10, g: 20, b: 30 }, { pos: 1, r: 240, g: 180, b: 120 }],
    };
    useStore.setState({ doc: {
      ...doc,
      layers: doc.layers.map((layer) => layer.id === doc.activeLayerId ? { ...layer, adjustment: gradient } : layer),
    } });

    act(() => root.render(createElement(DocumentTabsPanel)));
    expect(host.querySelector('[aria-current]')?.textContent).toContain('Alpha');
    const firstId = getActiveTabId()!;
    act(() => {
      expect(openNewTab({ width: 4, height: 4, name: 'Beta' })).not.toBeNull();
    });
    act(() => { expect(switchToTab(firstId)).toBe(true); });
    const restored = useStore.getState().doc;
    expect(restored.layers.find(({ id }) => id === restored.activeLayerId)?.adjustment).toEqual(gradient);
  });

  it('updates active dimensions, page count and name without taking another snapshot', () => {
    act(() => root.render(createElement(DocumentTabsPanel)));
    const active = () => host.querySelector('button[aria-current="true"]');
    expect(active()?.textContent).toContain('4×4 / 1P');
    const clone = vi.spyOn(globalThis, 'structuredClone');

    act(() => { useStore.getState().addPage({ width: 3, height: 5, name: 'Second Page' }); });
    expect(active()?.textContent).toContain('3×5 / 2P');
    act(() => { useStore.setState(({ project }) => ({ project: { ...project, name: 'Renamed book' } })); });
    expect(active()?.getAttribute('title')).toBe('Renamed book');
    act(() => { useStore.setState(({ project }) => ({ project: { ...project, name: '' } })); });
    expect(active()?.getAttribute('title')).toBe('Second Page');
    act(() => { useStore.setState(({ doc }) => ({ doc: { ...doc, name: 'Renamed page' } })); });
    expect(active()?.getAttribute('title')).toBe('Renamed page');
    expect(clone).not.toHaveBeenCalled();
  });

  it('renders open tabs and supports switching, closing and creating tabs', async () => {
    const firstTabId = getActiveTabId()!;
    const secondTabId = openNewTab({ width: 6, height: 5, name: 'Beta' })!;

    act(() => root.render(createElement(DocumentTabsPanel)));
    await flush();

    const card = host.querySelector('.ex-card')!;
    expect(card.textContent).toContain('開いているキャンバス');
    expect(card.textContent).toContain('Alpha');
    expect(card.textContent).toContain('Beta');
    expect(card.textContent).toContain('4×4');
    expect(card.textContent).toContain('6×5');
    expect(card.textContent).toContain('1P');

    const activeButton = host.querySelector('button[aria-current="true"]')!;
    expect(activeButton.textContent).toContain('Beta');

    const alphaButton = Array.from(host.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Alpha'))!;
    act(() => { alphaButton.click(); });
    expect(getActiveTabId()).toBe(firstTabId);
    expect(host.querySelector('button[aria-current="true"]')?.textContent).toContain('Alpha');

    const betaButton = Array.from(host.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Beta'))!;
    const closeBeta = betaButton.parentElement!.querySelectorAll('button')[1]!;
    expect(closeBeta.textContent?.trim()).toBe('×');
    expect(closeBeta.disabled).toBe(false);
    act(() => { closeBeta.click(); });
    expect(getWorkspaceTabs()).toHaveLength(1);
    expect(getActiveTabId()).toBe(firstTabId);
    const closeButtons = Array.from(host.querySelectorAll('button'))
      .filter((button) => button.textContent?.trim() === '×');
    expect(closeButtons).toHaveLength(1);
    expect(closeButtons[0].disabled).toBe(true);

    const newButton = Array.from(host.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === '+ 新規タブ')!;
    act(() => { newButton.click(); });
    await flush();
    expect(getWorkspaceTabs()).toHaveLength(2);
    const created = getWorkspaceTabs().find(({ id }) => id === getActiveTabId())!;
    expect(created.id).not.toBe(firstTabId);
    expect(host.querySelectorAll('.ex-card .ex-row')).toHaveLength(2);
    expect(secondTabId).not.toBe(firstTabId);
  });
});

describe('desktop release metadata', () => {
  const workflow = readFileSync(resolve('.github/workflows/release-desktop.yml'), 'utf8');
  const publishStep = workflow.split('      - name: Publish GitHub Release\n')[1];

  it('keeps app version 0.2.0 consistent across package and Tauri manifests', () => {
    const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string };
    const tauri = JSON.parse(readFileSync(resolve('src-tauri/tauri.conf.json'), 'utf8')) as { version: string };
    const cargo = readFileSync(resolve('src-tauri/Cargo.toml'), 'utf8');
    const cargoVersion = /^version\s*=\s*"([^"]+)"/m.exec(cargo)?.[1];
    expect(pkg.version).toBe('0.2.0');
    expect(tauri.version).toBe('0.2.0');
    expect(cargoVersion).toBe('0.2.0');
  });

  it('bundles an existing .ico icon for Windows installers', () => {
    const tauri = JSON.parse(readFileSync(resolve('src-tauri/tauri.conf.json'), 'utf8')) as {
      bundle: { icon: string[] };
    };
    expect(tauri.bundle.icon.some((icon) => icon.endsWith('.ico'))).toBe(true);
    for (const icon of tauri.bundle.icon) {
      expect(existsSync(resolve('src-tauri', icon)), icon).toBe(true);
    }
  });

  it('defines a Windows Tauri release workflow for v* tags', () => {
    expect(workflow).toContain('workflow_dispatch');
    expect(workflow).toContain('"v*"');
    expect(workflow).toContain('\npermissions:\n  contents: read\n');
    expect(workflow.match(/contents: write/g)).toHaveLength(1);
    expect(workflow).toContain('  build-windows:\n    permissions:\n      contents: write');
    expect(workflow).toContain('ubuntu-latest');
    expect(workflow).toContain('windows-latest');
    expect(workflow).toContain('node-version: 20');
    expect(workflow).toContain('dtolnay/rust-toolchain@stable');
    expect(workflow).toContain('npm run check:initial-js');
    expect(workflow).toContain('SHA256SUMS.txt');
    expect(workflow).toContain('gh release create');
    expect(workflow).toContain('gh release upload');
    expect(workflow).toContain('--clobber');
  });

  it('passes release tag and repository as environment values to PowerShell', () => {
    const [configuration, script] = publishStep.split('        run: |\n');
    expect(configuration).toContain('          RELEASE_TAG: ${{ github.ref_name }}');
    expect(configuration).toContain('          RELEASE_REPO: ${{ github.repository }}');
    expect(script).not.toContain('${{');
    expect(script).toContain('$tag = $env:RELEASE_TAG');
    const guard = script.split('& gh release')[0];
    expect(guard).toContain('Get-Content -Raw package.json');
    expect(guard).toContain('Get-Content -Raw src-tauri/tauri.conf.json');
    expect(guard).toContain('$version -cne $tauriVersion -or $tag -cne "v$version"');
    expect(guard).toContain('throw ');
    expect(script).toContain('$repo = $env:RELEASE_REPO');
    expect(script).toContain('gh release upload --clobber $tag @files --repo $repo');
  });

  it('stages installers under their upload names and generates a verifiable checksum manifest', async () => {
    const stagingDir = /^      RELEASE_STAGING_DIR: (.+)$/m.exec(workflow)![1];
    const stagingStep = workflow.split('      - name: Stage Windows release assets and generate SHA256SUMS.txt\n')[1]
      .split('      - name: Upload Windows artifacts\n')[0];
    expect(stagingStep).toContain('run: npx --no-install vite-node --script scripts/stage-windows-release.ts');
    const cwd = mkdtempSync(join(tmpdir(), 'hit-paint-release-'));
    try {
      const bundle = join(cwd, 'src-tauri', 'target', 'release', 'bundle');
      mkdirSync(join(bundle, 'nsis'), { recursive: true });
      mkdirSync(join(bundle, 'msi'), { recursive: true });
      writeFileSync(join(bundle, 'nsis', 'HIT Paint EX_0.2.0_x64-setup.exe'), 'NSIS fixture');
      writeFileSync(join(bundle, 'msi', 'HIT Paint EX_0.2.0_x64_en-US.msi'), 'MSI fixture');
      writeFileSync(join(bundle, 'ignored.txt'), 'Other bundle output');

      const staged = join(cwd, stagingDir);
      await stageWindowsRelease(bundle, staged);
      const installers = [
        ['HIT.Paint.EX_0.2.0_x64-setup.exe', 'NSIS fixture'],
        ['HIT.Paint.EX_0.2.0_x64_en-US.msi', 'MSI fixture'],
      ];
      expect(readdirSync(staged).sort()).toEqual([...installers.map(([name]) => name), 'SHA256SUMS.txt'].sort());
      const lines = installers.map(([name, contents]) => {
        expect(readFileSync(join(staged, name), 'utf8')).toBe(contents);
        return `${createHash('sha256').update(contents).digest('hex')}  ${name}\n`;
      });
      expect(readFileSync(join(staged, 'SHA256SUMS.txt'), 'utf8')).toBe(lines.join(''));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }

    expect(workflow.split('      - name: Upload Windows artifacts\n')[1].split('      - name: Publish GitHub Release\n')[0])
      .toContain('path: ${{ env.RELEASE_STAGING_DIR }}/');
    expect(publishStep).toContain('Get-ChildItem -LiteralPath $env:RELEASE_STAGING_DIR -File');
  });

  it('mounts DocumentTabsPanel lazily inside the EX dock pages tab', () => {
    const source = readFileSync(resolve('src/ui/palettes/ExStudioDock.tsx'), 'utf8');
    expect(source).toContain("lazy(() => import('./DocumentTabsPanel'))");
    expect(source).toContain('<LazyPart fallback={null}><DocumentTabsPanel /></LazyPart>');
  });
});
