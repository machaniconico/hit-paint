import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useStore } from '../../state/store';
import {
  MAX_WORKSPACE_TABS,
  closeSplitView,
  closeTab,
  getActiveTabId,
  getSplitViewState,
  getTabCompositeFrame,
  getWorkspaceTabs,
  openNewTab,
  setSplitView,
  setSplitViewLayout,
  subscribeWorkspaceTabs,
  switchToTab,
  toggleSplitViewportSync,
} from '../workspace-tabs';

const paneStyle: CSSProperties = { flex: '1 1 0', minWidth: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4 };
const previewStyle: CSSProperties = {
  overflow: 'hidden',
  display: 'flex',
  justifyContent: 'center',
  alignItems: 'center',
  height: 160,
};
const canvasStyle: CSSProperties = {
  transformOrigin: 'center',
  maxWidth: '100%',
  maxHeight: 160,
  background: 'var(--studio-bg)',
  border: '1px solid var(--studio-border)',
};

function previewPan(pan: number, extent: number, zoom: number): number {
  if (!Number.isFinite(pan)) return 0;
  // Allow up to half a fitted canvas of pan at 1x, with more room at higher zoom.
  const limit = Math.max(50, Math.abs(zoom - 1) * 50);
  return extent > 0 ? Math.max(-limit, Math.min(limit, 100 * pan / extent)) : 0;
}

function clearCanvas(canvas: HTMLCanvasElement): void {
  try {
    const ctx = canvas.getContext('2d');
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
  } catch {
    // A canvas context may be unavailable.
  }
}

function drawTabPreview(canvas: HTMLCanvasElement | null, tabId: string) {
  if (!canvas) return;
  try {
    const frame = getTabCompositeFrame(tabId);
    if (!frame || frame.width <= 0 || frame.height <= 0) {
      clearCanvas(canvas);
      return;
    }
    canvas.width = frame.width;
    canvas.height = frame.height;
    const ctx = canvas.getContext('2d');
    if (!ctx || typeof ctx.createImageData !== 'function' || typeof ctx.putImageData !== 'function') return;
    const image = ctx.createImageData(frame.width, frame.height);
    image.data.set(frame.data);
    ctx.putImageData(image, 0, 0);
  } catch {
    clearCanvas(canvas);
  }
}

