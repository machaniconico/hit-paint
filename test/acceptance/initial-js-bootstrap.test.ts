import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

import { createLazyApp, createLoadAppModule } from '../../src/main';
import { LazyPart } from '../../src/ui/LazyPart';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type BootstrapModule = Pick<typeof import('../../src/browser-bootstrap'), 'installBrowserCapabilities'>;
type AppModule = Pick<typeof import('../../src/App'), 'App'>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function FakeApp() {
  return createElement('div', { 'data-testid': 'fake-app' }, 'app');
}

describe('initial JS bootstrap', () => {
  it('installs capabilities before rendering App after both modules load in parallel', async () => {
    const events: string[] = [];
    const install = vi.fn(() => { events.push('install'); });
    function RenderingApp() {
      events.push('render');
      return createElement('div', { 'data-testid': 'fake-app' }, 'app');
    }
    const bootstrap = deferred<BootstrapModule>();
    const app = deferred<AppModule>();
    const loadBootstrap = vi.fn(() => bootstrap.promise);
    const loadApp = vi.fn(() => app.promise);
    const LazyApp = createLazyApp(createLoadAppModule(loadBootstrap, loadApp));

    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(LazyPart, {
            fallback: createElement('div', { role: 'status', 'aria-label': 'HIT Paint を読み込み中' }),
            children: createElement(LazyApp),
          }),
        );
      });

      expect(loadBootstrap).toHaveBeenCalledTimes(1);
      expect(loadApp).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[role="status"]')).not.toBeNull();
      expect(install).not.toHaveBeenCalled();

      await act(async () => {
        app.resolve({ App: RenderingApp });
        await Promise.resolve();
      });
      expect(install).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      expect(host.querySelector('[data-testid="fake-app"]')).toBeNull();

      await act(async () => {
        bootstrap.resolve({ installBrowserCapabilities: install });
        await Promise.resolve();
      });

      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="fake-app"]')).not.toBeNull();
      });
      expect(install).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['install', 'render']);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('calls installBrowserCapabilities at most once across repeated or concurrent calls', async () => {
    const install = vi.fn();
    const loadBootstrap = vi.fn(async () => ({ installBrowserCapabilities: install }));
    const loadApp = vi.fn(async () => ({ App: FakeApp }));
    const load = createLoadAppModule(loadBootstrap, loadApp);

    const [first, second] = await Promise.all([load(), load()]);
    expect(first.default).toBe(FakeApp);
    expect(second.default).toBe(FakeApp);
    expect(install).toHaveBeenCalledTimes(1);

    const third = await load();
    expect(third.default).toBe(FakeApp);
    expect(install).toHaveBeenCalledTimes(1);
  });

  it('does not mark capabilities installed when either import fails and retries cleanly', async () => {
    const install = vi.fn();
    const appError = new Error('app chunk failed');
    let appAttempts = 0;
    const load = createLoadAppModule(
      async () => ({ installBrowserCapabilities: install }),
      async () => {
        appAttempts += 1;
        if (appAttempts === 1) throw appError;
        return { App: FakeApp };
      },
    );

    await expect(load()).rejects.toBe(appError);
    expect(install).not.toHaveBeenCalled();

    const result = await load();
    expect(result.default).toBe(FakeApp);
    expect(install).toHaveBeenCalledTimes(1);

    const bootstrapError = new Error('bootstrap chunk failed');
    let bootstrapAttempts = 0;
    const installAfterBootstrapFailure = vi.fn();
    const loadBootstrapFirst = createLoadAppModule(
      async () => {
        bootstrapAttempts += 1;
        if (bootstrapAttempts === 1) throw bootstrapError;
        return { installBrowserCapabilities: installAfterBootstrapFailure };
      },
      async () => ({ App: FakeApp }),
    );

    await expect(loadBootstrapFirst()).rejects.toBe(bootstrapError);
    expect(installAfterBootstrapFailure).not.toHaveBeenCalled();

    const recovered = await loadBootstrapFirst();
    expect(recovered.default).toBe(FakeApp);
    expect(installAfterBootstrapFailure).toHaveBeenCalledTimes(1);
  });

  it('renders the role="alert" fallback when the lazy import rejects without unhandled rejections', async () => {
    const install = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onNodeUnhandled = (reason: unknown) => { unhandled.push(reason); };
    const onWindowUnhandled = (event: PromiseRejectionEvent) => {
      unhandled.push(event.reason);
      event.preventDefault();
    };
    process.on('unhandledRejection', onNodeUnhandled);
    window.addEventListener('unhandledrejection', onWindowUnhandled);

    const LazyApp = createLazyApp(createLoadAppModule(
      async () => ({ installBrowserCapabilities: install }),
      async () => { throw new Error('app chunk failed'); },
    ));
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(LazyPart, {
            fallback: createElement('div', { role: 'status', 'aria-label': 'HIT Paint を読み込み中' }),
            children: createElement(LazyApp),
          }),
        );
      });

      await vi.waitFor(async () => {
        await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });
        const alert = host.querySelector('.load-error[role="alert"]');
        expect(alert).not.toBeNull();
        expect(alert?.textContent).toContain('読込に失敗しました');
      });
      await act(async () => { await Promise.resolve(); });

      expect(install).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      await act(async () => root.unmount());
      process.off('unhandledRejection', onNodeUnhandled);
      window.removeEventListener('unhandledrejection', onWindowUnhandled);
      host.remove();
      consoleError.mockRestore();
    }
  });

  it('does not statically import App, browser-bootstrap, or state/store from main.tsx', () => {
    const sourceText = readFileSync(new URL('../../src/main.tsx', import.meta.url), 'utf8');
    const source = ts.createSourceFile('src/main.tsx', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const staticImports: string[] = [];
    const dynamicImports: string[] = [];

    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        staticImports.push(node.moduleSpecifier.text);
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const argument = node.arguments[0];
        if (argument && ts.isStringLiteralLike(argument)) dynamicImports.push(argument.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    expect(staticImports).toContain('./styles/app.css');
    expect(staticImports).toContain('./ui/LazyPart');
    expect(staticImports).not.toContain('./App');
    expect(staticImports).not.toContain('./browser-bootstrap');
    expect(staticImports).not.toContain('./state/store');
    expect(staticImports.filter((specifier) => specifier.startsWith('./state/'))).toEqual([]);
    expect(dynamicImports).toContain('./App');
    expect(dynamicImports).toContain('./browser-bootstrap');
  });
});
