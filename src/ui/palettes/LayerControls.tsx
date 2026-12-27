/**
 * レイヤードックの操作。LayerControls はレイヤー一覧の上(不透明度・ロック・クリッピング・追加/マスク)、
 * LayerEffects は一覧の下(効果・ノイズ生成)。App から React.lazy で読み込む。
 */
import { UiIcon } from '../UiIcon';
import { lazy, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { selectionCombineMode, useStore, type LayerEffectKind } from '../../state/store';
import { BLEND_MODES, type BlendMode, type Layer } from '../../types';
import { useUiState } from '../use-ui-state';
import { addToGroup, moveLayer, removeFromGroup, reorderChildren } from '../../core/group-ops';
import { addBesideActive } from '../add-beside-active';
import { applyLayerOrder, layerOrder } from '../layer-groups';
import { markEscapeHandled } from '../menu-popover';
import { BLEND_LABELS } from '../blend-mode-labels';
import { canConvertLayer, captureConvertTarget, type ConvertTarget } from '../layer-convert-kind';
import { LazyPart } from '../LazyPart';

const LayerConvertDialog = lazy(() => import('../LayerConvertDialog'));

type DropMark = 'before' | 'after' | 'into';

type Order = ReturnType<typeof layerOrder>;

/** 兄弟の位置は合成順から求める。Undo 中など、実体がない子は移動先にしない。 */
function siblingsOf(order: Order, id: string) {
  const parents = order.parents.get(id);
  if (!parents) return order.roots.map((l) => l.id);
  if (parents.length !== 1) return [];
  return order.byId.get(parents[0])?.children?.filter((c) => order.byId.has(c)) ?? [];
}

function moveSibling(id: string, target: string) {
  const { doc } = useStore.getState();
  const order = layerOrder(doc.layers);
  const siblings = siblingsOf(order, id);
  if (!siblings.includes(target) || id === target) return;
  const parent = order.parents.get(id)?.[0];
  if (parent) {
    const children = order.byId.get(parent)!.children!;
    applyLayerOrder(reorderChildren(doc, parent, children.indexOf(id), children.indexOf(target)));
    return;
  }
  const to = doc.layers.findIndex((l) => l.id === target);
  const delta = to - doc.layers.findIndex((l) => l.id === id);
  if (Math.abs(delta) === 1 && !order.parents.size) {
    useStore.getState().moveLayer(id, delta > 0 ? 1 : -1);
    return;
  }
  // 最上位の順を変えれば、子孫は applyLayerOrder で親と一緒に移動する。
  applyLayerOrder(moveLayer(doc, id, to));
}

function dropMark(order: Order, id: string | null, target: Layer): DropMark | null {
  if (!id || id === target.id || !order.byId.has(id)) return null;
  if (target.kind === 'group') {
    if (order.parents.get(id)?.includes(target.id)) return null;
    // 子孫へのドロップによる循環を防ぐ。
    const ancestors = new Set([target.id]);
    for (const cur of ancestors) {
      if (cur === id) return null;
      for (const parent of order.parents.get(cur) ?? []) ancestors.add(parent);
    }
    return 'into';
  }
  const siblings = siblingsOf(order, id);
  if (!siblings.includes(target.id)) return null;
  return siblings.indexOf(id) < siblings.indexOf(target.id) ? 'before' : 'after';
}

/** 名前編集欄。Enter / blur で確定、Escape で破棄。IME 変換中の Enter / Escape は無視する。 */
function RenameInput({ layer, onDone }: { layer: Layer; onDone: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const settled = useRef(false);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  const settle = (commit: boolean) => {
    if (settled.current) return;
    settled.current = true;
    const name = ref.current?.value.trim() ?? '';
    if (commit && name && name !== layer.name) useStore.getState().setLayerProps(layer.id, { name });
    onDone();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Escape は外部 window リスナへ届けたまま、処理済み印で二重処理だけ防ぐ。
    if (e.key === 'Escape') markEscapeHandled(e.nativeEvent);
    else e.stopPropagation();
    // IME 変換中の Escape / Enter は変換操作なので、名前編集の破棄・確定に使わない。
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === 'Escape') settle(false);
    else if (e.key === 'Enter') settle(true);
  };
  return (
    <input ref={ref} type="text" className="rename" aria-label="レイヤー名" defaultValue={layer.name}
      onClick={(e) => e.stopPropagation()} onKeyDown={onKeyDown} onBlur={() => settle(true)} />
  );
}

function LayerList({ order }: { order: Order }) {
  const activeId = useStore((s) => s.doc.activeLayerId);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; mark: DropMark } | null>(null);
  const dragId = useRef<string | null>(null);
  const onDragOver = (e: DragEvent, l: Layer) => {
    const mark = dropMark(order, dragId.current, l);
    if (!mark) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDrop((cur) => (cur?.id === l.id && cur.mark === mark ? cur : { id: l.id, mark }));
  };
  const onDrop = (e: DragEvent, l: Layer) => {
    e.preventDefault();
    const draggedId = e.dataTransfer.getData('text/plain') || dragId.current;
    setDrop(null);
    const { doc } = useStore.getState();
    const current = layerOrder(doc.layers);
    const target = current.byId.get(l.id);
    const mark = target && dropMark(current, draggedId, target);
    if (!draggedId || !mark) return;
    if (mark === 'into') {
      let next = doc;
      for (const parent of current.parents.get(draggedId) ?? []) {
        next = removeFromGroup(next, draggedId, parent);
      }
      applyLayerOrder(addToGroup(next, draggedId, l.id));
    } else {
      moveSibling(draggedId, l.id);
    }
  };
  const setProps = (id: string, patch: Partial<Layer>) => useStore.getState().setLayerProps(id, patch);

  return (
    <ul>
      {[...order.rows].reverse().map(({ layer: l, depth, key }) => {
        const active = l.id === activeId;
        return (
          <li
            key={key}
            className={active ? 'layer active' : 'layer'}
            aria-current={active ? 'true' : undefined}
            data-depth={Math.min(depth, 3) || undefined}
            data-clipping={l.clipping ? 'true' : undefined}
            data-drop={drop?.id === l.id ? drop.mark : undefined}
            draggable={renaming !== l.id}
            onClick={(e) => {
              const state = useStore.getState();
              if (e.ctrlKey || e.metaKey) void state.selectFromLayerAlpha(l.id, selectionCombineMode(e));
              else state.selectLayer(l.id);
            }}
            onDragStart={(e) => {
              dragId.current = l.id;
              e.dataTransfer.setData('text/plain', l.id);
              e.dataTransfer.effectAllowed = 'move';
            }}
            onDragOver={(e) => onDragOver(e, l)}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrop(null); }}
            onDrop={(e) => onDrop(e, l)}
            onDragEnd={() => { dragId.current = null; setDrop(null); }}
          >
            <input type="checkbox" checked={l.visible} aria-label="表示"
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setProps(l.id, { visible: e.target.checked })} />
            {l.vectorData && <span className="layer-kind" role="img" aria-label="ベクターレイヤー" title="ベクターレイヤー">V</span>}
            {l.kind === 'adjustment' && <span className="layer-kind" title="調整レイヤー">補正</span>}
            {l.kind === 'group' && (
              <span className="layer-kind" title="グループ">
                <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                  <path d="M1.5 3.5h4.5l1.5 1.5h7v7.5h-13z" fill="none" stroke="currentColor" strokeWidth="1.4" />
                </svg>
              </span>
            )}
            {renaming === l.id ? (
              <RenameInput layer={l} onDone={() => setRenaming(null)} />
            ) : (
              <button type="button" className="name" title="ダブルクリックまたはF2で名前を変更、Ctrl / Cmd + クリックで不透明部分を選択"
                onDoubleClick={() => setRenaming(l.id)}
                onKeyDown={(e) => { if (e.key === 'F2') { e.preventDefault(); setRenaming(l.id); } }}>
                {l.name}
              </button>
            )}
            {l.clipping && <span className="flag" data-flag="clipping" role="img" aria-label="下のレイヤーでクリッピング">↳</span>}
            {l.locked && <span className="flag" data-flag="locked" role="img" aria-label="ロック中">錠</span>}
            {l.isReference && <span className="flag" data-flag="reference" role="img" aria-label="参照レイヤー">参</span>}
            {l.mask && <span className="mask-indicator" title="レイヤーマスクあり">M</span>}
            <select value={l.blendMode} aria-label="合成モード"
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setProps(l.id, { blendMode: e.target.value as BlendMode })}>
              {BLEND_MODES.map((b) => <option key={b} value={b}>{BLEND_LABELS[b]}</option>)}
            </select>
            <button type="button" className="mini" aria-label="レイヤーを削除" title="レイヤーを削除"
              onClick={(e) => { e.stopPropagation(); useStore.getState().removeLayer(l.id); }}><UiIcon name="close" /></button>
          </li>
        );
      })}
    </ul>
  );
}

