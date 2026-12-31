import { normalizeWatercolor } from '../../engine/watercolor';
import { useMemo, useRef, useState } from 'react';
import {
  BUILTIN_ASSETS,
  mergeAssetLibraries,
  normalizePressureCurve,
  parseAssetLibrary,
  searchAssets,
  serializeAssetLibrary,
  type AssetCategory,
  type AssetItem,
} from '../../domain/workflow/asset-library';
import { downloadBlob, pickFile } from '../../io/files';
import { useStore } from '../../state/store';
import type { BrushSettings, BrushShape, RGBA } from '../../types';

export const ASSET_LIBRARY_STORAGE_KEY = 'hitpaint.assets.v1';

const CATEGORY_FILTERS: readonly { id: AssetCategory | 'all'; label: string }[] = [
  { id: 'all', label: 'すべて' },
  { id: 'brush', label: 'ブラシ' },
  { id: 'tone', label: 'トーン' },
  { id: 'gradient', label: 'グラデーション' },
  { id: 'pose', label: 'ポーズ' },
  { id: 'palette', label: 'カラー' },
];

function categoryLabel(category: AssetCategory): string {
  return CATEGORY_FILTERS.find((item) => item.id === category)?.label ?? '';
}

function loadInitialAssets(): AssetItem[] {
  try {
    if (typeof localStorage === 'undefined') return [...BUILTIN_ASSETS];
    const raw = localStorage.getItem(ASSET_LIBRARY_STORAGE_KEY);
    if (!raw) return [...BUILTIN_ASSETS];
    const stored = parseAssetLibrary(raw, { skipInvalidItems: true });
    return mergeAssetLibraries(BUILTIN_ASSETS, stored);
  } catch {
    return [...BUILTIN_ASSETS];
  }
}

function asRgba(value: unknown): RGBA | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { r, g, b, a } = record;
  if (typeof r !== 'number' || typeof g !== 'number' || typeof b !== 'number') return null;
  if (typeof a !== 'number') return null;
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return { r: clamp(r), g: clamp(g), b: clamp(b), a: clamp(a) };
}

function brushPatchFromPayload(payload: Record<string, unknown>): Partial<BrushSettings> {
  const patch: Partial<BrushSettings> = { waterColor: Boolean(payload.waterColor), ...normalizeWatercolor(payload) };
  for (const key of ['waterColorAmount', 'waterColorDensity', 'waterColorStretch'] as const) {
    const value = payload[key];
    patch[key] = typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }
  const shape = payload.shape;
  if (shape === 'round' || shape === 'soft' || shape === 'pixel') {
    patch.shape = shape as BrushShape;
  }
  for (const key of [
    'size', 'opacity', 'flow', 'hardness', 'spacing', 'stabilizer', 'postCorrection',
  ] as const) {
    const value = payload[key];
    if (typeof value === 'number' && Number.isFinite(value)) patch[key] = value;
  }
  for (const key of ['pressureSize', 'pressureOpacity'] as const) {
    const value = payload[key];
    if (typeof value === 'boolean') patch[key] = value;
  }
  patch.pressureCurve = normalizePressureCurve(payload.pressureCurve);
  return patch;
}

async function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  const buffer = await file.arrayBuffer();
  return new TextDecoder().decode(buffer);
}

export interface AssetLibraryPanelProps {
  readonly onApplyAsset?: (asset: AssetItem) => boolean;
}

