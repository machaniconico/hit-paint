import { LazyPart } from './LazyPart';
import { lazy, useEffect, useRef, useState } from 'react';
import { useStore } from '../state/store';
import { DISARM_PAGE_DELETE_EVENT } from './StudioShell';
import { isEscapeHandled } from './menu-popover';
import { UiIcon } from './UiIcon';

const SelectionOptionsBar = lazy(() => import('./SelectionOptionsBar'));

const ARM_GUARD_MS = 400;
const ARM_LIMIT_MS = 3000;

export function PageBar() {
  const showOptions = useStore(s => s.quickMaskMode || s.tool.startsWith('select-')
    || s.tool === 'magic-wand' || s.tool === 'quick-select');
  return (
    <div className="workspace-strip">
      <Pages />
      {showOptions && <LazyPart><SelectionOptionsBar /></LazyPart>}
    </div>
  );
}

function Pages() {
  const project = useStore((state) => state.project);
  const { addPage, selectPage, movePage, removePage } = useStore.getState();
  const activeButton = useRef<HTMLButtonElement>(null);
  const activeIndex = project.pages.findIndex((page) => page.id === project.activePageId);
  const [armed, setArmed] = useState(false);
  const armedAt = useRef(0);
  const armTimer = useRef<number>();

  useEffect(() => {
    activeButton.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [project.activePageId, activeIndex]);

  const disarm = () => {
    window.clearTimeout(armTimer.current);
    setArmed(false);
  };
  useEffect(() => {
    disarm();
    return () => window.clearTimeout(armTimer.current);
  }, [project.activePageId]);

  // 武装中の Escape(フォーカス位置は問わない)は StudioShell の集約ハンドラが優先順を判定し、この通知で解除する。
  useEffect(() => {
    const onDisarm = () => {
      window.clearTimeout(armTimer.current);
      setArmed(false);
    };
    window.addEventListener(DISARM_PAGE_DELETE_EVENT, onDisarm);
    return () => window.removeEventListener(DISARM_PAGE_DELETE_EVENT, onDisarm);
  }, []);

  const deleteActive = () => {
    if (!armed) {
      armedAt.current = Date.now();
      setArmed(true);
      armTimer.current = window.setTimeout(disarm, ARM_LIMIT_MS);
      return;
    }
    const elapsed = Date.now() - armedAt.current;
    if (elapsed < ARM_GUARD_MS) return;
    // 武装から 3 秒を過ぎた押下は削除せず武装解除する(タイマーが遅れても誤削除しない)。
    disarm();
    if (elapsed > ARM_LIMIT_MS) return;
    removePage(project.activePageId);
  };

  return (
    <nav className="page-bar" aria-label="作品のページ">
      <span className="page-book-name" title={project.name}>{project.name}</span>
      <ul className="page-tabs">
        {project.pages.map((page, index) => {
          const isActive = page.id === project.activePageId;
          const pageName = page.name === '無題' ? '' : page.name;
          return (
            <li key={page.id}>
              <button
                type="button"
                ref={isActive ? activeButton : undefined}
                aria-label={[`ページ ${index + 1}`, pageName].filter(Boolean).join(' ')}
                aria-current={isActive ? 'page' : undefined}
                title={pageName || undefined}
                onClick={() => selectPage(page.id)}
              >
                <span className="page-number">{index + 1}</span>
                {pageName && <span className="page-name">{pageName}</span>}
              </button>
            </li>
          );
        })}
      </ul>
      <div className="page-actions">
        <button type="button" aria-label="ページ追加" title="ページ追加" onClick={() => addPage()}>
          <UiIcon name="plus" />
        </button>
        <button type="button" aria-label="前へ移動" title="前へ移動" disabled={activeIndex <= 0}
          onClick={() => movePage(activeIndex, activeIndex - 1)}>
          <UiIcon name="prev" />
        </button>
        <button type="button" aria-label="後ろへ移動" title="後ろへ移動"
          disabled={activeIndex >= project.pages.length - 1}
          onClick={() => movePage(activeIndex, activeIndex + 1)}>
          <UiIcon name="next" />
        </button>
        <button
          type="button"
          className="page-delete"
          aria-label={armed ? 'ページ削除を確定' : 'ページ削除'}
          title={armed ? 'もう一度押すと削除します' : 'ページ削除'}
          data-armed={armed ? 'true' : undefined}
          disabled={project.pages.length <= 1}
          onClick={deleteActive}
          onBlur={disarm}
          onKeyDown={(event) => {
            // IME 変換中の Escape は変換の取り消しなので武装解除しない。
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            // 押しっぱなしのキーリピートで確定(2 回目の押下扱い)させない。
            if ((event.key === 'Enter' || event.key === ' ') && event.repeat) {
              event.preventDefault();
              return;
            }
            // 開いているメニューが先に Escape を処理した時は武装を残す(2 回目の Escape で解除)。
            if (event.key === 'Escape' && !isEscapeHandled(event.nativeEvent)) disarm();
          }}
        >
          {armed ? '削除？' : <UiIcon name="trash" />}
        </button>
      </div>
    </nav>
  );
}
