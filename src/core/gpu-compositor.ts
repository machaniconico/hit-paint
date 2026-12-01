import { composite } from './compositor';
import type { BlendMode, Layer, PaintDocument } from '../types';

const SUPPORTED_BLEND_MODES = new Set<BlendMode>(['normal', 'multiply', 'screen']);

const VERTEX_SHADER = `#version 300 es
in vec2 a_position;
out vec2 v_uv;

void main() {
  v_uv = a_position * 0.5 + 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform sampler2D u_backdrop;
uniform sampler2D u_source;
uniform float u_opacity;
uniform int u_blendMode;

in vec2 v_uv;
out vec4 outColor;

vec3 blendColor(vec3 b, vec3 s) {
  if (u_blendMode == 1) return b * s;
  if (u_blendMode == 2) return b + s - b * s;
  return s;
}

void main() {
  vec4 dst = texture(u_backdrop, v_uv);
  vec4 src = texture(u_source, v_uv);
  float sa = src.a * u_opacity;
  float da = dst.a;

  if (sa <= 0.0) {
    outColor = dst;
    return;
  }

  vec3 blended = da > 0.0 ? blendColor(dst.rgb, src.rgb) : src.rgb;
  vec3 mixed = mix(src.rgb, blended, da);
  float oa = sa + da * (1.0 - sa);

  if (oa <= 0.0) {
    outColor = vec4(0.0);
    return;
  }

  vec3 rgb = (mixed * sa + dst.rgb * da * (1.0 - sa)) / oa;
  outColor = vec4(rgb, oa);
}
`;

interface GpuResources {
  program: WebGLProgram;
  framebuffer: WebGLFramebuffer;
  textures: WebGLTexture[];
  positionBuffer: WebGLBuffer;
  position: number;
  uniforms: {
    backdrop: WebGLUniformLocation | null;
    source: WebGLUniformLocation | null;
    opacity: WebGLUniformLocation | null;
    blendMode: WebGLUniformLocation | null;
  };
}

interface GpuRenderer {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  resources: GpuResources | null;
}

// One lazily created canvas/context is shared by every eligible render. The
// compiled program/FBO/textures are rebuilt only when missing (initial use,
// failed initialization, or after a context loss/restore cycle).
let sharedRenderer: GpuRenderer | null = null;

export function isWebGLAvailable(): boolean {
  return getRenderer() !== null;
}

export function compositeAuto(doc: PaintDocument): ImageData {
  try {
    if (!canUseGpuPath(doc)) return composite(doc);
    return compositeGpu(doc) ?? composite(doc);
  } catch {
    return composite(doc);
  }
}

function canUseGpuPath(doc: PaintDocument): boolean {
  if (doc.width <= 0 || doc.height <= 0) return false;

  for (const layer of doc.layers) {
    if (layer.kind !== 'raster') return false;
    if (layer.clipping || layer.mask) return false;
    if (!SUPPORTED_BLEND_MODES.has(layer.blendMode)) return false;
  }

  return true;
}

function getRenderer(): GpuRenderer | null {
  if (sharedRenderer) {
    return sharedRenderer.gl.isContextLost() ? null : sharedRenderer;
  }

  if (typeof document === 'undefined') return null;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return null;

  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
      stencil: false,
    });
    if (!gl) return null;

    const renderer: GpuRenderer = { canvas, gl, resources: null };
    canvas.addEventListener('webglcontextlost', handleContextLost, false);
    canvas.addEventListener('webglcontextrestored', handleContextRestored, false);
    sharedRenderer = renderer;
    return renderer;
  } catch {
    return null;
  }
}

function handleContextLost(event: Event): void {
  // Allow the browser to restore the same context instead of pinning this
  // renderer to the CPU path forever.
  event.preventDefault();
  if (sharedRenderer) sharedRenderer.resources = null;
}

function handleContextRestored(): void {
  // The same context is live again; drop stale handles so the next render
  // rebuilds the program/FBO/textures lazily.
  if (sharedRenderer) sharedRenderer.resources = null;
}

