import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { convertLtRegion, type LtGBuffer } from '../../src/domain/scene3d/lt-conversion';
import { createDefaultMannequin, deserializeMannequinScene, serializeMannequinScene } from '../../src/domain/scene3d/mannequin';
import { renderPrimitivesScene, renderPrimitivesToGBuffer, type PrimitiveInstance } from '../../src/domain/scene3d/primitives';
import { renderMannequinToGBuffer } from '../../src/domain/scene3d/scene3d-software-gbuffer';
import { renderMeshToGBuffer } from '../../src/domain/scene3d/software-mesh-rasterizer';
import * as renderer from '../../src/platform/browser/scene3d-renderer';

const renderMesh = renderMeshToGBuffer as (
  ...args: [...Parameters<typeof renderMeshToGBuffer>, pbr?: unknown]
) => ReturnType<typeof renderMeshToGBuffer>;
const renderPrimitives = renderPrimitivesScene as (
  ...args: [...Parameters<typeof renderPrimitivesScene>, pbr?: unknown]
) => ReturnType<typeof renderPrimitivesScene>;
const renderGBuffer = renderPrimitivesToGBuffer as (
  ...args: [...Parameters<typeof renderPrimitivesToGBuffer>, pbr?: unknown]
) => ReturnType<typeof renderPrimitivesToGBuffer>;

const vertices = [-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0];
const mesh = {
  name: 'M51-T', positions: new Float32Array(vertices), indices: new Uint32Array([0, 1, 2]),
  triangleObjectIds: new Uint32Array([17]),
};
const meshCamera = { yawDeg: 0, pitchDeg: 0, distanceM: 3.2, fovYDeg: 45 };
const orbit = { yawDeg: 0, pitchDeg: 0, dist: 3.2, fovYDeg: 45 };
const primitiveCamera = { distM: 5.4, yawDeg: 0, pitchDeg: 25, fovDeg: 42 };
const oldLight = { azimuthDeg: -35, elevationDeg: 40, intensity: 1, castGroundShadow: true };
const cube: PrimitiveInstance = {
  kind: 'cube', id: 'cube', objectId: 12, position: { x: 0, y: 1.4, z: 0 },
  scale: { x: 0.6, y: 0.6, z: 0.6 }, yawDeg: 0,
};
const mannequinJson = serializeMannequinScene(createDefaultMannequin());
const sourceRoot = fileURLToPath(new URL('../../src/', import.meta.url));
const domainPath = '../../src/domain/scene3d/pbr-lighting.ts';
type ShadowInputs = {
  renderShadowMap(geometry: { positions: ArrayLike<number>; indices: ArrayLike<number> }, matrix: ArrayLike<number>, size: number):
    { size: number; depth: Float32Array } | null;
};
const shadowModules = import.meta.glob<ShadowInputs>('../../src/domain/scene3d/pbr-lighting.ts');
const identity = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

