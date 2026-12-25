// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyPhysiqueToMannequin,
  createDefaultMannequin,
  createMannequinProjection,
  getMannequinLimbPositions,
  MANNEQUIN_BUILTIN_POSE_PRESETS,
  MANNEQUIN_CAMERA_PRESETS,
  MANNEQUIN_GENDER_PRESETS,
  poseMannequin,
  quatFromAxisAngle,
  quatNorm,
  quatRotateVec,
  sanitizeMannequinPosePresets,
  vec3Add,
  vec3Len,
  vec3Sub,
} from '../../src/domain/scene3d/mannequin';
import { computeMannequinWorldBones, projectMannequinGizmos } from '../../src/domain/scene3d/scene3d-software-gbuffer';
import {
  buildPerspectiveRuler,
  clipLineToRect,
  mannequinCameraToRulerSpec,
  snapPointToPerspectiveRuler,
} from '../../src/domain/scene3d/perspective-ruler';
import { useStore } from '../../src/state/store';
import * as canvasRuler from '../../src/ui/Canvas';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pose = { armLeftDeg: -20, armRightDeg: 30, headTiltDeg: 10, camDistM: 3 };
const standing = { armLeftDeg: 0, armRightDeg: 0, headTiltDeg: 0, camDistM: 3 };
const base = applyPhysiqueToMannequin(createDefaultMannequin(), MANNEQUIN_GENDER_PRESETS.male);
const chains = [
  ['handL', 'upperArmL', 'foreArmL', { x: -0.15, y: -0.46, z: 0 }],
  ['handR', 'upperArmR', 'foreArmR', { x: 0.15, y: -0.46, z: 0 }],
  ['footL', 'thighL', 'shinL', { x: -0.13, y: -0.72, z: 0 }],
  ['footR', 'thighR', 'shinR', { x: 0.13, y: -0.72, z: 0 }],
] as const;

describe('mannequin two-bone pose', () => {
  it('reaches all four world targets on a rotated rig and matches the rendered bone tips', () => {
    const scene = {
      ...base,
      bones: base.bones.map((bone) => bone.id === 'pelvis'
        ? { ...bone, rotation: quatFromAxisAngle({ x: 0, y: 1, z: 0 }, 0.25) }
        : bone),
    };
    const before = computeMannequinWorldBones(poseMannequin(scene, pose));
    const ikTargets = Object.fromEntries(chains.map(([limb, upper, , offset]) =>
      [limb, vec3Add(before.find((bone) => bone.id === upper)!.start, offset)]));
    const posed = poseMannequin(scene, { ...pose, ikTargets });
    const after = computeMannequinWorldBones(posed);
    const tips = getMannequinLimbPositions(posed);
    for (const [limb, upper, lower] of chains) {
      const segment = after.find((bone) => bone.id === lower)!;
      expect(tips[limb]).toEqual(segment.end);
      expect(vec3Len(vec3Sub(segment.end, ikTargets[limb])), limb).toBeLessThan(0.001);
      const joint = after.find((bone) => bone.id === upper)!.end;
      expect(joint).toEqual(segment.start);
      if (limb.startsWith('foot')) expect(joint.z).toBeGreaterThan(segment.end.z);
      else expect(joint.z).toBeLessThan(segment.end.z);
    }
    for (const { rotation } of posed.bones) {
      expect(Object.values(rotation).every(Number.isFinite)).toBe(true);
      expect(quatNorm(rotation)).toBeCloseTo(1, 9);
    }
  });

  it('honors limits with root-coincident and unreachable targets', () => {
    const limit = { maxSwingRad: 0.1, minTwistRad: 0, maxTwistRad: 0 };
    const scene = {
      ...base,
      bones: base.bones.map((bone) => bone.id.endsWith('ArmL') ? { ...bone, limit } : bone),
    };
    const root = computeMannequinWorldBones(scene).find((bone) => bone.id === 'upperArmL')!.start;
    const posed = poseMannequin(scene, {
      ...standing,
      ikTargets: { handL: root, footR: { x: 10, y: -10, z: 10 } },
    });
    for (const { id, rotation } of posed.bones) {
      expect(quatNorm(rotation)).toBeCloseTo(1, 9);
      if (id.endsWith('ArmL')) {
        const down = quatRotateVec(rotation, { x: 0, y: -1, z: 0 });
        expect(-down.y).toBeGreaterThanOrEqual(Math.cos(limit.maxSwingRad) - 1e-10);
      }
    }
  });
});

