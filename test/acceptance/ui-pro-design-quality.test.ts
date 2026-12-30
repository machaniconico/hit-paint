// 非機能・デザイン品質(NF-02〜NF-08)の受け入れテスト。
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { act, createElement, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../src/App';
import { useStore } from '../../src/state/store';
import { BLEND_MODES } from '../../src/types';

/**
 * commits は App の直下の子(PageBar)を包んだ Profiler の回数 = App のコミット。
 * stubCanvas は、previewRev で再描画する Canvas を外してそれ以外のコミットを数えるためのもの。
 */
const probe = vi.hoisted(() => ({ commits: 0, stubCanvas: false }));
vi.mock('../../src/ui/PageBar', async (original) => {
  const actual = await original<typeof import('../../src/ui/PageBar')>();
  const React = await import('react');
  return {
    ...actual,
    PageBar: () => React.createElement(
      React.Profiler,
      { id: 'app', onRender: () => { probe.commits += 1; } },
      React.createElement(actual.PageBar),
    ),
  };
});
vi.mock('../../src/ui/Canvas', async (original) => {
  const actual = await original<typeof import('../../src/ui/Canvas')>();
  const React = await import('react');
  return { ...actual, Canvas: () => (probe.stubCanvas ? null : React.createElement(actual.Canvas)) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---- ソースと CSS ----
const files = (dir: string, pattern: RegExp): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  return entry.isDirectory() ? files(path, pattern) : pattern.test(path) ? [path] : [];
});
const CHROME_SOURCES = ['src/App.tsx', ...files('src/ui', /\.tsx?$/)];

type CssRule = { selector: string; body: string; media: string; order: number; file: string };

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

function parseCss(source: string, file: string, rules: CssRule[] = []): CssRule[] {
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
      else if (head.startsWith('@keyframes')) {
        for (const [, frame] of body.matchAll(/\{([^}]*)\}/g)) {
          rules.push({ selector: '@keyframes', body: frame, media, order: rules.length, file });
        }
      } else if (!head.startsWith('@')) {
        for (const selector of splitTop(head, ',')) rules.push({ selector, body, media, order: rules.length, file });
      }
      i = end;
    }
  };
  walk(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@import[^;]*;/g, ''), '');
  return rules;
}

const rank = (path: string) => (path.endsWith('tokens.css') ? 0 : path.endsWith('app.css') ? 1 : 2);
const RULES: CssRule[] = [];
for (const file of files('src', /\.css$/).sort((a, b) => rank(a) - rank(b))) {
  parseCss(readFileSync(file, 'utf8'), file, RULES);
}
const declarations = (body: string) => splitTop(body, ';').map((d) => {
  const at = d.indexOf(':');
  return [d.slice(0, at).trim(), d.slice(at + 1).trim()] as const;
});
const ALL_DECLARATIONS = RULES.flatMap((rule) => declarations(rule.body).map(([property, value]) => ({ rule, property, value })));

const ROOT_VARS = new Map(ALL_DECLARATIONS
  .filter(({ rule, property }) => rule.selector === ':root' && !rule.media && property.startsWith('--'))
  .map(({ property, value }) => [property, value]));
const resolveVars = (value: string, depth = 0): string => (depth > 8 ? value : value.replace(
  /var\((--[\w-]+)(?:\s*,[^()]*)?\)/g,
  (whole, name: string) => (ROOT_VARS.has(name) ? resolveVars(ROOT_VARS.get(name)!, depth + 1) : whole),
));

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
    .forEach((rule) => declarations(rule.body).forEach(([property, value]) => {
      out[property] = value;
      if (property === 'background-color') out.background = value;
      if (property === 'border' || property === 'border-color') {
        out['border-color'] = property === 'border' ? /var\([^)]*\)|#[0-9a-f]+/i.exec(value)?.[0] ?? value : value;
      }
    }));
  return out;
}

/** style={...} 内のプロパティを (名前, 値の式) で列挙する。 */
function styleProps(file: string) {
  const tree = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const found: { file: string; name: string; value: ts.Expression }[] = [];
  const collect = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node)) found.push({ file, name: node.name.getText(), value: node.initializer });
    ts.forEachChild(node, collect);
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxAttribute(node) && node.name.getText() === 'style' && node.initializer) collect(node.initializer);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}
const STYLE_PROPS = CHROME_SOURCES.flatMap(styleProps);

