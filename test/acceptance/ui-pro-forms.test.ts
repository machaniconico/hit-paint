// UI-01 フォームシステム(AC-01, AC-02)の受け入れテスト。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../src/App';
import { useStore } from '../../src/state/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---- CSS カスケード(jsdom はスタイルを解決しないので、実 DOM への一致で評価する) ----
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
const loadRules = () => parseCss(cssFiles('src').sort((a, b) => rank(a) - rank(b)).map((p) => readFileSync(p, 'utf8')).join('\n'));

const declarations = (body: string) => splitTop(body, ';').map((d) => {
  const at = d.indexOf(':');
  return [d.slice(0, at).trim(), d.slice(at + 1).trim()] as const;
});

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

/** 擬似要素と状態擬似クラスを落として、対象要素に向けたルールかどうかを判定できる形にする。 */
const stripStates = (selector: string) => {
  const stripped = selector
    .replace(/:has\([^()]*:focus(-visible)?\)/g, '')
    .replace(/:not\(:(checked|disabled|hover|active)\)/g, '')
    .replace(/::[-\w]+/g, '')
    .replace(/:(hover|focus-visible|focus-within|focus|active|checked|disabled|enabled)(?![-\w])/g, '')
    .trim();
  return stripped === '' || /[>+~]$/.test(stripped) ? `${stripped} *` : stripped;
};

type Env = { width?: number; coarse?: boolean };
function merge(rules: CssRule[]): Record<string, string> {
  const out: Record<string, string> = {};
  [...rules]
    .sort((a, b) => specificity(a.selector) - specificity(b.selector) || a.order - b.order)
    .forEach((rule) => declarations(rule.body).forEach(([property, value]) => {
      out[property] = value;
      if (property === '-webkit-appearance') out.appearance ??= value;
      if (property === 'background-color') out.background = value;
      if (property === 'background') out['background-color'] = value;
    }));
  return out;
}

const RULES = loadRules();
const computed = (el: Element, { width = 1440, coarse = false }: Env = {}) =>
  merge(RULES.filter((r) => mediaApplies(r.media, width, coarse) && safeMatches(el, r.selector)));

/** `pseudo`(例 `::-moz-range-thumb`)と状態(例 `:hover`)を持つ、el 向けルールの宣言。 */
const pseudoRules = (el: Element, pseudo: string, state: string | null, { width = 1440, coarse = false }: Env = {}) =>
  RULES.filter((r) =>
    mediaApplies(r.media, width, coarse)
    && r.selector.includes(pseudo)
    && (state ? r.selector.includes(state) : !/:(hover|focus-visible|active)(?![-\w])/.test(r.selector))
    && safeMatches(el, stripStates(r.selector)));

const stateRules = (el: Element, state: string) =>
  RULES.filter((r) => !r.media && r.selector.includes(state) && !r.selector.includes('::') && safeMatches(el, stripStates(r.selector)));

const TOKEN = /var\(--(studio-[\w-]+|panel-2|panel|bg|text)\b/;
const px = (value: string | undefined) => (value && /^-?[\d.]+px$/.test(value) ? parseFloat(value) : NaN);

// ---- DOM フィクスチャ ----
const CONTROLS = `
  <input type="range"><input type="checkbox"><select><option>a</option></select>
  <input type="text"><input type="number"><textarea></textarea>`;

let host: HTMLDivElement;
let root: Root;
let fixtures: HTMLDivElement;

const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const flush = (ms = 0) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });

async function mountApp() {
  act(() => root.render(createElement(App)));
  await vi.waitFor(async () => {
    await flush();
    for (const selector of ['.menu-popover', '.layer-props', '.anim-panel', '.status-tool', 'button[data-tool]']) {
      expect($(selector)).not.toBeNull();
    }
  }, { timeout: 10_000 });
}

/** インスペクタと EX ドックの両方に同じ部品を置き、両方に効くかを確かめる。 */
function contexts() {
  fixtures.innerHTML = `
    <div class="studio-shell">
      <div><div class="app"><aside class="rightpanel"><div class="inspector-scroll">
        <section class="panel" data-context="inspector">${CONTROLS}</section>
      </div></aside></div></div>
      <aside class="ex-dock"><div class="ex-dock-body"><div class="ex-card" data-context="ex-dock">${CONTROLS}</div></div></aside>
    </div>`;
  return ['inspector', 'ex-dock'].map((name) => {
    const box = fixtures.querySelector(`[data-context="${name}"]`)!;
    const q = <T extends Element = HTMLElement>(s: string) => box.querySelector<T>(s)!;
    return {
      name,
      range: q('input[type="range"]'),
      checkbox: q('input[type="checkbox"]'),
      select: q('select'),
      text: q('input[type="text"]'),
      number: q('input[type="number"]'),
      textarea: q('textarea'),
    };
  });
}

