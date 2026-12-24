/**
 * Phase 6: Shortcut Service with 250 ms Temporary Tool Switch,
 * automatic IME composition disable, and JSON customization.
 */
import type { ToolId } from '../../types';
import { useStore } from '../../state/store';
import { isEscapeHandled, isModalOpen } from '../menu-popover';

export const TEMP_TOOL_HOLD_MS = 250;

export interface ShortcutMap {
  readonly [key: string]: ToolId;
}

export const DEFAULT_TOOL_SHORTCUTS: ShortcutMap = {
  b: 'brush',
  e: 'eraser',
  g: 'fill',
  'shift+g': 'gradient',
  p: 'pen',
  t: 'text',
  u: 'shape',
  i: 'eyedropper',
  l: 'select-lasso',
  'shift+l': 'select-polygon',
  'shift+w': 'quick-select',
  m: 'select-rect',
  'shift+m': 'select-ellipse',
  v: 'move',
  w: 'magic-wand',
  r: 'transform',
  h: 'pan',
};

/**
 * 小文字化したキーを返す。'İ'(U+0130) のように小文字化で 1 コードポイントにならない文字は、
 * 'i' + U+0307 のように壊れて再読込時に弾かれるため、元の文字をそのまま使う。
 */
function normalizeShortcutKey(key: string): string {
  const lower = key.toLowerCase();
  return [...lower].length === 1 ? lower : key;
}

export interface KeyEventLike {
  readonly key: string;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly repeat?: boolean;
}

export class ShortcutService {
  private map: ShortcutMap;
  private activeHold: { key: string; previousTool: ToolId; downAtMs: number } | null = null;

  constructor(
    private readonly getTool: () => ToolId,
    private readonly setTool: (tool: ToolId) => void,
    initialMap: ShortcutMap = DEFAULT_TOOL_SHORTCUTS,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.map = { ...initialMap };
  }

  get shortcuts(): ShortcutMap {
    return { ...this.map };
  }

  /** Ignore keyboard shortcuts while IME is composing or modifier keys are held. */
  isBlockedByIme(ev: KeyEventLike): boolean {
    return Boolean(ev.isComposing || ev.keyCode === 229 || ev.key === 'Process');
  }

  handleKeyDown(ev: KeyEventLike): boolean {
    if (this.isBlockedByIme(ev) || ev.ctrlKey || ev.metaKey || ev.altKey || ev.repeat) {
      return false;
    }
    const k = normalizeShortcutKey(ev.key);
    // Shift 専用の割り当てが無いキーは、素のキーの割り当てにフォールバックする。
    const targetTool = (ev.shiftKey ? this.map[`shift+${k}`] : undefined) ?? this.map[k];
    if (!targetTool) return false;

    const currentTool = this.getTool();
    if (!this.activeHold) {
      this.activeHold = { key: k, previousTool: currentTool, downAtMs: this.now() };
    }
    if (currentTool !== targetTool) {
      this.setTool(targetTool);
    }
    return true;
  }

  /** 押しっぱなしの一時切替を破棄する。後でキーを離しても元のツールへ戻さない。 */
  cancelHold(): void {
    this.activeHold = null;
  }

  handleKeyUp(ev: KeyEventLike): boolean {
    if (this.isBlockedByIme(ev) || !this.activeHold) return false;
    const k = normalizeShortcutKey(ev.key);
    if (k !== this.activeHold.key) return false;

    const elapsed = this.now() - this.activeHold.downAtMs;
    const prev = this.activeHold.previousTool;
    this.activeHold = null;

    // Held >= 250 ms -> temporary switch: restore previous tool on key release
    if (elapsed >= TEMP_TOOL_HOLD_MS) {
      this.setTool(prev);
      return true;
    }
    // Tapped < 250 ms -> permanent switch
    return true;
  }

  serializeShortcuts(): string {
    return JSON.stringify(this.map, null, 2);
  }

  deserializeShortcuts(json: string): void {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('SHORTCUT_JSON_INVALID');
    }
    const next: Record<string, ToolId> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const m = /^(shift\+)?(.)$/iu.exec(k);
      if (m && typeof v === 'string') {
        next[`${m[1] ? 'shift+' : ''}${normalizeShortcutKey(m[2])}`] = v as ToolId;
      }
    }
    this.map = next;
  }
}

export function bindToolShortcuts(getWorkspace: () => HTMLElement | null): () => void {
  const shortcuts = new ShortcutService(
    () => useStore.getState().tool,
    (tool) => useStore.getState().setTool(tool),
  );
  const isBlocked = () => getWorkspace()?.closest('[inert]') || isModalOpen();

  const onDown = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null;
    if (event.key === 'Escape' && (isEscapeHandled(event) || event.defaultPrevented)) return;
    if (isBlocked()) return;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
    shortcuts.handleKeyDown(event);
  };
  const onUp = (event: KeyboardEvent) => {
    // 背面の操作が無効な間は、押下中の一時切替も捨てて元へ戻さない。
    if (isBlocked()) shortcuts.cancelHold();
    else shortcuts.handleKeyUp(event);
  };

  window.addEventListener('keydown', onDown);
  window.addEventListener('keyup', onUp);
  return () => {
    window.removeEventListener('keydown', onDown);
    window.removeEventListener('keyup', onUp);
  };
}
