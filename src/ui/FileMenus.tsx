/**
 * メニューバーの 6 メニュー(ファイル / 編集 / レイヤー / 選択範囲 / 表示 / ウィンドウ)。
 * ネイティブ <details> のポップオーバー。保存・書き出し処理ごと React.lazy で読み込む。
 */
import { ModifyDialog, modifiers, runCommand, type Modify } from './selection-modify';
import { lazy, useEffect, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useStore } from '../state/store';
import { exportPNG } from '../io/png';
import { commitDocumentSave, documentSaveSnapshot } from './document-dirty';
import { downloadBlob, pickFile } from '../io/files';
import { hexToRgba } from '../color/color';
import type { PaintDocument } from '../types';
import { notifyStudio } from './studio-notify';
import { UiIcon } from './UiIcon';
import { isModalOpen } from './menu-popover';
import { isGraphKeyboardEvent } from './graph-keyboard-scope';
import { LazyPart } from './LazyPart';
import { addBesideActive } from './add-beside-active';
import { undoRedoWithOrder } from './layer-groups';
import {
  canConvertLayer, captureConvertTarget, convertDirection, convertTargetProblem, type ConvertTarget,
} from './layer-convert-kind';
import { viewAroundCenter } from './StatusBar';
import { useExDock, useHandedLayout } from './StudioShell';
import { resetAllPanelWidths } from './panel-widths';
import type { RecentFileEntry } from './desktop-session';

const SoftProofDialog = lazy(() => import('./SoftProofDialog').then(m => ({ default: m.SoftProofDialog })));
const NewDocumentDialog = lazy(() => import('./NewDocumentDialog'));
const LayerConvertDialog = lazy(() => import('./LayerConvertDialog'));

let psdModule: typeof import('../io/psd') | null = null;

