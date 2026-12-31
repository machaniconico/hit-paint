import React from 'react';
import ReactDOM from 'react-dom/client';
import { LazyPart } from './ui/LazyPart';
import './styles/app.css';

type BootstrapLoader = () => Promise<Pick<typeof import('./browser-bootstrap'), 'installBrowserCapabilities'>>;
type AppLoader = () => Promise<Pick<typeof import('./App'), 'App'>>;

export function createLoadAppModule(
  loadBootstrap: BootstrapLoader = () => import('./browser-bootstrap'),
  loadApp: AppLoader = () => import('./App'),
) {
  let installed = false;
  return async function loadAppModule() {
    const [bootstrap, app] = await Promise.all([loadBootstrap(), loadApp()]);
    if (!installed) {
      bootstrap.installBrowserCapabilities();
      installed = true;
    }
    return { default: app.App };
  };
}

export function createLazyApp(loadModule = createLoadAppModule()) {
  return React.lazy(loadModule);
}

const LazyApp = createLazyApp();

export function renderApp(root: HTMLElement) {
  return ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <LazyPart fallback={<div className="app" role="status" aria-label="HIT Paint を読み込み中" />}>
        <LazyApp />
      </LazyPart>
    </React.StrictMode>,
  );
}

if (typeof document !== 'undefined') {
  const root = document.getElementById('root');
  if (root) renderApp(root);
}
