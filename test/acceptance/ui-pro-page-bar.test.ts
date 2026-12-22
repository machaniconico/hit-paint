// UI-05 PageBar(AC-09, AC-10)の受け入れテスト。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { downloadBlob } from '../../src/io/files';
import { useStore } from '../../src/state/store';
import { FileMenus } from '../../src/ui/FileMenus';
import { PageBar } from '../../src/ui/PageBar';

vi.mock('../../src/io/files', async (original) => ({
  ...(await original<typeof import('../../src/io/files')>()), downloadBlob: vi.fn(),
}));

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

function mediaApplies(media: string, width: number, coarse: boolean): boolean {
  if (!media) return true;
  return media.split(',').some((query) => [...query.matchAll(/\(([^)]*)\)/g)].every(([, feature]) => {
    const [name, value] = feature.split(':').map((s) => s.trim());
    if (name === 'max-width') return width <= parseFloat(value);
    if (name === 'min-width') return width >= parseFloat(value);
    if (name === 'pointer') return (value === 'coarse') === coarse;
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
function computed(el: Element, { width = 1440, coarse = false } = {}): Record<string, string> {
  const out: Record<string, string> = {};
  RULES.filter((r) => mediaApplies(r.media, width, coarse) && safeMatches(el, r.selector))
    .sort((a, b) => specificity(a.selector) - specificity(b.selector) || a.order - b.order)
    .forEach((rule) => splitTop(rule.body, ';').forEach((d) => {
      const at = d.indexOf(':');
      const property = d.slice(0, at).trim();
      const value = d.slice(at + 1).trim();
      out[property] = value;
      if (property === 'background-color') out.background = value;
      if (property === 'padding') {
        const [top, right = top, bottom = top, left = right] = value.split(/\s+/);
        Object.assign(out, { 'padding-top': top, 'padding-right': right, 'padding-bottom': bottom, 'padding-left': left });
      }
    }));
  return out;
}
const num = (value: string | undefined) => parseFloat(value ?? '0') || 0;

// ---- フィクスチャ ----
type State = ReturnType<typeof useStore.getState>;
type ToastDetail = { message: string; tone: string };

let host: HTMLDivElement;
let root: Root;
let cleanups: (() => void)[];

const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const $$ = <T extends Element = HTMLElement>(selector: string) => Array.from(host.querySelectorAll<T>(selector));
const flush = (ms = 0) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const nameOf = (el: Element) => el.getAttribute('aria-label') ?? el.textContent!.trim();
const actions = () => $$<HTMLButtonElement>('.page-bar button').filter((b) => !b.closest('.page-tabs'));
const pages = () => useStore.getState().project.pages;
const activePageId = () => useStore.getState().project.activePageId;

function override<K extends keyof State>(key: K, value: State[K]) {
  const previous = useStore.getState()[key];
  useStore.setState({ [key]: value } as Partial<State>);
  cleanups.push(() => useStore.setState({ [key]: previous } as Partial<State>));
}
const renderBar = () => act(() => root.render(createElement(PageBar)));
const renderBarAndMenus = () =>
  act(() => root.render(createElement(Fragment, null, createElement(FileMenus), createElement(PageBar))));
const threePages = () => act(() => {
  useStore.getState().addPage({ name: '二' });
  useStore.getState().addPage({ name: '三' });
});

beforeEach(() => {
  useStore.getState().newDocument(100, 50, 'pagebar');
  cleanups = [];
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  host.remove();
  cleanups.reverse().forEach((done) => done());
  vi.restoreAllMocks();
});

describe('AC-09 slim page bar and unified book I/O', () => {
  const ACTIONS = ['ページ追加', '前へ移動', '後ろへ移動', 'ページ削除'];
  const projectMenu = () =>
    $$<HTMLDetailsElement>('.menu-popover').find((m) => m.querySelector('summary')!.textContent!.includes('ファイル'))!;

  it('AC-09: the page bar holds only the book name, page tabs and four labelled icon actions', () => {
    threePages();
    renderBar();
    const nav = $('nav.page-bar[aria-label="作品のページ"]')!;
    expect(nav).not.toBeNull();
    expect(nav.querySelectorAll('input[type="file"]')).toHaveLength(0);
    expect(nav.textContent).not.toContain('作品保存');
    expect(nav.textContent).not.toContain('作品を開く');
    expect(nav.children).toHaveLength(3);
    expect(nav.children[0].matches('.page-book-name')).toBe(true);
    expect(nav.children[1].matches('.page-tabs')).toBe(true);
    expect(actions().map((b) => b.getAttribute('aria-label'))).toEqual(ACTIONS);
    for (const button of actions()) {
      expect(nav.children[2].contains(button)).toBe(true);
      expect(button.type).toBe('button');
      expect(button.textContent!.trim()).toBe('');
      expect(button.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    }
  });

  it('AC-09: page actions keep their accessible names and disabled rules', () => {
    renderBar();
    const state = () => actions().map((b) => [b.getAttribute('aria-label'), b.disabled]);
    expect(state()).toEqual([['ページ追加', false], ['前へ移動', true], ['後ろへ移動', true], ['ページ削除', true]]);

    threePages();
    const ids = pages().map((p) => p.id);
    act(() => { useStore.getState().selectPage(ids[1]); });
    expect(state()).toEqual([['ページ追加', false], ['前へ移動', false], ['後ろへ移動', false], ['ページ削除', false]]);
    act(() => { useStore.getState().selectPage(ids[0]); });
    expect(state().map(([, disabled]) => disabled)).toEqual([false, true, false, false]);
    act(() => { useStore.getState().selectPage(ids[2]); });
    expect(state().map(([, disabled]) => disabled)).toEqual([false, false, true, false]);

    click(actions()[1]);
    expect(pages().map((p) => p.id)).toEqual([ids[0], ids[2], ids[1]]);
    click(actions()[0]);
    expect(pages()).toHaveLength(4);
  });

  it('AC-09: page tabs keep their labels and aria-current', () => {
    threePages();
    renderBar();
    const tabs = () => $$('.page-tabs button');
    expect(tabs().map((b) => b.getAttribute('aria-label'))).toEqual(['ページ 1 pagebar', 'ページ 2 二', 'ページ 3 三']);
    expect(tabs().map((b) => b.getAttribute('aria-current'))).toEqual([null, null, 'page']);
    click(tabs()[1]);
    expect(activePageId()).toBe(pages()[1].id);
    expect(tabs().map((b) => b.getAttribute('aria-current'))).toEqual([null, 'page', null]);
  });

  it('AC-09: the project menu owns 作品保存 and a single 作品を開く file input', async () => {
    const load = vi.fn<State['loadBookJsonAsync']>().mockResolvedValue(true);
    override('loadBookJsonAsync', load);
    renderBarAndMenus();

    const list = projectMenu().querySelector('.menu-list')!;
    expect(Array.from(list.children).slice(-3).map((c) => c.textContent!.trim()))
      .toEqual(['プロジェクト保存(JSON)', '作品保存', '作品を開く']);
    expect(host.textContent).not.toContain('プロジェクト読込(JSON)');
    expect($$('input[type="file"]')).toHaveLength(1);
    const input = list.querySelector<HTMLInputElement>('input[type="file"][aria-label="作品を開く"]')!;
    expect(input).not.toBeNull();

    click(Array.from(list.querySelectorAll('button')).find((b) => b.textContent === '作品保存')!);
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    expect(vi.mocked(downloadBlob).mock.calls[0][1]).toBe(`${useStore.getState().project.name}.hitpaint-book.json`);

    Object.defineProperty(input, 'files', {
      value: [{ name: 'a.json', text: async () => '{"book":true}' }], configurable: true,
    });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(load).toHaveBeenCalledTimes(1);
    await expect(load.mock.calls[0][0]).resolves.toBe('{"book":true}');
  });

  it('AC-09: book save and open failures raise error toasts with the original messages', async () => {
    override('saveBookJson', () => { throw new Error('disk full'); });
    override('loadBookJsonAsync', () => Promise.reject(new Error('broken book')));
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const seen: ToastDetail[] = [];
    const listener = (e: Event) => { e.preventDefault(); seen.push((e as CustomEvent<ToastDetail>).detail); };
    window.addEventListener('hit:toast', listener);
    cleanups.push(() => window.removeEventListener('hit:toast', listener));
    renderBarAndMenus();

    const list = projectMenu().querySelector('.menu-list')!;
    const save = Array.from(list.querySelectorAll('button')).find((b) => b.textContent === '作品保存')!;
    expect(save).toBeDefined();
    click(save);
    const input = list.querySelector<HTMLInputElement>('input[aria-label="作品を開く"]')!;
    Object.defineProperty(input, 'files', { value: [{ name: 'a.json', text: async () => '{}' }], configurable: true });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    await vi.waitFor(async () => { await flush(); expect(seen).toHaveLength(2); });
    expect(seen).toEqual([
      expect.objectContaining({ message: '作品を保存できませんでした。\nError: disk full', tone: 'error' }),
      expect.objectContaining({ message: '作品を読み込めませんでした。\nError: broken book', tone: 'error' }),
    ]);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('AC-09: page bar buttons are 24px high and 44px on coarse pointers', () => {
    threePages();
    renderBar();
    const nav = computed($('nav.page-bar')!);
    const tabList = computed($('.page-tabs')!);
    const buttons = $$('.page-bar button');
    expect(buttons.length).toBe(7);
    for (const button of buttons) {
      expect(computed(button)['min-height']).toBe('24px');
      expect(computed(button, { coarse: true })['min-height']).toBe('44px');
    }
    const row = num(nav['padding-top']) + num(nav['padding-bottom'])
      + num(tabList['padding-top']) + num(tabList['padding-bottom']) + 24;
    expect(row).toBeLessThanOrEqual(30);
  });
});

describe('AC-10 two-step page deletion', () => {
  const idle = () => $<HTMLButtonElement>('.page-bar button[aria-label="ページ削除"]');
  const armed = () => $<HTMLButtonElement>('.page-bar button[aria-label="ページ削除を確定"]');
  const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  function setup() {
    threePages();
    renderBar();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    expect(idle()).not.toBeNull();
  }

  it('AC-10: the first press arms the delete button without removing the page or calling window.confirm', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    setup();
    const button = idle()!;
    click(button);
    expect(pages()).toHaveLength(3);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(armed()).toBe(button);
    expect(button.getAttribute('data-armed')).toBe('true');
    expect(button.textContent!.trim()).toBe('削除？');
    const style = computed(button);
    expect(style.background).toBe('var(--studio-danger)');
    expect(style.color).toBe('var(--studio-bg)');
  });

  it('AC-10: a second press after 400ms removes the active page', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    setup();
    let doomed = activePageId();
    click(idle()!);
    advance(400);
    click(armed()!);
    expect(pages()).toHaveLength(2);
    expect(pages().map((p) => p.id)).not.toContain(doomed);
    expect(idle()).not.toBeNull();
    expect(armed()).toBeNull();

    // 3000ms 以内なら有効。
    doomed = activePageId();
    click(idle()!);
    advance(2999);
    click(armed()!);
    expect(pages()).toHaveLength(1);
    expect(pages().map((p) => p.id)).not.toContain(doomed);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('AC-10: ignores a second press within 400ms of arming', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    setup();
    click(idle()!);
    click(armed()!);
    advance(200);
    click(armed()!);
    advance(199);
    click(armed()!);
    expect(pages()).toHaveLength(3);
    expect(armed()).not.toBeNull();
    advance(1);
    click(armed()!);
    expect(pages()).toHaveLength(2);
  });

  it.each(['timeout', 'Escape', 'blur', 'page change'] as const)(
    'AC-10: disarms after 3000ms, on Escape, on blur and when the active page changes',
    (how) => {
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      setup();
      const button = idle()!;
      act(() => { button.focus(); });
      click(button);
      expect(armed()).toBe(button);
      if (how === 'timeout') {
        advance(2999);
        expect(armed()).toBe(button);
        advance(1);
      } else if (how === 'Escape') {
        act(() => { button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
      } else if (how === 'blur') {
        act(() => { button.blur(); });
      } else {
        act(() => { useStore.getState().selectPage(pages()[0].id); });
      }
      expect(armed()).toBeNull();
      expect(idle()).toBe(button);
      expect(button.getAttribute('data-armed')).not.toBe('true');
      // 解除後の 1 回目は削除ではなく再武装。
      advance(500);
      click(button);
      expect(pages()).toHaveLength(3);
      expect(armed()).toBe(button);
    },
  );
});