// ---- コントラスト(WCAG 相対輝度) ----
function luminance(color: string): number {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())?.[1];
  if (!hex) throw new Error(`not a hex colour: ${color}`);
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const token = (name: string) => {
  expect(ROOT_VARS.has(name), `${name} is defined`).toBe(true);
  return resolveVars(ROOT_VARS.get(name)!);
};

// ---- フィクスチャ ----
let host: HTMLDivElement;
let root: Root;

const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const flush = (ms = 0) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
const until = (check: () => void, timeout = 2000) => vi.waitFor(async () => { await flush(); check(); }, { timeout });

async function mountApp(wrap: (node: ReturnType<typeof createElement>) => ReturnType<typeof createElement> = (n) => n) {
  act(() => root.render(wrap(createElement(App))));
  await until(() => {
    for (const selector of ['.menu-popover', '.layer-props', '.anim-panel', '.status-tool', 'button[data-tool]']) {
      expect($(selector)).not.toBeNull();
    }
  }, 10_000);
  await flush(50);
}

/** グループ・調整・マスク・テキスト・スウォッチ・プリセット・ペンパネルまで出した状態。 */
function richState() {
  const s = () => useStore.getState();
  s().createTextLayerAt(5, 5, 'a');
  s().addLayerMask(s().doc.activeLayerId!);
  s().addAdjustmentLayer('brightness-contrast');
  s().addAdjustmentLayer('hue-saturation');
  s().addGroup();
  s().selectLayer(s().doc.layers.find((l) => l.textData)!.id);
  s().addSwatchAction();
  useStore.setState({ brushPresets: { presets: [{ id: 'preset_1', name: '丸ペン', settings: { ...s().brush, size: 3 } }] } });
  s().setTool('pen');
}

function pointer(type: string, x: number, y: number, target: EventTarget) {
  act(() => {
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
  });
}

