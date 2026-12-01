import { useEffect, useRef } from 'react';
import { downloadBlob } from '../io/files';
import { useStore } from '../state/store';

export function PageBar() {
  const project = useStore((state) => state.project);
  const { addPage, selectPage, movePage, removePage, saveBookJson, loadBookJsonAsync } = useStore.getState();
  const activeButton = useRef<HTMLButtonElement>(null);
  const activeIndex = project.pages.findIndex((page) => page.id === project.activePageId);
  const activePage = project.pages[activeIndex];

  useEffect(() => {
    activeButton.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [project.activePageId, activeIndex]);

  const saveBook = () => {
    try {
      const blob = new Blob([saveBookJson()], { type: 'application/json' });
      downloadBlob(blob, `${project.name}.hitpaint-book.json`);
    } catch (error) {
      window.alert(`作品を保存できませんでした。\n${String(error)}`);
    }
  };

  const openBook = async (file: File) => {
    try {
      await loadBookJsonAsync(file.text());
    } catch (error) {
      window.alert(`作品を読み込めませんでした。\n${String(error)}`);
    }
  };

  const deleteActive = () => {
    if (window.confirm(`「${activePage.name}」を削除しますか？`)) removePage(activePage.id);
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
        <button type="button" onClick={() => addPage()}>ページ追加</button>
        <button type="button" disabled={activeIndex <= 0} onClick={() => movePage(activeIndex, activeIndex - 1)}>
          前へ移動
        </button>
        <button
          type="button"
          disabled={activeIndex >= project.pages.length - 1}
          onClick={() => movePage(activeIndex, activeIndex + 1)}
        >
          後ろへ移動
        </button>
        <button type="button" disabled={project.pages.length <= 1} onClick={deleteActive}>ページ削除</button>
      </div>
      <div className="page-files">
        <button type="button" onClick={saveBook}>作品保存</button>
        <label className="page-file-input">
          作品を開く
          <input
            type="file"
            aria-label="作品を開く"
            accept=".json,application/json"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void openBook(file);
            }}
          />
        </label>
      </div>
    </nav>
  );
}
