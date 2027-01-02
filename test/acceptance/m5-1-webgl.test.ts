import { expect, it, vi } from 'vitest';
import { createDefaultMannequin, serializeMannequinScene } from '../../src/domain/scene3d/mannequin';
import * as renderer from '../../src/platform/browser/scene3d-renderer';
import type { Scene3RendererPort } from '../../src/platform/browser/scene3d-renderer';

const positions = [-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0];
const indices = [0, 1, 2];
const pbr = {
  material: { baseColor: [0.5, 0.5, 0.5] as const, metallic: 0, roughness: 0.5 },
  lightRig: {
    key: { azimuthDeg: 0, elevationDeg: 0, intensity: 1, color: [1, 1, 1] as const },
    ambient: 0, fill: null, castShadows: true, castGroundShadow: true,
    shadowStrength: 1, shadowBias: 0.0015, shadowSoftness: 0, shadowMapSize: 512,
  },
};
const scene = {
  positions: Float32Array.from(positions), indices: Uint32Array.from(indices),
  yawDeg: 0, pitchDeg: 0, dist: 3.2, fovYDeg: 45, pbr,
};
function withRig(lightRig: object) {
  return { ...scene, pbr: { ...pbr, lightRig: { ...pbr.lightRig, ...lightRig } } };
}

const GL = {
  NO_ERROR: 0, INVALID_OPERATION: 0x0502, OUT_OF_MEMORY: 0x0505,
  VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
  VALIDATE_STATUS: 0x8b83, ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893,
  STATIC_DRAW: 0x88e4, DYNAMIC_DRAW: 0x88e8, STREAM_DRAW: 0x88e0,
  FLOAT: 0x1406, UNSIGNED_BYTE: 0x1401, UNSIGNED_INT: 0x1405,
  TRIANGLES: 4, BACK: 0x0405, NONE: 0, LESS: 0x0201, LEQUAL: 0x0203, EQUAL: 0x0202, ALWAYS: 0x0207,
  COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x0100, DEPTH: 0x1801, COLOR: 0x1800,
  DEPTH_TEST: 0x0b71, CULL_FACE: 0x0b44, BLEND: 0x0be2, SCISSOR_TEST: 0x0c11,
  ONE: 1, ZERO: 0, SRC_ALPHA: 0x0302, ONE_MINUS_SRC_ALPHA: 0x0303, FUNC_ADD: 0x8006,
  FRAMEBUFFER: 0x8d40, DRAW_FRAMEBUFFER: 0x8ca9, READ_FRAMEBUFFER: 0x8ca8,
  FRAMEBUFFER_BINDING: 0x8ca6, DEPTH_ATTACHMENT: 0x8d00, COLOR_ATTACHMENT0: 0x8ce0,
  FRAMEBUFFER_COMPLETE: 0x8cd5, FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8cd6,
  TEXTURE_2D: 0x0de1, TEXTURE0: 0x84c0, TEXTURE1: 0x84c1,
  TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800, TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
  TEXTURE_COMPARE_MODE: 0x884c, NEAREST: 0x2600, CLAMP_TO_EDGE: 0x812f,
  DEPTH_COMPONENT24: 0x81a6, DEPTH_COMPONENT: 0x1902, RGBA: 0x1908, HIGH_FLOAT: 0x8df2,
  MAX_TEXTURE_SIZE: 0x0d33, MAX_VIEWPORT_DIMS: 0x0d3a, VIEWPORT: 0x0ba2,
};

type Kind = 'shader' | 'program' | 'buffer' | 'vao' | 'texture' | 'fbo';
type Handle = { id: number; kind: Kind; shaderType?: number; size?: number };
type Uniform = { program: Handle; name: string };
type Trace = { method: string; args: unknown[]; framebuffer: Handle | null; viewport: number[] };
type Failure = { step: string; at: number };

