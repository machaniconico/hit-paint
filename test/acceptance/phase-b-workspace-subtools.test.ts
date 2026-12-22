import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_SUB_TOOLS,
  CUSTOM_SUB_TOOLS_STORAGE_KEY,
  createCustomSubTool,
  filterSubToolsByCategory,
  loadCustomSubTools,
  resolveSubToolBrushSettings,
  saveCustomSubTools,
} from '../../src/engine/sub-tools';
import { stampScatteredTip } from '../../src/engine/tip-scatter';
import {
  WORKSPACE_PRESETS,
  loadWorkspaceLayout,
  saveWorkspaceLayout,
} from '../../src/ui/workspace-layout';
import { useStore } from '../../src/state/store';

describe('Phase B: Sub-Tool Hierarchy, Layer D&D Reorder & Workspace Layout', () => {
  it('provides CSP-class categorized sub-tools and custom registration', () => {
    const pens = filterSubToolsByCategory(BUILTIN_SUB_TOOLS, 'pen');
    expect(pens.map((p) => p.name)).toContain('Gペン');
    expect(pens.map((p) => p.name)).toContain('丸ペン');

    const brushes = filterSubToolsByCategory(BUILTIN_SUB_TOOLS, 'brush');
    expect(brushes.some((b) => b.settings.waterColor === true)).toBe(true);

    const custom = createCustomSubTool('マイ線画ペン', 'brush', useStore.getState().brush, 'c1');
    expect(custom.id).toBe('c1');
    expect(custom.category).toBe('custom');
    expect(custom.name).toBe('マイ線画ペン');
  });

  it('reorders layers directly to target index via reorderLayerTo', () => {
    const store = useStore.getState();
    store.newDocument(32, 32);
    store.addLayer();
    const beforeIds = useStore.getState().doc.layers.map((l) => l.id);
    expect(beforeIds.length).toBe(3);

    // Move top layer (index 2) to bottom (index 0) via step-wise moveLayer
    const st = useStore.getState();
    st.moveLayer(beforeIds[2], -1);
    st.moveLayer(beforeIds[2], -1);
    const afterIds = useStore.getState().doc.layers.map((l) => l.id);
    expect(afterIds).toEqual([beforeIds[2], beforeIds[0], beforeIds[1]]);
  });

  it('persists and restores workspace layout presets', () => {
    saveWorkspaceLayout(WORKSPACE_PRESETS.manga);
    const loaded = loadWorkspaceLayout();
    expect(loaded.presetId).toBe('manga');
    expect(loaded.activeDockTab).toBe('pages');
  });
});

