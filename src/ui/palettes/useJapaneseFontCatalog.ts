import { useSyncExternalStore } from 'react';
import { DEFAULT_JAPANESE_MANGA_FONTS, mergeFontFamilies } from '../../platform/browser/font-family-css';

const loadCatalog = () => import('../../platform/browser/font-catalog');
type Catalog = Awaited<ReturnType<typeof loadCatalog>>;
const listeners = new Set<() => void>();
let catalog: Catalog | undefined;
let system = DEFAULT_JAPANESE_MANGA_FONTS;
let loading = false;
let message = '';
let connecting = false;

function snapshot() {
  const custom = catalog?.getCustomFonts().map(face => face.family) ?? [];
  const available = mergeFontFamilies(system, custom);
  return { catalog, custom, available, system: available.slice(custom.length), loading, message };
}
let current = snapshot();
export const fontOptions = () => current;

function publish() {
  current = snapshot();
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!catalog && !connecting) {
    connecting = true;
    void loadCatalog().then(module => {
      catalog = module;
      module.subscribeCustomFonts(publish);
    }, () => {
      message = '書体管理を読み込めませんでした。書体取得で再試行してください。';
    }).finally(() => {
      connecting = false;
      publish();
    });
  }
  return () => { listeners.delete(listener); };
}

export async function refreshSystemFonts(load = loadCatalog) {
  if (loading) return;
  loading = true;
  message = '書体を取得中…';
  publish();
  try {
    const module = await load();
    if (!catalog) {
      catalog = module;
      module.subscribeCustomFonts(publish);
    }
    system = await module.listJapaneseSystemFonts();
    message = system.join('\n') === DEFAULT_JAPANESE_MANGA_FONTS.join('\n')
      ? '端末の書体を取得できないため、標準の一覧を表示しています。'
      : `端末の書体を${system.length}件取得しました。`;
  } catch {
    message = '書体を取得できませんでした。再試行してください。';
  } finally {
    loading = false;
    publish();
  }
}

const inactive = () => () => {};
export function useJapaneseFontCatalog(enabled = true) {
  return useSyncExternalStore(enabled ? subscribe : inactive, fontOptions, fontOptions);
}
