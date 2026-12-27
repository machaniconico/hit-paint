import { composite } from '../core/compositor';
import { isValidNewDocumentSize } from '../state/slices/document-slice';
import { useStore } from '../state/store';
import type { Viewport } from '../types';
import { clearCurrentFile, confirmDiscardDirty } from './desktop-session';
import { isDocumentDirty, restoreDocumentDirty, setExtraDirtyCheck } from './document-dirty';

export type SplitViewLayout = 'horizontal' | 'vertical';

export interface SplitViewState {
  readonly enabled: boolean;
  readonly secondaryTabId: string | null;
  readonly layout: SplitViewLayout;
  readonly syncViewport: boolean;
}

const DEFAULT_SPLIT_VIEW: SplitViewState = {
  enabled: false,
  secondaryTabId: null,
  layout: 'horizontal',
  syncViewport: false,
};

export interface TabCompositeFrame {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface WorkspaceTab {
  id: string;
  name: string;
  width: number;
  height: number;
  pageCount: number;
  viewport: Viewport;
  updatedAt: number;
}

interface TabSnapshot {
  metadata: WorkspaceTab;
  session: ReturnType<typeof useStore.captureWorkspaceSession>;
  dirty: boolean;
}

export const MAX_WORKSPACE_TABS = 8;

let tabs: TabSnapshot[] = [];
let activeTabId: string | null = null;
let tabSequence = 0;
let splitView: SplitViewState = { ...DEFAULT_SPLIT_VIEW };
const listeners = new Set<() => void>();

setExtraDirtyCheck(() => tabs.some(({ metadata, dirty }) => metadata.id !== activeTabId && dirty));

function notifyChange(): void {
  for (const listener of listeners) listener();
}

export function subscribeWorkspaceTabs(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function nextTabId(): string {
  tabSequence += 1;
  return `tab-${tabSequence}`;
}

function cloneMetadata(tab: WorkspaceTab): WorkspaceTab {
  return { ...tab, viewport: { ...tab.viewport } };
}

function captureTab(id: string): TabSnapshot {
  const { project, doc, viewport } = useStore.getState();
  return {
    metadata: {
      id,
      name: project.name || doc.name || '無題',
      width: doc.width,
      height: doc.height,
      pageCount: project.pages.length,
      viewport: { ...viewport },
      updatedAt: Date.now(),
    },
    session: useStore.captureWorkspaceSession(structuredClone),
    dirty: isDocumentDirty(),
  };
}

function ensureInitialized(): void {
  if (activeTabId !== null) return;
  const initial = captureTab(nextTabId());
  tabs = [initial];
  activeTabId = initial.metadata.id;
}

export function getWorkspaceTabs(): WorkspaceTab[] {
  ensureInitialized();
  return tabs.map(({ metadata }) => cloneMetadata(metadata));
}

export function getActiveTabId(): string | null {
  ensureInitialized();
  return activeTabId;
}

export function getSplitViewState(): SplitViewState {
  ensureInitialized();
  return { ...splitView };
}

export function setSplitView(secondaryTabId: string, layout?: SplitViewLayout): boolean {
  ensureInitialized();
  if (tabs.length < 2) return false;
  if (!secondaryTabId || secondaryTabId === activeTabId) return false;
  if (!tabs.some(({ metadata }) => metadata.id === secondaryTabId)) return false;
  splitView = {
    enabled: true,
    secondaryTabId,
    layout: layout ?? splitView.layout,
    syncViewport: splitView.syncViewport,
  };
  notifyChange();
  return true;
}

export function setSplitViewLayout(layout: SplitViewLayout): void {
  if (splitView.layout === layout) return;
  splitView = { ...splitView, layout };
  notifyChange();
}

export function toggleSplitViewportSync(): boolean {
  splitView = { ...splitView, syncViewport: !splitView.syncViewport };
  notifyChange();
  return splitView.syncViewport;
}

export function closeSplitView(): void {
  if (!splitView.enabled && splitView.secondaryTabId === null) return;
  splitView = { ...splitView, enabled: false, secondaryTabId: null };
  notifyChange();
}

function clearSplitViewState(): void {
  splitView = { ...splitView, enabled: false, secondaryTabId: null };
}

export function getTabCompositeFrame(tabId: string): TabCompositeFrame | null {
  ensureInitialized();
  const snapshot = tabs.find(({ metadata }) => metadata.id === tabId);
  if (!snapshot) return null;
  try {
    const page = tabId === activeTabId
      ? useStore.getState().doc
      : snapshot.session.project.pages.find(({ id }) => id === snapshot.session.project.activePageId)
        ?? snapshot.session.doc;
    if (!page) return null;
    const frame = composite(page);
    return { width: frame.width, height: frame.height, data: frame.data };
  } catch {
    return null;
  }
}

function captureActiveTab(): TabSnapshot | null {
  try {
    if (activeTabId === null) {
      ensureInitialized();
      return tabs[0];
    }
    const index = tabs.findIndex(({ metadata }) => metadata.id === activeTabId);
    const updated = captureTab(activeTabId);
    tabs[index] = updated;
    return updated;
  } catch {
    return null;
  }
}

export function syncActiveTabMetadata(): WorkspaceTab | null {
  const updated = captureActiveTab();
  if (!updated) return null;
  const { metadata } = updated;
  notifyChange();
  return cloneMetadata(metadata);
}

export function openNewTab(opts: { width?: number; height?: number; name?: string } = {}): string | null {
  if (useStore.getState().isStroking || !isValidNewDocumentSize(opts.width, opts.height)) return null;
  if (tabs.length >= MAX_WORKSPACE_TABS) return null;
  const previous = captureActiveTab();
  if (!previous) return null;
  let created: TabSnapshot;
  try {
    created = useStore.withRollback(() => {
      useStore.getState().newDocument(opts.width, opts.height, opts.name);
      useStore.getState().resetViewport();
      return captureTab(nextTabId());
    });
  } catch {
    restoreDocumentDirty(previous.dirty);
    return null;
  }
  created.dirty = false;
  tabs.push(created);
  activeTabId = created.metadata.id;
  clearCurrentFile();
  notifyChange();
  return activeTabId;
}

function restoreTab(target: TabSnapshot): boolean {
  const dirty = isDocumentDirty();
  try {
    useStore.withRollback(() => useStore.restoreWorkspaceSession(target.session, structuredClone));
  } catch {
    restoreDocumentDirty(dirty);
    return false;
  }
  activeTabId = target.metadata.id;
  clearCurrentFile(target.dirty);
  return true;
}

export function switchToTab(tabId: string): boolean {
  if (useStore.getState().isStroking) return false;
  if (tabId === activeTabId) return true;
  const target = tabs.find(({ metadata }) => metadata.id === tabId);
  if (!target) return false;
  const previousActiveId = activeTabId;
  if (!captureActiveTab() || !restoreTab(target)) return false;
  if (splitView.enabled && splitView.secondaryTabId === tabId && previousActiveId) {
    splitView = { ...splitView, secondaryTabId: previousActiveId };
  }
  notifyChange();
  return true;
}

export function closeTab(tabId: string): boolean {
  if (useStore.getState().isStroking) return false;
  if (tabs.length <= 1) return false;
  const index = tabs.findIndex(({ metadata }) => metadata.id === tabId);
  if (index < 0) return false;
  const dirty = tabId === activeTabId ? isDocumentDirty() : tabs[index].dirty;
  if (!confirmDiscardDirty('close:' + tabId, dirty)) return false;
  const remaining = tabs.filter(({ metadata }) => metadata.id !== tabId);
  if (tabId === activeTabId && !restoreTab(remaining[Math.min(index, remaining.length - 1)])) return false;
  tabs = remaining;
  if (splitView.enabled && (
    remaining.length < 2
    || tabId === splitView.secondaryTabId
    || !remaining.some(({ metadata }) => metadata.id === splitView.secondaryTabId)
    || splitView.secondaryTabId === activeTabId
  )) {
    clearSplitViewState();
  }
  notifyChange();
  return true;
}

export function resetWorkspaceTabsForTest(): void {
  tabs = [];
  activeTabId = null;
  tabSequence = 0;
  splitView = { ...DEFAULT_SPLIT_VIEW };
  notifyChange();
}