function compositeGpu(doc: PaintDocument): ImageData | null {
  const renderer = getRenderer();
  if (!renderer) return null;

  const { gl } = renderer;
  if (gl.isContextLost()) return null;

  const width = doc.width;
  const height = doc.height;
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null;

  const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  if (typeof maxTextureSize === 'number' && maxTextureSize > 0) {
    if (width > maxTextureSize || height > maxTextureSize) return null;
  }

  // MAX_VIEWPORT_DIMS comes back as an Int32Array in real browsers (plain
  // arrays show up in tests); index access works for both.
  const maxViewportDims = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
  if (maxViewportDims && typeof maxViewportDims.length === 'number' && maxViewportDims.length >= 2) {
    const maxViewportWidth = Number(maxViewportDims[0]);
    const maxViewportHeight = Number(maxViewportDims[1]);
    if (maxViewportWidth > 0 && width > maxViewportWidth) return null;
    if (maxViewportHeight > 0 && height > maxViewportHeight) return null;
  }

  let resources = renderer.resources;
  if (!resources) {
    try {
      resources = createGpuResources(gl);
      renderer.resources = resources;
    } catch {
      return null;
    }
  }

  try {
    return renderDocument(gl, resources, width, height, doc);
  } catch {
    // A lost context invalidates every GL object. Drop the set so a later
    // render (after restore) rebuilds instead of repeatedly hitting CPU.
    if (gl.isContextLost()) renderer.resources = null;
    return null;
  }
}

function renderDocument(
  gl: WebGL2RenderingContext,
  resources: GpuResources,
  width: number,
  height: number,
  doc: PaintDocument,
): ImageData {
  // Reset the state we depend on for every render. This keeps repeated
  // dimensions, ping-pong swaps, and post-restore renders self-contained.
  gl.useProgram(resources.program);
  gl.bindBuffer(gl.ARRAY_BUFFER, resources.positionBuffer);
  gl.enableVertexAttribArray(resources.position);
  gl.vertexAttribPointer(resources.position, 2, gl.FLOAT, false, 0, 0);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.disable(gl.BLEND);
  gl.disable(gl.DEPTH_TEST);
  gl.viewport(0, 0, width, height);

  // texImage2D with a null pixel pointer allocates a zero-filled texture, so
  // the initial backdrop/source do not require a large JS buffer.
  uploadTexture(gl, resources.textures[0], width, height, null);
  uploadTexture(gl, resources.textures[1], width, height, null);

  let backdropIndex = 0;
  let targetIndex = 1;

  for (const layer of doc.layers) {
    if (!layer.visible || layer.opacity <= 0 || !layer.pixels) continue;

    uploadTexture(gl, resources.textures[2], width, height, layer.pixels);
    renderLayer(
      gl,
      resources,
      width,
      height,
      backdropIndex,
      2,
      targetIndex,
      layer,
    );
    [backdropIndex, targetIndex] = [targetIndex, backdropIndex];
  }

  return readImageData(
    gl,
    width,
    height,
    resources.textures[backdropIndex],
    resources.framebuffer,
  );
}