describe('mannequin camera projection', () => {
  it('exactly matches the original front projection with omitted and explicit defaults', () => {
    const focal = 90 / Math.tan((45 * Math.PI / 180) * 0.5);
    for (const cameraPose of [standing, { ...standing, camYawDeg: 0, camPitchDeg: 0, camFovDeg: 45 }]) {
      const { camera } = poseMannequin(base, cameraPose);
      expect(camera).toEqual(base.camera);
      const projection = createMannequinProjection(camera, 140, 180);
      for (const point of [
        { x: 0.4, y: 1.3, z: 0.25 },
        { x: -0.4, y: 0.5, z: -0.25 },
        { x: 0.05, y: 1, z: 3.5 },
      ]) {
        const z = Math.max(0.1, 3 - point.z);
        expect(projection.project(point)).toEqual({
          sx: 70 + point.x * focal / z, sy: 90 - (point.y - 1) * focal / z, z,
        });
      }
    }
  });

  it('orbits the same target and projects horizontal, vertical and depth offsets at the chosen FOV', () => {
    const { camera } = poseMannequin(base, { ...standing, camYawDeg: 90, camPitchDeg: 30, camFovDeg: 90 });
    expect(camera.position.x).toBeCloseTo(3 * Math.sqrt(3) / 2);
    expect(camera.position.y).toBeCloseTo(2.5);
    expect(camera.position.z).toBeCloseTo(0);
    expect(camera.fovYDeg).toBe(90);
    const projection = createMannequinProjection(camera, 140, 180);
    const target = projection.project({ x: 0, y: 1, z: 0 });
    expect(target.sx).toBeCloseTo(70);
    expect(target.sy).toBeCloseTo(90);
    expect(target.z).toBeCloseTo(3);
    const right = projection.project({ x: 0, y: 1, z: -1 });
    expect(right.sx).toBeCloseTo(100);
    expect(right.sy).toBeCloseTo(90);
    const up = projection.project({ x: -0.5, y: 1 + Math.sqrt(3) / 2, z: 0 });
    expect(up.sx).toBeCloseTo(70);
    expect(up.sy).toBeCloseTo(60);
    expect(projection.project({ x: 1, y: 1, z: 0 }).z).toBeCloseTo(3 - Math.sqrt(3) / 2);
  });

  it('recovers legacy and malformed saved pose data within the camera bounds', () => {
    expect(sanitizeMannequinPosePresets([
      null,
      { id: 'stand', name: '組み込みと重複', pose: standing },
      { id: 'legacy', name: ' 旧ポーズ ', pose: standing },
      { id: 'legacy', name: '重複', pose: standing },
      {
        id: 'saved', name: '保存ポーズ', pose: {
          camYawDeg: 500, camPitchDeg: -90, camFovDeg: 15, camDistM: '3',
          ikTargets: { handL: { x: 0, y: 1, z: 0 }, handR: { x: 0, y: '1', z: 0 } },
        },
      },
    ])).toEqual([
      { id: 'legacy', name: '旧ポーズ', pose: { ...standing, camYawDeg: 0, camPitchDeg: 0, camFovDeg: 45 } },
      {
        id: 'saved', name: '保存ポーズ',
        pose: { ...standing, camYawDeg: 180, camPitchDeg: -60, camFovDeg: 20, ikTargets: { handL: { x: 0, y: 1, z: 0 } } },
      },
    ]);
  });
});

