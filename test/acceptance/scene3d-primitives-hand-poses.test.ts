import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { HAND_POSE_PRESETS, computeHandJoints3D, interpolateHandPose } from '../../src/domain/scene3d/hand-poses';
import { convertLtRegion } from '../../src/domain/scene3d/lt-conversion';
import { vec3Cross, vec3Dot, vec3Len, vec3Sub, type Vec3 } from '../../src/domain/scene3d/mannequin';
import {
  createPrimitiveMesh, renderPrimitivesScene, renderPrimitivesToGBuffer,
  type DirectionalLight, type PrimitiveInstance, type PrimitiveKind,
} from '../../src/domain/scene3d/primitives';
import { useStore } from '../../src/state/store';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const kinds = ['cube', 'sphere', 'cylinder', 'room-box'] as const;
const vec = (array: Float32Array, i: number): Vec3 => ({ x: array[i * 3], y: array[i * 3 + 1], z: array[i * 3 + 2] });
const camera = { distM: 5.4, yawDeg: 12, pitchDeg: 25, fovDeg: 42 };
const light: DirectionalLight = { azimuthDeg: -45, elevationDeg: 40, intensity: 1, castGroundShadow: false };
const prop = (kind: PrimitiveKind, objectId: number, x: number, z = 0): PrimitiveInstance => ({
  id: String(objectId), kind, objectId, position: { x, y: 0.4, z }, scale: { x: 0.8, y: 0.8, z: 0.8 }, yawDeg: 15,
});
const primitives = [prop('cube', 12, -0.93), prop('sphere', 27, 0), prop('cylinder', 65535, 0.93)];

