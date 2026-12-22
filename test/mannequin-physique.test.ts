// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyPhysiqueToMannequin,
  createDefaultMannequin,
  MANNEQUIN_GENDER_PRESETS,
  mannequinBoneRadius,
  sanitizeMannequinPhysique,
  type MannequinPhysique,
  type MannequinScene,
} from '../src/domain/scene3d/mannequin';
import { renderMannequinToGBuffer } from '../src/domain/scene3d/scene3d-software-gbuffer';
import { useStore } from '../src/state/store';
import { ExStudioDock } from '../src/ui/palettes/ExStudioDock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { male, female, child } = MANNEQUIN_GENDER_PRESETS;
const bone = (scene: MannequinScene, id: string) => scene.bones.find((b) => b.id === id)!;
const apply = (p: MannequinPhysique) => applyPhysiqueToMannequin(createDefaultMannequin(), p);

describe('mannequin physique model', () => {
  it('defines the three gender presets', () => {
    expect(male).toEqual({ gender: 'male', weight: 0, muscle: 0.25, headScale: 1.0, shoulderWidth: 1.12, hipWidth: 0.94, limbLength: 1.04 });
    expect(female).toEqual({ gender: 'female', weight: -0.1, muscle: -0.25, headScale: 0.94, shoulderWidth: 0.88, hipWidth: 1.12, limbLength: 1.0 });
    expect(child).toEqual({ gender: 'child', weight: 0.05, muscle: -0.5, headScale: 1.32, shoulderWidth: 0.82, hipWidth: 0.86, limbLength: 0.78 });
    for (const preset of [male, female, child]) expect(sanitizeMannequinPhysique(preset)).toEqual(preset);
  });

  it.each([null, undefined, 42, 'female', [], {}])('falls back to male for corrupt input %j', (raw) => {
    expect(sanitizeMannequinPhysique(raw)).toEqual(male);
  });

  it('replaces invalid gender and non-finite numbers, and clamps out-of-range numbers', () => {
    expect(sanitizeMannequinPhysique({
      gender: 'robot', weight: NaN, muscle: Infinity, headScale: '2', shoulderWidth: null, hipWidth: -Infinity, limbLength: undefined,
    })).toEqual(male);
    expect(sanitizeMannequinPhysique({
      gender: 'female', weight: 9, muscle: -9, headScale: 9, shoulderWidth: 0, hipWidth: 9, limbLength: 0,
    })).toEqual({ gender: 'female', weight: 1, muscle: -1, headScale: 1.6, shoulderWidth: 0.7, hipWidth: 1.5, limbLength: 0.7 });
  });

  it('does not mutate the input scene and keeps the scene shape', () => {
    const base = createDefaultMannequin();
    const snapshot = JSON.stringify(base);
    const out = applyPhysiqueToMannequin(base, child);
    expect(JSON.stringify(base)).toBe(snapshot);
    expect(out).not.toBe(base);
    expect(out.version).toBe(1);
    expect(out.bones.map((b) => [b.id, b.parentId])).toEqual(base.bones.map((b) => [b.id, b.parentId]));
    expect(out.proportionScale).toMatchObject({ height: 1, shoulderWidth: 0.82, limbLength: 0.78, hipWidth: 0.86 });
  });

  it('gives male wider shoulders, female wider hips, and child a bigger head with shorter limbs', () => {
    const [m, f, c] = [apply(male), apply(female), apply(child)];
    const shoulder = (s: MannequinScene) => bone(s, 'upperArmR').localPosition.x - bone(s, 'upperArmL').localPosition.x;
    const hip = (s: MannequinScene) => bone(s, 'thighR').localPosition.x - bone(s, 'thighL').localPosition.x;
    expect(shoulder(m)).toBeGreaterThan(shoulder(f));
    expect(hip(f)).toBeGreaterThan(hip(m));
    expect(c.proportionScale.headScale!).toBeGreaterThan(m.proportionScale.headScale!);
    expect(bone(c, 'head').lengthM).toBeGreaterThan(bone(m, 'head').lengthM);
    for (const id of ['upperArmL', 'foreArmR', 'thighL', 'shinR']) {
      expect(bone(c, id).lengthM, id).toBeLessThan(bone(m, id).lengthM);
    }
  });

  it.each([male, female, child])('keeps the soles at the default height ($gender)', (preset) => {
    const sole = (s: MannequinScene) =>
      bone(s, 'pelvis').localPosition.y + bone(s, 'shinL').localPosition.y - bone(s, 'shinL').lengthM;
    expect(sole(apply(preset))).toBeCloseTo(sole(createDefaultMannequin()), 9);
  });

  it('does not accumulate scale when applied repeatedly', () => {
    const direct = apply(male);
    const chained = applyPhysiqueToMannequin(apply(child), male);
    for (const b of direct.bones) {
      const other = bone(chained, b.id);
      expect(other.lengthM, b.id).toBeCloseTo(b.lengthM, 9);
      expect(other.localPosition.x, b.id).toBeCloseTo(b.localPosition.x, 9);
      expect(other.localPosition.y, b.id).toBeCloseTo(b.localPosition.y, 9);
    }
  });

  it('changes radii with weight, muscle and gender', () => {
    const at = (patch: Partial<MannequinPhysique>) => ({ ...male, weight: 0, muscle: 0, ...patch });
    for (const id of ['spine', 'pelvis', 'chest', 'upperArmL', 'foreArmL', 'thighL', 'shinL']) {
      expect(mannequinBoneRadius(id, at({ weight: 1 })), id).toBeGreaterThan(mannequinBoneRadius(id, at({ weight: -1 })) * 1.3);
    }
    for (const id of ['chest', 'collarL', 'upperArmL', 'thighL']) {
      expect(mannequinBoneRadius(id, at({ muscle: 1 })), id).toBeGreaterThan(mannequinBoneRadius(id, at({ muscle: -1 })) * 1.1);
    }
    expect(mannequinBoneRadius('spine', female)).toBeLessThan(mannequinBoneRadius('spine', male));
    expect(mannequinBoneRadius('hips', female)).toBeGreaterThan(mannequinBoneRadius('hips', male));
    expect(mannequinBoneRadius('chest', male)).toBeGreaterThan(mannequinBoneRadius('chest', female));
    expect(mannequinBoneRadius('head', child)).toBeGreaterThan(mannequinBoneRadius('head', male));
  });

  it('keeps radii finite and positive at the extremes', () => {
    const extreme = { ...male, weight: -1, muscle: -1, headScale: 0.6, shoulderWidth: 0.7, hipWidth: 0.7 };
    for (const id of [...createDefaultMannequin().bones.map((b) => b.id), 'chest', 'collarR', 'hips', 'unknown']) {
      expect(mannequinBoneRadius(id, extreme), id).toBeGreaterThan(0.015);
    }
  });

  it('shows the physique in the rendered silhouette', () => {
    const coverage = (p: MannequinPhysique) =>
      renderMannequinToGBuffer(apply(p), 160, 200, { radiusFor: (id) => mannequinBoneRadius(id, p) })
        .objectId.filter((id) => id !== 0).length;
    expect(coverage({ ...male, weight: 1 })).toBeGreaterThan(coverage({ ...male, weight: -1 }) * 1.2);
    expect(coverage(child)).toBeLessThan(coverage(male));
  });
});