// Small spy context for validation and legacy calls. Detailed PBR pass validation is in M51-10.
function captureContext() {
  let canvas: HTMLCanvasElement;
  const limits = { viewport: new Int32Array([8192, 8192]), texture: 2048, widthOffset: 0 };
  const noop = () => {};
  const gl = {
    VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82, ARRAY_BUFFER: 0x8892, STATIC_DRAW: 0x88e4, DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406, COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x0100, DEPTH_TEST: 0x0b71,
    TRIANGLES: 4, LESS: 0x0201, FRAMEBUFFER: 0x8d40, FRAMEBUFFER_COMPLETE: 0x8cd5,
    TEXTURE_2D: 0x0de1, TEXTURE0: 0x84c0, DEPTH_COMPONENT24: 0x81a6, DEPTH_COMPONENT: 0x1902,
    UNSIGNED_INT: 0x1405, DEPTH_ATTACHMENT: 0x8d00, NEAREST: 0x2600, CLAMP_TO_EDGE: 0x812f,
    TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800, TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
    TEXTURE_COMPARE_MODE: 0x884c, NONE: 0, NO_ERROR: 0, MAX_VIEWPORT_DIMS: 0x0d3a, MAX_TEXTURE_SIZE: 0x0d33,
    get drawingBufferWidth() { return canvas.width + limits.widthOffset; },
    get drawingBufferHeight() { return canvas.height; },
    isContextLost: () => false,
    getExtension: vi.fn(() => null),
    getError: vi.fn(() => 0),
    getParameter: vi.fn((name: number) => name === 0x0d3a ? limits.viewport : limits.texture),
    createShader: vi.fn(() => ({})), shaderSource: noop, compileShader: noop,
    getShaderParameter: () => true, getShaderInfoLog: () => '', deleteShader: noop,
    createProgram: vi.fn(() => ({})), attachShader: noop, detachShader: noop, linkProgram: noop,
    getProgramParameter: () => true, getProgramInfoLog: () => '', useProgram: noop, deleteProgram: noop,
    getAttribLocation: (_program: unknown, name: string) => name.includes('norm') ? 1 : 0,
    bindAttribLocation: noop, getUniformLocation: () => ({}), enableVertexAttribArray: noop,
    disableVertexAttribArray: noop, vertexAttribPointer: noop,
    createBuffer: vi.fn(() => ({})), bindBuffer: noop, bufferData: vi.fn(), deleteBuffer: noop,
    createVertexArray: vi.fn(() => ({})), bindVertexArray: vi.fn(), deleteVertexArray: noop,
    createTexture: vi.fn(() => ({})), bindTexture: vi.fn(), activeTexture: noop, deleteTexture: noop,
    texParameteri: noop, texImage2D: vi.fn(),
    createFramebuffer: vi.fn(() => ({})), bindFramebuffer: vi.fn(), framebufferTexture2D: noop,
    checkFramebufferStatus: () => 0x8cd5, deleteFramebuffer: noop, readBuffer: noop, drawBuffers: noop,
    uniformMatrix4fv: noop, uniformMatrix3fv: noop, uniform1f: noop, uniform1i: noop,
    uniform2f: noop, uniform2fv: noop, uniform3f: noop, uniform3fv: noop, uniform4f: noop, uniform4fv: noop,
    clear: vi.fn(), clearColor: vi.fn(), clearDepth: noop, colorMask: noop, depthMask: noop,
    depthFunc: noop, enable: noop, disable: noop, viewport: vi.fn(), blendFunc: noop,
    drawArrays: vi.fn(), drawElements: vi.fn(),
    readPixels: () => { throw new Error('Unexpected readPixels'); },
  };
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement, kind: string,
  ) {
    if (kind !== 'webgl2') return null;
    canvas = this;
    return gl as unknown as WebGL2RenderingContext;
  } as HTMLCanvasElement['getContext']);
  const createElement = vi.spyOn(document, 'createElement');
  const width = vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set');
  const height = vi.spyOn(HTMLCanvasElement.prototype, 'height', 'set');
  const allocations = [gl.createShader, gl.createProgram, gl.createBuffer, gl.createVertexArray,
    gl.createTexture, gl.createFramebuffer];
  return { gl, limits, allocations, getContext, createElement, width, height };
}

