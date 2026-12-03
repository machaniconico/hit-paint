/**
 * Phase 6: Shortcut Service with 250 ms Temporary Tool Switch,
 * automatic IME composition disable, and JSON customization.
 */
import type { ToolId } from '../../types';

export const TEMP_TOOL_HOLD_MS = 250;

export interface ShortcutMap {
  readonly [key: string]: ToolId;
}

export const DEFAULT_TOOL_SHORTCUTS: ShortcutMap = {
  b: 'brush',
  e: 'eraser',
  g: 'fill',
  p: 'pen',
  t: 'text',
  u: 'shape',
  i: 'eyedropper',
  l: 'liquify',
  m: 'select-rect',
  v: 'move',
  w: 'magic-wand',
  r: 'transform',
  h: 'pan',
};

export interface KeyEventLike {
  readonly key: string;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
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
    const k = ev.key.toLowerCase();
    const targetTool = this.map[k];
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

  handleKeyUp(ev: KeyEventLike): boolean {
    if (this.isBlockedByIme(ev) || !this.activeHold) return false;
    const k = ev.key.toLowerCase();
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
      if (typeof k === 'string' && k.length === 1 && typeof v === 'string') {
        next[k.toLowerCase()] = v as ToolId;
      }
    }
    this.map = next;
  }
}
