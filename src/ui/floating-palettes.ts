/**
 * 独立ウィンドウ化したパレットの状態と永続化。initial chunk に入るので最小限にする。
 * ドラッグと枠の描画は DockablePalette.tsx(遅延読込)が持つ。
 */
import { createContext, createElement, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export const FLOATING_PALETTE_IDS = ['toolbar', 'brushes', 'color', 'swatches', 'brush-settings', 'layers'] as const;
export type FloatingPaletteId = (typeof FLOATING_PALETTE_IDS)[number];
export const FLOATING_STORAGE_KEY = 'hitpaint.floatingPalettes.v1';

export interface FloatingPaletteState {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly z: number;
  /** 省略時は中身に合わせた自動の高さ。 */
  readonly height?: number;
}
export type FloatingPalettes = Partial<Record<FloatingPaletteId, FloatingPaletteState>>;

/** 左右のドックに並ぶパレット(ツールレール以外)。 */
export const DOCK_PANEL_IDS = ['brushes', 'color', 'swatches', 'brush-settings', 'layers'] as const;
export type DockPanelId = (typeof DOCK_PANEL_IDS)[number];
export type DockSide = 'left' | 'right';
export type DockOrder = { readonly left: readonly DockPanelId[]; readonly right: readonly DockPanelId[] };
export const DOCK_ORDER_STORAGE_KEY = 'hitpaint.dockOrder.v1';
export const DEFAULT_DOCK_ORDER: DockOrder = { left: DOCK_PANEL_IDS.slice(0, 4), right: ['layers'] };

export const FLOATING_SIZE_LIMITS = { toolbarMinWidth: 64, minWidth: 160, maxWidth: 560, minHeight: 120, maxHeight: 900 } as const;
export const minPaletteWidth = (id: FloatingPaletteId) =>
  id === 'toolbar' ? FLOATING_SIZE_LIMITS.toolbarMinWidth : FLOATING_SIZE_LIMITS.minWidth;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const clampWidth = (id: FloatingPaletteId, width: number) => clamp(width, minPaletteWidth(id), FLOATING_SIZE_LIMITS.maxWidth);
/** 有限値でない高さは持たない(= 自動)。 */
const sized = (height: unknown) => Number.isFinite(height)
  ? { height: clamp(Math.round(height as number), FLOATING_SIZE_LIMITS.minHeight, FLOATING_SIZE_LIMITS.maxHeight) }
  : null;

/** タイトルバー全体(ドックに戻すボタンを含む)が画面内に残る位置へ寄せる。 */
export function clampPalettePosition(x: number, y: number, width: number): { x: number; y: number } {
  // 狭い画面では CSS の max-width: calc(100vw - 16px) で枠が縮む。
  const shown = Math.min(width, Math.max(64, window.innerWidth - 16));
  return {
    x: clamp(x, 0, Math.max(0, window.innerWidth - shown - 8)),
    y: clamp(y, 40, Math.max(40, window.innerHeight - 80)),
  };
}

export function sanitizeFloatingPalettes(raw: unknown): FloatingPalettes {
  const out: FloatingPalettes = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const id of FLOATING_PALETTE_IDS) {
    const entry = (raw as Record<string, unknown>)[id] as Record<string, unknown> | null | undefined;
    if (!entry || typeof entry !== 'object') continue;
    const { x, y, width, z, height } = entry;
    if (![x, y, width, z].every(Number.isFinite)) continue;
    // 画面サイズでは丸めない(狭い画面で開いても保存位置を失わない)。表示位置は描画時に丸める。
    out[id] = { x: Math.max(0, x as number), y: Math.max(40, y as number), width: clampWidth(id, width as number), z: clamp(Math.trunc(z as number), 0, 1e6), ...sized(height) };
  }
  return out;
}

/** 知らない ID と重複を捨て、足りない ID は既定の側へ足す(壊れた保存値でもパレットを失わない)。 */
export function sanitizeDockOrder(raw: unknown): DockOrder {
  const missing = new Set<DockPanelId>(DOCK_PANEL_IDS);
  const pick = (list: unknown) => (Array.isArray(list) ? list as DockPanelId[] : []).filter((id) => missing.delete(id));
  const saved = (raw ?? {}) as Partial<Record<DockSide, unknown>>;
  const left = pick(saved.left);
  const right = pick(saved.right);
  missing.forEach((id) => (id === 'layers' ? right : left).push(id));
  return { left, right };
}

