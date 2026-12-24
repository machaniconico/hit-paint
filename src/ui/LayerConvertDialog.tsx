/**
 * レイヤーの変換(ベクター ⇔ ラスター)のモーダル。FileMenus / LayerControls から React.lazy で読み込む。
 * 向きは開いた時の元レイヤーで決まる。
 */
import { useEffect, useId, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';

import { useStore } from '../state/store';
import '../styles/layer-convert.css';
import {
  DEFAULT_RASTER_TO_VECTOR_OPTIONS, rasterizeVectorToPixels, RASTER_TO_VECTOR_LIMITS, traceRasterToVector,
  type RasterToVectorOptions,
} from '../vector/layer-convert';
import type { VectorLayerData } from '../types';
import { currentPixels, rasterizeLayer, traceLayer } from './layer-convert-apply';
import { convertDirection, convertTargetProblem, type ConvertTarget } from './layer-convert-kind';
import { markEscapeHandled } from './menu-popover';
import { notifyStudio } from './studio-notify';
import { UiIcon } from './UiIcon';

const PREVIEW_MAX_WIDTH = 360;
const PREVIEW_MAX_HEIGHT = 480;
const PREVIEW_DELAY_MS = 80;
const CHECKER_CELL = 8;

type SliderKey = keyof typeof RASTER_TO_VECTOR_LIMITS;

const PRESETS: readonly { id: string; label: string; values: Omit<RasterToVectorOptions, 'ignoreWhite'> }[] = [
  { id: 'lineart', label: '線画くっきり', values: { mode: 'centerline', threshold: 128, simplifyTolerance: 1.5, minPathLength: 6, maxColors: 1 } },
  { id: 'pencil', label: 'ラフ・鉛筆', values: { mode: 'centerline', threshold: 210, simplifyTolerance: 2, minPathLength: 10, maxColors: 1 } },
  { id: 'silhouette', label: 'ベタ・シルエット', values: { mode: 'contour', threshold: 160, simplifyTolerance: 1.5, minPathLength: 6, maxColors: 1 } },
  { id: 'colors', label: 'カラー領域', values: { mode: 'contour', threshold: 235, simplifyTolerance: 1.2, minPathLength: 6, maxColors: 6 } },
];

const SLIDERS: readonly { key: SliderKey; label: string; step: number; show: (value: number) => string }[] = [
  { key: 'threshold', label: 'しきい値(大きいほど薄い色も拾う)', step: 1, show: String },
  { key: 'simplifyTolerance', label: '単純化', step: 0.1, show: (v) => v.toFixed(1) },
  { key: 'minPathLength', label: 'ノイズ除去の長さ', step: 1, show: (v) => `${v}px` },
  { key: 'maxColors', label: '色数', step: 1, show: String },
];

interface Preview {
  pixels: Uint8ClampedArray;
  paths: number;
  points: number;
  truncated: boolean;
}

/** プレビュー寸法へ縮める。細い線が消えないよう線幅は 1px を下限にする。 */
function scaleVectorData(data: VectorLayerData, k: number): VectorLayerData {
  const at = (v: number | undefined) => (v === undefined ? v : v * k);
  return {
    subpaths: data.subpaths.map(({ path, fill, stroke }) => ({
      fill,
      stroke: stroke && {
        ...stroke,
        width: Math.max(1, stroke.width * k),
        dash: stroke.dash?.map((v) => v * k),
        dashArray: stroke.dashArray?.map((v) => v * k),
        dashOffset: at(stroke.dashOffset),
      },
      path: {
        closed: path.closed,
        points: path.points.map((p) => ({
          ...p, x: p.x * k, y: p.y * k, inX: at(p.inX), inY: at(p.inY), outX: at(p.outX), outY: at(p.outY),
        })),
      },
    })),
  };
}

/** プレビュー寸法へ面積平均で縮める。全画素を寄与させ、細い線が抜けないようにする。 */
function shrinkPixels(
  src: Uint8ClampedArray, width: number, height: number, outWidth: number, outHeight: number,
): Uint8ClampedArray {
  if (width === outWidth && height === outHeight) return src;
  const sum = new Float64Array(outWidth * outHeight * 4);
  const count = new Uint32Array(outWidth * outHeight);
  for (let y = 0; y < height; y++) {
    const row = Math.floor((y * outHeight) / height) * outWidth;
    for (let x = 0; x < width; x++) {
      const at = row + Math.floor((x * outWidth) / width);
      const p = (y * width + x) * 4;
      const alpha = src[p + 3];
      for (let c = 0; c < 3; c++) sum[at * 4 + c] += src[p + c] * alpha;
      sum[at * 4 + 3] += alpha;
      count[at]++;
    }
  }
  const out = new Uint8ClampedArray(sum.length);
  for (let at = 0; at < count.length; at++) {
    const alpha = sum[at * 4 + 3];
    if (!alpha) continue;
    for (let c = 0; c < 3; c++) out[at * 4 + c] = sum[at * 4 + c] / alpha;
    out[at * 4 + 3] = alpha / count[at];
  }
  return out;
}

/** 市松模様の上へ通常合成する。 */
function overChecker(rgba: Uint8ClampedArray, width: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rgba.length);
  for (let p = 0; p < rgba.length; p += 4) {
    const x = (p / 4) % width;
    const y = Math.floor(p / 4 / width);
    const shade = (Math.floor(x / CHECKER_CELL) + Math.floor(y / CHECKER_CELL)) % 2 === 0 ? 255 : 208;
    const alpha = rgba[p + 3] / 255;
    for (let c = 0; c < 3; c++) out[p + c] = shade + (rgba[p + c] - shade) * alpha;
    out[p + 3] = 255;
  }
  return out;
}

