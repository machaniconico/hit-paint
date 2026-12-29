// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { GpuLiquifySession, LIQUIFY_FRAGMENT_SHADER, LIQUIFY_VERTEX_SHADER } from '../../src/platform/browser/gpu-liquify';
import { applyLiquifyDab } from '../../src/tools/liquify-ex';
import {
  clampSwingTwist, createDefaultMannequin, getMannequinLimbPositions, MANNEQUIN_FK_JOINTS,
  mirrorMannequinPose, poseMannequin, quatFromEulerDeg, quatMul, quatNorm, quatRotateVec,
  sanitizeMannequinPose, type MannequinPose,
} from '../../src/domain/scene3d/mannequin';
import { useStore } from '../../src/state/store';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const modes = ['push', 'bloat', 'pinch', 'twirl-cw', 'twirl-ccw', 'reconstruct'] as const;
const dab = { mode: 'push' as const, x: 8, y: 8, dx: 3, dy: -1, radius: 7, strength: 0.6 };
const image = () => ({
  width: 16, height: 16, pixels: Uint8ClampedArray.from({ length: 1024 }, (_, i) => i * 17 % 256),
});

function mockWebGL(failure?: 'compile' | 'link' | 'fbo') {
  return {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, FRAMEBUFFER_COMPLETE: 3,
    NO_ERROR: 0, INVALID_OPERATION: 0x0502, OUT_OF_MEMORY: 0x0505, getError: vi.fn(() => 0),
    createShader: () => ({}), shaderSource: vi.fn(), compileShader: vi.fn(), deleteShader: vi.fn(),
    getShaderParameter: () => failure !== 'compile', attachShader: vi.fn(), linkProgram: vi.fn(),
    createProgram: () => ({}), getProgramParameter: () => failure !== 'link', useProgram: vi.fn(),
    deleteProgram: vi.fn(), getUniformLocation: () => ({}), uniform1i: vi.fn(), uniform1f: vi.fn(), uniform2f: vi.fn(),
    activeTexture: vi.fn(), bindTexture: vi.fn(), texParameteri: vi.fn(), texImage2D: vi.fn(), texSubImage2D: vi.fn(),
    createTexture: vi.fn(() => ({})), deleteTexture: vi.fn(), disable: vi.fn(), viewport: vi.fn(),
    createFramebuffer: vi.fn(() => ({})), deleteFramebuffer: vi.fn(), bindFramebuffer: vi.fn(),
    framebufferTexture2D: vi.fn(), checkFramebufferStatus: () => failure === 'fbo' ? 0 : 3,
    drawArrays: vi.fn(), blitFramebuffer: vi.fn(), readPixels: vi.fn(), isContextLost: () => false,
    canvas: document.createElement('canvas'),
  };
}