beforeEach(() => {
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) => (target[key] ??= vi.fn()),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  const store = useStore.getState();
  store.newDocument(400, 200, 'quality');
  store.setTool('brush');
  store.resetViewport();
  useStore.setState({ swatches: [], brushPresets: { presets: [] }, penPath: null });
  probe.stubCanvas = false;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe('NF-02 token discipline', () => {
  const COLOR_LITERAL = /#[0-9a-f]{3,8}\b|%23[0-9a-f]{3,8}\b|\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(|(?<![-\w])(white|black|red|green|blue|gray|grey|yellow|orange|purple|silver)(?![-\w])/i;

  it('NF-02: app.css contains no colour literals and tokens.css keeps them inside :root', () => {
    const offenders = ALL_DECLARATIONS
      .filter(({ rule, value }) => COLOR_LITERAL.test(value) && !(rule.file.endsWith('tokens.css') && rule.selector === ':root'))
      .map(({ rule, property, value }) => `${rule.file} ${rule.selector} { ${property}: ${value} }`);
    expect(offenders).toEqual([]);
    expect(ROOT_VARS.get('--studio-bg')).toMatch(/^#/);
  });

  it('NF-02: chrome components set no hex colours in style props', () => {
    const offenders = STYLE_PROPS
      .filter(({ value }) => /#[0-9a-fA-F]{3,8}\b/.test(value.getText()))
      .map(({ file, name, value }) => `${file} ${name}: ${value.getText()}`);
    expect(offenders).toEqual([]);
  });

  it('NF-02: uses one radius scale', () => {
    const SCALE = ['0', '0px', '2px', '4px', '6px', '999px', '50%', 'inherit'];
    const css = ALL_DECLARATIONS
      .filter(({ property }) => /^border(-[a-z]+)*-radius$/.test(property))
      .flatMap(({ rule, value }) => resolveVars(value).split(/[\s/]+/).map((part) => ({ where: rule.selector, part })));
    const inline = STYLE_PROPS
      .filter(({ name }) => /^border\w*Radius$/.test(name))
      .map(({ file, value }) => {
        const text = value.getText().replace(/^['"`]|['"`]$/g, '');
        return { where: file, part: /^\d+$/.test(text) && text !== '0' ? `${text}px` : text };
      });
    expect([...css, ...inline].filter(({ part }) => !SCALE.includes(part))).toEqual([]);
  });

  it('NF-02: uses no text smaller than 11px', () => {
    const size = (value: string) => {
      const match = /(\d*\.?\d+)(px|rem|em)\b/.exec(resolveVars(value));
      if (!match) return Infinity;
      if (match[2] === 'px') return Number(match[1]);
      return Number(match[1]) * (match[2] === 'rem' ? 16 : 11);
    };
    const css = ALL_DECLARATIONS
      .filter(({ property, value }) => (property === 'font-size' || property === 'font') && size(value) < 11)
      .map(({ rule, value }) => `${rule.selector}: ${value}`);
    const inline = STYLE_PROPS
      .filter(({ name, value }) => name === 'fontSize' && (ts.isNumericLiteral(value)
        ? Number(value.text) < 11
        : size(value.getText()) < 11))
      .map(({ file, value }) => `${file}: ${value.getText()}`);
    expect([...css, ...inline]).toEqual([]);
  });

  it('NF-02: surface tokens are no more saturated than before', () => {
    const LIMITS = { '--studio-bg': 7, '--studio-surface': 10, '--studio-panel': 13, '--studio-panel-2': 17, '--studio-border': 22 };
    for (const [name, limit] of Object.entries(LIMITS)) {
      const value = token(name);
      expect(value, name).toMatch(/^#[0-9a-f]{6}$/i);
      const channels = [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16));
      expect(Math.max(...channels) - Math.min(...channels), name).toBeLessThanOrEqual(limit);
    }
  });

  it('NF-02: uses no decorative gradients, blur or glow', () => {
    // select のシェブロンは装飾ではないので、グラデーションでの描画を認める。
    // Scroll shadows signal overflow when the local cover layers scroll out of view.
    const scrollShadows = (rule: CssRule, property: string, value: string) =>
      (rule.selector === '.ex-dock-body' || rule.selector === '.inspector-scroll')
      && property === 'background-image'
      && /background-attachment:\s*local, local, scroll, scroll;/.test(rule.body)
      && splitTop(value, ',').length === 4
      && splitTop(value, ',').every((layer) => /^linear-gradient\(to (?:top|bottom), var\(--studio-scroll-[\w-]+\)(?: 8px)?, var\(--studio-scroll-[\w-]+\)\)$/.test(layer));
    const gradients = ALL_DECLARATIONS
      .filter(({ rule, value }) => /gradient\(/.test(value) && !/select|chevron/.test(rule.selector))
      .filter(({ rule, property, value }) => !property.includes('chevron') && !scrollShadows(rule, property, value))
      .map(({ rule, value }) => `${rule.selector}: ${value}`);
    expect(gradients).toEqual([]);
    expect(ALL_DECLARATIONS.filter(({ property, value }) =>
      /backdrop-filter|text-shadow/.test(property) && value !== 'none'
      || property === 'filter' && /blur|drop-shadow/.test(value)).map(({ rule }) => rule.selector)).toEqual([]);

    const floating = (rule: CssRule) => /\.menu-list|\.studio-toast|\.canvas-text-popover/.test(rule.selector)
      || (rule.selector.includes('.ex-dock') && /max-width/.test(rule.media));
    // ぼかし 0 の影は線・リングの描画(AC-08 の挿入線など)なので glow に数えない。
    const blurred = (value: string) => splitTop(resolveVars(value), ',').some((layer) => {
      const lengths = layer.replace(/(rgba?|hsla?|color-mix)\(.*\)|#[0-9a-f]+/gi, '')
        .split(/\s+/).filter((part) => /^-?\d*\.?\d+(px|em|rem)?$/.test(part));
      return lengths.length >= 3 && parseFloat(lengths[2]) > 0;
    });
    const shadows = ALL_DECLARATIONS
      .filter(({ rule, property, value }) => property === 'box-shadow' && blurred(value) && !floating(rule))
      .map(({ rule, value }) => `${rule.selector}: ${value}`);
    expect(shadows).toEqual([]);
    expect(STYLE_PROPS.filter(({ name }) => /^(boxShadow|textShadow|backdropFilter)$/.test(name))).toEqual([]);
  });
});

describe('NF-03 contrast (WCAG AA)', () => {
  it('NF-03: text tokens reach 4.5:1 on every surface they are used on', () => {
    const failures: string[] = [];
    for (const fg of ['--studio-text', '--studio-muted', '--studio-accent']) {
      for (const bg of ['--studio-panel', '--studio-panel-2', '--studio-surface', '--studio-active-bg']) {
        const ratio = contrast(token(fg), token(bg));
        if (ratio < 4.5) failures.push(`${fg} on ${bg} = ${ratio.toFixed(2)}`);
      }
    }
    expect(failures).toEqual([]);
    expect(Number(contrast(token('--studio-muted'), token('--studio-panel')).toFixed(2))).toBeGreaterThanOrEqual(6.44);
  });

  it('NF-03: on-accent text reaches 4.5:1 on the primary button', () => {
    host.innerHTML = `
      <header class="menubar"><button class="ex-btn primary ex-toggle">EX</button></header>
      <aside class="ex-dock"><div class="ex-card"><button class="ex-btn primary">実行</button></div></aside>`;
    for (const button of Array.from(host.querySelectorAll('button'))) {
      const style = computed(button);
      expect(contrast(resolveVars(style.color), resolveVars(style.background))).toBeGreaterThanOrEqual(4.5);
    }
    host.innerHTML = '';
  });

  it('NF-03: danger is used as text only where it reaches 4.5:1', async () => {
    expect(contrast(token('--studio-danger'), token('--studio-panel'))).toBeGreaterThanOrEqual(4.5);
    await mountApp();
    const places = ['.studio-shell', '.menubar', '.rightpanel', '.inspector-scroll > .panel', '.layers-dock'];
    const probes = places.map((selector) => {
      const parent = $(selector)!;
      expect(parent, selector).not.toBeNull();
      const el = parent.appendChild(document.createElement('div'));
      el.className = 'load-error';
      return { where: selector, el: el as HTMLElement };
    });
    const toasts = $('.studio-shell')!.appendChild(document.createElement('div'));
    toasts.className = 'studio-toasts';
    toasts.innerHTML = '<div class="studio-toast" data-tone="error" role="alert">x</div>';
    probes.push({ where: 'error toast', el: toasts.firstElementChild as HTMLElement });

    const danger = token('--studio-danger').toLowerCase();
    const failures: string[] = [];
    for (const { where, el } of probes) {
      let color = '';
      for (let n: Element | null = el; n && !color; n = n.parentElement) color = computed(n).color ?? '';
      if (resolveVars(color).toLowerCase() !== danger) continue;
      let background = '';
      for (let n: Element | null = el; n && !background; n = n.parentElement) {
        const value = resolveVars(computed(n).background ?? '');
        if (/^#[0-9a-f]{3,6}$/i.test(value)) background = value;
      }
      background ||= token('--studio-bg');
      const ratio = contrast(danger, background);
      if (ratio < 4.5) failures.push(`${where}: ${ratio.toFixed(2)} on ${background}`);
    }
    probes.forEach(({ el }) => el.remove());
    toasts.remove();
    expect(failures).toEqual([]);
  });

  it('NF-03: form control boundaries and focus rings reach 3:1', () => {
    for (const surface of ['--studio-panel', '--studio-panel-2']) {
      expect(contrast(token('--studio-control-border'), token(surface)), surface).toBeGreaterThanOrEqual(3);
    }
    host.innerHTML = `
      <aside class="rightpanel"><section class="panel">
        <select></select><input type="number"><input type="text"><input type="checkbox"><textarea></textarea>
      </section></aside>
      <aside class="ex-dock"><select></select><input type="number"><input type="text"><input type="checkbox"></aside>`;
    for (const control of Array.from(host.querySelectorAll('select, input, textarea'))) {
      expect(computed(control)['border-color'] ?? '', control.outerHTML).toContain('var(--studio-control-border)');
    }
    host.innerHTML = '';

    const rings = ALL_DECLARATIONS.filter(({ rule, property, value }) =>
      /:focus-(visible|within)|:has\([^)]*:focus/.test(rule.selector)
      && (property === 'outline' || property === 'outline-color') && !/^(none|0)$/.test(value));
    expect(rings.length).toBeGreaterThan(0);
    for (const { rule, value } of rings) {
      const color = /#[0-9a-f]{3,6}\b/i.exec(resolveVars(value))?.[0];
      expect(color, `${rule.selector}: ${value}`).toBeDefined();
      for (const surface of ['--studio-panel', '--studio-panel-2']) {
        expect(contrast(color!, token(surface)), `${rule.selector} on ${surface}`).toBeGreaterThanOrEqual(3);
      }
    }
  });
});

describe('NF-04 keyboard and semantics', () => {
  function accessibleName(el: Element): string {
    const text = (node: Element) => {
      const clone = node.cloneNode(true) as Element;
      clone.querySelectorAll('[aria-hidden="true"], input, select, textarea').forEach((n) => n.remove());
      return clone.textContent!.trim();
    };
    const aria = el.getAttribute('aria-label')?.trim();
    if (aria) return aria;
    const by = el.getAttribute('aria-labelledby');
    if (by) return by.split(/\s+/).map((id) => document.getElementById(id)?.textContent?.trim() ?? '').join(' ').trim();
    const labels = Array.from((el as HTMLInputElement).labels ?? []);
    if (el.tagName !== 'BUTTON' && labels.length) return labels.map(text).join(' ').trim();
    if (el.tagName === 'BUTTON' && text(el)) return text(el);
    return el.getAttribute('title')?.trim() || el.getAttribute('placeholder')?.trim() || '';
  }

  it('NF-04: every button, input, select and textarea in the app has an accessible name', async () => {
    richState();
    await mountApp();
    await until(() => expect($('.text-edit textarea')).not.toBeNull());
    const controls = Array.from(host.querySelectorAll('button, input:not([type="hidden"]), select, textarea'));
    expect(controls.length).toBeGreaterThan(50);
    expect($('.ex-dock')).toBeNull();
    const unnamed = controls.filter((el) => !accessibleName(el)).map((el) => el.outerHTML.slice(0, 120));
    expect(unnamed).toEqual([]);
  });

  it('NF-04: no rule removes the outline without a focus-visible replacement', () => {
    const removed = ALL_DECLARATIONS.filter(({ property, value }) =>
      /^outline(-style|-width)?$/.test(property) && /^(none|0|0px)( !important)?$/.test(value));
    const base = (selector: string) => selector.replace(/:(focus-visible|focus-within|focus)(?![-\w])/g, '').trim();
    const unreplaced = removed.filter(({ rule }) => !ALL_DECLARATIONS.some((d) =>
      d.rule.selector.includes(':focus-visible') && base(d.rule.selector) === base(rule.selector)
      && (d.property === 'outline' || d.property === 'box-shadow') && !/^(none|0)$/.test(d.value)))
      .map(({ rule }) => rule.selector);
    expect(unreplaced).toEqual([]);
    expect(STYLE_PROPS.filter(({ name, value }) => name === 'outline' && /^['"]?(none|0)['"]?$/.test(value.getText())))
      .toEqual([]);
  });

  it('NF-04: the viewport meta does not disable zoom', () => {
    const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
    const content = page.querySelector('meta[name="viewport"]')!.getAttribute('content')!;
    expect(content).toContain('width=device-width');
    expect(content).not.toMatch(/user-scalable\s*=\s*(no|0)/i);
    const maximum = /maximum-scale\s*=\s*([\d.]+)/i.exec(content);
    if (maximum) expect(Number(maximum[1])).toBeGreaterThanOrEqual(2);
  });
});

describe('NF-05 motion and reduced motion', () => {
  const ALLOWED = /^(none|transform|opacity|color|background-color|border-color|outline-color|fill|stroke)$/;
  const TIME = /^-?\d*\.?\d+m?s$/;
  const ms = (time: string) => parseFloat(time) * (time.endsWith('ms') ? 1 : 1000);
  const KEYWORD = /^(ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end|allow-discrete|normal|cubic-bezier\(.*\)|steps\(.*\))$/;
  const parts = (value: string) => splitTop(resolveVars(value).replace(/!important/g, ''), ',')
    .map((item) => splitTop(item.trim(), ' '));
  const transitions = () => ALL_DECLARATIONS.filter(({ rule, property }) =>
    /^transition(-property|-duration)?$/.test(property) && !/prefers-reduced-motion/.test(rule.media));

  it('NF-05: never uses transition all and animates only transform, opacity and colours', () => {
    const offenders: string[] = [];
    for (const { rule, property, value } of transitions()) {
      if (property === 'transition-duration' || value === 'none') continue;
      for (const tokens of parts(value)) {
        const name = tokens.find((t) => !TIME.test(t) && !KEYWORD.test(t)) ?? 'all';
        if (!ALLOWED.test(name)) offenders.push(`${rule.selector}: ${value}`);
      }
    }
    for (const { rule, property } of ALL_DECLARATIONS) {
      if (rule.selector === '@keyframes' && !ALLOWED.test(property)) offenders.push(`@keyframes ${property}`);
    }
    for (const { file, name, value } of STYLE_PROPS) {
      if (name === 'transition' && /\ball\b|width|height|top|left|margin|padding/.test(value.getText())) {
        offenders.push(`${file}: ${value.getText()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('NF-05: keeps control transitions within 200ms', () => {
    const offenders: string[] = [];
    const timed = ALL_DECLARATIONS.filter(({ rule, property }) =>
      /^(transition|animation)(-duration)?$/.test(property) && !/prefers-reduced-motion/.test(rule.media));
    expect(timed.length).toBeGreaterThan(0);
    for (const { rule, value } of timed) {
      const limit = /summary|chevron/.test(rule.selector) ? 150 : /\.tool\b/.test(rule.selector) ? 120 : 200;
      for (const tokens of parts(value)) {
        const times = tokens.filter((t) => TIME.test(t)).map(ms);
        if (times.some((t) => t > limit)) offenders.push(`${rule.selector} (${limit}ms): ${value}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('NF-05: disables every transition and animation under prefers-reduced-motion', () => {
    const reduced = RULES.filter((r) => /prefers-reduced-motion\s*:\s*reduce/.test(r.media));
    for (const selector of ['*', '*::before', '*::after']) {
      const style = Object.fromEntries(reduced.filter((r) => r.selector === selector).flatMap((r) => declarations(r.body)));
      const off = (kind: 'transition' | 'animation') => {
        const short = style[kind]?.replace(/\s*!important/, '');
        const duration = style[`${kind}-duration`]?.replace(/\s*!important/, '');
        return short === 'none' || (duration !== undefined && TIME.test(duration) && ms(duration) <= 1);
      };
      expect(off('transition'), `${selector} transition`).toBe(true);
      expect(off('animation'), `${selector} animation`).toBe(true);
    }
  });

  it('NF-05: declares no infinite animation', async () => {
    expect(ALL_DECLARATIONS.filter(({ property, value }) => property.startsWith('animation') && /\binfinite\b/.test(value))
      .map(({ rule }) => rule.selector)).toEqual([]);
    for (const file of CHROME_SOURCES) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/repeatCount|\binfinite['"`;]/);
    }
    useStore.getState().setTool('gradient');
    await mountApp();
    pointer('pointerdown', 10, 10, $('.paint-canvas')!);
    pointer('pointermove', 80, 60, $('.paint-canvas')!);
    await until(() => expect($('svg.stage-drag-overlay')).not.toBeNull());
    const guide = $('svg.stage-drag-overlay')!;
    expect(guide.querySelector('animate, animateTransform, animateMotion, set')).toBeNull();
    for (const el of [guide, ...Array.from(guide.querySelectorAll('*'))]) {
      expect(computed(el).animation ?? 'none').toBe('none');
      expect((el as SVGElement).style.animation).toBe('');
    }
    pointer('pointercancel', 80, 60, $('.paint-canvas')!);
  });
});

describe('NF-06 no re-render during strokes', () => {
  const stroke = {
    begin: () => act(() => useStore.getState().beginStroke({ x: 8, y: 8, pressure: 1, t: 0 })),
    extend: () => {
      act(() => useStore.getState().extendStroke({ x: 30, y: 8, pressure: 1, t: 10 }));
      act(() => useStore.getState().extendStroke({ x: 60, y: 8, pressure: 1, t: 20 }));
    },
    end: () => act(() => useStore.getState().endStroke()),
  };

  it('NF-06: App does not commit while a stroke is extended', async () => {
    await mountApp();
    stroke.begin();
    expect(useStore.getState().isStroking).toBe(true);
    const before = probe.commits;
    stroke.extend();
    await flush(30);
    expect(probe.commits - before).toBe(0);
    stroke.end();
    const after = probe.commits;
    act(() => useStore.getState().setTool('eraser'));
    expect(probe.commits).toBeGreaterThan(after);
  });

  it('NF-06: the toast host, status bar additions and layer rows do not commit on pointermove or extendStroke', async () => {
    probe.stubCanvas = true;
    let commits = 0;
    await mountApp((node) => createElement(Profiler, { id: 'tree', onRender: () => { commits += 1; } }, node));
    expect($('.paint-canvas')).toBeNull();
    expect($('.studio-toasts')).not.toBeNull();
    expect($('.status-left .status-hint')).not.toBeNull();
    expect($('.layers-dock li button.name')).not.toBeNull();

    const path = resolvePath('src/ui/studio-notify.ts');
    const { notifyStudio } = (await import(/* @vite-ignore */ path)) as { notifyStudio: (m: string, t: string) => void };
    act(() => notifyStudio('計測中', 'error'));
    await act(() => vi.dynamicImportSettled());
    expect($('.studio-toast')).not.toBeNull();
    await flush(50);
    stroke.begin();
    await flush(30);

    const before = commits;
    const targets = [$('.stage')!, $('.layers-dock li')!, $('.layers-dock li button.name')!, $('.studio-toast')!,
      $('.statusbar')!, document.body];
    targets.forEach((target, i) => pointer('pointermove', 10 + i, 20 + i, target));
    stroke.extend();
    await flush(30);
    expect(commits - before).toBe(0);
    stroke.end();
    const after = commits;
    act(() => useStore.getState().setTool('eraser'));
    expect(commits).toBeGreaterThan(after);
  });
});

describe('NF-08 wording', () => {
  it('NF-08: user-visible strings contain no em dash', () => {
    const offenders: string[] = [];
    for (const file of CHROME_SOURCES) {
      const tree = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      // AST の文字列と JSX テキストだけを見る(コメントは利用者に見えない)。
      const visit = (node: ts.Node) => {
        const text = ts.isStringLiteralLike(node) || ts.isJsxText(node)
          || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)
          ? node.text : '';
        if (/[—―]|&mdash;/.test(text)) {
          offenders.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(tree);
    }
    const page = readFileSync('index.html', 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    if (/[—―]|&mdash;/.test(page)) offenders.push('index.html');
    expect(offenders).toEqual([]);
  });

  it('NF-08: the app shows no raw enum identifiers or English placeholder titles', async () => {
    richState();
    await mountApp();
    await until(() => expect($('details.color-grading select')).not.toBeNull());
    const RAW = new Set<string>([
      ...BLEND_MODES,
      'raster', 'group', 'adjustment', 'MASK',
      'brightness-contrast', 'invert', 'grayscale', 'hue-saturation', 'levels', 'tone-curve', 'gradient-map',
      'warm', 'cool', 'sepia', 'contrastS', 'monochrome',
    ]);
    const offenders = new Set<string>();
    const check = (value: string, where: string) => {
      const text = value.trim();
      if (RAW.has(text) || /^swatch \d+$/i.test(text)) offenders.add(`${where}: ${text}`);
    };
    for (const el of Array.from(host.querySelectorAll('*'))) {
      for (const node of Array.from(el.childNodes)) {
        if (node.nodeType === Node.TEXT_NODE) check(node.textContent ?? '', el.tagName.toLowerCase());
      }
      for (const name of ['title', 'aria-label', 'placeholder', 'alt']) {
        const value = el.getAttribute(name);
        if (value) check(value, name);
      }
    }
    expect([...offenders]).toEqual([]);
  });
});