function fakeWebGL() {
  let nextId = 1;
  let failure: Failure | undefined;
  let matchingCalls = 0;
  let error: number = GL.NO_ERROR;
  let canvas: HTMLCanvasElement;
  let framebuffer: Handle | null = null;
  let viewport = [0, 0, 0, 0];
  let texture: Handle | null = null;
  let driverLost = false;
  const live = new Map<number, Handle>();
  const deleted = new Set<number>();
  const invalidated = new Set<number>();
  const badDeletes: unknown[] = [];
  const failedShaders = new Set<number>();
  const failedPrograms = new Set<number>();
  const textureParameters = new Map<number, Map<number, number>>();
  const badUses: Handle[] = [];
  const trace: Trace[] = [];
  const lostEvents = ['webglcontextlost', 'webglcontextrestored'];
  const loseContext = vi.fn(() => {
    // Synchronous delivery also catches registration that was left behind during dispose.
    canvas.dispatchEvent(new Event(lostEvents[0], { cancelable: true }));
  });

  function inject(step: string) {
    if (failure?.step !== step) return false;
    matchingCalls++;
    return matchingCalls === failure.at;
  }
  function record(method: string, args: unknown[]) {
    trace.push({ method, args, framebuffer, viewport: [...viewport] });
    for (const arg of args) {
      if (arg && typeof arg === 'object' && 'id' in arg && 'kind' in arg && !live.has((arg as Handle).id)) {
        if (!method.startsWith('delete')) badUses.push(arg as Handle);
      }
    }
  }
  function call(name: string) {
    return (...args: unknown[]) => { record(name, args); };
  }
  function create(kind: Kind, shaderType?: number) {
    record('create:' + kind, shaderType === undefined ? [] : [shaderType]);
    if (inject(kind)) return null;
    const handle = { id: nextId++, kind, shaderType };
    live.set(handle.id, handle);
    if (kind === 'texture') textureParameters.set(handle.id, new Map([[GL.TEXTURE_COMPARE_MODE, GL.NONE]]));
    return handle;
  }
  function remove(kind: Kind) {
    return (handle: Handle | null) => {
      record('delete:' + kind, [handle]);
      if (!handle || handle.kind !== kind || !live.delete(handle.id)) {
        badDeletes.push(handle);
        return;
      }
      deleted.add(handle.id);
    };
  }
  function setTextureParameter(target: number, name: number, value: number) {
    record('texParameter', [target, name, value]);
    if (target === GL.TEXTURE_2D && texture) textureParameters.get(texture.id)!.set(name, value);
  }
  function uniform(name: string, vector = false, matrix = false) {
    return (location: Uniform | null, ...args: unknown[]) => {
      if (location && !live.has(location.program.id)) badUses.push(location.program);
      const values = matrix ? args.slice(1) : args;
      record(name, [location, ...(vector ? Array.from(values[0] as ArrayLike<number>) : values)]);
    };
  }
  const gl = {
    ...GL,
    get drawingBufferWidth() { return canvas.width; },
    get drawingBufferHeight() { return canvas.height; },
    get canvas() { return canvas; },
    isContextLost: () => driverLost,
    getParameter: (name: number) => {
      record('getParameter', [name]);
      if (name === GL.MAX_VIEWPORT_DIMS) return new Int32Array([8192, 8192]);
      if (name === GL.MAX_TEXTURE_SIZE) return 2048;
      if (name === GL.FRAMEBUFFER_BINDING) return framebuffer;
      if (name === GL.VIEWPORT) return new Int32Array(viewport);
      return null;
    },
    getExtension: (name: string) => {
      record('getExtension', [name]);
      return name === 'WEBGL_lose_context' ? { loseContext } : null;
    },
    getError: () => {
      record('getError', []);
      const code = error;
      error = GL.NO_ERROR;
      return code;
    },
    getShaderPrecisionFormat: () => ({ rangeMin: 127, rangeMax: 127, precision: 23 }),
    createShader: (stage: number) => create('shader', stage),
    shaderSource: call('shaderSource'),
    compileShader: (shader: Handle) => {
      record('compileShader', [shader]);
      const stage = shader.shaderType === GL.FRAGMENT_SHADER ? 'fragment compile' : 'vertex compile';
      if (inject(stage)) failedShaders.add(shader.id);
    },
    getShaderParameter: (shader: Handle, query: number) => {
      record('getShaderParameter', [shader, query]);
      return query === GL.COMPILE_STATUS && !failedShaders.has(shader.id);
    },
    getShaderInfoLog: () => 'injected shader compile failure',
    deleteShader: remove('shader'),
    createProgram: () => create('program'), attachShader: call('attachShader'), detachShader: call('detachShader'),
    bindAttribLocation: call('bindAttribLocation'), validateProgram: call('validateProgram'),
    linkProgram: (program: Handle) => {
      record('linkProgram', [program]);
      if (inject('link')) failedPrograms.add(program.id);
    },
    getProgramParameter: (program: Handle, query: number) => {
      record('getProgramParameter', [program, query]);
      return query !== GL.LINK_STATUS || !failedPrograms.has(program.id);
    },
    getProgramInfoLog: () => 'injected program link failure',
    useProgram: call('useProgram'), deleteProgram: remove('program'),
    getAttribLocation: (_program: Handle, name: string) => name.toLowerCase().includes('norm') ? 1 : 0,
    getUniformLocation: (program: Handle, name: string) => ({ program, name }),
    uniform1f: uniform('uniform1f'), uniform1i: uniform('uniform1i'),
    uniform2f: uniform('uniform2f'), uniform3f: uniform('uniform3f'), uniform4f: uniform('uniform4f'),
    uniform1fv: uniform('uniform1fv', true), uniform2fv: uniform('uniform2fv', true),
    uniform3fv: uniform('uniform3fv', true), uniform4fv: uniform('uniform4fv', true),
    uniformMatrix3fv: uniform('uniformMatrix3fv', true, true), uniformMatrix4fv: uniform('uniformMatrix4fv', true, true),
    createBuffer: () => create('buffer'), deleteBuffer: remove('buffer'), bindBuffer: call('bindBuffer'),
    bufferData: call('bufferData'), bufferSubData: call('bufferSubData'),
    enableVertexAttribArray: call('enableVertexAttribArray'), disableVertexAttribArray: call('disableVertexAttribArray'),
    vertexAttribPointer: call('vertexAttribPointer'),
    createVertexArray: () => create('vao'), deleteVertexArray: remove('vao'), bindVertexArray: call('bindVertexArray'),
    createTexture: () => create('texture'), deleteTexture: remove('texture'),
    bindTexture: (target: number, handle: Handle | null) => {
      texture = handle;
      record('bindTexture', [target, handle]);
    },
    activeTexture: call('activeTexture'), texParameteri: setTextureParameter, texParameterf: setTextureParameter,
    texStorage2D: call('texStorage2D'),
    texImage2D: (...args: unknown[]) => {
      record('texImage2D', args);
      if (inject('texture storage')) error = GL.OUT_OF_MEMORY;
      else if (texture) texture.size = Number(args[3]);
    },
    createFramebuffer: () => create('fbo'), deleteFramebuffer: remove('fbo'),
    bindFramebuffer: (target: number, handle: Handle | null) => {
      if (target !== GL.READ_FRAMEBUFFER) framebuffer = handle;
      record('bindFramebuffer', [target, handle]);
    },
    framebufferTexture2D: call('framebufferTexture2D'), drawBuffers: call('drawBuffers'), readBuffer: call('readBuffer'),
    checkFramebufferStatus: (target: number) => {
      record('checkFramebufferStatus', [target]);
      return inject('framebuffer status') ? GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT : GL.FRAMEBUFFER_COMPLETE;
    },
    viewport: (...args: number[]) => { viewport = args; record('viewport', args); },
    enable: call('enable'), disable: call('disable'), clearDepth: call('clearDepth'), clearColor: call('clearColor'),
    clear: call('clear'), clearBufferfv: call('clearBufferfv'), depthFunc: call('depthFunc'),
    depthMask: call('depthMask'), colorMask: call('colorMask'), blendFunc: call('blendFunc'),
    blendFuncSeparate: call('blendFuncSeparate'), blendEquation: call('blendEquation'), cullFace: call('cullFace'),
    drawArrays: (...args: unknown[]) => {
      record('drawArrays', args);
      if (inject('frame draw')) error = GL.INVALID_OPERATION;
    },
    drawElements: () => { throw new Error('Expected non-indexed PBR drawing'); },
    readPixels: () => { throw new Error('Preview must not read back GPU pixels'); },
  };
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement, contextId: string,
  ) {
    if (contextId !== 'webgl2') return null;
    canvas = this;
    return gl as unknown as WebGL2RenderingContext;
  } as HTMLCanvasElement['getContext']);
  const add = vi.spyOn(HTMLCanvasElement.prototype, 'addEventListener');
  const removeListener = vi.spyOn(HTMLCanvasElement.prototype, 'removeEventListener');
  const width = vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set');
  const height = vi.spyOn(HTMLCanvasElement.prototype, 'height', 'set');

  return {
    trace, live, badDeletes, badUses, invalidated, deleted, getContext, loseContext, width, height,
    calls: (name: string) => trace.filter(entry => entry.method === name),
    listenerCount: (target: HTMLCanvasElement) => add.mock.calls.filter(([event, handler], i) =>
      add.mock.contexts[i] === target && lostEvents.includes(event) &&
      !removeListener.mock.calls.some(([removedEvent, removedHandler], j) =>
        removeListener.mock.contexts[j] === target && event === removedEvent && handler === removedHandler)).length,
    failAt(step: string, at = 1) { failure = { step, at }; matchingCalls = 0; },
    recover() { failure = undefined; },
    queueError(code: number) { error = code; },
    driverLost(value: boolean) {
      driverLost = value;
      if (value) {
        for (const id of live.keys()) invalidated.add(id);
        live.clear();
        framebuffer = null;
        texture = null;
      }
    },
    handles: (kind: Kind) => [...live.values()].filter(handle => handle.kind === kind),
    textureParameter: (handle: Handle, name: number) => textureParameters.get(handle.id)?.get(name),
    canvas: () => canvas,
  };
}