it('M51-09 不正形状と過大入力を確保前に拒否する', async () => {
  const { gl, limits, allocations, getContext, createElement, width, height } = captureContext();
  const port = renderer.createSharedScene3DRenderer();
  const flat = { positions: mesh.positions, indices: mesh.indices, ...orbit };
  const valid = { ...flat, pbr: {} };
  const forbidden = [createElement, getContext, width, height, ...allocations,
    gl.bufferData, gl.viewport, gl.drawArrays, gl.drawElements, gl.getParameter, gl.clear];
  function rejectGpu(label: string, scene: unknown, w = 65, h = 65) {
    forbidden.forEach(spy => spy.mockClear());
    expect(port.renderScene(scene as Parameters<typeof port.renderScene>[0], w, h), label).toBeNull();
    for (const spy of forbidden) expect(spy, label).not.toHaveBeenCalled();
  }

  try {
    const invalidPbr = [null, [], 'x', 5, new Uint8Array(1), new Date(0),
      { material: null }, { lightRig: 'x' }, { lightRig: { key: [] } },
      ...[0, -1, 1.5, 2049, NaN, Infinity, -Infinity].map(shadowMapSize => ({ lightRig: { shadowMapSize } }))];
    for (const pbr of invalidPbr) rejectGpu('invalid PBR option', { ...flat, pbr });

    const loadShadow = shadowModules[domainPath];
    expect(loadShadow, 'public shadow helper').toBeTypeOf('function');
    const { renderShadowMap } = await loadShadow();
    const primitiveArgs = [65, 65, [cube], primitiveCamera, oldLight] as const;
    const cpuReject = (pbr: unknown) => {
      expect(() => renderMesh(mesh, 65, 65, meshCamera, pbr)).toThrow(RangeError);
      expect(() => renderPrimitives(...primitiveArgs, pbr)).toThrow(RangeError);
      expect(() => renderGBuffer(...primitiveArgs, pbr)).toThrow(RangeError);
    };
    invalidPbr.forEach(cpuReject);
    for (const size of [0, -1, 1.5, 2049, NaN, Infinity, -Infinity]) {
      expect(renderShadowMap(mesh, identity, size)).toBeNull();
    }

    for (const [w, h] of [[0, 64], [8192, 2049], [8193, 1], [-1, 64], [1.5, 64],
      [NaN, 64], [Infinity, 64], [-Infinity, 64]]) {
      rejectGpu(`size ${w} × ${h}`, valid, w, h);
      expect(() => renderMesh(mesh, w, h, meshCamera, {})).toThrow(RangeError);
      expect(() => renderPrimitives(w, h, [cube], primitiveCamera, oldLight, {})).toThrow(RangeError);
      expect(() => renderGBuffer(w, h, [cube], primitiveCamera, oldLight, {})).toThrow(RangeError);
    }
    for (const [gpu, cpuMesh, primitive] of [
      [{ yawDeg: NaN }, { yawDeg: NaN }, { yawDeg: NaN }],
      [{ pitchDeg: Infinity }, { pitchDeg: Infinity }, { pitchDeg: Infinity }],
      [{ fovYDeg: 1 }, { fovYDeg: 1 }, { fovDeg: 1 }],
      [{ fovYDeg: 170 }, { fovYDeg: 170 }, { fovDeg: 170 }],
      [{ dist: 0 }, { distanceM: 0 }, { distM: 0 }],
      [{ dist: 1e12 + 1 }, { distanceM: 1e12 + 1 }, { distM: 1e12 + 1 }],
    ]) {
      rejectGpu('invalid camera', { ...valid, ...gpu });
      expect(() => renderMesh(mesh, 65, 65, { ...meshCamera, ...cpuMesh }, {})).toThrow(RangeError);
      expect(() => renderGBuffer(65, 65, [cube], { ...primitiveCamera, ...primitive }, oldLight, {})).toThrow(RangeError);
    }

    for (const value of [NaN, Infinity, -Infinity, 1e12 + 1, -(1e12 + 1)]) {
      const positions = Float64Array.from(vertices);
      positions[0] = value;
      rejectGpu(`coordinate ${value}`, { ...valid, positions });
      const bad = { ...mesh, positions: positions as unknown as Float32Array };
      expect(() => renderMesh(bad, 65, 65, meshCamera, {})).toThrow(RangeError);
      expect(renderShadowMap(bad, identity, 32)).toBeNull();
    }
    for (const value of [-1, 0.5, 3]) {
      const indices = Float64Array.of(0, 1, value);
      rejectGpu(`index ${value}`, { ...valid, indices });
      const bad = { ...mesh, indices: indices as unknown as Uint32Array };
      expect(() => renderMesh(bad, 65, 65, meshCamera, {})).toThrow(RangeError);
      expect(renderShadowMap(bad, identity, 32)).toBeNull();
    }
    expect(renderShadowMap(mesh, identity.subarray(0, 15), 32)).toBeNull();
    const invalidMatrix = identity.slice();
    invalidMatrix[3] = 1;
    expect(renderShadowMap(mesh, invalidMatrix, 32)).toBeNull();
    invalidMatrix[3] = NaN;
    expect(renderShadowMap(mesh, invalidMatrix, 32)).toBeNull();
    const tuple = { vertices: [[-0.5, -0.5, 0], [0.5, -0.5, 0], [0, 0.5, 0]], faces: [[0, 1, 2]], ...orbit };
    const holes = [...vertices];
    Reflect.deleteProperty(holes, 1);
    for (const [label, shape] of [
      ['missing indices', { positions: mesh.positions }],
      ['missing positions', { indices: mesh.indices }],
      ['short tuple', { ...tuple, vertices: [[-0.5, -0.5], ...tuple.vertices.slice(1)] }],
      ['short face', { ...tuple, faces: [[0, 1]] }],
      ['array hole', { ...flat, positions: holes }],
      ['BigInt array', { ...flat, indices: new BigInt64Array([0n, 1n, 2n]) }],
      ['DataView', { ...flat, indices: new DataView(new ArrayBuffer(12)) }],
      ['string', { ...flat, indices: [0, 1, '2'] }],
      ['flat keys take precedence', { ...tuple, indices: mesh.indices }],
    ] as const) rejectGpu(label, { ...shape, pbr: {} });

    // The large typed arrays are built once and the bounds are exercised without rasterizing their faces.
    for (const [field, atLimit, aboveLimit] of [
      ['positions', new Float32Array(1_000_000 * 3), new Float32Array(1_000_001 * 3)],
      ['indices', new Uint32Array(500_000 * 3), new Uint32Array(500_001 * 3)],
    ] as const) {
      const acceptable = { ...valid, [field]: atLimit };
      const tooLarge = { ...valid, [field]: aboveLimit };
      gl.drawArrays.mockClear();
      allocations.forEach(spy => spy.mockClear());
      expect(port.renderScene(acceptable, 1, 1), `${field} at limit`).toBeInstanceOf(HTMLCanvasElement);
      expect(gl.clearColor).toHaveBeenLastCalledWith(0, 0, 0, 0);
      expect(gl.drawArrays).not.toHaveBeenCalled();
      allocations.forEach(spy => expect(spy).not.toHaveBeenCalled());
      rejectGpu(`${field} over limit`, tooLarge);
      expect(() => renderMesh({ ...mesh, [field]: aboveLimit }, 1, 1, meshCamera, {})).toThrow(RangeError);
      expect(renderShadowMap(acceptable, identity, 1)?.depth[0]).toBeCloseTo(1, 6);
      expect(renderShadowMap(tooLarge, identity, 1)).toBeNull();
    }

    const boundary = { lightRig: { shadowMapSize: 1, castShadows: false } };
    const cameraBoundary = { ...meshCamera, yawDeg: 360, fovYDeg: 2, distanceM: 1e12 };
    const empty = { positions: new Float32Array(0), indices: new Uint32Array(0) };
    expect(port.renderScene({ ...empty, yawDeg: 360, fovYDeg: 2, dist: 1e12, pbr: boundary }, 8192, 1))
      .toBeInstanceOf(HTMLCanvasElement);
    expect(renderMesh(mesh, 8192, 1, cameraBoundary, boundary).gbuffer.width).toBe(8192);
    expect(renderGBuffer(8192, 1, [], { ...primitiveCamera, fovDeg: 2, distM: 1e12 }, oldLight, boundary).gbuffer.width).toBe(8192);
    const canvas = port.renderScene(valid, 65, 65)!;
    expect(canvas, 'empty object enables PBR').toBeInstanceOf(HTMLCanvasElement);
    rejectGpu('invalid frame on an existing canvas', { ...valid, pbr: null }, 67, 67);
    expect([canvas.width, canvas.height]).toEqual([65, 65]);
    const plain = Object.freeze(Object.assign(Object.create(null), { unknown: true }));
    expect(port.renderScene({ ...valid, pbr: plain }, 65, 65)).toBe(canvas);
    const material = vi.fn(() => undefined);
    const lightRig = vi.fn(() => undefined);
    const options = Object.freeze(Object.defineProperties({}, { material: { get: material }, lightRig: { get: lightRig } }));
    expect(port.renderScene({ ...valid, pbr: options }, 65, 65)).toBe(canvas);
    expect(material).toHaveBeenCalledTimes(1);
    expect(lightRig).toHaveBeenCalledTimes(1);
    material.mockClear();
    lightRig.mockClear();
    expect(renderMesh(mesh, 65, 65, meshCamera, options).gbuffer.objectId[32 * 65 + 32]).toBe(17);
    expect(material).toHaveBeenCalledTimes(1);
    expect(lightRig).toHaveBeenCalledTimes(1);

    for (const positions of [
      Float32Array.of(-0.5, 0, 0, 0.5, 0, 0, 0, 0, 0),
      Float32Array.of(-0.5, -0.5, 0, -0.5, -0.5, 0, 0, 0.5, 0),
    ]) {
      gl.drawArrays.mockClear();
      expect(port.renderScene({ ...valid, positions }, 65, 65)).toBe(canvas);
      expect(gl.drawArrays).not.toHaveBeenCalled();
      const degenerate = { ...mesh, positions };
      const rendered = renderMesh(degenerate, 65, 65, meshCamera, {});
      expect(rendered.shadedRgba.every(value => value === 0)).toBe(true);
      expect(renderShadowMap(degenerate, identity, 33)?.depth.every(depth => depth === 1)).toBe(true);
      const withDegenerate = {
        ...mesh, positions: Float32Array.from([...mesh.positions, ...positions]),
        indices: Uint32Array.of(0, 1, 2, 3, 4, 5), triangleObjectIds: Uint32Array.of(17, 18),
      };
      const first = renderMesh(mesh, 65, 65, meshCamera, {});
      const second = renderMesh(withDegenerate, 65, 65, meshCamera, {});
      expect(second.shadedRgba).toEqual(first.shadedRgba);
      expect(second.gbuffer.objectId).toEqual(first.gbuffer.objectId);
      gl.drawArrays.mockClear();
      const horizontal = { lightRig: { key: { azimuthDeg: 0, elevationDeg: 0 }, castGroundShadow: false } };
      const mixed = { ...valid, positions: withDegenerate.positions, indices: withDegenerate.indices, pbr: horizontal };
      expect(port.renderScene(mixed, 65, 65)).toBe(canvas);
      expect(gl.drawArrays.mock.calls).toEqual([[gl.TRIANGLES, 0, 3], [gl.TRIANGLES, 0, 3]]);
      expect(renderShadowMap(withDegenerate, identity, 33)?.depth).toEqual(renderShadowMap(mesh, identity, 33)?.depth);
    }
    const transformed = { ...cube, position: { x: 1e12, y: 0, z: 0 } };
    expect(() => renderGBuffer(65, 65, [transformed], primitiveCamera, oldLight, {})).toThrow(RangeError);

    port.dispose();
    for (const [limit, invalid] of [['viewport', new Int32Array([64, 65])], ['texture', 511], ['widthOffset', -1]] as const) {
      const before = { ...limits };
      Object.assign(limits, { [limit]: invalid });
      allocations.forEach(spy => spy.mockClear());
      expect(port.renderScene(valid, 65, 65), limit).toBeNull();
      allocations.forEach(spy => expect(spy, limit).not.toHaveBeenCalled());
      Object.assign(limits, before);
      port.dispose();
    }
  } finally {
    port.dispose();
    vi.restoreAllMocks();
  }
}, 30_000);

