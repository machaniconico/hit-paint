// UI-07 ステータスバー(AC-13, AC-14)の受け入れテスト。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../src/App';
import { selectionCombineMode, useStore } from '../../src/state/store';
import { screenToDoc } from '../../src/ui/screen-to-doc';
import { StatusBar } from '../../src/ui/StatusBar';
import { TOOL_GROUPS } from '../../src/ui/Toolbar';
import type { ToolId } from '../../src/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SELECT_HINT = 'Shift: 追加 / Alt: 除外 / Shift+Alt: 交差';
const PAN_HINT = 'Shift+ドラッグ: 表示移動';
const SELECTION_TOOLS: ToolId[] = ['select-rect', 'select-ellipse', 'select-lasso', 'select-polygon', 'select-magnetic', 'quick-select', 'select-row', 'select-col', 'magic-wand'];
const TOOLS = TOOL_GROUPS.flat();

// ---- CSS カスケード ----
type CssRule = { selector: string; body: string; media: string; order: number };

const splitTop = (text: string, sep: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === sep && depth === 0) { parts.push(current.trim()); current = ''; } else current += ch;
  }
  parts.push(current.trim());
  return parts.filter(Boolean);
};

function parseCss(source: string): CssRule[] {
  const rules: CssRule[] = [];
  const walk = (text: string, media: string) => {
    let i = 0;
    for (let open = text.indexOf('{', i); open >= 0; open = text.indexOf('{', i)) {
      let depth = 1;
      let end = open + 1;
      for (; end < text.length && depth > 0; end += 1) {
        if (text[end] === '{') depth += 1;
        else if (text[end] === '}') depth -= 1;
      }
      const head = text.slice(i, open).trim();
      const body = text.slice(open + 1, end - 1);
      if (head.startsWith('@media')) walk(body, head.slice(6).trim());
      else if (!head.startsWith('@')) {
        for (const selector of splitTop(head, ',')) rules.push({ selector, body, media, order: rules.length });
      }
      i = end;
    }
  };
  walk(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@import[^;]*;/g, ''), '');
  return rules;
}

const cssFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  return entry.isDirectory() ? cssFiles(path) : path.endsWith('.css') ? [path] : [];
});
const rank = (path: string) => (path.endsWith('tokens.css') ? 0 : path.endsWith('app.css') ? 1 : 2);
const RULES = parseCss(cssFiles('src').sort((a, b) => rank(a) - rank(b)).map((p) => readFileSync(p, 'utf8')).join('\n'));

function mediaApplies(media: string, width: number): boolean {
  if (!media) return true;
  return media.split(',').some((query) => [...query.matchAll(/\(([^)]*)\)/g)].every(([, feature]) => {
    const range = /^width\s*(<=|>=|<|>)\s*([\d.]+)px$/.exec(feature.trim());
    if (range) {
      const limit = Number(range[2]);
      return { '<=': width <= limit, '>=': width >= limit, '<': width < limit, '>': width > limit }[range[1]]!;
    }
    const [name, value] = feature.split(':').map((s) => s.trim());
    if (name === 'max-width') return width <= parseFloat(value);
    if (name === 'min-width') return width >= parseFloat(value);
    return false;
  }));
}
const specificity = (selector: string): number => {
  const s = selector.replace(/:where\([^)]*\)/g, '').replace(/:(is|not|has)\(/g, ' (');
  const ids = s.match(/#[\w-]+/g)?.length ?? 0;
  const classes = s.match(/\.[\w-]+|\[[^\]]*\]|(?<!:):[\w-]+/g)?.length ?? 0;
  const types = s.replace(/\[[^\]]*\]|[#.:]+[\w-]+/g, '·').match(/(^|[\s>+~(])[a-z][\w-]*/gi)?.length ?? 0;
  return ids * 10000 + classes * 100 + types;
};
const safeMatches = (el: Element, selector: string) => {
  try { return el.matches(selector); } catch { return false; }
};
function computed(el: Element, width: number): Record<string, string> {
  const out: Record<string, string> = {};
  RULES.filter((r) => mediaApplies(r.media, width) && safeMatches(el, r.selector))
    .sort((a, b) => specificity(a.selector) - specificity(b.selector) || a.order - b.order)
    .forEach((rule) => splitTop(rule.body, ';').forEach((d) => {
      const at = d.indexOf(':');
      out[d.slice(0, at).trim()] = d.slice(at + 1).trim();
    }));
  return out;
}

// ---- フィクスチャ ----
let host: HTMLDivElement;
let root: Root;
let stage: HTMLDivElement | null;

const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const flush = (ms = 0) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const button = (label: string) => {
  const found = $<HTMLButtonElement>(`.statusbar [aria-label="${label}"]`);
  expect(found, label).not.toBeNull();
  return found!;
};
const view = () => useStore.getState().viewport;
const hint = () => $('.status-left .status-hint');
const hintText = () => hint()?.textContent?.trim() ?? '';
const setTool = (tool: ToolId) => act(() => useStore.getState().setTool(tool));

function makeStage(width = 200, height = 100) {
  stage = document.body.appendChild(document.createElement('div'));
  stage.className = 'stage';
  Object.defineProperties(stage, {
    clientWidth: { value: width, configurable: true },
    clientHeight: { value: height, configurable: true },
  });
}
const renderStatus = () => act(() => root.render(createElement(StatusBar)));

beforeEach(() => {
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) => (target[key] ??= vi.fn()),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  const store = useStore.getState();
  store.newDocument(400, 200, 'status');
  store.setTool('brush');
  store.resetViewport();
  stage = null;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  stage?.remove();
  vi.restoreAllMocks();
});