export function DocumentTabsPanel() {
  const [tabs, setTabs] = useState(getWorkspaceTabs);
  const [activeId, setActiveId] = useState(getActiveTabId);
  const [split, setSplit] = useState(getSplitViewState);
  const activePreviewRef = useRef<HTMLCanvasElement | null>(null);
  const secondaryPreviewRef = useRef<HTMLCanvasElement | null>(null);
  const width = useStore((state) => state.doc.width);
  const height = useStore((state) => state.doc.height);
  const pageCount = useStore((state) => state.project.pages.length);
  const name = useStore((state) => state.project.name || state.doc.name || '無題');
  const rev = useStore((state) => state.rev);
  const viewport = useStore((state) => split.enabled && split.syncViewport ? state.viewport : null);

  useEffect(() => {
    const refresh = () => {
      setTabs(getWorkspaceTabs());
      setActiveId(getActiveTabId());
      setSplit(getSplitViewState());
    };
    const unsubscribe = subscribeWorkspaceTabs(refresh);
    refresh();
    return unsubscribe;
  }, []);

  const secondaryId = split.enabled ? split.secondaryTabId : null;
  const secondary = secondaryId ? tabs.find((tab) => tab.id === secondaryId) ?? null : null;
  const hasSecondary = secondary !== null;
  const previewProps = {
    'data-viewport-synced': viewport ? 'true' : undefined,
    style: canvasStyle,
  };
  if (viewport) {
    const { panX, panY } = viewport;
    const zoom = Number.isFinite(viewport.zoom) && viewport.zoom > 0 ? viewport.zoom : 1;
    const x = previewPan(panX, width, zoom);
    const y = previewPan(panY, height, zoom);
    previewProps.style = { ...canvasStyle, transform: `translate(${x}%, ${y}%) scale(${zoom})` };
  }

  useEffect(() => {
    if (hasSecondary && activeId) drawTabPreview(activePreviewRef.current, activeId);
  }, [hasSecondary, activeId, rev]);

  useEffect(() => {
    if (secondary) drawTabPreview(secondaryPreviewRef.current, secondary.id);
  }, [secondary]);

  return (
    <div className="ex-card">
      <h4>開いているキャンバス</h4>
      {tabs.map((snapshot) => {
        const active = snapshot.id === activeId;
        const tab = active ? { ...snapshot, width, height, pageCount, name } : snapshot;
        return (
          <div className="ex-row" key={tab.id}>
            <button
              type="button"
              className={active ? 'ex-btn primary' : 'ex-btn'}
              aria-current={active ? 'true' : undefined}
              title={tab.name}
              style={{
                minWidth: 0,
                flex: 1,
                display: 'grid',
                gap: 2,
                textAlign: 'left',
                whiteSpace: 'normal',
              }}
              onClick={() => switchToTab(tab.id)}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {tab.name}
              </span>
              <span className="ex-status tabular-nums">{tab.width}×{tab.height} / {tab.pageCount}P</span>
            </button>
            <button
              type="button"
              className="ex-btn"
              aria-label={`${tab.name} を閉じる`}
              disabled={tabs.length <= 1}
              onClick={() => closeTab(tab.id)}
            >
              ×
            </button>
            {!active && (
              <button
                type="button"
                className="ex-btn"
                aria-label={`${tab.name} を分割表示`}
                title="分割表示"
                onClick={() => setSplitView(tab.id)}
              >
                分割
              </button>
            )}
          </div>
        );
      })}
      {tabs.length >= 2 && (
        <div className="ex-split-controls" style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={split.layout === 'horizontal' ? 'ex-btn primary' : 'ex-btn'}
            aria-label="左右分割"
            aria-pressed={split.layout === 'horizontal'}
            onClick={() => setSplitViewLayout('horizontal')}
          >
            左右
          </button>
          <button
            type="button"
            className={split.layout === 'vertical' ? 'ex-btn primary' : 'ex-btn'}
            aria-label="上下分割"
            aria-pressed={split.layout === 'vertical'}
            onClick={() => setSplitViewLayout('vertical')}
          >
            上下
          </button>
          <button
            type="button"
            className={split.syncViewport ? 'ex-btn primary' : 'ex-btn'}
            aria-label="ズーム/パン同期"
            aria-pressed={split.syncViewport}
            onClick={() => toggleSplitViewportSync()}
          >
            同期 {split.syncViewport ? 'ON' : 'OFF'}
          </button>
          <button
            type="button"
            className="ex-btn"
            aria-label="分割表示を閉じる"
            disabled={!split.enabled}
            onClick={() => closeSplitView()}
          >
            分割終了
          </button>
        </div>
      )}
      {secondary && (
        <div
          data-split-layout={split.layout}
          style={{ display: 'flex', flexDirection: split.layout === 'horizontal' ? 'row' : 'column', gap: 4 }}
        >
          <div data-split-pane="active" style={paneStyle}>
            <div className="ex-status">{name} {width}×{height} / {pageCount}P</div>
            <div style={previewStyle}>
              <canvas ref={activePreviewRef} aria-label={`${name} のプレビュー`} {...previewProps} />
            </div>
          </div>
          <div className="ex-split-preview" data-split-pane="secondary" data-split-preview data-layout={split.layout} style={paneStyle}>
            <div className="ex-status">
              分割プレビュー: {secondary.name} {secondary.width}×{secondary.height} / {secondary.pageCount}P
            </div>
            <div style={previewStyle}>
              <canvas
                ref={secondaryPreviewRef}
                aria-label={`${secondary.name} の分割プレビュー`}
                {...previewProps}
              />
            </div>
          </div>
        </div>
      )}
      <button
        type="button"
        className="ex-btn primary"
        disabled={tabs.length >= MAX_WORKSPACE_TABS}
        onClick={() => openNewTab()}
      >
        + 新規タブ
      </button>
    </div>
  );
}

export default DocumentTabsPanel;