describe('mannequin perspective ruler geometry', () => {
  it('preserves the public ruler yaw convention for the X vanishing point', () => {
    const ruler = buildPerspectiveRuler({
      widthPx: 1024, heightPx: 768, yawDeg: 30, pitchDeg: 0, rollDeg: 0, fovYDeg: 45, orthographic: false,
    });
    const x = ruler.vanishingPoints.find((vp) => vp.axis === 'x')!;
    expect(x.w).toBe(1);
    expect(x.x).toBeCloseTo(-1093.7, 1);
  });

  it.each([
    ['斜め', 35, 0, 45, ['x', 'z']],
    ['フカン', 0, 35, 80, ['y', 'z']],
    ['フカン (FOV 45°)', 0, 35, 45, ['y', 'z']],
    ['アオリ', 0, -30, 52, ['y', 'z']],
    ['斜めのフカン', -37, 23, 63, ['x', 'y', 'z']],
  ] as const)('matches the %s camera projection within 1 px', (_name, camYawDeg, camPitchDeg, camFovDeg, finiteAxes) => {
    const cameraPose = { ...standing, camYawDeg, camPitchDeg, camFovDeg };
    const { camera } = poseMannequin(base, cameraPose);
    const projection = createMannequinProjection(camera, 1024, 768);
    const ruler = buildPerspectiveRuler(mannequinCameraToRulerSpec(cameraPose, 1024, 768));
    const finite = ruler.vanishingPoints.filter((vp) => vp.w === 1);
    expect(finite.map(({ axis }) => axis)).toEqual(finiteAxes);
    for (const vp of finite) {
      // Project both signs of the far axis and use the point in front of the camera.
      const far = { x: 0, y: 0, z: 0 };
      far[vp.axis] = 1e7;
      const positive = projection.project(far);
      far[vp.axis] = -1e7;
      const projected = positive.z > 0.1 ? positive : projection.project(far);
      expect(projected.z).toBeGreaterThan(0.1);
      expect(Math.hypot(projected.sx - vp.x, projected.sy - vp.y), vp.axis).toBeLessThan(1);
    }
  });

  it('clips horizontal, vertical, edge-aligned and diagonal lines to their exact endpoints', () => {
    expect(clipLineToRect({ a: 0, b: 1, c: -20 }, 100, 60)).toEqual([{ x: 0, y: 20 }, { x: 100, y: 20 }]);
    expect(clipLineToRect({ a: 1, b: 0, c: -100 }, 100, 60)).toEqual([{ x: 100, y: 0 }, { x: 100, y: 60 }]);
    expect(clipLineToRect({ a: 1, b: -2, c: 0 }, 100, 50)).toEqual([{ x: 0, y: 0 }, { x: 100, y: 50 }]);
    expect(clipLineToRect({ a: 1, b: 1, c: -50 }, 100, 60)).toEqual([{ x: 0, y: 50 }, { x: 50, y: 0 }]);
    expect(clipLineToRect({ a: Number.MAX_VALUE, b: -Number.MAX_VALUE, c: 0 }, 100, 60))
      .toEqual([{ x: 0, y: 0 }, { x: 60, y: 60 }]);
  });

  it('rejects lines without a visible segment and non-finite inputs', () => {
    expect(clipLineToRect({ a: 0, b: 1, c: -61 }, 100, 60)).toBeNull();
    expect(clipLineToRect({ a: 1, b: 1, c: 0 }, 100, 60)).toBeNull();
    expect(clipLineToRect({ a: 0, b: 0, c: 0 }, 100, 60)).toBeNull();
    expect(clipLineToRect({ a: 0, b: 1, c: NaN }, 100, 60)).toBeNull();
    expect(clipLineToRect({ a: 0, b: 1, c: -20 }, Infinity, 60)).toBeNull();
  });
});