describe('live Liquify', () => {
  it('keeps the last valid pixel when drawArrays reports INVALID_OPERATION', () => {
    const gl = mockWebGL();
    const pixels = new Uint8ClampedArray([255, 255, 255, 255]);
    const live = new GpuLiquifySession({ width: 1, height: 1, pixels, gl: gl as unknown as WebGL2RenderingContext });
    const front = gl.createFramebuffer.mock.results[0].value;
    gl.drawArrays.mockImplementation(() => { gl.getError.mockReturnValueOnce(gl.INVALID_OPERATION); });
    gl.readPixels.mockImplementation((_x, _y, _width, _height, _format, _type, out: Uint8Array) => {
      // The undrawn back buffer is still zero-filled.
      if (gl.bindFramebuffer.mock.lastCall![1] === front) out.set(pixels);
    });

    expect(live.applyDab({ ...dab, x: 0, y: 0 })).toBe(false);
    expect(gl.drawArrays).toHaveBeenCalledOnce();
    expect(live.commit()).toEqual(pixels);
    expect(gl.bindFramebuffer.mock.lastCall![1]).toBe(front);
    expect(live.commit()).toEqual(pixels);
  });

  it.each(['radius', 'strength'])('rejects %s that rounds to zero in Float32', field => {
    const gl = mockWebGL();
    const live = new GpuLiquifySession({ ...image(), gl: gl as unknown as WebGL2RenderingContext });
    expect(live.applyDab({ mode: 'push', x: 0, y: 0, dx: 1, radius: 1, strength: 1, [field]: 1e-50 })).toBe(false);
    expect(gl.drawArrays).not.toHaveBeenCalled();
  });

  it('compiles both shaders, alternates targets and previews without readback', () => {
    const gl = mockWebGL();
    gl.getError.mockReturnValueOnce(gl.INVALID_OPERATION);
    const live = new GpuLiquifySession({ ...image(), gl: gl as unknown as WebGL2RenderingContext });
    expect(live.backend).toBe('webgl2');
    expect(gl.compileShader).toHaveBeenCalledTimes(2);
    expect(gl.shaderSource.mock.calls.map(call => call[1])).toEqual([LIQUIFY_VERTEX_SHADER, LIQUIFY_FRAGMENT_SHADER]);
    expect(gl.createTexture).toHaveBeenCalledTimes(3);
    const targets = [];
    for (const mode of modes) {
      expect(live.applyDab({ ...dab, mode })).toBe(true);
      targets.push(gl.bindFramebuffer.mock.lastCall![1]);
      live.renderPreviewToCanvas(gl.canvas);
    }
    expect(targets[0]).not.toBe(targets[1]);
    expect(targets[0]).toBe(targets[2]);
    expect(gl.drawArrays).toHaveBeenCalledTimes(6);
    expect(gl.blitFramebuffer).toHaveBeenCalledTimes(6);
    expect(gl.readPixels).not.toHaveBeenCalled();
    expect(live.commit()).toHaveLength(1024);
    expect(gl.readPixels).toHaveBeenCalledTimes(1);
    gl.getError.mockReturnValueOnce(gl.INVALID_OPERATION);
    live.reset();
    expect(live.backend).toBe('webgl2');
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);
    live.dispose();
    live.dispose();
    expect(gl.deleteShader).toHaveBeenCalledTimes(2);
    expect(gl.deleteProgram).toHaveBeenCalledTimes(1);
    expect(gl.deleteTexture).toHaveBeenCalledTimes(3);
    expect(gl.deleteFramebuffer).toHaveBeenCalledTimes(2);
    expect(live.applyDab(dab)).toBe(false);
  });

  it.each(['before', 'during'] as const)('throws when the WebGL context is lost %s readPixels', when => {
    const gl = mockWebGL();
    const pixels = new Uint8ClampedArray([255, 255, 255, 255]);
    const live = new GpuLiquifySession({ width: 1, height: 1, pixels, gl: gl as unknown as WebGL2RenderingContext });
    let contextLost = when === 'before';
    gl.isContextLost = () => contextLost;
    gl.readPixels.mockImplementation(() => { contextLost = true; });

    expect(live.backend).toBe('webgl2');
    expect(() => live.commit()).toThrow(/context lost/i);
    expect(gl.readPixels).toHaveBeenCalledTimes(when === 'during' ? 1 : 0);
  });

  it('throws when WebGL reports a readback error', () => {
    const gl = mockWebGL();
    const live = new GpuLiquifySession({ ...image(), gl: gl as unknown as WebGL2RenderingContext });
    gl.readPixels.mockImplementation(() => { gl.getError.mockReturnValueOnce(gl.INVALID_OPERATION); });

    expect(live.backend).toBe('webgl2');
    expect(() => live.commit()).toThrow(/readback failed/i);
    expect(gl.readPixels).toHaveBeenCalledOnce();
  });

  it.each([1, 2, 3])('cleans up and falls back when texture upload %i runs out of memory', upload => {
    const gl = mockWebGL();
    gl.texImage2D.mockImplementation(() => {
      if (gl.texImage2D.mock.calls.length === upload) gl.getError.mockReturnValueOnce(gl.OUT_OF_MEMORY);
    });
    const input = image();
    const live = new GpuLiquifySession({ ...input, gl: gl as unknown as WebGL2RenderingContext });

    expect(live.backend).toBe('cpu');
    expect(gl.texImage2D).toHaveBeenCalledTimes(upload);
    expect(gl.deleteProgram).toHaveBeenCalledOnce();
    expect(gl.deleteTexture.mock.calls.length).toBe(gl.createTexture.mock.calls.length);
    expect(gl.deleteFramebuffer.mock.calls.length).toBe(gl.createFramebuffer.mock.calls.length);
    expect(live.applyDab({ ...dab, mode: 'reconstruct' })).toBe(true);
    expect(gl.drawArrays).not.toHaveBeenCalled();
    expect(live.commit()).toEqual(input.pixels);
    live.dispose();
  });

  it('resets to the original on the CPU when the WebGL reset upload runs out of memory', () => {
    const gl = mockWebGL();
    const input = image();
    const live = new GpuLiquifySession({ ...input, gl: gl as unknown as WebGL2RenderingContext });
    gl.readPixels.mockImplementation((_x, _y, _width, _height, _format, _type, out: Uint8Array) => out.fill(128));
    gl.texSubImage2D.mockImplementation(() => { gl.getError.mockReturnValueOnce(gl.OUT_OF_MEMORY); });

    expect(live.backend).toBe('webgl2');
    expect(live.applyDab(dab)).toBe(true);
    expect(live.commit()).not.toEqual(input.pixels);
    live.reset();

    expect(gl.texSubImage2D).toHaveBeenCalledOnce();
    expect(live.backend).toBe('cpu');
    expect(gl.deleteProgram).toHaveBeenCalledOnce();
    expect(gl.deleteTexture).toHaveBeenCalledTimes(3);
    expect(gl.deleteFramebuffer).toHaveBeenCalledTimes(2);
    expect(live.commit()).toEqual(input.pixels);

    const preview = document.createElement('canvas');
    const putImageData = vi.fn();
    vi.spyOn(preview, 'getContext').mockReturnValue({ putImageData } as unknown as CanvasRenderingContext2D);
    live.renderPreviewToCanvas(preview);
    expect(putImageData.mock.lastCall![0].data).toEqual(input.pixels);

    const expected = input.pixels.slice();
    applyLiquifyDab(expected, input.width, input.height, dab);
    expect(live.applyDab(dab)).toBe(true);
    expect(live.commit()).toEqual(expected);
    expect(gl.drawArrays).toHaveBeenCalledOnce();
    expect(gl.readPixels).toHaveBeenCalledOnce();
    live.dispose();
  });

  it.each(['compile', 'link', 'fbo'] as const)('cleans up and falls back on %s failure', failure => {
    const gl = mockWebGL(failure);
    const live = new GpuLiquifySession({ ...image(), gl: gl as unknown as WebGL2RenderingContext });
    expect(live.backend).toBe('cpu');
    expect(gl.deleteProgram).toHaveBeenCalledOnce();
    expect(gl.deleteTexture.mock.calls.length).toBe(gl.createTexture.mock.calls.length);
    expect(gl.deleteFramebuffer.mock.calls.length).toBe(gl.createFramebuffer.mock.calls.length);
    expect(live.applyDab(dab)).toBe(true);
    expect(live.commit()).not.toEqual(image().pixels);
    live.dispose();
  });

  it('matches all CPU modes, owns the snapshot and returns independent commits', () => {
    const input = image();
    const live = new GpuLiquifySession({ ...input, gl: null });
    expect(live.backend).toBe('cpu');
    const expected = input.pixels.slice();
    for (const mode of modes) {
      const before = expected.slice();
      applyLiquifyDab(expected, 16, 16, { ...dab, mode, originalSnapshot: input.pixels });
      expect(live.applyDab({ ...dab, mode })).toBe(true);
      expect(expected).not.toEqual(before);
      expect(live.commit()).toEqual(expected);
    }
    expect(input.pixels).toEqual(image().pixels);
    input.pixels.fill(0);
    live.reset();
    live.commit().fill(0);
    expect(live.commit()).toEqual(image().pixels);
    live.dispose();
  });

  it('rejects invalid dimensions and ignores malformed dabs', () => {
    for (const values of [{ width: 0 }, { height: 1.5 }, { width: 2 }, { height: -16 }]) {
      expect(() => new GpuLiquifySession({ ...image(), ...values, gl: null })).toThrow(RangeError);
    }
    const live = new GpuLiquifySession({ ...image(), gl: null });
    for (const patch of [{ x: NaN }, { y: -1 }, { dx: Infinity }, { strength: NaN }, { radius: 0 }, { radius: Infinity }]) {
      expect(live.applyDab({ ...dab, ...patch })).toBe(false);
    }
    expect(live.commit()).toEqual(image().pixels);
  });

  it.each(['x', 'y', 'radius', 'strength', 'dx', 'dy'] as const)('rejects a string %s in a CPU twirl dab without changing pixels', field => {
    const pixels = Uint8ClampedArray.from({ length: 3 * 3 * 4 }, (_, i) => i * 7);
    const live = new GpuLiquifySession({ width: 3, height: 3, pixels, gl: null });

    expect(live.applyDab({
      mode: 'twirl-cw', x: 1, y: 1, radius: 3, strength: 1, [field]: '1' as unknown as number,
    })).toBe(false);
    expect(live.commit()).toEqual(pixels);
  });
});

