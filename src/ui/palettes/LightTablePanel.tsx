import { useEffect, useRef, useState } from 'react';
import { composite } from '../../core/compositor';
import {
  MAX_LIGHT_TABLE_SLOTS,
  addLightTableSlot,
  createLightTableState,
  removeLightTableSlot,
  renderLightTableComposite,
  resetLightTableSlotTransform,
  setLightTableEnabled,
  updateLightTableSlot,
  type LightTableTint,
} from '../../domain/anim/light-table';
import { useStore } from '../../state/store';

const TINT_OPTIONS: readonly { value: LightTableTint; label: string }[] = [
  { value: 'none', label: 'なし' },
  { value: 'cyan', label: 'シアン' },
  { value: 'magenta', label: 'マゼンタ' },
  { value: 'amber', label: 'アンバー' },
];

function signedRotation(deg: number): number {
  return deg > 180 ? deg - 360 : deg;
}

function frameRgba(frameIndex: number): Uint8ClampedArray | null {
  const { doc, timeline } = useStore.getState();
  const frame = timeline.frames[frameIndex];
  if (!frame) return null;
  const layers = frameIndex === timeline.currentIndex ? doc.layers : frame.layers;
  return composite({ ...doc, layers }).data;
}

function clearPreview(canvas: HTMLCanvasElement): void {
  try {
    canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
  } catch {
    // The canvas context may be unavailable.
  }
}