describe('Ex Studio mannequin IK controls', () => {
  let container: HTMLDivElement;
  let root: Root;
  let capture: Map<HTMLButtonElement, number>;
  const paint = vi.fn<(image: ImageData) => void>();
  const handle = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const button = (label: string) => Array.from(container.querySelectorAll('button')).find((el) => el.textContent === label)!;
  const click = (label: string) => act(() => button(label).click());
  const reset = () => button('IKリセット');
  const active = () => Array.from(container.querySelectorAll('button[data-active="true"]'), (el) => el.getAttribute('aria-label'));
  const position = (button: HTMLButtonElement) => ({ x: parseFloat(button.style.left), y: parseFloat(button.style.top) });
  const nudge = (target: HTMLButtonElement, key: string, shiftKey = false) =>
    act(() => target.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })));
  const pointer = (target: HTMLButtonElement, type: string, clientX: number, clientY: number, pointerId = 1) => {
    const event = Object.assign(new MouseEvent(type, { clientX, clientY, bubbles: true, cancelable: true }), { pointerId });
    act(() => target.dispatchEvent(event));
  };
  const settle = () => act(async () => { await vi.dynamicImportSettled(); });
  const latestPreview = () => paint.mock.lastCall![0].data;
  const exportPixels = async (label: string) => {
    click(label);
    await settle();
    const { layers, activeLayerId } = useStore.getState().doc;
    const layer = layers.find(({ id }) => id === activeLayerId)!;
    expect(layer.name).toMatch(/^3D LT/);
    expect(layer.pixels?.some((value) => value > 0)).toBe(true);
    return layer.pixels!.slice();
  };

  beforeEach(async () => {
    capture = new Map();
    paint.mockClear();
    const context = {
      putImageData: paint,
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4), width, height }),
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return this.getAttribute('aria-label') === '3D人形プレビュー' ? context as unknown as CanvasRenderingContext2D : null;
    });
    window.localStorage.clear();
    useStore.getState().newDocument(140, 180, 'Mannequin IK');
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    act(() => root.render(createElement(ExStudioDock)));
    click('3D/LT');
    const canvas = container.querySelector<HTMLCanvasElement>('canvas[aria-label="3D人形プレビュー"]')!;
    canvas.getBoundingClientRect = () => ({ width: 280, height: 360 }) as DOMRect;
    for (const limb of ['左手IK', '右手IK', '左足IK', '右足IK']) {
      const el = handle(limb);
      el.setPointerCapture = (id) => { capture.set(el, id); };
      el.hasPointerCapture = (id) => capture.get(el) === id;
      el.releasePointerCapture = () => { capture.delete(el); };
    }
    await settle();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('shows the preview ground shadow only while the ground shadow setting is enabled', () => {
    const toggle = container.querySelector<HTMLInputElement>('input[aria-label="3D接地影"]')!;
    const shadow = () => container.querySelector('.ex-physique-floor ellipse');

    expect(shadow()).not.toBeNull();
    act(() => toggle.click());
    expect(shadow()).toBeNull();
    act(() => toggle.click());
    expect(shadow()).not.toBeNull();
  });

  it('projects each handle, drags at the current depth, and redraws the preview on keyboard nudges', async () => {
    const gizmos = projectMannequinGizmos(base, 140, 180);
    for (const [label, bone] of [['左手IK', 'foreArmL'], ['右手IK', 'foreArmR'], ['左足IK', 'shinL'], ['右足IK', 'shinR']]) {
      expect(position(handle(label))).toEqual({
        x: gizmos.find(({ id }) => id === bone)!.x, y: gizmos.find(({ id }) => id === bone)!.y,
      });
    }
    expect(reset().disabled).toBe(true);
    const original = latestPreview();
    const hand = handle('左手IK');
    const start = position(hand);
    pointer(hand, 'pointerdown', 80, 100);
    expect(capture.get(hand)).toBe(1);
    expect(active()).toEqual([]);
    pointer(hand, 'pointermove', 120, 76, 2);
    expect(active()).toEqual([]);
    pointer(hand, 'pointermove', 68, 76);
    expect(active()).toEqual(['左手IK']);
    expect(position(hand).x).toBeCloseTo(start.x - 6, 3);
    expect(position(hand).y).toBeCloseTo(start.y - 12, 3);
    await settle();
    expect(latestPreview()).not.toEqual(original);

    pointer(hand, 'pointerup', 68, 76);
    expect(capture.size).toBe(0);
    const dragged = position(hand);
    pointer(hand, 'pointermove', 40, 40);
    expect(position(hand)).toEqual(dragged);
    const draggedPreview = latestPreview();
    nudge(hand, 'ArrowRight');
    const nudged = position(hand);
    expect(nudged.x - dragged.x).toBeCloseTo(0.724, 2);
    nudge(hand, 'ArrowUp', true);
    expect(nudged.y - position(hand).y).toBeCloseTo(3.621, 2);
    await settle();
    expect(latestPreview()).not.toEqual(draggedPreview);
    click('IKリセット');
    await settle();
    expect(active()).toEqual([]);
    expect(reset().disabled).toBe(true);
    expect(position(hand)).toEqual(start);
    expect(latestPreview()).toEqual(original);
  });

  it.each(['pointercancel', 'lostpointercapture', 'unmount'])('cleans up a drag on %s', (event) => {
    const foot = handle('左足IK');
    pointer(foot, 'pointerdown', 40, 110);
    pointer(foot, 'pointermove', 40, 80);
    expect(active()).toEqual(['左足IK']);
    const moved = position(foot);
    if (event === 'unmount') act(() => root.render(null));
    else {
      if (event === 'lostpointercapture') capture.delete(foot);
      pointer(foot, event, 40, 80);
    }
    expect(capture.size).toBe(0);
    pointer(foot, 'pointermove', 40, 50);
    expect(position(foot)).toEqual(moved);
  });

  it('clears only the adjusted arm and clears all IK targets on every pose preset', () => {
    const activate = () => {
      for (const limb of ['左手IK', '右手IK', '左足IK', '右足IK']) nudge(handle(limb), 'ArrowUp', true);
      expect(active()).toHaveLength(4);
    };
    for (const [arm, stillActive] of [
      ['3D左腕', ['右手IK', '左足IK', '右足IK']],
      ['3D右腕', ['左手IK', '左足IK', '右足IK']],
    ] as const) {
      activate();
      const slider = container.querySelector<HTMLInputElement>(`input[aria-label="${arm}"]`)!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, '40');
        slider.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(active()).toEqual(stillActive);
    }
    for (const preset of ['立ち', 'アクション', '挙手', '見上げ']) {
      activate();
      click(preset);
      expect(active()).toEqual([]);
      expect(reset().disabled).toBe(true);
    }
  });

  it('uses the live IK pose for both LT line and tone export', async () => {
    const outputs = ['LT線画出力', 'LTトーン出力'];
    const baseline = [];
    for (const label of outputs) baseline.push(await exportPixels(label));
    nudge(handle('右手IK'), 'ArrowUp', true);
    nudge(handle('右足IK'), 'ArrowUp', true);
    for (const [index, label] of outputs.entries()) expect(await exportPixels(label)).not.toEqual(baseline[index]);
    click('IKリセット');
    for (const [index, label] of outputs.entries()) expect(await exportPixels(label)).toEqual(baseline[index]);
  });

  const field = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const change = (input: HTMLInputElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const cameraValues = () => ['3D水平回転', '3D上下角度', '3D視野角', '3Dカメラ距離'].map((label) => Number(field(label).value));
  const preview = () => container.querySelector<HTMLCanvasElement>('canvas[aria-label="3D人形プレビュー"]')!;

  it('projects the floor grid and shadow as the camera yaws, pitches, and changes distance', () => {
    const floor = () => container.querySelector('.ex-physique-floor path')!.getAttribute('d')!;
    const shadow = () => container.querySelector('.ex-physique-floor ellipse')!;
    const y = getMannequinLimbPositions(base).footL!.y;
    const front = floor();
    const frontProjection = createMannequinProjection(poseMannequin(base, standing).camera, 140, 180);
    const farCenter = frontProjection.project({ x: 0, y, z: -1.2 });
    const endpoints = [...front.matchAll(/[ML]([^ ]+) ([^ML]+)/g)];
    expect(endpoints.some(([, x, y]) => Math.abs(Number(x) - farCenter.sx) < 1e-6
      && Math.abs(Number(y) - farCenter.sy) < 1e-6)).toBe(true);

    change(field('3D水平回転'), '37');
    const yawed = floor();
    expect(yawed).not.toBe(front);
    change(field('3D上下角度'), '23');
    expect(floor()).not.toBe(yawed);
    expect(floor()).not.toMatch(/NaN|Infinity/);
    const angledCamera = poseMannequin(base, { ...standing, camYawDeg: 37, camPitchDeg: 23 }).camera;
    const center = createMannequinProjection(angledCamera, 140, 180).project({ x: 0, y, z: 0 });
    expect(Number(shadow().getAttribute('cx'))).toBeCloseTo(center.sx);
    expect(Number(shadow().getAttribute('cy'))).toBeCloseTo(center.sy);
    const radius = Number(shadow().getAttribute('rx'));
    change(field('3Dカメラ距離'), '5');
    expect(Number(shadow().getAttribute('rx'))).toBeLessThan(radius);
  });

  it('draws a finite floor polygon behind the grid and shadow as the camera angle changes', () => {
    const polygonPoints = () => {
      const svg = container.querySelector('.ex-physique-floor')!;
      expect(Array.from(svg.children, node => node.tagName)).toEqual(['polygon', 'path', 'ellipse']);
      const points = svg.querySelector('polygon')!.getAttribute('points')!;
      expect(points).not.toMatch(/NaN|Infinity/);
      expect(points.trim().split(/\s+/).length).toBeGreaterThanOrEqual(3);
      return points;
    };

    const front = polygonPoints();
    click('斜め');
    const angled = polygonPoints();
    expect(angled).not.toBe(front);
    click('フカン');
    const overhead = polygonPoints();
    expect(overhead).not.toBe(front);
    expect(overhead).not.toBe(angled);
    click('アオリ');
    expect(polygonPoints()).not.toBe(overhead);

    click('斜め');
    change(field('3Dカメラ距離'), '1.5');
    // One corner is behind the near plane, so clipping replaces it with two intersections.
    expect(polygonPoints().split(/\s+/)).toHaveLength(5);
  });

  it.each([['アオリ', -60], ['フカン', 60]] as const)('keeps the floor grid in view at extreme %s', (preset, pitch) => {
    click(preset);
    change(field('3Dカメラ距離'), '1.5');
    change(field('3D視野角'), '90');
    change(field('3D水平回転'), '38');
    change(field('3D上下角度'), String(pitch));
    expect(cameraValues()).toEqual([38, pitch, 90, 1.5]);
    const path = container.querySelector('.ex-physique-floor path')!.getAttribute('d')!;
    expect(path).not.toMatch(/NaN|Infinity/);
    const coordinates = [...path.matchAll(/[ML]([^ ]+) ([^ML]+)/g)];
    expect(coordinates.length).toBeGreaterThanOrEqual(2);
    for (const [, x, y] of coordinates) {
      expect(Number(x)).toBeGreaterThanOrEqual(-1e-8);
      expect(Number(x)).toBeLessThanOrEqual(140 + 1e-8);
      expect(Number(y)).toBeGreaterThanOrEqual(-1e-8);
      expect(Number(y)).toBeLessThanOrEqual(180 + 1e-8);
    }
  });

  it('marks the look-up preset as pressed only when the head pitch also matches', () => {
    click('立ち');
    change(field('3D左腕'), '20');
    change(field('3D右腕'), '20');
    change(field('3D頭傾き'), '-10');
    expect(button('見上げ').getAttribute('aria-pressed')).toBe('false');

    click('見上げ');
    expect(button('見上げ').getAttribute('aria-pressed')).toBe('true');
  });

  it('clears the walking preset pressed state after one IK handle nudge', () => {
    click('歩行');
    expect(button('歩行').getAttribute('aria-pressed')).toBe('true');
    const hand = handle('左手IK');
    const start = position(hand);
    nudge(hand, 'ArrowRight');
    expect(position(hand).x).toBeGreaterThan(start.x);
    expect(button('歩行').getAttribute('aria-pressed')).toBe('false');
  });

  it('enables and updates canvas snapping and guides when the 3D/LT camera is synced', async () => {
    const register = vi.spyOn(canvasRuler, 'registerCanvasRulerBridge');
    click('ツール');
    expect(field('パース定規スナップ').checked).toBe(false);
    click('3D/LT');

    const width = 140;
    const height = 180;
    const anchor = { x: 61, y: 39 };
    const point = { x: 119, y: 107 };
    for (const [preset, yaw, pitch, fov] of [['フカン', 0, 35, 80], ['斜め', 35, 0, 57]] as const) {
      click(preset);
      change(field('3D視野角'), String(fov));
      click('パース定規へ同期');
      await settle();

      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        `3Dカメラをパース定規へ同期 (${yaw}° / ${pitch}° / FOV ${fov}°)`,
      );
      click('ツール');
      expect(field('パース定規スナップ').checked).toBe(true);
      click('3D/LT');

      const bridge = register.mock.lastCall?.[0];
      const expected = buildPerspectiveRuler({
        widthPx: width, heightPx: height, yawDeg: yaw, pitchDeg: -pitch, fovYDeg: fov, rollDeg: 0, orthographic: false,
      });
      expect(bridge?.snapPoint?.(anchor, point)).toEqual(snapPointToPerspectiveRuler(expected, anchor, point, null).snapped);

      const ctx = {
        save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), stroke: vi.fn(),
        moveTo: vi.fn(), lineTo: vi.fn(), setLineDash: vi.fn(), arc: vi.fn(),
      };
      bridge?.drawOverlay?.(ctx as unknown as CanvasRenderingContext2D, width, height, 2);
      const horizonY = height / 2 - height / 2 * Math.tan(pitch * Math.PI / 180) / Math.tan(fov * Math.PI / 360);
      expect(ctx.moveTo.mock.calls[0][0]).toBe(0);
      expect(ctx.moveTo.mock.calls[0][1]).toBeCloseTo(horizonY);
      expect(ctx.lineTo.mock.calls[0][0]).toBe(width);
      expect(ctx.lineTo.mock.calls[0][1]).toBeCloseTo(horizonY);
      const visible = expected.vanishingPoints.filter(({ x, y, w }) =>
        w === 1 && x >= 0 && x <= width && y >= 0 && y <= height);
      expect(ctx.arc).toHaveBeenCalledTimes(visible.length);
      expect(ctx.lineTo.mock.calls.length).toBeGreaterThan(1 + 2 * visible.length);
      for (const { x, y } of visible) {
        expect(ctx.lineTo).toHaveBeenCalledWith(x + 2, y);
        expect(ctx.lineTo).toHaveBeenCalledWith(x, y + 2);
        expect(ctx.arc).toHaveBeenCalledWith(x, y, 2, 0, 2 * Math.PI);
      }
    }
  });

  it('draws clipped guides for all three axes when the overhead horizon is outside the canvas', async () => {
    const register = vi.spyOn(canvasRuler, 'registerCanvasRulerBridge');
    click('フカン');
    change(field('3D視野角'), '45');
    click('パース定規へ同期');
    await settle();

    const { width, height } = useStore.getState().doc;
    const ruler = buildPerspectiveRuler({
      widthPx: width, heightPx: height, yawDeg: 0, pitchDeg: -35, rollDeg: 0, fovYDeg: 45, orthographic: false,
    });
    expect(clipLineToRect(ruler.horizonLine, width, height)).toBeNull();
    const segments: { color: string; start: [number, number]; end: [number, number] }[] = [];
    const ctx = {
      strokeStyle: '',
      save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), stroke: vi.fn(),
      moveTo: vi.fn<(x: number, y: number) => void>(), setLineDash: vi.fn(), arc: vi.fn(),
      lineTo(x: number, y: number) {
        segments.push({ color: this.strokeStyle, start: this.moveTo.mock.lastCall!, end: [x, y] });
      },
    };
    register.mock.lastCall?.[0]?.drawOverlay?.(ctx as unknown as CanvasRenderingContext2D, width, height, 2);

    expect(ctx.arc).not.toHaveBeenCalled();
    expect(ctx.setLineDash.mock.calls).toEqual([[[]]]);
    const colors = { x: '#7c3aed', y: '#0d9488', z: '#2563eb' };
    for (const vp of ruler.vanishingPoints) {
      const guides = segments.filter(({ color }) => color === colors[vp.axis]);
      expect(new Set(guides.map(({ start, end }) => JSON.stringify([start, end]))).size, vp.axis).toBeGreaterThan(1);
      for (const { start, end } of guides) {
        for (const [x, y] of [start, end]) {
          expect(x).toBeGreaterThanOrEqual(0);
          expect(x).toBeLessThanOrEqual(width);
          expect(y).toBeGreaterThanOrEqual(0);
          expect(y).toBeLessThanOrEqual(height);
          expect(x === 0 || x === width || y === 0 || y === height).toBe(true);
        }
        const dx = end[0] - start[0];
        const dy = end[1] - start[1];
        const vx = vp.x - vp.w * start[0];
        const vy = vp.y - vp.w * start[1];
        expect(Math.abs(dx * vy - dy * vx) / Math.hypot(dx, dy), vp.axis).toBeLessThan(1e-6);
      }
    }
  });

  it('retains the original snap directions when the ruler is enabled before camera sync', async () => {
    const register = vi.spyOn(canvasRuler, 'registerCanvasRulerBridge');
    click('ツール');
    act(() => field('パース定規スナップ').click());
    await settle();
    const legacyRuler = buildPerspectiveRuler({
      widthPx: 140, heightPx: 180, yawDeg: 30, pitchDeg: -10, fovYDeg: 45, rollDeg: 0, orthographic: false,
    });
    const anchor = { x: 61, y: 39 };
    const point = { x: 119, y: 48 };
    expect(register.mock.lastCall?.[0]?.snapPoint?.(anchor, point))
      .toEqual(snapPointToPerspectiveRuler(legacyRuler, anchor, point, null).snapped);
  });

  it('applies the five built-in poses and saves, reloads, applies and deletes a custom pose', async () => {
    const baseline = latestPreview();
    expect(MANNEQUIN_BUILTIN_POSE_PRESETS).toHaveLength(5);
    for (const preset of MANNEQUIN_BUILTIN_POSE_PRESETS) {
      click(preset.name);
      await settle();
      expect(Number(field('3D左腕').value)).toBe(preset.pose.armLeftDeg);
      expect(active()).toHaveLength(Object.keys(preset.pose.ikTargets ?? {}).length);
      if (preset.name === '立ち') expect(latestPreview()).toEqual(baseline);
      else expect(latestPreview()).not.toEqual(baseline);
    }
    click('歩行');
    click('フカン');
    change(field('3D視野角'), '55');
    const savedCamera = cameraValues();
    await settle();
    const savedPreview = latestPreview();
    const key = 'hitpaint.mannequin-poses.v1';
    const name = container.querySelector<HTMLInputElement>('input[type="text"][id]')!;
    change(name, '  歩行のアイデア  ');
    click('保存');
    expect(JSON.parse(window.localStorage.getItem(key)!)).toEqual([
      expect.objectContaining({ name: '歩行のアイデア', pose: expect.objectContaining({
        camYawDeg: 0, camPitchDeg: 35, camFovDeg: 55, ikTargets: expect.objectContaining({ handL: expect.any(Object) }),
      }) }),
    ]);

    act(() => root.unmount());
    root = createRoot(container);
    act(() => root.render(createElement(ExStudioDock)));
    const select = () => container.querySelector<HTMLSelectElement>('select[aria-label="保存済みポーズ"]');
    expect(select()?.selectedOptions[0].textContent).toBe('歩行のアイデア');
    expect(cameraValues()).toEqual([0, 0, 45, 3]);
    click('適用');
    await settle();
    expect(cameraValues()).toEqual(savedCamera);
    expect(latestPreview()).toEqual(savedPreview);
    click('削除');
    expect(JSON.parse(window.localStorage.getItem(key)!)).toEqual([]);
    expect(select()).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    act(() => root.render(createElement(ExStudioDock)));
    expect(select()).toBeNull();
  });

  it('applies angles, orbits with only the captured pointer, zooms and resets', async () => {
    const original = latestPreview();
    for (const { name, camYawDeg, camPitchDeg } of MANNEQUIN_CAMERA_PRESETS) {
      click(name);
      expect(cameraValues()).toEqual([camYawDeg, camPitchDeg, 45, 3]);
      expect(button(name).getAttribute('aria-pressed')).toBe('true');
    }
    click('正面');
    const canvas = preview();
    let captured: number | undefined;
    canvas.setPointerCapture = (id) => { captured = id; };
    canvas.hasPointerCapture = (id) => captured === id;
    canvas.releasePointerCapture = () => { captured = undefined; };
    const drag = (type: string, x: number, y: number, pointerId = 1) =>
      act(() => canvas.dispatchEvent(Object.assign(new MouseEvent(type, {
        clientX: x, clientY: y, bubbles: true,
      }), { pointerId })));
    drag('pointerdown', 20, 20);
    expect(captured).toBe(1);
    drag('pointermove', 45, 45, 2);
    expect(cameraValues()).toEqual([0, 0, 45, 3]);
    drag('pointermove', 45, 45);
    expect(cameraValues()).toEqual([30, 20, 45, 3]);
    expect(active()).toEqual([]);
    await settle();
    expect(latestPreview()).not.toEqual(original);
    drag('pointercancel', 45, 45);
    expect(captured).toBeUndefined();
    drag('pointermove', 80, 80);
    expect(cameraValues()).toEqual([30, 20, 45, 3]);

    const wheel = (deltaY: number, ctrlKey = false) => {
      const event = new WheelEvent('wheel', { deltaY, ctrlKey, bubbles: true, cancelable: true });
      act(() => canvas.dispatchEvent(event));
      return event.defaultPrevented;
    };
    expect(wheel(100, true)).toBe(false);
    expect(cameraValues()[3]).toBe(3);
    expect(wheel(-150)).toBe(true);
    expect(cameraValues()[3]).toBeLessThan(3);
    expect(wheel(10_000)).toBe(true);
    expect(cameraValues()[3]).toBe(6);
    change(field('3D視野角'), '70');
    expect(cameraValues()).toEqual([30, 20, 70, 6]);
    click('カメラリセット');
    await settle();
    expect(cameraValues()).toEqual([0, 0, 45, 3]);
    expect(latestPreview()).toEqual(original);
  });

  it('uses the live orbit and FOV for both LT outputs and restores the front output on reset', async () => {
    const outputs = ['LT線画出力', 'LTトーン出力'];
    const baseline = [];
    for (const label of outputs) baseline.push(await exportPixels(label));
    click('斜め');
    change(field('3D上下角度'), '-20');
    change(field('3D視野角'), '60');
    for (const [index, label] of outputs.entries()) expect(await exportPixels(label)).not.toEqual(baseline[index]);
    click('カメラリセット');
    for (const [index, label] of outputs.entries()) expect(await exportPixels(label)).toEqual(baseline[index]);
  });
});