describe('3D primitive meshes and layers', () => {
  it.each(kinds)('%s has finite unit normals and nondegenerate, correctly wound triangles', kind => {
    const { positions, normals, indices } = createPrimitiveMesh(kind, 9);
    const count = positions.length / 3;
    expect(count).toBeGreaterThan(0);
    expect(normals.length).toBe(positions.length);
    expect(positions.every(Number.isFinite) && normals.every(Number.isFinite)).toBe(true);
    expect(indices.length % 3).toBe(0);
    expect(indices.every(index => index < count)).toBe(true);
    for (let i = 0; i < count; i++) expect(vec3Len(vec(normals, i))).toBeCloseTo(1, 6);
    for (let i = 0; i < indices.length; i += 3) {
      const [a, b, c] = indices.subarray(i, i + 3);
      const n = vec3Cross(vec3Sub(vec(positions, b), vec(positions, a)), vec3Sub(vec(positions, c), vec(positions, a)));
      expect(vec3Len(n)).toBeGreaterThan(0);
      for (const vertex of [a, b, c]) expect(vec3Dot(n, vec(normals, vertex))).toBeGreaterThan(0);
      expect(vec3Dot(n, vec(positions, a)) * (kind === 'room-box' ? -1 : 1)).toBeGreaterThan(0);
    }
    if (kind === 'room-box') expect(indices.length / 3).toBe(8);
  });

  it('renders distinct objects, stable occlusion, and changing light across both angles', () => {
    const render = (lighting: DirectionalLight) => renderPrimitivesScene(160, 112, primitives, camera, lighting);
    const base = render(light);
    expect(new Set(base.objectIds)).toEqual(new Set([0, 12, 27, 65535]));
    expect(base.depth.some(Number.isFinite)).toBe(true);
    for (const lighting of [{ ...light, azimuthDeg: 62 }, { ...light, elevationDeg: 72 }]) {
      const result = render(lighting);
      expect(result.objectIds).toEqual(base.objectIds);
      expect(result.depth).toEqual(base.depth);
      expect(result.rgba.some((value, i) => value !== base.rgba[i])).toBe(true);
    }

    const front = prop('sphere', 31, 0, 0.45), back = prop('cube', 32, 0, -0.45);
    const view = { ...camera, pitchDeg: 0, yawDeg: 0 };
    const forward = renderPrimitivesScene(100, 100, [front, back], view, light);
    const reversed = renderPrimitivesScene(100, 100, [back, front], view, light);
    expect(forward.objectIds).toEqual(reversed.objectIds);
    expect(forward.depth).toEqual(reversed.depth);
    expect(forward.objectIds[44 * 100 + 50]).toBe(front.objectId);
  });

  it('adds a soft shadow on y=0 that follows the light and darkens a room floor', () => {
    const width = 144, height = 112;
    const render = (azimuthDeg: number, castGroundShadow: boolean) => renderPrimitivesScene(
      width, height, [prop('cube', 12, 0)], camera, { ...light, azimuthDeg, castGroundShadow },
    );
    const base = render(-75, false);
    const shadow = render(-75, true);
    const opposite = render(75, true);
    expect(shadow.objectIds).toEqual(base.objectIds);
    const groundPixels = Array.from(shadow.objectIds.keys()).filter(i => !shadow.objectIds[i] && shadow.rgba[i * 4 + 3] > 0);
    expect(groundPixels.length).toBeGreaterThan(20);
    expect(new Set(groundPixels.map(i => shadow.rgba[i * 4 + 3])).size).toBeGreaterThan(2);
    expect(groundPixels.some(i => opposite.rgba[i * 4 + 3] === 0)).toBe(true);
    const pitch = camera.pitchDeg * Math.PI / 180;
    const focal = height / (2 * Math.tan(camera.fovDeg * Math.PI / 360));
    for (const i of groundPixels) {
      expect(base.rgba[i * 4 + 3]).toBe(0);
      const rayY = -Math.sin(pitch) + (height / 2 - Math.floor(i / width) - 0.5) * Math.cos(pitch) / focal;
      expect(camera.distM * Math.sin(pitch) + shadow.depth[i] * rayY).toBeCloseTo(0, 5);
    }
    const room = { ...prop('room-box', 99, 0), yawDeg: 0, position: { x: 0, y: 1, z: 0 }, scale: { x: 3, y: 2, z: 3 } };
    const scene = [room, prop('cube', 12, 0)];
    const bare = renderPrimitivesScene(width, height, scene, camera, light);
    const shaded = renderPrimitivesScene(width, height, scene, camera, { ...light, castGroundShadow: true });
    expect(shaded.objectIds).toEqual(bare.objectIds);
    expect(shaded.rgba.some((value, i) => i % 4 === 0 && bare.objectIds[i / 4] === 99 && value < bare.rgba[i])).toBe(true);
  });

  it('feeds real surface normals, IDs and luminance into LT line and tone extraction', () => {
    const { gbuffer } = renderPrimitivesToGBuffer(128, 100, primitives, camera, { ...light, castGroundShadow: true });
    const lt = convertLtRegion(gbuffer);
    for (const { objectId } of primitives) {
      expect(lt.lineMask.some((ink, i) => ink === 255 && gbuffer.objectId[i] === objectId)).toBe(true);
    }
    const objectBands = lt.toneBands.filter((_, i) => gbuffer.objectId[i] !== 0);
    expect(new Set(objectBands).size).toBeGreaterThan(1);
    const backgroundBands = lt.toneBands.filter((_, i) => gbuffer.objectId[i] === 0);
    expect(new Set(backgroundBands).size).toBeGreaterThan(1);
  });

  it('keeps the sloping room floor clear while inking wall creases and silhouettes', () => {
    const room = {
      ...prop('room-box', 99, 0), yawDeg: 0,
      position: { x: 0, y: 1.25, z: 0 }, scale: { x: 4.6, y: 2.5, z: 3.6 },
    };
    const view = { distM: 5.8, yawDeg: 20, pitchDeg: 24, fovDeg: 42 };
    const { gbuffer } = renderPrimitivesToGBuffer(100, 80, [room], view, light);
    const { lineMask } = convertLtRegion(gbuffer);
    const { normal, objectId, width } = gbuffer;
    const center = 40 * 100 + 50;
    expect(vec(normal, center).y).toBeCloseTo(1);
    expect(lineMask[center]).toBe(0);

    let creases = 0, silhouettes = 0;
    for (let i = width; i < lineMask.length - width; i++) {
      if (normal[3 * i + 1] !== 1) continue;
      const above = i - width;
      if (objectId[above] === room.objectId && normal[3 * above + 1] === 0 && lineMask[above]) creases++;
      if (objectId[i + width] === 0 && lineMask[i]) silhouettes++;
    }
    expect(creases).toBeGreaterThan(0);
    expect(silhouettes).toBeGreaterThan(0);
  });

  it('still inks a depth step on one axis with matching IDs and normals', () => {
    const { lineMask } = convertLtRegion({
      width: 5, height: 1, objectId: new Uint32Array(5).fill(1),
      normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
      depth: new Float32Array([2, 2, 2, 4, 4]),
    });
    expect([...lineMask]).toEqual([0, 0, 255, 0, 0]);
  });

  it('rejects invalid sizes, nonfinite inputs, and ambiguous object IDs', () => {
    for (const [width, height] of [[0, 10], [10, -1], [2.5, 10], [10, Infinity], [16384, 16384]]) {
      expect(() => renderPrimitivesScene(width, height, primitives, camera, light)).toThrow(RangeError);
    }
    expect(() => renderPrimitivesScene(80, 80, primitives, { ...camera, fovDeg: NaN }, light)).toThrow(RangeError);
    expect(() => renderPrimitivesScene(80, 80, primitives, camera, { ...light, intensity: Infinity })).toThrow(RangeError);
    expect(() => renderPrimitivesScene(80, 80, [prop('cube', 1, NaN)], camera, light)).toThrow(RangeError);
    expect(() => renderPrimitivesScene(80, 80, [prop('cube', 0, 0)], camera, light)).toThrow(RangeError);
    expect(() => renderPrimitivesScene(80, 80, [primitives[0], primitives[0]], camera, light)).toThrow(RangeError);
  });
});

