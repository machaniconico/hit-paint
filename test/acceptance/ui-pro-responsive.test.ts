// UI-06 レスポンシブ(AC-11, AC-12)の受け入れテスト。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../src/App';
import { useStore } from '../../src/state/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

/** 表示中でフロー内にある要素の宣言幅。非表示と重ね表示は 0。 */
function flowWidth(el: Element | null, viewport: number): number {
  if (!el) return 0;
  const style = computed(el, viewport);
  if (style.display === 'none' || /^(fixed|absolute)$/.test(style.position ?? '')) return 0;
  const min = /^min\((\d+)px,\s*(\d+)vw\)$/.exec(style.width);
  if (min) return Math.min(Number(min[1]), (viewport * Number(min[2])) / 100);
  const fixed = /^(\d+(\.\d+)?)px$/.exec(style.width);
  if (!fixed) throw new Error(`unresolvable width ${style.width} on ${el.className}`);
  return Math.max(Number(fixed[1]), parseFloat(style['min-width'] ?? '0') || 0);
}

// ---- matchMedia / ビューポート ----
let viewportWidth = 1440;
const mediaListeners = new Set<{ query: string; fn: (e: unknown) => void }>();

function installMatchMedia(width: number) {
  viewportWidth = width;
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
  window.matchMedia = ((query: string) => {
    const add = (fn: (e: unknown) => void) => { mediaListeners.add({ query, fn }); };
    const remove = (fn: (e: unknown) => void) => {
      mediaListeners.forEach((l) => { if (l.fn === fn) mediaListeners.delete(l); });
    };
    return {
      media: query,
      get matches() { return mediaApplies(query, viewportWidth); },
      onchange: null,
      addEventListener: (_: string, fn: (e: unknown) => void) => add(fn),
      removeEventListener: (_: string, fn: (e: unknown) => void) => remove(fn),
      addListener: add,
      removeListener: remove,
      dispatchEvent: () => true,
    };
  }) as unknown as typeof window.matchMedia;
}
function resizeTo(width: number) {
  viewportWidth = width;
  act(() => {
    window.innerWidth = width;
    mediaListeners.forEach(({ query, fn }) => fn({ media: query, matches: mediaApplies(query, width) }));
    window.dispatchEvent(new Event('resize'));
  });
}

// ---- フィクスチャ ----
let host: HTMLDivElement;
let root: Root;

const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const flush = (ms = 0) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const until = (check: () => void, timeout = 2000) => vi.waitFor(async () => { await flush(); check(); }, { timeout });

const exToggle = () => $<HTMLButtonElement>('[aria-label="EX Studio パレット切替"]')!;
const closeButton = () => $<HTMLButtonElement>('[aria-label="EX Studio を閉じる"]')!;
const inspectorToggle = () => $<HTMLButtonElement>('.menubar button[aria-label="インスペクタ切替"]');
const panel = () => $('aside.rightpanel')!;
const dock = () => $('.ex-dock');
const backdrop = () => $('div.ex-dock-backdrop');
const mainColumn = () => $('.studio-shell')!.firstElementChild!;

const pressEscape = () => act(() => {
  (document.activeElement ?? document.body)
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
});
const pressBackdrop = () => {
  act(() => { backdrop()!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true })); });
  const still = backdrop();
  if (still) click(still);
};

async function mountApp() {
  act(() => root.render(createElement(App)));
  await until(() => {
    for (const selector of ['.menu-popover', '.layer-props', '.anim-panel', '.status-tool', 'button[data-tool]']) {
      expect($(selector)).not.toBeNull();
    }
  }, 10_000);
}
async function openDock() {
  act(() => { exToggle().focus(); });
  click(exToggle());
  await until(() => expect(closeButton()).not.toBeNull(), 10_000);
  await flush(20);
}

beforeEach(() => {
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) => (target[key] ??= vi.fn()),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  useStore.getState().newDocument(400, 200, 'responsive');
  useStore.getState().setTool('brush');
  mediaListeners.clear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete (window as { matchMedia?: unknown }).matchMedia;
  vi.restoreAllMocks();
});