type Fake = ReturnType<typeof fakeWebGL>;
function expectDraws(fake: Fake, passFramebuffers: (Handle | null)[], size = 65) {
  const draws = fake.calls('drawArrays');
  expect(draws.map(draw => draw.args)).toEqual(passFramebuffers.map(() => [GL.TRIANGLES, 0, 3]));
  expect(draws.map(draw => draw.framebuffer)).toEqual(passFramebuffers);
  expect(draws.map(draw => draw.viewport)).toEqual(passFramebuffers.map(fbo => fbo ? [0, 0, 512, 512] : [0, 0, size, size]));
}

function expectUniform(fake: Fake, expected: readonly number[]) {
  const values = fake.trace.filter(entry => entry.method.startsWith('uniform'))
    .map(entry => entry.args.slice(1));
  expect(values.some(args => args.length === expected.length &&
    args.every((value, i) => typeof value === 'number' && Math.abs(value - expected[i]) <= 1e-6)),
  `uniform values ${expected.join(', ')}`).toBe(true);
}

it('M51-10 GPU は深度 FBO と色パスを正しい順で描く', () => {
  const fake = fakeWebGL();
  const main = renderer.createSharedScene3DRenderer();
  const unshadowed = renderer.createSharedScene3DRenderer();
  try {
    const canvas = main.renderScene(scene, 65, 65);
    expect(canvas).toBeInstanceOf(HTMLCanvasElement);
    expect(fake.calls('create:fbo')).toHaveLength(1);
    expect(fake.calls('create:texture')).toHaveLength(1);
    expect(fake.calls('checkFramebufferStatus')).toHaveLength(1);
    const [fbo] = fake.handles('fbo');
    const [depth] = fake.handles('texture');
    expectDraws(fake, [fbo, null]);
    expect(fake.calls('bufferData')).toHaveLength(2);
    expect(fake.calls('texStorage2D')).toHaveLength(0);
    expect(fake.calls('texImage2D').map(call => call.args)).toEqual([
      [GL.TEXTURE_2D, 0, GL.DEPTH_COMPONENT24, 512, 512, 0, GL.DEPTH_COMPONENT, GL.UNSIGNED_INT, null],
    ]);
    expect(fake.calls('framebufferTexture2D').some(call =>
      call.framebuffer === fbo && call.args[1] === GL.DEPTH_ATTACHMENT && call.args[3] === depth && call.args[4] === 0)).toBe(true);
    expect(fake.calls('drawBuffers').some(call => call.framebuffer === fbo &&
      Array.from(call.args[0] as ArrayLike<number>).join() === String(GL.NONE))).toBe(true);
    expect(fake.calls('readBuffer').some(call => call.framebuffer === fbo && call.args[0] === GL.NONE)).toBe(true);
    for (const [parameter, value] of [
      [GL.TEXTURE_MIN_FILTER, GL.NEAREST], [GL.TEXTURE_MAG_FILTER, GL.NEAREST],
      [GL.TEXTURE_WRAP_S, GL.CLAMP_TO_EDGE], [GL.TEXTURE_WRAP_T, GL.CLAMP_TO_EDGE],
      [GL.TEXTURE_COMPARE_MODE, GL.NONE],
    ]) {
      expect(fake.textureParameter(depth, parameter)).toBe(value);
    }
    const [depthDraw, colorDraw] = fake.calls('drawArrays');
    expect(fake.trace.indexOf(fake.calls('checkFramebufferStatus')[0])).toBeLessThan(fake.trace.indexOf(depthDraw));
    const clearsBeforeDraw = (draw: Trace, mask: number) => fake.trace.slice(0, fake.trace.indexOf(draw))
      .some(call => call.framebuffer === draw.framebuffer && (
        (call.method === 'clear' && (Number(call.args[0]) & mask) === mask) ||
        (call.method === 'clearBufferfv' && call.args[0] === (mask === GL.DEPTH_BUFFER_BIT ? GL.DEPTH : GL.COLOR))
      ));
    expect(clearsBeforeDraw(depthDraw, GL.DEPTH_BUFFER_BIT)).toBe(true);
    expect(clearsBeforeDraw(colorDraw, GL.COLOR_BUFFER_BIT)).toBe(true);
    expect(clearsBeforeDraw(colorDraw, GL.DEPTH_BUFFER_BIT)).toBe(true);
    expectUniform(fake, [0.5, 0.5, 0.5]);
    expectUniform(fake, [0, 0, 1]);
    expectUniform(fake, [0.0015]);
    // T is centered at the origin. Its x/y extent is ±0.5 plus 0.01 padding.
    expectUniform(fake, [1 / 0.51, 0, 0, 0, 0, 1 / 0.51, 0, 0, 0, 0, -10000, 0, 0, 0, 0, 1]);

    fake.trace.length = 0;
    expect(main.renderScene(scene, 65, 65)).toBe(canvas);
    expect(fake.calls('create:fbo')).toHaveLength(0);
    expect(fake.calls('create:texture')).toHaveLength(0);
    expect(fake.calls('bufferData')).toHaveLength(2);
    expectDraws(fake, [fbo, null]);

    fake.trace.length = 0;
    const adjusted = withRig({
      ambient: 0.27, shadowStrength: 0.63, shadowSoftness: 0.24,
      key: { ...pbr.lightRig.key, intensity: 1.92, color: [0.3, 0.4, 0.7] },
      fill: { azimuthDeg: 90, elevationDeg: 0, intensity: 0.71, color: [0.2, 0.6, 0.9] },
    });
    expect(main.renderScene({
      ...adjusted, pbr: { ...adjusted.pbr, material: { baseColor: [0.31, 0.42, 0.53], metallic: 0.37, roughness: 0.61 } },
    }, 65, 65)).toBe(canvas);
    expectUniform(fake, [0.31, 0.42, 0.53]);
    for (const direction of [[0, 0, 1], [1, 0, 0]]) expectUniform(fake, direction);
    const scalar = (value: number) => fake.trace.filter(call => call.method.startsWith('uniform'))
      .some(call => call.args.slice(1).some(actual => typeof actual === 'number' && Math.abs(actual - value) <= 1e-6));
    for (const value of [0.27, 0.63, 0.24, 0.37, 0.61]) expect(scalar(value), `uniform component ${value}`).toBe(true);
    for (const [intensity, color] of [[1.92, [0.3, 0.4, 0.7]], [0.71, [0.2, 0.6, 0.9]]] as const) {
      if (scalar(intensity)) expectUniform(fake, color);
      else expectUniform(fake, color.map(value => value * intensity));
    }

    fake.trace.length = 0;
    expect(main.renderScene(withRig({ key: { ...pbr.lightRig.key, elevationDeg: 90 } }), 65, 65)).toBe(canvas);
    expectDraws(fake, [fbo, null, null]);
    expect(fake.calls('bufferData')).toHaveLength(2);
    main.dispose();
    fake.trace.length = 0;
    expect(unshadowed.renderScene(withRig({ castShadows: false }), 65, 65)).toBeInstanceOf(HTMLCanvasElement);
    expectDraws(fake, [null]);
    expect(fake.calls('create:fbo')).toHaveLength(0);
    expect(fake.calls('create:texture')).toHaveLength(0);
  } finally {
    main.dispose();
    unshadowed.dispose();
    vi.restoreAllMocks();
  }
});