/** localStorage と同期する state。読めない値は sanitize が既定値にする。 */
function usePersisted<T>(key: string, sanitize: (raw: unknown) => T) {
  const [value, setValue] = useState(() => {
    try { return sanitize(JSON.parse(localStorage.getItem(key)!)); }
    catch { return sanitize(null); }
  });
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(value)); }
    catch { /* 保存できなくても今のセッションには反映する。 */ }
  }, [key, value]);
  return [value, setValue] as const;
}

const topZ = (palettes: FloatingPalettes) => Math.max(0, ...Object.values(palettes).map((p) => p.z));

export interface FloatingPaletteApi {
  readonly palettes: FloatingPalettes;
  readonly floatingCount: number;
  /** 浮動パレットを描く先。マウント前は null。 */
  readonly layer: HTMLElement | null;
  /** 切り離し / 移動。最前面になる。width は切り離し時だけ使う。 */
  readonly place: (id: FloatingPaletteId, x: number, y: number, width?: number) => void;
  readonly bringToFront: (id: FloatingPaletteId) => void;
  /** 浮動中の大きさを変えて最前面にする。height の省略は自動の高さへ戻す。 */
  readonly resize: (id: FloatingPaletteId, width: number, height?: number) => void;
  readonly redock: (id: FloatingPaletteId) => void;
  readonly redockAll: () => void;
  readonly dockOrder: DockOrder;
  /** ドックの targetId の前後(null や不在なら末尾)へ入れる。浮動中ならドックに戻る。 */
  readonly dockAt: (id: FloatingPaletteId, dock: DockSide, targetId: DockPanelId | null, position: 'before' | 'after') => void;
}

const noop = () => {};
const Context = createContext<FloatingPaletteApi>({
  palettes: {}, floatingCount: 0, layer: null, place: noop, bringToFront: noop, resize: noop, redock: noop, redockAll: noop,
  dockOrder: DEFAULT_DOCK_ORDER, dockAt: noop,
});

export function useFloatingPalettes(): FloatingPaletteApi {
  return useContext(Context);
}

export function FloatingPaletteProvider({ children }: { children: ReactNode }) {
  const [palettes, setPalettes] = usePersisted(FLOATING_STORAGE_KEY, sanitizeFloatingPalettes);
  const [dockOrder, setDockOrder] = usePersisted(DOCK_ORDER_STORAGE_KEY, sanitizeDockOrder);
  const [layer, setLayer] = useState<HTMLElement | null>(null);
  const actions = useMemo(() => ({
    place: (id: FloatingPaletteId, x: number, y: number, width = 248) => setPalettes((all) => {
      const w = all[id]?.width ?? width;
      return { ...all, [id]: { ...all[id], width: w, z: topZ(all) + 1, ...clampPalettePosition(x, y, w) } };
    }),
    bringToFront: (id: FloatingPaletteId) => setPalettes((all) => {
      const entry = all[id];
      const top = topZ(all);
      return !entry || entry.z === top ? all : { ...all, [id]: { ...entry, z: top + 1 } };
    }),
    resize: (id: FloatingPaletteId, width: number, height?: number) => setPalettes((all) => {
      const entry = all[id];
      if (!entry) return all;
      const w = clampWidth(id, width);
      const { x, y } = clampPalettePosition(entry.x, entry.y, w);
      return { ...all, [id]: { x, y, width: w, z: topZ(all) + 1, ...sized(height) } };
    }),
    redock: (id: FloatingPaletteId) => setPalettes(({ [id]: _removed, ...rest }) => rest),
    redockAll: () => setPalettes({}),
    dockAt: (id: FloatingPaletteId, dock: DockSide, targetId: DockPanelId | null, position: 'before' | 'after') => {
      setPalettes(({ [id]: _removed, ...rest }) => rest);
      if (id === 'toolbar') return;
      setDockOrder((order) => {
        const next = { left: order.left.filter((x) => x !== id), right: order.right.filter((x) => x !== id) };
        const list = next[dock];
        const at = list.indexOf(targetId!);
        list.splice(at < 0 ? list.length : at + +(position === 'after'), 0, id);
        return next;
      });
    },
  }), [setPalettes, setDockOrder]);
  return createElement(
    Context.Provider,
    { value: { palettes, floatingCount: Object.keys(palettes).length, layer, dockOrder, ...actions } },
    children,
    createElement('div', { className: 'floating-palette-layer', ref: setLayer }),
  );
}