// Captured by executing the source archived from 88fefcd. I denotes the Infinity depth sentinel.
const I = Infinity;
const baseline = {
  mesh: {
    objectId: [4225, 0x47e22f14],
    lineMask: [4225, 0x5ab0ee7c],
    toneBands: [4225, 0x271f954c],
    rgba: [16900, 0x7280a0ff],
    depth: [
      I, I, I, I, I, I, I, I,
      I, I, I, I, I, I, I, I,
      I, I, I, I, I, I, I, I,
      I, I, I, I, I, I, I, I,
      I, I, I, I, I, I, I, I,
      I, I, 3.20000005, 3.20000005, I, I, I, I,
      I, I, I, I, I, I, I, I,
      I, I, I, I, I, I, I, I,
    ],
    normal: [
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
    ],
    luminance: [
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 1, 0.66123462, 0.66123462, 1, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
    ],
  },
  primitive: {
    objectId: [36864, 0xd135ae45],
    lineMask: [36864, 0xa53d7610],
    toneBands: [36864, 0xf5b34211],
    rgba: [147456, 0x9e41a016],
    legacyIds: [36864, 0xa17bf3e5],
    depth: [
      I, I, I, I, I, I, I, I,
      I, 4.49488592, 4.5172925, 4.53992367, 4.56278276, I, I, I,
      I, I, I, I, I, I, I, I,
      I, I, I, I, I, I, I, I,
      I, I, I, I, I, I, I, I,
      I, I, I, I, I, I, I, I,
      I, I, I, I, I, I, I, I,
      I, I, I, I, I, I, I, I,
    ],
    normal: [
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
    ],
    luminance: [
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 0.70945537, 0.70945537, 0.70945537, 0.70945537, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
    ],
  },
  mannequin: {
    objectId: [8000, 0x4945decb],
    lineMask: [8000, 0x2fac067f],
    toneBands: [8000, 0xb7ba12c8],
    depth: [
      I, I, I, I, I, I, I, I,
      I, I, I, I, I, 2.89110231, I, I,
      I, I, I, I, I, I, I, I,
      2.89574957, I, I, I, 2.95142269, I, I, I,
      I, I, I, I, I, I, I, 2.9718852,
      I, I, I, I, I, I, I, I,
      I, I, 2.9718852, I, I, I, I, I,
      I, I, I, I, I, I, I, I,
    ],
    normal: [
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0.9899798, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, -0.3594757,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0.51117659, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
    ],
    luminance: [
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 1, 1, 1, 1, 0.67554367, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
      0.33054623, 1, 1, 1, 0.41141301, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 0.2,
      1, 1, 1, 1, 1, 1, 1, 1,
      1, 1, 0.72695631, 1, 1, 1, 1, 1,
      1, 1, 1, 1, 1, 1, 1, 1,
    ],
  },
} as const;