const angles = { pitchDeg: 24, yawDeg: -15, rollDeg: 40 };
const pose: MannequinPose = { armLeftDeg: 25, armRightDeg: -10, headTiltDeg: 15, camDistM: 3 };

describe('articulated mannequin', () => {
  it('rotates around X and normalizes finite inputs independently', () => {
    const q = quatFromEulerDeg({ pitchDeg: 90, yawDeg: NaN, rollDeg: Infinity });
    expect(quatNorm(q)).toBeCloseTo(1);
    expect(quatRotateVec(q, { x: 0, y: 1, z: 0 }).z).toBeCloseTo(1);
    expect(sanitizeMannequinPose({ jointAngles: {
      unknown: angles, spine: null, head: { pitchDeg: 300, yawDeg: -300, rollDeg: Infinity },
    } }).jointAngles).toEqual({ head: { pitchDeg: 180, yawDeg: -180, rollDeg: 0 } });
  });

  it('poses every joint, composes the arm tilt and clamps swing and twist before selective IK', () => {
    const scene = createDefaultMannequin();
    const rest = poseMannequin(scene, pose);
    for (const { id } of MANNEQUIN_FK_JOINTS) {
      const posed = poseMannequin(scene, { ...pose, jointAngles: { [id]: angles } });
      const index = posed.bones.findIndex(b => b.id === id.replace('forearm', 'foreArm'));
      expect(posed.bones[index].rotation).not.toEqual(rest.bones[index].rotation);
    }
    const arm = rest.bones.find(b => b.id === 'upperArmL')!;
    const extreme = { pitchDeg: 165, yawDeg: 155, rollDeg: 0 };
    const jointAngles = { upperArmL: extreme, shinR: angles, forearmR: angles };
    const fk = poseMannequin(scene, { ...pose, jointAngles });
    const raw = quatMul(arm.rotation, quatFromEulerDeg(extreme));
    const limited = clampSwingTwist(raw, arm.limit!);
    expect(limited).not.toEqual(raw);
    expect(fk.bones.find(b => b.id === arm.id)!.rotation).toEqual(limited);
    const ikTargets = { handR: { x: 0.35, y: 1.1, z: 0.2 } };
    const mixed = poseMannequin(scene, { ...pose, jointAngles, ikTargets });
    expect(getMannequinLimbPositions(mixed).footR).toEqual(getMannequinLimbPositions(fk).footR);
    expect(getMannequinLimbPositions(mixed).handR).toEqual(getMannequinLimbPositions(poseMannequin(scene, { ...pose, ikTargets })).handR);
  });

  it('reflects both limb chains and central rotations and is an involution', () => {
    const input = { ...pose, jointAngles: { chest: angles, thighL: angles }, ikTargets: { handR: { x: 0.3, y: 1.1, z: 0.2 } } };
    const reflected = { pitchDeg: 24, yawDeg: 15, rollDeg: -40 };
    const mirror = mirrorMannequinPose(input);
    expect(mirror).toEqual({ ...pose, armLeftDeg: -10, armRightDeg: 25, headTiltDeg: -15,
      jointAngles: { chest: reflected, thighR: reflected }, ikTargets: { handL: { x: -0.3, y: 1.1, z: 0.2 } } });
    expect(mirrorMannequinPose(mirror)).toEqual(input);
  });
});

