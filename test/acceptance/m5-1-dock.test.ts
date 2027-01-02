import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type * as Mesh from '../../src/domain/scene3d/software-mesh-rasterizer';
import type * as Primitives from '../../src/domain/scene3d/primitives';

type Pbr = {
  material: { preset: string; metallic: number; roughness: number };
  lightRig: {
    key?: { azimuthDeg?: number; elevationDeg?: number; intensity?: number };
    fill: { azimuthDeg: number; elevationDeg: number; intensity: number } | null;
    shadowStrength: number; shadowSoftness: number; castGroundShadow?: boolean;
  };
};
type Draw = { target: HTMLCanvasElement; pixels?: Uint8ClampedArray; pbr?: Pbr };
type RenderMesh = (...args: [...Parameters<typeof Mesh.renderMeshToGBuffer>, pbr?: Pbr]) => ReturnType<typeof Mesh.renderMeshToGBuffer>;
type RenderPrimitives = (...args: [...Parameters<typeof Primitives.renderPrimitivesScene>, pbr?: Pbr]) => ReturnType<typeof Primitives.renderPrimitivesScene>;
type RenderGBuffer = (...args: [...Parameters<typeof Primitives.renderPrimitivesToGBuffer>, pbr?: Pbr]) => ReturnType<typeof Primitives.renderPrimitivesToGBuffer>;
const primitiveLabel = '3Dプリミティブのプレビュー';
const orbitLabel = '3Dオービットプレビュー';
const drawRaster = '3Dプリミティブをレイヤーへ描画';
const drawLt = 'LT線画・トーンをレイヤーへ描画';
const rendererPath = '../../src/platform/browser/scene3d-renderer';
const panelPath = '../../src/ui/palettes/Scene3dPropsPanel';
const meshPath = '../../src/domain/scene3d/software-mesh-rasterizer';
const primitivePath = '../../src/domain/scene3d/primitives';

function near(actual: number, expected: number) {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-6);
}

const edited: Pbr = {
  material: { preset: 'gold', metallic: 0.70, roughness: 0.40 },
  lightRig: { fill: { azimuthDeg: 55, elevationDeg: 30, intensity: 0.80 }, shadowStrength: 0.55, shadowSoftness: 0.75 },
};
function expectSettings(actual: Pbr | undefined, expected = edited) {
  expect(actual, 'PBR options rendered by the dock').toBeDefined();
  expect(actual!.material.preset).toBe(expected.material.preset);
  near(actual!.material.metallic, expected.material.metallic);
  near(actual!.material.roughness, expected.material.roughness);
  near(actual!.lightRig.shadowStrength, expected.lightRig.shadowStrength);
  near(actual!.lightRig.shadowSoftness, expected.lightRig.shadowSoftness);
  if (expected.lightRig.fill) {
    expect(actual!.lightRig.fill).not.toBeNull();
    for (const field of ['azimuthDeg', 'elevationDeg', 'intensity'] as const) {
      near(actual!.lightRig.fill![field], expected.lightRig.fill[field]);
    }
  } else {
    expect(actual!.lightRig.fill).toBeNull();
  }
}

async function withDock(
  mode: 'renderer' | 'rejected renderer' | 'rejected panel',
  verify: (fixture: Awaited<ReturnType<typeof dockFixture>>) => Promise<void>,
) {
  const fixture = await dockFixture(mode);
  try {
    await verify(fixture);
  } finally {
    await fixture.close();
  }
}

