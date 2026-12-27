import { useEffect, useState } from 'react';
import { useStore } from '../../state/store';
import {
  MAX_WORKSPACE_TABS,
  closeTab,
  getActiveTabId,
  getWorkspaceTabs,
  openNewTab,
  subscribeWorkspaceTabs,
  switchToTab,
} from '../workspace-tabs';

export function DocumentTabsPanel() {
  const [tabs, setTabs] = useState(getWorkspaceTabs);
  const [activeId, setActiveId] = useState(getActiveTabId);
  const width = useStore((state) => state.doc.width);
  const height = useStore((state) => state.doc.height);
  const pageCount = useStore((state) => state.project.pages.length);
  const name = useStore((state) => state.project.name || state.doc.name || '無題');

  useEffect(() => {
    const refresh = () => {
      setTabs(getWorkspaceTabs());
      setActiveId(getActiveTabId());
    };
    const unsubscribe = subscribeWorkspaceTabs(refresh);
    refresh();
    return unsubscribe;
  }, []);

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
          </div>
        );
      })}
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
