// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyPhysiqueToMannequin,
  createDefaultMannequin,
  getMannequinLimbPositions,
  MANNEQUIN_GENDER_PRESETS,
  poseMannequin,
  quatFromAxisAngle,
  quatNorm,
  quatRotateVec,
  vec3Add,
  vec3Len,
  vec3Sub,
} from '../../src/domain/scene3d/mannequin';
import { computeMannequinWorldBones, projectMannequinGizmos } from '../../src/domain/scene3d/scene3d-software-gbuffer';
import { useStore } from '../../src/state/store';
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
});
