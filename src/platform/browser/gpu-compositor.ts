import type { CompositeRevision } from '../../core/gpu-compositor';
import type { BlendMode, Layer, PaintDocument } from '../../types';

export const GPU_BLEND_MODE_IDS: Readonly<Record<Exclude<BlendMode, 'pass-through'>, number>> = {
  normal: 0,
  multiply: 1,
  screen: 2,
  overlay: 3,
  darken: 4,
  lighten: 5,
  'color-dodge': 6,
  'color-burn': 7,
  'hard-light': 8,
  'soft-light': 9,
  difference: 10,
  exclusion: 11,
  add: 12,
  subtract: 13,
  'linear-burn': 14,
  'darker-color': 15,
  'glow-dodge': 16,
  'add-glow': 17,
  'lighter-color': 18,
  'vivid-light': 19,
  'linear-light': 20,
  'pin-light': 21,
  'hard-mix': 22,
  divide: 23,
  hue: 24,
  saturation: 25,
  color: 26,
  luminosity: 27,
};

const SUPPORTED_BLEND_MODES = new Set<BlendMode>(Object.keys(GPU_BLEND_MODE_IDS) as BlendMode[]);

export const VERTEX_SHADER = `#version 300 es
in vec2 a_position;out vec2 v_uv;void main(){v_uv=a_position*.5+.5;gl_Position=vec4(a_position,0.,1.);}`;