async function openFile(): Promise<void> {
  try {
    const pendingImport = pickFile('.hitbook,.hitproj,.json,.psd,.clip,.png,.jpg,.jpeg,.webp,.gif,image/*').then(async (picked) => {
      if (!picked) return null;
      const [{ decodeFile }, session] = await Promise.all([import('./decode-file'), import('./desktop-session')]);
      return { result: await decodeFile(picked), name: picked.name, session };
    });
    const applied = await useStore.getState().loadDocumentAsync(
      pendingImport.then((opened) => opened ? opened.session.documentFromDecode(opened.result) : null),
    );
    if (!applied) return;
    const opened = await pendingImport;
    if (!opened) return;
    const { name, result, session } = opened;
    session.clearCurrentFile();
    session.recordRecentFile({ name, format: session.extensionOf(name), openedAt: Date.now() });
    if (result.warnings.length) {
      notifyStudio('読み込み時の注意:\n' + result.warnings.join('\n'), 'warn');
    }
  } catch (err) {
    notifyStudio('読み込みに失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
  }
}

async function overwriteSave(): Promise<void> {
  try {
    const { saveCurrentDocumentOverwrite } = await import('./desktop-session');
    await saveCurrentDocumentOverwrite();
  } catch (err) {
    notifyStudio('上書き保存に失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
  }
}

function snapshotDocForPsd(doc: ReturnType<typeof useStore.getState>['doc']) {
  return {
    ...doc,
    layers: doc.layers.map((layer) => ({
      ...layer,
      pixels: layer.pixels?.slice(),
      mask: layer.mask?.slice(),
    })),
  };
}

const savePSD = async () => {
  try {
    const doc = useStore.getState().doc;
    const name = doc.name;
    if (psdModule) {
      const buf = psdModule.exportPSD(doc);
      downloadBlob(new Blob([buf], { type: 'image/vnd.adobe.photoshop' }), `${name}.psd`);
      return;
    }
    // モジュール未読込時は await の間に別のストロークが乗らないよう、
    // import 前にクリック時点の pixels/mask をコピーしてから書き出す。
    const snapshot = snapshotDocForPsd(doc);
    psdModule = await import('../io/psd');
    const buf = psdModule.exportPSD(snapshot);
    downloadBlob(new Blob([buf], { type: 'image/vnd.adobe.photoshop' }), `${name}.psd`);
  } catch (err) {
    notifyStudio('PSD保存に失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
  }
};

const saveCmykPSD = async () => {
  try {
    const { doc, softProof } = useStore.getState();
    const snapshot = snapshotDocForPsd(doc);
    const { exportDocumentAsCmykPSD } = await import('../io/psd');
    const { buffer } = exportDocumentAsCmykPSD(snapshot, { dpi: doc.dpi, profile: softProof.profileId });
    downloadBlob(new Blob([buffer], { type: 'image/vnd.adobe.photoshop' }), `${doc.name}-cmyk.psd`);
  } catch (err) {
    notifyStudio('CMYK PSD 書き出しに失敗しました: ' + String(err), 'error');
  }
};

const saveCLIP = async () => {
  try {
    const doc = useStore.getState().doc;
    const name = doc.name;
    const { exportCLIP } = await import('../io/clip');
    const buf = await exportCLIP(doc);
    downloadBlob(new Blob([buf], { type: 'application/octet-stream' }), `${name}.clip`);
  } catch (err) {
    notifyStudio('CLIP保存に失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
  }
};

const exportPng = async () => {
  try {
    const { doc } = useStore.getState();
    downloadBlob(await exportPNG(doc), `${doc.name}.png`);
  } catch (err) {
    notifyStudio('PNG書き出しに失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
  }
};

const exportSvg = async () => {
  try {
    // 非アクティブなベクターレイヤーにも入り抜きの輪郭を適用する。
    await import('../vector/pressure-vector');
    const s = useStore.getState();
    downloadBlob(new Blob([s.exportSvg()], { type: 'image/svg+xml' }), `${s.doc.name}.svg`);
  } catch (err) {
    notifyStudio('SVG書き出しに失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
  }
};

const saveProjectJson = () => {
  try {
    const s = useStore.getState();
    downloadBlob(new Blob([s.saveProjectJson()], { type: 'application/json' }), `${s.doc.name}.hitpaint.json`);
  } catch (err) {
    notifyStudio('プロジェクト保存に失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
  }
};

const saveBook = () => {
  const s = useStore.getState();
  try {
    const snapshot = documentSaveSnapshot(s);
    downloadBlob(new Blob([s.saveBookJson()], { type: 'application/json' }), `${s.project.name}.hitpaint-book.json`);
    commitDocumentSave(snapshot);
  } catch (error) {
    notifyStudio(`作品を保存できませんでした。\n${String(error)}`, 'error');
  }
};

const openBook = async (file: File | undefined) => {
  if (!file) return;
  try {
    const pending = Promise.all([file.text(), import('./desktop-session')]);
    if (await useStore.getState().loadBookJsonAsync(pending.then(([json]) => json))) {
      const [, session] = await pending;
      session.clearCurrentFile();
    }
  } catch (error) {
    notifyStudio(`作品を読み込めませんでした。\n${String(error)}`, 'error');
  }
};

/**
 * 下のレイヤーへ焼き込めるか。mergeDown は配列の 1 つ下へ画素を合成するだけなので、
 * 結果が画面と食い違う・失われる組み合わせ(非表示 / ロック / クリッピング / 別フォルダ /
 * 下が画素以外の実体を持つレイヤー)は実行させない。
 */
function canMergeDown(doc: PaintDocument): boolean {
  const i = doc.layers.findIndex((l) => l.id === doc.activeLayerId);
  const top = doc.layers[i];
  const bottom = doc.layers[i - 1];
  if (!top?.pixels || !bottom?.pixels) return false;
  if (bottom.kind !== 'raster' || top.kind === 'group' || top.kind === 'adjustment') return false;
  // 編集可能な raster は実体から画素を再生成するので、焼き込んだ分が消える。
  if (bottom.textData || bottom.vectorData || bottom.shapeData || bottom.balloonData) return false;
  if (!top.visible || !bottom.visible || top.locked || bottom.locked || top.clipping) return false;
  // 上の合成モードは結合後に失われる。下の透明部分では背景との合成結果が変わるので normal のみ許す。
  if (top.blendMode !== 'normal') return false;
  // 下の不透明度・合成モード・マスク・クリッピングは焼き込んだ上の画素にもかかり、見た目が変わる。
  if (bottom.opacity < 1 || bottom.blendMode !== 'normal' || bottom.mask || bottom.clipping) return false;
  // 上へクリッピングしているレイヤーは、結合で土台の形が変わる。
  if (doc.layers[i + 1]?.clipping) return false;
  if (doc.layers.some((g) => g.kind === 'group'
    && Boolean(g.children?.includes(top.id)) !== Boolean(g.children?.includes(bottom.id)))) return false;
  // フォルダー内は children の順(index 0 = 最下)で合成される。そこでも bottom が top の直下でなければ不可。
  return doc.layers.every((g) => {
    const children = g.kind === 'group' ? g.children ?? [] : [];
    const at = children.indexOf(top.id);
    return at < 0 || children[at - 1] === bottom.id;
  });
}

/** 元のベクターレイヤーを残したまま、直上にラスター化した複製を作る。 */
const rasterizeActive = async () => {
  const state = useStore.getState();
  const target = captureConvertTarget(state, state.doc.activeLayerId);
  if (!target) return;
  try {
    const { rasterizeLayer } = await import('./layer-convert-apply');
    // 読み込みを待つ間に文書・ページ・フレーム・元レイヤーが変わったら何もしない。
    if (convertTargetProblem(target, useStore.getState())) return;
    rasterizeLayer(target.layer.id, true);
    notifyStudio('ラスターレイヤーを作成しました');
  } catch (err) {
    notifyStudio('ラスタライズに失敗しました: ' + (err instanceof Error ? err.message : String(err)), 'error');
  }
};

const resetColors = () => {
  const s = useStore.getState();
  s.setPrimary(hexToRgba('#000000'));
  s.setSecondary(hexToRgba('#ffffff'));
};

const ZOOM_STEP = 1.25;
const zoomBy = (factor: number) => viewAroundCenter({ zoom: useStore.getState().viewport.zoom * factor });

let openSeq = 0;
const openMenus = () => document.querySelectorAll<HTMLDetailsElement>('.menu-popover[open]');

/** 開いたメニュー内の ↑↓ / Home / End。無効な項目は飛ばし、端で折り返す。 */
function moveMenuFocus(e: KeyboardEvent<HTMLDetailsElement>) {
  if (!e.currentTarget.open || e.altKey || e.ctrlKey || e.metaKey) return;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(
    '.modify-menu > summary, .menu-list button:not(:disabled), .menu-list input:not(:disabled)',
  )).filter(item => !item.closest('.modify-menu:not([open])') || item.tagName === 'SUMMARY');
  if (!items.length) return;
  e.preventDefault();
  const at = items.indexOf(document.activeElement as HTMLElement);
  let next: number;
  if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = items.length - 1;
  else if (e.key === 'ArrowDown') next = (at + 1) % items.length;
  else next = at <= 0 ? items.length - 1 : at - 1;
  items[next].focus();
}

function Menu({ label, onClose, onOpen, children }: {
  label: string; onClose?: () => void; onOpen?: () => void; children: ReactNode;
}) {
  return (
    <details
      className="menu-popover"
      onToggle={(e) => {
        const self = e.currentTarget;
        if (!self.open) return onClose?.();
        // Escape で最後に開いた 1 つだけ閉じられるよう、開いた順を記録する。
        self.dataset.openSeq = String(++openSeq);
        openMenus().forEach((other) => { if (other !== self) other.open = false; });
        onOpen?.();
      }}
      onClick={(e) => {
        if (!(e.target as Element).closest('button')) return;
        e.currentTarget.open = false;
        // 閉じると実行したボタンが非表示になるので、フォーカスを summary へ戻す。
        e.currentTarget.querySelector('summary')!.focus();
      }}
      onKeyDown={moveMenuFocus}
    >
      <summary>{label} <UiIcon name="chevron" /></summary>
      <div className="menu-list">{children}</div>
    </details>
  );
}

type ItemProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'type'> & {
  label: string;
  /** ショートカット表記。 */
  kbd?: string;
  /** 指定すると左にチェック欄を確保する(同じメニュー内の行頭を揃えるため、非チェック項目は null)。 */
  checked?: boolean | null;
};

function Item({ label, kbd, checked, ...props }: ItemProps) {
  return (
    <button type="button" aria-pressed={checked ?? undefined} {...props}>
      {checked !== undefined && <span className="menu-check">{checked && <UiIcon name="check" />}</span>}
      <span className="menu-label">{label}</span>
      {kbd && <kbd className="menu-kbd" aria-hidden="true">{kbd}</kbd>}
    </button>
  );
}

const Sep = () => <hr className="menu-sep" />;

function FileMenu({ onNew, onOpenFile }: { onNew: () => void; onOpenFile?: () => void }) {
  const [recent, setRecent] = useState<RecentFileEntry[]>([]);
  const refreshRecent = async () => {
    try {
      const { getRecentFiles } = await import('./desktop-session');
      setRecent(getRecentFiles());
    } catch {
      setRecent([]);
    }
  };
  useEffect(() => {
    void refreshRecent();
  }, []);
  const openRecent = async (entry: RecentFileEntry) => {
    try {
      const { openRecentFileEntry, getRecentFiles } = await import('./desktop-session');
      await openRecentFileEntry(entry);
      setRecent(getRecentFiles());
    } catch (err) {
      notifyStudio('ファイルを開けませんでした: ' + (err instanceof Error ? err.message : String(err)), 'error');
    }
  };
  const clearRecent = async () => {
    try {
      const { clearRecentFiles } = await import('./desktop-session');
      clearRecentFiles();
      setRecent([]);
    } catch {
      setRecent([]);
    }
  };
  return (
    <Menu label="ファイル" onOpen={() => { void refreshRecent(); }}>
      <Item label="新規" onClick={onNew} />
      <Item label="開く" kbd="Ctrl+O" onClick={onOpenFile} />
      <Item label="上書き保存" kbd="Ctrl+S" onClick={() => { void overwriteSave(); }} />
      <details className="modify-menu" onToggle={(e) => { if (e.currentTarget.open) void refreshRecent(); }}>
        <summary>最近開いたファイル <UiIcon name="chevron" /></summary>
        {recent.length === 0 ? (
          <Item label="履歴なし" disabled />
        ) : (
          <>
            {recent.map((entry) => (
              <Item
                key={entry.path ?? entry.name}
                label={entry.name}
                title={entry.path ?? entry.name}
                onClick={() => { void openRecent(entry); }}
              />
            ))}
            <Sep />
            <Item label="履歴をクリア" onClick={() => { void clearRecent(); }} />
          </>
        )}
      </details>
      <Sep />
      <Item label="PSD保存" title="Photoshop形式で保存" onClick={savePSD} />
      <Item label="CMYK PSD 書き出し…" onClick={saveCmykPSD} />
      <Item label="CLIP保存" title="CLIP形式で保存（HIT Paintで再読込可）" onClick={saveCLIP} />
      <Sep />
      <Item label="PNG書き出し" onClick={exportPng} />
      <Item label="SVG書き出し" onClick={exportSvg} />
      <Sep />
      <Item label="アップデートを確認" onClick={() => {
        void import('./desktop-session').then(m => m.checkForAppUpdates())
          .catch(() => notifyStudio('アップデートの確認に失敗しました。', 'error'));
      }} />
      <Sep />
      <Item label="プロジェクト保存(JSON)" onClick={saveProjectJson} />
      <Item label="作品保存" onClick={saveBook} />
      <label className="menu-file">
        作品を開く
        <input
          type="file"
          aria-label="作品を開く"
          accept=".json,application/json"
          onChange={(e) => {
            void openBook(e.currentTarget.files?.[0]);
            e.currentTarget.value = '';
            e.currentTarget.closest('details')!.open = false;
          }}
        />
      </label>
    </Menu>
  );
}

type OpenModify = { open: (op: Modify) => void };

function EditMenu({ open }: OpenModify) {
  const quick = useStore(s => s.quickMaskMode);
  const selected = useStore(s => !!s.doc.selection);
  const editable = useStore(s => s.doc.layers.some(l => l.id === s.doc.activeLayerId && l.kind === 'raster' && !l.locked));
  const state = useStore.getState();
  const canUndo = useStore((s) => s.canUndo);
  const canRedo = useStore((s) => s.canRedo);
  return (
    <Menu label="編集">
      <Item label="元に戻す" kbd="Ctrl+Z" disabled={!canUndo} onClick={() => undoRedoWithOrder('undo')} />
      <Item label="やり直し" kbd="Ctrl+Y" disabled={!canRedo} onClick={() => undoRedoWithOrder('redo')} />
      <Sep />
      <Item label="描画色と背景色を入れ替え" kbd="X" onClick={() => useStore.getState().swapColors()} />
      <Sep />
      <Item label="切り取り" kbd="Ctrl+X" disabled={quick || !editable} onClick={() => runCommand(state.cutSelection)} />
      <Item label="コピー" kbd="Ctrl+C" onClick={() => runCommand(state.copySelection)} />
      <Item label="表示レイヤーをコピー" kbd="Ctrl+Shift+C" onClick={() => runCommand(state.copyMergedSelection)} />
      <Item label="ペースト" kbd="Ctrl+V" onClick={() => runCommand(state.pasteSelection)} />
      <Item label="消去" kbd="Delete" disabled={!quick && (!selected || !editable)} onClick={() => runCommand(state.deleteSelectionPixels)} />
      <Item label="境界線を描く..." disabled={quick || !selected || !editable} onClick={() => open('strokeSelection')} />
      <Sep />
      <Item label="描画色と背景色を初期化" kbd="D" onClick={resetColors} />
    </Menu>
  );
}

function LayerMenu({ onConvert }: { onConvert: (target: ConvertTarget) => void }) {
  const quick = useStore(s => s.quickMaskMode);
  const convertible = useStore((s) => canConvertLayer(s.doc.layers.find((l) => l.id === s.doc.activeLayerId)));
  const vector = useStore((s) => convertDirection(s.doc.layers.find((l) => l.id === s.doc.activeLayerId)) === 'rasterize');
  const mergeable = useStore((s) => canMergeDown(s.doc));
  const lastLayer = useStore((s) => s.doc.layers.length <= 1 || !s.doc.activeLayerId);
  const activeId = useStore((s) => s.doc.activeLayerId);
  // 結合は履歴に積まれないので、ページ削除と同じく 2 回押しで確定する。
  const [armedId, setArmedId] = useState<string | null>(null);
  const armed = mergeable && armedId !== null && armedId === activeId;
  return (
    <Menu label="レイヤー" onClose={() => setArmedId(null)}>
      <Item label="新規ラスターレイヤー" onClick={() => addBesideActive(() => useStore.getState().addLayer())} />
      <Item label="新規ベクターレイヤー" onClick={() => addBesideActive(() => useStore.getState().addVectorLayer())} />
      <Item label="選択範囲をコピーしてレイヤーを作成" kbd="Ctrl+J" onClick={() => runCommand(useStore.getState().duplicateSelectionToLayer)} />
      <Item label="選択範囲を切り取ってレイヤーを作成" kbd="Ctrl+Shift+J" disabled={quick} onClick={() => runCommand(useStore.getState().cutSelectionToLayer)} />
      <Item label="新規フォルダー" onClick={() => addBesideActive(() => useStore.getState().addGroup())} />
      <Sep />
      <Item label="レイヤーの変換..." title="ベクターとラスターを相互に変換" disabled={!convertible}
        onClick={() => {
          // 押した瞬間の対象を固定する。ダイアログの読み込み中に文書が切り替わっても取り違えない。
          const state = useStore.getState();
          const target = captureConvertTarget(state, state.doc.activeLayerId);
          if (target) onConvert(target);
        }} />
      <Item label="ラスタライズ" title="直上にラスター化したレイヤーを作成(元は残します)" disabled={!convertible || !vector}
        onClick={rasterizeActive} />
      <Sep />
      <Item label={armed ? 'もう一度押すと結合（取消不可）' : '下のレイヤーと結合'} title="元に戻せません"
        data-armed={armed || undefined} disabled={!mergeable}
        onClick={(e) => {
          if (!armed) {
            e.stopPropagation(); // メニューを開いたまま確定を待つ。
            setArmedId(activeId);
            return;
          }
          setArmedId(null);
          if (activeId) useStore.getState().mergeDown(activeId);
        }} />
      <Item label="レイヤーを削除" disabled={lastLayer}
        onClick={() => {
          const { doc, removeLayer } = useStore.getState();
          if (doc.activeLayerId) removeLayer(doc.activeLayerId);
        }} />
    </Menu>
  );
}

function SelectionMenu({ open }: OpenModify) {
  const quick = useStore(s => s.quickMaskMode);
  const shown = useStore(s => s.showSelectionOverlay);
  const saved = useStore(s => !!s.doc.savedSelections?.length);
  const canReselect = useStore(s => !!s.lastSelection);
  const state = useStore.getState();
  const hasSelection = useStore((s) => s.quickMaskMode || !!s.doc.selection);
  return (
    <Menu label="選択範囲">
      <Item label="全選択" kbd="Ctrl+A" onClick={() => useStore.getState().selectAllArea()} />
      <Item label="選択反転" kbd="Ctrl+Shift+I" onClick={() => useStore.getState().invertSelectionArea()} />
      <Item label="選択解除" kbd="Ctrl+D" disabled={!hasSelection} onClick={() => useStore.getState().clearSelection()} />
      <Item label="再選択" kbd="Ctrl+Shift+D" disabled={!canReselect} onClick={state.reselect} />
      <Sep />
      <details className="modify-menu">
        <summary>選択範囲を変更 <UiIcon name="chevron" /></summary>
        {Object.entries(modifiers).map(([op, label]) => (
          <Item key={op} label={label + '...'} disabled={!hasSelection}
            kbd={op === 'featherSelectionBy' ? 'Shift+F6' : undefined} onClick={() => open(op as Modify)} />
        ))}
        <Item label="境界線を描く..." disabled={!hasSelection || quick} onClick={() => open('strokeSelection')} />
      </details>
      <Item label="クイックマスクモード (Q)" checked={quick} onClick={() => runCommand(state.toggleQuickMaskMode)} />
      <Sep />
      <Item label="色域指定..." disabled={quick} onClick={() => open('color-range')} />
      <Item label="選択とマスク..." kbd="Ctrl+Alt+R" disabled={quick || !hasSelection} onClick={() => open('select-and-mask')} />
      <Item label="選択範囲を変形" disabled={quick || !hasSelection} onClick={() => open('transform')} />
      <Sep />
      <Item label="選択範囲を保存..." disabled={quick || !hasSelection} onClick={() => open('save')} />
      <Item label="選択範囲を読み込む..." disabled={quick || !saved} onClick={() => open('load')} />
      <Sep />
      <Item label="近似色を拡張" disabled={!hasSelection} onClick={() => runCommand(state.expandColorSelection)} />
      <Item label="近似色を選択" disabled={!hasSelection} onClick={() => runCommand(state.selectSimilar)} />
      <Item label={shown ? '選択範囲を隠す' : '選択範囲を表示'} kbd="Ctrl+H" onClick={state.toggleSelectionOverlay} />
    </Menu>
  );
}

function ViewMenu() {
  const [open, setOpen] = useState(false);
  const enabled = useStore(s => s.softProof.enabled);
  const origin = useRef<HTMLElement | null>(null);
  const { leftHanded, toggleHanded } = useHandedLayout();
  return (
    <><Menu label="表示">
      <Item label="拡大" kbd="Ctrl++" checked={null} onClick={() => zoomBy(ZOOM_STEP)} />
      <Item label="縮小" kbd="Ctrl+-" checked={null} onClick={() => zoomBy(1 / ZOOM_STEP)} />
      <Item label="100% 表示" kbd="Ctrl+0" checked={null} onClick={() => viewAroundCenter({ zoom: 1 })} />
      <Item label="回転をリセット" checked={null} onClick={() => viewAroundCenter({ rotation: 0 })} />
      <Sep />
      <Item label="CMYKソフトプルーフ表示" checked={enabled} onClick={() => useStore.getState().toggleSoftProof()} />
      <Item label="ソフトプルーフ設定…" checked={null} onClick={e => {
        origin.current = e.currentTarget.closest('details')?.querySelector('summary') ?? null;
        setOpen(true);
      }} />
      <Sep />
      <Item label="左利きレイアウト" checked={leftHanded} onClick={toggleHanded} />
    </Menu>
    {open && <LazyPart><SoftProofDialog onClose={() => {
      setOpen(false);
      origin.current?.focus();
    }} /></LazyPart>}
    </>
  );
}

export function WorkspaceViewToggles({
  toolPropsOpen, onToggleToolProps, toolPropsToggle, inspectorOpen, onToggleInspector,
}: {
  toolPropsOpen: boolean;
  onToggleToolProps: () => void;
  toolPropsToggle: RefObject<HTMLButtonElement>;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
}) {
  const { leftHanded, toggleHanded } = useHandedLayout();
  return (
    <>
      <button type="button" className="icon-button handed-toggle" aria-label="左利きレイアウト切替"
        title="左利きレイアウト（左右反転）" aria-pressed={leftHanded} onClick={toggleHanded}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16M9 8H3l2-2M3 8l2 2m10 6h6l-2-2m2 2-2 2" /></svg>
      </button>
      <button type="button" className="icon-button tool-props-toggle" aria-label="ツール設定切替" title="ツール設定切替"
        ref={toolPropsToggle} aria-expanded={toolPropsOpen} aria-controls="tool-props-panel" onClick={onToggleToolProps}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></svg>
      </button>
      <button type="button" className="icon-button inspector-toggle" aria-label="インスペクタ切替" title="インスペクタ切替"
        aria-expanded={inspectorOpen} aria-controls="inspector-panel" onClick={onToggleInspector}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></svg>
      </button>
    </>
  );
}

export interface FileMenusProps {
  readonly onOpenFile?: () => void;
  readonly toolPropsOpen?: boolean;
  readonly onToggleToolProps?: () => void;
  readonly inspectorOpen?: boolean;
  /** 未指定ならインスペクタの項目は無効(表示できる列が無い幅でも使う)。 */
  readonly onToggleInspector?: () => void;
  readonly onResetPanelWidths?: () => void | Promise<void>;
  readonly onRedockAll?: () => void;
  readonly floatingCount?: number;
}

function WindowMenu({
  toolPropsOpen = false, onToggleToolProps, inspectorOpen = false, onToggleInspector,
  onResetPanelWidths = resetAllPanelWidths, onRedockAll, floatingCount,
}: FileMenusProps) {
  const exDock = useExDock();
  const resetPanelWidths = () => {
    const pending = onResetPanelWidths();
    if (pending) void pending.catch(() => notifyStudio('パネル幅のリセットに失敗しました。', 'error'));
  };
  return (
    <Menu label="ウィンドウ">
      <Item label="ツール設定" checked={toolPropsOpen} onClick={onToggleToolProps} />
      <Item label="インスペクタ" checked={inspectorOpen} disabled={!onToggleInspector} onClick={onToggleInspector} />
      <Item label="EX Studio" checked={exDock.open} onClick={exDock.toggle} />
      <Sep />
      <Item label="パネル幅をリセット" checked={null} onClick={resetPanelWidths} />
      {onRedockAll && !!floatingCount && (
        <Item label="パレットをすべてドックに戻す" checked={null} onClick={onRedockAll} />
      )}
    </Menu>
  );
}

/** 文字を打たない input。スライダー操作の直後も Ctrl+Z / X / D を効かせる。 */
const NON_TEXT_INPUTS = ['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color'];

/** 入力欄・IME 変換中はブラウザ側の操作を優先する。 */
function isTypingTarget(e: globalThis.KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (e.isComposing || e.keyCode === 229 || t?.isContentEditable) return true;
  const field = t?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
  return Boolean(field) && !(field instanceof HTMLInputElement && NON_TEXT_INPUTS.includes(field.type));
}

/** メニューに表示しているショートカットの実体。表示を足す時はここにも足す。 */
function handleShortcut(e: globalThis.KeyboardEvent, open: OpenModify['open'], onOpenFile?: () => void): void {
  if (isModalOpen()) {
    // Ctrl+O はブラウザ既定だと別のファイルへ画面遷移しうるので、実行せず既定動作だけ止める。
    if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'o' || e.key.toLowerCase() === 's')) e.preventDefault();
    return;
  }
  const refine = e.ctrlKey && e.altKey && !e.shiftKey && e.key.toLowerCase() === 'r';
  if (e.defaultPrevented || (e.altKey && !refine) || isTypingTarget(e)) return;
  // EX ドックの重ね表示中は背面が inert。見えない作業領域を書き換えない。
  if (document.querySelector('.app')?.closest('[inert]')) return;
  const key = e.key.toLowerCase();
  const s = useStore.getState();
  const selected = s.quickMaskMode || !!s.doc.selection;
  let run: (() => void) | undefined;
  if (e.ctrlKey || e.metaKey) {
    const plain = !e.shiftKey;
    if (refine) run = () => { if (!e.repeat && s.doc.selection && !s.quickMaskMode) open('select-and-mask'); };
    else if (key === 'z') run = () => undoRedoWithOrder(plain ? 'undo' : 'redo');
    else if (key === 'y' && plain) run = () => undoRedoWithOrder('redo');
    else if (key === 'a' && plain) run = s.selectAllArea;
    else if (key === 'd' && !plain) run = s.reselect;
    else if (key === 'i' && !plain) run = s.invertSelectionArea;
    else if (key === 'h' && plain) run = s.toggleSelectionOverlay;
    else if (key === 'c') run = plain ? s.copySelection : s.copyMergedSelection;
    else if (key === 'x' && plain) run = s.cutSelection;
    else if (key === 'v' && plain) run = s.pasteSelection;
    else if (key === 'j') run = plain ? s.duplicateSelectionToLayer : s.cutSelectionToLayer;
    else if (key === 'd' && plain) run = () => { if (selected) s.clearSelection(); };
    else if (key === 'o' && plain && onOpenFile) run = () => { if (!e.repeat) onOpenFile(); };
    else if (key === 's' && plain) run = () => { if (!e.repeat) void overwriteSave(); };
    else if (key === '=' || key === '+') run = () => zoomBy(ZOOM_STEP);
    else if (key === '-') run = () => zoomBy(1 / ZOOM_STEP);
    else if (key === '0') run = () => viewAroundCenter({ zoom: 1 });
  } else if (isGraphKeyboardEvent(e)) {
    return;
  } else if (selected && (key === 'delete' || key === 'backspace')) {
    run = s.deleteSelectionPixels;
  } else if (selected && (s.tool.startsWith('select-') || s.tool === 'magic-wand' || s.tool === 'quick-select') && key.startsWith('arrow')) {
    const step = e.shiftKey ? 10 : 1;
    const dx = key === 'arrowright' ? step : key === 'arrowleft' ? -step : 0;
    const dy = key === 'arrowdown' ? step : key === 'arrowup' ? -step : 0;
    run = () => s.nudgeSelection(dx, dy);
  } else if (!e.repeat) {
    if (key === 'q' && !e.shiftKey) run = s.toggleQuickMaskMode;
    else if (key === 'f6' && e.shiftKey && selected) run = () => open('featherSelectionBy');
    else if (key === 'x') run = s.swapColors;
    else if (key === 'd') run = resetColors;
  }
  if (!run) return;
  e.preventDefault();
  // ストローク中に履歴や選択を書き換えると描画中のレイヤーと食い違う。
  if (!s.isStroking) runCommand(run);
}

function NativeOpenDialog({ onOpenFile, onClose }: { onOpenFile: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal?.();
    return () => { if (dialog.open) dialog.close(); };
  }, []);
  const close = () => {
    if (ref.current?.open) ref.current.close();
    onClose();
  };
  return (
    <dialog ref={ref} className="panel selection-dialog" role="dialog" aria-modal="true"
      aria-label="ファイルを開く" onCancel={e => { e.preventDefault(); close(); }}
      onKeyDown={e => {
        if (e.key !== 'Escape' || e.nativeEvent.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        close();
      }}>
      <h3>ファイルを開く</h3>
      <button type="button" className="mini" onClick={close}>キャンセル</button>
      <button type="button" className="mini" onClick={() => {
        close();
        onOpenFile();
      }}>ファイルを選択</button>
    </dialog>
  );
}

export function FileMenus(props: FileMenusProps = {}) {
  const { onOpenFile = openFile } = props;
  // ダイアログはメニューの外に置く。<details> 内だとダイアログ内のクリックでメニュー側の処理が走る。
  const [modify, setModify] = useState<Modify | null>(null);
  const [newDocOpen, setNewDocOpen] = useState(false);
  const [nativeOpen, setNativeOpen] = useState(false);
  const [convertTarget, setConvertTarget] = useState<ConvertTarget | null>(null);
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => handleShortcut(e, setModify, onOpenFile);
    window.addEventListener('keydown', onKeyDown);
    const onNew = () => setNewDocOpen(true);
    const onNativeOpen = () => setNativeOpen(true);
    window.addEventListener('hitpaint:native-new', onNew);
    window.addEventListener('hitpaint:native-open', onNativeOpen);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('hitpaint:native-new', onNew);
      window.removeEventListener('hitpaint:native-open', onNativeOpen);
    };
  }, [onOpenFile]);
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      openMenus().forEach((menu) => {
        if (!menu.contains(e.target as Node)) menu.open = false;
      });
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, []);

  return (
    <>
      <FileMenu onNew={() => setNewDocOpen(true)} onOpenFile={onOpenFile} />
      <EditMenu open={setModify} />
      <LayerMenu onConvert={setConvertTarget} />
      <SelectionMenu open={setModify} />
      {modify && <ModifyDialog op={modify} close={() => setModify(null)} />}
      <ViewMenu />
      <WindowMenu {...props} />
      {nativeOpen && <NativeOpenDialog onOpenFile={onOpenFile} onClose={() => setNativeOpen(false)} />}
      {newDocOpen && (
        <LazyPart>
          <NewDocumentDialog onClose={() => setNewDocOpen(false)} />
        </LazyPart>
      )}
      {convertTarget && (
        <LazyPart>
          <LayerConvertDialog target={convertTarget} onClose={() => setConvertTarget(null)} />
        </LazyPart>
      )}
    </>
  );
}