describe('AC-13 fit and 15 degree rotation', () => {
  const expectCentre = (x: number, y: number) => {
    const p = screenToDoc(100, 50, view());
    expect(p.x).toBeCloseTo(x);
    expect(p.y).toBeCloseTo(y);
  };

  it('AC-13: fit shows the whole document centred with a 16px margin', () => {
    makeStage();
    act(() => useStore.getState().setViewport({ panX: 77, panY: -40, zoom: 3 }));
    renderStatus();
    const names = Array.from(host.querySelectorAll('.status-right button')).map((b) => b.getAttribute('aria-label')!);
    expect(names).toHaveLength(7);
    expect(names[0]).toBe('縮小');
    expect(names[1]).toMatch(/^表示倍率 /);
    expect(names.slice(2, 5)).toEqual(['拡大', '全体表示', '左に15°回転']);
    expect(names[5]).toMatch(/^回転 /);
    expect(names[6]).toBe('右に15°回転');

    click(button('全体表示'));
    expect(view().zoom).toBeCloseTo(0.34, 6);
    expectCentre(200, 100);
  });

  it('AC-13: fit accounts for the current rotation and keeps it', () => {
    makeStage();
    act(() => useStore.getState().setViewport({ rotation: Math.PI / 2 }));
    renderStatus();
    click(button('全体表示'));
    expect(view().zoom).toBeCloseTo(0.17, 6);
    expect(view().rotation).toBe(Math.PI / 2);
    expectCentre(200, 100);
  });

  it.each([
    ['zoom 0', { zoom: 0 }, 'measured'],
    ['zoom NaN', { zoom: NaN }, 'measured'],
    ['zoom Infinity', { zoom: Infinity }, 'measured'],
    ['pan NaN', { panX: NaN, panY: -Infinity }, 'measured'],
    ['rotation NaN', { rotation: NaN }, 'measured'],
    ['rotation Infinity', { rotation: Infinity }, 'measured'],
    ['zero-sized stage', {}, 'empty'],
    ['missing stage', {}, 'missing'],
  ] as const)('AC-13: fit never writes NaN or Infinity from a broken viewport or an unmeasured stage', (_name, broken, mode) => {
    if (mode === 'measured') makeStage();
    if (mode === 'empty') makeStage(0, 0);
    act(() => useStore.getState().setViewport(broken));
    renderStatus();
    const fit = button('全体表示');
    const writes: ReturnType<typeof view>[] = [];
    const unsubscribe = useStore.subscribe((s, previous) => { if (s.viewport !== previous.viewport) writes.push(s.viewport); });
    click(fit);
    unsubscribe();
    for (const v of writes) {
      expect([v.zoom, v.rotation, v.panX, v.panY].every(Number.isFinite), JSON.stringify(v)).toBe(true);
      expect(v.zoom).toBeGreaterThanOrEqual(0.05);
      expect(v.zoom).toBeLessThanOrEqual(32);
    }
    if (mode === 'measured') {
      const { zoom, panX, panY, rotation } = view();
      expect([zoom, panX, panY, rotation].every(Number.isFinite)).toBe(true);
      expect(zoom).toBeGreaterThan(0);
    }
  });

  it('AC-13: rotates the view by 15 degrees around the stage centre in both directions', () => {
    makeStage();
    act(() => useStore.getState().setViewport({ panX: 7, panY: -3 }));
    renderStatus();
    const original = screenToDoc(100, 50, view());
    const turns = () => ((view().rotation % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
    const label = () => $('[aria-label^="回転 "]')!.textContent;

    click(button('左に15°回転'));
    expect(turns()).toBeCloseTo(Math.PI * 2 - Math.PI / 12);
    expect(label()).toBe('345°');
    expectCentre(original.x, original.y);

    click(button('右に15°回転'));
    click(button('右に15°回転'));
    expect(turns()).toBeCloseTo(Math.PI / 12);
    expect(label()).toBe('15°');
    expect(view().zoom).toBe(1);
    expectCentre(original.x, original.y);
  });

  it('AC-13: new controls keep the zoom and rotation label prefixes unique', () => {
    makeStage();
    renderStatus();
    for (const label of ['全体表示', '左に15°回転', '右に15°回転']) {
      expect(button(label).type).toBe('button');
      expect(label.startsWith('回転 ') || label.startsWith('表示倍率 ')).toBe(false);
    }
    expect(host.querySelectorAll('[aria-label^="回転 "]')).toHaveLength(1);
    expect(host.querySelectorAll('[aria-label^="表示倍率 "]')).toHaveLength(1);
  });
});

describe('AC-14 truthful modifier hints', () => {
  it('AC-14: shows the modifier hint of the current tool without changing the tool label', () => {
    renderStatus();
    expect(hint()).not.toBeNull();
    expect(hint()!.classList.contains('status-pill')).toBe(false);
    expect(hintText()).toBe(PAN_HINT);
    expect($('.status-tool')!.textContent).toBe('ブラシ');

    for (const id of SELECTION_TOOLS) {
      setTool(id);
      expect(hintText(), id).toBe(SELECT_HINT);
      expect($('.status-tool')!.textContent).toBe(TOOLS.find((t) => t.id === id)!.label);
      expect($('.status-tool')!.querySelector('.status-hint')).toBeNull();
    }
    setTool('eraser');
    expect(hintText()).toBe(PAN_HINT);
    expect($('.status-tool')!.textContent).toBe('消しゴム');
    expect(host.querySelector('.status-pill')).toBeNull();
  });

  it.each([
    { shiftKey: false, altKey: false, expected: 'replace', segment: null },
    { shiftKey: true, altKey: false, expected: 'add', segment: 'Shift: 追加' },
    { shiftKey: false, altKey: true, expected: 'subtract', segment: 'Alt: 除外' },
    { shiftKey: true, altKey: true, expected: 'intersect', segment: 'Shift+Alt: 交差' },
  ])('AC-14: selection tool hints match selectionCombineMode', ({ shiftKey, altKey, expected, segment }) => {
    setTool('select-rect');
    renderStatus();
    expect(selectionCombineMode({ shiftKey, altKey })).toBe(expected);
    const segments = hintText().split(' / ');
    expect(segments).toHaveLength(3);
    if (segment) expect(segments).toContain(segment);
  });

  it('AC-14: every hinted Shift-drag pan is honoured by the canvas', async () => {
    vi.spyOn(window, 'prompt').mockReturnValue(null);
    act(() => root.render(createElement(App)));
    await vi.waitFor(async () => {
      await flush();
      expect($('.status-tool')).not.toBeNull();
      expect($('.paint-canvas')).not.toBeNull();
    }, { timeout: 10_000 });
    expect(hint()).not.toBeNull();

    const hinted: ToolId[] = [];
    const broken: ToolId[] = [];
    for (const { id } of TOOLS) {
      setTool(id);
      await flush();
      if (!hintText().includes(PAN_HINT)) continue;
      hinted.push(id);
      act(() => useStore.getState().resetViewport());
      const canvas = $('.paint-canvas')!;
      const send = (type: string, x: number, y: number) => act(() => {
        canvas.dispatchEvent(new MouseEvent(type, {
          bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, shiftKey: true,
        }));
      });
      send('pointerdown', 10, 10);
      send('pointermove', 40, 30);
      send('pointerup', 40, 30);
      if (view().panX !== 30 || view().panY !== 20) broken.push(id);
    }
    expect(broken).toEqual([]);
    expect(hinted).toEqual(expect.arrayContaining(['brush', 'eraser', 'fill', 'eyedropper', 'move', 'shape', 'liquify']));
    for (const id of SELECTION_TOOLS) expect(hinted).not.toContain(id);
  });

  it('AC-14: advertises no eyedropper or bracket-size shortcut', () => {
    renderStatus();
    expect(hint()).not.toBeNull();
    for (const { id } of TOOLS) {
      setTool(id);
      const text = hintText();
      expect(['', PAN_HINT, SELECT_HINT], `${id}: ${text}`).toContain(text);
      expect(text).not.toMatch(/スポイト|サイズ|\[|\]/);
    }
  });

  it('AC-14: hides hints below 1024px', () => {
    renderStatus();
    expect(hint()).not.toBeNull();
    const el = hint()!;
    for (const width of [320, 768, 1023]) expect(computed(el, width).display, `${width}`).toBe('none');
    for (const width of [1024, 1440]) expect(computed(el, width).display, `${width}`).not.toBe('none');
    const style = computed(el, 1440);
    expect(style['font-size'] ?? computed($('.statusbar')!, 1440)['font-size']).toBe('11px');
    expect(style.color).toBe('var(--studio-muted)');
    expect(style['text-overflow']).toBe('ellipsis');
    expect(style.overflow).toBe('hidden');
  });
});