it('M51-11 GPU リソース確保が失敗しても全解放して再試行できる', () => {
  const fake = fakeWebGL();
  try {
    for (const [step, at] of [
      ['fragment compile', 1], ['fragment compile', 2], ['vertex compile', 1],
      ['link', 1], ['link', 2], ['shader', 1], ['program', 1],
      ['buffer', 1], ['buffer', 2], ['vao', 1], ['texture', 1], ['fbo', 1],
      ['texture storage', 1], ['framebuffer status', 1],
    ] as const) {
      const port = renderer.createSharedScene3DRenderer();
      try {
        fake.trace.length = 0;
        fake.failAt(step, at);
        expect(port.renderScene(scene, 65, 65), `${step} #${at}`).toBeNull();
        expect(fake.calls('drawArrays'), step).toHaveLength(0);
        expect(fake.live.size, step).toBe(0);
        fake.recover();
        expect(port.renderScene(scene, 65, 65), `retry ${step}`).toBeInstanceOf(HTMLCanvasElement);
      } finally {
        fake.recover();
        port.dispose();
      }
      expect(fake.live.size, step).toBe(0);
    }

    const port = renderer.createSharedScene3DRenderer();
    try {
      fake.loseContext.mockClear();
      fake.queueError(GL.INVALID_OPERATION);
      const canvas = port.renderScene(scene, 65, 65)!;
      expect(canvas).toBeInstanceOf(HTMLCanvasElement);
      expect(fake.listenerCount(canvas)).toBe(2);
      const old = [...fake.live.keys()].sort();
      const [oldDepth] = fake.handles('texture');
      const [oldFbo] = fake.handles('fbo');
      expect(oldDepth.size).toBe(512);
      for (const step of ['texture', 'fbo', 'texture storage', 'framebuffer status']) {
        fake.trace.length = 0;
        fake.failAt(step);
        expect(port.renderScene(withRig({ shadowMapSize: 1024 }), 65, 65), step).toBeNull();
        expect(fake.calls('drawArrays'), step).toHaveLength(0);
        expect([...fake.live.keys()].sort(), step).toEqual(old);
        fake.recover();
      }
      expect(port.renderScene(withRig({ shadowMapSize: 1024 }), 65, 65)).toBe(canvas);
      expect(fake.live.has(oldDepth.id)).toBe(false);
      expect(fake.live.has(oldFbo.id)).toBe(false);
      expect(fake.handles('texture').map(handle => handle.size)).toEqual([1024]);
      expect(fake.handles('fbo')).toHaveLength(1);
      port.dispose();
      fake.trace.length = 0;
      port.dispose();
      expect(fake.trace).toEqual([]);
      expect(fake.loseContext).toHaveBeenCalledTimes(1);
      expect(fake.live.size).toBe(0);
      expect(fake.listenerCount(canvas)).toBe(0);
      expect(port.isContextLost).toBe(false);
      expect(fake.badDeletes).toEqual([]);
      expect(fake.badUses).toEqual([]);
    } finally {
      fake.recover();
      port.dispose();
    }

    const frameFailure = renderer.createSharedScene3DRenderer();
    try {
      fake.failAt('frame draw');
      expect(frameFailure.renderScene(scene, 65, 65)).toBeNull();
      fake.recover();
      expect(frameFailure.renderScene(scene, 65, 65)).toBeInstanceOf(HTMLCanvasElement);
    } finally {
      fake.recover();
      frameFailure.dispose();
    }
    expect(fake.live.size).toBe(0);
    expect(fake.badDeletes).toEqual([]);

    const minimal = { isContextLost: () => false, viewport: vi.fn(), clearColor: vi.fn(), clear: vi.fn() };
    fake.getContext.mockReturnValue(minimal as unknown as WebGL2RenderingContext);
    const legacy = renderer.createSharedScene3DRenderer();
    try {
      const first = legacy.renderScene(JSON.parse(serializeMannequinScene(createDefaultMannequin())), 65, 65);
      expect(first).toBeInstanceOf(HTMLCanvasElement);
      expect(() => legacy.dispose()).not.toThrow();
      expect(legacy.renderScene({}, 65, 65)).not.toBe(first);
      expect(legacy.createdContextCount).toBe(2);
    } finally {
      legacy.dispose();
    }
  } finally {
    vi.restoreAllMocks();
  }
});

