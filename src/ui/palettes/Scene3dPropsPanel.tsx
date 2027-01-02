import { PBR_MATERIAL_PRESETS, type PbrMaterialPreset } from '../../domain/scene3d/pbr-lighting';
import { pbrOptions, type PbrState } from './scene3d-settings';
import { useEffect, useRef, useState } from 'react';
import { createRasterLayer } from '../../core/document';
import { HAND_POSE_PRESETS, computeHandJoints3D, type HandPosePreset } from '../../domain/scene3d/hand-poses';
import { convertLtRegion } from '../../domain/scene3d/lt-conversion';
import { createMannequinProjection, type Vec3 } from '../../domain/scene3d/mannequin';
import {
  renderPrimitivesScene, renderPrimitivesToGBuffer,
  type DirectionalLight, type PrimitiveInstance, type PrimitiveKind,
} from '../../domain/scene3d/primitives';
import { useStore } from '../../state/store';

const KIND_LABELS = { cube: '立方体', sphere: '球体', cylinder: '円柱', 'room-box': '部屋ボックス' } as const;
const KINDS = Object.keys(KIND_LABELS) as PrimitiveKind[];
const PROP_LIMIT = 12;

function newPrimitive(kind: PrimitiveKind, existing: readonly PrimitiveInstance[]): PrimitiveInstance | undefined {
  const room = kind === 'room-box';
  const used = new Set(existing.map(({ objectId }) => objectId));
  const slot = room ? PROP_LIMIT : Array.from({ length: PROP_LIMIT }, (_, i) => i).find(i => !used.has(i + 1));
  if (slot === undefined || used.has(slot + 1)) return;
  const size = 0.68;
  return {
    id: String(slot + 1), objectId: slot + 1, kind, yawDeg: room ? 0 : -12,
    position: room ? { x: 0, y: 1.25, z: 0 } : {
      x: [0, -0.9, 0.9, -1.8, 1.8, -1.35, 1.35, -0.45, 0.45, 0, -1, 1][slot],
      y: size / 2,
      z: [0, 0.2, 0.2, 0.2, 0.2, -0.95, -0.95, -0.95, -0.95, 1.12, 1.12, 1.12][slot],
    },
    scale: room ? { x: 4.6, y: 2.5, z: 3.6 } : { x: size, y: size, z: size },
  };
}

function sceneCamera(width: number, height: number) {
  return { distM: 5.8 * Math.max(1, height / width), yawDeg: 20, pitchDeg: 24, fovDeg: 42 };
}