const LAYER_EFFECT_BUTTONS: { kind: LayerEffectKind; label: string }[] = [
  { kind: 'drop-shadow', label: 'ドロップシャドウ' },
  { kind: 'stroke', label: '縁取り' },
  { kind: 'glow', label: '光彩' },
  { kind: 'inner-shadow', label: 'インナーシャドウ' },
  { kind: 'bevel-emboss', label: 'ベベル・エンボス' },
];

export function LayerControls() {
  const s = useUiState();
  const [convertTarget, setConvertTarget] = useState<ConvertTarget | null>(null);
  const activeLayer = s.doc.layers.find((l) => l.id === s.doc.activeLayerId);
  const canMaskActive = Boolean(activeLayer?.pixels && activeLayer.kind === 'raster');
  const order = useMemo(() => layerOrder(s.doc.layers), [s.doc.layers]);
  const siblings = activeLayer ? siblingsOf(order, activeLayer.id) : [];
  const index = activeLayer ? siblings.indexOf(activeLayer.id) : -1;
  const upNext = siblings[index + 1];
  const downNext = siblings[index - 1];
  const moveNote = activeLayer && index < 0 ? '複数のグループに属するレイヤーです' : undefined;
  const opacity = Math.round((activeLayer?.opacity ?? 1) * 100);

  return (
    <>
      <div className="layer-props">
        <label>
          不透明度
          <input
            type="range"
            min={0}
            max={100}
            aria-label="レイヤー不透明度"
            value={opacity}
            disabled={!activeLayer}
            onChange={(e) => activeLayer && s.setLayerProps(activeLayer.id, { opacity: +e.target.value / 100 })}
          />
          <b className="tabular-nums">{opacity}%</b>
        </label>
      </div>

      <div className="layer-flags">
        <button
          type="button"
          className="mini"
          aria-pressed={activeLayer?.locked ?? false}
          disabled={!activeLayer}
          onClick={() => activeLayer && s.setLayerProps(activeLayer.id, { locked: !activeLayer.locked })}
        >
          ロック
        </button>
        <button
          type="button"
          className="mini"
          title="下のレイヤーでクリッピング"
          aria-pressed={activeLayer?.clipping ?? false}
          disabled={!activeLayer}
          onClick={() => activeLayer && s.setLayerProps(activeLayer.id, { clipping: !activeLayer.clipping })}
        >
          クリッピング
        </button>
        <label className="check mask-edit-toggle" title={s.maskEditMode ? 'キャンバス描画はマスクに作用' : '通常描画'}>
          <input
            type="checkbox"
            checked={s.maskEditMode}
            disabled={!canMaskActive}
            onChange={(e) => s.setMaskEditMode(e.target.checked)}
          />
          マスク編集
        </label>
      </div>

      <div className="layer-actions" role="group" aria-label="レイヤー操作">
        <button type="button" className="mini" aria-label="レイヤー追加" title="レイヤー追加" onClick={() => addBesideActive(s.addLayer)}>＋</button>
        <button type="button" className="mini" aria-label="レイヤーを上へ" title={moveNote ?? 'レイヤーを上へ'}
          aria-description={moveNote} disabled={!upNext}
          onClick={() => activeLayer && moveSibling(activeLayer.id, upNext)}>上へ</button>
        <button type="button" className="mini" aria-label="レイヤーを下へ" title={moveNote ?? 'レイヤーを下へ'}
          aria-description={moveNote} disabled={!downNext}
          onClick={() => activeLayer && moveSibling(activeLayer.id, downNext)}>下へ</button>
        <button type="button" className="mini" aria-label="シェイプレイヤー追加" title="シェイプレイヤー追加"
          onClick={() => addBesideActive(() => s.addShapeLayer())}>シェイプ</button>
        <button type="button" className="mini" aria-label="ベクターレイヤー追加" title="ベクターレイヤー追加"
          onClick={() => addBesideActive(() => s.addVectorLayer())}>ベクター</button>
        <button type="button" className="mini" aria-label="グループ追加" title="グループ追加"
          onClick={() => addBesideActive(s.addGroup)}>グループ</button>
        <button type="button" className="mini" disabled={!canMaskActive || !!activeLayer?.locked}
          title={s.doc.selection ? '選択範囲を表示するマスクを追加（Alt で非表示）' : 'マスク追加'}
          onClick={e => {
            if (s.doc.selection) s.createMaskFromSelection(!e.altKey);
            else if (activeLayer) s.addLayerMask(activeLayer.id);
          }}>マスク追加</button>
        <button type="button" className="mini" disabled={!activeLayer?.mask}
          onClick={() => activeLayer && s.removeLayerMask(activeLayer.id)}>マスク削除</button>
        <button type="button" className="mini" aria-label="レイヤーの変換" title="ベクターとラスターを相互に変換"
          disabled={!canConvertLayer(activeLayer)}
          // 押した瞬間の対象を固定する。ダイアログの読み込み中に文書が切り替わっても取り違えない。
          onClick={() => setConvertTarget(captureConvertTarget(useStore.getState(), activeLayer?.id ?? null))}>変換</button>
      </div>
      <LayerList order={order} />
      {convertTarget && (
        <LazyPart>
          <LayerConvertDialog target={convertTarget} onClose={() => setConvertTarget(null)} />
        </LazyPart>
      )}
    </>
  );
}

export function LayerEffects() {
  const s = useUiState();
  const activeLayer = s.doc.layers.find((l) => l.id === s.doc.activeLayerId);
  const canFilterActive = Boolean(activeLayer?.pixels && activeLayer.kind === 'raster' && !activeLayer.locked);

  return (
    <details className="fold layer-effects">
      <summary>レイヤー効果・生成</summary>
      <div className="layer-effect-grid">
        {LAYER_EFFECT_BUTTONS.map((item) => (
          <button key={item.kind} type="button" className="mini" disabled={!canFilterActive}
            onClick={() => s.applyLayerEffect(item.kind)}>
            {item.label}
          </button>
        ))}
        <button type="button" className="mini" disabled={!canFilterActive}
          onClick={() => s.fillWithNoise()}>ノイズ生成(Perlin)</button>
        <button type="button" className="mini" disabled={!canFilterActive}
          onClick={() => s.fillWithCellular()}>セルラーノイズ</button>
      </div>
    </details>
  );
}