describe('joint evaluation and hand presets', () => {
  it('defines the five named poses as distinct chains with constant bone lengths and mirrored hands', () => {
    expect(HAND_POSE_PRESETS.map(({ id, label }) => [id, label])).toEqual([
      ['open', 'パー（開き手）'], ['fist', 'グー（握り拳）'], ['point', '指差し'], ['hold', '持ち手'], ['peace', 'ピース'],
    ]);
    const tips = new Set<string>();
    const lengths = ({ joints }: { joints: Vec3[] }) => joints.slice(1).map((joint, i) => vec3Len(vec3Sub(joint, joints[i])));
    const open = HAND_POSE_PRESETS[0];
    const openLengths = computeHandJoints3D(open.curl, open.spread, 'right').map(lengths);
    for (const pose of HAND_POSE_PRESETS) {
      const hands = (['right', 'left'] as const).map(side => computeHandJoints3D(pose.curl, pose.spread, side));
      expect(hands[0]).toHaveLength(5);
      tips.add(JSON.stringify(hands[0].map(({ joints }) => joints[3])));
      for (const { finger, joints } of hands[0]) {
        expect(joints).toHaveLength(4);
        joints.forEach(({ x, y, z }, index) => {
          expect([x, y, z].every(Number.isFinite)).toBe(true);
          expect(hands[1][finger].joints[index]).toEqual({ x: -x, y, z });
        });
        lengths({ joints }).forEach((length, i) => expect(Math.abs(length - openLengths[finger][i])).toBeLessThan(1e-5));
      }
    }
    expect(tips.size).toBe(5);
  });

  it('clamps interpolation and blends every curl and the spread', () => {
    const [a, b] = HAND_POSE_PRESETS;
    for (const t of [-Infinity, -0.2, 0]) expect(interpolateHandPose(a, b, t)).toEqual({ curl: a.curl, spread: a.spread });
    for (const t of [1, 1.2, Infinity]) expect(interpolateHandPose(a, b, t)).toEqual({ curl: b.curl, spread: b.spread });
    expect(interpolateHandPose(a, b, 0.5)).toEqual({ curl: a.curl.map((curl, i) => (curl + b.curl[i]) / 2), spread: 0.5 });
  });
});

