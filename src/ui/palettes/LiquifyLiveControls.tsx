import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { pixelRevision } from '../../core/pixel-revisions';
import { createLiquifyContext, GpuLiquifySession } from '../../platform/browser/gpu-liquify';
import { useStore } from '../../state/store';
import type { LiquifyMode } from '../../tools/liquify-ex';

const modes = [
  ['push', '押す'], ['bloat', '膨らませる'], ['pinch', 'つまむ'],
  ['twirl-cw', '右回転'], ['twirl-ccw', '左回転'], ['reconstruct', '復元'],
] as const;

export function LiquifyLiveControls() {
  const { width, height, layers, activeLayerId } = useStore(s => s.doc);
  const layer = layers.find(l => l.id === activeLayerId);
  const pixels = layer?.kind === 'raster' && !layer.locked && !layer.textData && !layer.vectorData
    && !layer.shapeData && !layer.balloonData ? layer.pixels : undefined;
  const revision = useStore(() => pixels && pixelRevision(pixels));
  const [mode, setMode] = useState<LiquifyMode>('push');
  const [radius, setRadius] = useState(64);
  const [strength, setStrength] = useState(50);
  const [cpuOnly, setCpuOnly] = useState(typeof WebGL2RenderingContext === 'undefined');
  const scale = cpuOnly ? 1 : Math.min(1, 640 / Math.max(width, height));
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const canvas = useRef<HTMLCanvasElement>(null);
  const session = useRef<GpuLiquifySession | null>(null);
  const drag = useRef<{ pointerId: number; x: number; y: number } | null>(null);

  useLayoutEffect(() => {
    setDirty(false);
    setError('');
    if (!canvas.current || !pixels) return;
    const gl = cpuOnly ? null : createLiquifyContext(canvas.current);
    const live = new GpuLiquifySession({ width, height, pixels, gl });
    if (!cpuOnly && live.backend === 'cpu') {
      // A canvas bound to WebGL cannot acquire a 2D context. Remount it for CPU preview.
      live.dispose();
      setCpuOnly(true);
      return;
    }
    session.current = live;
    live.renderPreviewToCanvas(canvas.current);
    return () => {
      drag.current = null;
      session.current = null;
      live.dispose();
    };
  }, [pixels, width, height, revision, activeLayerId, cpuOnly]);

  const dab = (e: PointerEvent<HTMLCanvasElement>) => {
    const prev = drag.current;
    if (e.type === 'pointerdown') {
      if (prev || e.button !== 0) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } else if (!prev || prev.pointerId !== e.pointerId) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = Math.max(0, Math.min(width - 1, (e.clientX - rect.left) * width / rect.width - 0.5));
    const y = Math.max(0, Math.min(height - 1, (e.clientY - rect.top) * height / rect.height - 0.5));
    drag.current = { pointerId: e.pointerId, x, y };
    const dx = prev ? x - prev.x : 0, dy = prev ? y - prev.y : 0;
    if (mode === 'push' && !dx && !dy) return;
    if (session.current?.applyDab({ mode, x, y, dx, dy, radius, strength: strength / 100 })) {
      session.current.renderPreviewToCanvas(e.currentTarget);
      setDirty(true);
    }
  };
  const end = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerId === drag.current?.pointerId) drag.current = null;
  };
  const reset = () => {
    const live = session.current;
    live?.reset();
    setDirty(false);
    if (!cpuOnly && live?.backend === 'cpu') {
      setCpuOnly(true);
      return;
    }
    if (canvas.current) live?.renderPreviewToCanvas(canvas.current);
  };
  const commit = () => {
    const state = useStore.getState();
    const current = state.doc.layers.find(l => l.id === state.doc.activeLayerId);
    if (!pixels || !session.current || current?.id !== activeLayerId || current.locked
      || current.pixels !== pixels || revision !== pixelRevision(pixels) || state.isStroking) return;
    let result;
    try {
      result = session.current.commit();
    } catch {
      setError('プレビューを取得できません。ツールを開き直してください。');
      return;
    }
    const before = pixels.slice();
    pixels.set(result);
    state.commitEdit('ゆがみ (ライブ)', activeLayerId, before);
    setDirty(false);
  };

  return (
    <div className="ex-card">
      <h4>ライブゆがみ {pixels && <span className="ex-status">{cpuOnly ? 'CPU' : 'WebGL2'}</span>}</h4>
      {!pixels ? <span className="ex-status">編集可能なラスターレイヤーを選択してください</span> : <>
        <label className="ex-row">
          <span>モード</span>
          <select aria-label="ライブゆがみモード" value={mode} onChange={e => setMode(e.target.value as LiquifyMode)}>
            {modes.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="ex-row ex-row-value">
          <span>半径</span>
          <input type="range" aria-label="ゆがみ半径" min={1} max={512} value={radius} onChange={e => setRadius(Number(e.target.value))} />
          <span className="tabular-nums">{radius}px</span>
        </label>
        <label className="ex-row ex-row-value">
          <span>強さ</span>
          <input type="range" aria-label="ゆがみ強さ" min={0} max={100} value={strength} onChange={e => setStrength(Number(e.target.value))} />
          <span className="tabular-nums">{strength}%</span>
        </label>
        <canvas key={cpuOnly ? 'cpu' : 'gpu'} ref={canvas} aria-label="ゆがみプレビュー"
          width={Math.max(1, Math.round(width * scale))} height={Math.max(1, Math.round(height * scale))}
          style={{ width: '100%', maxWidth: 240 * width / height, height: 'auto', alignSelf: 'center',
            background: 'var(--studio-bg)', touchAction: 'none', cursor: 'crosshair' }}
          onPointerDown={dab} onPointerMove={dab} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} />
        <div className="ex-row">
          <button type="button" className="ex-btn" disabled={!dirty} onClick={reset}>ゆがみリセット</button>
          <button type="button" className="ex-btn" disabled={!dirty} onClick={commit}>ゆがみ確定</button>
        </div>
        {error && <span role="alert" className="ex-status">{error}</span>}
      </>}
    </div>
  );
}