describe('AC-11 EX dock by width', () => {
  it('AC-11: between 761px and 1100px an open EX dock replaces the inspector column', async () => {
    installMatchMedia(1024);
    await mountApp();
    expect(computed(panel(), 1024).display).not.toBe('none');
    await openDock();
    expect(inspectorToggle()).not.toBeNull();
    for (const width of [761, 1024, 1100]) {
      expect(computed(panel(), width).display, `panel at ${width}`).toBe('none');
      expect(computed(inspectorToggle()!, width).display, `toggle at ${width}`).toBe('none');
      expect(computed(dock()!, width).display, `dock at ${width}`).not.toBe('none');
    }
    for (const width of [760, 1101, 1440]) {
      expect(computed(panel(), width).display, `panel at ${width}`).not.toBe('none');
    }
    for (const width of [1101, 1440]) expect(computed(inspectorToggle()!, width).display).not.toBe('none');
  });

  it.each([[1101, 500], [1440, 500], [761, 440], [1024, 440], [1100, 440]])(
    'AC-11: leaves 500px of stage beside both panels from 1101px and 440px beside the dock from 761px',
    async (width, minimum) => {
      installMatchMedia(width);
      await mountApp();
      await openDock();
      const used = [$('.toolbar'), panel(), dock()].reduce((sum, el) => sum + flowWidth(el, width), 0);
      expect(width - used).toBeGreaterThanOrEqual(minimum);
      // 1101px 以上は 3 列並び、1100px 以下はドックがインスペクタを置き換える。
      expect(flowWidth(dock(), width)).toBe(268);
      expect(flowWidth(panel(), width)).toBe(width >= 1101 ? 276 : 0);
    },
  );

  it('AC-11: renders a backdrop while the dock is open and closes the dock when it is pressed', async () => {
    installMatchMedia(600);
    await mountApp();
    expect(backdrop()).toBeNull();
    await openDock();
    expect(backdrop()).not.toBeNull();
    expect(computed(backdrop()!, 761).display).toBe('none');
    expect(computed(backdrop()!, 1440).display).toBe('none');
    const overlay = computed(backdrop()!, 760);
    expect(overlay.display).not.toBe('none');
    expect(overlay.position).toBe('fixed');
    pressBackdrop();
    expect(dock()).toBeNull();
    expect(backdrop()).toBeNull();
  });

  it.each(['match', 'no match', 'absent'] as const)('AC-11: Escape closes the dock only in overlay mode', async (mode) => {
    if (mode !== 'absent') installMatchMedia(mode === 'match' ? 600 : 1440);
    await mountApp();
    await openDock();
    pressEscape();
    await flush(20);
    if (mode === 'match') expect(dock()).toBeNull();
    else expect(dock()).not.toBeNull();
  });

  it('AC-11: one Escape closes only the topmost layer when a file menu is open', async () => {
    installMatchMedia(600);
    await mountApp();
    await openDock();
    const menu = $<HTMLDetailsElement>('.menu-popover')!;
    await act(async () => {
      menu.open = true;
      await new Promise((done) => setTimeout(done, 0));
    });
    pressEscape();
    await flush(20);
    expect(menu.open).toBe(false);
    expect(dock()).not.toBeNull();
    pressEscape();
    await flush(20);
    expect(dock()).toBeNull();
  });

  it.each(['close button', 'Escape', 'backdrop'] as const)(
    'AC-11: focuses the close button on overlay open and returns focus to the toggle on close',
    async (how) => {
      installMatchMedia(600);
      await mountApp();
      await openDock();
      expect(document.activeElement).toBe(closeButton());
      if (how === 'close button') click(closeButton());
      else if (how === 'Escape') pressEscape();
      else pressBackdrop();
      await flush(20);
      expect(dock()).toBeNull();
      expect(document.activeElement).toBe(exToggle());
    },
  );

  it('AC-11: makes the main column inert only while the overlay is open', async () => {
    installMatchMedia(600);
    await mountApp();
    const inert = () => mainColumn().hasAttribute('inert');
    expect(inert()).toBe(false);
    await openDock();
    expect(inert()).toBe(true);
    expect(dock()!.closest('[inert]')).toBeNull();
    click(closeButton());
    await flush(20);
    expect(inert()).toBe(false);

    resizeTo(1440);
    await openDock();
    expect(inert()).toBe(false);
    resizeTo(600);
    await flush(20);
    expect(inert()).toBe(true);
    resizeTo(1440);
    await flush(20);
    expect(inert()).toBe(false);
  });
});