it('M51-12 20 ページと喪失復元イベントで同一ポートを使う', () => {
  const getAppRenderer = (renderer as { getAppScene3dRenderer?: () => Scene3RendererPort }).getAppScene3dRenderer;
  expect(getAppRenderer, 'C-03 shared renderer export').toBeTypeOf('function');
  const fake = fakeWebGL();
  const shared = getAppRenderer!();
  let replacement: Scene3RendererPort | undefined;
  try {
    expect(getAppRenderer!()).toBe(shared);
    expect(fake.getContext).not.toHaveBeenCalled();
    const separate = [renderer.createSharedScene3DRenderer(), renderer.createSharedScene3DRenderer()];
    expect(new Set([shared, ...separate]).size).toBe(3);
    separate.forEach(port => port.dispose());

    const jsonScene = { ...scene, positions: [...positions], indices: [...indices], triangleObjectIds: [17] };
    const original = JSON.stringify(jsonScene);
    const mannequinJson = serializeMannequinScene(createDefaultMannequin());
    const mannequin = JSON.parse(mannequinJson);
    const canvas = shared.renderScene(jsonScene, 65, 65)!;
    expect(canvas).toBeInstanceOf(HTMLCanvasElement);
    for (let page = 0; page < 20; page++) {
      const side = page % 2 === 0 ? 65 : 67;
      expect(getAppRenderer!().renderScene({ ...jsonScene, name: `page-${page + 1}` }, side, side)).toBe(canvas);
    }
    expect(shared.renderScene(mannequin, 65, 65)).toBe(canvas);
    const twoDContextCount = 1;
    expect([shared.createdContextCount, shared.createdContextCount + twoDContextCount]).toEqual([1, 2]);
    expect(fake.getContext).toHaveBeenCalledTimes(1);
    expect(fake.listenerCount(canvas)).toBe(2);

    for (let cycle = 0; cycle < 3; cycle++) {
      const old = [...fake.live.keys()];
      expect(old.length).toBeGreaterThan(0);
      fake.trace.length = 0;
      fake.width.mockClear();
      fake.height.mockClear();
      // The real driver may report loss before the DOM event is delivered.
      fake.driverLost(true);
      expect(shared.renderScene(jsonScene, 67, 67)).toBeNull();
      expect(fake.getContext).toHaveBeenCalledTimes(1);
      const event = new Event('webglcontextlost', { cancelable: true });
      canvas.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(shared.isContextLost).toBe(true);
      for (let i = 0; i < 3; i++) expect(shared.renderScene(jsonScene, 67, 67)).toBeNull();
      shared.restoreContext();
      expect(shared.isContextLost).toBe(true);
      expect(fake.trace).toEqual([]);
      expect(fake.width).not.toHaveBeenCalled();
      expect(fake.height).not.toHaveBeenCalled();

      fake.driverLost(false);
      canvas.dispatchEvent(new Event('webglcontextrestored'));
      expect(shared.isContextLost).toBe(false);
      expect(fake.trace).toEqual([]);
      expect(shared.renderScene(jsonScene, 65, 65)).toBe(canvas);
      expectDraws(fake, [fake.handles('fbo')[0], null]);
      expect(old.every(id => fake.invalidated.has(id) && !fake.live.has(id) && !fake.deleted.has(id))).toBe(true);
      expect(shared.createdContextCount).toBe(1);
      expect(fake.getContext).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(jsonScene)).toBe(original);
      expect(JSON.stringify(mannequin)).toBe(mannequinJson);
    }

    const liveIds = [...fake.live.keys()];
    shared.simulateContextLoss();
    expect(shared.isContextLost).toBe(true);
    expect(liveIds.every(id => fake.deleted.has(id))).toBe(true);
    fake.trace.length = 0;
    expect(shared.renderScene(jsonScene, 67, 67)).toBeNull();
    shared.restoreContext();
    expect(shared.isContextLost).toBe(false);
    expect(fake.trace).toEqual([]);
    expect(shared.renderScene(jsonScene, 65, 65)).toBe(canvas);
    expectDraws(fake, [fake.handles('fbo')[0], null]);
    expect(shared.createdContextCount).toBe(1);
    expect(JSON.stringify(jsonScene)).toBe(original);
    expect(JSON.stringify(mannequin)).toBe(mannequinJson);
    shared.dispose();
    expect(fake.live.size).toBe(0);
    expect(fake.badDeletes).toEqual([]);
    expect(fake.badUses).toEqual([]);
    expect(fake.listenerCount(canvas)).toBe(0);
    replacement = getAppRenderer!();
    expect(replacement).not.toBe(shared);
    expect(getAppRenderer!()).toBe(replacement);
    expect(fake.getContext).toHaveBeenCalledTimes(1);
  } finally {
    shared.dispose();
    replacement?.dispose();
    vi.restoreAllMocks();
  }
});