describe('ExStudioDock mannequin physique UI', () => {
  let container: HTMLDivElement;
  let root: Root;

  const $ = <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector)!;
  const button = (label: string) =>
    Array.from(container.querySelectorAll('button')).find((el) => el.textContent === label)!;
  const click = (label: string) => act(() => { button(label).click(); });
  const value = (label: string) => Number($<HTMLInputElement>(`input[aria-label="${label}"]`).value);
  const pad = () => $('[aria-label="3D体型パッド"]');
  const readout = () => $('output').textContent;
  const mouse = (target: EventTarget, type: string, init: MouseEventInit) =>
    act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init })); });
  const key = (name: string) =>
    act(() => { pad().dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); });

  beforeEach(() => {
    const context = new Proxy({} as Record<string | symbol, unknown>, {
      get: (target, prop) => (target[prop] ??= vi.fn()),
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
    useStore.getState().newDocument(128, 160, 'physique');
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    act(() => root.render(createElement(ExStudioDock)));
    act(() => {
      (Array.from(container.querySelectorAll('[role="tab"]')).find((el) => el.textContent === '3D/LT') as HTMLElement).click();
    });
    pad().getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 }) as DOMRect;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('applies gender presets to the sliders and marks the pressed base', () => {
    for (const [label, preset] of [['女性', female], ['子供', child], ['男性', male]] as const) {
      click(label);
      expect(value('3D頭身'), label).toBe(preset.headScale);
      expect(value('3D肩幅'), label).toBe(preset.shoulderWidth);
      expect(value('3D腰幅'), label).toBe(preset.hipWidth);
      expect(value('3D手足長'), label).toBe(preset.limbLength);
      expect(['男性', '女性', '子供'].filter((l) => button(l).getAttribute('aria-pressed') === 'true')).toEqual([label]);
    }
  });

  it('moves weight and muscle by dragging, and stops after release or a lost button', () => {
    mouse(pad(), 'pointerdown', { button: 0, buttons: 1, clientX: 75, clientY: 25 });
    expect(readout()).toBe('体型 +0.50 / 筋肉 +0.50');
    mouse(window, 'pointermove', { buttons: 1, clientX: -40, clientY: 400 });
    expect(readout()).toBe('体型 -1.00 / 筋肉 -1.00');
    mouse(window, 'pointerup', { buttons: 0 });
    mouse(window, 'pointermove', { buttons: 1, clientX: 100, clientY: 0 });
    expect(readout()).toBe('体型 -1.00 / 筋肉 -1.00');

    mouse(pad(), 'pointerdown', { button: 0, buttons: 1, clientX: 50, clientY: 50 });
    mouse(window, 'pointermove', { buttons: 0, clientX: 100, clientY: 0 });
    mouse(window, 'pointermove', { buttons: 1, clientX: 100, clientY: 0 });
    expect(readout()).toBe('体型 0.00 / 筋肉 0.00');
  });

  it('blocker 6: stops dragging on lostpointercapture', () => {
    mouse(pad(), 'pointerdown', { button: 0, buttons: 1, clientX: 10, clientY: 50 });
    expect(pad().getAttribute('aria-valuenow')).toBe('-0.8');
    const removed = vi.spyOn(window, 'removeEventListener');
    mouse(pad(), 'lostpointercapture', {});
    mouse(window, 'pointermove', { buttons: 1, clientX: 90, clientY: 50 });
    expect(pad().getAttribute('aria-valuenow')).toBe('-0.8');
    expect(removed.mock.calls.map(([type]) => type))
      .toEqual(expect.arrayContaining(['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture', 'blur']));
  });

  const settle = () => act(async () => {
    await vi.dynamicImportSettled();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const snapshot = () => useStore.getState().doc.layers.map((l) => ({ id: l.id, name: l.name, pixels: l.pixels?.slice() }));

  it('blocker 4: does not write LT output into a document opened while loading', async () => {
    click('LT線画出力');
    act(() => { useStore.getState().newDocument(128, 160, 'other'); });
    const before = snapshot();
    await settle();
    expect(snapshot()).toEqual(before);
  });

  it('blocker 5: keeps the active layer when no new layer can be added', async () => {
    act(() => { useStore.setState((s) => ({ timeline: { ...s.timeline, currentIndex: -1 } })); });
    const before = snapshot();
    click('LT線画出力');
    await settle();
    expect(snapshot()).toEqual(before);
    expect($('[role="status"].ex-status').textContent).toContain('中止しました');
  });

  it('removes window listeners on blur and unmount', () => {
    const removed = vi.spyOn(window, 'removeEventListener');
    mouse(pad(), 'pointerdown', { button: 0, buttons: 1, clientX: 75, clientY: 25 });
    act(() => { window.dispatchEvent(new Event('blur')); });
    mouse(window, 'pointermove', { buttons: 1, clientX: 0, clientY: 0 });
    expect(readout()).toBe('体型 +0.50 / 筋肉 +0.50');

    removed.mockClear();
    mouse(pad(), 'pointerdown', { button: 0, buttons: 1, clientX: 75, clientY: 25 });
    act(() => root.render(null));
    expect(removed.mock.calls.map(([type]) => type)).toEqual(expect.arrayContaining(['pointermove', 'pointerup', 'pointercancel', 'blur']));
  });

  it('steps with arrow keys, resets on double click, and restores the preset on 体型リセット', () => {
    click('女性');
    key('ArrowRight');
    key('ArrowUp');
    expect(readout()).toBe('体型 0.00 / 筋肉 -0.15');
    key('ArrowLeft');
    key('ArrowDown');
    key('ArrowDown');
    expect(readout()).toBe('体型 -0.10 / 筋肉 -0.35');
    mouse(pad(), 'dblclick', {});
    expect(readout()).toBe('体型 0.00 / 筋肉 0.00');
    click('体型リセット');
    expect(readout()).toBe('体型 -0.10 / 筋肉 -0.25');
  });

  it('redraws the live silhouette preview when the physique changes', async () => {
    const frames: number[] = [];
    const context = {
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: (img: ImageData) => {
        if (img.height === 180) frames.push(img.data.filter((v, i) => i % 4 === 3 && v === 255).length);
      },
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
    const nextFrame = async (action: () => void) => {
      const before = frames.length;
      action();
      await act(async () => { await vi.waitFor(() => expect(frames.length).toBeGreaterThan(before)); });
      return frames[frames.length - 1];
    };
    const slim = await nextFrame(() => { for (let i = 0; i < 10; i += 1) key('ArrowLeft'); });
    const heavy = await nextFrame(() => mouse(pad(), 'pointerdown', { button: 0, buttons: 1, clientX: 100, clientY: 50 }));
    mouse(window, 'pointerup', { buttons: 0 });
    expect(heavy).toBeGreaterThan(slim * 1.2);
  });

  it('runs LT line and tone conversion with a customised physique', async () => {
    const inked = () => {
      const { doc } = useStore.getState();
      const pixels = doc.layers.find((l) => l.id === doc.activeLayerId)!.pixels!;
      return pixels.filter((_, i) => i % 4 === 3 && pixels[i] === 255).length;
    };
    const run = async (label: string, layerName: string) => {
      click(label);
      await act(async () => {
        await vi.waitFor(() => {
          const { doc } = useStore.getState();
          expect(doc.layers.find((l) => l.id === doc.activeLayerId)!.name).toBe(layerName);
        });
      });
      return inked();
    };

    click('子供');
    key('ArrowRight');
    expect(await run('LT線画出力', '3D LT線画')).toBeGreaterThan(0);
    const childTone = await run('LTトーン出力', '3D LTトーン帯');
    click('男性');
    for (let i = 0; i < 10; i += 1) key('ArrowRight');
    useStore.getState().addLayer();
    const heavyTone = await run('LTトーン出力', '3D LTトーン帯');
    expect(heavyTone).toBeGreaterThan(childTone);
  });
});

describe('blocker 7: software G-buffer dimensions', () => {
  it.each([
    [Infinity, 1], [1, Infinity], [-1, 1], [1, -1], [0, 4], [2.5, 4], [Number.NaN, 4], [1e9, 1e9], [8193, 8192],
  ])('returns an empty buffer for %s x %s', (width, height) => {
    const out = renderMannequinToGBuffer(createDefaultMannequin(), width, height, { groundShadow: true });
    expect([out.width, out.height, out.depth.length, out.normal.length, out.objectId.length, out.luminance?.length])
      .toEqual([0, 0, 0, 0, 0, 0]);
  });
});