async function dockFixture(mode: 'renderer' | 'rejected renderer' | 'rejected panel') {
  vi.resetModules();
  localStorage.clear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const gpuCanvas = document.createElement('canvas');
  const draws: Draw[] = [];
  let settingsAtDraw: Pbr | undefined;
  let response: 'canvas' | 'null' | 'throw' = 'canvas';
  let lost = false;
  const gpuDraw = vi.fn((scene: { pbr?: Pbr }, width: number, height: number) => {
    if (response === 'throw') throw new Error('Renderer draw failed');
    if (response === 'null' || lost) return null;
    gpuCanvas.width = width;
    gpuCanvas.height = height;
    settingsAtDraw = scene.pbr;
    return gpuCanvas;
  });
  const rendererImport = vi.fn();
  vi.doMock(rendererPath, () => {
    rendererImport();
    if (mode === 'rejected renderer') return Promise.reject(new Error('Renderer chunk failed'));
    return {
      getAppScene3dRenderer: () => ({
        renderScene: gpuDraw,
        get isContextLost() { return lost; },
        createdContextCount: 1,
        dispose: vi.fn(),
      }),
    };
  });
  let rejectPanel: ((error: Error) => void) | undefined;
  if (mode === 'rejected panel') {
    vi.doMock(panelPath, () => new Promise<never>((_, reject) => { rejectPanel = reject; }));
  }

  const meshDraw = vi.fn<RenderMesh>();
  const primitiveDraw = vi.fn<RenderPrimitives>();
  const ltDraw = vi.fn<RenderGBuffer>();
  vi.doMock(meshPath, async (original) => {
    const module = await original<typeof Mesh>();
    meshDraw.mockImplementation(module.renderMeshToGBuffer);
    return { ...module, renderMeshToGBuffer: meshDraw };
  });
  vi.doMock(primitivePath, async (original) => {
    const module = await original<typeof Primitives>();
    primitiveDraw.mockImplementation(module.renderPrimitivesScene);
    ltDraw.mockImplementation(module.renderPrimitivesToGBuffer);
    return { ...module, renderPrimitivesScene: primitiveDraw, renderPrimitivesToGBuffer: ltDraw };
  });
  const canvasContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement, kind: string,
  ) {
    if (kind !== '2d') return null;
    const target = this;
    return {
      createImageData: (width: number, height: number) => new ImageData(width, height),
      clearRect: () => {},
      putImageData: (image: ImageData) => draws.push({ target, pixels: image.data.slice() }),
      drawImage: (from: HTMLCanvasElement) => {
        if (target.getAttribute('aria-label') === orbitLabel) {
          expect(from).toBe(gpuCanvas);
          draws.push({ target, pbr: settingsAtDraw });
        }
      },
    } as unknown as CanvasRenderingContext2D;
  } as HTMLCanvasElement['getContext']);

  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  async function close() {
    await act(async () => root.unmount());
    host.remove();
    canvasContext.mockRestore();
    for (const path of [rendererPath, panelPath, meshPath, primitivePath]) vi.doUnmock(path);
    vi.resetModules();
    vi.unstubAllGlobals();
    localStorage.clear();
  }
  try {
    const { ExStudioDock } = await import('../../src/ui/palettes/ExStudioDock');
    const { useStore } = await import('../../src/state/store');
    useStore.getState().newDocument(100, 80, 'M51-13');
    await act(async () => root.render(createElement(ExStudioDock)));
    const button = (text: string) => [...host.querySelectorAll('button')].find(el => el.textContent?.trim() === text);
    const click = (text: string) => act(async () => {
      const control = button(text);
      expect(control, text).toBeDefined();
      control!.click();
    });
    const controls = <T extends HTMLInputElement | HTMLSelectElement>(selector: string, label: string) =>
      [...host.querySelectorAll<T>(selector)].find(el => el.labels?.[0]?.textContent?.trim().startsWith(label));
    const input = (label: string) => {
      const field = controls<HTMLInputElement>('input', label);
      expect(field, label).toBeDefined();
      return field!;
    };
    const select = (label: string) => {
      const field = controls<HTMLSelectElement>('select', label);
      expect(field, label).toBeDefined();
      return field!;
    };
    const checked = (label: string) => act(async () => input(label).click());
    const choose = (field: HTMLSelectElement, value: string) => act(async () => {
      field.value = value;
      field.dispatchEvent(new Event('change', { bubbles: true }));
    });
    function setRange(field: HTMLInputElement, value: number) {
      // Use the native setter so React observes the input event as a user edit.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, String(value));
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const range = (label: string, value: number) => act(async () => setRange(input(label), value));
    const lastDraw = (label: string) => [...draws].reverse().find(draw =>
      draw.target.isConnected && draw.target.getAttribute('aria-label') === label);
    const lastCpuOrbit = () => {
      const offset = [...meshDraw.mock.calls].reverse().findIndex(call => call[1] === 140 && call[2] === 140);
      if (offset < 0) return {};
      const i = meshDraw.mock.calls.length - 1 - offset;
      return { options: meshDraw.mock.calls[i]?.[4], frame: meshDraw.mock.results[i]?.value };
    };
    return {
      host, useStore, button, click, input, select, checked, choose, range, lastDraw, draws,
      setRange, lastCpuOrbit, meshDraw, primitiveDraw, ltDraw, rendererImport, gpuDraw, gpuCanvas, close,
      setResponse: (next: typeof response) => { response = next; },
      setLost: (value: boolean) => { lost = value; },
      rejectPanel: () => rejectPanel,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

it('M51-13 3D/LT タブから設定してプレビューと出力に反映する', async () => {
  await withDock('renderer', async dock => {
    const { host, useStore, click, button, input, select, checked, choose, range, lastDraw,
      rendererImport, primitiveDraw, ltDraw, meshDraw, gpuDraw, gpuCanvas } = dock;
    const panel = 'select[aria-label="プリミティブの種類"]';
    await click('レイヤー');
    expect(host.querySelectorAll(panel)).toHaveLength(0);
    expect(rendererImport).not.toHaveBeenCalled();
    await click('3D/LT');
    await act(async () => { await vi.dynamicImportSettled(); });
    await vi.waitFor(() => expect(host.querySelectorAll(panel)).toHaveLength(1));
    await vi.waitFor(() => expect(lastDraw(orbitLabel)?.pixels).toBeDefined());
    expect(rendererImport).not.toHaveBeenCalled();
    expect(input('PBR を使用').checked).toBe(false);
    expect(host.querySelector('input[aria-label="3Dカメラ距離"]')).not.toBeNull();
    expect(host.querySelector('input[aria-label="3D接地影"]')).not.toBeNull();

    await choose(host.querySelector<HTMLSelectElement>(panel)!, 'cube');
    await click('追加');
    const before = lastDraw(primitiveLabel)!.pixels!;
    expect(before).toBeDefined();
    expect(primitiveDraw.mock.lastCall?.[5]).toBeUndefined();

    const toggle = input('PBR を使用');
    expect(toggle.type).toBe('checkbox');
    toggle.focus();
    expect(document.activeElement).toBe(toggle);
    await act(async () => {
      expect(toggle.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))).toBe(true);
      // jsdom does not perform native checkbox keyboard activation.
      toggle.click();
    });
    expect(toggle.checked).toBe(true);
    expect(select('材質プリセット').value).toBe('matte');
    expect([...select('材質プリセット').options].map(option => [option.value, option.textContent?.trim()])).toEqual([
      ['matte', 'マット'], ['satin', 'サテン'], ['steel', 'スチール'], ['gold', 'ゴールド'],
    ]);
    await choose(select('材質プリセット'), 'gold');
    near(Number(input('メタリック').value), 1);
    near(Number(input('ラフネス').value), 0.30);
    near(Number(input('影の濃さ').value), 0.70);
    near(Number(input('影の柔らかさ').value), 0.50);
    expect(input('補助光').checked).toBe(false);
    await checked('補助光');
    near(Number(input('補助光の方位').value), 55);
    near(Number(input('補助光の仰角').value), 30);
    near(Number(input('補助光の強さ').value), 0.40);
    for (const [label, min, max, step, value] of [
      ['メタリック', 0, 1, 0.01, 0.70], ['ラフネス', 0.045, 1, 0.005, 0.40],
      ['補助光の方位', -180, 180, 1, 55], ['補助光の仰角', -90, 90, 1, 30],
      ['補助光の強さ', 0, 2, 0.05, 0.80], ['影の濃さ', 0, 1, 0.05, 0.55],
      ['影の柔らかさ', 0, 1, 0.05, 0.75],
    ] as const) {
      const field = input(label);
      expect(field.type).toBe('range');
      near(Number(field.min), min);
      near(Number(field.max), max);
      near(Number(field.step), step);
      await range(label, value);
      near(Number(field.value), value);
      const numbers = field.labels![0].textContent!.match(/-?\d+(?:\.\d+)?/g) ?? [];
      expect(numbers.some(number => Math.abs(Number(number) - value) <= 1e-6)).toBe(true);
    }
    const metallic = input('メタリック');
    metallic.focus();
    for (const key of ['ArrowRight', 'Home', 'End']) {
      expect(metallic.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))).toBe(true);
      expect(document.activeElement).toBe(metallic);
    }

    expectSettings(primitiveDraw.mock.lastCall?.[5]);
    const after = lastDraw(primitiveLabel)!.pixels!;
    expect(after).toHaveLength(before.length);
    expect(after.some((value, i) => i % 4 < 3 && before[i - i % 4 + 3] === 255 &&
      after[i - i % 4 + 3] === 255 && Math.abs(value - before[i]) >= 1)).toBe(true);
    await vi.waitFor(() => expectSettings(lastDraw(orbitLabel)?.pbr));
    expect(rendererImport).toHaveBeenCalled();
    expectSettings(gpuDraw.mock.lastCall?.[0].pbr);

    for (const response of ['null', 'throw'] as const) {
      dock.setResponse(response);
      const strength = response === 'null' ? 0.6 : 0.65;
      await range('影の濃さ', strength);
      const expected = { ...edited, lightRig: { ...edited.lightRig, shadowStrength: strength } };
      await vi.waitFor(() => {
        const { frame, options } = dock.lastCpuOrbit();
        expectSettings(options, expected);
        expect(lastDraw(orbitLabel)?.pixels).toEqual(frame!.shadedRgba);
      });
      expect(host.querySelector('.load-error')).toBeNull();
    }

    dock.setResponse('canvas');
    await range('影の濃さ', 0.55);
    await vi.waitFor(() => expectSettings(lastDraw(orbitLabel)?.pbr));
    await act(async () => {
      dock.setLost(true);
      gpuCanvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
      dock.setRange(input('メタリック'), 0.73);
    });
    await range('メタリック', 0.74);
    await vi.waitFor(() => {
      expect(lastDraw(orbitLabel)?.pixels).toBeDefined();
      const { frame, options } = dock.lastCpuOrbit();
      expect(options).toBeDefined();
      near(options!.material.metallic, 0.74);
      expect(lastDraw(orbitLabel)?.pixels).toEqual(frame!.shadedRgba);
    });
    const restoredStart = dock.draws.length;
    await act(async () => {
      dock.setLost(false);
      dock.setRange(input('メタリック'), 0.70);
      gpuCanvas.dispatchEvent(new Event('webglcontextrestored'));
    });
    await vi.waitFor(() => expectSettings(lastDraw(orbitLabel)?.pbr));
    await act(async () => { await vi.dynamicImportSettled(); });
    expectSettings(lastDraw(orbitLabel)?.pbr);
    expect(dock.draws.slice(restoredStart).some(draw => draw.target.getAttribute('aria-label') === orbitLabel && draw.pbr)).toBe(true);

    expect(useStore.getState().doc.width).toBe(100);
    expect(useStore.getState().doc.height).toBe(80);
    for (const [output, name, render] of [
      [drawRaster, '3Dプリミティブ', primitiveDraw],
      [drawLt, '3Dプリミティブ LT線画・トーン', ltDraw],
    ] as const) {
      const ids = useStore.getState().doc.layers.map(layer => layer.id);
      await click(output);
      const doc = useStore.getState().doc;
      const layer = doc.layers.find(layer => layer.id === doc.activeLayerId)!;
      expect(doc.layers).toHaveLength(ids.length + 1);
      expect(layer).toMatchObject({ name, kind: 'raster', role: 'scene3d' });
      const pixels = layer.pixels!.slice();
      expect(pixels.some((value, i) => i % 4 === 3 && value === 255)).toBe(true);
      const call = render.mock.calls.find(args => args[0] === 100 && args[1] === 80);
      expectSettings(call?.[5]);
      await act(async () => useStore.getState().undo());
      expect(useStore.getState().doc.layers.map(layer => layer.id)).toEqual(ids);
      await act(async () => useStore.getState().redo());
      expect(useStore.getState().doc.layers.find(candidate => candidate.id === layer.id)?.pixels).toEqual(pixels);
    }

    const groundToggle = host.querySelector<HTMLInputElement>('input[aria-label="3D接地影"]')!;
    await act(async () => groundToggle.click());
    const countBefore = useStore.getState().doc.layers.length;
    await click('3D小物テスト');
    await vi.waitFor(() => expect(useStore.getState().doc.layers).toHaveLength(countBefore + 1));
    const prop = meshDraw.mock.calls.find(args => args[1] === 100 && args[2] === 80);
    expectSettings(prop?.[4]);
    expect(prop?.[4]?.lightRig.castGroundShadow).toBe(false);
    expect(gpuDraw.mock.lastCall?.[0].pbr?.lightRig.castGroundShadow).toBe(false);
    const propKey = prop?.[4]?.lightRig.key;
    near(propKey?.azimuthDeg ?? -35, -35);
    near(propKey?.elevationDeg ?? 40, 40);
    near(propKey?.intensity ?? 1, 1);

    const blocked = async () => {
      const ids = useStore.getState().doc.layers.map(layer => layer.id);
      for (const text of [drawRaster, drawLt, '3D小物テスト']) {
        expect(button(text)?.disabled, text).toBe(true);
        await click(text);
      }
      expect(useStore.getState().doc.layers.map(layer => layer.id)).toEqual(ids);
    };
    await act(async () => useStore.getState().beginStroke({ x: 4, y: 4, pressure: 1, t: 0 }));
    expect(useStore.getState().isStroking).toBe(true);
    await blocked();
    await act(async () => useStore.getState().endStroke());
    await act(async () => { await useStore.getState().toggleQuickMaskMode(); });
    expect(useStore.getState().quickMaskMode).toBe(true);
    await blocked();
    await act(async () => { await useStore.getState().toggleQuickMaskMode(); });

    gpuDraw.mockClear();
    await checked('PBR を使用');
    await vi.waitFor(() => {
      expect(primitiveDraw.mock.lastCall?.[5]).toBeUndefined();
      expect(lastDraw(orbitLabel)?.pixels).toBeDefined();
    });
    expect(gpuDraw).not.toHaveBeenCalled();
    await checked('PBR を使用');
    expectSettings(primitiveDraw.mock.lastCall?.[5]);

    await click('レイヤー');
    expect(host.querySelectorAll(panel)).toHaveLength(0);
    await click('3D/LT');
    await vi.waitFor(() => expect(input('PBR を使用').checked).toBe(false));
    await checked('PBR を使用');
    expect(select('材質プリセット').value).toBe('matte');
    await choose(select('材質プリセット'), 'gold');
    await act(async () => useStore.getState().newDocument(100, 80, 'M51-13 next document'));
    expect(input('PBR を使用').checked).toBe(false);
    await checked('PBR を使用');
    expect(select('材質プリセット').value).toBe('matte');

    const hand = host.querySelector<SVGSVGElement>('svg[aria-label="パー（開き手）のプレビュー"]')!;
    expect(hand).not.toBeNull();
    await choose(hand.parentElement!.querySelector('select')!, 'peace');
    expect(hand.getAttribute('aria-label')).toBe('ピースのプレビュー');
    const camera = host.querySelector<HTMLInputElement>('input[aria-label="3Dカメラ距離"]')!;
    const beforeCamera = camera.value;
    await act(async () => dock.setRange(camera, Number(beforeCamera) + Number(camera.step || 0.1)));
    expect(camera.value).not.toBe(beforeCamera);
    expect(host.textContent).toContain('3D デッサン人形ポーズ');
  });

  await withDock('rejected renderer', async dock => {
    await dock.click('3D/LT');
    await vi.waitFor(() => expect(dock.input('PBR を使用').checked).toBe(false));
    expect(dock.rendererImport).not.toHaveBeenCalled();
    await dock.checked('PBR を使用');
    await dock.choose(dock.select('材質プリセット'), 'gold');
    await act(async () => { await vi.dynamicImportSettled(); });
    await vi.waitFor(() => {
      expect(dock.rendererImport).toHaveBeenCalled();
      expect(dock.host.querySelector('.load-error')).toBeNull();
      const { frame, options } = dock.lastCpuOrbit();
      expectSettings(options, {
        material: { preset: 'gold', metallic: 1, roughness: 0.30 },
        lightRig: { fill: null, shadowStrength: 0.70, shadowSoftness: 0.50 },
      });
      expect(dock.lastDraw(orbitLabel)?.pixels).toEqual(frame!.shadedRgba);
    });
  });

  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await withDock('rejected panel', async dock => {
      await dock.click('3D/LT');
      const camera = dock.host.querySelector('input[aria-label="3Dカメラ距離"]');
      expect(camera).not.toBeNull();
      await vi.waitFor(() => expect(dock.rejectPanel()).toBeTypeOf('function'));
      await act(async () => {
        dock.rejectPanel()!(new Error('Panel chunk failed'));
        await vi.dynamicImportSettled();
      });
      expect(dock.host.querySelector('.load-error[role="alert"]')).not.toBeNull();
      expect(dock.host.querySelector('input[aria-label="3Dカメラ距離"]')).toBe(camera);
      expect(dock.host.textContent).toContain('3D デッサン人形ポーズ');
      expect(dock.rendererImport).not.toHaveBeenCalled();
    });
  } finally {
    errors.mockRestore();
  }
}, 30_000);