type IntegerArray = Uint8Array | Uint8ClampedArray | Uint16Array | Uint32Array;
function expectDigest(array: IntegerArray, [length, expected]: readonly [number, number], label: string) {
  expect(array, label).toHaveLength(length);
  // FNV-1a over the little-endian bytes, including all bytes of each object ID.
  let hash = 0x811c9dc5;
  for (const value of array) {
    for (let byte = 0; byte < array.BYTES_PER_ELEMENT; byte++) {
      hash = Math.imul(hash ^ ((value >>> (8 * byte)) & 0xff), 0x01000193);
    }
  }
  expect(hash >>> 0, label).toBe(expected);
}

function expectSamples(array: Float32Array, expected: readonly number[], label: string) {
  expect(expected).toHaveLength(64);
  expected.forEach((value, i) => {
    const index = Math.floor(i * (array.length - 1) / 63);
    if (value === Infinity) expect(array[index], `${label}[${index}]`).toBe(Infinity);
    else expect(Math.abs(array[index] - value), `${label}[${index}]`).toBeLessThanOrEqual(1e-6);
  });
}

function expectGBuffer(gbuffer: LtGBuffer, name: keyof typeof baseline, width: number, height: number) {
  const reference = baseline[name];
  expect([gbuffer.width, gbuffer.height]).toEqual([width, height]);
  expectDigest(gbuffer.objectId, reference.objectId, `${name}.objectId`);
  for (const [field, length] of [['depth', width * height], ['normal', width * height * 3], ['luminance', width * height]] as const) {
    expect(gbuffer[field]).toHaveLength(length);
    expectSamples(gbuffer[field]!, reference[field], `${name}.${field}`);
  }
  const lt = convertLtRegion(gbuffer);
  expectDigest(lt.lineMask, reference.lineMask, `${name}.lineMask`);
  expectDigest(lt.toneBands, reference.toneBands, `${name}.toneBands`);
}

