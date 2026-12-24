// UI-04 レイヤー一覧(AC-07, AC-08)の受け入れテスト。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../src/App';
import { useStore } from '../../src/state/store';
import { BLEND_MODES, type Layer } from '../../src/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BLEND_LABELS: Record<string, string> = {
  normal: '通常', darken: '比較(暗)', multiply: '乗算', 'color-burn': '焼き込みカラー',
  'linear-burn': '焼き込み(リニア)', 'darker-color': 'カラー比較(暗)', lighten: '比較(明)', screen: 'スクリーン',
  'color-dodge': '覆い焼きカラー', 'glow-dodge': '覆い焼き(発光)', add: '加算', 'add-glow': '加算(発光)',
  'lighter-color': 'カラー比較(明)', overlay: 'オーバーレイ', 'soft-light': 'ソフトライト', 'hard-light': 'ハードライト',
  'vivid-light': 'ビビッドライト', 'linear-light': 'リニアライト', 'pin-light': 'ピンライト', 'hard-mix': 'ハードミックス',
  difference: '差の絶対値', exclusion: '除外', subtract: '減算', divide: '除算', hue: '色相', saturation: '彩度',
  color: 'カラー', luminosity: '輝度', 'pass-through': '通過',
};

// ---- CSS ----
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

const safeMatches = (el: Element, selector: string) => {
  try { return el.matches(selector); } catch { return false; }
};
const stripStates = (selector: string) => {
  const stripped = selector
    .replace(/:not\(:(checked|disabled|hover|active)\)/g, '')
    .replace(/::[-\w]+/g, '')
    .replace(/:(hover|focus-visible|focus-within|focus|active|checked|disabled|enabled)(?![-\w])/g, '')
    .trim();
  return stripped === '' || /[>+~]$/.test(stripped) ? `${stripped} *` : stripped;
};
const baseRulesFor = (el: Element) => RULES.filter((r) => !r.media && safeMatches(el, stripStates(r.selector)));

// ---- フィクスチャ ----
type State = ReturnType<typeof useStore.getState>;

let host: HTMLDivElement;
let root: Root;
let cleanups: (() => void)[];

const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const flush = (ms = 0) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const until = (check: () => void, timeout = 2000) => vi.waitFor(async () => { await flush(); check(); }, { timeout });

const layers = () => useStore.getState().doc.layers;
const activeId = () => useStore.getState().doc.activeLayerId;
const named = (name: string) => layers().find((l) => l.name === name)!;
/** 一覧は上が最前面なので doc.layers の逆順。 */
const rows = () => Array.from(host.querySelectorAll<HTMLLIElement>('.layers-dock ul > li'));
const rowOf = (layer: Layer) => rows()[layers().length - 1 - layers().findIndex((l) => l.id === layer.id)];
const nameButton = (row: Element) => row.querySelector<HTMLButtonElement>('button.name')!;
const displayed = () => [...layers()].reverse().map((l) => l.name);

function override<K extends keyof State>(key: K, value: State[K]) {
  const previous = useStore.getState()[key];
  useStore.setState({ [key]: value } as Partial<State>);
  cleanups.push(() => useStore.setState({ [key]: previous } as Partial<State>));
}
const patchLayer = (id: string, patch: Partial<Layer>) => useStore.setState((s) => ({
  doc: { ...s.doc, layers: s.doc.layers.map((l) => (l.id === id ? { ...l, ...patch } : l)) },
}));

/** 下から bg, A, B, C。アクティブは C。 */
function fourLayers() {
  const store = useStore.getState();
  store.newDocument(40, 20, 'layers');
  // newDocument は 2 レイヤーを作るので、最下層だけ残して組み直す。
  useStore.setState((s) => ({
    doc: { ...s.doc, layers: s.doc.layers.slice(0, 1), activeLayerId: s.doc.layers[0].id },
  }));
  patchLayer(layers()[0].id, { name: 'bg' });
  for (const name of ['A', 'B', 'C']) {
    useStore.getState().addLayer();
    patchLayer(activeId()!, { name });
  }
}

async function mountApp() {
  act(() => root.render(createElement(App)));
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
  cleanups = [];
  fourLayers();
  useStore.getState().setTool('brush');
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  cleanups.reverse().forEach((done) => done());
  vi.restoreAllMocks();
});