describe('AC-12 inspector collapse and narrow grids', () => {
  async function collapse() {
    expect(inspectorToggle()).not.toBeNull();
    click(inspectorToggle()!);
    await flush(20);
  }

  it('AC-12: adds an inspector toggle to the menu bar that is expanded by default', async () => {
    installMatchMedia(600);
    await mountApp();
    const toggle = inspectorToggle()!;
    expect(toggle).not.toBeNull();
    expect(toggle.type).toBe('button');
    expect(toggle.nextElementSibling).toBe(exToggle());
    expect(toggle.querySelector('svg')).not.toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const controls = toggle.getAttribute('aria-controls')!;
    expect(controls).toBeTruthy();
    expect(panel().id).toBe(controls);
    expect(panel().hasAttribute('hidden')).toBe(false);
  });

  it('AC-12: collapsing sets the hidden attribute without unmounting the inspector', async () => {
    await mountApp();
    const before = panel();
    const scroll = $('.rightpanel > .inspector-scroll')!;
    const layersDock = $('.rightpanel > .layers-dock')!;
    await collapse();
    expect(panel()).toBe(before);
    expect(before.hasAttribute('hidden')).toBe(true);
    expect($('.rightpanel > .inspector-scroll')).toBe(scroll);
    expect($('.rightpanel > .layers-dock')).toBe(layersDock);
    expect(inspectorToggle()!.getAttribute('aria-expanded')).toBe('false');
    await collapse();
    expect(before.hasAttribute('hidden')).toBe(false);
    expect(inspectorToggle()!.getAttribute('aria-expanded')).toBe('true');
  });

  it('AC-12: keeps opened sections across collapse and expand', async () => {
    await mountApp();
    const section = $<HTMLDetailsElement>('details.anim-panel')!;
    const closed = $<HTMLDetailsElement>('details.filters')!;
    act(() => { section.open = true; });
    await collapse();
    await collapse();
    expect($('details.anim-panel')).toBe(section);
    expect(section.open).toBe(true);
    expect(closed.open).toBe(false);
  });

  it('AC-12: declares display none for the hidden inspector', () => {
    const fixture = host.appendChild(document.createElement('aside'));
    fixture.className = 'rightpanel';
    expect(computed(fixture, 1440).display).toBe('flex');
    fixture.setAttribute('hidden', '');
    for (const width of [320, 760, 1024, 1440]) expect(computed(fixture, width).display, `${width}`).toBe('none');
  });

  it('AC-12: wraps the selection, harmony and animation grids with auto-fit 44px columns', () => {
    for (const className of ['selection-grid', 'harmony-grid', 'anim-actions']) {
      const fixture = host.appendChild(document.createElement('div'));
      fixture.className = className;
      for (const width of [320, 1440]) {
        const style = computed(fixture, width);
        expect(style.display, className).toBe('grid');
        expect(style['grid-template-columns']?.replace(/\s+/g, ''), `${className} at ${width}`)
          .toBe('repeat(auto-fit,minmax(44px,1fr))');
      }
    }
  });

  it('AC-12: leaves 268px of stage at 320px once the inspector is collapsed', async () => {
    installMatchMedia(320);
    await mountApp();
    await collapse();
    const sides = Array.from($('.body')!.children).filter((el) => !el.matches('.stage'));
    const used = sides.reduce((sum, el) => sum + flowWidth(el, 320), 0);
    expect(320 - used).toBe(268);
    expect(dock()).toBeNull();
  });
});
