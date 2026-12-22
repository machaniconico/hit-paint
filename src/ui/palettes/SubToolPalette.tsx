/**
 * Phase B: Lazy-loaded CSP-style Sub-Tool Hierarchy & Workspace Preset Palette.
 */
import { useState } from 'react';
import { useStore } from '../../state/store';
import {
  BUILTIN_SUB_TOOLS,
  SUB_TOOL_CATEGORIES,
  createCustomSubTool,
  filterSubToolsByCategory,
  loadCustomSubTools,
  resolveSubToolBrushSettings,
  saveCustomSubTools,
  type SubToolCategory,
  type SubToolPreset,
} from '../../engine/sub-tools';
import {
  WORKSPACE_PRESETS,
  type WorkspacePresetId,
} from '../workspace-layout';

export interface SubToolPaletteProps {
  readonly activeWorkspace?: WorkspacePresetId;
  readonly onSelectWorkspace?: (preset: WorkspacePresetId) => void;
  readonly onAnnounce?: (msg: string) => void;
}

export function SubToolPalette({
  activeWorkspace = 'illustration',
  onSelectWorkspace,
  onAnnounce,
}: SubToolPaletteProps) {
  const [category, setCategory] = useState<SubToolCategory>('pen');
  const [customTools, setCustomTools] = useState<SubToolPreset[]>(loadCustomSubTools);
  const [activeSubToolId, setActiveSubToolId] = useState<string>('csp-gpen');
  const [newPresetName, setNewPresetName] = useState('');

  const brush = useStore((s) => s.brush);
  const tool = useStore((s) => s.tool);
  const presets = useStore((s) => s.brushPresets);
  const setTool = useStore((s) => s.setTool);
  const setBrush = useStore((s) => s.setBrush);
  const applyBrushPreset = useStore((s) => s.applyBrushPreset);

  const importedSutSubTools: SubToolPreset[] = presets.presets.map((p) => ({
    id: `sut:${p.id}`,
    category: 'custom',
    name: p.name,
    tool: 'brush',
    settings: p.settings,
  }));

  const allTools = [...BUILTIN_SUB_TOOLS, ...customTools, ...importedSutSubTools];
  const visibleTools = filterSubToolsByCategory(allTools, category);

  const selectSubTool = (sub: SubToolPreset) => {
    setActiveSubToolId(sub.id);
    if (sub.id.startsWith('sut:')) {
      applyBrushPreset(sub.id.slice(4));
      setTool('brush');
    } else {
      setTool(sub.tool);
      setBrush(resolveSubToolBrushSettings(sub.settings));
    }
    onAnnounce?.(`サブツール「${sub.name}」を選択しました`);
  };

  const registerCurrentAsSubTool = () => {
    const created = createCustomSubTool(newPresetName || `カスタム ${customTools.length + 1}`, tool, brush);
    const next = [...customTools, created];
    setCustomTools(next);
    const saved = saveCustomSubTools(next);
    setCategory('custom');
    setActiveSubToolId(created.id);
    setNewPresetName('');
    onAnnounce?.(
      saved
        ? `サブツール「${created.name}」を登録しました`
        : `サブツール「${created.name}」を登録しました(この環境では保存できず、再起動で消えます)`,
    );
  };

  return (
    <div className="ex-section" style={{ display: 'grid', gap: 8 }}>
      <div className="ex-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <strong>ワークスペース</strong>
        <div className="ex-row" style={{ gap: 4 }}>
          {(['illustration', 'manga', 'animation'] as const).map((id) => (
            <button
              key={id}
              type="button"
              className={activeWorkspace === id ? 'ex-btn primary' : 'ex-btn'}
              onClick={() => {
                onSelectWorkspace?.(id);
                onAnnounce?.(`ワークスペース「${WORKSPACE_PRESETS[id].presetId}」へ切替`);
              }}
            >
              {id === 'illustration' ? 'イラスト' : id === 'manga' ? 'マンガ' : 'アニメ'}
            </button>
          ))}
        </div>
      </div>

      <div className="ex-row" style={{ flexWrap: 'wrap', gap: 4 }} role="tablist" aria-label="サブツールカテゴリ">
        {SUB_TOOL_CATEGORIES.map((cat) => (
          <button
            key={cat.id}
            type="button"
            role="tab"
            aria-selected={category === cat.id}
            className={category === cat.id ? 'ex-btn primary' : 'ex-btn'}
            onClick={() => setCategory(cat.id)}
          >
            {cat.label}
          </button>
        ))}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
        {visibleTools.map((sub) => (
          <button
            key={sub.id}
            type="button"
            aria-pressed={activeSubToolId === sub.id}
            className={activeSubToolId === sub.id ? 'ex-btn primary' : 'ex-btn'}
            onClick={() => selectSubTool(sub)}
            style={{ textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          >
            {sub.name}
          </button>
        ))}
        {visibleTools.length === 0 && (
          <span style={{ fontSize: 12, opacity: 0.7, gridColumn: '1 / -1' }}>
            登録済みカスタム/.sut サブツールはありません
          </span>
        )}
      </div>

      <div className="ex-row" style={{ gap: 4 }}>
        <input
          type="text"
          placeholder="現在のブラシを登録..."
          value={newPresetName}
          onChange={(e) => setNewPresetName(e.target.value)}
          style={{ flex: 1, minWidth: 0 }}
        />
        <button type="button" className="ex-btn" onClick={registerCurrentAsSubTool}>
          登録
        </button>
      </div>
    </div>
  );
}
