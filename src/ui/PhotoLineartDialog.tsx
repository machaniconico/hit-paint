/**
 * フィルター → 写真から線画・トーン抽出 のモーダル。InspectorSections から React.lazy で読み込む。
 * 元レイヤーの画素は書き換えず、結果は新しいラスターレイヤーへ出力する。
 */
import { useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';

import {
  DEFAULT_PHOTO_LINEART_OPTIONS, downscaleForPreview, extractPhotoLineart, PHOTO_LINEART_LIMITS,
  type PhotoLineartOptions, type PhotoLineartResult,
} from '../filters/photo-lineart';
import { useStore } from '../state/store';
import '../styles/photo-lineart.css';
import type { Layer } from '../types';
import { addBesideActive } from './add-beside-active';
import { markEscapeHandled } from './menu-popover';
import { notifyStudio } from './studio-notify';
import { UiIcon } from './UiIcon';

const PREVIEW_MAX_WIDTH = 360;
const PREVIEW_MAX_HEIGHT = 480;
const CHECKER_CELL = 8;

type LineKey = 'edgeSensitivity' | 'lineThickness' | 'denoise' | 'blackFill';

const PRESETS: readonly { id: string; label: string; values: Pick<PhotoLineartOptions, LineKey> }[] = [
  { id: 'landscape', label: '風景くっきり', values: { edgeSensitivity: 55, lineThickness: 1, denoise: 1, blackFill: 32 } },
  { id: 'architecture', label: '建築・背景', values: { edgeSensitivity: 68, lineThickness: 1, denoise: 1, blackFill: 24 } },
  { id: 'pencil', label: 'やわらか鉛筆', values: { edgeSensitivity: 72, lineThickness: 1, denoise: 2, blackFill: 0 } },
  { id: 'comic', label: 'コミック強め', values: { edgeSensitivity: 50, lineThickness: 2, denoise: 2, blackFill: 64 } },
];

const LINE_SLIDERS: readonly { key: LineKey; label: string; show: (value: number) => string }[] = [
  { key: 'edgeSensitivity', label: '検出感度', show: (v) => String(v) },
  { key: 'lineThickness', label: '線の太さ', show: (v) => `${v}px` },
  { key: 'denoise', label: 'ノイズ除去', show: (v) => (v === 0 ? 'オフ' : String(v)) },
  { key: 'blackFill', label: '黒ベタ閾値', show: (v) => (v === 0 ? 'オフ' : String(v)) },
];

/** レイヤーマスクで隠した部分は抽出しない。マスクが無ければ元の配列を読むだけで複製しない。 */
function visiblePixels(layer: Layer & { pixels: Uint8ClampedArray }): Uint8ClampedArray {
  const { pixels, mask } = layer;
  if (!mask || mask.length * 4 !== pixels.length) return pixels;
  const out = pixels.slice();
  for (let i = 0; i < mask.length; i++) out[i * 4 + 3] = (out[i * 4 + 3] * mask[i]) / 255;
  return out;
}

function rasterLayer(id: string): (Layer & { pixels: Uint8ClampedArray }) | null {
  const layer = useStore.getState().doc.layers.find((l) => l.id === id);
  return layer?.pixels ? (layer as Layer & { pixels: Uint8ClampedArray }) : null;
}

/** 下から順に並べた出力。白背景の線画はトーンを隠すので、その時だけトーンを上にする。 */
function stackOrder(result: PhotoLineartResult, transparentBg: boolean) {
  const stack: { kind: '線画' | 'トーン'; pixels: Uint8ClampedArray }[] = [];
  if (result.tone) stack.push({ kind: 'トーン', pixels: result.tone });
  stack.push({ kind: '線画', pixels: result.lineart });
  return transparentBg ? stack : stack.reverse();
}

/** 市松模様の上へ出力レイヤーを通常合成する。 */
function composePreview(width: number, height: number, layers: readonly { pixels: Uint8ClampedArray }[]) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      let shade = (Math.floor(x / CHECKER_CELL) + Math.floor(y / CHECKER_CELL)) % 2 === 0 ? 255 : 208;
      // 線画とトーンは無彩色なので R だけを合成する。
      for (const layer of layers) shade += ((layer.pixels[p] - shade) * layer.pixels[p + 3]) / 255;
      out[p] = out[p + 1] = out[p + 2] = shade;
      out[p + 3] = 255;
    }
  }
  return out;
}

/** 履歴付きの既存アクションで、選択中レイヤーの直上に画素入りのラスターレイヤーを作る。 */
function createLayer(name: string, pixels: Uint8ClampedArray): void {
  const before = useStore.getState().doc.layers;
  addBesideActive(() => useStore.getState().addLayer());
  const state = useStore.getState();
  const added = rasterLayer(state.doc.activeLayerId ?? '');
  if (!added || before.some((l) => l.id === added.id) || added.pixels.length !== pixels.length) {
    throw new Error('レイヤーを追加できませんでした。');
  }
  const blank = added.pixels.slice();
  added.pixels.set(pixels);
  state.commitEdit('写真から抽出', added.id, blank);
  useStore.getState().setLayerProps(added.id, { name });
}