describe('3D/LT dock', () => {
  it('loads the panel from its tab, updates previews, and inserts undoable layers only when idle', async () => {
    const canvas = {
      createImageData: (w: number, h: number) => new ImageData(w, h),
      putImageData: vi.fn(),
      clearRect: vi.fn(),
    };
    const mockCanvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(canvas as unknown as CanvasRenderingContext2D);
    localStorage.clear();
    useStore.getState().newDocument(100, 80, '3Dプリミティブ');
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const button = (text: string) => [...host.querySelectorAll('button')].find(el => el.textContent?.trim() === text)!;
    const choose = (select: HTMLSelectElement, value: string) => act(() => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const drawText = '3Dプリミティブをレイヤーへ描画';
    try {
      await act(async () => root.render(createElement(ExStudioDock)));
      expect(button(drawText)).toBeUndefined();
      act(() => button('3D/LT').click());
      await act(async () => { await import('../../src/ui/palettes/Scene3dPropsPanel'); });
      await vi.waitFor(() => expect(button(drawText)?.disabled).toBe(true));
      const select = host.querySelector<HTMLSelectElement>('select[aria-label="プリミティブの種類"]')!;
      act(() => button('追加').click());
      choose(select, 'sphere');
      act(() => button('追加').click());
      const list = host.querySelector('ul[aria-label="シーン内のプリミティブ"]')!;
      expect(list.textContent).toContain('立方体');
      expect(list.textContent).toContain('球体');
      expect(canvas.putImageData).toHaveBeenCalled();
      act(() => list.querySelector<HTMLButtonElement>('button[aria-label="立方体 1を削除"]')!.click());
      expect(list.textContent).not.toContain('立方体');

      const hand = host.querySelector<SVGSVGElement>('svg[aria-label="パー（開き手）のプレビュー"]')!;
      const handCard = hand.parentElement!;
      const before = hand.innerHTML;
      const [pose, view] = handCard.querySelectorAll<HTMLSelectElement>('select');
      choose(pose, 'peace');
      expect(hand.getAttribute('aria-label')).toBe('ピースのプレビュー');
      expect(hand.innerHTML).not.toBe(before);
      const perspective = hand.innerHTML;
      choose(view, 'planar');
      expect(hand.innerHTML).not.toBe(perspective);
      act(() => handCard.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
      expect(hand.querySelectorAll('circle')).toHaveLength(0);

      const oldLayers = useStore.getState().doc.layers;
      act(() => useStore.getState().beginStroke({ x: 4, y: 4, pressure: 1, t: 0 }));
      expect(useStore.getState().isStroking).toBe(true);
      expect(button(drawText).disabled).toBe(true);
      act(() => button(drawText).click());
      expect(useStore.getState().doc.layers).toHaveLength(oldLayers.length);
      act(() => useStore.getState().endStroke());
      const originalIds = useStore.getState().doc.layers.map(l => l.id);

      act(() => button(drawText).click());
      const { doc } = useStore.getState();
      const added = doc.layers.find(l => l.id === doc.activeLayerId)!;
      expect(doc.layers).toHaveLength(originalIds.length + 1);
      expect(added).toMatchObject({ name: '3Dプリミティブ', kind: 'raster', role: 'scene3d' });
      expect(added.pixels?.some((value, i) => i % 4 === 3 && value === 255)).toBe(true);
      expect(added.pixels?.some((value, i) => i % 4 === 3 && value > 0 && value < 255)).toBe(true);
      act(() => useStore.getState().undo());
      expect(useStore.getState().doc.layers.map(l => l.id)).toEqual(originalIds);
      act(() => useStore.getState().redo());
      expect(useStore.getState().doc.layers.find(l => l.id === added.id)?.pixels).toEqual(added.pixels);

      act(() => button('LT線画・トーンをレイヤーへ描画').click());
      const lt = useStore.getState().doc.layers.find(l => l.name === '3Dプリミティブ LT線画・トーン');
      expect(lt?.pixels?.some((value, i) => i % 4 === 0 && value === 0 && lt.pixels?.[i + 3] === 255)).toBe(true);
      expect(lt?.pixels?.some((value, i) => i % 4 === 0 && value === 150)).toBe(true);
    } finally {
      await act(async () => root.unmount());
      mockCanvas.mockRestore();
      host.remove();
      localStorage.clear();
    }
  });

  it('keeps mannequin controls mounted when the primitives chunk fails to load', async () => {
    // A fresh dock gets a fresh React.lazy promise even after the successful load test.
    vi.resetModules();
    let rejectChunk!: (error: Error) => void;
    vi.doMock('../../src/ui/palettes/Scene3dPropsPanel', () =>
      new Promise<never>((_, reject) => { rejectChunk = reject; }));
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    localStorage.clear();
    try {
      const { ExStudioDock: Dock } = await import('../../src/ui/palettes/ExStudioDock');
      await act(async () => root.render(createElement(Dock)));
      const tab = [...host.querySelectorAll('button')].find(el => el.textContent?.trim() === '3D/LT')!;
      await act(async () => tab.click());
      const selector = 'input[aria-label="3Dカメラ距離"]';
      const cameraControl = host.querySelector(selector);
      expect(cameraControl).not.toBeNull();
      await vi.waitFor(() => expect(rejectChunk).toBeDefined());
      await act(async () => {
        rejectChunk(new Error('Chunk load failed'));
        await vi.dynamicImportSettled();
      });
      expect(host.querySelector('.load-error[role="alert"]')).not.toBeNull();
      expect(host.querySelector(selector)).toBe(cameraControl);
      expect(host.textContent).toContain('3D デッサン人形ポーズ');
    } finally {
      await act(async () => root.unmount());
      errors.mockRestore();
      host.remove();
      localStorage.clear();
      vi.doUnmock('../../src/ui/palettes/Scene3dPropsPanel');
      vi.resetModules();
    }
  });
});