export default function LayerConvertDialog({ target, onClose }: { target: ConvertTarget; onClose: () => void }) {
  const sourceId = target.layer.id;
  // 対象は押した時点で呼び出し側が固定したもの。読み込みを待つ間に文書・ページ・フレーム・
  // 元レイヤーが変わっていたら開いた時点で断り、実行前にも改めて照合する。
  const [opened] = useState(() => convertTargetProblem(target, useStore.getState()));
  const [source] = useState(() => {
    const { doc } = useStore.getState();
    const direction = convertDirection(target.layer);
    if (opened || !direction) return null;
    const k = Math.min(1, PREVIEW_MAX_WIDTH / doc.width, PREVIEW_MAX_HEIGHT / doc.height);
    return {
      target,
      direction,
      name: target.layer.name,
      k,
      width: Math.max(1, Math.round(doc.width * k)),
      height: Math.max(1, Math.round(doc.height * k)),
    };
  });
  const tracing = source?.direction === 'trace';
  const [options, setOptions] = useState<RasterToVectorOptions>({ ...DEFAULT_RASTER_TO_VECTOR_OPTIONS });
  const [keepSource, setKeepSource] = useState(true);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [computing, setComputing] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');

  const canvas = useRef<HTMLCanvasElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const pressedOnBackdrop = useRef(false);
  const alive = useRef(true);
  const applying = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const baseId = useId();
  const titleId = `${baseId}-title`;

  const patch = (next: Partial<RasterToVectorOptions>) => {
    setFailure('');
    setOptions((current) => ({ ...current, ...next }));
  };

  useEffect(() => {
    alive.current = true;
    const opener = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLElement>('[data-preset], [data-action="apply"]')?.focus();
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

  // スライダーのドラッグ中に解析を積み重ねないよう、少し待ってから計算する。
  useEffect(() => {
    // 変換できない時は開いた時点の理由を出したままにする。
    if (!source) {
      setComputing(false);
      return undefined;
    }
    setComputing(true);
    const timer = setTimeout(() => {
      try {
        const state = useStore.getState();
        const { doc } = state;
        const layer = doc.layers.find((l) => l.id === sourceId);
        const pixels = layer && currentPixels(layer, doc.width, doc.height);
        if (!layer || convertTargetProblem(source.target, state)
          || convertDirection(layer) !== source.direction || (source.direction === 'trace' && !pixels)) {
          throw new Error('元のレイヤーを読み込めません。');
        }
        const traced = source.direction === 'trace'
          ? traceRasterToVector(pixels!, doc.width, doc.height, options)
          : null;
        const data = traced?.vectorData ?? layer.vectorData!;
        // ラスタライズは実行時と同じく現在の画素を見せる。
        const rgba = !traced && pixels
          ? shrinkPixels(pixels, doc.width, doc.height, source.width, source.height)
          : rasterizeVectorToPixels(scaleVectorData(data, source.k), source.width, source.height);
        setPreview({
          pixels: overChecker(rgba, source.width),
          paths: data.subpaths.length,
          points: data.subpaths.reduce((sum, s) => sum + s.path.points.length, 0),
          truncated: traced?.truncated ?? false,
        });
      } catch (error) {
        setPreview(null);
        setFailure(`プレビューできません。${error instanceof Error ? error.message : String(error)}`);
      }
      setComputing(false);
    }, PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [source, sourceId, options]);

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
    // 大きな画像の計算は画面を止めるので、先に「変換中」を描かせる。
    await new Promise((resolve) => setTimeout(resolve, 30));
    // 待つ間に閉じられたら何も作らない。
    if (!alive.current) return;
    try {
      const problem = convertTargetProblem(source.target, useStore.getState());
      if (problem) throw new Error(problem);
      if (source.direction === 'rasterize') {
        rasterizeLayer(sourceId, keepSource, source.target);
        notifyStudio('ラスターレイヤーを作成しました');
      } else {
        const result = traceLayer(sourceId, options, keepSource, source.target);
        notifyStudio(`ベクターレイヤーを作成しました(パス ${result.pathCount} 本)${
          result.truncated ? '。上限を超えた短いパスは省略しました' : ''}`);
      }
      closeRef.current();
    } catch (error) {
      applying.current = false;
      setBusy(false);
      setFailure(`変換できませんでした。${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // スライダー操作中のドラッグで閉じないよう、押下も解放も背景の時だけ閉じる。
  const onBackdrop = (e: MouseEvent) => e.target === e.currentTarget;

  const check = (name: string, label: string, checked: boolean, onChange: (next: boolean) => void) => (
    <label className="lc-check">
      <input type="checkbox" name={name} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );

  const status = computing ? '解析中…'
    : !preview ? ''
      : tracing && !preview.paths ? '線や塗りが検出されていません。しきい値や白背景の設定を変えてください。'
        : preview.truncated ? '上限を超えたため、短いパス・小さい領域を省略しています。ノイズ除去の長さを上げてください。'
          : '';

  return createPortal(
    <div className="lc-backdrop"
      onPointerDown={(e) => { pressedOnBackdrop.current = onBackdrop(e); }}
      onPointerUp={(e) => { pressedOnBackdrop.current &&= onBackdrop(e); }}
      onClick={(e) => {
        const close = pressedOnBackdrop.current && onBackdrop(e);
        pressedOnBackdrop.current = false;
        if (close) onClose();
      }}>
      <div ref={dialog} className="lc-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}
        aria-busy={busy || undefined} tabIndex={-1}>
        <header className="lc-header">
          <h2 id={titleId}>{tracing ? 'ラスター → ベクター(自動トレース)' : 'ベクター → ラスター(ラスタライズ)'}</h2>
          <button type="button" className="lc-close" aria-label="閉じる" title="閉じる" onClick={onClose}>
            <UiIcon name="close" />
          </button>
        </header>

        <div className="lc-body">
          <figure className="lc-preview">
            <div className="lc-matte">
              {source ? (
                <canvas ref={canvas} width={source.width} height={source.height} role="img"
                  aria-label="変換結果のプレビュー" />
              ) : <p role="alert">{opened ? `変換できません。${opened}` : 'このレイヤーは変換できません。'}</p>}
            </div>
            <figcaption className="lc-counts tabular-nums">
              {preview ? `パス ${preview.paths} / 制御点 ${preview.points}` : 'パス - / 制御点 -'}
            </figcaption>
            <p className="lc-status" role="status">{status}</p>
          </figure>

          <fieldset className="lc-controls" disabled={busy}>
            {tracing && (
              <>
                <div className="lc-presets" role="group" aria-label="プリセット">
                  {PRESETS.map((preset) => (
                    <button type="button" key={preset.id} data-preset={preset.id}
                      aria-pressed={Object.entries(preset.values)
                        .every(([k, v]) => options[k as keyof RasterToVectorOptions] === v)}
                      onClick={() => patch(preset.values)}>
                      {preset.label}
                    </button>
                  ))}
                </div>
                <div className="lc-modes" role="group" aria-label="トレース方法">
                  {([['centerline', '線(中心線)'], ['contour', '塗り(輪郭)']] as const).map(([mode, label]) => (
                    <button type="button" key={mode} data-mode={mode} aria-pressed={options.mode === mode}
                      onClick={() => patch({ mode })}>
                      {label}
                    </button>
                  ))}
                </div>
                {SLIDERS.filter((s) => s.key !== 'maxColors' || options.mode === 'contour').map(({ key, label, step, show }) => (
                  <div className="lc-slider" key={key}>
                    <label htmlFor={`${baseId}-${key}`}>{label}</label>
                    <output className="tabular-nums" htmlFor={`${baseId}-${key}`}>{show(options[key])}</output>
                    <input id={`${baseId}-${key}`} name={key} type="range" step={step}
                      min={RASTER_TO_VECTOR_LIMITS[key][0]} max={RASTER_TO_VECTOR_LIMITS[key][1]} value={options[key]}
                      onChange={(e) => patch({ [key]: Number(e.target.value) })} />
                  </div>
                ))}
                {check('ignoreWhite', '白い背景を無視', options.ignoreWhite, (ignoreWhite) => patch({ ignoreWhite }))}
              </>
            )}
            {check('keepSource', '元のレイヤーを残す', keepSource, setKeepSource)}
            <p className="lc-note">
              {tracing
                ? '構造上、グラデーションや微細な質感は簡略化されます。'
                : 'ラスター化した後は、ベクターの制御点では編集できません。'}
            </p>
          </fieldset>
        </div>

        {failure && <p className="lc-failure" role="alert">{failure}</p>}
        <footer className="lc-footer">
          <p>「{source?.name}」の直上に新しいレイヤーを作ります。</p>
          <button type="button" data-action="cancel" onClick={onClose}>キャンセル</button>
          <button type="button" data-action="apply" className="lc-primary" disabled={busy || !source}
            onClick={() => { void apply(); }}>
            {busy ? '変換中…' : '変換する'}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