function staticSourceEdges(path: string, includeTypes = false) {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  return source.statements.flatMap(statement => {
    let specifier: ts.Expression | undefined;
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      const bindings = clause?.namedBindings;
      if (!includeTypes && (clause?.isTypeOnly || (!clause?.name && bindings && ts.isNamedImports(bindings) &&
          bindings.elements.length > 0 && bindings.elements.every(element => element.isTypeOnly)))) return [];
      specifier = statement.moduleSpecifier;
    } else if (ts.isExportDeclaration(statement)) {
      if (!includeTypes && (statement.isTypeOnly || (statement.exportClause && ts.isNamedExports(statement.exportClause) &&
          statement.exportClause.elements.length > 0 && statement.exportClause.elements.every(element => element.isTypeOnly)))) return [];
      specifier = statement.moduleSpecifier;
    } else if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference)) {
      if (!includeTypes && statement.isTypeOnly) return [];
      specifier = statement.moduleReference.expression;
    }
    if (!specifier || !ts.isStringLiteral(specifier)) return [];
    const name = specifier.text.replace(/[?#].*$/, '');
    if (!name.startsWith('.') && !name.startsWith('/src/')) return [];
    const request = isAbsolute(name) ? resolve(sourceRoot, '..', '.' + name) : resolve(dirname(path), name);
    const result = ts.resolveModuleName(request, path, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys).resolvedModule;
    return result ? [result.resolvedFileName] : [];
  });
}