export default function PhotoLineartDialog({ sourceId, onClose }: { sourceId: string; onClose: () => void }) {
  const [options, setOptions] = useState<PhotoLineartOptions>(DEFAULT_PHOTO_LINEART_OPTIONS);
  const [hideSource, setHideSource] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  // 縮小は開いた時の 1 回だけ。以降の操作はこの画素を読み直す。
  const [source] = useState(() => {
    const layer = rasterLayer(sourceId);
    const { width, height } = useStore.getState().doc;
    return layer && {
      name: layer.name,
      ...downscaleForPreview(visiblePixels(layer), width, height, PREVIEW_MAX_WIDTH, PREVIEW_MAX_HEIGHT),
    };
  });

  const canvas = useRef<HTMLCanvasElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const pressedOnBackdrop = useRef(false);
  const alive = useRef(true);
  const applying = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const baseId = useId();
  const titleId = `${baseId}-title`;

  const patch = (next: Partial<PhotoLineartOptions>) => {
    setFailure('');
    setOptions((current) => ({ ...current, ...next }));
  };

  useEffect(() => {
    alive.current = true;
    const opener = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLElement>('[data-preset]')?.focus();
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        markEscapeHandled(e);
        closeRef.current();
        return;
      }
      if (e.key !== 'Tab' || !dialog.current) return;
      // フォーカストラップ。端、またはダイアログ外にある時だけ折り返す。
      const items = Array.from(dialog.current.querySelectorAll<HTMLElement>('button, input'))
        .filter((el) => !el.matches(':disabled') && el.tabIndex >= 0);
      const at = items.indexOf(document.activeElement as HTMLElement);
      if (at >= 0 && at !== (e.shiftKey ? 0 : items.length - 1)) return;
      e.preventDefault();
      items[e.shiftKey ? items.length - 1 : 0]?.focus();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      alive.current = false;
      window.removeEventListener('keydown', onKeyDown, true);
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  const preview = useMemo(() => {
    if (!source?.width) return null;
    const result = extractPhotoLineart(source.pixels, source.width, source.height, options);
    let hasInk = false;
    for (let p = 0; p < result.lineart.length && !hasInk; p += 4) {
      hasInk = result.lineart[p + 3] > 0 && (options.transparentBg || result.lineart[p] < 255);
    }
    return {
      hasInk,
      pixels: composePreview(source.width, source.height, stackOrder(result, options.transparentBg)),
    };
  }, [source, options]);

  useEffect(() => {
    const context = canvas.current?.getContext('2d');
    if (!context || !preview || !source) return;
    const image = context.createImageData(source.width, source.height);
    image.data.set(preview.pixels);
    context.putImageData(image, 0, 0);
  }, [preview, source]);

  const apply = async () => {
    if (applying.current || !source) return;
    applying.current = true;
    setBusy(true);
    setFailure('');
    const { doc: startDoc, pageSession: startPageSession } = useStore.getState();
    // 大きな画像の計算は画面を止めるので、先に「抽出中」を描かせる。
    await new Promise((resolve) => setTimeout(resolve, 30));
    // 待つ間に閉じられたら何も作らない。
    if (!alive.current) return;
    try {
      // 待つ間にドキュメントや元画素が変わっていないことを確かめてから作る。
      const { doc, pageSession } = useStore.getState();
      if (doc.id !== startDoc.id || pageSession !== startPageSession) {
        throw new Error('処理中にページが切り替わりました。');
      }
      const layer = rasterLayer(sourceId);
      if (!layer) throw new Error('元のレイヤーが見つかりません。');
      const { width, height } = doc;
      const size = width * height * 4;
      if (!(layer.pixels instanceof Uint8ClampedArray) || layer.pixels.length !== size) {
        throw new Error('元のレイヤーの画素が用紙サイズと一致しません。');
      }
      // 両方の画素を作り終えてから追加する。計算で失敗してもレイヤーは増えない。
      const result = extractPhotoLineart(visiblePixels(layer), width, height, options);
      if (result.lineart.length !== size || (options.extractTone && result.tone?.length !== size)) {
        throw new Error('この画像サイズは抽出できません。');
      }
      useStore.getState().selectLayer(sourceId);
      for (const output of stackOrder(result, options.transparentBg)) {
        createLayer(`${layer.name}（${output.kind}）`, output.pixels);
      }
      if (hideSource) useStore.getState().setLayerProps(sourceId, { visible: false });
      notifyStudio(result.tone ? '線画・トーンレイヤーを作成しました' : '線画レイヤーを作成しました');
      closeRef.current();
    } catch (error) {
      applying.current = false;
      setBusy(false);
      setFailure(`抽出できませんでした。${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // スライダ操作中のドラッグで閉じないよう、押下も解放も背景の時だけ閉じる。
  const onBackdrop = (e: MouseEvent) => e.target === e.currentTarget;

  const slider = (
    key: LineKey | 'toneDotSize', label: string, shown: string,
  ) => (
    <div className="lineart-slider" key={key}>
      <label htmlFor={`${baseId}-${key}`}>{label}</label>
      <output className="tabular-nums" htmlFor={`${baseId}-${key}`}>{shown}</output>
      <input id={`${baseId}-${key}`} name={key} type="range" step={1}
        min={PHOTO_LINEART_LIMITS[key][0]} max={PHOTO_LINEART_LIMITS[key][1]} value={options[key]}
        onChange={(e) => patch({ [key]: Number(e.target.value) })} />
    </div>
  );

  const check = (name: string, label: string, checked: boolean, onChange: (next: boolean) => void) => (
    <label className="lineart-check">
      <input type="checkbox" name={name} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );

  return createPortal(
    <div className="lineart-backdrop"
      onPointerDown={(e) => { pressedOnBackdrop.current = onBackdrop(e); }}
      onPointerUp={(e) => { pressedOnBackdrop.current &&= onBackdrop(e); }}
      onClick={(e) => {
        const close = pressedOnBackdrop.current && onBackdrop(e);
        pressedOnBackdrop.current = false;
        if (close) onClose();
      }}>
      <div ref={dialog} className="lineart-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}
        aria-busy={busy || undefined} tabIndex={-1}>
        <header className="lineart-header">
          <h2 id={titleId}>写真から線画・トーン抽出</h2>
          <button type="button" className="lineart-close" aria-label="閉じる" title="閉じる" onClick={onClose}>
            <UiIcon name="close" />
          </button>
        </header>

        <div className="lineart-body">
          <figure className="lineart-preview">
            <div className="lineart-matte">
              {source?.width ? (
                <canvas ref={canvas} width={source.width} height={source.height} role="img"
                  aria-label="抽出結果のプレビュー" />
              ) : <p role="alert">元のレイヤーを読み込めません。</p>}
            </div>
            {source && source.scale < 1 && (
              <figcaption className="tabular-nums">
                {Math.round(source.scale * 100)}% に縮小して表示中。実寸では線と網点が相対的に細かくなります。
              </figcaption>
            )}
            <p className="lineart-status" role="status">
              {preview && !preview.hasInk ? '線が検出されていません。検出感度を上げてください。' : ''}
            </p>
          </figure>

          <fieldset className="lineart-controls" disabled={busy}>
            <div className="lineart-presets" role="group" aria-label="プリセット">
              {PRESETS.map((preset) => (
                <button type="button" key={preset.id} data-preset={preset.id}
                  aria-pressed={(Object.keys(preset.values) as LineKey[]).every((k) => options[k] === preset.values[k])}
                  onClick={() => patch(preset.values)}>
                  {preset.label}
                </button>
              ))}
            </div>

            {LINE_SLIDERS.map(({ key, label, show }) => slider(key, label, show(options[key])))}

            {check('transparentBg', '白を透過する', options.transparentBg, (transparentBg) => patch({ transparentBg }))}
            {check('extractTone', 'トーンレイヤーも分離生成', options.extractTone, (extractTone) => patch({ extractTone }))}
            {options.extractTone && (
              <div className="lineart-tone">
                <div className="lineart-levels" role="group" aria-label="階調">
                  <span aria-hidden="true">階調</span>
                  {([2, 3] as const).map((levels) => (
                    <button type="button" key={levels} data-levels={levels} aria-label={`階調 ${levels}`}
                      aria-pressed={options.toneLevels === levels} onClick={() => patch({ toneLevels: levels })}>
                      {levels}
                    </button>
                  ))}
                </div>
                {slider('toneDotSize', '網点サイズ', `${options.toneDotSize}px`)}
              </div>
            )}
            {check('hideSource', '元レイヤーを非表示にする', hideSource, setHideSource)}
          </fieldset>
        </div>

        {failure && <p className="lineart-failure" role="alert">{failure}</p>}
        <footer className="lineart-footer">
          <p>元の写真は変更せず、新しいレイヤーを追加します。</p>
          <button type="button" data-action="cancel" onClick={onClose}>キャンセル</button>
          <button type="button" data-action="apply" className="lineart-primary"
            disabled={busy || !source?.width} onClick={() => { void apply(); }}>
            {busy ? '抽出中…' : '抽出してレイヤー作成'}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
