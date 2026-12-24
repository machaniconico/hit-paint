import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { NumericInput } from '../NumericInput';
import { drawMarchingAnts } from '../canvas-overlays';
import '../../styles/advanced-selection.css';

type Frame = { width: number; height: number; data: Uint8ClampedArray };

export function SelectionDialog({ title, close, apply, disabled, children, preview }: {
  title: string; close: () => void; apply: () => void; disabled?: boolean; children: ReactNode; preview?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal?.();
    return () => dialog.close?.();
  }, []);
  return createPortal(<dialog ref={ref} role="dialog" aria-label={title} aria-modal="true"
    className="panel selection-dialog advanced-selection" onCancel={close}
    onKeyDown={e => {
      if (e.key === 'Escape' && !e.nativeEvent.isComposing) { e.preventDefault(); close(); }
    }}>
    <form onSubmit={e => { e.preventDefault(); if (!disabled) { apply(); close(); } }}>
      <h3>{title}</h3>
      <div className="selection-workspace">
        {preview}
        <section>{children}</section>
      </div>
      <footer>
        <button type="button" className="mini" onClick={close}>キャンセル</button>
        <button type="submit" className="mini" disabled={disabled}>OK</button>
      </footer>
    </form>
  </dialog>, document.body);
}

export function Slider({ label, value, min = 0, max, change }: {
  label: string; value: number; min?: number; max: number; change: (n: number) => void;
}) {
  return <div className="selection-slider">
    <label>{label}<NumericInput value={value} min={min} max={max} commit={change} /></label>
    <input aria-label={label} type="range" min={min} max={max} value={value} onChange={e => change(+e.target.value)} />
  </div>;
}

export const views = {
  overlay: 'オーバーレイ', 'black-white': '白黒', 'marching-ants': '選択境界線',
  'onion-skin': 'オニオンスキン', 'on-black': '黒地', 'on-white': '白地',
};
export type View = keyof typeof views;

// Bound the cost of slider updates. Commit always runs on the original data.
export function previewFrame(frame: Frame, mask?: Uint8ClampedArray) {
  const scale = Math.min(1, 640 / Math.max(frame.width, frame.height));
  if (scale === 1) return { width: frame.width, height: frame.height, data: frame.data, scale, mask };
  const width = Math.max(1, Math.round(scale * frame.width)), height = Math.max(1, Math.round(scale * frame.height));
  const data = new Uint8ClampedArray(width * height * 4);
  const small = mask && new Uint8ClampedArray(width * height);
  for (let i = 0; i < width * height; i++) {
    const x = Math.floor((i % width + .5) * frame.width / width);
    const y = Math.floor((Math.floor(i / width) + .5) * frame.height / height);
    const j = y * frame.width + x;
    if (small && mask) small[i] = mask[j];
    for (let c = 0; c < 4; c++) data[i*4+c] = frame.data[j*4+c];
  }
  return { width, height, data, mask: small, scale };
}

export function Preview({ frame, mask, view, change, sample, hint }: {
  frame: Frame; mask: Uint8ClampedArray; view: View; change: (v: View) => void;
  sample?: (u: number, v: number, add: boolean, remove: boolean) => void; hint?: ReactNode;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [cursor, move] = useState<{ x: number; y: number }>();
  const { width, height, data } = frame;
  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const image = ctx.createImageData(width, height);
    const out = image.data;
    for (let i = 0; i < mask.length; i++) {
      const j = i * 4, coverage = mask[i] / 255, alpha = data[j+3] / 255;
      const tint = (1 - coverage) * .55;
      for (let c = 0; c < 3; c++) {
        const value = data[j+c];
        const flat = value * alpha + 255 * (1 - alpha);
        out[j+c] = view === 'black-white' ? mask[i]
          : view === 'overlay' ? flat * (1 - tint) + (c ? 0 : 255) * tint
          : view === 'on-black' ? value * alpha * coverage
          : view === 'on-white' ? flat * coverage + 255 * (1 - coverage) : flat;
      }
      out[j+3] = view === 'onion-skin' ? data[j+3] * (.2 + .8 * coverage) : 255;
    }
    ctx.putImageData(image, 0, 0);
    if (view !== 'marching-ants') return;
    const sel = { width, height, mask };
    let phase = 0;
    const draw = () => drawMarchingAnts(ctx, sel, canvas.clientWidth / width || 1, phase++);
    draw();
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const timer = window.setInterval(() => { ctx.putImageData(image, 0, 0); draw(); }, 120);
    return () => window.clearInterval(timer);
  }, [data, width, height, mask, view]);
  return <div className="selection-preview">
    <label>表示モード<select value={view} onChange={e => change(e.target.value as View)}>
      {Object.entries(views).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
    </select></label>
    <div><div style={{ position: 'relative', width: `min(100%, ${48 * width / height}vh)` }}>
      <canvas ref={ref} width={width} height={height} tabIndex={sample ? 0 : undefined}
        aria-label={sample ? '選択範囲のプレビュー。矢印で移動、Enter で採取' : '選択範囲のプレビュー'}
        style={{ cursor: sample ? 'crosshair' : 'default', width: '100%' }}
        onClick={e => {
          const rect = e.currentTarget.getBoundingClientRect();
          move(undefined);
          sample?.((e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height, e.shiftKey, e.altKey);
        }}
        onFocus={() => move({ x: Math.floor(width/2), y: Math.floor(height/2) })}
        onBlur={() => move(undefined)}
        onKeyDown={e => {
          if (!sample) return;
          const { x, y } = cursor ?? { x: 0, y: 0 };
          if (e.key === 'Enter') sample((x+.5)/width, (y+.5)/height, e.shiftKey, e.altKey);
          else if (e.key.startsWith('Arrow')) {
            const step = e.shiftKey ? 10 : 1;
            move({
              x: Math.min(width-1, Math.max(0, x + (e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0))),
              y: Math.min(height-1, Math.max(0, y + (e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0))),
            });
          } else return;
          e.preventDefault();
        }} />
      {sample && cursor && <i className="sample-cursor" style={{
        left: (cursor.x+.5)/width*100+'%', top: (cursor.y+.5)/height*100+'%',
      }} />}
    </div></div>
    {hint}
  </div>;
}
