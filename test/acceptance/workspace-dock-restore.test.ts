import { beforeEach, describe, expect, it } from 'vitest';
import {
  DOCK_TAB_IDS,
  WORKSPACE_PRESETS,
  loadWorkspaceLayout,
  saveWorkspaceLayout,
} from '../../src/ui/workspace-layout';
import { EX_PALETTES } from '../../src/ui/palettes/ExStudioDock';

const KEY = 'hitpaint.workspace.layout.v1';

describe('workspace activeDockTab: 実パレット ID との一致と復元', () => {
  beforeEach(() => localStorage.removeItem(KEY));

  it('DOCK_TAB_IDS は EX_PALETTES の実 ID と完全一致する', () => {
    expect([...DOCK_TAB_IDS]).toEqual(EX_PALETTES.map((p) => p.id));
  });

  it('全プリセットの既定タブは実在するパレット ID', () => {
    for (const preset of Object.values(WORKSPACE_PRESETS)) {
      expect(DOCK_TAB_IDS).toContain(preset.activeDockTab);
    }
    expect(WORKSPACE_PRESETS.illustration.activeDockTab).toBe('property');
    expect(WORKSPACE_PRESETS.manga.activeDockTab).toBe('pages');
    expect(WORKSPACE_PRESETS.animation.activeDockTab).toBe('timeline');
  });

  it('保存した任意の有効タブがそのまま復元される', () => {
    saveWorkspaceLayout({ ...WORKSPACE_PRESETS.manga, activeDockTab: 'color' });
    const loaded = loadWorkspaceLayout();
    expect(loaded.presetId).toBe('manga');
    expect(loaded.activeDockTab).toBe('color');
  });

  it('旧値・不正値・型違いはそのプリセットの既定タブへ回復する', () => {
    for (const bad of ['subtools', 'manga', 'anim', '', 'nope', 42, null, {}]) {
      localStorage.setItem(KEY, JSON.stringify({ presetId: 'animation', activeDockTab: bad }));
      expect(loadWorkspaceLayout().activeDockTab).toBe('timeline');
    }
    localStorage.setItem(KEY, JSON.stringify({ presetId: 'zzz', activeDockTab: 'old' }));
    const loaded = loadWorkspaceLayout();
    expect(loaded.presetId).toBe('illustration');
    expect(loaded.activeDockTab).toBe('property');
  });

  it('壊れた JSON や未保存でも既定レイアウトを返す', () => {
    expect(loadWorkspaceLayout().activeDockTab).toBe('property');
    localStorage.setItem(KEY, '{broken');
    expect(loadWorkspaceLayout().activeDockTab).toBe('property');
  });
});