export const FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D u_backdrop,u_source,u_mask,u_clipMask;
uniform float u_opacity;uniform int u_blendMode,u_hasMask,u_hasClipMask;
in vec2 v_uv;out vec4 outColor;
float lum(vec3 c){return .3*c.r+.59*c.g+.11*c.b;}
vec3 clipC(vec3 c){float l=lum(c),n=min(min(c.r,c.g),c.b),x=max(max(c.r,c.g),c.b);if(n<0.)c=l+(c-l)*l/(l-n);if(x>1.)c=l+(c-l)*(1.-l)/(x-l);return c;}
vec3 setL(vec3 c,float l){return clipC(c+(l-lum(c)));}
float sat(vec3 c){return max(max(c.r,c.g),c.b)-min(min(c.r,c.g),c.b);}
vec3 setS(vec3 c,float s){float n=min(min(c.r,c.g),c.b),x=max(max(c.r,c.g),c.b);if(x<=n)return vec3(0.);float m=(c.r+c.g+c.b-n-x-n)*s/(x-n);vec3 r=vec3(0.);if(c.r==x){r.r=s;if(c.g==n)r.b=m;else r.g=m;}else if(c.g==x){r.g=s;if(c.r==n)r.b=m;else r.r=m;}else{r.b=s;if(c.r==n)r.g=m;else r.r=m;}return r;}
float bc(float b,float s,int m){
if(m==1)return b*s;if(m==2)return b+s-b*s;if(m==3)return b<=.5?2.*b*s:1.-2.*(1.-b)*(1.-s);
if(m==4)return min(b,s);if(m==5)return max(b,s);
if(m==6||m==16)return b<=0.?0.:(s>=1.?1.:min(1.,b/(1.-s)));
if(m==7)return b>=1.?1.:(s<=0.?0.:1.-min(1.,(1.-b)/s));
if(m==8)return s<=.5?2.*b*s:1.-2.*(1.-b)*(1.-s);
if(m==9){if(s<=.5)return b-(1.-2.*s)*b*(1.-b);float d=b<=.25?((16.*b-12.)*b+4.)*b:sqrt(b);return b+(2.*s-1.)*(d-b);}
if(m==10)return abs(b-s);if(m==11)return b+s-2.*b*s;if(m==12||m==17)return min(1.,b+s);
if(m==13)return max(0.,b-s);if(m==14)return max(0.,b+s-1.);
if(m==19)return s<=.5?(s<=0.?0.:max(0.,1.-(1.-b)/(2.*s))):(s>=1.?1.:min(1.,b/(2.*(1.-s))));
if(m==20)return clamp(b+2.*s-1.,0.,1.);if(m==21)return s<=.5?min(b,2.*s):max(b,2.*s-1.);
if(m==22)return b+s>=1.?1.:0.;if(m==23)return s<=0.?(b<=0.?0.:1.):min(1.,b/s);return s;}
vec3 blendC(vec3 b,vec3 s){
if(u_blendMode==0)return s;if(u_blendMode==15)return lum(s)<lum(b)?s:b;
if(u_blendMode==18)return lum(s)>lum(b)?s:b;if(u_blendMode==24)return setL(setS(s,sat(b)),lum(b));
if(u_blendMode==25)return setL(setS(b,sat(s)),lum(b));if(u_blendMode==26)return setL(s,lum(b));
if(u_blendMode==27)return setL(b,lum(s));
return vec3(bc(b.r,s.r,u_blendMode),bc(b.g,s.g,u_blendMode),bc(b.b,s.b,u_blendMode));}
void main(){vec4 d=texture(u_backdrop,v_uv),r=texture(u_source,v_uv);float k=r.a*u_opacity;
if(u_hasMask!=0)k*=texture(u_mask,v_uv).r;if(u_hasClipMask!=0)k*=texture(u_clipMask,v_uv).a;
float l=d.a;if(k<=0.){outColor=d;return;}
vec3 h=l>0.?blendC(d.rgb,r.rgb):r.rgb,i=mix(r.rgb,h,l);float p=k+l*(1.-k);
if(p<=0.){outColor=vec4(0.);return;}outColor=vec4((i*k+d.rgb*l*(1.-k))/p,p);}`;

interface LayerTexture {
  texture: WebGLTexture;
  pixelsRef: Uint8ClampedArray | null;
}

interface GpuResources {
  program: WebGLProgram;
  framebuffer: WebGLFramebuffer;
  textures: WebGLTexture[]; // [0]=ping, [1]=pong, [2]=source, [3]=maskR8, [4]=clipMask
  width: number;
  height: number;
  layers: Map<string, LayerTexture>;
  lastFrame?: CompositeRevision & { docId: string };
  positionBuffer: WebGLBuffer;
  position: number;
  uniforms: {
    backdrop: WebGLUniformLocation | null;
    source: WebGLUniformLocation | null;
    mask: WebGLUniformLocation | null;
    clipMask: WebGLUniformLocation | null;
    opacity: WebGLUniformLocation | null;
    blendMode: WebGLUniformLocation | null;
    hasMask: WebGLUniformLocation | null;
    hasClipMask: WebGLUniformLocation | null;
  };
}

interface GpuRenderer {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  resources: GpuResources | null;
}

let sharedRenderer: GpuRenderer | null = null;

export function isBrowserWebGLAvailable(): boolean {
  return getRenderer() !== null;
}

export function createGpuComposite(doc: PaintDocument, revision?: CompositeRevision): ImageData | null {
  try {
    return canUseGpuPath(doc) ? compositeGpu(doc, revision) : null;
  } catch {
    return null;
  }
}

export function canUseGpuPath(doc: PaintDocument): boolean {
  if (doc.width <= 0 || doc.height <= 0) return false;

  for (const layer of doc.layers) {
    if (layer.kind !== 'raster') return false;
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

export function disposeGpuCompositor(): void {
  const renderer = sharedRenderer;
  if (!renderer) return;
  sharedRenderer = null;
  const { canvas, gl, resources } = renderer;
  canvas.removeEventListener('webglcontextlost', handleContextLost);
  canvas.removeEventListener('webglcontextrestored', handleContextRestored);
  if (!resources) return;
  clearLayerTextures(gl, resources);
  for (const texture of resources.textures) gl.deleteTexture(texture);
  gl.deleteFramebuffer(resources.framebuffer);
  gl.deleteBuffer(resources.positionBuffer);
  gl.deleteProgram(resources.program);
}

function handleContextLost(event: Event): void {
  event.preventDefault();
  // WebGL releases every texture on loss. Drop the handles and their pixel references.
  if (sharedRenderer) sharedRenderer.resources = null;
}

function handleContextRestored(): void {
  if (sharedRenderer) sharedRenderer.resources = null;
}

function compositeGpu(doc: PaintDocument, revision?: CompositeRevision): ImageData | null {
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
    const image = renderDocument(gl, resources, width, height, doc, revision);
    resources.lastFrame = revision && { ...revision, docId: doc.id };
    return image;
  } catch {
    resources.lastFrame = undefined;
    if (gl.isContextLost()) renderer.resources = null;
    return null;
  }
}

function findClipBase(layers: Layer[], index: number): Layer | null {
  for (let k = index - 1; k >= 0; k -= 1) {
    const base = layers[k];
    if (!base.clipping && base.pixels) return base;
  }
  return null;
}

function renderDocument(
  gl: WebGL2RenderingContext,
  resources: GpuResources,
  width: number,
  height: number,
  doc: PaintDocument,
  revision?: CompositeRevision,
): ImageData {
  gl.useProgram(resources.program);
  gl.bindBuffer(gl.ARRAY_BUFFER, resources.positionBuffer);
  gl.enableVertexAttribArray(resources.position);
  gl.vertexAttribPointer(resources.position, 2, gl.FLOAT, false, 0, 0);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.disable(gl.BLEND);
  gl.disable(gl.DEPTH_TEST);
  gl.viewport(0, 0, width, height);

  gl.activeTexture(gl.TEXTURE0);
  ensureTextureSize(gl, resources, width, height);
  attachFramebuffer(gl, resources.framebuffer, resources.textures[0]);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  assertNoGlError(gl, 'WebGL backdrop clear failed');

  const previous = resources.lastFrame;
  const dirtyId = revision?.dirtyLayerId;
  const canReuse = revision && dirtyId != null && previous?.docId === doc.id
    && previous.pageSession === revision.pageSession && previous.rev === revision.rev - 1;
  // Unbounded changes can mutate any pixel array in place, including hidden layers.
  for (const [id, entry] of resources.layers) {
    if (!canReuse || id === dirtyId) entry.pixelsRef = null;
  }
  // Cap VRAM as well as the number of entries on large documents.
  const cacheLimit = revision ? Math.min(24, Math.floor((192 * 1024 ** 2) / (width * height * 4))) : 0;

  // Keep a stable working set when there are more layers than cache slots.
  let cacheSlots = cacheLimit;
  let backdropIndex = 0;
  let targetIndex = 1;

  for (let i = 0; i < doc.layers.length; i += 1) {
    const layer = doc.layers[i];
    if (!layer.visible || layer.opacity <= 0 || !layer.pixels) continue;

    const source = layerTexture(gl, resources, layer.id, layer.pixels, cacheSlots > 0 ? cacheLimit : 0);
    cacheSlots -= 1;
    if (layer.mask) updateTexture(gl, resources, resources.textures[3], layer.mask, gl.RED);

    const clipBase = layer.clipping ? findClipBase(doc.layers, i) : null;
    let clipTexture: WebGLTexture | null = null;
    if (clipBase?.pixels) {
      const entry = resources.layers.get(clipBase.id);
      if (entry?.pixelsRef === clipBase.pixels) {
        clipTexture = entry.texture;
      } else {
        clipTexture = resources.textures[4];
        updateTexture(gl, resources, clipTexture, clipBase.pixels, gl.RGBA);
      }
    }

    renderLayer(gl, resources, backdropIndex, targetIndex, layer, source, clipTexture);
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

/**
 * Partial dirty-rect R8 mask upload via texSubImage2D(UNPACK_ROW_LENGTH).
 */
export function uploadR8MaskRegion(
  gl: WebGL2RenderingContext,
  texture: WebGLTexture,
  fullWidth: number,
  x: number,
  y: number,
  w: number,
  h: number,
  mask: Uint8Array | Uint8ClampedArray,
): void {
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH, fullWidth);
  gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x);
  gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RED, gl.UNSIGNED_BYTE, mask);
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
  gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
  assertNoGlError(gl, 'WebGL R8 mask partial upload failed');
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
    for (let i = 0; i < 5; i += 1) {
      textures.push(required(gl.createTexture()));
    }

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
      mask: gl.getUniformLocation(program, 'u_mask'),
      clipMask: gl.getUniformLocation(program, 'u_clipMask'),
      opacity: gl.getUniformLocation(program, 'u_opacity'),
      blendMode: gl.getUniformLocation(program, 'u_blendMode'),
      hasMask: gl.getUniformLocation(program, 'u_hasMask'),
      hasClipMask: gl.getUniformLocation(program, 'u_hasClipMask'),
    };

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    return {
      program, framebuffer, textures, positionBuffer, position, uniforms,
      width: 0, height: 0, layers: new Map(),
    };
  } catch (error) {
    if (framebuffer) gl.deleteFramebuffer(framebuffer);
    if (positionBuffer) gl.deleteBuffer(positionBuffer);
    for (const texture of textures) gl.deleteTexture(texture);
    gl.deleteProgram(program);
    throw error;
  }
}

export function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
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

export function linkProgram(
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

function allocateTexture(
  gl: WebGL2RenderingContext, texture: WebGLTexture, width: number, height: number, mask = false,
): void {
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, mask ? gl.R8 : gl.RGBA, width, height, 0,
    mask ? gl.RED : gl.RGBA, gl.UNSIGNED_BYTE, null);
  assertNoGlError(gl, 'WebGL texture allocation failed');
}

function clearLayerTextures(gl: WebGL2RenderingContext, resources: GpuResources): void {
  for (const { texture } of resources.layers.values()) gl.deleteTexture(texture);
  resources.layers.clear();
}

function ensureTextureSize(gl: WebGL2RenderingContext, resources: GpuResources, width: number, height: number): void {
  if (resources.width === width && resources.height === height) return;
  resources.width = resources.height = 0;
  clearLayerTextures(gl, resources);
  resources.lastFrame = undefined;
  resources.textures.forEach((texture, index) => allocateTexture(gl, texture, width, height, index === 3));
  resources.width = width;
  resources.height = height;
}

function updateTexture(
  gl: WebGL2RenderingContext, resources: GpuResources, texture: WebGLTexture, pixels: ArrayBufferView, format: number,
): void {
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, resources.width, resources.height, format, gl.UNSIGNED_BYTE, pixels);
  assertNoGlError(gl, 'WebGL texture upload failed');
}

function layerTexture(
  gl: WebGL2RenderingContext, resources: GpuResources, id: string, pixels: Uint8ClampedArray, limit: number,
): WebGLTexture {
  if (limit === 0) {
    const scratch = resources.textures[2];
    updateTexture(gl, resources, scratch, pixels, gl.RGBA);
    return scratch;
  }

  const { layers } = resources;
  let entry = layers.get(id);
  if (!entry) {
    if (layers.size >= limit) {
      const [oldestId, oldest] = layers.entries().next().value!;
      layers.delete(oldestId);
      oldest.pixelsRef = null;
      entry = oldest;
    } else {
      const texture = required(gl.createTexture());
      try {
        allocateTexture(gl, texture, resources.width, resources.height);
      } catch (error) {
        gl.deleteTexture(texture);
        throw error;
      }
      entry = { texture, pixelsRef: null };
    }
  }

  layers.delete(id);
  layers.set(id, entry);
  if (entry.pixelsRef !== pixels) {
    updateTexture(gl, resources, entry.texture, pixels, gl.RGBA);
    entry.pixelsRef = pixels;
  }
  return entry.texture;
}

function attachFramebuffer(gl: WebGL2RenderingContext, framebuffer: WebGLFramebuffer, texture: WebGLTexture): void {
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  ensureFramebuffer(gl);
}

function renderLayer(
  gl: WebGL2RenderingContext,
  resources: GpuResources,
  backdropIndex: number,
  targetIndex: number,
  layer: Layer,
  source: WebGLTexture,
  clipTexture: WebGLTexture | null,
): void {
  const { framebuffer, textures, uniforms } = resources;
  attachFramebuffer(gl, framebuffer, textures[targetIndex]);

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, textures[backdropIndex]);
  gl.uniform1i(uniforms.backdrop, 0);

  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, source);
  gl.uniform1i(uniforms.source, 1);

  if (layer.mask) {
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, textures[3]);
    gl.uniform1i(uniforms.mask, 2);
  }
  if (clipTexture) {
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, clipTexture);
    gl.uniform1i(uniforms.clipMask, 3);
  }

  gl.uniform1f(uniforms.opacity, layer.opacity);
  gl.uniform1i(uniforms.blendMode, blendModeId(layer.blendMode));
  gl.uniform1i(uniforms.hasMask, layer.mask ? 1 : 0);
  gl.uniform1i(uniforms.hasClipMask, clipTexture ? 1 : 0);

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
  attachFramebuffer(gl, framebuffer, texture);

  const pixels = new Uint8Array(width * height * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  assertNoGlError(gl, 'WebGL readback failed');
  return new ImageData(new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength), width, height);
}

function assertNoGlError(gl: WebGL2RenderingContext, message: string): void {
  const error = gl.getError();
  if (error !== gl.NO_ERROR) {
    throw new Error(`${message}: ${error}`);
  }
}

export function blendModeId(mode: BlendMode): number {
  if (mode === 'pass-through') return 0;
  return GPU_BLEND_MODE_IDS[mode] ?? 0;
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