describe('AC-07 layer rows', () => {
  it('AC-07: keeps a native visibility checkbox that toggles the layer without selecting it', async () => {
    await mountApp();
    const target = named('A');
    const box = () => rowOf(named('A')).querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="表示"]')!;
    expect(box().checked).toBe(true);
    const active = activeId();
    expect(active).not.toBe(target.id);

    click(box());
    expect(named('A').visible).toBe(false);
    expect(box().checked).toBe(false);
    expect(activeId()).toBe(active);
    click(box());
    expect(named('A').visible).toBe(true);
    expect(activeId()).toBe(active);
  });

  it('AC-07: marks the active row with aria-current and selects from the name button by click and keyboard', async () => {
    await mountApp();
    const currents = () => rows().filter((li) => li.getAttribute('aria-current') === 'true');
    expect(currents()).toHaveLength(1);
    expect(currents()[0]).toBe(rowOf(named('C')));
    expect(currents()[0].matches('li.layer.active')).toBe(true);

    for (const li of rows()) {
      const button = nameButton(li);
      expect(button).not.toBeNull();
      expect(button.type).toBe('button');
      expect(button.tabIndex).toBe(0);
    }

    /** jsdom はキーから click を合成しないので、ネイティブ button の起動規則を再現する。 */
    const activate = (button: HTMLButtonElement, key: 'Enter' | ' ') => {
      act(() => { button.focus(); });
      const down = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      act(() => { button.dispatchEvent(down); });
      if (key === 'Enter' && !down.defaultPrevented) click(button);
      const up = new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true });
      act(() => { button.dispatchEvent(up); });
      if (key === ' ' && !down.defaultPrevented && !up.defaultPrevented) click(button);
    };

    click(nameButton(rowOf(named('A'))));
    expect(activeId()).toBe(named('A').id);
    expect(currents()).toEqual([rowOf(named('A'))]);

    activate(nameButton(rowOf(named('B'))), 'Enter');
    expect(activeId()).toBe(named('B').id);
    expect(currents()).toEqual([rowOf(named('B'))]);

    activate(nameButton(rowOf(named('bg'))), ' ');
    expect(activeId()).toBe(named('bg').id);
    expect(currents()).toEqual([rowOf(named('bg'))]);
    expect(useStore.getState().tool).toBe('brush');
  });

  it('AC-07: shows clipping, lock and reference indicators with accessible names only when set', async () => {
    patchLayer(named('B').id, { clipping: true, locked: true, isReference: true });
    await mountApp();
    const flagged = rowOf(named('B'));
    expect(flagged.getAttribute('data-clipping')).toBe('true');
    expect(flagged.querySelector('[aria-label="下のレイヤーでクリッピング"]')).not.toBeNull();
    expect(flagged.querySelector('[data-flag="locked"][role="img"][aria-label="ロック中"]')).not.toBeNull();
    expect(flagged.querySelector('[data-flag="reference"][aria-label="参照レイヤー"]')).not.toBeNull();
    const indent = RULES.filter((r) => r.selector.includes('data-clipping'));
    expect(indent.some((r) => /(padding|margin)(-left|-inline-start)?\s*:/.test(r.body))).toBe(true);

    for (const name of ['bg', 'A', 'C']) {
      const plain = rowOf(named(name));
      expect(plain.getAttribute('data-clipping')).not.toBe('true');
      expect(plain.querySelector('[data-flag]')).toBeNull();
      expect(plain.querySelector('[aria-label="下のレイヤーでクリッピング"]')).toBeNull();
      expect(plain.querySelector('[aria-label="ロック中"]')).toBeNull();
      expect(plain.querySelector('[aria-label="参照レイヤー"]')).toBeNull();
    }

    act(() => patchLayer(named('B').id, { clipping: false, locked: false, isReference: false }));
    expect(rowOf(named('B')).querySelector('[data-flag]')).toBeNull();
    expect(rowOf(named('B')).getAttribute('data-clipping')).not.toBe('true');
  });

  it('AC-07: labels group, adjustment and mask rows in Japanese without raw identifiers', async () => {
    act(() => {
      useStore.getState().selectLayer(named('A').id);
      useStore.getState().addLayerMask(named('A').id);
      for (const type of ['brightness-contrast', 'invert', 'hue-saturation', 'levels'] as const) {
        useStore.getState().addAdjustmentLayer(type);
      }
      useStore.getState().addGroup();
    });
    await mountApp();

    const group = rowOf(layers().find((l) => l.kind === 'group')!);
    const folder = group.querySelector('[title="グループ"]')!;
    expect(folder).not.toBeNull();
    expect(folder.querySelector('svg')).not.toBeNull();

    const adjustments = layers().filter((l) => l.kind === 'adjustment');
    expect(adjustments).toHaveLength(4);
    for (const layer of adjustments) {
      expect(rowOf(layer).querySelector('[title="調整レイヤー"]')?.textContent).toBe('補正');
    }
    expect(rowOf(named('A')).querySelector('[title="レイヤーマスクあり"]')?.textContent).toBe('M');
    expect(rowOf(named('B')).querySelector('[title="レイヤーマスクあり"]')).toBeNull();

    for (const li of rows()) {
      const clone = li.cloneNode(true) as HTMLElement;
      clone.querySelectorAll('select').forEach((s) => s.remove());
      expect(clone.textContent).not.toMatch(/group|adjustment|brightness|contrast|invert|saturation|levels|MASK/i);
    }
  });

  it('AC-07: names the blend select and shows Japanese labels over unchanged values', async () => {
    await mountApp();
    expect(BLEND_MODES).toHaveLength(29);
    for (const li of rows()) {
      const select = li.querySelector('select')!;
      expect(select.getAttribute('aria-label')).toBe('合成モード');
      const options = Array.from(select.options);
      expect(options.map((o) => o.value)).toEqual(BLEND_MODES);
      expect(options.map((o) => o.textContent)).toEqual(BLEND_MODES.map((id) => BLEND_LABELS[id]));
    }
    const select = rowOf(named('A')).querySelector('select')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, 'multiply');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(named('A').blendMode).toBe('multiply');
  });

  it('AC-07: restyles the visibility checkbox as an eye with a focus ring', async () => {
    await mountApp();
    const eye = rows()[0].querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="表示"]')!;
    const fixture = host.appendChild(document.createElement('section'));
    fixture.className = 'panel';
    fixture.innerHTML = '<label class="check"><input type="checkbox"></label>';
    const control = fixture.querySelector('input')!;

    // 一般のチェックボックスには当たらず、目アイコン専用に当たるルール。
    const specific = baseRulesFor(eye).filter((r) => !safeMatches(control, stripStates(r.selector)));
    expect(specific.length).toBeGreaterThan(0);
    const draws = specific.filter((r) =>
      /(^|;|\s)(-webkit-)?(mask|mask-image|background|background-image)\s*:[^;]*(url\(|var\(--[\w-]*eye)/.test(r.body)
      || (/::(before|after)/.test(r.selector) && /content\s*:/.test(r.body)));
    expect(draws.length).toBeGreaterThan(0);
    expect(specific.some((r) => /:checked/.test(r.selector))).toBe(true);

    const ring = baseRulesFor(eye).filter((r) => r.selector.includes(':focus-visible') && /outline\s*:/.test(r.body));
    expect(ring.length).toBeGreaterThan(0);
    for (const r of ring) expect(r.body).not.toMatch(/outline\s*:\s*(none|0)\b/);
  });
});