function createGpuResources(gl: WebGL2RenderingContext): GpuResources {
  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  let fragmentShader: WebGLShader | null = null;
  let program: WebGLProgram | null = null;

  try {
    fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    program = linkProgram(gl, vertexShader, fragmentShader);
  } catch (error) {
    if (fragmentShader) gl.deleteShader(fragmentShader);
    gl.deleteShader(vertexShader);
    if (program) gl.deleteProgram(program);
    throw error;
  }

  // The program keeps its compiled stages; delete the standalone shader
  // objects so a failed/retried initialization does not leak them.
  gl.detachShader(program, vertexShader);
  gl.detachShader(program, fragmentShader);
  gl.deleteShader(vertexShader);
  gl.deleteShader(fragmentShader);

  let framebuffer: WebGLFramebuffer | null = null;
  let positionBuffer: WebGLBuffer | null = null;
  const textures: WebGLTexture[] = [];

  try {
    framebuffer = required(gl.createFramebuffer());
    positionBuffer = required(gl.createBuffer());
    // Push each texture as it is created (not all three as one push's
    // arguments) so a later allocation failing still leaves the earlier
    // ones in `textures` for the catch block below to release.
    textures.push(required(gl.createTexture()));
    textures.push(required(gl.createTexture()));
    textures.push(required(gl.createTexture()));

    const position = gl.getAttribLocation(program, 'a_position');
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
    assertNoGlError(gl, 'WebGL vertex buffer upload failed');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

    const uniforms = {
      backdrop: gl.getUniformLocation(program, 'u_backdrop'),
      source: gl.getUniformLocation(program, 'u_source'),
      opacity: gl.getUniformLocation(program, 'u_opacity'),
      blendMode: gl.getUniformLocation(program, 'u_blendMode'),
    };

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    return { program, framebuffer, textures, positionBuffer, position, uniforms };
  } catch (error) {
    if (framebuffer) gl.deleteFramebuffer(framebuffer);
    if (positionBuffer) gl.deleteBuffer(positionBuffer);
    for (const texture of textures) gl.deleteTexture(texture);
    gl.deleteProgram(program);
    throw error;
  }
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = required(gl.createShader(type));
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader) ?? 'WebGL shader compile failed';
    gl.deleteShader(shader);
    throw new Error(message);
  }
  return shader;
}

function linkProgram(
  gl: WebGL2RenderingContext,
  vertexShader: WebGLShader,
  fragmentShader: WebGLShader,
): WebGLProgram {
  const program = required(gl.createProgram());
  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const message = gl.getProgramInfoLog(program) ?? 'WebGL program link failed';
    gl.deleteProgram(program);
    throw new Error(message);
  }
  return program;
}

function uploadTexture(
  gl: WebGL2RenderingContext,
  texture: WebGLTexture,
  width: number,
  height: number,
  pixels: ArrayBufferView | null,
): void {
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  assertNoGlError(gl, 'WebGL texture upload failed');
}

function renderLayer(
  gl: WebGL2RenderingContext,
  resources: GpuResources,
  width: number,
  height: number,
  backdropIndex: number,
  sourceIndex: number,
  targetIndex: number,
  layer: Layer,
): void {
  const { framebuffer, program, textures, uniforms } = resources;
  gl.useProgram(program);
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.TEXTURE_2D,
    textures[targetIndex],
    0,
  );
  ensureFramebuffer(gl);

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, textures[backdropIndex]);
  gl.uniform1i(uniforms.backdrop, 0);

  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, textures[sourceIndex]);
  gl.uniform1i(uniforms.source, 1);
  gl.uniform1f(uniforms.opacity, layer.opacity);
  gl.uniform1i(uniforms.blendMode, blendModeId(layer.blendMode));

  gl.viewport(0, 0, width, height);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  assertNoGlError(gl, 'WebGL draw failed');
}

function readImageData(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  texture: WebGLTexture,
  framebuffer: WebGLFramebuffer,
): ImageData {
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  ensureFramebuffer(gl);

  const pixels = new Uint8Array(width * height * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  assertNoGlError(gl, 'WebGL readback failed');
  return new ImageData(new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength), width, height);
}

// A GL call can fail without throwing (an error flag instead), which would
// otherwise let a stale/garbage texture or readback be treated as success.
function assertNoGlError(gl: WebGL2RenderingContext, message: string): void {
  const error = gl.getError();
  if (error !== gl.NO_ERROR) {
    throw new Error(`${message}: ${error}`);
  }
}

function blendModeId(mode: BlendMode): number {
  if (mode === 'multiply') return 1;
  if (mode === 'screen') return 2;
  return 0;
}

function ensureFramebuffer(gl: WebGL2RenderingContext): void {
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error('WebGL framebuffer incomplete');
  }
}

function required<T>(value: T | null): T {
  if (value === null) throw new Error('WebGL resource allocation failed');
  return value;
}