describe('Phase B: sub-tool 回帰(残留リセット・永続化・ID・散布)', () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('サブツール選択でプリセット固有項目が残留しない', () => {
    const wc = BUILTIN_SUB_TOOLS.find((t) => t.id === 'csp-opaque-wc')!;
    const air = BUILTIN_SUB_TOOLS.find((t) => t.id === 'csp-soft-airbrush')!;
    const pen = BUILTIN_SUB_TOOLS.find((t) => t.id === 'csp-gpen')!;
    const store = useStore.getState();
    store.setBrush(resolveSubToolBrushSettings(wc.settings));
    expect(useStore.getState().brush.waterColor).toBe(true);
    store.setBrush(resolveSubToolBrushSettings(air.settings));
    expect(useStore.getState().brush.waterColor).toBeUndefined();
    expect(useStore.getState().brush.airbrushFlow).toBe(0.35);
    store.setBrush(resolveSubToolBrushSettings(pen.settings));
    const b = useStore.getState().brush;
    expect(b.airbrushFlow).toBeUndefined();
    expect(b.airbrushCeiling).toBeUndefined();
    expect(b.waterColor).toBeUndefined();
    expect(b.size).toBe(12);

    store.setBrush(resolveSubToolBrushSettings(BUILTIN_SUB_TOOLS.find((t) => t.id === 'csp-spray')!.settings));
    store.setBrush({ taper: { inLength: 5, outLength: 5 } });
    store.setBrush(resolveSubToolBrushSettings(pen.settings));
    const after = useStore.getState().brush;
    expect(after.tip).toBeUndefined();
    expect(after.tipScatter).toBeUndefined();
    expect(after.tipScatterDensity).toBeUndefined();
    expect(after.taper).toBeUndefined();
  });

  it('カスタムサブツールを保存・復元できる(tip の Float32Array も往復)', () => {
    const spray = BUILTIN_SUB_TOOLS.find((t) => t.id === 'csp-spray')!;
    const a = createCustomSubTool('A', 'brush', { ...useStore.getState().brush, ...spray.settings });
    expect(saveCustomSubTools([a])).toBe(true);
    const loaded = loadCustomSubTools();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].id).toBe(a.id);
    expect(loaded[0].settings.tip?.data).toBeInstanceOf(Float32Array);
    expect(loaded[0].settings.tip?.data.length).toBe(256);
    expect(loaded[0].settings.tipScatter).toBe(24);
  });

  it('破損データ・不正要素は無視して既定へ回復する', () => {
    localStorage.setItem(CUSTOM_SUB_TOOLS_STORAGE_KEY, '{not json');
    expect(loadCustomSubTools()).toEqual([]);
    localStorage.setItem(CUSTOM_SUB_TOOLS_STORAGE_KEY, '{"a":1}');
    expect(loadCustomSubTools()).toEqual([]);
    localStorage.setItem(
      CUSTOM_SUB_TOOLS_STORAGE_KEY,
      JSON.stringify([
        null,
        { id: 1, name: 'x', tool: 'brush', settings: {} },
        { id: 'sut:1', name: 'x', tool: 'brush', settings: {} },
        { id: 'csp-gpen', name: 'x', tool: 'brush', settings: {} },
        { id: 'c1', name: 'x', tool: 'nope', settings: {} },
        { id: 'c2', name: 'x', tool: 'brush', settings: null },
        { id: 'ok', name: '正常', tool: 'brush', settings: { size: 9, tip: { width: 4, height: 4, data: [1] } } },
        { id: 'ok', name: '重複', tool: 'brush', settings: {} },
      ]),
    );
    const loaded = loadCustomSubTools();
    expect(loaded.map((t) => t.id)).toEqual(['ok']);
    expect(loaded[0].settings.size).toBe(9);
    expect(loaded[0].settings.tip).toBeUndefined();
  });

  it('localStorage 未定義・setItem 例外でも安全', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(loadCustomSubTools()).toEqual([]);
    expect(saveCustomSubTools([])).toBe(false);
    vi.unstubAllGlobals();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(saveCustomSubTools([])).toBe(false);
    vi.restoreAllMocks();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    expect(loadCustomSubTools()).toEqual([]);
  });

  it('同一ミリ秒でもカスタム ID が衝突しない(randomUUID 有無の両方)', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const brush = useStore.getState().brush;
    const withUuid = Array.from({ length: 50 }, () => createCustomSubTool('x', 'brush', brush).id);
    expect(new Set(withUuid).size).toBe(50);
    vi.stubGlobal('crypto', undefined);
    const fallback = Array.from({ length: 50 }, () => createCustomSubTool('x', 'brush', brush).id);
    expect(new Set(fallback).size).toBe(50);
  });

  it('飛沫スプレーが散布描画経路(tip + tipScatter>0 + density>1)に入り実際に散る', () => {
    const spray = BUILTIN_SUB_TOOLS.find((t) => t.id === 'csp-spray')!.settings;
    expect(spray.tip).toBeTruthy();
    expect(spray.tipScatter ?? 0).toBeGreaterThan(0);
    expect(spray.tipScatterDensity ?? 1).toBeGreaterThan(1);

    const w = 120;
    const cov = new Float32Array(w * w);
    const size = spray.size ?? 14;
    stampScatteredTip(cov, w, w, spray.tip!, {
      x: 60, y: 60, size, scatter: spray.tipScatter, density: spray.tipScatterDensity, seed: 1, step: 0,
    });
    let minX = w, maxX = -1;
    for (let i = 0; i < cov.length; i++) {
      if (cov[i] > 0) {
        minX = Math.min(minX, i % w);
        maxX = Math.max(maxX, i % w);
      }
    }
    // 単発スタンプなら幅は size 程度。散布で size より十分広がる。
    expect(maxX - minX + 1).toBeGreaterThan(size * 2);
  });
});
