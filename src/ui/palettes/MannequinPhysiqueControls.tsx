/**
 * 3D デッサン人形の性別ベース切替・2D 体型パッド・腰幅/手足長スライダーと体型プレビュー。
 * ExStudioDock(遅延ロード)からだけ読み込む。
 */
import { useEffect, useRef, type Dispatch, type KeyboardEvent, type PointerEvent, type SetStateAction } from 'react';
import {
  applyPhysiqueToMannequin,
  createDefaultMannequin,
  MANNEQUIN_GENDER_PRESETS,
  mannequinBoneRadius,
  poseMannequin,
  type MannequinGender,
  type MannequinPhysique,
  type MannequinPose,
} from '../../domain/scene3d/mannequin';

type SetPhysique = Dispatch<SetStateAction<MannequinPhysique>>;

const GENDERS: readonly (readonly [MannequinGender, string])[] = [['male', '男性'], ['female', '女性'], ['child', '子供']];
const PREVIEW_W = 140;
const PREVIEW_H = 180;
const PAD_STEP = 0.1;

const clampAxis = (v: number) => Math.round(Math.max(-1, Math.min(1, v)) * 100) / 100;
const signed = (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(2)}`;

function PhysiquePad({ physique, onChange }: { physique: MannequinPhysique; onChange: SetPhysique }) {
  const endDragRef = useRef<(() => void) | null>(null);
  useEffect(() => () => endDragRef.current?.(), []);

  const set = (weight: number, muscle: number) =>
    onChange((prev) => ({ ...prev, weight: clampAxis(weight), muscle: clampAxis(muscle) }));

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    endDragRef.current?.();
    const pad = e.currentTarget;
    const { pointerId } = e;
    pad.focus();
    try { pad.setPointerCapture(pointerId); } catch { /* 合成イベントでは capture できない */ }

    const moveTo = (clientX: number, clientY: number) => {
      const rect = pad.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      set(((clientX - rect.left) / rect.width) * 2 - 1, 1 - ((clientY - rect.top) / rect.height) * 2);
    };
    const onMove = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (ev.buttons === 0) end();
      else moveTo(ev.clientX, ev.clientY);
    };
    const onEnd = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId === pointerId) end();
    };
    const onLost = (ev: Event) => {
      if ((ev as globalThis.PointerEvent).pointerId === pointerId) end();
    };
    const end = () => {
      endDragRef.current = null;
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onEnd, true);
      window.removeEventListener('pointercancel', onEnd, true);
      window.removeEventListener('lostpointercapture', onLost, true);
      window.removeEventListener('blur', end);
      try { pad.releasePointerCapture(pointerId); } catch { /* 解放済み */ }
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onEnd, true);
    window.addEventListener('pointercancel', onEnd, true);
    window.addEventListener('lostpointercapture', onLost, true);
    window.addEventListener('blur', end);
    endDragRef.current = end;
    moveTo(e.clientX, e.clientY);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const delta: Record<string, readonly [number, number]> = {
      ArrowLeft: [-PAD_STEP, 0],
      ArrowRight: [PAD_STEP, 0],
      ArrowUp: [0, PAD_STEP],
      ArrowDown: [0, -PAD_STEP],
    };
    const step = delta[e.key];
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    onChange((prev) => ({ ...prev, weight: clampAxis(prev.weight + step[0]), muscle: clampAxis(prev.muscle + step[1]) }));
  };

  const left = `${(physique.weight + 1) * 50}%`;
  const top = `${(1 - physique.muscle) * 50}%`;
  const line = { position: 'absolute', background: 'var(--studio-border)', pointerEvents: 'none' } as const;

  return (
    <div className="ex-physique">
      <span className="ex-status ex-physique-top">筋肉質</span>
      <span className="ex-status ex-physique-left">細身</span>
      <div
        role="slider"
        tabIndex={0}
        className="ex-physique-pad"
        aria-label="3D体型パッド"
        aria-valuemin={-1}
        aria-valuemax={1}
        aria-valuenow={physique.weight}
        aria-valuetext={`細身とふくよか ${signed(physique.weight)}、華奢と筋肉質 ${signed(physique.muscle)}`}
        onPointerDown={handlePointerDown}
        onKeyDown={handleKeyDown}
        onDoubleClick={() => set(0, 0)}
      >
        <div style={{ ...line, left, top: 0, width: 1, height: '100%' }} />
        <div style={{ ...line, top, left: 0, height: 1, width: '100%' }} />
        <div className="ex-physique-dot" style={{ left, top }} />
      </div>
      <span className="ex-status ex-physique-right">ふくよか</span>
      <span className="ex-status ex-physique-bottom">華奢</span>
      <output className="ex-status ex-physique-readout">
        体型 {signed(physique.weight)} / 筋肉 {signed(physique.muscle)}
      </output>
    </div>
  );
}

function PhysiquePreview({ physique, pose }: { physique: MannequinPhysique; pose: MannequinPose }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const { armLeftDeg, armRightDeg, headTiltDeg, camDistM } = pose;

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      import('../../domain/scene3d/scene3d-software-gbuffer'),
      import('../../domain/scene3d/lt-conversion'),
    ]).then(([{ renderMannequinToGBuffer }, { convertLtRegion }]) => {
      const ctx = cancelled ? null : canvasRef.current?.getContext('2d');
      if (!ctx || typeof ctx.createImageData !== 'function') return;
      const img = ctx.createImageData(PREVIEW_W, PREVIEW_H);
      if (!img?.data) return;
      const scene = poseMannequin(
        applyPhysiqueToMannequin(createDefaultMannequin('mannequin-preview'), physique),
        { armLeftDeg, armRightDeg, headTiltDeg, camDistM },
      );
      const gbuf = renderMannequinToGBuffer(scene, PREVIEW_W, PREVIEW_H, {
        radiusFor: (id) => mannequinBoneRadius(id, physique),
      });
      const { lineMask } = convertLtRegion(gbuf);
      for (let i = 0; i < lineMask.length; i += 1) {
        if (gbuf.objectId[i] === 0 && lineMask[i] === 0) continue;
        const shade = lineMask[i] === 255 ? 24 : Math.round(90 + 150 * (gbuf.luminance?.[i] ?? 1));
        img.data.set([shade, shade, shade, 255], i * 4);
      }
      ctx.putImageData(img, 0, 0);
    }).catch((err: unknown) => console.error(err));
    return () => { cancelled = true; };
  }, [physique, armLeftDeg, armRightDeg, headTiltDeg, camDistM]);

  return <canvas ref={canvasRef} className="ex-physique-preview" width={PREVIEW_W} height={PREVIEW_H} role="img" aria-label="3D人形プレビュー" />;
}

/** カード先頭: 性別ベース切替・体型プレビュー・2D 体型パッド。 */
export function MannequinBodyPicker({ physique, pose, onChange, onStatus }: {
  physique: MannequinPhysique;
  pose: MannequinPose;
  onChange: SetPhysique;
  onStatus(message: string): void;
}) {
  return (
    <>
      <div className="ex-row" role="group" aria-labelledby="ex-physique-gender">
        <span id="ex-physique-gender">性別ベース</span>
        {GENDERS.map(([gender, label]) => (
          <button
            key={gender}
            type="button"
            className="ex-btn"
            aria-pressed={physique.gender === gender}
            onClick={() => {
              onChange(MANNEQUIN_GENDER_PRESETS[gender]);
              onStatus(`3D素体を切替: ${label}`);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <PhysiquePreview physique={physique} pose={pose} />
      <PhysiquePad physique={physique} onChange={onChange} />
    </>
  );
}

/** 腰幅・手足長と、現在の性別プリセットへ戻すボタン。 */
export function MannequinPhysiqueSliders({ physique, onChange }: { physique: MannequinPhysique; onChange: SetPhysique }) {
  const slider = (key: 'hipWidth' | 'limbLength', label: string, name: string, max: number) => (
    <label className="ex-row">
      <span>{label} ({physique[key].toFixed(2)}×)</span>
      <input
        type="range"
        aria-label={name}
        min={0.7}
        max={max}
        step={0.01}
        value={physique[key]}
        onChange={(e) => {
          const value = Number(e.target.value);
          onChange((prev) => ({ ...prev, [key]: value }));
        }}
      />
    </label>
  );
  return (
    <>
      {slider('hipWidth', '腰幅', '3D腰幅', 1.5)}
      {slider('limbLength', '手足長', '3D手足長', 1.4)}
      <div className="ex-row">
        <button type="button" className="ex-btn" onClick={() => onChange(MANNEQUIN_GENDER_PRESETS[physique.gender])}>
          体型リセット
        </button>
      </div>
    </>
  );
}