describe('EX studio live controls', () => {
  const mount = (tab: string, gl?: ReturnType<typeof mockWebGL>) => {
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const ctx = { createImageData: (w: number, h: number) => new ImageData(w, h), putImageData: vi.fn() };
    const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, type: string) {
      if (type === 'webgl2' && gl) {
        gl.canvas = this;
        return gl as unknown as WebGL2RenderingContext;
      }
      // A WebGL-bound canvas cannot acquire a 2D context, even after GPU resources are disposed.
      return type === '2d' && this !== gl?.canvas ? ctx as unknown as CanvasRenderingContext2D : null;
    });
    const button = (name: string) => Array.from(container.querySelectorAll('button')).find(b => b.textContent === name)!;
    const click = (name: string) => act(() => button(name).click());
    const field = (name: string) => container.querySelector<HTMLInputElement | HTMLSelectElement>(`[aria-label="${name}"]`)!;
    const change = (name: string, value: string) => act(() => {
      const element = field(name);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!.call(element, value);
      element.dispatchEvent(new Event('change', { bubbles: true }));
    });
    act(() => root.render(createElement(ExStudioDock)));
    click(tab);
    return { container, button, click, field, change, ctx, close() {
      act(() => root.unmount());
      container.remove();
      spy.mockRestore();
    } };
  };

  const dragPreview = (preview: HTMLElement) => act(() => {
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
      preview.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: type === 'pointerdown' ? 55 : 85, clientY: 85 }));
    }
  });

  it('previews a drag, resets, commits once, undoes and discards stale work on layer change', () => {
    useStore.getState().newDocument(16, 16, 'Liquify');
    const doc = useStore.getState().doc;
    const pixels = doc.layers.find(l => l.id === doc.activeLayerId)!.pixels!;
    pixels.set(image().pixels);
    const ui = mount('ツール');
    try {
      expect(ui.container.textContent).toContain('CPU');
      expect(ui.field('ライブゆがみモード').children).toHaveLength(6);
      ui.change('ゆがみ半径', '7');
      ui.change('ゆがみ強さ', '60');
      const preview = ui.field('ゆがみプレビュー');
      vi.spyOn(preview, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 160, 160));
      const stroke = () => dragPreview(preview);
      stroke();
      expect(ui.ctx.putImageData.mock.lastCall![0].data).not.toEqual(pixels);
      expect(pixels).toEqual(image().pixels);
      ui.click('ゆがみリセット');
      expect(ui.ctx.putImageData.mock.lastCall![0].data).toEqual(pixels);
      expect(ui.button('ゆがみ確定').disabled).toBe(true);
      ui.change('ライブゆがみモード', 'pinch');
      stroke();
      const expected = ui.ctx.putImageData.mock.lastCall![0].data;
      ui.click('ゆがみ確定');
      expect(pixels).toEqual(expected);
      expect(pixels).not.toEqual(image().pixels);
      act(() => { useStore.getState().undo(); });
      expect(useStore.getState().doc.layers.find(l => l.id === doc.activeLayerId)!.pixels).toEqual(image().pixels);
      stroke();
      act(() => { useStore.getState().addLayer(); });
      expect(ui.button('ゆがみ確定').disabled).toBe(true);
    } finally { ui.close(); }
  });

  it('remounts the WebGL preview in 2D and previews further drags when reset runs out of GPU memory', () => {
    const input = image();
    useStore.getState().newDocument(input.width, input.height, 'Liquify');
    const doc = useStore.getState().doc;
    const pixels = doc.layers.find(l => l.id === doc.activeLayerId)!.pixels!;
    pixels.set(input.pixels);
    const gl = mockWebGL();
    gl.texSubImage2D.mockImplementation(() => { gl.getError.mockReturnValueOnce(gl.OUT_OF_MEMORY); });
    vi.stubGlobal('WebGL2RenderingContext', function WebGL2RenderingContext() {});
    const ui = mount('ツール', gl);
    try {
      const preview = () => ui.container.querySelector<HTMLCanvasElement>('canvas[aria-label="ゆがみプレビュー"]')!;
      const gpuCanvas = preview();
      expect(ui.container.querySelector('h4 .ex-status')?.textContent).toBe('WebGL2');
      expect(gl.canvas).toBe(gpuCanvas);
      vi.spyOn(gpuCanvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 160, 160));
      dragPreview(gpuCanvas);
      expect(gl.drawArrays).toHaveBeenCalledOnce();
      expect(gl.blitFramebuffer).toHaveBeenCalledTimes(2);
      expect(ui.ctx.putImageData).not.toHaveBeenCalled();
      expect(ui.button('ゆがみリセット').disabled).toBe(false);

      ui.click('ゆがみリセット');

      expect(gl.texSubImage2D).toHaveBeenCalledOnce();
      const cpuCanvas = preview();
      expect(cpuCanvas).not.toBe(gpuCanvas);
      expect(gpuCanvas.isConnected).toBe(false);
      expect(cpuCanvas.getContext('2d')).toBe(ui.ctx);
      expect(ui.container.querySelector('h4 .ex-status')?.textContent).toBe('CPU');
      expect(ui.ctx.putImageData).toHaveBeenCalledOnce();
      expect(ui.ctx.putImageData.mock.lastCall![0].data).toEqual(input.pixels);
      expect(ui.button('ゆがみ確定').disabled).toBe(true);
      expect(ui.button('ゆがみリセット').disabled).toBe(true);

      vi.spyOn(cpuCanvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 160, 160));
      dragPreview(cpuCanvas);
      const expected = input.pixels.slice();
      applyLiquifyDab(expected, input.width, input.height, { ...dab, dy: 0, radius: 64, strength: 0.5 });
      expect(expected).not.toEqual(input.pixels);
      expect(ui.ctx.putImageData).toHaveBeenCalledTimes(2);
      expect(ui.ctx.putImageData.mock.lastCall![0].data).toEqual(expected);
      expect(ui.button('ゆがみ確定').disabled).toBe(false);
      expect(pixels).toEqual(input.pixels);
      expect(gl.drawArrays).toHaveBeenCalledOnce();
    } finally {
      ui.close();
      vi.unstubAllGlobals();
    }
  });

  it('moves the preview hand, mirrors FK and resets one or all joints', () => {
    const ui = mount('3D/LT');
    try {
      const hand = ui.field('左手IK');
      const initial = hand.style.left;
      ui.change('FK関節', 'forearmL');
      ui.change('Roll', '65');
      expect(hand.style.left).not.toBe(initial);
      ui.change('Pitch', '25');
      ui.change('Yaw', '10');
      ui.click('左右反転');
      expect(hand.style.left).toBe(initial);
      ui.change('FK関節', 'forearmR');
      expect(['Pitch', 'Yaw', 'Roll'].map(k => ui.field(k).value)).toEqual(['25', '-10', '-65']);
      ui.change('FK関節', 'neck');
      ui.change('Pitch', '45');
      ui.click('関節リセット');
      expect(ui.field('Pitch').value).toBe('0');
      ui.change('FK関節', 'forearmR');
      expect(ui.field('Pitch').value).toBe('25');
      ui.click('全FKリセット');
      expect(ui.field('Pitch').value).toBe('0');
    } finally { ui.close(); }
  });
});
