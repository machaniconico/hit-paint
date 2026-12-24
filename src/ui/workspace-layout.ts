/**
 * Phase B: Workspace Layout Persistence & CSP-style Workspace Presets.
 */
export type WorkspacePresetId = 'illustration' | 'manga' | 'animation';

/** ExStudioDock の実タブ ID(単一の正本。ExPaletteId はこれを参照する)。 */
export const DOCK_TAB_IDS = [
  'tool',
  'subtool',
  'property',
  'layers',
  'layer-prop',
  'color',
  'subview',
  'navigator',
  'timeline',
  'pages',
  'quick',
  'command',
] as const;
export type DockTabId = (typeof DOCK_TAB_IDS)[number];

export interface WorkspaceLayoutState {
  readonly presetId: WorkspacePresetId;
  readonly exDockOpen: boolean;
  readonly activeDockTab: DockTabId;
  readonly dockWidthPx: number;
  readonly compactToolbar: boolean;
}

export const WORKSPACE_PRESETS: Readonly<Record<WorkspacePresetId, WorkspaceLayoutState>> = {
  illustration: {
    presetId: 'illustration',
    exDockOpen: true,
    activeDockTab: 'property',
    dockWidthPx: 320,
    compactToolbar: false,
  },
  manga: {
    presetId: 'manga',
    exDockOpen: true,
    activeDockTab: 'pages',
    dockWidthPx: 340,
    compactToolbar: false,
  },
  animation: {
    presetId: 'animation',
    exDockOpen: true,
    activeDockTab: 'timeline',
    dockWidthPx: 340,
    compactToolbar: true,
  },
};

const STORAGE_KEY = 'hitpaint.workspace.layout.v1';

export function loadWorkspaceLayout(): WorkspaceLayoutState {
  try {
    if (typeof localStorage === 'undefined') return WORKSPACE_PRESETS.illustration;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return WORKSPACE_PRESETS.illustration;
    const parsed = JSON.parse(raw) as Partial<WorkspaceLayoutState>;
    const presetId: WorkspacePresetId =
      parsed.presetId === 'manga' || parsed.presetId === 'animation' ? parsed.presetId : 'illustration';
    const base = WORKSPACE_PRESETS[presetId];
    return {
      presetId,
      exDockOpen: typeof parsed.exDockOpen === 'boolean' ? parsed.exDockOpen : base.exDockOpen,
      // 旧値('subtools' 等)・不正値は、そのプリセットの既定タブへ回復する
      activeDockTab: (DOCK_TAB_IDS as readonly unknown[]).includes(parsed.activeDockTab)
        ? (parsed.activeDockTab as DockTabId)
        : base.activeDockTab,
      dockWidthPx:
        typeof parsed.dockWidthPx === 'number' && parsed.dockWidthPx >= 240 && parsed.dockWidthPx <= 560
          ? Math.round(parsed.dockWidthPx)
          : base.dockWidthPx,
      compactToolbar: typeof parsed.compactToolbar === 'boolean' ? parsed.compactToolbar : base.compactToolbar,
    };
  } catch {
    return WORKSPACE_PRESETS.illustration;
  }
}

export function saveWorkspaceLayout(state: WorkspaceLayoutState): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore quota/private-mode errors
  }
}