beforeEach(() => {
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) => (target[key] ??= vi.fn()),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const store = useStore.getState();
  store.newDocument(400, 200, 'forms');
  store.setTool('brush');
  store.resetViewport();
  store.setPrimary({ r: 0, g: 0, b: 0, a: 255 });
  useStore.setState({ swatches: [], brushPresets: { presets: [] } });
  host = document.body.appendChild(document.createElement('div'));
  fixtures = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  fixtures.remove();
  vi.restoreAllMocks();
});

describe('AC-01 Dark Graphite form controls', () => {
  it('AC-01: declares color-scheme dark on the root', () => {
    const tokens = parseCss(readFileSync('src/styles/tokens.css', 'utf8'));
    const rootRules = tokens.filter((r) => r.selector === ':root' && !r.media);
    expect(merge(rootRules)['color-scheme']).toBe('dark');
  });

  it('AC-01: restyles range inputs with a 4px track and a 12px thumb in WebKit and Firefox', () => {
    for (const { name, range } of contexts()) {
      expect(computed(range).appearance, `${name} appearance`).toBe('none');
      for (const track of ['::-webkit-slider-runnable-track', '::-moz-range-track']) {
        const style = merge(pseudoRules(range, track, null));
        expect(px(style.height), `${name} ${track} height`).toBe(4);
      }
      for (const thumb of ['::-webkit-slider-thumb', '::-moz-range-thumb']) {
        const style = merge(pseudoRules(range, thumb, null));
        expect(px(style.width), `${name} ${thumb} width`).toBe(12);
        expect(px(style.height), `${name} ${thumb} height`).toBe(12);
        expect(style['border-radius'], `${name} ${thumb} radius`).toBe('50%');
      }
    }
    const accentOnly = RULES.filter((r) => /type=["']?range/.test(r.selector) && /accent-color/.test(r.body)
      && !/appearance\s*:\s*none/.test(r.body));
    expect(accentOnly.map((r) => r.selector)).toEqual([]);
  });

  it('AC-01: gives range thumbs hover, focus-visible and coarse-pointer sizes', () => {
    for (const { name, range } of contexts()) {
      for (const thumb of ['::-webkit-slider-thumb', '::-moz-range-thumb']) {
        for (const state of [':hover', ':focus-visible']) {
          const style = merge(pseudoRules(range, thumb, state));
          const ring = style['box-shadow'] ?? style.outline;
          expect(ring, `${name} ${state}${thumb} ring`).toBeTruthy();
          expect(ring).not.toMatch(/^(none|0)$/);
        }
        const coarse = merge(pseudoRules(range, thumb, null, { coarse: true }));
        expect(px(coarse.width), `${name} coarse ${thumb} width`).toBeGreaterThanOrEqual(20);
        expect(px(coarse.height), `${name} coarse ${thumb} height`).toBeGreaterThanOrEqual(20);
      }
      const element = computed(range, { coarse: true });
      expect(Math.max(px(element.height) || 0, px(element['min-height']) || 0), `${name} coarse height`)
        .toBeGreaterThanOrEqual(44);
    }
  });

  it('AC-01: restyles checkboxes without replacing the native input', async () => {
    for (const { name, checkbox } of contexts()) {
      const style = computed(checkbox);
      expect(style.appearance, `${name} appearance`).toBe('none');
      expect(px(style.width), `${name} width`).toBe(14);
      expect(px(style.height), `${name} height`).toBe(14);
      for (const state of [':checked', ':focus-visible', ':disabled']) {
        expect(stateRules(checkbox, state).length, `${name} ${state}`).toBeGreaterThan(0);
      }
    }
    await mountApp();
    const native = Array.from(host.querySelectorAll<HTMLInputElement>('.inspector-scroll input[type="checkbox"]'));
    expect(native.length).toBeGreaterThanOrEqual(3);
    const pressure = native[0];
    const before = useStore.getState().brush.pressureSize;
    click(pressure);
    expect(useStore.getState().brush.pressureSize).toBe(!before);
    click(pressure);
  });

  it('keeps mannequin IK handles at 20px while coarse-pointer dock buttons use 44px minimums', () => {
    fixtures.innerHTML = '<aside class="ex-dock"><button class="ex-ik-handle"></button><button></button></aside>';
    const [handle, button] = fixtures.querySelectorAll('button');

    expect(computed(handle, { coarse: true })).toMatchObject({
      width: '20px', height: '20px', 'min-width': '0', 'min-height': '0',
    });
    expect(computed(button, { coarse: true })).toMatchObject({ 'min-width': '44px', 'min-height': '44px' });
  });

  it('uses the brighter text token for the mannequin drag and wheel hint', () => {
    fixtures.innerHTML = `
      <div class="ex-card">
        <button class="ex-btn ex-ik-reset">IKリセット</button>
        <span class="ex-status">ドラッグで回転・ホイールでズーム</span>
      </div>`;
    const card = fixtures.querySelector('.ex-card')!;
    const hint = card.querySelector('.ex-status')!;
    expect(computed(hint).color).toBe('var(--studio-text)');
    expect(computed(card).background).toBe('var(--studio-panel)');
  });

  it('AC-01: restyles selects, text, number and textarea fields for both the inspector and the EX dock', () => {
    for (const context of contexts()) {
      for (const key of ['select', 'text', 'number', 'textarea'] as const) {
        const style = computed(context[key]);
        expect(style.background ?? '', `${context.name} ${key} background`).toMatch(TOKEN);
        expect(style.color ?? '', `${context.name} ${key} color`).toMatch(TOKEN);
      }
      const select = computed(context.select);
      expect(select.appearance, `${context.name} select appearance`).toBe('none');
      expect(`${select['background-image'] ?? ''} ${select.background ?? ''}`, `${context.name} select chevron`)
        .toMatch(/url\(|gradient\(|var\(--[\w-]*chevron/);
    }
  });

  it('AC-01: ExStudioDock keeps its aria-labels and uses no hard-coded chrome colours', () => {
    const source = readFileSync('src/ui/palettes/ExStudioDock.tsx', 'utf8');
    const LABELS = [
      'EX Studio Dock', 'EX Studio を閉じる', 'EX Palettes', '手ブレ補正', '後補正', '水彩混色', 'スマート塗り有効',
      '参照レイヤー', '隙間閉じ', '領域拡縮', 'ベクター消去モード', 'パース定規スナップ', '特殊定規の種類', '特殊定規スナップ', 'ゆがみモード', '網形状',
      '線数', '角度', 'トーン濃度', 'EX Blend Mode', 'サブビュー参照画像', '3D左腕', '3D右腕', '3D頭傾き',
      '3Dカメラ距離', '3D頭身', '3D肩幅', '3D接地影', '3Dオービットプレビュー', 'アニメFPS', 'コマ割りテンプレート',
      'コマ間隔', '枠線幅', '直接ハンドル表示', 'フキダシ形状', 'しっぽ形状', 'フキダシセリフ', 'マンガ書体',
      'CMYK PDF', 'タイムラプス自動録画', 'タイムラプス形式', 'タイムラプスFPS',
    ];
    for (const label of LABELS) expect(source, label).toContain(`aria-label="${label}"`);
    expect(source).toContain('aria-label={`混色 ${idx + 1}`}');
    expect(source).toContain('aria-label={label}');
    expect(source.match(/aria-label=/g)).toHaveLength(LABELS.length + 2);
    expect(source.match(/<input\b/g)).toHaveLength(30);
    expect(source.match(/<select\b/g)).toHaveLength(13);
    expect(source).toContain('<StoryEditorPanel storyDrafts={storyDrafts} />');
    const story = readFileSync('src/ui/palettes/StoryEditorPanel.tsx', 'utf8');
    expect(story.match(/<input\b/g)).toHaveLength(2);
    expect(story).toContain('aria-label="検索語"');
    expect(story).toContain('aria-label="置換後"');

    const hardCoded = source.match(
      /\b(border(Top|Right|Bottom|Left)?(Color)?|background(Color)?|color)\s*:\s*[^,}\n]*#[0-9a-fA-F]{3,8}\b/g,
    );
    expect(hardCoded ?? []).toEqual([]);
  });
});

describe('AC-02 colour row, SUT import, presets, icons and flat sections', () => {
  const picker = () => $<HTMLInputElement>('.leftpanel input[type="color"][aria-label="描画色ピッカー"]');
  const hexField = () => $<HTMLInputElement>('.leftpanel input[type="text"][aria-label="描画色 HEX"]');

  const type = (el: HTMLInputElement, value: string) => act(() => {
    el.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const enter = (el: HTMLInputElement) => act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  const blur = (el: HTMLInputElement) => act(() => { el.blur(); });

  it('AC-02: replaces the full-width colour input with a picker chip and a HEX field', async () => {
    await mountApp();
    expect(picker()).not.toBeNull();
    expect(hexField()).not.toBeNull();
    expect(picker()!.value).toBe('#000000');
    expect(hexField()!.value.toLowerCase()).toBe('#000000');
    expect(hexField()!.closest('section.panel')).toBe(picker()!.closest('section.panel'));
    expect(hexField()!.closest('section.panel')!.querySelector('h3')!.textContent).toContain('カラー');
    const chip = computed(picker()!);
    expect(px(chip.width)).toBeLessThanOrEqual(32);
    expect(px(chip.height)).toBeLessThanOrEqual(32);
    const fullWidth = RULES.filter((r) => /type=["']?color/.test(r.selector) && /(^|;)\s*width\s*:\s*100%/.test(r.body)
      && !r.selector.includes('.text-edit'));
    expect(fullWidth.map((r) => r.selector)).toEqual([]);
  });

  it.each([
    ['f00', 'enter', { r: 255, g: 0, b: 0, a: 255 }],
    ['#0f0', 'blur', { r: 0, g: 255, b: 0, a: 255 }],
    ['#336699', 'enter', { r: 51, g: 102, b: 153, a: 255 }],
    ['336699', 'blur', { r: 51, g: 102, b: 153, a: 255 }],
    ['AbC', 'enter', { r: 170, g: 187, b: 204, a: 255 }],
    ['#FF8800', 'blur', { r: 255, g: 136, b: 0, a: 255 }],
  ] as const)('AC-02: commits 3- and 6-digit HEX values on Enter and blur', async (text, how, expected) => {
    await mountApp();
    const field = hexField()!;
    expect(field).not.toBeNull();
    type(field, text);
    if (how === 'enter') enter(field);
    else blur(field);
    expect(useStore.getState().primary).toEqual(expected);
  });

  it('AC-02: flags an invalid HEX value and restores the current colour on blur', async () => {
    useStore.getState().setPrimary({ r: 255, g: 0, b: 0, a: 255 });
    await mountApp();
    const field = hexField()!;
    expect(field).not.toBeNull();
    for (const invalid of ['zz', '#12345', '#ggg', '']) {
      type(field, invalid);
      expect(field.getAttribute('aria-invalid'), `"${invalid}"`).toBe('true');
      enter(field);
      expect(useStore.getState().primary).toEqual({ r: 255, g: 0, b: 0, a: 255 });
      blur(field);
      expect(field.value.toLowerCase()).toBe('#ff0000');
      expect(field.getAttribute('aria-invalid')).not.toBe('true');
      expect(useStore.getState().primary).toEqual({ r: 255, g: 0, b: 0, a: 255 });
    }
  });

  it('AC-02: follows colour changes made elsewhere', async () => {
    await mountApp();
    expect(hexField()).not.toBeNull();
    act(() => useStore.getState().setPrimary({ r: 51, g: 102, b: 153, a: 255 }));
    expect(hexField()!.value.toLowerCase()).toBe('#336699');
    expect(picker()!.value).toBe('#336699');
    act(() => useStore.getState().setPrimary({ r: 255, g: 255, b: 255, a: 255 }));
    expect(hexField()!.value.toLowerCase()).toBe('#ffffff');
  });

  it('AC-02: names every colour swatch button', async () => {
    act(() => {
      useStore.getState().setPrimary({ r: 255, g: 0, b: 0, a: 255 });
      useStore.getState().addSwatchAction();
      useStore.getState().setPrimary({ r: 0, g: 0, b: 255, a: 255 });
      useStore.getState().addSwatchAction();
    });
    await mountApp();
    const swatches = Array.from(host.querySelectorAll<HTMLButtonElement>('button.swatch'));
    expect(swatches.length).toBeGreaterThanOrEqual(8);
    expect(swatches.filter((b) => !b.getAttribute('aria-label')?.trim())).toEqual([]);
    const names = swatches.map((b) => b.getAttribute('aria-label')!.toLowerCase());
    for (const hex of ['#000000', '#ffffff', '#ff3b30', '#34c759', '#007aff', '#ffcc00']) {
      expect(names.some((n) => n.includes(hex)), hex).toBe(true);
    }
    expect(names).toContain('スウォッチ 1 #ff0000');
    expect(names).toContain('スウォッチ 2 #0000ff');
  });

  it('AC-02: hides the SUT file input behind a labelled button', async () => {
    await mountApp();
    const input = $<HTMLInputElement>('input[type="file"][accept=".sut"][aria-label="SUT ブラシ読込"]')!;
    expect(input).not.toBeNull();
    const label = input.closest('label')!;
    expect(label).not.toBeNull();
    expect(label.textContent!.trim()).toBe('.sut ブラシ読込');

    const style = computed(input);
    const hidden = style.opacity === '0' || (style.position === 'absolute' && px(style.width) <= 1);
    expect(hidden, JSON.stringify(style)).toBe(true);
    expect(style.display).not.toBe('none');
    expect(style.visibility).not.toBe('hidden');

    const ring = merge(RULES.filter((r) => !r.media && /:focus-within|:has\([^)]*:focus/.test(r.selector)
      && safeMatches(label, stripStates(r.selector))));
    expect(ring.outline ?? ring['box-shadow'] ?? '').toBeTruthy();
    expect(ring.outline ?? '').not.toMatch(/^(none|0)$/);
  });

  it('AC-02: lays brush presets out in two columns and marks the last applied one', async () => {
    const LONG = 'とても長いブラシプリセット名のサンプルその一';
    useStore.setState({
      brushPresets: { presets: [
        { id: 'preset_1', name: LONG, settings: { ...useStore.getState().brush, size: 11 } },
        { id: 'preset_2', name: '丸ペン', settings: { ...useStore.getState().brush, size: 22 } },
      ] },
    });
    await mountApp();
    const byName = (name: string) =>
      Array.from(host.querySelectorAll('button')).find((b) => b.textContent === name)!;
    const long = byName(LONG);
    const round = byName('丸ペン');

    const grid = computed(long.parentElement!);
    expect(grid.display).toBe('grid');
    expect(grid['grid-template-columns']?.replace(/\s+/g, ''))
      .toMatch(/^(repeat\(2,(1fr|minmax\(0(px)?,1fr\))\)|1fr1fr|minmax\(0(px)?,1fr\)minmax\(0(px)?,1fr\))$/);
    expect(round.parentElement).toBe(long.parentElement);
    expect(long.title).toBe(LONG);
    expect([long, ...Array.from(long.querySelectorAll('*'))].some((el) => computed(el)['text-overflow'] === 'ellipsis')).toBe(true);

    const pressed = () => [long, round].map((b) => b.getAttribute('aria-pressed') === 'true');
    expect(pressed()).toEqual([false, false]);
    click(long);
    expect(pressed()).toEqual([true, false]);
    expect(useStore.getState().brush.size).toBe(11);
    click(round);
    expect(pressed()).toEqual([false, true]);
    expect(useStore.getState().brush.size).toBe(22);
  });

  it('AC-02: uses SVG icons instead of symbol glyphs', async () => {
    await mountApp();
    const targets = [
      '[aria-label="描画色と背景色を入れ替え"]',
      '[aria-label="描画色と背景色を初期化"]',
      '[aria-label="レイヤーを削除"]',
    ];
    for (const selector of targets) {
      await vi.waitFor(async () => { await flush(); expect($(selector)).not.toBeNull(); });
      expect($(selector)!.querySelector('svg[aria-hidden="true"]'), selector).not.toBeNull();
    }
    const menus = Array.from(host.querySelectorAll('.menu-popover > summary'));
    expect(menus.length).toBeGreaterThan(0);
    for (const summary of menus) expect(summary.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

    const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const path = join(dir, e.name);
      return e.isDirectory() ? sources(path) : /\.tsx?$/.test(path) ? [path] : [];
    });
    const offenders = ['src/App.tsx', ...sources('src/ui')].filter((path) =>
      /[⇄◩✕▸▾◀]/.test(readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')));
    expect(offenders).toEqual([]);

    const contents = RULES.flatMap((r) => declarations(r.body))
      .filter(([property]) => property === 'content')
      .map(([, value]) => value)
      .filter((value) => !/^(''|""|' '|" "|none|normal|attr\(.*\))$/.test(value));
    expect(contents).toEqual([]);
  });

  it('AC-02: flattens inspector sections into divided rows', async () => {
    await mountApp();
    const scroll = computed($('.rightpanel > .inspector-scroll')!);
    expect(scroll.padding).toMatch(/^0(px)?$/);
    expect(scroll.gap).toMatch(/^0(px)?$/);

    const sections = Array.from(host.querySelectorAll('.inspector-scroll section.panel'));
    expect(sections.length).toBeGreaterThan(0);
    for (const section of sections) {
      const style = computed(section);
      expect(style['border-radius'] ?? '0').toMatch(/^0(px)?$/);
      expect(style.border ?? 'none').toMatch(/^(none|0|0px)$/);
      for (const side of ['border-top', 'border-left', 'border-right']) {
        expect(style[side] ?? 'none', side).toMatch(/^(none|0|0px)$/);
      }
      expect(style['border-bottom'] ?? '').toMatch(/^1px solid /);
    }
  });
});
