/**
 * 3D デッサン人形の性別ベース切替・2D 体型パッド・腰幅/手足長スライダーと体型プレビュー。
 * ExStudioDock(遅延ロード)からだけ読み込む。
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type KeyboardEvent, type PointerEvent, type ReactNode, type SetStateAction } from 'react';
import { uid } from '../../core/document';
import {
  applyPhysiqueToMannequin,
  createDefaultMannequin,
  createMannequinProjection,
  DEFAULT_MANNEQUIN_CAMERA,
  getMannequinLimbPositions,
  MANNEQUIN_BUILTIN_POSE_PRESETS,
  MANNEQUIN_CAMERA_LIMITS,
  MANNEQUIN_CAMERA_PRESETS,
  MANNEQUIN_GENDER_PRESETS,
  MANNEQUIN_FK_JOINTS,
  mannequinBoneRadius,
  poseMannequin,
  sanitizeMannequinCameraValue,
  sanitizeMannequinPose,
  sanitizeMannequinPosePresets,
  vec3Add,
  vec3Cross,
  vec3Dot,
  vec3Len,
  vec3Scale,
  vec3Sub,
  type MannequinCameraPose,
  type MannequinGender,
  type MannequinIkLimb,
  type MannequinPhysique,
  type MannequinPose,
  type MannequinPosePreset,
  type Vec3,
} from '../../domain/scene3d/mannequin';

type SetPhysique = Dispatch<SetStateAction<MannequinPhysique>>;
type SetIkTargets = Dispatch<SetStateAction<Partial<Record<MannequinIkLimb, Vec3>>>>;
type SetCamera = Dispatch<SetStateAction<MannequinCameraPose>>;

const GENDERS: readonly (readonly [MannequinGender, string])[] = [['male', '男性'], ['female', '女性'], ['child', '子供']];
const PREVIEW_W = 140;
const PREVIEW_H = 180;
const FLOOR_NEAR = 0.15;
const FLOOR_STEP = 0.4;
const FLOOR_RADIUS = 1.2;
const PAD_STEP = 0.1;
const IK_HANDLE_RADIUS = 10;
const IK_HANDLES = [['handL', '左手IK'], ['handR', '右手IK'], ['footL', '左足IK'], ['footR', '右足IK']] as const;
const IK_DIRECTIONS: Partial<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1],
};

interface IkDrag {
  readonly button: HTMLButtonElement;
  readonly pointerId: number;
  readonly moveTo: (clientX: number, clientY: number) => void;
}

interface OrbitDrag {
  readonly canvas: HTMLCanvasElement;
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly yaw: number;
  readonly pitch: number;
}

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
  const line = { position: 'absolute', background: 'var(--studio-control-border)', pointerEvents: 'none' } as const;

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

function projectFloor(projection: ReturnType<typeof createMannequinProjection>, cameraPosition: Vec3, y: number) {
  // project() clamps depth for the mannequin renderer. Use unclamped depth for clipping.
  const forward = vec3Cross(projection.up, projection.right);
  const depth = (point: Vec3) => vec3Dot(vec3Sub(point, cameraPosition), forward);
  const intersectNear = (a: Vec3, b: Vec3, za: number, zb: number) =>
    vec3Add(a, vec3Scale(vec3Sub(b, a), (FLOOR_NEAR - za) / (zb - za)));

  const corners = [
    { x: -FLOOR_RADIUS, y, z: -FLOOR_RADIUS },
    { x: FLOOR_RADIUS, y, z: -FLOOR_RADIUS },
    { x: FLOOR_RADIUS, y, z: FLOOR_RADIUS },
    { x: -FLOOR_RADIUS, y, z: FLOOR_RADIUS },
  ];
  // Sutherland–Hodgman clipping against the camera near plane.
  const clipped: Vec3[] = [];
  let previous = corners[corners.length - 1];
  let previousDepth = depth(previous);
  for (const corner of corners) {
    const cornerDepth = depth(corner);
    const inside = cornerDepth >= FLOOR_NEAR;
    if (inside !== (previousDepth >= FLOOR_NEAR)) {
      clipped.push(intersectNear(previous, corner, previousDepth, cornerDepth));
    }
    if (inside) clipped.push(corner);
    previous = corner;
    previousDepth = cornerDepth;
  }
  const projected = clipped.map(projection.project);
  const polygon = projected.length >= 3 && projected.every(({ sx, sy }) => Number.isFinite(sx) && Number.isFinite(sy))
    ? projected.map(({ sx, sy }) => `${sx},${sy}`).join(' ')
    : '';

  const line = (a: Vec3, b: Vec3) => {
    const za = depth(a), zb = depth(b);
    if (za <= FLOOR_NEAR && zb <= FLOOR_NEAR) return '';
    if (za < FLOOR_NEAR || zb < FLOOR_NEAR) {
      const intersection = intersectNear(a, b, za, zb);
      if (za < FLOOR_NEAR) a = intersection;
      else b = intersection;
    }

    const start = projection.project(a), end = projection.project(b);
    if (![start.sx, start.sy, end.sx, end.sy].every(Number.isFinite)) return '';
    const dx = end.sx - start.sx, dy = end.sy - start.sy;
    // Intersect the projected segment with the SVG viewport, keeping its slope intact.
    let first = 0, last = 1;
    for (const [origin, delta, limit] of [[start.sx, dx, PREVIEW_W], [start.sy, dy, PREVIEW_H]]) {
      if (delta === 0) {
        if (origin < 0 || origin > limit) return '';
        continue;
      }
      const entry = -origin / delta;
      const exit = (limit - origin) / delta;
      first = Math.max(first, Math.min(entry, exit));
      last = Math.min(last, Math.max(entry, exit));
    }
    if (first >= last) return '';
    return `M${start.sx + dx * first} ${start.sy + dy * first}L${start.sx + dx * last} ${start.sy + dy * last}`;
  };

  let path = '';
  for (let i = -3; i <= 3; i++) {
    const offset = i * FLOOR_STEP;
    path += line({ x: offset, y, z: -FLOOR_RADIUS }, { x: offset, y, z: FLOOR_RADIUS });
    path += line({ x: -FLOOR_RADIUS, y, z: offset }, { x: FLOOR_RADIUS, y, z: offset });
  }
  return { polygon, path };
}

function PhysiquePreview({ physique, pose, groundShadow = true, onIkTargetsChange, onCameraChange }: {
  physique: MannequinPhysique;
  pose: MannequinPose;
  groundShadow?: boolean;
  onIkTargetsChange: SetIkTargets;
  onCameraChange: SetCamera;
}) {
  const previewRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragRef = useRef<IkDrag | null>(null);
  const orbitRef = useRef<OrbitDrag | null>(null);
  const { ikTargets, camYawDeg = 0, camPitchDeg = 0 } = pose;
  const base = useMemo(() => applyPhysiqueToMannequin(createDefaultMannequin('mannequin-preview'), physique), [physique]);
  const scene = useMemo(() => poseMannequin(base, pose), [base, pose]);
  const positions = getMannequinLimbPositions(scene);
  const projection = createMannequinProjection(scene.camera, PREVIEW_W, PREVIEW_H);
  // 床は IK で動かない立ち姿の足元に合わせる。
  const restFoot = getMannequinLimbPositions(base).footL;
  const floorWorldY = restFoot?.y ?? -0.85;
  const floor = projectFloor(projection, scene.camera.position, floorWorldY);
  const floorCenter = { x: 0, y: floorWorldY, z: 0 };
  const shadow = projection.project(floorCenter);
  const shadowOffset = vec3Sub(floorCenter, scene.camera.position);
  const shadowRx = 0.33 / projection.metersPerPixel(floorCenter);
  const shadowRy = shadowRx * Math.max(0.05, Math.abs(shadowOffset.y) / vec3Len(shadowOffset));

  const finishDrag = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag?.button.hasPointerCapture(drag.pointerId)) drag.button.releasePointerCapture(drag.pointerId);
  };
  const finishOrbit = () => {
    const drag = orbitRef.current;
    orbitRef.current = null;
    if (!drag) return;
    delete drag.canvas.dataset.orbiting;
    if (drag.canvas.hasPointerCapture?.(drag.pointerId)) drag.canvas.releasePointerCapture(drag.pointerId);
  };
  useLayoutEffect(() => () => { finishDrag(); finishOrbit(); }, []);

  const startOrbit = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || orbitRef.current || dragRef.current) return;
    const { currentTarget: canvas, pointerId, clientX, clientY } = event;
    canvas.setPointerCapture?.(pointerId);
    canvas.dataset.orbiting = 'true';
    orbitRef.current = { canvas, pointerId, x: clientX, y: clientY, yaw: camYawDeg, pitch: camPitchDeg };
  };

  const moveOrbit = (event: PointerEvent<HTMLCanvasElement>) => {
    const drag = orbitRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const camYawDeg = sanitizeMannequinCameraValue('camYawDeg', Math.round(drag.yaw + (event.clientX - drag.x) * 1.2));
    const camPitchDeg = sanitizeMannequinCameraValue('camPitchDeg', Math.round(drag.pitch + (event.clientY - drag.y) * 0.8));
    onCameraChange((previous) => previous.camYawDeg === camYawDeg && previous.camPitchDeg === camPitchDeg
      ? previous : { ...previous, camYawDeg, camPitchDeg });
  };

  const endOrbit = (event: PointerEvent<HTMLCanvasElement>) => {
    if (orbitRef.current?.pointerId === event.pointerId) finishOrbit();
  };

  useEffect(() => {
    const preview = previewRef.current;
    const zoom = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      event.preventDefault();
      if (dragRef.current) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? PREVIEW_H : 1;
      onCameraChange((previous) => {
        const distance = previous.camDistM * Math.exp(event.deltaY * unit * 0.002);
        const camDistM = Math.max(MANNEQUIN_CAMERA_LIMITS.camDistM.min, Math.min(MANNEQUIN_CAMERA_LIMITS.camDistM.max, distance));
        return previous.camDistM === camDistM ? previous : { ...previous, camDistM };
      });
    };
    preview?.addEventListener('wheel', zoom, { passive: false });
    return () => preview?.removeEventListener('wheel', zoom);
  }, [onCameraChange]);

  const setTarget = (limb: MannequinIkLimb, target: Vec3) =>
    onIkTargetsChange((previous) => ({ ...previous, [limb]: target }));

  const startDrag = (event: PointerEvent<HTMLButtonElement>, limb: MannequinIkLimb, point: Vec3) => {
    if (event.button !== 0 || dragRef.current || orbitRef.current) return;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const { currentTarget: button, pointerId, clientX, clientY } = event;
    button.setPointerCapture(pointerId);
    button.focus({ preventScroll: true });
    const scale = projection.metersPerPixel(point);
    const scaleX = scale * PREVIEW_W / rect.width;
    const scaleY = scale * PREVIEW_H / rect.height;
    dragRef.current = {
      button,
      pointerId,
      moveTo: (x, y) => setTarget(limb, vec3Add(point, vec3Add(
        vec3Scale(projection.right, (x - clientX) * scaleX),
        vec3Scale(projection.up, (clientY - y) * scaleY),
      ))),
    };
  };

  const dragFor = ({ currentTarget, pointerId }: PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    return drag?.button === currentTarget && drag.pointerId === pointerId ? drag : null;
  };

  const endDrag = (event: PointerEvent<HTMLButtonElement>) => {
    if (dragFor(event)) finishDrag();
  };

  const nudge = (event: KeyboardEvent<HTMLButtonElement>, limb: MannequinIkLimb, point: Vec3) => {
    const direction = IK_DIRECTIONS[event.key];
    if (!direction) return;
    event.preventDefault();
    event.stopPropagation();
    if (dragRef.current) return;
    const [dx, dy] = direction;
    const step = event.shiftKey ? 0.05 : 0.01;
    setTarget(limb, vec3Add(point, vec3Add(vec3Scale(projection.right, dx * step), vec3Scale(projection.up, dy * step))));
  };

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
  }, [physique, scene]);

  return (
    <>
      <div ref={previewRef} className="ex-physique-preview">
        <svg className="ex-physique-floor" width={PREVIEW_W} height={PREVIEW_H} aria-hidden="true">
          {floor.polygon && <polygon points={floor.polygon} />}
          <path d={floor.path} />
          {groundShadow !== false && shadow.z >= FLOOR_NEAR
            && <ellipse cx={shadow.sx} cy={shadow.sy} rx={shadowRx} ry={shadowRy} />}
        </svg>
        <canvas
          ref={canvasRef}
          width={PREVIEW_W}
          height={PREVIEW_H}
          role="img"
          aria-label="3D人形プレビュー"
          onPointerDown={startOrbit}
          onPointerMove={moveOrbit}
          onPointerUp={endOrbit}
          onPointerCancel={endOrbit}
          onLostPointerCapture={endOrbit}
        />
        {IK_HANDLES.map(([limb, label]) => {
          const point = positions[limb];
          if (!point) return null;
          const { sx, sy } = projection.project(point);
          // Keep clipped joints within reach when the preview camera is zoomed in.
          const left = Math.max(IK_HANDLE_RADIUS, Math.min(PREVIEW_W - IK_HANDLE_RADIUS, sx));
          const top = Math.max(IK_HANDLE_RADIUS, Math.min(PREVIEW_H - IK_HANDLE_RADIUS, sy));
          return (
            <button
              key={limb}
              type="button"
              className="ex-ik-handle"
              aria-label={label}
              aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Shift+ArrowLeft Shift+ArrowRight Shift+ArrowUp Shift+ArrowDown"
              title={label}
              data-active={ikTargets?.[limb] !== undefined}
              style={{ left, top }}
              onPointerDown={(event) => startDrag(event, limb, point)}
              onPointerMove={(event) => dragFor(event)?.moveTo(event.clientX, event.clientY)}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onLostPointerCapture={endDrag}
              onKeyDown={(event) => nudge(event, limb, point)}
            />
          );
        })}
      </div>
      <button
        type="button"
        className="ex-btn ex-ik-reset"
        disabled={!IK_HANDLES.some(([limb]) => ikTargets?.[limb] !== undefined)}
        onClick={() => { finishDrag(); onIkTargetsChange({}); }}
      >
        IKリセット
      </button>
      <span className="ex-status">ドラッグで回転・ホイールでズーム</span>
    </>
  );
}

/** カード先頭: 性別ベース切替・体型プレビュー・2D 体型パッド。 */
export function MannequinBodyPicker({ physique, pose, groundShadow = true, onChange, onStatus, onIkTargetsChange, onCameraChange, children }: {
  physique: MannequinPhysique;
  pose: MannequinPose;
  groundShadow?: boolean;
  onChange: SetPhysique;
  onStatus(message: string): void;
  onIkTargetsChange: SetIkTargets;
  onCameraChange: SetCamera;
  /** 3D ビュー直下に置く操作。 */
  children?: ReactNode;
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
      <PhysiquePreview
        physique={physique}
        pose={pose}
        groundShadow={groundShadow}
        onIkTargetsChange={onIkTargetsChange}
        onCameraChange={onCameraChange}
      />
      {children}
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

const CAMERA_SLIDERS = [
  ['camYawDeg', '水平回転'],
  ['camPitchDeg', '上下角度'],
  ['camFovDeg', '視野角'],
] as const;

export function MannequinCameraControls({ camera, onCameraChange, onSyncPerspectiveRuler, children }: {
  camera: MannequinCameraPose;
  onCameraChange: SetCamera;
  onSyncPerspectiveRuler?: () => void;
  children: ReactNode;
}) {
  return (
    <fieldset className="ex-mannequin-controls">
      <legend>カメラ</legend>
      <div className="ex-mannequin-presets" role="group" aria-label="カメラアングル">
        {MANNEQUIN_CAMERA_PRESETS.map(({ id, name, camYawDeg, camPitchDeg }) => (
          <button
            key={id}
            type="button"
            className="ex-btn"
            aria-pressed={camera.camYawDeg === camYawDeg && camera.camPitchDeg === camPitchDeg}
            onClick={() => onCameraChange((previous) => ({ ...previous, camYawDeg, camPitchDeg }))}
          >
            {name}
          </button>
        ))}
      </div>
      {CAMERA_SLIDERS.map(([key, label]) => {
        const value = `${camera[key]}°`;
        return (
          <label key={key} className="ex-row ex-row-value">
            <span>{label}</span>
            <input
              type="range"
              aria-label={'3D' + label}
              aria-valuetext={value}
              {...MANNEQUIN_CAMERA_LIMITS[key]}
              step={1}
              value={camera[key]}
              onChange={(event) => {
                const next = Number(event.currentTarget.value);
                onCameraChange((previous) => ({ ...previous, [key]: next }));
              }}
            />
            <span className="tabular-nums">{value}</span>
          </label>
        );
      })}
      {children}
      <button type="button" className="ex-btn" onClick={() => onCameraChange(DEFAULT_MANNEQUIN_CAMERA)}>
        カメラリセット
      </button>
      {onSyncPerspectiveRuler && (
        <button type="button" className="ex-btn" onClick={onSyncPerspectiveRuler}>パース定規へ同期</button>
      )}
    </fieldset>
  );
}

const MANNEQUIN_POSE_STORAGE_KEY = 'hitpaint.mannequin-poses.v1';
const EXTRA_POSES: readonly MannequinPosePreset[] = [
  { id: 'action', name: 'アクション', pose: { armLeftDeg: -55, armRightDeg: 70, headTiltDeg: -15, camDistM: 2.6 } },
  { id: 'wave', name: '挙手', pose: { armLeftDeg: -85, armRightDeg: -85, headTiltDeg: 10, camDistM: 3.2 } },
];

function readSavedPoses(): MannequinPosePreset[] {
  const saved = window.localStorage.getItem(MANNEQUIN_POSE_STORAGE_KEY);
  if (!saved) return [];
  try {
    return sanitizeMannequinPosePresets(JSON.parse(saved));
  } catch {
    return [];
  }
}

/** 腕・頭の傾きと IK 目標が一致するか。カメラは比較しない(カメラアングル側の状態)。 */
function isSameBodyPose(a: MannequinPose, b: MannequinPose): boolean {
  return a.armLeftDeg === b.armLeftDeg
    && a.armRightDeg === b.armRightDeg
    && a.headTiltDeg === b.headTiltDeg
    && (a.headPitchDeg ?? 0) === (b.headPitchDeg ?? 0)
    && MANNEQUIN_FK_JOINTS.every(({ id }) => {
      const p = a.jointAngles?.[id], q = b.jointAngles?.[id];
      return (p?.pitchDeg ?? 0) === (q?.pitchDeg ?? 0) && (p?.yawDeg ?? 0) === (q?.yawDeg ?? 0)
        && (p?.rollDeg ?? 0) === (q?.rollDeg ?? 0);
    })
    && IK_HANDLES.every(([limb]) => {
      const p = a.ikTargets?.[limb];
      const q = b.ikTargets?.[limb];
      return p?.x === q?.x && p?.y === q?.y && p?.z === q?.z;
    });
}

export function MannequinPosePresets({ pose, onApply, onStatus }: {
  pose: MannequinPose;
  onApply(pose: MannequinPose): void;
  onStatus(message: string): void;
}) {
  const nameId = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const savedSelect = useRef<HTMLSelectElement>(null);
  const [name, setName] = useState('');
  const [presets, setPresets] = useState<MannequinPosePreset[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    try {
      setPresets(readSavedPoses());
    } catch {
      setError('保存済みポーズを読み込めませんでした');
    }
  }, []);

  const selected = presets.find(({ id }) => id === selectedId) ?? presets[0];
  const apply = (preset: MannequinPosePreset, message = `${preset.name}を適用しました`) => {
    onApply(preset.pose);
    onStatus(message);
  };
  const presetButton = (preset: MannequinPosePreset, message?: string) => (
    <button
      key={preset.id}
      type="button"
      className="ex-btn"
      aria-pressed={isSameBodyPose(pose, preset.pose)}
      onClick={() => apply(preset, message)}
    >
      {preset.name}
    </button>
  );
  const writePresets = (next: MannequinPosePreset[]) => {
    window.localStorage.setItem(MANNEQUIN_POSE_STORAGE_KEY, JSON.stringify(next));
    setPresets(next);
    setError('');
  };
  const save = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      const preset = { id: uid('pose'), name: trimmed, pose: sanitizeMannequinPose(pose) };
      writePresets([...readSavedPoses(), preset]);
      setSelectedId(preset.id);
      setName('');
      nameInput.current?.focus();
      onStatus(`${trimmed}を保存しました`);
    } catch {
      setError('ポーズを保存できませんでした');
    }
  };
  const remove = (preset: MannequinPosePreset) => {
    try {
      const next = readSavedPoses().filter(({ id }) => id !== preset.id);
      writePresets(next);
      if (next.length) savedSelect.current?.focus();
      else nameInput.current?.focus();
      onStatus(`${preset.name}を削除しました`);
    } catch {
      setError('ポーズを削除できませんでした');
    }
  };

  return (
    <fieldset className="ex-mannequin-controls">
      <legend>ポーズプリセット</legend>
      <div className="ex-mannequin-presets">{MANNEQUIN_BUILTIN_POSE_PRESETS.map((preset) => presetButton(preset))}</div>
      <details>
        <summary>その他のポーズ</summary>
        <div className="ex-mannequin-presets">
          {EXTRA_POSES.map((preset) => presetButton(preset, `3Dポーズ適用: ${preset.id}`))}
        </div>
      </details>
      <form className="ex-row" onSubmit={(event) => { event.preventDefault(); save(); }}>
        <label htmlFor={nameId}>ポーズ名</label>
        <input type="text" ref={nameInput} id={nameId} value={name} onChange={(event) => setName(event.target.value)} />
        <button type="submit" className="ex-btn" disabled={!name.trim()}>保存</button>
      </form>
      {selected ? (
        <div className="ex-row">
          <select ref={savedSelect} aria-label="保存済みポーズ" value={selected.id} onChange={(event) => setSelectedId(event.target.value)}>
            {presets.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
          <button type="button" className="ex-btn" onClick={() => apply(selected)}>適用</button>
          <button type="button" className="ex-btn" onClick={() => remove(selected)}>削除</button>
        </div>
      ) : !error && <span className="ex-status">保存済みポーズなし</span>}
      {error && <span role="alert" className="ex-status">{error}</span>}
    </fieldset>
  );
}