function initialSourceClosure(entry: string) {
  const seen = new Set<string>();
  const pending = [entry];
  for (const path of pending) {
    if (seen.has(path)) continue;
    seen.add(path);
    pending.push(...staticSourceEdges(path));
  }
  return seen;
}

it('M51-14 旧 API と初期チャンク境界を維持する', () => {
  const refMesh = renderMesh(mesh, 65, 65, meshCamera);
  const meshUndefined = renderMesh(mesh, 65, 65, meshCamera, undefined);
  expect(meshUndefined).toEqual(refMesh);
  expectDigest(refMesh.shadedRgba, baseline.mesh.rgba, 'mesh.rgba');
  expectGBuffer(refMesh.gbuffer, 'mesh', 65, 65);

  const primitiveArgs = [192, 192, [cube], primitiveCamera, oldLight] as const;
  const refPrimitive = renderGBuffer(...primitiveArgs);
  expect(renderGBuffer(...primitiveArgs, undefined)).toEqual(refPrimitive);
  expectDigest(refPrimitive.rgba, baseline.primitive.rgba, 'primitive.rgba');
  expectGBuffer(refPrimitive.gbuffer, 'primitive', 192, 192);
  const raster = renderPrimitives(...primitiveArgs);
  expect(renderPrimitives(...primitiveArgs, undefined)).toEqual(raster);
  expect(raster.rgba).toEqual(refPrimitive.rgba);
  expect(raster.depth).toEqual(refPrimitive.gbuffer.depth);
  expect(raster.objectIds).toBeInstanceOf(Uint16Array);
  expectDigest(raster.objectIds, baseline.primitive.legacyIds, 'primitive.objectIds');

  const parsed = deserializeMannequinScene(mannequinJson);
  expect(parsed.scene).toBeDefined();
  const mannequin = renderMannequinToGBuffer(parsed.scene!, 100, 80);
  expect(renderMannequinToGBuffer(parsed.scene!, 100, 80, undefined)).toEqual(mannequin);
  expectGBuffer(mannequin, 'mannequin', 100, 80);
  expect(serializeMannequinScene(parsed.scene!)).toBe(mannequinJson);

  const { gl, getContext } = captureContext();
  const port = renderer.createSharedScene3DRenderer();
  try {
    for (const shape of [
      { positions: mesh.positions, indices: mesh.indices },
      { vertices: [[-0.5, -0.5, 0, 42], [0.5, -0.5, 0], [0, 0.5, 0]], faces: [[0, 1, 2, 42]] },
      { positions: mesh.positions, indices: mesh.indices, vertices: [], faces: [[99]] },
    ]) {
      for (const options of [{}, { pbr: undefined }]) {
        gl.drawArrays.mockClear();
        gl.bufferData.mockClear();
        const payload = { ...shape, ...orbit, ...options };
        expect(port.renderScene(payload, 65, 65)).toBeInstanceOf(HTMLCanvasElement);
        expect(gl.drawArrays.mock.calls).toEqual([[gl.TRIANGLES, 0, 3]]);
        expect(gl.bufferData).toHaveBeenCalledTimes(2);
      }
    }
    gl.drawArrays.mockClear();
    gl.bufferData.mockClear();
    for (const options of [{}, { pbr: undefined }]) {
      expect(port.renderScene({ ...JSON.parse(mannequinJson), ...options }, 65, 65)).toBeInstanceOf(HTMLCanvasElement);
      expect(gl.clearColor).toHaveBeenLastCalledWith(0, 0, 0, 0);
    }
    expect(gl.drawArrays).not.toHaveBeenCalled();
    expect(gl.bufferData).not.toHaveBeenCalled();
    for (const spy of [gl.getExtension, gl.getParameter, gl.getError, gl.createVertexArray, gl.bindVertexArray,
      gl.createFramebuffer, gl.bindFramebuffer, gl.createTexture, gl.bindTexture, gl.drawElements]) {
      expect(spy).not.toHaveBeenCalled();
    }
    expect(getContext.mock.calls).toEqual([['webgl2', { alpha: true, antialias: true, depth: true, preserveDrawingBuffer: true }]]);
  } finally {
    port.dispose();
    vi.restoreAllMocks();
  }

  const core = resolve(sourceRoot, 'core/scene3d-pbr.ts');
  const gpu = resolve(sourceRoot, 'platform/browser/scene3d-renderer.ts');
  const closure = initialSourceClosure(resolve(sourceRoot, 'main.tsx'));
  for (const target of [core, gpu, resolve(sourceRoot, 'ui/palettes/Scene3dPropsPanel.tsx'),
    resolve(sourceRoot, 'domain/scene3d/pbr-lighting.ts')]) {
    expect(closure.has(target), relative(sourceRoot, target)).toBe(false);
  }
  const staticGpuCallers = ts.sys.readDirectory(sourceRoot, ['.ts', '.tsx', '.js', '.jsx']).filter(path =>
    staticSourceEdges(path, true).includes(gpu));
  expect(staticGpuCallers.map(path => relative(sourceRoot, path))).toEqual([]);
  expect.soft(existsSync(core), 'C-01 core PBR implementation').toBe(true);
  expect.soft((renderer as { getAppScene3dRenderer?: unknown }).getAppScene3dRenderer, 'C-03 shared renderer export').toBeTypeOf('function');
  if (existsSync(core)) {
    const facade = resolve(sourceRoot, 'domain/scene3d/pbr-lighting.ts');
    expect(existsSync(facade), 'C-01 domain re-export').toBe(true);
    const source = ts.createSourceFile(facade, readFileSync(facade, 'utf8'), ts.ScriptTarget.Latest);
    expect(source.statements).toHaveLength(1);
    const [statement] = source.statements;
    expect(ts.isExportDeclaration(statement) && !statement.isTypeOnly && !statement.exportClause).toBe(true);
    expect(staticSourceEdges(facade)).toEqual([core]);
    expect(staticSourceEdges(gpu)).toContain(core);
    expect(staticSourceEdges(gpu, true)).not.toContain(facade);
  }
}, 15_000);