describe('AC-08 rename, drag-and-drop markers and reorder buttons', () => {
  const renameInput = () => $<HTMLInputElement>('.layers-dock input[aria-label="レイヤー名"]');
  const spyProps = () => {
    const spy = vi.fn(useStore.getState().setLayerProps);
    override('setLayerProps', spy);
    return spy;
  };
  async function startRename(name: string, how: 'dblclick' | 'F2' = 'dblclick') {
    const button = nameButton(rowOf(named(name)));
    expect(button).not.toBeNull();
    act(() => { button.focus(); });
    if (how === 'F2') {
      act(() => { button.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true })); });
    } else {
      click(button);
      click(button);
      act(() => { button.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })); });
    }
    await until(() => expect(renameInput()).not.toBeNull());
    return renameInput()!;
  }
  const type = (el: HTMLInputElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const press = (el: Element, key: string, init: KeyboardEventInit = {}) => act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  });
  const blur = (el: HTMLInputElement) => act(() => { el.focus(); el.blur(); });

  it('AC-08: double-click or F2 on the name swaps in a focused text input named レイヤー名', async () => {
    await mountApp();
    for (const how of ['dblclick', 'F2'] as const) {
      const input = await startRename('B', how);
      expect(input.type).toBe('text');
      expect(input.value).toBe('B');
      expect(document.activeElement).toBe(input);
      expect([input.selectionStart, input.selectionEnd]).toEqual([0, 1]);
      expect(rowOf(named('B')).contains(input)).toBe(true);
      expect(host.querySelectorAll('input[aria-label="レイヤー名"]')).toHaveLength(1);
      press(input, 'Escape');
      expect(renameInput()).toBeNull();
      expect(nameButton(rowOf(named('B')))).not.toBeNull();
    }
  });

  it('AC-08: Enter and blur commit the trimmed name through setLayerProps', async () => {
    const spy = spyProps();
    await mountApp();
    const id = named('B').id;

    let input = await startRename('B');
    type(input, '  線画  ');
    press(input, 'Enter');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith(id, { name: '線画' });
    expect(named('線画').id).toBe(id);
    expect(renameInput()).toBeNull();

    input = await startRename('線画');
    type(input, ' 下塗り ');
    blur(input);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith(id, { name: '下塗り' });
    expect(named('下塗り').id).toBe(id);
    expect(renameInput()).toBeNull();
  });

  it.each([
    ['Escape', '変更', 'Escape'],
    ['Enter empty', '', 'Enter'],
    ['Enter blank', '  　 ', 'Enter'],
    ['blur blank', '   ', 'blur'],
    ['Enter unchanged', 'B', 'Enter'],
    ['blur unchanged', ' B ', 'blur'],
  ] as const)('AC-08: Escape, an empty name and an unchanged name leave the layer untouched', async (_case, value, how) => {
    const spy = spyProps();
    await mountApp();
    const rev = useStore.getState().rev;
    const input = await startRename('B');
    type(input, value);
    if (how === 'blur') blur(input);
    else press(input, how);
    await flush(20);
    expect(renameInput()).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    expect(useStore.getState().rev).toBe(rev);
    expect(displayed()).toEqual(['C', 'B', 'A', 'bg']);
  });

  it('AC-08: Enter during IME composition does not commit the rename', async () => {
    const spy = spyProps();
    await mountApp();
    const input = await startRename('B');
    type(input, 'せんが');
    press(input, 'Enter', { isComposing: true });
    const legacy = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(legacy, 'keyCode', { value: 229 });
    act(() => { input.dispatchEvent(legacy); });
    expect(renameInput()).not.toBeNull();
    expect(spy).not.toHaveBeenCalled();
    expect(named('B')).toBeDefined();

    press(input, 'Enter');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(named('せんが')).toBeDefined();
  });

  it('AC-08: the row is not draggable while its name is edited', async () => {
    await mountApp();
    const row = () => rowOf(named('B'));
    expect(row().getAttribute('draggable')).toBe('true');
    const input = await startRename('B');
    expect(row().getAttribute('draggable')).not.toBe('true');
    expect(rowOf(named('A')).getAttribute('draggable')).toBe('true');
    press(input, 'Escape');
    expect(row().getAttribute('draggable')).toBe('true');
  });

  // ---- ドラッグ&ドロップ ----
  function transfer() {
    const data: Record<string, string> = {};
    const dt = {
      protected: false,
      dropEffect: 'none',
      effectAllowed: 'all',
      types: [] as string[],
      setData(type: string, value: string) { data[type] = value; dt.types = Object.keys(data); },
      // 実ブラウザは dragover / dragleave の間 getData を空文字にする。
      getData(type: string) { return dt.protected ? '' : data[type] ?? ''; },
      setDragImage() {},
    };
    return dt;
  }
  function drag(el: Element, type: string, dt: ReturnType<typeof transfer>, init: MouseEventInit = {}) {
    dt.protected = type === 'dragover' || type === 'dragleave';
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
    Object.defineProperty(event, 'dataTransfer', { value: dt });
    act(() => { el.dispatchEvent(event); });
  }
  const marks = () => rows().filter((li) => li.hasAttribute('data-drop'));
  function hover(source: Layer, target: Layer) {
    const dt = transfer();
    drag(rowOf(source), 'dragstart', dt);
    drag(rowOf(target), 'dragover', dt);
    return dt;
  }
  function drop(source: Layer, target: Layer, dt: ReturnType<typeof transfer>) {
    drag(rowOf(target), 'drop', dt);
    const end = rows()[displayed().indexOf(source.name)];
    drag(end, 'dragend', dt);
  }

  it('AC-08: dragover marks the row before, after or into according to where the layer lands', async () => {
    await mountApp();
    // 表示上で下にあるレイヤーを上へ: before
    let [source, target] = [named('A'), named('C')];
    let dt = hover(source, target);
    expect(rowOf(target).getAttribute('data-drop')).toBe('before');
    expect(marks()).toHaveLength(1);
    drop(source, target, dt);
    expect(displayed().indexOf('A')).toBe(displayed().indexOf('C') - 1);

    // 表示上で上にあるレイヤーを下へ: after
    act(() => fourLayers());
    [source, target] = [named('C'), named('A')];
    dt = hover(source, target);
    expect(rowOf(target).getAttribute('data-drop')).toBe('after');
    drop(source, target, dt);
    expect(displayed().indexOf('C')).toBe(displayed().indexOf('A') + 1);

    // グループ行: into
    act(() => { fourLayers(); useStore.getState().addGroup(); });
    const group = () => layers().find((l) => l.kind === 'group')!;
    source = named('A');
    dt = hover(source, group());
    expect(rowOf(group()).getAttribute('data-drop')).toBe('into');
    drop(source, group(), dt);
    expect(group().children).toContain(source.id);

    // 挿入線はレイアウトを動かさない。
    const markers = RULES.filter((r) => r.selector.includes('data-drop'));
    for (const value of ['before', 'after', 'into']) {
      expect(markers.some((r) => r.selector.includes(value) || /\[data-drop\]/.test(r.selector)), value).toBe(true);
    }
    expect(markers.some((r) => /(box-shadow|outline)\s*:/.test(r.body))).toBe(true);
    for (const r of markers) expect(r.body).not.toMatch(/(^|;)\s*(margin|padding|border(-top|-bottom)?(-width)?|height)\s*:/);
  });

  it('AC-08: never marks the dragged row and clears the marker on dragleave, drop and dragend', async () => {
    await mountApp();
    const self = hover(named('B'), named('B'));
    expect(marks()).toHaveLength(0);
    drag(rowOf(named('B')), 'dragend', self);

    let dt = hover(named('A'), named('C'));
    expect(marks()).toHaveLength(1);
    drag(rowOf(named('C')), 'dragleave', dt, { relatedTarget: document.body });
    expect(marks()).toHaveLength(0);

    drag(rowOf(named('C')), 'dragover', dt);
    expect(marks()).toHaveLength(1);
    drag(rowOf(named('A')), 'dragend', dt);
    expect(marks()).toHaveLength(0);

    dt = hover(named('A'), named('C'));
    expect(marks()).toHaveLength(1);
    drag(rowOf(named('C')), 'drop', dt);
    expect(marks()).toHaveLength(0);
  });

  it('AC-08: drop keeps the existing reorder and move-into-group results', async () => {
    await mountApp();
    const order = () => layers().map((l) => l.name);
    const dropOn = (source: string, target: Layer) => {
      const dt = transfer();
      drag(rowOf(named(source)), 'dragstart', dt);
      drag(rowOf(target), 'dragover', dt);
      drag(rowOf(target), 'drop', dt);
    };
    dropOn('A', named('C'));
    expect(order()).toEqual(['bg', 'B', 'C', 'A']);
    act(() => fourLayers());
    dropOn('C', named('A'));
    expect(order()).toEqual(['bg', 'C', 'A', 'B']);
    act(() => { fourLayers(); useStore.getState().addGroup(); });
    const group = layers().find((l) => l.kind === 'group')!;
    dropOn('A', group);
    expect(layers().find((l) => l.id === group.id)!.children).toContain(named('A').id);
  });

  it('AC-08: move up and move down reorder the active layer and disable at the ends', async () => {
    const move = vi.fn(useStore.getState().moveLayer);
    override('moveLayer', move);
    act(() => useStore.getState().selectLayer(named('A').id));
    await mountApp();
    const up = () => $<HTMLButtonElement>('.layer-actions button[aria-label="レイヤーを上へ"]')!;
    const down = () => $<HTMLButtonElement>('.layer-actions button[aria-label="レイヤーを下へ"]')!;
    expect(up()).not.toBeNull();
    expect(down()).not.toBeNull();
    const id = named('A').id;

    click(up());
    expect(layers().map((l) => l.name)).toEqual(['bg', 'B', 'A', 'C']);
    expect(move).toHaveBeenLastCalledWith(id, 1);
    expect(activeId()).toBe(id);
    click(down());
    expect(layers().map((l) => l.name)).toEqual(['bg', 'A', 'B', 'C']);
    expect(move).toHaveBeenLastCalledWith(id, -1);

    act(() => useStore.getState().selectLayer(named('C').id));
    expect([up().disabled, down().disabled]).toEqual([true, false]);
    act(() => useStore.getState().selectLayer(named('bg').id));
    expect([up().disabled, down().disabled]).toEqual([false, true]);
    act(() => useStore.getState().selectLayer(named('B').id));
    expect([up().disabled, down().disabled]).toEqual([false, false]);
  });
});