function ValueControl({ label, value, min, max, step = 1, onChange }: {
  label: string; value: number; min: number; max: number; step?: number; onChange: (value: number) => void;
}) {
  return (
    <label className="ex-row ex-row-value">
      <span>{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={e => onChange(e.currentTarget.valueAsNumber)} />
      <span className="tabular-nums" aria-hidden="true">{step === 1 ? value + "°" : value.toFixed(step === 0.005 ? 3 : 2)}</span>
    </label>
  );
}

function HandPreview({ pose, view, yaw, silhouette }: {
  pose: HandPosePreset; view: 'planar' | 'perspective'; yaw: number; silhouette: boolean;
}) {
  const angle = yaw * Math.PI / 180;
  const perspective = createMannequinProjection({
    position: { x: Math.sin(angle) * 0.34, y: 0.14, z: Math.cos(angle) * 0.34 },
    yawDeg: yaw, pitchDeg: 10, rollDeg: 0, fovYDeg: 42, orthographic: false,
  }, 200, 132);
  const project = (point: Vec3) => view === 'planar'
    ? { sx: 100 + point.x * 510, sy: 109 - point.y * 510 }
    : perspective.project(point);
  const fingers = computeHandJoints3D(pose.curl, pose.spread, 'right');
  const wrist = [{ x: -0.023, y: 0, z: 0 }, { x: 0.022, y: 0, z: 0 }];
  const palm = [...wrist, ...fingers.map(({ joints }) => joints[0]).reverse()];
  const points = (vertices: readonly Vec3[]) => vertices.map(vertex => {
    const { sx, sy } = project(vertex);
    return `${sx},${sy}`;
  }).join(' ');

  return (
    <svg role="img" aria-label={`${pose.label}のプレビュー`} viewBox="0 0 200 132" width="100%" height={132}
      style={{ background: 'var(--studio-bg)', color: 'var(--studio-text)' }}>
      <polygon points={points(palm)} fill={silhouette ? 'currentColor' : 'none'} stroke="currentColor"
        strokeWidth={silhouette ? 6 : 1.25} strokeLinejoin="round" />
      {fingers.map(({ finger, joints }) => (
        <g key={finger} stroke="currentColor" fill="none" strokeLinecap="round">
          {silhouette ? joints.slice(1).map((tip, i) => (
            <polyline key={i} points={points([joints[i], tip])} strokeWidth={(finger === 4 ? 8 : 10) - i * 1.5} />
          )) : (
            <>
              <polyline points={points([{ x: 0, y: 0, z: 0 }, ...joints])} strokeWidth={1.25} />
              {joints.map((joint, i) => {
                const { sx, sy } = project(joint);
                return <circle key={i} cx={sx} cy={sy} r={2} fill="var(--studio-bg)" />;
              })}
            </>
          )}
        </g>
      ))}
    </svg>
  );
}

export default function Scene3dPropsPanel({ onStatus, pbr, onPbrChange }: {
  onStatus: (message: string) => void;
  pbr: PbrState;
  onPbrChange: (state: PbrState) => void;
}) {
  const options = pbrOptions(pbr);
  const change = (values: Partial<PbrState>) => onPbrChange({ ...pbr, ...values });
  const [primitives, setPrimitives] = useState<PrimitiveInstance[]>([]);
  const [kind, setKind] = useState<PrimitiveKind>('cube');
  const [light, setLight] = useState<DirectionalLight>({
    azimuthDeg: -35, elevationDeg: 40, intensity: 1, castGroundShadow: true,
  });
  const [handPose, setHandPose] = useState(HAND_POSE_PRESETS[0]);
  const [handView, setHandView] = useState<'planar' | 'perspective'>('perspective');
  const [handYaw, setHandYaw] = useState(35);
  const [silhouette, setSilhouette] = useState(false);
  const width = useStore(state => state.doc.width);
  const height = useStore(state => state.doc.height);
  const blocked = useStore(state => state.isStroking || state.quickMaskMode);
  const preview = useRef<HTMLCanvasElement>(null);
  const fit = 192 / Math.max(width, height);
  const previewWidth = Math.max(1, Math.round(width * fit));
  const previewHeight = Math.max(1, Math.round(height * fit));

  useEffect(() => {
    if (!primitives.length) return;
    const context = preview.current?.getContext('2d');
    if (!context) return;
    const camera = sceneCamera(previewWidth, previewHeight);
    const { rgba } = renderPrimitivesScene(previewWidth, previewHeight, primitives, camera, light, options);
    const image = context.createImageData(previewWidth, previewHeight);
    image.data.set(rgba);
    context.putImageData(image, 0, 0);
  }, [primitives, light, pbr, previewWidth, previewHeight]);

  function draw(output: 'raster' | 'lt') {
    const state = useStore.getState();
    if (state.isStroking || state.quickMaskMode || !primitives.length) return;
    const { width: w, height: h } = state.doc;
    const camera = sceneCamera(w, h);
    const name = output === 'lt' ? '3Dプリミティブ LT線画・トーン' : '3Dプリミティブ';
    try {
      let pixels: Uint8ClampedArray;
      if (output === 'lt') {
        const { rgba, gbuffer } = renderPrimitivesToGBuffer(w, h, primitives, camera, light, options);
        const { lineMask, toneBands } = convertLtRegion(gbuffer);
        pixels = rgba;
        for (let i = 0; i < lineMask.length; i++) {
          const offset = i * 4;
          if (lineMask[i]) {
            pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = 0;
            pixels[offset + 3] = 255;
          } else if (gbuffer.objectId[i]) {
            pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = [70, 150, 225][toneBands[i]];
          } else if (pixels[offset + 3]) {
            pixels[offset + 3] = [170, 110, 50][toneBands[i]];
          }
        }
      } else {
        pixels = renderPrimitivesScene(w, h, primitives, camera, light, options).rgba;
      }
      const layer = { ...createRasterLayer(0, 0, name), pixels, role: 'scene3d' as const };
      state.insertSelectionLayer(layer);
      const inserted = useStore.getState().doc.activeLayerId === layer.id;
      onStatus(inserted ? `${name}を出力しました` : 'レイヤーを追加できませんでした');
    } catch {
      onStatus('3Dプリミティブを出力できませんでした');
    }
  }

  const addDisabled = !newPrimitive(kind, primitives);
  return (
    <>
      <section className="ex-card">
        <h4>3Dプリミティブ</h4>
        {primitives.length > 0 && (
          <canvas ref={preview} width={previewWidth} height={previewHeight} aria-label="3Dプリミティブのプレビュー"
            style={{ alignSelf: 'center', maxWidth: '100%', background: 'var(--studio-bg)' }} />
        )}
        <div className="ex-row">
          <select aria-label="プリミティブの種類" value={kind} onChange={e => setKind(e.currentTarget.value as PrimitiveKind)}>
            {KINDS.map(id => <option key={id} value={id}>{KIND_LABELS[id]}</option>)}
          </select>
          <button className="ex-btn" type="button" disabled={addDisabled} onClick={() => setPrimitives(previous => {
            const primitive = newPrimitive(kind, previous);
            return primitive ? [...previous, primitive] : previous;
          })}>追加</button>
        </div>
        {primitives.length === 0 && <p className="ex-status">プリミティブを追加するとプレビューが表示されます</p>}
        {primitives.length > 0 && (
          <ul aria-label="シーン内のプリミティブ" style={{ margin: 0, padding: 0 }}>
            {primitives.map(primitive => {
              const name = `${KIND_LABELS[primitive.kind]} ${primitive.objectId}`;
              return (
                <li className="ex-row" key={primitive.id}>
                  <span>{name}</span>
                  <button className="ex-btn" type="button" aria-label={`${name}を削除`}
                    onClick={() => setPrimitives(previous => previous.filter(({ id }) => id !== primitive.id))}>削除</button>
                </li>
              );
            })}
          </ul>
        )}
        <label className="ex-row">
          <span>PBR を使用</span>
          <input type="checkbox" checked={pbr.enabled} onChange={e => change({ enabled: e.currentTarget.checked })} />
        </label>
        {pbr.enabled && <>
          <label className="ex-row">
            <span>材質プリセット</span>
            <select value={pbr.preset} onChange={e => {
              const preset = e.currentTarget.value as PbrMaterialPreset;
              const { metallic, roughness } = PBR_MATERIAL_PRESETS[preset];
              change({ preset, metallic, roughness });
            }}>
              <option value="matte">マット</option>
              <option value="satin">サテン</option>
              <option value="steel">スチール</option>
              <option value="gold">ゴールド</option>
            </select>
          </label>
          <ValueControl label="メタリック" min={0} max={1} step={0.01} value={pbr.metallic}
            onChange={metallic => change({ metallic })} />
          <ValueControl label="ラフネス" min={0.045} max={1} step={0.005} value={pbr.roughness}
            onChange={roughness => change({ roughness })} />
          <label className="ex-row">
            <span>補助光</span>
            <input type="checkbox" checked={pbr.fillEnabled} onChange={e => change({ fillEnabled: e.currentTarget.checked })} />
          </label>
          {pbr.fillEnabled && <>
            <ValueControl label="補助光の方位" min={-180} max={180} value={pbr.fillAzimuthDeg}
              onChange={fillAzimuthDeg => change({ fillAzimuthDeg })} />
            <ValueControl label="補助光の仰角" min={-90} max={90} value={pbr.fillElevationDeg}
              onChange={fillElevationDeg => change({ fillElevationDeg })} />
            <ValueControl label="補助光の強さ" min={0} max={2} step={0.05} value={pbr.fillIntensity}
              onChange={fillIntensity => change({ fillIntensity })} />
          </>}
          <ValueControl label="影の濃さ" min={0} max={1} step={0.05} value={pbr.shadowStrength}
            onChange={shadowStrength => change({ shadowStrength })} />
          <ValueControl label="影の柔らかさ" min={0} max={1} step={0.05} value={pbr.shadowSoftness}
            onChange={shadowSoftness => change({ shadowSoftness })} />
        </>}
        <ValueControl label="光源方位" min={-180} max={180} value={light.azimuthDeg}
          onChange={azimuthDeg => setLight(previous => ({ ...previous, azimuthDeg }))} />
        <ValueControl label="光源仰角" min={5} max={90} value={light.elevationDeg}
          onChange={elevationDeg => setLight(previous => ({ ...previous, elevationDeg }))} />
        <label className="ex-row">
          <span>接地影</span>
          <input type="checkbox" checked={light.castGroundShadow}
            onChange={e => setLight({ ...light, castGroundShadow: e.currentTarget.checked })} />
        </label>
        <button className="ex-btn primary" type="button" disabled={blocked || !primitives.length} onClick={() => draw('raster')}>
          3Dプリミティブをレイヤーへ描画
        </button>
        <button className="ex-btn" type="button" disabled={blocked || !primitives.length} onClick={() => draw('lt')}>
          LT線画・トーンをレイヤーへ描画
        </button>
      </section>
      <section className="ex-card">
        <h4>手のポーズ</h4>
        <label className="ex-row">
          <span>ポーズ</span>
          <select value={handPose.id} onChange={e => {
            const pose = HAND_POSE_PRESETS.find(preset => preset.id === e.currentTarget.value);
            if (pose) setHandPose(pose);
          }}>
            {HAND_POSE_PRESETS.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <HandPreview pose={handPose} view={handView} yaw={handYaw} silhouette={silhouette} />
        <label className="ex-row">
          <span>視点</span>
          <select value={handView} onChange={e => setHandView(e.currentTarget.value === 'planar' ? 'planar' : 'perspective')}>
            <option value="planar">2D 正面</option>
            <option value="perspective">3D 回転</option>
          </select>
        </label>
        {handView === 'perspective' && (
          <ValueControl label="視点方位" min={-180} max={180} value={handYaw} onChange={setHandYaw} />
        )}
        <label className="ex-row">
          <span>シルエット</span>
          <input type="checkbox" checked={silhouette} onChange={e => setSilhouette(e.currentTarget.checked)} />
        </label>
      </section>
    </>
  );
}
