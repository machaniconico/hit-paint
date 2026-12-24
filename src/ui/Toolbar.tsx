import { Fragment, useState, type KeyboardEvent } from 'react';
import { useStore } from '../state/store';
import { hexToRgba, rgbaToHex } from '../color/color';
import type { ToolId } from '../types';
import { DockablePalette } from './DockablePalette';
import { ToolIcon } from './ToolIcon';
import { UiIcon } from './UiIcon';

type ToolDef = { id: ToolId; label: string; key: string };

/** 配列の区切りがレール上の水平セパレータになる。 */
export const TOOL_GROUPS: readonly (readonly ToolDef[])[] = [
  // 描画・塗り
  [
    { id: 'brush', label: 'ブラシ', key: 'B' },
    { id: 'eraser', label: '消しゴム', key: 'E' },
    { id: 'fill', label: '塗りつぶし', key: 'G' },
    { id: 'gradient', label: 'グラデーション', key: 'Shift+G' },
    { id: 'pen', label: 'ペン', key: 'P' },
    { id: 'eyedropper', label: 'スポイト', key: 'I' },
  ],
  // 生成・加工
  [
    { id: 'text', label: 'テキスト', key: 'T' },
    { id: 'shape', label: 'シェイプ', key: 'U' },
    { id: 'liquify', label: '液状化', key: '' },
  ],
  // 選択
  [
    { id: 'select-rect', label: '矩形選択', key: 'M' },
    { id: 'select-ellipse', label: '楕円選択', key: 'Shift+M' },
    { id: 'select-lasso', label: '投げ縄選択', key: 'L' },
    { id: 'select-polygon', label: '多角形選択', key: 'Shift+L' },
    { id: 'select-magnetic', label: 'マグネット選択', key: '' },
    { id: 'quick-select', label: 'クイック選択', key: 'Shift+W' },
    { id: 'select-row', label: '一行選択', key: '' },
    { id: 'select-col', label: '一列選択', key: '' },
    { id: 'magic-wand', label: '自動選択', key: 'W' },
  ],
  // 移動・変形・表示
  [
    { id: 'move', label: '移動', key: 'V' },
    { id: 'transform', label: '変形', key: 'R' },
    { id: 'pan', label: '手のひら', key: 'H' },
  ],
];

/** ARIA toolbar パターン: Tab ストップは 1 つ、矢印 / Home / End でレール内を移動する。 */
function moveFocus(e: KeyboardEvent<HTMLElement>): void {
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-tool]'));
  const at = buttons.indexOf(e.target as HTMLButtonElement);
  if (at < 0) return; // スワッチ側のキー操作は奪わない
  const last = buttons.length - 1;
  let next: number;
  if (e.key === 'ArrowDown') next = at === last ? 0 : at + 1;
  else if (e.key === 'ArrowUp') next = at === 0 ? last : at - 1;
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = last;
  else return;
  e.preventDefault();
  buttons[next].focus();
}

/** 描画色 / 背景色の重ね表示。各色はネイティブのカラーピッカーで変更する。 */
function ColorSwatches() {
  const primary = useStore((s) => s.primary);
  const secondary = useStore((s) => s.secondary);
  const setPrimary = useStore((s) => s.setPrimary);
  const setSecondary = useStore((s) => s.setSecondary);
  const swapColors = useStore((s) => s.swapColors);

  return (
    <div className="toolbar-swatches" role="group" aria-label="描画色と背景色">
      <div className="swatch-stack">
        <input type="color" className="swatch-bg" aria-label="背景色" title="背景色"
          value={rgbaToHex(secondary)} onChange={(e) => setSecondary(hexToRgba(e.target.value))} />
        <input type="color" className="swatch-fg" aria-label="描画色を選択" title="描画色"
          value={rgbaToHex(primary)} onChange={(e) => setPrimary(hexToRgba(e.target.value))} />
      </div>
      <div className="swatch-tools">
        <button type="button" aria-label="描画色と背景色を入れ替え" title="描画色と背景色を入れ替え" onClick={swapColors}><UiIcon name="swap" /></button>
        <button type="button" aria-label="描画色と背景色を初期化" title="黒 / 白に戻す"
          onClick={() => {
            setPrimary(hexToRgba('#000000'));
            setSecondary(hexToRgba('#ffffff'));
          }}><UiIcon name="reset" /></button>
      </div>
    </div>
  );
}

export function Toolbar() {
  const tool = useStore((s) => s.tool);
  const setTool = useStore((s) => s.setTool);
  const [focused, setFocused] = useState<ToolId | null>(null);
  const tabStop = focused ?? tool;

  return (
    <DockablePalette id="toolbar" title="ツール">
      {(header) => (
        <aside
          className="toolbar"
          role="toolbar"
          aria-label="ツール"
          aria-orientation="vertical"
          onKeyDown={moveFocus}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) setFocused(null);
          }}
        >
          {header}
          {TOOL_GROUPS.map((group, index) => (
            <Fragment key={group[0].id}>
              {index > 0 && <hr className="tool-sep" />}
              {group.map((t) => {
                const title = t.key ? `${t.label} (${t.key})` : t.label;
                return (
                  <button
                    key={t.id}
                    type="button"
                    className={tool === t.id ? 'tool active' : 'tool'}
                    aria-label={t.label}
                    aria-pressed={tool === t.id}
                    data-tool={t.id}
                    title={title}
                    tabIndex={tabStop === t.id ? 0 : -1}
                    onFocus={() => setFocused(t.id)}
                    onClick={() => setTool(t.id)}
                  >
                    <ToolIcon tool={t.id} />
                  </button>
                );
              })}
            </Fragment>
          ))}
          <ColorSwatches />
        </aside>
      )}
    </DockablePalette>
  );
}
