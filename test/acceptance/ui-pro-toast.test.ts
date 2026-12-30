// UI-02 Toast(AC-03, AC-04)の受け入れテスト。
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { act, createElement, Fragment, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../src/App';
import { createDocument } from '../../src/core/document';
import { importCLIP, exportCLIP } from '../../src/io/clip';
import { pickFile } from '../../src/io/files';
import { exportPNG } from '../../src/io/png';
import { exportPSD, importPSD } from '../../src/io/psd';
import { useStore } from '../../src/state/store';
import { FileMenus } from '../../src/ui/FileMenus';
import { PageBar } from '../../src/ui/PageBar';
import { InspectorSections } from '../../src/ui/palettes/InspectorSections';
import { StudioShell } from '../../src/ui/StudioShell';

vi.mock('../../src/io/files', async (original) => ({
  ...(await original<typeof import('../../src/io/files')>()), pickFile: vi.fn(), downloadBlob: vi.fn(),
}));
vi.mock('../../src/io/png', async (original) => ({
  ...(await original<typeof import('../../src/io/png')>()), exportPNG: vi.fn(),
}));
vi.mock('../../src/io/psd', async (original) => ({
  ...(await original<typeof import('../../src/io/psd')>()), exportPSD: vi.fn(), importPSD: vi.fn(),
}));
vi.mock('../../src/io/clip', async (original) => ({
  ...(await original<typeof import('../../src/io/clip')>()), exportCLIP: vi.fn(), importCLIP: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Tone = 'info' | 'warn' | 'error';
type Notify = (message: string, tone?: Tone) => void;
type ToastDetail = { message: string; tone: Tone };

/** 未実装の段階でもファイル全体が落ちないよう、各テスト内で動的に読み込む。 */
const loadNotify = async (): Promise<Notify> => {
  const path = resolve('src/ui/studio-notify.ts');
  return ((await import(/* @vite-ignore */ path)) as { notifyStudio: Notify }).notifyStudio;
};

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
function computed(el: Element): Record<string, string> {
  const out: Record<string, string> = {};
  RULES.filter((r) => !r.media && safeMatches(el, r.selector))
    .sort((a, b) => specificity(a.selector) - specificity(b.selector) || a.order - b.order)
    .forEach((rule) => splitTop(rule.body, ';').forEach((d) => {
      const at = d.indexOf(':');
      out[d.slice(0, at).trim()] = d.slice(at + 1).trim();
    }));
  return out;
}
/** `26px` と `calc(26px + 8px)` の両方を px 値にする。 */
const lengthPx = (value: string | undefined) =>
  value ? [...value.matchAll(/([\d.]+)px/g)].reduce((sum, m) => sum + Number(m[1]), 0) : NaN;

// ---- 共通フィクスチャ ----
let host: HTMLDivElement;
let root: Root | null;
let cleanups: (() => void)[];

const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const $$ = (selector: string) => Array.from(host.querySelectorAll<HTMLElement>(selector));
const flush = (ms = 0) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const until = (check: () => void, timeout = 3000) => vi.waitFor(async () => { await flush(); check(); }, { timeout });
const render = (node: ReactNode) => act(() => root!.render(node));
const buttonByText = (text: string) =>
  Array.from(host.querySelectorAll('button')).find((b) => b.textContent === text)!;

type State = ReturnType<typeof useStore.getState>;
function override<K extends keyof State>(key: K, value: State[K]) {
  const previous = useStore.getState()[key];
  useStore.setState({ [key]: value } as Partial<State>);
  cleanups.push(() => useStore.setState({ [key]: previous } as Partial<State>));
}

/** hit:toast を preventDefault して受け取るホスト役。 */
function captureToasts(): ToastDetail[] {
  const seen: ToastDetail[] = [];
  const listener = (event: Event) => {
    event.preventDefault();
    seen.push((event as CustomEvent<ToastDetail>).detail);
  };
  window.addEventListener('hit:toast', listener);
  cleanups.push(() => window.removeEventListener('hit:toast', listener));
  return seen;
}

function chooseFile(input: HTMLInputElement, file: object) {
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
}

const picked = (name: string, text = 'x') => ({ name, buffer: new TextEncoder().encode(text).buffer as ArrayBuffer });

async function mountApp() {
  render(createElement(App));
  await until(() => {
    for (const selector of ['.menu-popover', '.layer-props', '.anim-panel', '.status-tool', 'button[data-tool]']) {
      expect($(selector)).not.toBeNull();
    }
  }, 10_000);
}

beforeEach(() => {
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) => (target[key] ??= vi.fn()),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const store = useStore.getState();
  store.newDocument(400, 200, 'toast');
  store.setTool('brush');
  store.resetViewport();
  cleanups = [];
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  vi.useRealTimers();
  if (root) act(() => root!.unmount());
  root = null;
  host.remove();
  cleanups.reverse().forEach((done) => done());
  vi.restoreAllMocks();
});

describe('AC-03 notifyStudio contract and alert removal', () => {
  it('AC-03: falls back to window.alert when no toast host handles the event', async () => {
    const notifyStudio = await loadNotify();
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    notifyStudio('フォールバック', 'error');
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith('フォールバック');
  });

  it('AC-03: does not call window.alert when a host prevents hit:toast', async () => {
    const notifyStudio = await loadNotify();
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    let cancelable = false;
    const spyCancelable = (e: Event) => { cancelable = e.cancelable; };
    window.addEventListener('hit:toast', spyCancelable);
    cleanups.push(() => window.removeEventListener('hit:toast', spyCancelable));
    const seen = captureToasts();

    notifyStudio('既定の tone');
    notifyStudio('注意', 'warn');
    expect(cancelable).toBe(true);
    expect(seen).toEqual([
      expect.objectContaining({ message: '既定の tone', tone: 'info' }),
      expect.objectContaining({ message: '注意', tone: 'warn' }),
    ]);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  const clickMenu = (label: string) => async () => {
    render(createElement(FileMenus));
    click(buttonByText(label));
  };

  const openWith = async (name: string) => {
    await mountApp();
    vi.mocked(pickFile).mockResolvedValue(picked(name));
    click(Array.from(host.querySelectorAll('.menubar .menu-list button'))
      .find((b) => b.querySelector('.menu-label')?.textContent === '開く')!);
  };

  const SITES: { site: string; message: string; tone: Tone; run: () => Promise<void> }[] = [
    {
      site: 'PSD', message: 'PSD保存に失敗しました: psd boom', tone: 'error',
      run: async () => {
        vi.mocked(exportPSD).mockImplementation(() => { throw new Error('psd boom'); });
        await clickMenu('PSD保存')();
      },
    },
    {
      site: 'CLIP', message: 'CLIP保存に失敗しました: clip boom', tone: 'error',
      run: async () => {
        vi.mocked(exportCLIP).mockRejectedValue(new Error('clip boom'));
        await clickMenu('CLIP保存')();
      },
    },
    {
      site: 'PNG', message: 'PNG書き出しに失敗しました: png boom', tone: 'error',
      run: async () => {
        vi.mocked(exportPNG).mockRejectedValue(new Error('png boom'));
        await clickMenu('PNG書き出し')();
      },
    },
    {
      site: '作品保存', message: '作品を保存できませんでした。\nError: save boom', tone: 'error',
      run: async () => {
        override('saveBookJson', () => { throw new Error('save boom'); });
        render(createElement(Fragment, null, createElement(FileMenus), createElement(PageBar)));
        click(buttonByText('作品保存'));
      },
    },
    {
      site: '作品読込', message: '作品を読み込めませんでした。\nError: book boom', tone: 'error',
      run: async () => {
        override('loadBookJsonAsync', () => Promise.reject(new Error('book boom')));
        render(createElement(Fragment, null, createElement(FileMenus), createElement(PageBar)));
        chooseFile($<HTMLInputElement>('input[aria-label="作品を開く"]')!, { name: 'a.json', text: async () => '{}' });
      },
    },
    {
      site: 'LUT', message: 'LUT 読み込みに失敗しました: lut boom', tone: 'error',
      run: async () => {
        override('importCubeLut', () => { throw new Error('lut boom'); });
        vi.mocked(pickFile).mockResolvedValue(picked('a.cube'));
        render(createElement(InspectorSections));
        click(buttonByText('.cube 読込'));
      },
    },
    {
      site: '開く注意', message: '読み込み時の注意:\nw1\nw2', tone: 'warn',
      run: async () => {
        vi.mocked(importPSD).mockResolvedValue({ doc: createDocument(10, 10, 'w'), warnings: ['w1', 'w2'] } as never);
        await openWith('a.psd');
      },
    },
    {
      site: '開く失敗', message: '読み込みに失敗しました: open boom', tone: 'error',
      run: async () => {
        vi.mocked(importCLIP).mockRejectedValue(new Error('open boom'));
        await openWith('a.clip');
      },
    },
  ];

  it.each(SITES)('AC-03: reports each former alert site with its original message and tone', async ({ site, message, tone, run }) => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const seen = captureToasts();
    await run();
    await until(() => expect(seen, `${site} (alert: ${JSON.stringify(alertSpy.mock.calls)})`).toHaveLength(1), 3000);
    expect(seen[0]).toEqual(expect.objectContaining({ message, tone }));
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('AC-03: reports SUT import success as info and failure as error', async () => {
    const importer = vi.fn<State['importSutBrush']>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('bad sut'));
    override('importSutBrush', importer);
    await mountApp();
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const seen = captureToasts();
    const input = $<HTMLInputElement>('input[type="file"][accept=".sut"]')!;
    const file = { name: 'a.sut', arrayBuffer: async () => new ArrayBuffer(4) };

    chooseFile(input, file);
    await until(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual(expect.objectContaining({ message: 'ブラシを読み込みました', tone: 'info' }));

    chooseFile(input, file);
    await until(() => expect(seen).toHaveLength(2));
    expect(seen[1]).toEqual(expect.objectContaining({
      message: 'SUT ブラシの読み込みに失敗しました: bad sut', tone: 'error',
    }));
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('AC-03: src calls alert, confirm and prompt only in the notify fallback', () => {
    const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const path = join(dir, e.name);
      return e.isDirectory() ? sources(path) : /\.tsx?$/.test(path) ? [path] : [];
    });
    const DIALOGS = ['alert', 'confirm', 'prompt'];
    const found: string[] = [];
    for (const file of sources('src')) {
      const tree = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const isGlobalDialog = (node: ts.Node): node is ts.PropertyAccessExpression =>
        ts.isPropertyAccessExpression(node) && DIALOGS.includes(node.name.text)
        && ['window', 'globalThis', 'self'].includes(node.expression.getText());
      const visit = (node: ts.Node) => {
        // 素の alert(...) と window./globalThis. 経由の呼び出し。
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          if (ts.isIdentifier(callee) && DIALOGS.includes(callee.text)) found.push(`${file}:${callee.text}`);
          if (isGlobalDialog(callee)) found.push(`${file}:${callee.name.text}`);
        }
        // 別名に代入して呼ぶ抜け道。typeof による存在確認と呼び出し自体は数えない。
        if (isGlobalDialog(node) && !ts.isTypeOfExpression(node.parent)
          && !(ts.isCallExpression(node.parent) && node.parent.expression === node)) {
          found.push(`${file}:${node.name.text}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(tree);
    }
    expect(found.map((f) => f.replace(/\\/g, '/'))).toEqual(['src/ui/studio-notify.ts:alert']);
  });
});

describe('AC-04 toast host', () => {
  async function mountShell(child: ReactNode = createElement('main')) {
    render(createElement(StrictMode, null, createElement(StudioShell, { children: child })));
    await until(() => expect($('.studio-toasts')).not.toBeNull(), 2000);
    await flush(30);
  }
  const toasts = () => $$('.studio-toasts div.studio-toast');
  async function emit(notify: Notify, message: string, tone?: Tone) {
    act(() => notify(message, tone));
    await act(() => vi.dynamicImportSettled());
  }
  const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  const closeButton = (toast: Element) => toast.querySelector<HTMLButtonElement>('button[aria-label="通知を閉じる"]')!;

  it('AC-04: alerts buffered messages on import failure and retries on the next notification', async () => {
    await mountShell();
    const notify = await loadNotify();
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    vi.doMock('../../src/ui/StudioToasts', () => { throw new Error('404'); });
    try {
      act(() => {
        notify('first', 'error');
        notify('second', 'warn');
        notify('third', 'info');
        notify('fourth', 'error');
      });
      expect(alertSpy).not.toHaveBeenCalled();
      await act(() => vi.dynamicImportSettled());
      expect(alertSpy.mock.calls).toEqual([['first'], ['second'], ['third'], ['fourth']]);
    } finally {
      vi.doUnmock('../../src/ui/StudioToasts');
    }

    await emit(notify, 'retry', 'error');
    expect(toasts().map((toast) => toast.querySelector('.studio-toast-text')?.textContent)).toEqual(['retry']);
    expect(alertSpy).toHaveBeenCalledTimes(4);
  });

  it('AC-04: shows an info toast in the polite region and removes it after 4000ms', async () => {
    await mountShell(createElement('button', { type: 'button' }, '作業'));
    const notify = await loadNotify();
    const region = $('div.studio-toasts')!;
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.hasAttribute('role')).toBe(false);

    const focused = $<HTMLButtonElement>('button')!;
    focused.focus();
    vi.useFakeTimers();
    await emit(notify, '保存しました');
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0].getAttribute('data-tone')).toBe('info');
    expect(toasts()[0].textContent).toContain('保存しました');
    expect(document.activeElement).toBe(focused);

    const position = computed(region);
    expect(position.position).toBe('fixed');
    expect(lengthPx(position.bottom)).toBeGreaterThanOrEqual(26);
    expect(position.right).toBeTruthy();
    expect(position['pointer-events']).toBe('none');
    expect(computed(toasts()[0])['pointer-events']).toBe('auto');

    advance(3999);
    expect(toasts()).toHaveLength(1);
    advance(1);
    expect(toasts()).toHaveLength(0);
  });

  it('AC-04: keeps warn and error toasts until their close button is pressed', async () => {
    await mountShell();
    const notify = await loadNotify();
    vi.useFakeTimers();
    await emit(notify, '注意です', 'warn');
    await emit(notify, '失敗です', 'error');
    advance(4000);
    advance(60_000);
    expect(toasts().map((t) => t.getAttribute('data-tone'))).toEqual(expect.arrayContaining(['warn', 'error']));
    expect(toasts()).toHaveLength(2);

    for (const toast of toasts()) {
      expect(closeButton(toast)).not.toBeNull();
      click(closeButton(toast));
    }
    expect(toasts()).toHaveLength(0);
  });

  it('AC-04: gives role alert only to error toasts and renders none while idle', async () => {
    await mountShell();
    const notify = await loadNotify();
    const alerts = () => $$('[role="alert"]');
    expect($('.studio-toasts')).not.toBeNull();
    expect(alerts()).toHaveLength(0);

    await emit(notify, 'i', 'info');
    await emit(notify, 'w', 'warn');
    expect(toasts()).toHaveLength(2);
    expect(alerts()).toHaveLength(0);

    await emit(notify, 'e', 'error');
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].matches('.studio-toast[data-tone="error"]')).toBe(true);
    expect($('.studio-toasts')!.hasAttribute('role')).toBe(false);

    click(closeButton(alerts()[0]));
    expect(alerts()).toHaveLength(0);
  });

  it.each(['while loading', 'after loading'])('AC-04: displays the three newest toasts in order for a burst %s', async (phase) => {
    await mountShell();
    const notify = await loadNotify();
    if (phase === 'after loading') {
      await emit(notify, 'warmup', 'warn');
      expect(toasts()).toHaveLength(1);
      click(closeButton(toasts()[0]));
    }
    const messages = ['通知その1', '通知その2', '通知その3', '通知その4'];
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    act(() => {
      for (const message of messages) notify(message, 'error');
    });
    await act(() => vi.dynamicImportSettled());
    expect(toasts().map((toast) => toast.querySelector('.studio-toast-text')?.textContent)).toEqual(messages.slice(1));
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('AC-04: preserves the line breaks of multi-line messages', async () => {
    await mountShell();
    const notify = await loadNotify();
    const message = '読み込み時の注意:\n一行目\n二行目';
    await emit(notify, message, 'warn');
    const toast = toasts()[0];
    const holder = [toast, ...Array.from(toast.querySelectorAll('*'))].reverse()
      .find((el) => el.textContent!.includes(message))!;
    expect(holder).toBeDefined();

    const chain: Element[] = [];
    for (let el: Element | null = holder; el && el !== toast.parentElement; el = el.parentElement) chain.push(el);
    const whiteSpace = chain.map((el) => computed(el)['white-space']).find(Boolean);
    expect(whiteSpace).toMatch(/^pre-(line|wrap)$/);
    expect(chain.some((el) => {
      const style = computed(el);
      return Boolean(style['max-height']) && /auto|scroll/.test(style['overflow-y'] ?? style.overflow ?? '');
    })).toBe(true);
  });

  it('AC-04: StudioShell handles hit:toast so window.alert is not called while mounted', async () => {
    vi.mocked(exportPNG).mockRejectedValue(new Error('toBlob failed'));
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    await mountShell(createElement(FileMenus));
    click(buttonByText('PNG書き出し'));
    await until(() => expect(toasts()).toHaveLength(1));
    expect(toasts()[0].getAttribute('data-tone')).toBe('error');
    expect(toasts()[0].textContent).toContain('PNG書き出しに失敗しました: toBlob failed');
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('AC-04: removes its listener and timers on unmount', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    await mountShell();
    const notify = await loadNotify();
    vi.useFakeTimers();
    await emit(notify, '残るタイマー', 'info');
    expect(toasts()).toHaveLength(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    act(() => root!.unmount());
    root = null;
    expect(vi.getTimerCount()).toBe(0);
    notify('アンマウント後', 'error');
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith('アンマウント後');
    vi.advanceTimersByTime(10_000);
    expect(errors).not.toHaveBeenCalled();
  });
});