export function LightTablePanel() {
  const [state, setState] = useState(createLightTableState);
  const [addFrameIndex, setAddFrameIndex] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const doc = useStore((store) => store.doc);
  const timeline = useStore((store) => store.timeline);
  const rev = useStore((state) => state.rev);
  const frameCount = timeline.frames.length;

  useEffect(() => {
    if (addFrameIndex >= frameCount) setAddFrameIndex(Math.max(0, frameCount - 1));
  }, [addFrameIndex, frameCount]);

  useEffect(() => {
    if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return;
    const canvas = canvasRef.current;
    const { width, height } = doc;
    if (!canvas) return;
    if (width <= 0 || height <= 0 || !Number.isInteger(width) || !Number.isInteger(height)) {
      clearPreview(canvas);
      return;
    }
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx || typeof ctx.createImageData !== 'function' || typeof ctx.putImageData !== 'function') {
        clearPreview(canvas);
        return;
      }
      const base = composite(doc).data;
      const rendered = renderLightTableComposite(base, width, height, state, frameRgba);
      canvas.width = width;
      canvas.height = height;
      const image = ctx.createImageData(width, height);
      image.data.set(rendered);
      ctx.putImageData(image, 0, 0);
    } catch {
      clearPreview(canvas);
    }
  }, [state, doc, timeline, rev]);

  return (
    <div className="ex-card">
      <h4>アニメーション ライトテーブル</h4>
      <div className="ex-row">
        <button
          type="button"
          className={state.enabled ? 'ex-btn primary' : 'ex-btn'}
          aria-pressed={state.enabled}
          onClick={() => setState((current) => setLightTableEnabled(current, !current.enabled))}
        >
          ライトテーブル {state.enabled ? 'ON' : 'OFF'}
        </button>
        <span className="ex-status tabular-nums">{state.slots.length} / {MAX_LIGHT_TABLE_SLOTS}</span>
      </div>
      <div className="ex-row">
        <label className="ex-row" style={{ flex: 1, minWidth: 0 }}>
          <span>参照コマ</span>
          <select
            aria-label="ライトテーブル参照コマ"
            value={Math.min(addFrameIndex, Math.max(0, frameCount - 1))}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setAddFrameIndex(Number(value));
            }}
          >
            {timeline.frames.map((frame, index) => (
              <option key={frame.id} value={index}>コマ {index + 1}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="ex-btn"
          disabled={state.slots.length >= MAX_LIGHT_TABLE_SLOTS || frameCount === 0}
          onClick={() => setState((current) => addLightTableSlot(current, { frameIndex: addFrameIndex }))}
        >
          ＋ スロット追加
        </button>
      </div>
      {state.slots.length === 0 && <div className="ex-status">参照コマを追加すると中心に重ねて表示します。</div>}
      {state.slots.map((slot) => (
        <div key={slot.id} className="ex-card" style={{ gap: 4 }}>
          <div className="ex-row">
            <label className="ex-row" style={{ flex: 1 }}>
              <input
                type="checkbox"
                checked={slot.visible}
                aria-label={`${slot.label} を表示`}
                onChange={(event) => {
                  const value = event.currentTarget.checked;
                  setState((current) => updateLightTableSlot(current, slot.id, { visible: value }));
                }}
              />
              <input
                type="text"
                aria-label="スロット名"
                value={slot.label}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setState((current) => updateLightTableSlot(current, slot.id, { label: value }));
                }}
              />
            </label>
            <button
              type="button"
              className="ex-btn"
              aria-label={`${slot.label} を削除`}
              onClick={() => setState((current) => removeLightTableSlot(current, slot.id))}
            >
              削除
            </button>
          </div>
          <div className="ex-row">
            <label className="ex-row" style={{ flex: 1 }}>
              <span>色調</span>
              <select
                aria-label="ライトテーブル色調"
                value={slot.tint}
                onChange={(event) => {
                  const value = event.currentTarget.value as LightTableTint;
                  setState((current) => updateLightTableSlot(current, slot.id, { tint: value }));
                }}
              >
                {TINT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
            <label className="ex-row">
              <input
                type="checkbox"
                checked={slot.flipX}
                aria-label="左右反転"
                onChange={(event) => {
                  const value = event.currentTarget.checked;
                  setState((current) => updateLightTableSlot(current, slot.id, { flipX: value }));
                }}
              />
              <span>左右反転</span>
            </label>
          </div>
          <label className="ex-row">
            <span>不透明度 {Math.round(slot.opacity * 100)}%</span>
            <input
              type="range" min={0} max={1} step={0.05} value={slot.opacity}
              onChange={(event) => {
                const value = event.currentTarget.valueAsNumber;
                setState((current) => updateLightTableSlot(current, slot.id, { opacity: value }));
              }}
            />
          </label>
          <label className="ex-row">
            <span>拡大 {slot.scale.toFixed(1)}x</span>
            <input
              type="range" min={0.1} max={8} step={0.1} value={slot.scale}
              onChange={(event) => {
                const value = event.currentTarget.valueAsNumber;
                setState((current) => updateLightTableSlot(current, slot.id, { scale: value }));
              }}
            />
          </label>
          <label className="ex-row">
            <span>回転 {Math.round(signedRotation(slot.rotationDeg))}°</span>
            <input
              type="range" min={-180} max={180} step={1} value={signedRotation(slot.rotationDeg)}
              onChange={(event) => {
                const value = event.currentTarget.valueAsNumber;
                setState((current) => updateLightTableSlot(current, slot.id, { rotationDeg: value }));
              }}
            />
          </label>
          <label className="ex-row">
            <span>X {Math.round(slot.offsetX)}</span>
            <input
              type="range" min={-200} max={200} step={1} value={slot.offsetX}
              onChange={(event) => {
                const value = event.currentTarget.valueAsNumber;
                setState((current) => updateLightTableSlot(current, slot.id, { offsetX: value }));
              }}
            />
          </label>
          <label className="ex-row">
            <span>Y {Math.round(slot.offsetY)}</span>
            <input
              type="range" min={-200} max={200} step={1} value={slot.offsetY}
              onChange={(event) => {
                const value = event.currentTarget.valueAsNumber;
                setState((current) => updateLightTableSlot(current, slot.id, { offsetY: value }));
              }}
            />
          </label>
          <button
            type="button"
            className="ex-btn"
            onClick={() => setState((current) => resetLightTableSlotTransform(current, slot.id))}
          >
            配置をリセット
          </button>
        </div>
      ))}
      <canvas
        ref={canvasRef}
        aria-label="ライトテーブル合成プレビュー"
        style={{
          maxWidth: '100%',
          maxHeight: 180,
          background: 'var(--studio-bg)',
          border: '1px solid var(--studio-border)',
        }}
      />
    </div>
  );
}

export default LightTablePanel;