export function AssetLibraryPanel({ onApplyAsset }: AssetLibraryPanelProps) {
  const [items, setItems] = useState<AssetItem[]>(loadInitialAssets);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<AssetCategory | 'all'>('all');
  const [status, setStatus] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const visible = useMemo(() => searchAssets(items, query, category), [items, query, category]);

  // Multiple files can finish importing before React renders the next list.
  const latestItems = useRef(items);
  const saveItems = (next: AssetItem[]) => {
    latestItems.current = next;
    setItems(next);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(ASSET_LIBRARY_STORAGE_KEY, serializeAssetLibrary(next));
      }
    } catch {
      // Ignore quota and private-mode storage errors.
    }
  };

  const applyAsset = (asset: AssetItem) => {
    let applied = true;
    if (asset.category === 'brush') {
      useStore.getState().setBrush(brushPatchFromPayload(asset.payload));
    } else if (asset.category === 'palette') {
      const rawColors = Array.isArray(asset.payload.colors) ? asset.payload.colors : [];
      const colors = rawColors.map(asRgba).filter((color): color is RGBA => color !== null);
      applied = colors.length > 0;
      if (colors.length > 0) {
        useStore.setState({
          primary: { ...colors[0] },
          ...(colors[1] && { secondary: { ...colors[1] } }),
          swatches: colors,
        });
      }
    } else {
      applied = onApplyAsset?.(asset) ?? false;
    }
    setStatus(`「${asset.name}」を適用${applied ? 'しました' : 'できませんでした'}`);
  };

  const importJson = (json: string) => {
    try {
      const incoming = parseAssetLibrary(json);
      const merged = mergeAssetLibraries(latestItems.current, incoming);
      if (merged.length > latestItems.current.length) saveItems(merged);
      setStatus(`${incoming.length}件の素材を読み込みました`);
    } catch {
      setStatus('素材JSONを読み込めませんでした');
    }
  };

  const importFiles = async (files: readonly File[]) => {
    try {
      const texts = await Promise.all(files.map((file) => readFileText(file)));
      for (const text of texts) importJson(text);
    } catch {
      setStatus('素材JSONを読み込めませんでした');
    }
  };

  const handleImport = async () => {
    const input = fileInputRef.current;
    if (input?.files && input.files.length > 0) {
      await importFiles(Array.from(input.files));
      input.value = '';
      return;
    }
    try {
      const picked = await pickFile('application/json,.json');
      if (!picked) return;
      const text = new TextDecoder().decode(picked.buffer);
      importJson(text);
    } catch {
      input?.click();
    }
  };

  const handleExport = () => {
    try {
      const json = serializeAssetLibrary(items);
      downloadBlob(new Blob([json], { type: 'application/json' }), 'hitpaint-assets.json');
      setStatus('素材ライブラリを書き出しました');
    } catch {
      setStatus('素材ライブラリを書き出せませんでした');
    }
  };

  return (
    <div className="ex-card">
      <h4>ローカル素材ライブラリ</h4>
      <input
        type="text"
        aria-label="素材を検索"
        placeholder="素材を検索"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="ex-row" style={{ flexWrap: 'wrap', gap: 4 }}>
        {CATEGORY_FILTERS.map((filter) => (
          <button
            key={filter.id}
            type="button"
            className={category === filter.id ? 'ex-btn primary' : 'ex-btn'}
            aria-pressed={category === filter.id}
            onClick={() => setCategory(filter.id)}
          >
            {filter.label}
          </button>
        ))}
      </div>
      <div className="ex-row">
        <button type="button" className="ex-btn" onClick={handleExport}>JSON書出</button>
        <button type="button" className="ex-btn" onClick={() => void handleImport()}>JSON読込</button>
      </div>
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        aria-label="素材JSON読込"
        style={{ display: 'none' }}
        onChange={(event) => {
          const files = event.target.files ? Array.from(event.target.files) : [];
          void importFiles(files);
          event.target.value = '';
        }}
      />
      <div className="ex-status">{visible.length}件</div>
      <div style={{ display: 'grid', gap: 4 }}>
        {visible.map((asset) => (
          <div
            key={asset.id}
            style={{
              display: 'grid',
              gap: 2,
              padding: 4,
              border: '1px solid var(--studio-border)',
              borderRadius: 4,
            }}
          >
            <span>{asset.name}</span>
            <span className="ex-status">{categoryLabel(asset.category)} / {asset.tags.join(', ')}</span>
            <button type="button" className="ex-btn" onClick={() => applyAsset(asset)}>適用</button>
          </div>
        ))}
        {visible.length === 0 && <div className="ex-status">該当する素材がありません</div>}
      </div>
      {status && <div className="ex-status" role="status">{status}</div>}
    </div>
  );
}

export default AssetLibraryPanel;
